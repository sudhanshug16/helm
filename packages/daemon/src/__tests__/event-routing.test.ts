import { afterAll, expect, test } from "bun:test";
import { DEFAULT_MAIN_AGENT_ID, newId } from "@helm/protocol";
import { cleanupDirs, startDaemon } from "./helpers";

afterAll(cleanupDirs);

test("a task from Work starts in its own chat, which the next start goes on in", async () => {
  const t = await startDaemon();
  try {
    const { core } = t.daemon;
    const task = core.createTask({ title: "Investigate", description: "Details" });
    const first = await t.rpc("board.dispatch", { taskId: task.id, body: "Please investigate" });
    expect(Object.keys(first).sort()).toEqual(["runId", "task", "threadId"]);
    expect(first.task).toMatchObject({ id: task.id, ownerRoleId: DEFAULT_MAIN_AGENT_ID, status: "working", threadId: first.threadId });
    expect(core.getThread(first.threadId)).toMatchObject({ taskId: task.id, kind: "task_thread", roleId: DEFAULT_MAIN_AGENT_ID });
    expect(core.runs.get(first.runId)).toMatchObject({ taskId: task.id, threadId: first.threadId });
    const said = () => core.listThreadMessages(first.threadId).items.filter((m) => m.authorType === "owner").map((m) => m.content);
    expect(said()).toEqual(["[work global] Please investigate"]);
    await t.daemon.runtime.waitForRun(first.runId);

    const project = core.createProject({ name: "Support" });
    core.updateTask(task.id, { projectId: project.id, status: "parked" });
    const again = await t.rpc("board.dispatch", { taskId: task.id });
    expect(again).toMatchObject({ threadId: first.threadId, task: { status: "working" } });
    expect(again.runId).not.toBe(first.runId);
    expect(said()).toContain("[work support] Details");
    await t.daemon.runtime.waitForRun(again.runId);

    core.moveTaskStatus(task.id, "archived");
    const back = await t.rpc("board.dispatch", { taskId: task.id });
    expect(back.task.status).toBe("working");
    await t.daemon.runtime.waitForRun(back.runId);

    // Shipping puts the chat away. The same start again is still answered from there, and makes no new chat.
    const start = { taskId: task.id, requestId: "r1" };
    const last = await t.rpc("board.dispatch", start);
    await t.daemon.runtime.waitForRun(last.runId);
    core.moveTaskStatus(task.id, "shipped");
    const chats = core.listThreads({ taskId: task.id }).items.length;
    expect(await t.rpc("board.dispatch", start)).toMatchObject({ threadId: last.threadId, runId: last.runId, task: { status: "shipped" } });
    expect(core.listThreads({ taskId: task.id }).items).toHaveLength(chats);
  } finally {
    await t.stop();
  }
});

test("a task can be given a computer when it starts, and sending the start again changes nothing", async () => {
  const t = await startDaemon();
  try {
    const { core } = t.daemon, here = core.podId, other = newId("pod");
    const { id } = core.createTask({ title: "Render" });
    const first = await t.rpc("board.dispatch", { taskId: id, requestId: "r1", from: "phone", runOn: { podId: other, only: true } });
    expect(core.getThread(first.threadId)).toMatchObject({ pinnedPodId: other });
    expect(core.runs.get(first.runId)!.podId).toBe(other);
    core.moveTaskStatus(id, "parked");
    const again = await t.rpc("board.dispatch", { taskId: id, requestId: "r1", runOn: { podId: here, only: true } });
    expect(again).toMatchObject({ runId: first.runId, task: { status: "parked" } });
    expect(core.getThread(first.threadId)).toMatchObject({ pinnedPodId: other });
    // `null`: the owner's order, and without it nothing changes.
    await t.rpc("board.dispatch", { taskId: id, requestId: "r2" });
    expect(core.getThread(first.threadId)).toMatchObject({ pinnedPodId: other });
    await t.rpc("board.dispatch", { taskId: id, requestId: "r3", runOn: null });
    expect(core.getThread(first.threadId)!.pinnedPodId).toBeUndefined();
    // The same request of another task is another one.
    const task = core.createTask({ title: "Another" });
    expect((await t.rpc("board.dispatch", { taskId: task.id, requestId: "r1" })).threadId).not.toBe(first.threadId);
  } finally {
    await t.stop();
  }
});
