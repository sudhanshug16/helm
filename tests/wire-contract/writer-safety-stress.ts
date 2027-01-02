#!/usr/bin/env bun
/**
 * Round 2 / Part 2 empirical proof for "Who writes":
 * Runs 5,000 concurrent writes split across:
 *   - 2,500 `quietTime.set` writes
 *   - 2,500 `projects.update` writes
 * across TWO phases with:
 *   - Blood worker trap restarts (`_test.trap` -> exit 101) mid-burst
 *   - Full daemon + TypeScript restart at the 2,500-write midpoint on the exact same throwaway DB
 * Then:
 *   1. Verifies every `op_log` row for contiguous `pod_seq`, valid SHA-256 `prev_hash -> hash` chain,
 *      and strict HLC monotonicity (zero regressions).
 *   2. Verifies `/ws` actually received `quiet_time.changed` events.
 *   3. Replicates the full 5,000+ op log through a throwaway Hub to a second `helmd-blood` (Pod B)
 *      and compares final materialized state byte-for-byte.
 */

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getFreePort, startHelmd, startThrowawayHub, type SpawnedHelmd } from "./harness";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(v as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
}

async function startOnExistingDir(
  bloodBin: string,
  bunBin: string,
  upstreamCli: string,
  homeDir: string,
  dataDir: string,
  dbPath: string,
  ownerToken: string,
): Promise<{
  port: number;
  baseUrl: string;
  wsUrl: string;
  stop(): Promise<void>;
  rpcRaw(method: string, params?: unknown): Promise<{ status: number; body: { ok: boolean; result?: unknown; error?: unknown } }>;
}> {
  const port = await getFreePort();
  if (port === 4242) throw new Error("Refusing port 4242");
  const proc = Bun.spawn(
    [
      bloodBin,
      "--bun",
      bunBin,
      "--upstream-cli",
      upstreamCli,
      "--port",
      String(port),
      "--host",
      "127.0.0.1",
      "--data-dir",
      dataDir,
      "--db",
      dbPath,
    ],
    {
      cwd: resolve(import.meta.dir, "..", ".."),
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: homeDir,
        HELM_DATA_DIR: dataDir,
        HELM_TAILSCALE: "0",
        HELM_TOKEN: ownerToken,
        HELM_MESH_TOKEN: `stress_mesh_${port}`,
        HELM_TELEMETRY: "0",
        HELM_UPDATE_CHECK_MS: "0",
        NODE_ENV: "test",
        TZ: "UTC",
        TMPDIR: process.env.TMPDIR || tmpdir(),
        HELM_BLOOD_BUN: bunBin,
        HELM_BLOOD_ALLOW_FAULT_INJECT: "1",
      },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    },
  );
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/health`);
      if (r.status === 200) {
        ready = true;
        break;
      }
    } catch {
      // retry
    }
    await Bun.sleep(15);
  }
  if (!ready) {
    const err = await new Response(proc.stderr).text().catch(() => "");
    proc.kill("SIGKILL");
    throw new Error(`failed to start helmd-blood on ${port}: ${err}`);
  }
  let idSeq = 0;
  return {
    port,
    baseUrl,
    wsUrl,
    async rpcRaw(method: string, params: unknown = {}) {
      const r = await fetch(`${baseUrl}/api/rpc`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ id: `st_${++idSeq}`, method, params }),
      });
      const text = await r.text();
      let body: { ok: boolean; result?: unknown; error?: unknown };
      try {
        body = JSON.parse(text);
      } catch {
        body = { ok: false, error: { code: `http_${r.status}`, message: text.slice(0, 120) } };
      }
      return { status: r.status, body };
    },
    async stop() {
      try { proc.kill("SIGTERM"); } catch {}
      await Promise.race([proc.exited, Bun.sleep(3000)]);
      try { proc.kill("SIGKILL"); } catch {}
    },
  };
}

async function runBurst(
  srv: { baseUrl: string; wsUrl: string; rpcRaw: (m: string, p?: unknown) => Promise<{ status: number; body: { ok: boolean; error?: unknown } }> },
  ownerToken: string,
  projId: string,
  startIdx: number,
  perStream: number,
) {
  let wsQuietEvents = 0;
  const ws = new WebSocket(`${srv.wsUrl}/ws?token=${encodeURIComponent(ownerToken)}`);
  await new Promise<void>((res, rej) => {
    const t = setTimeout(() => rej(new Error("ws open timeout")), 5000);
    ws.addEventListener("open", () => {
      clearTimeout(t);
      ws.send(JSON.stringify({ kind: "subscribe", topics: [] }));
      res();
    }, { once: true });
    ws.addEventListener("error", (e) => { clearTimeout(t); rej(e); }, { once: true });
  });
  ws.addEventListener("message", (ev) => {
    if (String(ev.data).includes('"quiet_time.changed"')) wsQuietEvents++;
  });
  await Bun.sleep(30);

  let settingOk = 0;
  let settingErr = 0;
  let coreOk = 0;
  let coreErr = 0;
  const sampleErrors: string[] = [];

  const streamA = async () => {
    let idx = 0;
    const workers = Array.from({ length: 8 }, async () => {
      while (true) {
        const local = idx++;
        if (local >= perStream) break;
        const i = startIdx + local;
        if (local === 400 || local === 900) {
          // Real Blood worker trap + respawn mid-burst!
          await fetch(`${srv.baseUrl}/api/rpc`, {
            method: "POST",
            headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
            body: JSON.stringify({ id: `trap_${i}`, method: "_test.trap", params: {} }),
          }).catch(() => {});
        }
        const r = await srv.rpcRaw("quietTime.set", {
          config: {
            enabled: (i & 1) === 0,
            startHour: i % 23,
            endHour: (i % 23) + 1,
            timezone: "UTC",
            mutedEventKinds: [],
            allowUrgentBypass: true,
          },
        });
        if (r.status === 200 && r.body.ok) settingOk++;
        else {
          settingErr++;
          if (sampleErrors.length < 10) sampleErrors.push(`setting#${i}: ${r.status} ${JSON.stringify(r.body.error)}`);
        }
      }
    });
    await Promise.all(workers);
  };

  const streamB = async () => {
    let idx = 0;
    const workers = Array.from({ length: 8 }, async () => {
      while (true) {
        const local = idx++;
        if (local >= perStream) break;
        const i = startIdx + local;
        const r = await srv.rpcRaw("projects.update", { id: projId, description: `rev_${i}` });
        if (r.status === 200 && r.body.ok) coreOk++;
        else {
          coreErr++;
          if (sampleErrors.length < 10) sampleErrors.push(`core#${i}: ${r.status} ${JSON.stringify(r.body.error)}`);
        }
      }
    });
    await Promise.all(workers);
  };

  await Promise.all([streamA(), streamB()]);
  await Bun.sleep(120);
  ws.close();
  return { settingOk, settingErr, coreOk, coreErr, wsQuietEvents, sampleErrors };
}

async function main(): Promise<void> {
  const repoRoot = resolve(import.meta.dir, "..", "..");
  const bloodBin = process.env.HELMD_BLOOD_BIN || resolve(repoRoot, "packages/helmd-blood/target/helmd-blood");
  const bunBin = process.env.HELM_BLOOD_BUN || process.execPath;
  const upstreamCli = resolve(repoRoot, "packages/daemon/src/cli.ts");
  const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "helm-w2-stress-"));
  const homeDir = join(root, "home");
  const dataDir = join(root, "data");
  const dbPath = join(dataDir, "helm.db");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const ownerToken = `stress_owner_${Date.now()}`;

  try {
    const t0 = performance.now();

    // Phase 1: 2,500 concurrent writes (1,250 quietTime.set + 1,250 projects.update) + 2 Blood worker traps
    const srv1 = await startOnExistingDir(bloodBin, bunBin, upstreamCli, homeDir, dataDir, dbPath, ownerToken);
    const created = await srv1.rpcRaw("projects.create", { name: "Stress Project", description: "init" });
    assert(created.status === 200 && created.body.ok, "projects.create failed");
    const projId = ((created.body.result as { project: { id: string } }).project).id;

    const p1 = await runBurst(srv1, ownerToken, projId, 0, 1250);
    // Full daemon + TypeScript restart right at the 2,500-write midpoint!
    await srv1.stop();

    // Phase 2: restart on the EXACT SAME DB and run 2,500 MORE concurrent writes + 2 Blood worker traps!
    const srv2 = await startOnExistingDir(bloodBin, bunBin, upstreamCli, homeDir, dataDir, dbPath, ownerToken);
    const p2 = await runBurst(srv2, ownerToken, projId, 1250, 1250);

    const elapsedMs = Math.round(performance.now() - t0);

    // 1. Audit entire op_log directly in SQLite
    const db = new Database(dbPath, { readonly: true });
    const ops = db
      .query("SELECT pod_id, pod_seq, hlc, op_id, kind, entity_id, payload_json, prev_hash, hash FROM op_log ORDER BY pod_seq ASC")
      .all() as Array<{
      pod_id: string;
      pod_seq: number;
      hlc: string;
      op_id: string;
      kind: string;
      entity_id: string;
      payload_json: string;
      prev_hash: string;
      hash: string;
    }>;
    const finalQtA = (db.query("SELECT value_json FROM settings WHERE key = 'quiet_time'").get() as { value_json: string }).value_json;
    const finalProjA = (db.query("SELECT description FROM projects WHERE id = ?").get(projId) as { description: string }).description;
    db.close();

    let seqGaps = 0;
    let prevHashBroken = 0;
    let hashMismatches = 0;
    let hlcRegressions = 0;
    let lastNonSeedHlc = "";

    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]!;
      if (op.pod_seq !== i + 1) seqGaps++;
      if (i > 0 && op.prev_hash !== ops[i - 1]!.hash) prevHashBroken++;
      const unsignedObj = {
        entityId: op.entity_id,
        hlc: op.hlc,
        kind: op.kind,
        opId: op.op_id,
        payload: JSON.parse(op.payload_json),
        podId: op.pod_id,
        prevHash: op.prev_hash,
        seq: op.pod_seq,
      };
      if (sha256Hex(op.prev_hash + canonicalJson(unsignedObj)) !== op.hash) hashMismatches++;
      if (!op.hlc.startsWith("0000000000000.")) {
        if (lastNonSeedHlc && op.hlc <= lastNonSeedHlc) hlcRegressions++;
        lastNonSeedHlc = op.hlc;
      }
    }

    // 2. Replicate ALL 5,000+ ops to a second computer (Pod B) over a throwaway Hub and compare state byte-for-byte!
    const hub = await startThrowawayHub();
    const podB: SpawnedHelmd = await startHelmd({
      cmdOverride: [bloodBin, "--bun", bunBin, "--upstream-cli", upstreamCli],
      extraEnv: { HELM_BLOOD_BUN: bunBin },
    });
    let podBOpCount = 0;
    let replMatched = false;
    try {
      const inviteLink = await hub.createInvite("stress@example.test", "Stress User");
      const jA = await srv2.rpcRaw("hub.join", { link: inviteLink });
      assert(jA.status === 200 && jA.body.ok, `podA hub.join failed: ${JSON.stringify(jA.body)}`);

      const inv = await srv2.rpcRaw("hub.devices.invite", {});
      assert(inv.status === 200 && inv.body.ok, `podA hub.devices.invite failed`);
      const devUrl = (inv.body.result as { url: string }).url;
      await podB.rpc("hub.join", { link: devUrl });

      // Push all ops from podA to Hub, pull into podB (may take multiple pages if > batch size)
      for (let round = 0; round < 5; round++) {
        await srv2.rpcRaw("hub.syncNow", {});
        await podB.rpc("hub.syncNow", {});
        const bDb = new Database(podB.dbPath, { readonly: true });
        podBOpCount = (bDb.query("SELECT COUNT(*) AS c FROM op_log WHERE pod_id = ?").get(ops[0]!.pod_id) as { c: number }).c;
        const bQt = (bDb.query("SELECT value_json FROM settings WHERE key = 'quiet_time'").get() as { value_json: string } | null)?.value_json;
        const bProj = (bDb.query("SELECT description FROM projects WHERE id = ?").get(projId) as { description: string } | null)?.description;
        bDb.close();
        if (podBOpCount >= ops.length && bQt === finalQtA && bProj === finalProjA) {
          replMatched = true;
          break;
        }
        await Bun.sleep(200);
      }
      // Also verify Blood worker on Pod B reads the exact replicated quietTime over RPC!
      const qtViaBloodB = await podB.rpc<{ config: Record<string, unknown> }>("quietTime.get");
      assert(
        canonicalJson(qtViaBloodB.config) === canonicalJson(JSON.parse(finalQtA)),
        `Pod B Blood quietTime.get mismatch: got ${canonicalJson(qtViaBloodB.config)} vs expected ${canonicalJson(JSON.parse(finalQtA))}`,
      );
    } finally {
      await podB.stop();
      await hub.stop();
      await srv2.stop();
    }

    const totalSettingOk = p1.settingOk + p2.settingOk;
    const totalSettingErr = p1.settingErr + p2.settingErr;
    const totalCoreOk = p1.coreOk + p2.coreOk;
    const totalCoreErr = p1.coreErr + p2.coreErr;
    const totalWsQuiet = p1.wsQuietEvents + p2.wsQuietEvents;

    const summary = {
      label: "one-writer-rule-AFTER",
      totalRequested: 5000,
      elapsedMs,
      settingOk: totalSettingOk,
      settingErr: totalSettingErr,
      coreOk: totalCoreOk,
      coreErr: totalCoreErr,
      wsQuietEvents: totalWsQuiet,
      opLogCount: ops.length,
      seqGaps,
      prevHashBroken,
      hashMismatches,
      hlcRegressions,
      podBOpCount,
      replMatched,
    };
    console.log(JSON.stringify(summary, null, 2));

    assert(totalSettingOk === 2500 && totalSettingErr === 0, "setting write failures");
    assert(totalCoreOk === 2500 && totalCoreErr === 0, "core write failures");
    assert(totalWsQuiet === 2500, `expected 2500 /ws quiet_time.changed events, got ${totalWsQuiet}`);
    assert(seqGaps === 0 && prevHashBroken === 0 && hashMismatches === 0 && hlcRegressions === 0, "op_log chain/HLC failure");
    assert(replMatched, `Hub replication did not converge: podB=${podBOpCount} vs podA=${ops.length}`);
    console.log("\nONE-WRITER RULE 5,000-WRITE STRESS + RESTART + REPLICATION PROOF PASSED.");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
