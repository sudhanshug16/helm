import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { helmAgentTemplate, newId, type HabitId } from "@helm/protocol";
import { Database } from "bun:sqlite";
import { HelmCore } from "../core";
import { createRpcHandlers, dispatchRpc } from "../rpc";
import { commitAllowance, commitApproval, syncPair, testClock } from "./helpers";

const NOTICE = "approval cards were retired; ask again in chat";
const dirs: string[] = [];
const open = new Set<HelmCore>();
const start = (path?: string) => {
  const core = new HelmCore({ path, clock: testClock().clock });
  open.add(core);
  return core;
};
const stop = (core: HelmCore) => (open.delete(core), core.close());
afterEach(() => {
  for (const core of [...open]) stop(core);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A habit as older versions stored it: a rule about one action, usually without text. */
function commitRule(core: HelmCore, action: string, target: string, stance: "allow" | "always_ask", text = ""): HabitId {
  const id = newId("habit");
  const at = core.clock().toISOString();
  core.oplog.commit("user_habits", id, "upsert", {
    id, action_key: action, target_pattern: target, context_summary: text, stance, evidence_count: 3, evidence_refs_json: '["azv_1"]',
    last_confirmed_at: at, archived_at: null, created_at: at, updated_at: at,
  });
  return id;
}

function commitWaiting(core: HelmCore, threadId: string, podId: string): string {
  const { id } = core.startRun({ agentId: core.getDefaultRoleId()!, threadId, targetPodId: podId as never });
  core.oplog.commit("agent_runs", id, "patch", { status: "waiting_decision", started_at: "2026-12-07T10:00:00.000Z" });
  return id;
}

/** A database file as an older version left it: every synced row holds exactly what the op log says. */
function olderFile() {
  const dir = mkdtempSync(join(tmpdir(), "helm-approvals-"));
  dirs.push(dir);
  const path = join(dir, "helm.sqlite");
  const core = start(path);
  const { role } = core.upsertRole({ role: helmAgentTemplate() });
  core.oplog.commit("agent_roles", role.id, "patch", { policy_profile_json: '{"name":"mine","defaults":{},"rules":[]}' });
  const thread = core.createThread({ title: "Deploy", kind: "side_chat" });
  const gone = core.createThread({ title: "Gone", kind: "side_chat" });
  const task = core.createTask({ title: "Ship it", status: "working" });
  core.moveTaskStatus(task.id, "needs_decision");
  const elsewhere = newId("pod");
  const ids = {
    own: commitWaiting(core, thread.id, core.podId),
    other: commitWaiting(core, thread.id, elsewhere),
    orphan: commitWaiting(core, gone.id, core.podId),
    finished: core.startRun({ agentId: role.id, threadId: thread.id }).id,
    active: core.startRun({ agentId: role.id, threadId: thread.id, targetPodId: elsewhere }).id,
    ask: commitRule(core, "git.force_push", "feat/*", "always_ask"),
    allow: commitRule(core, "slack.*", "*", "allow", "  "),
    any: commitRule(core, "*", "*", "always_ask"),
    written: commitRule(core, "email.send", "*", "always_ask", "Show me every email first"),
    empty: commitRule(core, "context", "*", "allow"),
  };
  core.updateRunStatus(ids.finished, "failed", { error: "boom" });
  commitApproval(core, { roleId: role.id, summary: "Push to main", taskId: task.id, runId: ids.own });
  commitAllowance(core, "slack.*");
  core.habits.upsert({ contextSummary: "Use bun" });
  core.db.exec(`
    UPDATE agent_runs SET (status, error, finished_at) = (SELECT doc_json ->> 'status', doc_json ->> 'error', doc_json ->> 'finished_at' FROM sync_entity_state WHERE entity_id = agent_runs.id);
    UPDATE user_habits SET context_summary = (SELECT doc_json ->> 'context_summary' FROM sync_entity_state WHERE entity_id = user_habits.id);
    INSERT INTO authz_verdicts (id, tool_name, impact_tier, verdict, source, created_at) VALUES ('azv_1', 'git', 'high_destructive', 'deny', 'judge_block', '2026-12-01');
    DELETE FROM threads WHERE id = '${gone.id}';`);
  stop(core);
  return { path, ids };
}

type Dump = Record<string, Record<string, Record<string, unknown>>>;
/** Every row of every table, by rowid. */
function dump(path: string): Dump {
  const db = new Database(path, { readonly: true });
  const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  const out = Object.fromEntries(tables.map(({ name }) => {
    const key = (db.query(`PRAGMA table_info("${name}")`).all() as { name: string; pk: number }[]).find((c) => c.pk)?.name;
    const rows = db.query(`SELECT * FROM "${name}"`).all() as Record<string, unknown>[];
    return [name, Object.fromEntries(rows.map((row, i) => [String(key ? row[key] : i), row]))];
  }));
  db.close();
  return out;
}
function changes(before: Dump, after: Dump) {
  const cells: Record<string, unknown> = {};
  const added: string[] = [];
  for (const table of new Set([...Object.keys(before), ...Object.keys(after)])) {
    for (const id of Object.keys(before[table] ?? {})) if (!after[table]?.[id]) throw new Error(`lost ${table}/${id}`);
    for (const [id, row] of Object.entries(after[table] ?? {})) {
      const old = before[table]?.[id];
      if (!old) added.push(table);
      else for (const column of Object.keys(row)) if (!Bun.deepEquals(row[column], old[column])) cells[`${table}/${id}/${column}`] = row[column];
    }
  }
  return { cells, added };
}

test("the first start changes only the rows approvals left behind, and the second changes nothing", () => {
  const { path, ids } = olderFile();
  const before = dump(path);
  const core = start(path);
  const statuses = Object.fromEntries(core.listRuns().items.map((run) => [run.id, run.status]));
  expect(statuses).toEqual({ [ids.own]: "failed", [ids.other]: "failed", [ids.orphan]: "failed", [ids.finished]: "failed", [ids.active]: "queued" });
  expect(core.listActiveRuns().map((run) => run.id)).toEqual([ids.active]);
  expect(core.oplog.verifyChain().ok).toBe(true);
  stop(core);

  const after = dump(path);
  const { cells, added } = changes(before, after);
  // One op: this pod ends its own run. Rows of other pods change here only.
  expect(added).toEqual(["op_log"]);
  const now = "2026-12-07T12:00:00.000Z";
  const parkedAt = "2026-12-07T10:00:00.000Z";
  const run = (id: string, finishedAt: string) => ({
    [`agent_runs/${id}/status`]: "failed", [`agent_runs/${id}/error`]: NOTICE, [`agent_runs/${id}/finished_at`]: finishedAt,
  });
  const { [`sync_entity_state/${ids.own}/doc_json`]: doc, [`sync_entity_state/${ids.own}/clocks_json`]: clocks, ...rows } = cells;
  expect(JSON.parse(doc as string)).toMatchObject({ status: "failed", error: NOTICE, started_at: parkedAt });
  expect(clocks).toBeString();
  expect(rows).toEqual({
    ...run(ids.own, now), ...run(ids.other, parkedAt), ...run(ids.orphan, parkedAt),
    [`user_habits/${ids.ask}/context_summary`]: "Always ask me in chat before git force push on feat/*.",
    [`user_habits/${ids.allow}/context_summary`]: "You don't need to ask before slack actions.",
    [`user_habits/${ids.any}/context_summary`]: "Always ask me in chat before any action.",
  });

  stop(start(path));
  expect(changes(after, dump(path))).toEqual({ cells: {}, added: [] });
});

test("a start that stops halfway leaves the file as it was, and the next one finishes", () => {
  const { path, ids } = olderFile();
  const raw = new Database(path);
  raw.exec("CREATE TRIGGER halfway BEFORE UPDATE ON user_habits BEGIN SELECT RAISE(ABORT, 'power cut'); END");
  raw.close();
  const before = dump(path);
  expect(() => new HelmCore({ path })).toThrow("power cut");
  expect(changes(before, dump(path))).toEqual({ cells: {}, added: [] });
  const again = new Database(path);
  again.exec("DROP TRIGGER halfway");
  again.close();
  expect(start(path).runs.get(ids.own)?.status).toBe("failed");
});

test("rows an older pod syncs later are shown in today's terms, follow its changes, and are never answered with ops", async () => {
  const older = start();
  const core = start();
  older.upsertRole({ role: helmAgentTemplate() });
  const thread = older.createThread({ title: "Deploy", kind: "side_chat" });
  syncPair(older, core);
  const own = () => core.oplog.getCursor()[core.podId];
  const written = own();

  const events: string[] = [];
  core.subscribe((event) => events.push(event.type));
  const run = commitWaiting(older, thread.id, older.podId);
  const habit = commitRule(older, "git.force_push", "main", "always_ask");
  syncPair(older, core);
  expect(core.runs.get(run)).toMatchObject({ status: "failed", error: NOTICE, finishedAt: "2026-12-07T10:00:00.000Z" });
  expect(events).toEqual(["run.finished", "habit.updated"]);
  const handlers = createRpcHandlers(core);
  expect(await dispatchRpc(handlers, { id: "1", method: "runs.list", params: {} })).toMatchObject({ ok: true, result: { items: [{ id: run, status: "failed" }] } });
  expect(await dispatchRpc(handlers, { id: "2", method: "habits.list", params: {} })).toMatchObject({ ok: true, result: { habits: [{ id: habit, contextSummary: "Always ask me in chat before git force push on main." }] } });

  // The older pod goes on: the rows here follow what it writes.
  older.oplog.commit("user_habits", habit, "patch", { stance: "allow" });
  older.oplog.commit("agent_runs", run, "patch", { status: "running" });
  syncPair(older, core);
  expect(core.habits.get(habit)?.contextSummary).toBe("You don't need to ask before git force push on main.");
  expect(core.runs.get(run)?.status).toBe("running");
  expect(core.runs.get(run)).not.toHaveProperty("error");
  expect(core.runs.get(run)).not.toHaveProperty("finishedAt");
  expect(own()).toBe(written);

  // Text the owner writes here replaces the rule on both.
  core.habits.upsert({ id: habit, contextSummary: "Never force-push" });
  syncPair(older, core);
  expect(older.db.all("SELECT context_summary, action_key, stance, evidence_count FROM user_habits")).toEqual([
    { context_summary: "Never force-push", action_key: "context", stance: "allow", evidence_count: 3 },
  ]);
});

test("apps of v0.2.6 still get their active runs, though they also ask for the retired status", async () => {
  const core = start();
  const { role } = core.upsertRole({ role: helmAgentTemplate() });
  const thread = core.createThread({ title: "Deploy", kind: "side_chat" });
  const active = core.startRun({ agentId: role.id, threadId: thread.id });
  const done = core.startRun({ agentId: role.id, threadId: thread.id });
  core.oplog.commit("agent_runs", done.id, "patch", { status: "completed" });
  const handlers = createRpcHandlers(core);
  const list = async (params: object) => {
    const answer = await dispatchRpc(handlers, { id: "1", method: "runs.list", params });
    if (!answer.ok) throw new Error(answer.error.message);
    return (answer.result as { items: { id: string }[] }).items.map((run) => run.id);
  };
  // The phone's request, then the Ardia plugin's.
  expect(await list({ status: ["queued", "running", "waiting_decision", "waiting_input"], limit: 50 })).toEqual([active.id]);
  expect(await list({ limit: 200, status: ["queued", "running", "waiting_decision", "waiting_input"] })).toEqual([active.id]);
  // Only a status nobody has any more: no runs, not every run.
  expect(await list({ status: ["waiting_decision"] })).toEqual([]);
  expect((await list({})).sort()).toEqual([active.id, done.id].sort());
});

test("a new role stores the strict rules older versions act on, and changing it keeps what is stored", () => {
  const core = start();
  const stored = () => core.db.get<{ p: string }>("SELECT policy_profile_json AS p FROM agent_roles")!.p;
  const { role } = core.upsertRole({ role: { ...helmAgentTemplate(), policyProfile: { name: "open", defaults: {}, rules: [] } } });
  expect(stored()).toBe('{"name":"standard","defaults":{"read":"allow","low_write":"allow","external_comms":"needs_approval","code_merge":"needs_approval","ux_change":"needs_approval","payments_auth_secrets":"deny","device_private":"needs_approval"},"rules":[]}');
  const mine = '{"name":"mine","defaults":{},"rules":[]}';
  core.oplog.commit("agent_roles", role.id, "patch", { policy_profile_json: mine });
  core.upsertRole({ id: role.id, role: { ...role, description: "Changed" } });
  expect(core.getRole(role.id)?.description).toBe("Changed");
  expect(stored()).toBe(mine);
});
