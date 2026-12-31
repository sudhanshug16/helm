import { expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import { DEFAULT_CATCH_ALL_RULE_ID, DEFAULT_MAIN_AGENT_ID, newId, helmAgentTemplate } from "@helm/protocol";
import { EventBus } from "../events/bus";
import { InternalEvents } from "../events/internal-events";
import { silentLogger } from "../util/log";
import { cleanupDirs, startDaemon } from "./helpers";

const HELM_ROLE = helmAgentTemplate();

test("board.dispatch routes the same card, applies projects, reuses its thread, and handles ignore and fallback", async () => {
  const t = await startDaemon();
  try {
    const { core } = t.daemon;
    const agent = core.upsertRole({ role: HELM_ROLE }).role;
    const project = core.createProject({ name: "Support" });
    const task = core.createTask({ title: "Investigate", description: "Details" });
    const { rule } = core.upsertRoutingRule({ rule: {
      name: "Board", source: "board", matchPattern: "**", targetRoleId: agent.id,
      projectId: project.id, action: "create_task_and_wake",
    } });

    const dispatch = await t.rpc("board.dispatch", { taskId: task.id, body: "Please investigate" });
    expect(dispatch).toMatchObject({
      task: { id: task.id, ownerRoleId: agent.id, projectId: project.id, status: "working", threadId: dispatch.threadId },
      matchedRuleId: rule.id, action: "create_task_and_wake",
      event: { source: "board", channelOrRepo: "global", connectorId: "conn_00000000000000000000000006" },
    });
    expect(core.getThread(dispatch.threadId)).toMatchObject({ taskId: task.id, kind: "task_thread", roleId: agent.id });
    expect(core.runs.get(dispatch.runId)).toMatchObject({ agentId: agent.id, taskId: task.id, threadId: dispatch.threadId, triggerEventId: dispatch.event.id });
    expect(core.listThreadMessages(dispatch.threadId).items.map((m) => m.content)).toContain("[work global] Please investigate");

    const otherProject = core.createProject({ name: "Other" });
    core.upsertRoutingRule({ rule: { ...rule, action: "wake_role", projectId: otherProject.id, matchPattern: "support:**" } });
    const again = await t.rpc("board.dispatch", { taskId: task.id });
    expect(again).toMatchObject({
      task: { id: task.id, projectId: project.id }, threadId: dispatch.threadId,
      matchedRuleId: rule.id, action: "wake_role",
      event: { channelOrRepo: "support", payload: { taskId: task.id, projectId: project.id } },
    });
    expect(again.runId).toBeDefined();
    expect(again.event.dedupeKey).not.toBe(dispatch.event.dedupeKey);
    expect(core.listThreadMessages(dispatch.threadId).items.map((m) => m.content)).toContain("[work support] Details");

    core.upsertRoutingRule({ rule: { ...rule, action: "ignore" } });
    const ignored = await t.rpc("board.dispatch", { taskId: task.id });
    expect(ignored).toMatchObject({ task: { id: task.id, status: "backlog" }, event: { status: "filtered" }, action: "ignore" });
    expect(ignored.runId).toBeUndefined();
    expect(ignored.threadId).toBeUndefined();

    core.upsertRoutingRule({ rule: { ...rule, action: "create_task" } });
    const queued = await t.rpc("board.dispatch", { taskId: task.id });
    expect(queued).toMatchObject({ task: { id: task.id, status: "backlog" }, action: "create_task" });
    expect(queued.runId).toBeUndefined();

    core.deleteRoutingRule(rule.id);
    const fallback = await t.rpc("board.dispatch", { taskId: task.id });
    expect(fallback).toMatchObject({
      task: { id: task.id, ownerRoleId: DEFAULT_MAIN_AGENT_ID, status: "working" },
      matchedRuleId: DEFAULT_CATCH_ALL_RULE_ID, action: "wake_role", threadId: dispatch.threadId,
    });
    expect(core.runs.get(fallback.runId)?.agentId).toBe(DEFAULT_MAIN_AGENT_ID);
    expect(core.getThread(dispatch.threadId)?.roleId).toBe(DEFAULT_MAIN_AGENT_ID);

    core.deleteRoutingRule(DEFAULT_CATCH_ALL_RULE_ID);
    const unmatched = await t.rpc("board.dispatch", { taskId: task.id });
    expect(unmatched).toMatchObject({ task: { id: task.id, status: "backlog" }, event: { status: "pending" } });
    expect(unmatched.matchedRuleId).toBeUndefined();
    expect(unmatched.runId).toBeUndefined();
    expect(core.listTasks().items).toHaveLength(1);
  } finally {
    await t.stop();
    cleanupDirs();
  }
});

test.each([
  { source: "slack", channel: "#support", payload: { threadTs: "123.456", ts: "124.456" }, threadRef: "123.456" },
  { source: "github", channel: "acme/api", payload: { prNumber: 42 }, threadRef: "42" },
] as const)("$source create_task_and_wake records origin and starts a task-thread run", ({ source, channel, payload, threadRef }) => {
  const core = new HelmCore();
  try {
    const bus = new EventBus(core, silentLogger);
    const role = core.ensureDefaultMainAgent().role!;
    const project = core.createProject({ name: "Support" });
    const connectorId = bus.ensureConnector(source, source).id;
    core.upsertRoutingRule({ rule: {
      name: source, source, matchPattern: "**", action: "create_task_and_wake",
      targetRoleId: role.id, projectId: project.id,
    } });
    const input = { source, connectorId, channelOrRepo: channel, dedupeKey: "one", actorId: "sam", actorName: "Sam", summary: "New request", payload };
    const result = bus.ingest(input, { body: "Request details" });
    const { task, threadId, runId, event } = result;
    expect(task).toMatchObject({
      projectId: project.id, status: "working", ownerRoleId: role.id,
      origin: { source, connectorId, eventId: event.id, channelOrRepo: channel, threadRef, actorId: "sam", actorName: "Sam" },
    });
    expect(core.getTask(task!.id).task.origin).toEqual(task!.origin);
    expect(core.getThread(threadId!)).toMatchObject({ kind: "task_thread", taskId: task!.id, roleId: role.id });
    expect(core.runs.get(runId!)).toMatchObject({ taskId: task!.id, threadId, triggerEventId: event.id });
    expect(core.listThreadMessages(threadId!).items.map((m) => m.content)).toEqual([`[${source} ${channel}] Request details`]);
    expect(bus.ingest(input)).toMatchObject({ duplicate: true, event: { id: event.id } });
    expect(core.listTasks().items).toHaveLength(1);
    expect(core.listRuns().items).toHaveLength(1);
  } finally {
    core.close();
  }
});

test("internal lifecycle events dedupe and leave the catch-all idle", () => {
  let now = Date.parse("2026-12-08T10:00:00Z");
  let anchor = false;
  const core = new HelmCore({ clock: () => new Date(now), podOfflineAfterMs: 10_000 });
  const bus = new EventBus(core, silentLogger);
  const lifecycle = new InternalEvents({ core, bus, logger: silentLogger, isAnchor: () => anchor, cooldownMs: 60_000 });
  try {
    const role = core.ensureDefaultMainAgent().role!;
    const fail = () => {
      const run = core.startRun({ agentId: role.id, threadId: core.ensureRoleMainThread(role.id).id });
      return core.updateRunStatus(run.id, "failed", { error: "network" });
    };
    lifecycle.start(false);
    const first = fail();
    expect(() => core.updateRunStatus(first.id, "failed", { error: "network" })).toThrow(/already failed/);
    fail();

    const task = core.createTask({ title: "Review this", dueAt: "2026-12-08T09:00:00Z" });
    core.updateTask(task.id, { status: "blocked" });
    core.updateTask(task.id, { status: "blocked", title: "Still blocked" });
    core.moveTaskStatus(task.id, "in_review");
    core.moveTaskStatus(task.id, "in_review");
    const archived = core.createTask({ title: "Archived", dueAt: "2026-12-08T09:00:00Z" });
    core.moveTaskStatus(archived.id, "archived");
    const future = core.createTask({ title: "Future", dueAt: "2026-12-08T11:00:00Z" });

    lifecycle.checkOverdue();
    expect(core.listEvents({ source: "internal" }).items.some((e) => e.channelOrRepo === "task.overdue")).toBe(false);
    anchor = true;
    lifecycle.checkOverdue();
    lifecycle.checkOverdue();

    const peer = { id: newId("pod"), name: "Peer", baseUrl: "http://peer:3737", capabilities: { os: "linux", arch: "x64" } as const };
    core.registerPod(peer);
    now += 11_000;
    lifecycle.checkPeers();
    lifecycle.checkPeers();
    core.registerPod(peer);
    now += 11_000;
    lifecycle.checkPeers();

    const events = core.listEvents({ source: "internal" }).items;
    expect(events.map((e) => e.channelOrRepo).sort()).toEqual([
      "pod.offline", "run.failed", "task.overdue", "task.status.blocked", "task.status.in_review",
    ]);
    expect(events.every((e) => e.status === "pending" && e.connectorId === "conn_00000000000000000000000007")).toBe(true);
    expect(events.find((e) => e.channelOrRepo === "run.failed")).toMatchObject({
      dedupeKey: `run.failed:${first.id}`, summary: "Helm failed: network", payload: { runId: first.id, error: "network" },
    });
    expect(events.find((e) => e.channelOrRepo === "task.overdue")).toMatchObject({
      dedupeKey: `task.overdue:${task.id}:2026-12-08`, payload: { taskId: task.id },
    });
    expect(events.find((e) => e.channelOrRepo === "pod.offline")?.payload).toEqual({ podId: peer.id, podName: peer.name });
    expect(core.listRuns().items).toHaveLength(2);

    now += 60_000;
    fail();
    core.registerPod(peer);
    now += 11_000;
    lifecycle.checkPeers();
    expect(core.listEvents({ source: "internal" }).items).toHaveLength(7);

    lifecycle.stop();
    core.moveTaskStatus(future.id, "blocked");
    expect(core.listEvents({ source: "internal" }).items).toHaveLength(7);
  } finally {
    lifecycle.stop();
    core.close();
  }
});

test("an explicit internal rule wakes a role and its failed run cannot emit another failure, even across pods", () => {
  const core = new HelmCore();
  const worker = new HelmCore();
  const bus = new EventBus(core, silentLogger);
  const lifecycle = new InternalEvents({ core, bus, logger: silentLogger, isAnchor: () => true, cooldownMs: 0 });
  const workerLifecycle = new InternalEvents({
    core: worker, bus: new EventBus(worker, silentLogger), logger: silentLogger, isAnchor: () => false, cooldownMs: 0,
  });
  try {
    const role = core.ensureDefaultMainAgent().role!;
    const { rule } = core.upsertRoutingRule({ rule: {
      name: "Failures", source: "internal", matchPattern: "run.failed:**", action: "wake_role", targetRoleId: role.id,
    } });
    lifecycle.start(false);
    workerLifecycle.start(false);
    const original = core.startRun({ agentId: role.id, threadId: core.ensureRoleMainThread(role.id).id });
    core.updateRunStatus(original.id, "failed", { error: "first" });
    const [event] = core.listEvents({ source: "internal" }).items;
    expect(event).toMatchObject({ status: "routed", routedRoleId: rule.targetRoleId });
    const followUp = core.listRuns().items.find((run) => run.triggerEventId === event?.id);
    expect(followUp).toMatchObject({ agentId: role.id, triggerEventId: event?.id });
    worker.pullFrom(core);
    expect(worker.events.getEvent(event!.id)).toBeUndefined();
    worker.moveRun(followUp!.id, { podId: worker.podId, epoch: 2 });
    worker.updateRunStatus(followUp!.id, "failed", { error: "second" });
    core.pullFrom(worker);
    expect(core.runs.get(followUp!.id)?.status).toBe("failed");
    expect(core.listEvents({ source: "internal" }).items).toHaveLength(1);
    expect(worker.listEvents({ source: "internal" }).items).toHaveLength(0);
    expect(core.listRuns().items).toHaveLength(2);
  } finally {
    lifecycle.stop();
    workerLifecycle.stop();
    core.close();
    worker.close();
  }
});
