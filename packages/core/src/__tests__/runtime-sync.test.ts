import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { type HelmStreamEvent, type ToolCall, newId } from "@helm/protocol";
import { DEFAULT_ROLE_PACKS } from "@helm/protocol/role-fixtures";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelmCore } from "../core";
import { LATEST_SCHEMA_VERSION, MIGRATIONS } from "../db/schema";
import { testClock } from "./helpers";

const roleTemplate = DEFAULT_ROLE_PACKS[0];

test("role upsert creates and emits the main thread once, including for legacy roles", () => {
  const core = new HelmCore({ seedRoles: DEFAULT_ROLE_PACKS });
  try {
    const legacy = core.listRoles()[0]!;
    expect(core.listThreads({ roleId: legacy.id }).items).toHaveLength(0);
    const created: string[] = [];
    core.subscribe((event) => {
      if (event.type === "thread.created") created.push(event.thread.id);
    });
    core.upsertRole({ id: legacy.id, role: legacy });
    const { role } = core.upsertRole({ role: { ...roleTemplate, slug: "new-agent", name: "New Agent" } });
    const main = core.ensureRoleMainThread(role.id);
    expect(main).toMatchObject({ kind: "role_main", roleId: role.id, title: "New Agent", status: "active" });
    core.upsertRole({ id: role.id, role: { ...role, name: "Renamed" } });
    expect(core.listThreads({ roleId: role.id }).items.map((thread) => thread.id)).toEqual([main.id]);
    expect(created).toEqual([core.ensureRoleMainThread(legacy.id).id, main.id]);
  } finally {
    core.close();
  }
});

test("task stays in needs_decision until the last approval and stays there on a final denial", () => {
  const core = new HelmCore();
  try {
    const { role } = core.upsertRole({ role: roleTemplate });
    const task = core.createTask({ title: "Decision-driven task", status: "working" });
    const request = (actionTool: string) => core.requestDecision({
      taskId: task.id, roleId: role.id, requesterType: "owner", requesterName: "Owner",
      actionTool, summary: actionTool,
    }).decision;
    const first = request("review");
    const second = request("publish");
    expect(core.getTask(task.id).task.status).toBe("needs_decision");
    core.resolveDecision(first.id, { kind: "approve_once" });
    expect(core.getTask(task.id).task.status).toBe("needs_decision");
    core.resolveDecision(second.id, { kind: "approve_once" });
    expect(core.getTask(task.id).task.status).toBe("working");
    core.resolveDecision(request("release").id, { kind: "deny" });
    expect(core.getTask(task.id).task.status).toBe("needs_decision");
  } finally {
    core.close();
  }
});

test("task messages preserve tool calls on migration, reopen, and replication", () => {
  const folder = mkdtempSync(join(tmpdir(), "helm-task-tool-calls-"));
  const path = join(folder, "v1.sqlite");
  const taskId = newId("task");
  const threadId = newId("thread");
  const oldMessageId = newId("message");
  const at = new Date().toISOString();
  const raw = new Database(path);
  raw.exec(MIGRATIONS[0]!.sql);
  raw.exec("PRAGMA user_version = 1");
  raw.run(
    "INSERT INTO tasks (id, key_num, title, status, domain, priority, created_by, created_at, updated_at) VALUES (?, 1, 'Legacy', 'backlog', 'hybrid', 'normal', 'owner', ?, ?)",
    [taskId, at, at],
  );
  raw.run(
    "INSERT INTO task_messages (id, task_id, thread_id, author_type, author_id, content, created_at) VALUES (?, ?, ?, 'owner', 'owner', 'old content', ?)",
    [oldMessageId, taskId, threadId, at],
  );
  raw.close();
  const core = HelmCore.open(path);
  const replica = new HelmCore();
  const toolCalls: ToolCall[] = [{ id: "tc-1", tool: "helm_task_get", input: {}, status: "succeeded" }];
  try {
    expect(core.db.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(core.threads.getMessage(oldMessageId)?.toolCalls).toEqual([]);
    expect(core.db.migrate()).toBe(LATEST_SCHEMA_VERSION);
    const task = core.createTask({ title: "Tool result" });
    const message = core.postTaskMessage(task.id, { authorType: "agent", authorId: "agent", content: "", toolCalls });
    expect(message.toolCalls).toEqual(toolCalls);
    expect(core.threads.getMessage(message.id)?.toolCalls).toEqual(toolCalls);
    expect(replica.pullFrom(core).rejected).toEqual([]);
    expect(replica.listTaskMessages(task.id)[0]?.toolCalls).toEqual(toolCalls);
    expect(replica.threads.getMessage(message.id)?.toolCalls).toEqual(toolCalls);
    const reopened = HelmCore.open(path);
    try {
      expect(reopened.threads.getMessage(message.id)?.toolCalls).toEqual(toolCalls);
      expect(reopened.threads.getMessage(oldMessageId)?.toolCalls).toEqual([]);
    } finally {
      reopened.close();
    }
  } finally {
    replica.close();
    core.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("remote stream events follow the committed projection and coalesce replayed and stale ops", () => {
  const clock = testClock();
  const a = new HelmCore({ clock: clock.clock });
  const b = new HelmCore({ clock: clock.clock });
  const c = new HelmCore({ clock: clock.clock });
  try {
    const { role } = a.upsertRole({ role: roleTemplate });
    const task = a.createTask({ title: "Before", status: "working" });
    a.updateTask(task.id, { title: "Final" });
    const main = a.ensureRoleMainThread(role.id);
    a.replyToThread(main.id, { content: "Review", authorType: "owner", authorId: "owner" });
    const run = a.startRun({ agentId: role.id, threadId: main.id, taskId: task.id });
    const allowance = a.createAllowance({ grantedBy: "owner", toolPattern: "review" });
    const decision = a.requestDecision({
      roleId: role.id, taskId: task.id, runId: run.id, requesterType: "owner", requesterName: "Owner",
      actionTool: "review", summary: "Review changes",
    }).decision;
    const events: HelmStreamEvent[] = [];
    const statesAtDecision: unknown[] = [];
    b.subscribe((event) => {
      events.push(event);
      if (event.type === "decision.resolved") statesAtDecision.push(b.getTask(task.id).task.status);
    });

    expect(b.pullFrom(a).rejected).toEqual([]);
    expect(events.map((event) => event.type).sort()).toEqual([
      "allowance.changed", "decision.requested", "message.created", "run.started", "task.created", "thread.created",
    ]);
    expect(events).toContainEqual({ type: "task.created", task: b.getTask(task.id).task });
    expect(b.getTask(task.id).task).toMatchObject({ title: "Final", status: "needs_decision" });
    c.pullFrom(a);
    clock.advance(1);
    c.updateTask(task.id, { title: "Stale title" });

    events.length = 0;
    clock.advance(1);
    a.updateTask(task.id, { title: "Approved revision" });
    a.resolveDecision(decision.id, { kind: "approve_once" });
    a.updateRunStatus(run.id, "running");
    a.revokeAllowance(allowance.id);
    expect(b.pullFrom(a).rejected).toEqual([]);
    expect(statesAtDecision).toEqual(["working"]);
    expect(events.map((event) => event.type).sort()).toEqual([
      "allowance.changed", "decision.resolved", "run.updated", "task.updated",
    ]);
    expect(events).toContainEqual({
      type: "task.updated", task: b.getTask(task.id).task, changed: ["title", "status", "updatedAt"],
    });
    events.length = 0;
    expect(b.pullFrom(c).applied).toBe(1);
    expect(b.applyRemoteOps(a.exportOpsSince()).applied).toBe(0);
    expect(events).toEqual([]);
  } finally {
    a.close();
    b.close();
    c.close();
  }
});

test("bulk backfill keeps execution events and publishes a refresh edge", () => {
  const source = new HelmCore();
  const peer = new HelmCore();
  try {
    const { role } = source.upsertRole({ role: roleTemplate });
    const thread = source.ensureRoleMainThread(role.id);
    const waiting = source.startRun({ agentId: role.id, threadId: thread.id });
    peer.pullFrom(source);
    source.updateRunStatus(waiting.id, "waiting_decision");
    const decision = source.requestDecision({
      roleId: role.id, runId: waiting.id, requesterType: "owner", requesterName: "Owner", actionTool: "test", summary: "Test",
    }).decision;
    source.resolveDecision(decision.id, { kind: "approve_once" });
    const queued = source.startRun({ agentId: role.id, threadId: thread.id, targetPodId: peer.podId });
    const cancelled = source.startRun({ agentId: role.id, threadId: thread.id });
    source.cancelRun(cancelled.id);
    for (let i = 0; i < 55; i++) source.createTask({ title: `Backfill ${i}` });
    source.deleteRole(role.id);
    const events: HelmStreamEvent[] = [];
    peer.subscribe((event) => events.push(event));
    expect(peer.pullFrom(source).rejected).toEqual([]);
    expect(events.map((event) => event.type)).toEqual([
      "run.updated", "decision.resolved", "run.started", "run.finished", "agent.deleted", "mesh.sync.progress", "mesh.sync.progress",
    ]);
    expect(events).toContainEqual({ type: "run.started", run: queued });
    expect(events.at(-1)).toMatchObject({ progress: { phase: "idle", appliedOps: expect.any(Number) } });
  } finally {
    source.close();
    peer.close();
  }
});

test("a queued remote run projects when its dependencies arrive on a different pod chain", () => {
  const author = new HelmCore();
  const dispatcher = new HelmCore();
  const target = new HelmCore();
  try {
    const { role } = author.upsertRole({ role: roleTemplate });
    const thread = author.ensureRoleMainThread(role.id);
    expect(dispatcher.pullFrom(author).rejected).toEqual([]);
    const run = dispatcher.startRun({ agentId: role.id, threadId: thread.id, targetPodId: target.podId });
    const events: HelmStreamEvent[] = [];
    target.subscribe((event) => events.push(event));
    expect(target.applyRemoteOps(dispatcher.exportOpsSince(author.getSyncCursor())).rejected).toEqual([]);
    expect(target.runs.get(run.id)).toBeUndefined();
    expect(events).toEqual([]);
    expect(target.pullFrom(author).rejected).toEqual([]);
    expect(target.runs.get(run.id)).toEqual(run);
    expect(events).toContainEqual({ type: "run.started", run });
  } finally {
    target.close();
    dispatcher.close();
    author.close();
  }
});

test("repairing the same legacy role on two pods converges on one main thread", () => {
  const first = new HelmCore({ seedRoles: DEFAULT_ROLE_PACKS });
  const second = new HelmCore();
  try {
    const role = first.listRoles()[0]!;
    expect(second.pullFrom(first).rejected).toEqual([]);
    first.upsertRole({ id: role.id, role });
    second.upsertRole({ id: role.id, role });
    expect(first.pullFrom(second).rejected).toEqual([]);
    expect(second.pullFrom(first).rejected).toEqual([]);
    const threads = first.listThreads({ roleId: role.id }).items;
    expect(threads).toHaveLength(1);
    expect(second.listThreads({ roleId: role.id }).items).toEqual(threads);
  } finally {
    second.close();
    first.close();
  }
});
