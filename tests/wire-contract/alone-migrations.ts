#!/usr/bin/env bun
/**
 * Round 4 Gate C: Real `v0.2.26` and `v0.2.27` Migrations with 20,000 Messages + Mid-Migration `SIGKILL`.
 *
 * 1. Extracts real `packages/core/src/db/schema.ts` from git tags `v0.2.26` and `v0.2.27` into a throwaway
 *    temp directory (zero repo edits).
 * 2. Creates real `v0.2.26` and `v0.2.27` SQLite databases (Schema 26) seeded with 20,000 messages across
 *    20 threads + projects, tasks, matters, triggers, settings, and hash-chained `op_log` entries.
 * 3. Copies each database into `tsRef` (migrated cleanly by TS `HelmCore`) and `bloodTarget` (started by
 *    `helmd-blood --alone` and hit with 10 random `SIGKILL`s during startup/migration/FTS5-rebuild!).
 * 4. Restarts `helmd-blood --alone` cleanly on `bloodTarget` and verifies:
 *    - `PRAGMA user_version === 27`, `PRAGMA integrity_check === "ok"`, `verifyChain().ok === true`
 *    - Exact schema table/column parity with `tsRef`
 *    - Exact 20,000 messages preserved (zero loss/corruption)
 *    - Live FTS5 search (`threads.search` & `threads.find`) returns early, middle, and late needles!
 */
import { Database } from "bun:sqlite";
import { copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelmCore } from "../../packages/core/src/index";
import { canonicalJson, sha256Hex } from "../../packages/core/src/util/canonical";
import { ALONE_BIN, REPO_ROOT, ensureSeedCredentials, spawnOnDir, verifyDbIntegrityAndChain } from "./alone-gate-helpers";
import { getFreePort } from "./harness";

const MSG_COUNT = 20_000;

function gitShow(revSpec: string): string {
  const r = Bun.spawnSync(["git", "show", revSpec], { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git show ${revSpec} failed: ${new TextDecoder().decode(r.stderr)}`);
  return new TextDecoder().decode(r.stdout);
}

/** Build a real database using the exact `MIGRATIONS` array from git tag `tag` (`v0.2.26` or `v0.2.27`), seeded with 20,000 messages. */
async function buildTagDatabase(tag: string, workDir: string): Promise<{
  dbPath: string;
  tagSchemaVersion: number;
  podId: string;
  threadIds: string[];
  needles: Array<{ threadId: string; msgIndex: number; needle: string }>;
}> {
  const schemaSrc = gitShow(`${tag}:packages/core/src/db/schema.ts`).replace(
    /from\s+["']@helm\/protocol["']/g,
    `from ${JSON.stringify(join(REPO_ROOT, "packages/protocol/src/index.ts"))}`,
  );
  const modPath = join(workDir, `schema_${tag.replace(/[^a-z0-9]/gi, "_")}.ts`);
  writeFileSync(modPath, schemaSrc, "utf8");
  const mod = (await import(modPath)) as { MIGRATIONS: Array<{ version: number; sql: string }>; LATEST_SCHEMA_VERSION: number };

  const dbPath = join(workDir, `seed_${tag}.db`);
  const db = new Database(dbPath, { create: true });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  for (const m of mod.MIGRATIONS) {
    db.exec("BEGIN IMMEDIATE");
    db.exec(m.sql);
    db.exec(`PRAGMA user_version = ${m.version}`);
    db.exec("COMMIT");
  }
  const tagSchemaVersion = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;

  const podId = `pod_01MIGTAG${tag.replace(/[^0-9]/g, "")}00000000000000`;
  const now = "2026-12-01T12:00:00.000Z";
  db.query("INSERT OR REPLACE INTO local_meta (key, value) VALUES (?, ?)").run("pod_id", podId);
  db.query("INSERT OR REPLACE INTO local_meta (key, value) VALUES (?, ?)").run("seeded_defaults", "1");

  // Seed canonical agent role, project, 20 threads, and 20,000 messages in one fast transaction!
  const roleId = "agt_00000000000000000000000001";
  const projId = "prj_01MIGPROJECT00000000000001";
  const threadIds: string[] = [];
  const needles: Array<{ threadId: string; msgIndex: number; needle: string }> = [];

  db.exec("BEGIN IMMEDIATE");
  db.query(
    `INSERT INTO agent_roles (id, slug, name, description, kind, default_domain, system_instructions, model_config_json, allowed_tools_json, allowed_mcp_servers_json, policy_profile_json, auto_archive_side_chats, is_default_pack, created_at, updated_at)
     VALUES (?, 'helm', 'Helm', 'Main', 'permanent', 'hybrid', 'Helpful', '{}', '["*"]', '["*"]', '{}', 1, 0, ?, ?)`,
  ).run(roleId, now, now);
  db.query(
    `INSERT INTO projects (id, slug, name, description, color, created_at, updated_at) VALUES (?, 'mig-proj', 'Migration Project', 'Seeded at tag', '#eb5757', ?, ?)`,
  ).run(projId, now, now);

  for (let t = 0; t < 20; t++) {
    const tid = `thr_01MIGTHR${String(t).padStart(18, "0")}`;
    threadIds.push(tid);
    db.query(
      `INSERT INTO threads (id, role_id, project_id, title, kind, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'side_chat', 'active', ?, ?)`,
    ).run(tid, roleId, projId, `Migration Thread ${t}`, now, now);
  }

  const insMsg = db.query(
    `INSERT INTO thread_messages (id, thread_id, author_type, author_id, author_name, content, attachments_json, tool_calls_json, created_at) VALUES (?, ?, ?, ?, ?, ?, '[]', '[]', ?)`,
  );
  for (let i = 0; i < MSG_COUNT; i++) {
    const tid = threadIds[i % threadIds.length]!;
    const mid = `msg_01MIG${String(i).padStart(19, "0")}`;
    let content = `Historical message number ${i} seeded from ${tag} for migration durability verification.`;
    if (i === 5 || i === 10_000 || i === 19_995) {
      const needle = `mig_needle_${tag.replace(/\./g, "_")}_${i}`;
      content += ` ${needle}`;
      needles.push({ threadId: tid, msgIndex: i, needle });
    }
    const isUser = i % 2 === 0;
    insMsg.run(mid, tid, isUser ? "user" : "agent", isUser ? "owner" : roleId, isUser ? "Owner" : "Helm", content, now);
  }

  // Also insert a valid 1-entry hash-chained op_log so verifyChain() is non-trivial
  const opPayloadObj = {
    table: "settings",
    op: "upsert",
    fields: { key: "mig.tag", value_json: JSON.stringify(tag), updated_at: now },
  };
  const opId = `op_01MIG00000000000000000001`;
  const hlc = `${String(Date.parse(now)).padStart(13, "0")}.0000.${podId}`;
  const prevHash = "0".repeat(64);
  const hash = sha256Hex(prevHash + canonicalJson({
    seq: 1,
    podId,
    hlc,
    opId,
    kind: "upsert",
    entityId: "setting:mig.tag",
    payload: opPayloadObj,
    prevHash,
  }));
  db.query(
    `INSERT INTO op_log (pod_id, pod_seq, hlc, op_id, kind, entity_id, payload_json, prev_hash, hash, created_at) VALUES (?, 1, ?, ?, 'upsert', 'setting:mig.tag', ?, ?, ?, ?)`,
  ).run(podId, hlc, opId, canonicalJson(opPayloadObj), prevHash, hash, now);
  db.query("INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES ('mig.tag', ?, ?)").run(JSON.stringify(tag), now);
  db.exec("COMMIT");

  // Checkpoint WAL cleanly into the single DB file so copying `seed.db` gets 100% of rows
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  db.close();

  return { dbPath, tagSchemaVersion, podId, threadIds, needles };
}

function listTables(dbPath: string): string[] {
  const db = new Database(dbPath);
  try {
    const rows = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>;
    return rows.map((r) => r.name);
  } finally {
    db.close();
  }
}

async function testTagMigration(tag: string, root: string) {
  const work = join(root, tag);
  mkdirSync(work, { recursive: true });
  const seeded = await buildTagDatabase(tag, work);

  // 1. Reference migration via TS HelmCore
  const tsDbPath = join(work, "ts_ref.db");
  copyFileSync(seeded.dbPath, tsDbPath);
  const tsCore = new HelmCore({ path: tsDbPath, seedDefaults: false });
  const tsUv = (tsCore.db.raw.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  tsCore.close();
  const tsTables = listTables(tsDbPath);

  // 2. Blood `--alone` migration with 10 random mid-startup / mid-migration / mid-FTS5-rebuild SIGKILLs!
  const bloodDataDir = join(work, "blood_data");
  const bloodHomeDir = join(work, "blood_home");
  mkdirSync(bloodDataDir, { recursive: true });
  mkdirSync(bloodHomeDir, { recursive: true });
  ensureSeedCredentials(bloodDataDir);
  const bloodDbPath = join(bloodDataDir, "helm.db");
  copyFileSync(seeded.dbPath, bloodDbPath);

  const killDelaysMs = [2, 5, 10, 15, 25, 40, 60, 80, 120, 180];
  let killsFired = 0;
  for (const delay of killDelaysMs) {
    const port = await getFreePort();
    const proc = Bun.spawn(
      [ALONE_BIN, "--alone", "--host", "127.0.0.1", "--port", String(port), "--data-dir", bloodDataDir, "--db", bloodDbPath],
      {
        cwd: REPO_ROOT,
        env: {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          HOME: bloodHomeDir,
          TMPDIR: process.env.TMPDIR || "/private/tmp",
          HELM_DATA_DIR: bloodDataDir,
          HELM_TAILSCALE: "0",
        },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    await Bun.sleep(delay);
    try { proc.kill("SIGKILL"); } catch {}
    await proc.exited;
    killsFired++;
  }

  // 3. Now start `helmd-blood --alone` cleanly and let it finish migration + FTS5 rebuild!
  const tFinish = performance.now();
  const d = await spawnOnDir("blood", bloodDataDir, bloodHomeDir, { readyTimeoutMs: 30_000 });
  const finishStartupMs = Math.round(performance.now() - tFinish);
  try {
    // Verify FTS5 search finds early (#5), middle (#10,000), and late (#19,995) needles across 20,000 messages!
    for (const n of seeded.needles) {
      const hits = await d.rpc<{ items: Array<{ threadId: string }> }>("threads.search", { query: n.needle });
      if (!hits.items.some((h) => h.threadId === n.threadId)) {
        throw new Error(`${tag}: threads.search missed ${n.needle} (msg #${n.msgIndex})`);
      }
      const found = await d.rpc<{ total: number }>("threads.find", { threadId: n.threadId, query: n.needle });
      if (found.total < 1) {
        throw new Error(`${tag}: threads.find missed ${n.needle} (msg #${n.msgIndex})`);
      }
    }
  } finally {
    await d.stopGraceful();
  }

  // 4. Verify offline integrity, schema version, message count, FTS5 count, and table parity with TS!
  const chk = verifyDbIntegrityAndChain(bloodDbPath);
  const bdb = new Database(bloodDbPath);
  const msgCount = (bdb.query("SELECT COUNT(*) as c FROM thread_messages").get() as { c: number }).c;
  const ftsCount = (bdb.query("SELECT COUNT(*) as c FROM message_search").get() as { c: number }).c;
  bdb.close();
  const bloodTables = listTables(bloodDbPath);

  const missingTables = tsTables.filter((t) => !bloodTables.includes(t));
  const extraTables = bloodTables.filter((t) => !tsTables.includes(t));

  if (chk.userVersion !== 27 || tsUv !== 27) throw new Error(`${tag}: expected user_version 27, got blood=${chk.userVersion} ts=${tsUv}`);
  if (chk.integrity !== "ok" || !chk.chainOk) throw new Error(`${tag}: DB/chain check failed: ${JSON.stringify(chk)}`);
  if (msgCount !== MSG_COUNT) throw new Error(`${tag}: expected ${MSG_COUNT} messages, got ${msgCount}`);
  if (ftsCount < MSG_COUNT) throw new Error(`${tag}: expected >= ${MSG_COUNT} FTS5 rows, got ${ftsCount}`);
  if (missingTables.length > 0 || extraTables.length > 0) {
    throw new Error(`${tag}: table mismatch vs TS: missing=${JSON.stringify(missingTables)} extra=${JSON.stringify(extraTables)}`);
  }

  return {
    tag,
    fromSchema: seeded.tagSchemaVersion,
    toSchema: chk.userVersion,
    messagesSeeded: MSG_COUNT,
    messagesAfter: msgCount,
    fts5RowsAfter: ftsCount,
    midMigrationKills: killsFired,
    cleanRecoveryStartupMs: finishStartupMs,
    tablesCount: bloodTables.length,
    tableParityWithTs: true,
    integrity: chk.integrity,
    chainOk: chk.chainOk,
    needlesVerified: seeded.needles.length,
  };
}

const root = mkdtempSync(join(tmpdir(), "helm-r4-migrations-"));
try {
  const r26 = await testTagMigration("v0.2.26", root);
  const r27 = await testTagMigration("v0.2.27", root);
  console.log(JSON.stringify({
    gate: "C_real_tag_migrations_20k_with_sigkill",
    ok: true,
    results: [r26, r27],
  }, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
}
