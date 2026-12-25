import { describe, expect, test } from "bun:test";
import { AgentRun, AgentRunStatus, DEFAULT_MAIN_AGENT_ID, HelmStreamEvent, RpcMethods, TERMINAL_RUN_STATUSES, Task, Thread, ThreadMessage, helmAgentTemplate, newId } from "@helm/protocol";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelmCore } from "../core";
import type { SqlParam } from "../db/database";
import { OpLogEngine } from "../oplog/sync";
import { createRpcHandlers, dispatchRpc } from "../rpc";
import { HelmError } from "../util/errors";
import { testClock } from "./helpers";

function roleId(core: HelmCore, slug: string) {
  const r = core.getRole(slug);
  if (!r) throw new Error(`missing role ${slug}`);
  return r.id;
}

describe("bootstrap", () => {
  test("HelmCore.open starts a fresh database with no roles or seeded ops", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-core-"));
    const core = HelmCore.open(join(dir, "helm.sqlite"));
    try {
      expect(core.listRoles()).toEqual([]);
      expect(core.exportOpsSince()).toEqual([]);
    } finally {
      core.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("only an empty op log is seeded, and opening a database does not count its ops", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-core-"));
    const count = OpLogEngine.prototype.count;
    OpLogEngine.prototype.count = () => {
      throw new Error("counted the op log");
    };
    try {
      const used = join(dir, "used.sqlite");
      const before = HelmCore.open(used);
      expect(before.oplog.isEmpty()).toBe(true);
      before.createTask({ title: "Written before seeding" });
      expect(before.oplog.isEmpty()).toBe(false);
      before.close();
      for (const [path, roles] of [[used, 0], [join(dir, "new.sqlite"), 1]] as const) {
        const core = HelmCore.open(path, { seedDefaults: true });
        expect(core.listRoles()).toHaveLength(roles);
        core.close();
      }
    } finally {
      OpLogEngine.prototype.count = count;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a brand-new database seeds exactly one canonical Helm agent", () => {
    const core = new HelmCore({ seedDefaults: true });
    const roles = core.listRoles();
    expect(roles.map((r) => [r.id, r.slug, r.name])).toEqual([[DEFAULT_MAIN_AGENT_ID, "helm", "Helm"]]);
    expect(core.db.get<{ foreign_keys: number }>("PRAGMA foreign_keys")?.foreign_keys).toBe(1);
    expect(core.db.get<{ timeout: number }>("PRAGMA busy_timeout")?.timeout).toBe(5000);
    core.close();
  });

  test("agents.upsert only ever configures the one Helm agent", () => {
    const core = new HelmCore();
    const template = { ...helmAgentTemplate(), slug: "builder-2", name: "Builder 2", systemInstructions: "Custom" };
    const { role } = core.upsertRole({ role: template });
    expect(role).toMatchObject({ id: DEFAULT_MAIN_AGENT_ID, slug: "helm", name: "Helm", systemInstructions: "Custom" });
    const again = core.upsertRole({ role: { ...template, systemInstructions: "Updated" } });
    expect(again.role.id).toBe(DEFAULT_MAIN_AGENT_ID);
    expect(core.listRoles()).toHaveLength(1);
    expect(() => core.upsertRole({ id: newId("agent"), role: template })).toThrow(HelmError);
    expect(core.getRole("builder-2")).toBeUndefined();
    core.close();
  });
});

test("preassigned message IDs persist and stream once in both thread stores", () => {
  const core = new HelmCore({ seedDefaults: true });
  const role = roleId(core, "helm");
  const { id: taskId } = core.createTask({ title: "Task conversation" });
  const events: HelmStreamEvent[] = [];
  core.subscribe((event) => events.push(event));
  try {
    for (const thread of [core.ensureRoleMainThread(role), core.threads.ensureTaskThread(taskId)]) {
      const input = { id: newId("message"), content: "The result", authorType: "agent" as const, authorId: role };
      const message = core.replyToThread(thread.id, input);
      expect(message.id).toBe(input.id);
      expect(core.threads.getMessage(input.id)).toEqual(message);
      expect(core.getThread(thread.id)?.unreadCount).toBe(1);
      expect(() => core.replyToThread(thread.id, input)).toThrow("already exists");
      expect(core.getThread(thread.id)?.unreadCount).toBe(1);
      expect(events.filter((event) => event.type === "message.created" && event.message.id === input.id)).toHaveLength(1);
      // Messages are no longer auto-recorded as raw episodes (the Memory Writer distills Matters instead).
      expect(core.memory.getTimeline({ threadId: thread.id })).toHaveLength(0);
    }
  } finally {
    core.close();
  }
});

describe("tasks", () => {
  test("T-N keys, default active list with counts for all 7 statuses, lazy shipped/archived", () => {
    const core = new HelmCore();
    const t1 = core.createTask({ title: "First" });
    const t2 = core.createTask({ title: "Second", status: "working", priority: "high" });
    const t3 = core.createTask({ title: "Third" });
    expect([t1.key, t2.key, t3.key]).toEqual(["T-1", "T-2", "T-3"]);
    expect(Task.safeParse(t1).success).toBe(true);

    core.moveTaskStatus(t3.id, "archived");
    const list = core.listTasks();
    expect(list.items.map((t) => t.key).sort()).toEqual(["T-1", "T-2"]);
    expect(list.counts).toEqual({ backlog: 1, working: 1, needs_decision: 0, parked: 0, ready: 0, shipped: 0, archived: 1, blocked: 0, in_review: 0 });
    expect(core.listTasks({ status: ["archived"] }).items.map((t) => t.key)).toEqual(["T-3"]);
    expect(core.getTask("T-2").task.id).toBe(t2.id);
    expect(core.getTask({ key: "T-2" }).task.title).toBe("Second");

    const page1 = core.listTasks({ limit: 1 });
    expect(page1.items).toHaveLength(1);
    const page2 = core.listTasks({ limit: 1, cursor: page1.nextCursor });
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]?.id).not.toBe(page1.items[0]?.id);
    expect(page2.nextCursor).toBeUndefined();
    core.close();
  });

  test("status moves are validated and leave structured breadcrumbs", () => {
    const core = new HelmCore();
    const t = core.createTask({ title: "Move me" });
    const old = core.createTask({ title: "Old" });
    core.moveTaskStatus(old.id, "archived");
    expect(() => core.moveTaskStatus(old.id, "shipped")).toThrow("invalid status transition archived → shipped. From archived a task can move to: backlog");
    core.moveTaskStatus(t.id, "working", "builder", "picked up");
    core.updateTask(t.id, { status: "ready", priority: "urgent" }, "builder");
    const shipped = core.moveTaskStatus(t.id, "shipped", "owner").task;
    expect(shipped.shippedAt).toBeDefined();

    const crumbs = core.getTask(t.id).breadcrumbs;
    expect(crumbs.map((b) => b.kind)).toEqual(["task_created", "status_changed", "status_changed", "priority_changed", "status_changed"]);
    expect(crumbs[1]).toMatchObject({ actorId: "builder", payload: { from: "backlog", to: "working", note: "picked up" } });
    expect(crumbs[4]?.payload).toEqual({ from: "ready", to: "shipped" });
    core.close();
  });

  test("messages, results, unread + attention, search across all statuses", () => {
    const core = new HelmCore({ seedDefaults: true });
    const t = core.createTask({ title: "Checkout bug", description: "500 on /pay" });
    const threads: Thread[] = [];
    core.subscribe((event) => { if (event.type === "thread.updated") threads.push(event.thread); });
    core.postTaskMessage(t.id, { content: "Owner context", authorType: "owner", authorId: "owner" });
    core.postTaskMessage(t.id, { content: "Investigating the stripe webhook", authorType: "agent", authorId: "builder", authorName: "Builder" });
    core.postTaskResult(t.id, { content: "Fixed in PR #42", authorType: "agent", authorId: "builder", authorName: "Builder" });

    expect(core.getTaskMeta(t.id)).toMatchObject({ unreadCount: 2, needsAttention: true });
    const task = core.getTask(t.id).task;
    expect(task.threadId).toBeDefined();
    expect(core.getThread(task.threadId as string)?.kind).toBe("task_thread");
    expect(core.listTaskMessages(t.id).map((m) => m.content)).toEqual(["Owner context", "Investigating the stripe webhook", "Fixed in PR #42"]);
    expect(core.listThreadMessages(task.threadId as string).items[0]?.content).toBe("Fixed in PR #42"); // newest first

    // Each message also announces its thread, whose place in the chat list and unread count it changed.
    expect(threads.map((thread) => thread.unreadCount)).toEqual([0, 1, 2]);
    expect(threads.every((thread) => thread.id === task.threadId)).toBe(true);

    core.markTaskRead(t.id);
    expect(core.getTaskMeta(t.id)).toMatchObject({ unreadCount: 0, needsAttention: false });
    // Internal system notes (e.g. T3 Code watcher wake-ups) never count as unread.
    core.postTaskMessage(t.id, { content: "T3 Code settled", authorType: "system", authorId: "t3-mcp-watcher", authorName: "T3 Code" });
    expect(core.getTaskMeta(t.id)).toMatchObject({ unreadCount: 0 });
    expect(core.getThread(task.threadId as string)?.unreadCount ?? 0).toBe(0);

    core.moveTaskStatus(t.id, "archived");
    expect(core.searchTasks("stripe webhook").map((x) => x.key)).toEqual(["T-1"]);
    expect(core.searchTasks("T-1")[0]?.id).toBe(t.id);
    expect(core.listTasks({ query: "checkout" }).items).toHaveLength(0); // archived isn't in the default list
    // Messages are not recorded as raw memory episodes any more.
    expect(core.memory.getTimeline({ taskId: t.id })).toHaveLength(0);
    core.close();
  });
});

describe("threads & side chats", () => {
  test("branching copies history up to the branch point", () => {
    const core = new HelmCore({ seedDefaults: true });
    const builder = roleId(core, "helm");
    const main = core.ensureRoleMainThread(builder);
    const m1 = core.replyToThread(main.id, { content: "one", authorType: "owner", authorId: "owner" });
    const m2 = core.replyToThread(main.id, { content: "two", authorType: "agent", authorId: builder, authorName: "Builder" });
    core.replyToThread(main.id, { content: "three", authorType: "owner", authorId: "owner" });

    const fork = core.branchThread(main.id, m2.id, { title: "What if" });
    expect(Thread.safeParse(fork).success).toBe(true);
    expect(fork).toMatchObject({ parentThreadId: main.id, branchFromMessageId: m2.id, kind: "side_chat", roleId: builder });
    const copied = core.threads.transcript(fork.id);
    expect(copied.map((m) => m.content)).toEqual(["one", "two"]);
    expect(copied[0]?.id).not.toBe(m1.id);
    expect(copied[0]?.createdAt).toBe(m1.createdAt);
    expect(ThreadMessage.safeParse(copied[1]).success).toBe(true);

    core.replyToThread(fork.id, { content: "fork-only", authorType: "owner", authorId: "owner" });
    expect(core.threads.transcript(main.id).map((m) => m.content)).toEqual(["one", "two", "three"]);
    expect(core.getThread(main.id)?.unreadCount).toBe(1);
    core.markThreadRead(main.id);
    expect(core.getThread(main.id)?.unreadCount).toBe(0);
    expect(() => core.branchThread(main.id, newId("message"))).toThrow();
    core.close();
  });

  test("shipping a task auto-archives its linked side chats (not unrelated or opted-out ones)", () => {
    const core = new HelmCore({ seedDefaults: true });
    const builder = roleId(core, "helm");
    const task = core.createTask({ title: "Feature", ownerRoleId: builder });
    const linked = core.createThread({ roleId: builder, taskId: task.id, title: "Spike" });
    const optedOut = core.createThread({ roleId: builder, taskId: task.id, title: "Keep", autoArchiveOnTaskLand: false });
    const unrelated = core.createThread({ roleId: builder, title: "Unrelated" });
    expect(linked.autoArchiveOnTaskLand).toBe(true);
    const msg = core.replyToThread(linked.id, { content: "idea", authorType: "owner", authorId: "owner" });
    const forkOfLinked = core.branchThread(linked.id, msg.id);
    expect(forkOfLinked.taskId).toBe(task.id);

    core.moveTaskStatus(task.id, "working");
    core.moveTaskStatus(task.id, "ready");
    const result = core.moveTaskStatus(task.id, "shipped");
    expect(result.archivedThreadIds.sort()).toEqual([linked.id, forkOfLinked.id].sort());
    expect(core.getThread(linked.id)?.status).toBe("archived");
    expect(core.getThread(optedOut.id)?.status).toBe("active");
    expect(core.getThread(unrelated.id)?.status).toBe("active");
    expect(() => core.replyToThread(linked.id, { content: "late", authorType: "owner", authorId: "owner" })).toThrow(/archived/);
    expect(core.listThreads({ taskId: task.id, status: "active" }).items.map((t) => t.id)).toEqual([optedOut.id]);
    core.close();
  });

  test("a task has exactly one task thread, shared by threads.create and task messages", () => {
    const core = new HelmCore({ seedDefaults: true });
    const builder = roleId(core, "helm");
    const task = core.createTask({ title: "One thread" });
    const viaCreate = core.createThread({ roleId: builder, kind: "task_thread", taskId: task.id });
    expect(core.getTask(task.id).task.threadId).toBe(viaCreate.id);
    const m = core.postTaskMessage(task.id, { content: "hi", authorType: "owner", authorId: "owner" });
    expect(m.threadId).toBe(viaCreate.id);
    expect(core.createThread({ roleId: builder, kind: "task_thread", taskId: task.id }).id).toBe(viaCreate.id);
    expect(core.replyToThread(viaCreate.id, { content: "via thread", authorType: "agent", authorId: builder }).threadId).toBe(viaCreate.id);
    expect(core.listTaskMessages(task.id).map((x) => x.content)).toEqual(["hi", "via thread"]);
    core.close();
  });

  test("a message with only attachments is stored in chats and task threads and wakes the agent", () => {
    const attachments = [{ id: "att_1", kind: "image" as const, name: "shot.png", mimeType: "image/png", url: "/api/attachments/att_1" }];
    const core = new HelmCore({ seedDefaults: true });
    const task = core.createTask({ title: "Broken page" });
    for (const thread of [core.createThread({ kind: "side_chat", title: "shot.png" }), core.createThread({ kind: "task_thread", taskId: task.id })]) {
      const { message, runId } = core.sendToThread(thread.id, { content: "", attachments, authorType: "owner", authorId: "owner" });
      expect(message).toMatchObject({ content: "", attachments });
      expect(runId).toBeDefined();
      expect(core.listThreadMessages(thread.id).items[0]).toMatchObject({ content: "", attachments });
      expect(core.listThreads({ includeQuestions: true }).items.find((t) => t.id === thread.id)?.firstQuestion).toBeUndefined();
    }
    core.close();
  });

  test("threads.send queues a run of the thread's role", () => {
    const core = new HelmCore({ seedDefaults: true });
    const support = roleId(core, "helm");
    const thread = core.createThread({ roleId: support, title: "Help" });
    const { message, runId } = core.sendToThread(thread.id, { content: "Can you check ticket 9?", authorType: "owner", authorId: "owner" });
    expect(message.threadId).toBe(thread.id);
    expect(core.runs.get(runId as string)?.status).toBe("queued");
    expect(core.sendToThread(thread.id, { content: "fyi", authorType: "owner", authorId: "owner", wake: false }).runId).toBeUndefined();
    core.close();
  });

  test("threads.send while a run is active: owner messages steer by default, followup / others queue behind", () => {
    const core = new HelmCore({ seedDefaults: true });
    const helm = roleId(core, "helm");
    const thread = core.createThread({ roleId: helm, title: "Steer" });
    const owner = { authorType: "owner" as const, authorId: "owner" };
    const first = core.sendToThread(thread.id, { ...owner, content: "start" });
    core.updateRunStatus(first.runId!, "running");
    const seen: { messageId: string; active: string[] }[] = [];
    core.setSteerHandler(({ message, activeRuns }) => {
      seen.push({ messageId: message.id, active: activeRuns.map((r) => r.id) });
      return { runId: first.runId! };
    });

    // Default for the owner: steer, persisted first, no new run.
    const steered = core.sendToThread(thread.id, { ...owner, content: "use staging" });
    expect(steered).toMatchObject({ runId: first.runId, steered: true });
    expect(seen).toEqual([{ messageId: steered.message.id, active: [first.runId!] }]);
    expect(core.listThreadMessages(thread.id).items.some((m) => m.id === steered.message.id)).toBe(true);
    expect(core.listActiveRuns().filter((r) => r.threadId === thread.id)).toHaveLength(1);

    // Follow-up: never reaches the handler; a queued run waits behind the active one.
    const followup = core.sendToThread(thread.id, { ...owner, content: "then this", delivery: "followup" });
    expect(followup.steered).toBeUndefined();
    expect(core.runs.get(followup.runId!)?.status).toBe("queued");
    // Non-owner authors keep the queue-behind default; wake: false never steers.
    expect(core.sendToThread(thread.id, { authorType: "system", authorId: "watcher", content: "fyi" }).steered).toBeUndefined();
    expect(core.sendToThread(thread.id, { ...owner, content: "note", wake: false })).not.toHaveProperty("runId");
    expect(seen).toHaveLength(1);

    // A handler that cannot steer (or throws) falls back to queueing.
    core.setSteerHandler(() => { throw new Error("gone"); });
    const fallback = core.sendToThread(thread.id, { ...owner, content: "again" });
    expect(fallback.steered).toBeUndefined();
    expect(core.runs.get(fallback.runId!)?.status).toBe("queued");
    core.setSteerHandler(undefined);
    core.close();
  });

  test("threads.send on an imported task thread created before Helm existed wakes Helm and never posts orphan messages", () => {
    const core = new HelmCore();
    const task = core.createTask({ title: "Imported T-424" });
    const thread = core.threads.ensureTaskThread(task.id);
    // Every thread belongs to Helm, even one created before Helm is set up.
    expect(thread.roleId).toBe(DEFAULT_MAIN_AGENT_ID);

    // With zero agents on the pod, waking throws BEFORE posting any message.
    expect(() => core.sendToThread(thread.id, { content: "can you merge main", authorType: "owner", authorId: "owner" })).toThrow(/agent role not found/);
    expect(core.listThreadMessages(thread.id).items).toHaveLength(0);

    // Once Helm exists, sending queues its run cleanly.
    const { role } = core.ensureDefaultMainAgent();
    expect(role).toBeDefined();
    const { message, runId } = core.sendToThread(thread.id, { content: "can you merge main", authorType: "owner", authorId: "owner" });
    expect(message.content).toBe("can you merge main");
    expect(core.runs.get(runId as string)?.agentId).toBe(role!.id);
    expect(core.getThread(thread.id)?.roleId).toBe(role!.id);
    core.close();
  });
});

describe("agent runs", () => {
  test("token accounting, status lifecycle, active runs, stats by role & model", () => {
    const core = new HelmCore({ seedDefaults: true, modelPricing: { "claude-opus-5-5": { inputPerMTok: 10, outputPerMTok: 50 } } });
    const builder = roleId(core, "helm");
    const support = roleId(core, "helm");
    const task = core.createTask({ title: "Run me" });
    const thread = core.createThread({ roleId: builder, taskId: task.id });

    const r1 = core.startRun({ agentId: builder, threadId: thread.id, taskId: task.id, status: "running" });
    expect(r1.startedAt).toBeDefined();
    core.updateRunTokens(r1.id, { inputTokens: 1_000_000, outputTokens: 100_000 });
    core.updateRunTokens(r1.id, { inputTokens: 500_000, cachedTokens: 200_000 });
    const r2 = core.startRun({ agentId: support, threadId: thread.id, model: "other-model" });
    core.updateRunTokens(r2.id, { inputTokens: 10, costUsd: 0.25 });
    expect(core.listActiveRuns().map((r) => r.id).sort()).toEqual([r1.id, r2.id].sort());

    const done = core.updateRunStatus(r1.id, "completed", { summary: "shipped the fix" });
    expect(AgentRun.safeParse(done).success).toBe(true);
    expect(done.inputTokens).toBe(1_500_000);
    expect(done.estimatedCostUsd).toBeCloseTo(10 + 5 + 5 + 2, 6); // 1M in + 100k out + 500k in + 200k cached(at input price)
    expect(() => core.updateRunStatus(r1.id, "running")).toThrow(/already completed/);
    core.cancelRun(r2.id);
    expect(core.listActiveRuns()).toHaveLength(0);

    const stats = core.getRunStats();
    expect(stats.totals.runs).toBe(2);
    expect(stats.totals.costUsd).toBeCloseTo(22.25, 6);
    expect(stats.byRole).toEqual([expect.objectContaining({ roleId: DEFAULT_MAIN_AGENT_ID, slug: "helm", runs: 2, inputTokens: 1_500_010 })]);
    expect(stats.byModel.map((m) => m.model).sort()).toEqual(["claude-opus-5-5", "other-model"]);
    expect(stats.byStatus).toMatchObject({ completed: 1, cancelled: 1 });

    const kinds = core.getTask(task.id).breadcrumbs.map((b) => b.kind);
    expect(kinds).toContain("agent_run_started");
    expect(kinds).toContain("agent_run_finished");
    core.close();
  });
});

describe("events & connectors", () => {
  test("ingestion is deduplicated and routed deterministically in one transaction", () => {
    const core = new HelmCore();
    core.upsertRole({ role: helmAgentTemplate() });
    const support = roleId(core, "helm");
    const builder = roleId(core, "helm");
    const { connector } = core.upsertConnector({ connector: { kind: "slack", name: "Workspace", config: { botToken: "env:SLACK_BOT_TOKEN" } } });
    expect(() => core.upsertConnector({ connector: { kind: "slack", name: "Bad", config: { botToken: "xoxb-raw" } } })).toThrow(/inline secret/);

    core.upsertRoutingRule({ rule: { name: "support channel", source: "slack", matchPattern: "#support:**", targetRoleId: support, action: "create_task", priority: 10 } });
    core.upsertRoutingRule({ rule: { name: "bot noise", source: "slack", matchPattern: "#support:[bot]**", targetRoleId: support, action: "ignore", priority: 20 } });
    core.upsertRoutingRule({ rule: { name: "repo", source: "github", matchPattern: "acme/api:**", targetRoleId: builder, action: "wake_role" } });

    const base = { source: "slack" as const, connectorId: connector.id, actorId: "U1", actorName: "Casey", channelOrRepo: "#support" };
    const first = core.ingestEvent({ ...base, dedupeKey: "Ev1", summary: "Login is broken for me" });
    expect(first.duplicate).toBe(false);
    expect(first.event).toMatchObject({ status: "routed", routedRoleId: support });
    expect(first.task?.title).toBe("Login is broken for me");
    expect(first.task?.ownerRoleId).toBe(support);
    expect(core.getTaskMeta(first.task?.id as string)).toMatchObject({ source: "slack", reporter: "Casey" });

    const again = core.ingestEvent({ ...base, dedupeKey: "Ev1", summary: "Login is broken for me" });
    expect(again.duplicate).toBe(true);
    expect(again.event.id).toBe(first.event.id);
    expect(core.listTasks().items).toHaveLength(1);

    // Same dedupe key from a different connector is a different event.
    const other = core.upsertConnector({ connector: { kind: "slack", name: "Other" } }).connector;
    expect(core.ingestEvent({ ...base, connectorId: other.id, dedupeKey: "Ev1", channelOrRepo: "#random", summary: "hi" }).event.status).toBe("pending");

    // Higher-priority ignore rule wins.
    expect(core.ingestEvent({ ...base, dedupeKey: "Ev2", summary: "[bot] deploy finished" }).event.status).toBe("filtered");
    const gh = core.ingestEvent({ source: "github", connectorId: connector.id, dedupeKey: "d-1", channelOrRepo: "acme/api", summary: "PR opened" });
    expect(gh.event).toMatchObject({ status: "routed", routedRoleId: builder });
    expect(gh.task).toBeUndefined();

    expect(core.listEvents().items).toHaveLength(4);
    expect(core.listEvents({ source: "github" }).items).toHaveLength(1);
    expect(core.events.getConnector(connector.id)?.lastEventAt).toBeDefined();
    const crumbs = core.getTask(first.task?.id as string).breadcrumbs.map((b) => b.kind);
    expect(crumbs).toEqual(["task_created", "event_linked"]);
    core.close();
  });
});

describe("active runs", () => {
  const seedRuns = () => {
    const core = new HelmCore({ clock: testClock().clock, seedDefaults: true });
    const agentId = roleId(core, "helm");
    const threadId = core.createThread({ title: "Runs" }).id;
    // Two rounds in one instant, so order depends on the tie-break. The *_paused statuses stand for ones only a newer pod knows.
    const statuses = [...AgentRunStatus.options, "a_paused", "cz_paused", "e_paused", "zz_paused"];
    const runs = [...statuses, ...statuses.toReversed()].map((status) => {
      const { id } = core.startRun({ agentId, threadId });
      core.db.run("UPDATE agent_runs SET status = ? WHERE id = ?", status, id);
      return { id: id as string, status };
    });
    return { core, runs };
  };

  test("are every status that is not terminal, unknown ones included, in creation order", () => {
    const { core, runs } = seedRuns();
    const expected = runs.filter((r) => !(TERMINAL_RUN_STATUSES as readonly string[]).includes(r.status));
    expect(core.listActiveRuns().map((r) => ({ id: r.id as string, status: r.status as string }))).toEqual(expected);
    core.close();
  });

  test("are found through the status index, not by reading every run", () => {
    const { core } = seedRuns();
    const all = core.db.all.bind(core.db);
    let plan: string[] = [];
    core.db.all = <T,>(sql: string, ...params: SqlParam[]): T[] => {
      plan = all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params).map((r) => r.detail);
      return all<T>(sql, ...params);
    };
    core.listActiveRuns();
    expect(plan.some((d) => d.includes("idx_agent_runs_status"))).toBe(true);
    expect(plan.filter((d) => d.startsWith("SCAN"))).toEqual([]);
    core.close();
  });
});

describe("transcriptAfter", () => {
  /** The full-transcript version it replaced. */
  const reference = (core: HelmCore, threadId: string, afterId: string | undefined, limit: number) => {
    const all = core.threads.transcript(threadId);
    const at = all.findIndex((m) => m.id === afterId);
    const fresh = afterId === undefined ? all : at >= 0 ? all.slice(at + 1) : all.filter((m) => m.id > afterId);
    return fresh.slice(0, limit).map(({ id, authorType, authorId, authorName, content, createdAt }) => ({ id, authorType, authorId, authorName, content, createdAt }));
  };

  test("matches slicing the full transcript for random chats, task threads and forks", () => {
    let seed = 20261225;
    const rand = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const core = new HelmCore({ seedDefaults: true });
    for (let round = 0; round < 12; round++) {
      const chat = core.createThread({ title: "Chat" }).id;
      const task = core.createTask({ title: "Task" }).id;
      const taskThread = core.createThread({ kind: "task_thread", taskId: task }).id;
      const chatIds: string[] = [];
      for (let i = 0; i < 30; i++) {
        // Few distinct instants, in random order: many ties, and ids that disagree with time.
        const message = {
          content: `m${i}`, authorType: rand(2) ? "owner" as const : "agent" as const, authorId: `a${rand(3)}`, authorName: rand(2) ? "Name" : undefined,
          createdAt: `2026-12-25T10:00:0${rand(6)}.000Z`,
          toolCalls: rand(3) ? [] : [{ id: `c${i}`, tool: "shell", input: {}, status: "succeeded" as const, output: "x".repeat(50) }],
        };
        chatIds.push(core.replyToThread(chat, message).id);
        core.postTaskMessage(task, message);
      }
      const fork = core.threads.branch(chat, chatIds[rand(chatIds.length)]!).id;
      const ids = [chat, taskThread, fork].flatMap((id) => core.threads.transcript(id).map((m) => m.id as string));
      const missing = [newId("message"), "msg_0", "msg_zzz", `${ids[rand(ids.length)]}0`];
      // Every thread is asked about every id, so most cursors belong to another thread or table.
      for (const threadId of [chat, taskThread, fork]) {
        for (const afterId of [undefined, ...ids, ...missing]) {
          const limit = [1, 5, 41][rand(3)]!;
          expect(core.threads.transcriptAfter(threadId, afterId, limit)).toEqual(reference(core, threadId, afterId, limit));
        }
      }
    }
    core.close();
  });
});

describe("recent transcript", () => {
  test("is the tail of the full transcript, without tool calls, for chats and task threads, including same-instant messages", () => {
    const t = testClock();
    const core = new HelmCore({ clock: t.clock, seedDefaults: true });
    const thread = core.createThread({ title: "Long chat" });
    const task = core.createTask({ title: "Long task" });
    for (let i = 0; i < 12; i++) {
      const extra = {
        toolCalls: i % 2 ? [{ id: `call${i}`, tool: "helm_task_get", input: {}, output: "tool output", status: "succeeded" as const }] : [],
        attachments: i % 4 ? [] : [{ id: `att${i}`, kind: "file" as const, name: `a${i}.txt`, text: "attached" }],
      };
      core.replyToThread(thread.id, { content: `m${i}`, authorType: "owner", authorId: "owner", ...extra });
      core.postTaskMessage(task.id, { content: `t${i}`, authorType: "owner", authorId: "owner", ...extra });
      if (i % 3 === 0) t.advance(1_000); // most messages share a timestamp, so ordering falls back to the id
    }
    const taskThread = core.createThread({ kind: "task_thread", taskId: task.id }).id;
    for (const id of [thread.id, taskThread]) {
      const all = core.threads.transcript(id);
      expect(all.length).toBeGreaterThanOrEqual(12);
      expect(all.some((m) => m.toolCalls.length)).toBe(true);
      const withoutToolCalls = all.map(({ toolCalls: _, ...m }) => m);
      for (const limit of [1, 5, all.length, 200]) expect(core.threads.recentTranscript(id, limit)).toStrictEqual(withoutToolCalls.slice(-limit));
    }
    core.close();
  });
});

describe("pods & leases", () => {
  test("fenced anchor lease fails over after expiry; stale holder is fenced out", () => {
    const t = testClock("2026-12-07T12:00:00.000Z");
    const core = new HelmCore({ clock: t.clock });
    const podA = newId("pod");
    const podB = newId("pod");
    const caps = { os: "linux" as const, arch: "x64" as const };
    core.registerPod({ id: podA, name: "desk", baseUrl: "http://100.64.0.1:7777", capabilities: caps, tailscaleIp: "100.64.0.1" });
    core.registerPod({ id: podB, name: "laptop", baseUrl: "http://100.64.0.2:7777", capabilities: { ...caps, os: "macos", arch: "arm64" } });

    const a = core.acquireLease("anchor", podA, 30_000);
    if (!a.ok) throw new Error(a.reason);
    expect(a.lease.fenceToken).toBe(1);
    expect(core.acquireLease("anchor", podB, 30_000).ok).toBe(false);
    expect(core.listPods().pods.find((p) => p.id === podA)?.isAnchor).toBe(true);

    t.advance(20_000);
    expect(core.renewLease("anchor", podA, 1, 30_000).ok).toBe(true);
    t.advance(31_000); // A goes silent past expiry
    core.heartbeat(podB);
    const b = core.acquireLease("anchor", podB, 30_000);
    if (!b.ok) throw new Error(b.reason);
    expect(b.lease.fenceToken).toBe(2);
    expect(core.checkFence("anchor", 1)).toBe(false);
    expect(core.checkFence("anchor", 2)).toBe(true);
    const stale = core.renewLease("anchor", podA, 1, 30_000);
    expect(stale.ok).toBe(false);
    expect(core.releaseLease("anchor", podA, 1).ok).toBe(false);

    const pods = core.listPods().pods;
    expect(pods.find((p) => p.id === podB)).toMatchObject({ isAnchor: true, status: "online" });
    t.advance(61_000);
    expect(core.listPods().pods.find((p) => p.id === podA)?.status).toBe("offline");

    // Release keeps the fence monotonic for the next holder.
    // B's lease lapsed during that gap too, so re-acquiring after expiry mints a new fence.
    const b2 = core.acquireLease("anchor", podB, 30_000);
    if (!b2.ok) throw new Error(b2.reason);
    expect(b2.lease.fenceToken).toBe(3);
    expect(core.releaseLease("anchor", podB, 3).ok).toBe(true);
    expect(core.getLease("anchor")).toBeUndefined();
    const again = core.acquireLease("anchor", podA, 30_000);
    expect(again.ok && again.lease.fenceToken).toBe(4);
    core.close();
  });
});

describe("pod status events", () => {
  test("repeated heartbeats are silent; new, changed and recovered pods are announced", () => {
    const t = testClock();
    const core = new HelmCore({ clock: t.clock });
    const seen: string[] = [];
    core.subscribe((event) => {
      if (event.type === "pod.status") seen.push(event.status);
    });
    const peer = { id: newId("pod"), name: "Peer", baseUrl: "http://peer:7777", capabilities: { os: "linux" as const, arch: "x64" as const } };
    core.registerPod(peer);
    for (let i = 0; i < 5; i++) {
      t.advance(5_000);
      core.registerPod(peer);
    }
    expect(seen).toEqual(["online"]);
    expect(core.listPods().pods.find((p) => p.id === peer.id)?.lastHeartbeatAt).toBe(t.iso() as never); // still recorded

    core.registerPod({ ...peer, status: "degraded" });
    core.registerPod({ ...peer, status: "degraded" });
    expect(seen).toEqual(["online", "degraded"]);

    core.registerPod(peer);
    t.advance(61_000); // heartbeat goes stale, so the pod reads as offline
    core.registerPod(peer);
    expect(seen).toEqual(["online", "degraded", "online", "online"]);
    core.close();
  });
});

describe("rpc surface", () => {
  test("every protocol method has a handler and responses validate", async () => {
    const core = new HelmCore();
    const handlers = createRpcHandlers(core);
    expect(Object.keys(handlers).sort()).toEqual(Object.keys(RpcMethods).sort());

    const created = await dispatchRpc(handlers, { id: "1", method: "tasks.create", params: { title: "Via RPC" } });
    expect(created.ok).toBe(true);
    const list = await dispatchRpc(handlers, { id: "2", method: "tasks.list", params: {} });
    expect(list.ok && (list.result as { items: unknown[] }).items).toHaveLength(1);
    const bad = await dispatchRpc(handlers, { id: "3", method: "tasks.get", params: { key: "T-99" } });
    expect(bad).toMatchObject({ ok: false, error: { code: "not_found" } });
    const invalid = await dispatchRpc(handlers, { id: "4", method: "tasks.create", params: {} });
    expect(invalid).toMatchObject({ ok: false, error: { code: "bad_request" } });
    const health = await dispatchRpc(handlers, { id: "5", method: "system.health" });
    expect(health.ok).toBe(true);
    const qt = await dispatchRpc(handlers, { id: "6", method: "quietTime.set", params: { config: { enabled: true, startHour: 21, endHour: 7 } } });
    expect(qt.ok).toBe(true);
    expect(core.getQuietTime().startHour).toBe(21);
    for (const method of ["agents.list", "routing.rules.list", "connectors.list", "mesh.pods.list", "memory.blocks.list", "events.list", "decisions.list", "allowances.list", "runs.list", "threads.list", "memory.matters.list"]) {
      const r = await dispatchRpc(handlers, { id: method, method, params: {} });
      expect(r.ok).toBe(true);
    }
    core.close();
  });

  test("stream events are emitted for local mutations", () => {
    const core = new HelmCore();
    const seen: string[] = [];
    const off = core.subscribe((e) => {
      expect(HelmStreamEvent.safeParse(e).success).toBe(true);
      seen.push(e.type);
    });
    const t = core.createTask({ title: "Streamed" });
    core.moveTaskStatus(t.id, "working");
    off();
    core.createTask({ title: "Unseen" });
    expect(seen).toEqual(["task.created", "task.updated", "breadcrumb.added"]);
    core.close();
  });
});
