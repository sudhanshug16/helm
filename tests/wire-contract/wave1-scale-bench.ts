#!/usr/bin/env bun
/**
 * Wave 1 / Group 4C: Realistic-Scale Byte-for-Byte Parity & Performance Benchmark
 *
 * Seeds a throwaway Schema-26 SQLite database with realistic made-up data:
 *   - 20 projects (16 active, 4 archived)
 *   - 450 threads (400 active, 50 archived)
 *   - 560 tasks across all 9 statuses, domains, priorities, with breadcrumbs
 *   - 1 giant chat thread with 20,000 messages (with FTS5 message_search index)
 *   - 30 triggers (repeat UTC cron, once future UTC, event)
 *   - 100 memory matters (with 2-15 evidence events each, associations, links, FTS5)
 *   - 15 Cloud files (incl. 128 KiB file), 1 clip (512 KiB + thumb), 1 attachment (256 KiB)
 *
 * Runs standalone TypeScript `helmd` first, then `helmd-blood` on the EXACT SAME seeded DB
 * (strictly one server at a time), verifies exact byte-for-byte / JSON parity on every Wave 1
 * migrated read endpoint, and compares p50/p95 latency and macOS `phys_footprint` + RSS.
 */

import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { startHelmd } from "./harness";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const BLOOD_BIN = resolve(REPO_ROOT, "packages/helmd-blood/target/helmd-blood");

function sha256(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

function ulidSuffix(n: number): string {
  const alpha = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let v = BigInt(n) + 0x019000000000n;
  let out = "";
  for (let i = 0; i < 26; i++) {
    out = alpha[Number(v & 31n)] + out;
    v >>= 5n;
  }
  return out;
}

function pct(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx]!;
}

async function sampleProcMem(pid: number): Promise<{ rssMib: number; footprintMib: number | null }> {
  const psProc = Bun.spawn(["ps", "-o", "rss=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
  const rssKb = Number((await new Response(psProc.stdout).text()).trim()) || 0;
  await psProc.exited;
  let footprintMib: number | null = null;
  if (process.platform === "darwin") {
    const fp = Bun.spawn(["footprint", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
    const txt = await new Response(fp.stdout).text();
    await fp.exited;
    const m = txt.match(/phys_footprint:\s*([0-9.]+)\s*(KB|MB|GB|B)/i);
    if (m) {
      const val = Number(m[1]);
      const unit = m[2]!.toUpperCase();
      if (unit === "MB") footprintMib = val;
      else if (unit === "KB") footprintMib = val / 1024;
      else if (unit === "GB") footprintMib = val * 1024;
      else footprintMib = val / (1024 * 1024);
    }
  }
  return { rssMib: rssKb / 1024, footprintMib };
}

async function childPidsOf(ppid: number): Promise<number[]> {
  const p = Bun.spawn(["pgrep", "-P", String(ppid)], { stdout: "pipe", stderr: "ignore" });
  const txt = await new Response(p.stdout).text();
  await p.exited;
  return txt
    .split(/\s+/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
}

interface SeedRefs {
  projectId: string;
  taskId: string;
  taskKey: string;
  giantThreadId: string;
  giantSampleMsgId: string;
  normalThreadId: string;
  matterId: string;
  clipId: string;
  attachmentId: string;
  cloudFilePath: string;
  fileSha: string;
  attSha: string;
  clipSha: string;
  clipRangeSha: string;
  thumbSha: string;
  podId: string;
}

async function seedRealisticDataset(
  rootDir: string,
  homeDir: string,
  dataDir: string,
  dbPath: string,
): Promise<SeedRefs> {
  // 1. Boot TS helmd once briefly to initialize clean Schema-26 DB + pod_id + Main agent
  const initCmd = [process.execPath, resolve(REPO_ROOT, "packages/daemon/src/cli.ts")];
  const initPort = 54000 + Math.floor(Math.random() * 5000);
  const initToken = `seed_tok_${initPort}`;
  const child = spawn(initCmd[0]!, [initCmd[1]!, "daemon", "--port", String(initPort), "--host", "127.0.0.1", "--data-dir", dataDir, "--db", dbPath], {
    env: {
      ...process.env,
      HOME: homeDir,
      HELM_DATA_DIR: dataDir,
      HELM_TOKEN: initToken,
      HELM_TAILSCALE: "0",
      HELM_DISABLE_MDNS: "1",
      HELM_NO_AUTO_UPDATE: "1",
      TZ: "UTC",
    },
    stdio: "ignore",
  });
  let podId = "";
  for (let i = 0; i < 200; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${initPort}/health`);
      if (r.ok) {
        const j = (await r.json()) as { podId: string };
        podId = j.podId;
        break;
      }
    } catch {
      /* wait */
    }
    await Bun.sleep(25);
  }
  if (!podId) {
    child.kill("SIGTERM");
    throw new Error("Failed to initialize throwaway Schema-26 DB");
  }

  // Upload 1 real 256 KiB attachment & 1 real 512 KiB clip + thumb through TS so on-disk metadata is exact
  const attBytes = randomBytes(256 * 1024);
  const attForm = new FormData();
  attForm.set("file", new Blob([attBytes], { type: "application/octet-stream" }), "report.bin");
  const attUp = await fetch(`http://127.0.0.1:${initPort}/api/attachments/upload`, {
    method: "POST",
    headers: { Authorization: `Bearer ${initToken}` },
    body: attForm,
  });
  if (!attUp.ok) throw new Error(`Seed attachment upload failed: ${attUp.status}`);
  const attJson = (await attUp.json()) as { attachment: { id: string } };
  const attachmentId = attJson.attachment.id;

  const clipBytes = randomBytes(512 * 1024);
  const thumbBytes = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  const clipForm = new FormData();
  clipForm.set(
    "meta",
    JSON.stringify({
      title: "Synthetic Scale Clip",
      durationMs: 12000,
      width: 1280,
      height: 720,
      mimeType: "video/webm",
      hasCamera: false,
      sourceName: "Screen 1",
    }),
  );
  clipForm.set("video", new Blob([clipBytes], { type: "video/webm" }), "video.webm");
  clipForm.set("thumb", new Blob([thumbBytes], { type: "image/png" }), "thumb.png");
  const clipUp = await fetch(`http://127.0.0.1:${initPort}/api/clips/upload`, {
    method: "POST",
    headers: { Authorization: `Bearer ${initToken}` },
    body: clipForm,
  });
  if (!clipUp.ok) throw new Error(`Seed clip upload failed: ${clipUp.status}`);
  const clipJson = (await clipUp.json()) as { clip: { id: string } };
  const clipId = clipJson.clip.id;

  child.kill("SIGTERM");
  await new Promise<void>((res) => child.once("exit", () => res()));

  // 2. Seed realistic scale data directly into Schema-26 SQLite in one fast transaction
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
  const mainRoleRow = db.query("SELECT id FROM agent_roles LIMIT 1").get() as { id: string } | null;
  const roleId = mainRoleRow?.id ?? "agt_00000000000000000000000001";

  const baseTs = Date.parse("2026-06-01T00:00:00.000Z");
  const iso = (offsetSec: number) => new Date(baseTs + offsetSec * 1000).toISOString();

  const projectIds: string[] = [];
  const threadIds: string[] = [];
  let sampleTaskId = "";
  let sampleTaskKey = "";
  let giantThreadId = "";
  let giantSampleMsgId = "";
  let sampleMatterId = "";

  const statuses = ["backlog", "working", "needs_decision", "parked", "ready", "blocked", "in_review", "shipped", "archived"];
  const domains = ["engineering", "ops", "hybrid"];
  const priorities = ["urgent", "high", "normal", "low"];

  db.exec("BEGIN IMMEDIATE");
  try {
    // Drop FTS triggers during bulk load, rebuild cleanly at the end
    db.exec(`
      DROP TRIGGER IF EXISTS message_search_ai;
      DROP TRIGGER IF EXISTS message_search_ad;
      DROP TRIGGER IF EXISTS message_search_au;
    `);

    // 20 Projects (16 active, 4 archived)
    const insProj = db.prepare(
      "INSERT INTO projects (id, slug, name, description, color, archived_at, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
    );
    for (let i = 0; i < 20; i++) {
      const pid = `prj_${ulidSuffix(1000 + i)}`;
      projectIds.push(pid);
      const arch = i >= 16 ? iso(i * 100 + 50) : null;
      insProj.run(pid, `project-${i + 1}`, `Synthetic Project ${i + 1}`, `Made-up project ${i + 1} for scale benchmark`, "#3b82f6", arch, iso(i * 100), iso(i * 100 + 10));
    }

    // 450 Threads (400 active, 50 archived; thread #0 is the 20,000-message giant chat)
    const insThread = db.prepare(
      `INSERT INTO threads (id, role_id, task_id, project_id, title, kind, parent_thread_id, handoff_json, branch_from_message_id, pinned_pod_id, first_pod_id, status, auto_archive_on_task_land, unread_count, last_read_at, archived_at, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, 'side_chat', NULL, NULL, NULL, NULL, NULL, ?, 0, ?, NULL, ?, ?, ?)`,
    );
    for (let i = 0; i < 450; i++) {
      const tid = `thr_${ulidSuffix(2000 + i)}`;
      threadIds.push(tid);
      const status = i < 400 ? "active" : "archived";
      const arch = status === "archived" ? iso(50000 + i) : null;
      const proj = i % 3 === 0 ? projectIds[i % 16]! : null;
      const title = i === 0 ? "Giant 20k Engineering Chat" : i === 7 ? "Zephyr Kernel Optimization Notes" : `Synthetic Thread #${i + 1}`;
      insThread.run(tid, roleId, proj, title, status, i % 4, arch, iso(10000 + i * 60), iso(100000 + i * 60));
    }
    giantThreadId = threadIds[0]!;

    // 560 Tasks + breadcrumbs
    const insTask = db.prepare(
      `INSERT INTO tasks (id, key_num, title, description, status, domain, priority, project_id, source, source_ref, origin_json, from_outside, reporter, created_by, assigned_role_id, assignee_role_ids_json, thread_id, parent_task_id, labels_json, pr_json, due_at, unread_count, needs_attention, created_at, updated_at, shipped_at, archived_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'helm', NULL, NULL, 0, 'owner', 'owner', ?, ?, NULL, NULL, ?, NULL, NULL, 0, 0, ?, ?, ?, ?)`,
    );
    const insBc = db.prepare(
      "INSERT INTO task_breadcrumbs (id, task_id, kind, label, actor_id, payload_json, source_ref, created_at) VALUES (?, ?, ?, ?, 'owner', '{}', NULL, ?)",
    );
    for (let i = 0; i < 560; i++) {
      const id = `task_${ulidSuffix(5000 + i)}`;
      const keyNum = i + 1;
      const st = statuses[i % statuses.length]!;
      const dom = domains[i % domains.length]!;
      const prio = priorities[i % priorities.length]!;
      const proj = i % 4 === 0 ? null : projectIds[i % 16]!;
      const labels = i % 5 === 0 ? '["perf","blood"]' : '["scale"]';
      const created = iso(20000 + i * 30);
      const updated = iso(200000 + i * 30);
      const shipped = st === "shipped" ? updated : null;
      const archived = st === "archived" ? updated : null;
      const title = i === 41 ? "Benchmark T-42 Blood SQLite Cache" : `Synthetic Task #${keyNum} (${st})`;
      insTask.run(id, keyNum, title, `Synthetic description for task T-${keyNum} in ${dom}`, st, dom, prio, proj, roleId, JSON.stringify([roleId]), labels, created, updated, shipped, archived);
      insBc.run(`crumb_${ulidSuffix(90000 + i * 2)}`, id, "task_created", `Created task T-${keyNum}`, created);
      insBc.run(`crumb_${ulidSuffix(90000 + i * 2 + 1)}`, id, "comment", `Benchmark note for task T-${keyNum}`, updated);
      if (keyNum === 42) {
        sampleTaskId = id;
        sampleTaskKey = "T-42";
      }
    }

    // 20,000 Messages in giantThreadId + 1 message in 50 other threads
    const insMsg = db.prepare(
      `INSERT INTO thread_messages (id, thread_id, author_type, author_id, author_name, content, attachments_json, tool_calls_json, order_json, run_id, from_outside, pod_id, edited_at, previous_versions_json, copied_from_message_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, '[]', '[]', NULL, NULL, 0, ?, NULL, NULL, NULL, ?)`,
    );
    const insMs = db.prepare("INSERT INTO message_search (message_id, thread_id, plain_text, created_at) VALUES (?, ?, ?, ?)");
    for (let i = 0; i < 20_000; i++) {
      const mid = `msg_${ulidSuffix(500000 + i)}`;
      const isOwner = i % 2 === 0;
      const marker = i % 500 === 123 ? ` needle_aurora_beacon_${i}` : "";
      const content = `Message #${i + 1} in giant synthetic thread discussing latency, SQLite WAL checkpoints, and FTS5 indexing.${marker}`;
      const ts = iso(300000 + i * 2);
      insMsg.run(mid, giantThreadId, isOwner ? "owner" : "agent", isOwner ? "owner" : roleId, isOwner ? "Owner" : "Helm", content, podId, ts);
      insMs.run(mid, giantThreadId, content, ts);
      if (i === 12345) giantSampleMsgId = mid;
    }
    for (let t = 1; t < 50; t++) {
      const tid = threadIds[t]!;
      const mid = `msg_${ulidSuffix(600000 + t)}`;
      const content = t === 7 ? "Discussing zephyr_turbo_needle optimization for Blood SQLite queries." : `Hello from thread #${t + 1}`;
      const ts = iso(400000 + t * 10);
      insMsg.run(mid, tid, "owner", "owner", "Owner", content, podId, ts);
      insMs.run(mid, tid, content, ts);
    }

    // 30 Triggers (mix of repeat UTC, once future UTC, event)
    const insTrg = db.prepare(
      `INSERT INTO triggers (id, name, enabled, when_json, say, thread_id, home_pod_id, since, from_outside, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL)`,
    );
    for (let i = 0; i < 30; i++) {
      const trgId = `trg_${ulidSuffix(700000 + i)}`;
      const tid = threadIds[10 + i]!;
      const enabled = i % 3 === 0 ? 0 : 1;
      let whenJson: string;
      if (i % 3 === 0) {
        whenJson = JSON.stringify({ kind: "repeat", cron: `${(i * 5) % 60} ${(i % 12) + 8} * * 1-5`, timezone: "UTC" });
      } else if (i % 3 === 1) {
        whenJson = JSON.stringify({ kind: "once", at: `2028-0${(i % 8) + 1}-15T10:00:00.000Z`, timezone: "UTC" });
      } else {
        whenJson = JSON.stringify({ kind: "event", topic: "github.pull_request.merged", about: ["acme/*"] });
      }
      insTrg.run(trgId, `Synthetic Trigger ${String(i + 1).padStart(2, "0")}`, enabled, whenJson, `Run synthetic job ${i + 1}`, tid, podId, iso(1000), iso(1000 + i), iso(1000 + i));
    }

    // 100 Memory Matters (matter #5 has 15 events to exercise head=2 + tail=10 windowing!)
    const insMatter = db.prepare(
      `INSERT INTO matters (id, title, summary, first_occurred_at, last_occurred_at, lock_version, search_revision, archived_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`,
    );
    const insEv = db.prepare(
      `INSERT INTO matter_events (id, source_kind, source_key, body, metadata_json, occurred_at, decision, created_at)
       VALUES (?, 'user_ui', ?, ?, '{}', ?, 'remember', ?)`,
    );
    const insEvLink = db.prepare(
      `INSERT INTO matter_event_links (id, matter_id, event_id, action, role, justification, created_at)
       VALUES (?, ?, ?, ?, 'primary', '', ?)`,
    );
    const insAssoc = db.prepare(
      `INSERT INTO matter_associations (id, matter_id, entity_type, entity_id, state, origin, ended_at, ended_reason, created_at)
       VALUES (?, ?, 'project', ?, 'confirmed', 'explicit', NULL, NULL, ?)`,
    );
    for (let i = 0; i < 100; i++) {
      const mid = `mtr_${ulidSuffix(800000 + i)}`;
      const isSpecial = i === 5;
      if (isSpecial) sampleMatterId = mid;
      const arch = i >= 90 ? iso(50000 + i) : null;
      const title = isSpecial ? "Quantum Ledger Shard Architecture" : `Synthetic Matter #${i + 1}`;
      const summary = isSpecial
        ? "Key decision on quantum_ledger_shard partitioning and WAL checkpoints"
        : `Summary note for synthetic matter #${i + 1} covering deployment and ops`;
      const ts = iso(500000 + i * 120);
      insMatter.run(mid, title, summary, ts, ts, arch, ts, ts);
      const evCount = isSpecial ? 15 : 2;
      for (let e = 0; e < evCount; e++) {
        const eid = `mev_${ulidSuffix(850000 + i * 20 + e)}`;
        const lid = `medg_${ulidSuffix(880000 + i * 20 + e)}`;
        const body = isSpecial
          ? `Evidence #${e + 1} for quantum_ledger_shard: ` + "detail ".repeat(e === 0 ? 110 : 12)
          : `Evidence #${e + 1} for synthetic matter #${i + 1}`;
        const ets = iso(500000 + i * 120 + e * 5);
        insEv.run(eid, `seed:${i}:${e}`, body, ets, ets);
        insEvLink.run(lid, mid, eid, e === 0 ? "create" : "append", ets);
      }
      if (i % 2 === 0) {
        insAssoc.run(`medg_${ulidSuffix(895000 + i)}`, mid, projectIds[i % 16]!, ts);
      }
    }

    // Rebuild FTS5 indexes cleanly and restore message_search triggers
    db.exec(`
      INSERT INTO message_search_fts(message_search_fts) VALUES('rebuild');
      INSERT INTO matters_fts(matters_fts) VALUES('rebuild');
      INSERT INTO matter_events_fts(matter_events_fts) VALUES('rebuild');
      CREATE TRIGGER IF NOT EXISTS message_search_ai AFTER INSERT ON message_search BEGIN
        INSERT INTO message_search_fts(rowid, plain_text) VALUES (new.rowid, new.plain_text);
      END;
      CREATE TRIGGER IF NOT EXISTS message_search_ad AFTER DELETE ON message_search BEGIN
        INSERT INTO message_search_fts(message_search_fts, rowid, plain_text) VALUES ('delete', old.rowid, old.plain_text);
      END;
      CREATE TRIGGER IF NOT EXISTS message_search_au AFTER UPDATE OF plain_text ON message_search BEGIN
        INSERT INTO message_search_fts(message_search_fts, rowid, plain_text) VALUES ('delete', old.rowid, old.plain_text);
        INSERT INTO message_search_fts(rowid, plain_text) VALUES (new.rowid, new.plain_text);
      END;
    `);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  } finally {
    db.close();
  }

  // 3. Seed Cloud files (15 files, incl. 128 KiB)
  const cloudDir = join(homeDir, "Helm", "Cloud");
  mkdirSync(join(cloudDir, "docs"), { recursive: true });
  for (let i = 0; i < 14; i++) {
    writeFileSync(join(cloudDir, `note-${String(i + 1).padStart(2, "0")}.txt`), `Synthetic file #${i + 1}\n`);
  }
  const bigFileBytes = randomBytes(128 * 1024);
  const cloudFilePath = "docs/payload-128k.bin";
  writeFileSync(join(cloudDir, cloudFilePath), bigFileBytes);

  return {
    projectId: projectIds[0]!,
    taskId: sampleTaskId,
    taskKey: sampleTaskKey,
    giantThreadId,
    giantSampleMsgId,
    normalThreadId: threadIds[7]!,
    matterId: sampleMatterId,
    clipId,
    attachmentId,
    cloudFilePath,
    fileSha: sha256(bigFileBytes),
    attSha: sha256(attBytes),
    clipSha: sha256(clipBytes),
    clipRangeSha: sha256(clipBytes.subarray(65536, 131072)),
    thumbSha: sha256(thumbBytes),
    podId,
  };
}

interface EndpointSpec {
  name: string;
  kind: "rpc" | "http_json" | "http_bin";
  method?: string;
  params?: Record<string, unknown>;
  path?: string;
  headers?: Record<string, string>;
  expectedStatus?: number;
  expectedSha?: string;
  iters: number;
  scoreTolerance?: boolean;
}

function canonicalize(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonicalize);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      out[k] = canonicalize((v as Record<string, unknown>)[k]);
    }
    return out;
  }
  return v;
}

function stripFuzzyMatterScore(v: unknown): unknown {
  if (!v || typeof v !== "object") return v;
  const obj = structuredClone(v) as { result?: { matters?: Array<{ score?: number }> } };
  if (obj.result?.matters) {
    for (const m of obj.result.matters) {
      if (typeof m.score === "number") m.score = Math.round(m.score * 1000) / 1000;
    }
  }
  return obj;
}

async function runTarget(
  label: string,
  cmd: string | undefined,
  homeDir: string,
  dataDir: string,
  dbPath: string,
  specs: EndpointSpec[],
) {
  const port = 55000 + Math.floor(Math.random() * 5000);
  const ownerToken = `scale_owner_tok_${port}`;
  const fullCmd = cmd
    ? [cmd, "--bun", process.execPath, "--port", String(port), "--host", "127.0.0.1", "--data-dir", dataDir, "--db", dbPath]
    : [process.execPath, resolve(REPO_ROOT, "packages/daemon/src/cli.ts"), "daemon", "--port", String(port), "--host", "127.0.0.1", "--data-dir", dataDir, "--db", dbPath];

  const proc = spawn(fullCmd[0]!, fullCmd.slice(1), {
    cwd: REPO_ROOT,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: homeDir,
      HELM_DATA_DIR: dataDir,
      HELM_TAILSCALE: "0",
      HELM_TOKEN: ownerToken,
      HELM_MESH_TOKEN: `scale_mesh_${port}`,
      HELM_TELEMETRY: "0",
      HELM_UPDATE_CHECK_MS: "0",
      HELM_DISABLE_MDNS: "1",
      HELM_NO_AUTO_UPDATE: "1",
      NODE_ENV: "test",
      TZ: "UTC",
      TMPDIR: process.env.TMPDIR || "/private/tmp",
    },
    stdio: "ignore",
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 400; i++) {
    try {
      const r = await fetch(`${baseUrl}/health`);
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {
      /* wait */
    }
    await Bun.sleep(25);
  }
  if (!ready) {
    proc.kill("SIGTERM");
    throw new Error(`[${label}] failed to become ready on ${baseUrl}`);
  }

  const rawOutputs = new Map<string, string>();
  const timings = new Map<string, { p50: number; p95: number }>();

  try {
    const baseHeaders = { Authorization: `Bearer ${ownerToken}` };

    for (const spec of specs) {
      const execOnce = async (): Promise<{ text: string; bytes?: Uint8Array; status: number }> => {
        if (spec.kind === "rpc") {
          const r = await fetch(`${baseUrl}/api/rpc`, {
            method: "POST",
            headers: { ...baseHeaders, "Content-Type": "application/json" },
            body: JSON.stringify({ id: "bench_1", method: spec.method, params: spec.params ?? {} }),
          });
          return { status: r.status, text: await r.text() };
        }
        const r = await fetch(`${baseUrl}${spec.path}`, {
          headers: { ...baseHeaders, ...(spec.headers ?? {}) },
        });
        if (spec.kind === "http_bin") {
          const ab = new Uint8Array(await r.arrayBuffer());
          const cr = r.headers.get("content-range") ?? "";
          return { status: r.status, text: `status=${r.status} len=${ab.length} sha=${sha256(ab)} cr=${cr}`, bytes: ab };
        }
        return { status: r.status, text: await r.text() };
      };

      // Warm-up (5 calls)
      let firstSnap = "";
      for (let w = 0; w < 5; w++) {
        const res = await execOnce();
        if (spec.expectedStatus && res.status !== spec.expectedStatus) {
          throw new Error(`[${label}] ${spec.name}: expected status ${spec.expectedStatus}, got ${res.status}`);
        }
        if (w === 0) firstSnap = res.text;
      }
      rawOutputs.set(spec.name, firstSnap);

      // Measured iterations
      const samples: number[] = [];
      for (let i = 0; i < spec.iters; i++) {
        const t0 = performance.now();
        await execOnce();
        samples.push(performance.now() - t0);
      }
      samples.sort((a, b) => a - b);
      timings.set(spec.name, { p50: pct(samples, 50), p95: pct(samples, 95) });
    }

    // Memory measurement after realistic-scale workload
    const mainPid = proc.pid!;
    const mainMem = await sampleProcMem(mainPid);
    const childPids = await childPidsOf(mainPid);
    const children: Array<{ pid: number; cmd: string; rssMib: number; footprintMib: number | null }> = [];
    for (const cpid of childPids) {
      const cmdP = Bun.spawn(["ps", "-o", "command=", "-p", String(cpid)], { stdout: "pipe", stderr: "ignore" });
      const cmdTxt = (await new Response(cmdP.stdout).text()).trim();
      await cmdP.exited;
      const cm = await sampleProcMem(cpid);
      children.push({ pid: cpid, cmd: cmdTxt, ...cm });
    }

    return { rawOutputs, timings, mainMem, children };
  } finally {
    proc.kill("SIGTERM");
    await new Promise<void>((res) => {
      const t = setTimeout(() => {
        proc.kill("SIGKILL");
        res();
      }, 3000);
      proc.once("exit", () => {
        clearTimeout(t);
        res();
      });
    });
  }
}

async function main() {
  const rootDir = mkdtempSync(join(tmpdir(), "helm-scale-"));
  const homeDir = join(rootDir, "home");
  const dataDir = join(rootDir, "data");
  const dbPath = join(dataDir, "helm.db");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  try {
    console.log("[seed] Creating realistic Schema-26 dataset (20 projects, 450 threads, 560 tasks, 20,000-message chat, 30 triggers, 100 matters, files/clip/attachment)...");
    const tSeed = performance.now();
    const refs = await seedRealisticDataset(rootDir, homeDir, dataDir, dbPath);
    console.log(`[seed] Done in ${(performance.now() - tSeed).toFixed(0)} ms (db=${dbPath}).`);

    const specs: EndpointSpec[] = [
      { name: "GET /api/files/list", kind: "http_json", path: "/api/files/list", expectedStatus: 200, iters: 60 },
      { name: "GET /api/files/content (128 KiB)", kind: "http_bin", path: `/api/files/content?path=${encodeURIComponent(refs.cloudFilePath)}`, expectedStatus: 200, expectedSha: refs.fileSha, iters: 40 },
      { name: "GET /api/attachments/:id (256 KiB)", kind: "http_bin", path: `/api/attachments/${refs.attachmentId}`, expectedStatus: 200, expectedSha: refs.attSha, iters: 40 },
      { name: "GET /clips/:id/video (512 KiB)", kind: "http_bin", path: `/clips/${refs.clipId}/video`, expectedStatus: 200, expectedSha: refs.clipSha, iters: 30 },
      { name: "GET /clips/:id/video Range 64 KiB", kind: "http_bin", path: `/clips/${refs.clipId}/video`, headers: { Range: "bytes=65536-131071" }, expectedStatus: 206, expectedSha: refs.clipRangeSha, iters: 60 },
      { name: "GET /clips/:id/thumb", kind: "http_bin", path: `/clips/${refs.clipId}/thumb`, expectedStatus: 200, expectedSha: refs.thumbSha, iters: 60 },
      { name: "projects.list (active)", kind: "rpc", method: "projects.list", params: {}, iters: 80 },
      { name: "projects.list (includeArchived)", kind: "rpc", method: "projects.list", params: { includeArchived: true }, iters: 80 },
      { name: "tasks.list (560 tasks, p1)", kind: "rpc", method: "tasks.list", params: { limit: 50 }, iters: 60 },
      { name: "tasks.list (query T-42)", kind: "rpc", method: "tasks.list", params: { query: "T-42" }, iters: 60 },
      { name: "tasks.get (by key T-42)", kind: "rpc", method: "tasks.get", params: { key: refs.taskKey }, iters: 80 },
      { name: "tasks.get (by id)", kind: "rpc", method: "tasks.get", params: { id: refs.taskId }, iters: 80 },
      { name: "threads.list (450 threads, p1)", kind: "rpc", method: "threads.list", params: { limit: 50 }, iters: 60 },
      { name: "threads.list (archived)", kind: "rpc", method: "threads.list", params: { status: "archived", limit: 50 }, iters: 60 },
      { name: "threads.get", kind: "rpc", method: "threads.get", params: { threadId: refs.giantThreadId }, iters: 80 },
      { name: "threads.messages (20k chat, p1)", kind: "rpc", method: "threads.messages", params: { threadId: refs.giantThreadId, limit: 50 }, iters: 60 },
      { name: "threads.messages (20k chat, off=5000)", kind: "rpc", method: "threads.messages", params: { threadId: refs.giantThreadId, limit: 50, cursor: Buffer.from("o:5000").toString("base64url") }, iters: 40 },
      { name: "threads.message (single from 20k)", kind: "rpc", method: "threads.message", params: { threadId: refs.giantThreadId, messageId: refs.giantSampleMsgId }, iters: 80 },
      { name: "threads.changes (full snapshot)", kind: "rpc", method: "threads.changes", params: {}, iters: 30 },
      { name: "threads.search (FTS5 across 20k)", kind: "rpc", method: "threads.search", params: { query: "zephyr_turbo_needle" }, iters: 60 },
      { name: "threads.find (FTS5 in 20k chat)", kind: "rpc", method: "threads.find", params: { threadId: refs.giantThreadId, query: "needle_aurora_beacon_123" }, iters: 60 },
      { name: "triggers.list (30 triggers)", kind: "rpc", method: "triggers.list", params: {}, iters: 60 },
      { name: "memory.matters.list (100 matters)", kind: "rpc", method: "memory.matters.list", params: { limit: 50 }, iters: 60 },
      { name: "memory.matters.get (15 events)", kind: "rpc", method: "memory.matters.get", params: { id: refs.matterId }, iters: 60 },
      { name: "memory.matters.search (no query)", kind: "rpc", method: "memory.matters.search", params: { limit: 10 }, iters: 60 },
      { name: "memory.matters.search (hybrid FTS5+vec)", kind: "rpc", method: "memory.matters.search", params: { query: "quantum_ledger_shard", limit: 10 }, iters: 30, scoreTolerance: true },
    ];

    console.log("[1/2] Benchmarking standalone TypeScript helmd...");
    const tsRes = await runTarget("TS", undefined, homeDir, dataDir, dbPath, specs);

    console.log("[2/2] Benchmarking helmd-blood (pure-Blood supervisor + Blood worker) on the EXACT SAME DB...");
    const blRes = await runTarget("Blood", BLOOD_BIN, homeDir, dataDir, dbPath, specs);

    console.log("\n=== BYTE-FOR-BYTE & SEMANTIC PARITY CHECK (26 endpoints) ===");
    let exactByteCount = 0;
    let semanticOnlyCount = 0;
    let failures = 0;

    for (const spec of specs) {
      const a = tsRes.rawOutputs.get(spec.name) ?? "";
      const b = blRes.rawOutputs.get(spec.name) ?? "";
      if (a === b) {
        exactByteCount++;
        console.log(`  [EXACT BYTE] ${spec.name} (${a.length} B)`);
        continue;
      }
      if (spec.kind === "http_bin") {
        failures++;
        console.error(`  [FAIL BIN]   ${spec.name}\n    TS:    ${a}\n    Blood: ${b}`);
        continue;
      }
      let ja = JSON.parse(a);
      let jb = JSON.parse(b);
      if (spec.scoreTolerance) {
        ja = stripFuzzyMatterScore(ja);
        jb = stripFuzzyMatterScore(jb);
      }
      const ca = JSON.stringify(canonicalize(ja));
      const cb = JSON.stringify(canonicalize(jb));
      if (ca === cb) {
        semanticOnlyCount++;
        console.log(`  [EXACT JSON] ${spec.name} (key-order/score-rounding match, TS=${a.length} B, Blood=${b.length} B)`);
      } else {
        failures++;
        console.error(`  [FAIL JSON]  ${spec.name}`);
        console.error(`    TS    (first 400): ${a.slice(0, 400)}`);
        console.error(`    Blood (first 400): ${b.slice(0, 400)}`);
      }
    }

    console.log("\n=== REALISTIC-SCALE LATENCY (p50 / p95 ms) ===");
    console.log("| Endpoint | TS p50 / p95 (ms) | Blood p50 / p95 (ms) | Speedup (p50) |");
    console.log("| --- | ---: | ---: | ---: |");
    for (const spec of specs) {
      const t = tsRes.timings.get(spec.name)!;
      const b = blRes.timings.get(spec.name)!;
      const ratio = t.p50 / Math.max(b.p50, 0.001);
      console.log(`| ${spec.name} | ${t.p50.toFixed(3)} / ${t.p95.toFixed(3)} | ${b.p50.toFixed(3)} / ${b.p95.toFixed(3)} | ${ratio.toFixed(2)}x |`);
    }

    console.log("\n=== REALISTIC-SCALE MEMORY AFTER WORKLOAD ===");
    console.log(`TS helmd:         phys_footprint=${tsRes.mainMem.footprintMib?.toFixed(2) ?? "n/a"} MiB, RSS=${tsRes.mainMem.rssMib.toFixed(2)} MiB`);
    console.log(`Blood supervisor: phys_footprint=${blRes.mainMem.footprintMib?.toFixed(2) ?? "n/a"} MiB, RSS=${blRes.mainMem.rssMib.toFixed(2)} MiB`);
    let bloodOnlyFp = blRes.mainMem.footprintMib ?? 0;
    let bloodOnlyRss = blRes.mainMem.rssMib;
    for (const ch of blRes.children) {
      const role = ch.cmd.includes("--worker") ? "Blood worker" : "TS upstream";
      console.log(`  child (${role}): phys_footprint=${ch.footprintMib?.toFixed(2) ?? "n/a"} MiB, RSS=${ch.rssMib.toFixed(2)} MiB`);
      if (role === "Blood worker") {
        bloodOnlyFp += ch.footprintMib ?? 0;
        bloodOnlyRss += ch.rssMib;
      }
    }
    console.log(`Blood front door + worker total: phys_footprint=${bloodOnlyFp.toFixed(2)} MiB, RSS=${bloodOnlyRss.toFixed(2)} MiB`);
    console.log(`\nParity summary: ${exactByteCount} exact byte-for-byte, ${semanticOnlyCount} exact JSON, ${failures} failures.`);
    if (failures > 0) process.exit(1);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
}

await main();
