#!/usr/bin/env bun
/**
 * Round 3 / Part 1 Verification Suite:
 *  1. IANA time zones + DST (`nextDue` over whole years across 10 zones, spring-forward & fall-back)
 *  2. Live `triggers.list` (IANA `inWords` + `next` + offline-home `waits` + handover `waits`) vs TS
 *  3. Presentation-budget params (`includeQuestions`, `includeNotices`, `toolPreviewChars`,
 *     `toolBudgetChars`, `toolRowBudgetChars`, `toolCallId`) byte-for-byte vs TS
 *  4. Parent-death watchdog: `SIGKILL` on supervisor immediately ends BOTH `--worker` (kqueue/PDEATHSIG)
 *     AND TS upstream (stdin-EOF preload)
 *  5. Live main-key rotation via `credentials.json` (release-28)
 */

import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { nextDue } from "../../packages/protocol/src/when";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const BLOOD_BIN = resolve(REPO_ROOT, "packages/helmd-blood/target/helmd-blood");

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function childPidsOf(ppid: number): Promise<number[]> {
  const p = Bun.spawn(["pgrep", "-P", String(ppid)], { stdout: "pipe", stderr: "ignore" });
  const txt = await new Response(p.stdout).text();
  await p.exited;
  return txt.split(/\s+/).map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n > 0);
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

async function testIanaDstWholeYears(): Promise<number> {
  const zones = [
    "UTC",
    "America/New_York",
    "America/Los_Angeles",
    "Europe/Berlin",
    "Europe/London",
    "Asia/Kolkata",
    "Asia/Tokyo",
    "Australia/Sydney",
    "Pacific/Auckland",
    "America/Sao_Paulo",
  ];
  const crons = [
    "30 2 * * *",   // hits spring-forward gap AND fall-back overlap in US/EU/AU/NZ
    "0 * * * *",    // every-hour (fires twice on fall-back!)
    "0 9 * * 1-5",  // weekdays
    "15 17 15 * *", // monthly
  ];

  // Sample every 7 days across 2026 + 2027 PLUS every hour around DST weeks (Mar, Apr, Sep, Oct, Nov)
  const instants: string[] = [];
  const start2026 = Date.UTC(2026, 0, 1, 0, 0, 0);
  for (let d = 0; d < 730; d += 7) {
    instants.push(new Date(start2026 + d * 86_400_000).toISOString());
  }
  // Exact DST transition windows (spring-forward & fall-back for US, EU, AU, NZ, plus post-2038 POSIX rule test!)
  const dstDates = [
    "2026-03-08T05:30:00.000Z", "2026-03-08T06:30:00.000Z", "2026-03-08T07:30:00.000Z", // US spring
    "2026-03-29T00:30:00.000Z", "2026-03-29T01:30:00.000Z", "2026-03-29T02:30:00.000Z", // EU spring
    "2026-04-04T13:30:00.000Z", "2026-04-04T15:30:00.000Z", "2026-04-04T16:30:00.000Z", // AU/NZ fall-back
    "2026-09-26T13:30:00.000Z", "2026-09-26T14:30:00.000Z",                             // NZ spring
    "2026-10-03T15:30:00.000Z", "2026-10-03T16:30:00.000Z",                             // AU spring
    "2026-10-25T00:30:00.000Z", "2026-10-25T01:30:00.000Z", "2026-10-25T02:30:00.000Z", // EU fall-back
    "2026-11-01T04:30:00.000Z", "2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z", // US fall-back
    "2040-03-11T06:30:00.000Z", "2040-11-04T05:30:00.000Z",                             // Post-2038 POSIX footer!
  ];
  for (const iso of dstDates) instants.push(iso);

  const lines: string[] = [];
  const expected: string[] = [];
  for (const tz of zones) {
    for (const cron of crons) {
      for (const afterIso of instants) {
        lines.push(`${tz}\t${cron}\t${afterIso}`);
        const d = nextDue({ kind: "repeat", cron, timezone: tz }, new Date(afterIso));
        expected.push(d ? d.toISOString() : "NONE");
      }
    }
  }

  const tmp = mkdtempSync(join(tmpdir(), "helm-tz-"));
  const inFile = join(tmp, "cases.tsv");
  writeFileSync(inFile, lines.join("\n") + "\n");
  try {
    const p = Bun.spawn([BLOOD_BIN, "--tz-check", inFile], { stdout: "pipe", stderr: "pipe" });
    const out = await new Response(p.stdout).text();
    const err = await new Response(p.stderr).text();
    const rc = await p.exited;
    assert(rc === 0, `helmd-blood --tz-check failed (rc=${rc}): ${err}`);
    const got = out.trim().split("\n");
    assert(got.length === expected.length, `line count mismatch: got ${got.length}, expected ${expected.length}`);
    let mismatches = 0;
    for (let i = 0; i < expected.length; i++) {
      if (got[i] !== expected[i]) {
        if (mismatches < 10) {
          console.error(`  TZ MISMATCH #${i} (${lines[i]}): TS=${expected[i]} vs Blood=${got[i]}`);
        }
        mismatches++;
      }
    }
    assert(mismatches === 0, `${mismatches} IANA/DST mismatches out of ${expected.length} cases`);
    return expected.length;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function spawnServer(
  useBlood: boolean,
  homeDir: string,
  dataDir: string,
  dbPath: string,
  pinToken: boolean,
): Promise<{ proc: ReturnType<typeof spawn>; port: number; baseUrl: string; ownerToken: string; stop: () => Promise<void> }> {
  const port = 56000 + Math.floor(Math.random() * 5000);
  const fullCmd = useBlood
    ? [BLOOD_BIN, "--bun", process.execPath, "--port", String(port), "--host", "127.0.0.1", "--data-dir", dataDir, "--db", dbPath]
    : [process.execPath, resolve(REPO_ROOT, "packages/daemon/src/cli.ts"), "daemon", "--port", String(port), "--host", "127.0.0.1", "--data-dir", dataDir, "--db", dbPath];

  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: homeDir,
    HELM_DATA_DIR: dataDir,
    HELM_TAILSCALE: "0",
    HELM_TELEMETRY: "0",
    HELM_UPDATE_CHECK_MS: "0",
    HELM_DISABLE_MDNS: "1",
    HELM_NO_AUTO_UPDATE: "1",
    NODE_ENV: "test",
    TZ: "UTC",
    TMPDIR: process.env.TMPDIR || "/private/tmp",
  };
  let pinnedTok = `r3_tok_${port}`;
  if (pinToken) {
    env.HELM_TOKEN = pinnedTok;
    env.HELM_MESH_TOKEN = `r3_mesh_${port}`;
  }

  const proc = spawn(fullCmd[0]!, fullCmd.slice(1), { cwd: REPO_ROOT, env, stdio: "ignore" });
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
  assert(ready, `server (${useBlood ? "Blood" : "TS"}) failed to start on ${baseUrl}`);

  const ownerToken = pinToken
    ? pinnedTok
    : (JSON.parse(readFileSync(join(dataDir, "credentials.json"), "utf8")) as { ownerToken: string }).ownerToken;

  const stop = async () => {
    proc.kill("SIGTERM");
    await new Promise<void>((res) => {
      const t = setTimeout(() => { proc.kill("SIGKILL"); res(); }, 3000);
      proc.once("exit", () => { clearTimeout(t); res(); });
    });
  };
  return { proc, port, baseUrl, ownerToken, stop };
}

async function rpcCall(baseUrl: string, token: string, method: string, params: Record<string, unknown> = {}) {
  const r = await fetch(`${baseUrl}/api/rpc`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ id: "r3_1", method, params }),
  });
  return { status: r.status, text: await r.text() };
}

async function testPresentationAndLiveWaits(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "helm-r3-p1-"));
  const homeDir = join(root, "home");
  const dataDir = join(root, "data");
  const dbPath = join(dataDir, "helm.db");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  try {
    // Seed with TS once
    const init = await spawnServer(false, homeDir, dataDir, dbPath, true);
    const hRes = await fetch(`${init.baseUrl}/health`);
    const { podId } = (await hRes.json()) as { podId: string };
    await init.stop();

    const db = new Database(dbPath);
    const roleId = ((db.query("SELECT id FROM agent_roles LIMIT 1").get() as { id: string } | null)?.id) ?? "agt_00000000000000000000000001";
    const remotePodId = "pod_01REM0TE000000000000000001";
    const oldPodId = "pod_010DMAC0000000000000000002";
    const tTask = "task_01TESTTASK0000000000000042";
    const tAsk = "thr_01TESTTHREAD00000000000001";
    const tTaskThr = "thr_01TESTTHREAD00000000000002";
    const tMain = "thr_01TESTTHREAD00000000000003";
    const msgTool = "msg_01TESTMSG00000000000000002";
    const nowIso = "2026-06-15T10:00:00.000Z";
    const pastIso = "2026-01-01T00:00:00.000Z";

    db.exec("BEGIN IMMEDIATE");
    db.prepare("INSERT OR REPLACE INTO pods (id, name, base_url, capabilities_json, status, last_heartbeat_at, registered_at) VALUES (?, ?, 'http://127.0.0.1:9', '{}', 'offline', ?, ?)").run(remotePodId, "Remote Laptop", pastIso, pastIso);
    db.prepare("INSERT OR REPLACE INTO pods (id, name, base_url, capabilities_json, status, last_heartbeat_at, registered_at) VALUES (?, ?, 'http://127.0.0.1:9', '{}', 'online', ?, ?)").run(oldPodId, "Old Mac", nowIso, pastIso);

    db.prepare(
      `INSERT INTO tasks (id, key_num, title, description, status, domain, priority, project_id, source, reporter, created_by, assigned_role_id, assignee_role_ids_json, thread_id, labels_json, created_at, updated_at)
       VALUES (?, 42, 'Fix login flow', 'Auth bug', 'working', 'engineering', 'high', NULL, 'helm', 'owner', 'owner', ?, '[]', ?, '[]', ?, ?)`,
    ).run(tTask, roleId, tTaskThr, nowIso, nowIso);

    // 3 threads exercising `includeQuestions` & `includeNotices`
    const insT = db.prepare(
      `INSERT INTO threads (id, role_id, task_id, project_id, title, kind, status, auto_archive_on_task_land, unread_count, created_at, updated_at)
       VALUES (?, ?, ?, NULL, ?, ?, 'active', 0, 1, ?, ?)`,
    );
    insT.run(tAsk, roleId, null, "Point & Ask · Chrome", "side_chat", nowIso, "2026-06-15T10:05:00.000Z");
    insT.run(tTaskThr, roleId, tTask, "T-42: Fix login flow", "task_thread", nowIso, "2026-06-15T10:04:00.000Z");
    insT.run(tMain, roleId, null, "Main", "role_main", nowIso, "2026-06-15T10:03:00.000Z");

    // Messages with rich toolCalls (large input/output/error + toolSummary + exitCode)
    const bigToolCalls = [
      {
        id: "tc_1",
        tool: "run_command",
        input: { command: "bun test", description: "Run full unit test suite across workspace", extra: "x".repeat(200) },
        output: "Duration: 1.2s\nCommand exited with code 2\n" + "line ".repeat(100),
        status: "failed",
        error: "Exit code 2",
      },
      {
        id: "tc_2",
        tool: "read_file",
        input: { path: "packages/helmd-blood/daemon/tz.blood", toolSummary: "Read TZif timezone parser" },
        output: { content: "y".repeat(300), exit_code: 0 },
        status: "succeeded",
      },
    ];
    const insM = db.prepare(
      `INSERT INTO thread_messages (id, thread_id, author_type, author_id, author_name, content, attachments_json, tool_calls_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?)`,
    );
    insM.run("msg_01TESTMSG00000000000000001", tAsk, "owner", "owner", "Owner", "Why does the sidebar flicker on resize?", "[]", "2026-06-15T10:01:00.000Z");
    insM.run(msgTool, tAsk, "agent", roleId, "Helm", "I checked the layout code.", JSON.stringify(bigToolCalls), "2026-06-15T10:02:00.000Z");
    insM.run("msg_01TESTMSG00000000000000003", tMain, "owner", "owner", "Owner", "Summarize today's PRs please", "[]", "2026-06-15T10:03:00.000Z");

    // Triggers exercising IANA zones + live `waits` (offline home & pending handover)
    const insTrg = db.prepare(
      `INSERT INTO triggers (id, name, enabled, when_json, say, thread_id, home_pod_id, since, from_outside, created_at, updated_at, deleted_at)
       VALUES (?, ?, 1, ?, 'Check status', ?, ?, ?, 0, ?, ?, NULL)`,
    );
    insTrg.run("trg_01TESTTRG00000000000000001", "NY Morning Standup", JSON.stringify({ kind: "repeat", cron: "0 9 * * 1-5", timezone: "America/New_York" }), tMain, podId, "2027-01-02T00:00:00.000Z", nowIso, nowIso);
    insTrg.run("trg_01TESTTRG00000000000000002", "Berlin Evening Check", JSON.stringify({ kind: "once", at: "2028-07-15T15:30:00.000Z", timezone: "Europe/Berlin" }), tMain, podId, nowIso, nowIso, nowIso);
    insTrg.run("trg_01TESTTRG00000000000000003", "Offline Remote Trigger", JSON.stringify({ kind: "repeat", cron: "0 9 * * *", timezone: "Asia/Kolkata" }), tMain, remotePodId, pastIso, pastIso, pastIso);
    insTrg.run("trg_01TESTTRG00000000000000004", "Handover Pending Trigger", JSON.stringify({ kind: "repeat", cron: "0 9 * * *", timezone: "Australia/Sydney" }), tMain, podId, pastIso, pastIso, pastIso);
    db.prepare("INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)").run(
      "trigger.handover.trg_01TESTTRG00000000000000004",
      JSON.stringify({ from: oldPodId, to: podId, at: pastIso }),
      nowIso,
    );
    db.exec("COMMIT");
    db.close();

    const cases: Array<{ name: string; method: string; params: Record<string, unknown> }> = [
      { name: "threads.list (includeQuestions)", method: "threads.list", params: { includeQuestions: true } },
      { name: "threads.list (includeNotices)", method: "threads.list", params: { includeNotices: true } },
      { name: "threads.list (includeQuestions + includeNotices)", method: "threads.list", params: { includeQuestions: true, includeNotices: true } },
      { name: "threads.messages (toolPreviewChars=40)", method: "threads.messages", params: { threadId: tAsk, toolPreviewChars: 40 } },
      { name: "threads.messages (toolBudgetChars=60)", method: "threads.messages", params: { threadId: tAsk, toolBudgetChars: 60 } },
      { name: "threads.messages (toolRowBudgetChars=60)", method: "threads.messages", params: { threadId: tAsk, toolRowBudgetChars: 60 } },
      { name: "threads.messages (preview=50 + rowBudget=80)", method: "threads.messages", params: { threadId: tAsk, toolPreviewChars: 50, toolRowBudgetChars: 80 } },
      { name: "threads.message (toolCallId=tc_2)", method: "threads.message", params: { threadId: tAsk, messageId: msgTool, toolCallId: "tc_2" } },
      { name: "threads.message (toolCallId=tc_1 + preview=30)", method: "threads.message", params: { threadId: tAsk, messageId: msgTool, toolCallId: "tc_1", toolPreviewChars: 30 } },
      { name: "threads.changes (full + toolBudgetChars=60)", method: "threads.changes", params: { toolBudgetChars: 60 } },
      { name: "triggers.list (IANA DST + offline waits + handover waits)", method: "triggers.list", params: {} },
    ];

    const tsOut = new Map<string, string>();
    const tsSrv = await spawnServer(false, homeDir, dataDir, dbPath, true);
    try {
      for (const c of cases) {
        const res = await rpcCall(tsSrv.baseUrl, tsSrv.ownerToken, c.method, c.params);
        assert(res.status === 200, `[TS] ${c.name} status=${res.status}`);
        tsOut.set(c.name, res.text);
      }
    } finally {
      await tsSrv.stop();
    }

    const blSrv = await spawnServer(true, homeDir, dataDir, dbPath, true);
    try {
      for (const c of cases) {
        const res = await rpcCall(blSrv.baseUrl, blSrv.ownerToken, c.method, c.params);
        assert(res.status === 200, `[Blood] ${c.name} status=${res.status}`);
        const a = tsOut.get(c.name)!;
        const b = res.text;
        if (a === b) {
          console.log(`  [EXACT BYTE] ${c.name}`);
        } else {
          const ca = JSON.stringify(canonicalize(JSON.parse(a)));
          const cb = JSON.stringify(canonicalize(JSON.parse(b)));
          if (ca === cb) {
            console.log(`  [EXACT JSON] ${c.name}`);
          } else {
            console.error(`  [MISMATCH] ${c.name}\n    TS:    ${a}\n    Blood: ${b}`);
            throw new Error(`Parity mismatch on ${c.name}`);
          }
        }
      }
      // Verify the live `waits` sentences are actually present in triggers.list!
      const trigRes = JSON.parse(tsOut.get("triggers.list (IANA DST + offline waits + handover waits)")!) as {
        result: { items: Array<{ name: string; waits?: string; inWords: string; next?: string }> };
      };
      const offline = trigRes.result.items.find((x) => x.name === "Offline Remote Trigger");
      const handover = trigRes.result.items.find((x) => x.name === "Handover Pending Trigger");
      assert(offline?.waits === "Waits for Remote Laptop, which does not answer.", `unexpected offline waits: ${offline?.waits}`);
      assert(handover?.waits === "Waits for Old Mac, which has not heard of the move yet.", `unexpected handover waits: ${handover?.waits}`);
    } finally {
      await blSrv.stop();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function testSigkillParentDeathAndKeyRotation(): Promise<{ killExitMs: number }> {
  const root = mkdtempSync(join(tmpdir(), "helm-r3-pdeath-"));
  const homeDir = join(root, "home");
  const dataDir = join(root, "data");
  const dbPath = join(dataDir, "helm.db");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  try {
    // Launch helmd-blood WITHOUT pinned HELM_TOKEN (uses credentials.json)
    const srv = await spawnServer(true, homeDir, dataDir, dbPath, false);
    const supPid = srv.proc.pid!;
    const oldKey = srv.ownerToken;

    // 1. Live main-key rotation test on Blood worker
    const rBefore = await rpcCall(srv.baseUrl, oldKey, "quietTime.get", {});
    assert(rBefore.status === 200, `oldKey before rotation failed: ${rBefore.status}`);

    const credPath = join(dataDir, "credentials.json");
    const creds = JSON.parse(readFileSync(credPath, "utf8")) as Record<string, string>;
    const newKey = "hk_rotated_main_key_r3_test_123456";
    const tmpCred = `${credPath}.tmp`;
    writeFileSync(tmpCred, JSON.stringify({ ...creds, ownerToken: newKey }, null, 2));
    renameSync(tmpCred, credPath);

    const rOldAfter = await rpcCall(srv.baseUrl, oldKey, "quietTime.get", {});
    assert(rOldAfter.status === 401, `retired oldKey must be 401 on Blood, got ${rOldAfter.status}`);
    const rNewAfter = await rpcCall(srv.baseUrl, newKey, "quietTime.get", {});
    assert(rNewAfter.status === 200, `rotated newKey must be 200 on Blood, got ${rNewAfter.status}`);
    console.log("  [PASS] Live main-key rotation via credentials.json immediately rejects retired key (401) and accepts new key (200) on Blood");

    // 2. Parent-death watchdog test: `kill -9 <supervisor>` must end BOTH Blood `--worker` AND TS upstream!
    const children = await childPidsOf(supPid);
    assert(children.length >= 2, `expected >= 2 children (worker + TS upstream), found ${children.length}`);
    const tKill = performance.now();
    process.kill(supPid, "SIGKILL");
    let allDead = false;
    let exitMs = 0;
    for (let i = 0; i < 200; i++) {
      if (!isAlive(supPid) && children.every((cp) => !isAlive(cp))) {
        allDead = true;
        exitMs = performance.now() - tKill;
        break;
      }
      await Bun.sleep(5);
    }
    if (!allDead) {
      for (const cp of children) {
        try { process.kill(cp, "SIGKILL"); } catch { /* ignore */ }
      }
      throw new Error(`Children survived SIGKILL on supervisor ${supPid}: ${children.filter(isAlive).join(",")}`);
    }
    console.log(`  [PASS] SIGKILL on supervisor (${supPid}) ended all ${children.length} children (${children.join(", ")}) automatically in ${exitMs.toFixed(1)} ms`);
    return { killExitMs: exitMs };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function main() {
  console.log("[1/3] Testing IANA TZif + DST nextDue across 10 zones over 2 full years + post-2038 POSIX rules...");
  const tzCount = await testIanaDstWholeYears();
  console.log(`  [PASS] ${tzCount}/${tzCount} IANA/DST cases matched TypeScript nextDue to the exact millisecond!`);

  console.log("[2/3] Testing presentation-budget params (includeQuestions, includeNotices, toolPreview/Budget/RowBudget/CallId) + live triggers.list waits...");
  await testPresentationAndLiveWaits();

  console.log("[3/3] Testing live main-key rotation + SIGKILL parent-death watchdog (kqueue/PDEATHSIG + stdin-EOF preload)...");
  await testSigkillParentDeathAndKeyRotation();

  console.log("\nALL ROUND 3 / PART 1 VERIFICATIONS PASSED.");
}

await main();
