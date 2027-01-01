import { expect, test } from "bun:test";
import { HelmCore } from "../core";
import { syncPair } from "./helpers";

test("legacy task threads still wake Helm, replicated across pods", () => {
  const a = new HelmCore();
  const b = new HelmCore();
  try {
    const helm = a.ensureDefaultMainAgent().role!;
    const task = a.createTask({ title: "Investigate", ownerRoleId: helm.id });
    const thread = a.createThread({ taskId: task.id, kind: "task_thread" });
    const sideChat = a.createThread({ taskId: task.id, kind: "side_chat" });
    syncPair(a, b);
    for (const core of [a, b]) {
      expect(core.getThread(thread.id)?.roleId).toBe(helm.id);
      expect(core.getThread(sideChat.id)?.roleId).toBe(helm.id);
    }
    const { runId } = b.sendToThread(thread.id, {
      authorType: "owner", authorId: "owner", authorName: "Owner", content: "Follow up",
    });
    expect(b.runs.get(runId!)).toMatchObject({ agentId: helm.id, taskId: task.id, threadId: thread.id });
  } finally {
    a.close();
    b.close();
  }
});

test("migration 21 drops the local event_inbox table", () => {
  const core = new HelmCore();
  try {
    expect(core.db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'event_inbox'")).toBeUndefined();
  } finally {
    core.close();
  }
});
