import { expect, test } from "bun:test";
import { DEFAULT_MAIN_AGENT_ID, newId } from "@helm/protocol";
import { ORCHESTRATOR_ROLE } from "@helm/protocol/role-fixtures";
import { HelmCore } from "../core";
import { syncPair } from "./helpers";

test("routing projects and task origin replicate across pods on create and update", () => {
  const a = new HelmCore();
  const b = new HelmCore();
  try {
    const role = a.ensureDefaultMainAgent().role!;
    const project = a.createProject({ name: "Support" });
    const { rule } = a.upsertRoutingRule({ rule: {
      name: "Support", source: "slack", matchPattern: "#support:**",
      action: "create_task", targetRoleId: role.id, projectId: project.id,
    } });
    const connectorId = newId("connector");
    const { task, event } = a.ingestEvent({
      connectorId, source: "slack", dedupeKey: "message-1", channelOrRepo: "#support",
      summary: "Help with setup", payload: { thread_ts: "10.20" }, actorId: "U1", actorName: "Sam",
    });
    expect(task).toMatchObject({
      status: "backlog", projectId: project.id, ownerRoleId: DEFAULT_MAIN_AGENT_ID,
      origin: { source: "slack", connectorId, eventId: event.id, channelOrRepo: "#support", threadRef: "10.20", actorId: "U1", actorName: "Sam" },
    });
    syncPair(a, b);
    expect(b.events.getRule(rule.id)).toEqual(rule);
    expect(b.getTask(task!.id).task).toEqual(task!);

    b.updateTask(task!.id, { origin: { ...task!.origin!, threadRef: "10.30" } });
    b.upsertRoutingRule({ rule: { ...rule, projectId: undefined } });
    syncPair(a, b);
    expect(a.getTask(task!.id).task.origin?.threadRef).toBe("10.30");
    expect(a.events.getRule(rule.id)?.projectId).toBeUndefined();
  } finally {
    a.close();
    b.close();
  }
});

test("reassigning a task updates replicated active task threads and follow-up runs", () => {
  const a = new HelmCore();
  const b = new HelmCore();
  try {
    const original = a.ensureDefaultMainAgent().role!;
    const next = a.upsertRole({ role: ORCHESTRATOR_ROLE }).role;
    const task = a.createTask({ title: "Investigate", ownerRoleId: original.id });
    const thread = a.createThread({ taskId: task.id, roleId: original.id, kind: "task_thread" });
    const sideChat = a.createThread({ taskId: task.id, roleId: original.id, kind: "side_chat" });
    syncPair(a, b);

    a.updateTask(task.id, { ownerRoleId: next.id });
    syncPair(a, b);
    for (const core of [a, b]) {
      expect(core.getThread(thread.id)?.roleId).toBe(next.id);
      expect(core.getThread(sideChat.id)?.roleId).toBe(original.id);
    }
    const { runId } = b.sendToThread(thread.id, {
      authorType: "owner", authorId: "owner", authorName: "Owner", content: "Follow up",
    });
    expect(b.runs.get(runId!)).toMatchObject({ agentId: next.id, taskId: task.id, threadId: thread.id });
    expect(b.listEvents().items).toHaveLength(0);
  } finally {
    a.close();
    b.close();
  }
});
