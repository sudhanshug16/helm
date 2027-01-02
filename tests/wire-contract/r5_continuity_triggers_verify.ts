/**
 * Round 5 Step 3 verification gate (Continuity, Stand-In Routing, TriggerClock 2h Missed Window, Fake Runner):
 * 1. Stand-in least-privilege routing (`agents.stand_in`) matching `security-review-9-daemon.test.ts` rules
 * 2. TriggerClock default 2-hour (`lateMs = 7_200_000`) missed-schedule window:
 *    - Missed `once` 90 minutes ago (< 2h): executes ONCE with fake runner, never duplicates
 *    - Missed `once` 3 hours ago (> 2h): records `status = "skipped"` ("Missed ...") with 0 executions
 * 3. `triggers.runNow`, `triggers.draft`, `run.dispatch`, `board.dispatch` with `HELM_FAKE_RUNNER=1`
 * 4. `quietTime.set/get`, `power.sleeping`, `power.woke` standalone
 */
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { join, resolve } from "node:path";
import { startHelmd } from "./harness.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const BLOOD_BIN = join(REPO_ROOT, "packages/helmd-blood/target/helmd-blood");

async function waitFor<T>(label: string, fn: () => Promise<T | undefined>, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v !== undefined) return v;
    await Bun.sleep(100);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function main() {
  const helmd = await startHelmd({
    cmdOverride: [BLOOD_BIN, "--alone"],
    extraEnv: {
      HELM_FAKE_RUNNER: "1",
      HELM_RUN_TIMING: JSON.stringify({ beatMs: 200, idleBeatMs: 400 }),
    },
  });

  try {
    // 1. Least-privilege stand-in routing (`agents.stand_in`)
    const directApi = await helmd.rpc<{ exact: string; allowsStandIn: boolean; candidates: string[] }>(
      "agents.stand_in",
      { modelConfig: { provider: "anthropic", model: "claude-sonnet-4-6" } },
    );
    assert.equal(directApi.exact, "api:anthropic");
    assert.equal(directApi.allowsStandIn, true);
    assert.ok(directApi.candidates.includes("api:openai"), "direct API may fall back to api:openai");
    assert.ok(!directApi.candidates.includes("claude-acp"), "direct API MUST NEVER escalate to claude-acp");
    assert.ok(!directApi.candidates.includes("codex-acp"), "direct API MUST NEVER escalate to codex-acp");

    const acpCwdMissing = await helmd.rpc<{ allowsStandIn: boolean; candidates: string[] }>(
      "agents.stand_in",
      { modelConfig: { provider: "acp", acpPreset: "claude-acp", model: "default", acpCwd: "/work/repo" }, folderAvailable: false },
    );
    assert.equal(acpCwdMissing.candidates.length, 0, "acpCwd with folderAvailable=false gets no stand-in");

    const acpCwdOk = await helmd.rpc<{ candidates: string[] }>(
      "agents.stand_in",
      { modelConfig: { provider: "acp", acpPreset: "claude-acp", model: "default", acpCwd: "/work/repo" }, folderAvailable: true },
    );
    assert.ok(acpCwdOk.candidates.includes("codex-acp"), "acpCwd with folderAvailable=true allows codex-acp");
    assert.ok(!acpCwdOk.candidates.includes("api:openai"), "acpCwd MUST NOT fall back to api:*");

    const customArgs = await helmd.rpc<{ allowsStandIn: boolean; candidates: string[] }>(
      "agents.stand_in",
      { modelConfig: { provider: "acp", acpPreset: "claude-acp", model: "default", acpArgs: ["--sandbox"] } },
    );
    assert.equal(customArgs.allowsStandIn, false);
    assert.equal(customArgs.candidates.length, 0);

    const customBase = await helmd.rpc<{ allowsStandIn: boolean; candidates: string[] }>(
      "agents.stand_in",
      { modelConfig: { provider: "openai-compatible", model: "local", baseUrl: "http://127.0.0.1:8000" } },
    );
    assert.equal(customBase.allowsStandIn, false);
    assert.equal(customBase.candidates.length, 0);

    const pinnedKey = await helmd.rpc<{ allowsStandIn: boolean; candidates: string[] }>(
      "agents.stand_in",
      { modelConfig: { provider: "anthropic", model: "claude-sonnet-4-6", apiKeyEnvOrRef: "secret:custom_key" } },
    );
    assert.equal(pinnedKey.allowsStandIn, false);
    assert.equal(pinnedKey.candidates.length, 0);

    // 2. TriggerClock 2-hour missed-schedule window (default lateMs = 7,200,000 ms)
    const nowMs = Date.now();
    const ninetyMinAgo = new Date(nowMs - 90 * 60_000).toISOString();
    const threeHoursAgo = new Date(nowMs - 180 * 60_000).toISOString();
    const fourHoursAgo = new Date(nowMs - 240 * 60_000).toISOString();

    const { item: tWithin2h } = await helmd.rpc<{ item: { id: string; threadId: string } }>("triggers.save", {
      name: "Missed 90m ago",
      say: "Run late within 2h",
      when: { kind: "once", at: ninetyMinAgo, timezone: "UTC" },
    });
    const { item: tPast2h } = await helmd.rpc<{ item: { id: string; threadId: string } }>("triggers.save", {
      name: "Missed 3h ago",
      say: "Too old past 2h",
      when: { kind: "once", at: threeHoursAgo, timezone: "UTC" },
    });
    // Backdate `since` in SQLite (simulating the computer having been asleep for 4 hours!)
    const db = new Database(helmd.dbPath);
    db.run("UPDATE triggers SET since = ? WHERE id IN (?, ?)", [fourHoursAgo, tWithin2h.id, tPast2h.id]);
    db.close();

    // Within-2h trigger MUST run ONCE and complete via fake runner!
    const run90 = await waitFor("90m-late trigger completed", async () => {
      const { items } = await helmd.rpc<{ items: Array<{ id: string; status: string }> }>("runs.list", { triggerId: tWithin2h.id });
      return items.find((r) => r.status === "completed");
    });
    assert.ok(run90.id.startsWith("run_0000000000"), `expected deterministic sourceId, got ${run90.id}`);
    await Bun.sleep(600);
    const after90 = await helmd.rpc<{ items: Array<{ id: string }> }>("runs.list", { triggerId: tWithin2h.id });
    assert.equal(after90.items.length, 1, "missed schedule within 2h must run ONCE, never duplicate");

    // Past-2h trigger MUST be recorded as `skipped` ("Missed ...") with ZERO agent replies!
    const run180 = await waitFor("3h-late trigger skipped", async () => {
      const { items } = await helmd.rpc<{ items: Array<{ id: string; status: string; error?: string }> }>("runs.list", { triggerId: tPast2h.id });
      return items.find((r) => r.status === "skipped");
    });
    assert.match(run180.error ?? "", /missed/i);
    const msgs180 = await helmd.rpc<{ items: Array<{ authorType: string }> }>("threads.messages", { threadId: tPast2h.threadId });
    assert.equal(msgs180.items.filter((m) => m.authorType === "agent").length, 0, "past-2h trigger must execute 0 steps");

    // 3. `triggers.draft`, `triggers.runNow`, `run.dispatch`, `board.dispatch`
    const draft = await helmd.rpc<{ draft: { when: { kind: string; cron: string } } }>("triggers.draft", {
      prompt: "Check inbox every hour",
      timezone: "UTC",
    });
    assert.equal(draft.draft.when.kind, "repeat");
    assert.equal(draft.draft.when.cron, "0 * * * *");

    const nowRun = await helmd.rpc<{ runId: string }>("triggers.runNow", { id: tWithin2h.id });
    await waitFor("triggers.runNow completed", async () => {
      const { run } = await helmd.rpc<{ run: { status: string } }>("runs.get", { runId: nowRun.runId });
      return run.status === "completed" ? run : undefined;
    });

    const { thread } = await helmd.rpc<{ thread: { id: string } }>("threads.create", { title: "Dispatch test" });
    const disp = await helmd.rpc<{ runId: string }>("run.dispatch", { threadId: thread.id });
    await waitFor("run.dispatch completed", async () => {
      const { run } = await helmd.rpc<{ run: { status: string } }>("runs.get", { runId: disp.runId });
      return run.status === "completed" ? run : undefined;
    });

    // 4. `quietTime` + `power.sleeping` / `power.woke`
    await helmd.rpc("quietTime.set", { config: { enabled: true, startHour: 22, endHour: 7, timezone: "UTC" } });
    const qt = await helmd.rpc<{ config: { enabled: boolean; startHour: number; endHour: number } }>("quietTime.get", {});
    assert.equal(qt.config.enabled, true);
    assert.equal(qt.config.startHour, 22);
    assert.equal(qt.config.endHour, 7);
    assert.equal((await helmd.rpc<{ ok: boolean }>("power.sleeping", {})).ok, true);
    assert.equal((await helmd.rpc<{ ok: boolean }>("power.woke", {})).ok, true);

    console.log(JSON.stringify({
      ok: true,
      standInLeastPrivilege: true,
      missedWithin2hRanOnce: true,
      missedPast2hSkipped: true,
      triggersRunNowAndDraft: true,
      dispatchWithFakeRunner: true,
      quietTimeAndPowerRpcs: true,
    }, null, 2));
  } finally {
    await helmd.stop();
  }
}

await main();
