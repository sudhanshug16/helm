import { afterAll, expect, test } from "bun:test";
import { DEFAULT_MAIN_AGENT_ID, type ThreadId } from "@helm/protocol";
import { cleanupDirs, startDaemon } from "./helpers";

afterAll(cleanupDirs);

const OWNER = { type: "owner" as const, id: "owner", name: "Owner" };
const out = (res: unknown) => {
  expect((res as { status: string }).status).toBe("ok");
  return (res as { output: any }).output;
};

test("helm_task_create auto-links an unlinked side chat, respects linkCurrentThread and never links the main chat", async () => {
  const t = await startDaemon();
  try {
    const { core, tools } = t.daemon;
    const chat = core.createThread({ roleId: DEFAULT_MAIN_AGENT_ID, kind: "side_chat", title: "launch" });
    core.replyToThread(chat.id, { authorType: "owner", authorId: "owner", content: "plan the launch" });
    const ctx = (threadId: ThreadId) => ({ requester: OWNER, roleId: DEFAULT_MAIN_AGENT_ID as never, threadId });

    const first = out(await tools.invoke("helm_task_create", { title: "Launch plan" }, ctx(chat.id)));
    expect(first.task.threadId).toBe(chat.id);
    expect(core.getThread(chat.id)).toMatchObject({ kind: "side_chat", taskId: first.task.id });
    expect(core.listThreadMessages(chat.id).items).toHaveLength(1);

    // Already linked: a second task leaves the link alone unless asked.
    const second = out(await tools.invoke("helm_task_create", { title: "Follow-up" }, ctx(chat.id)));
    expect(second.task.threadId).toBeUndefined();
    expect(core.getThread(chat.id)!.taskId).toBe(first.task.id);
    const third = out(await tools.invoke("helm_task_create", { title: "Relink", linkCurrentThread: true }, ctx(chat.id)));
    expect(core.getThread(chat.id)!.taskId).toBe(third.task.id);
    expect(core.tasks.get(first.task.id)!.threadId).toBeUndefined();

    const other = core.createThread({ roleId: DEFAULT_MAIN_AGENT_ID, kind: "side_chat", title: "other" });
    out(await tools.invoke("helm_task_create", { title: "Unlinked", linkCurrentThread: false }, ctx(other.id)));
    expect(core.getThread(other.id)!.taskId).toBeUndefined();

    const main = core.ensureRoleMainThread();
    const fromMain = out(await tools.invoke("helm_task_create", { title: "From main", linkCurrentThread: true }, ctx(main.id)));
    expect(fromMain.task.threadId).toBeUndefined();
    expect(core.getThread(main.id)!.taskId).toBeUndefined();
  } finally {
    await t.stop();
  }
});

test("helm_thread_link_task links, relinks and unlinks (defaulting to the current thread)", async () => {
  const t = await startDaemon();
  try {
    const { core, tools } = t.daemon;
    const chat = core.createThread({ roleId: DEFAULT_MAIN_AGENT_ID, kind: "side_chat", title: "spike" });
    const a = core.createTask({ title: "A" });
    const b = core.createTask({ title: "B" });
    const ctx = { requester: OWNER, roleId: DEFAULT_MAIN_AGENT_ID as never, threadId: chat.id };

    const linked = out(await tools.invoke("helm_thread_link_task", { task: a.key }, ctx));
    expect(linked.thread).toMatchObject({ id: chat.id, taskId: a.id, kind: "side_chat" });
    expect(linked.task).toMatchObject({ id: a.id, threadId: chat.id });

    const relinked = out(await tools.invoke("helm_thread_link_task", { thread: chat.id, task: b.id }, { requester: OWNER }));
    expect(relinked.thread.taskId).toBe(b.id);
    expect(core.tasks.get(a.id)!.threadId).toBeUndefined();

    const unlinked = out(await tools.invoke("helm_thread_link_task", { task: null }, ctx));
    expect(unlinked.thread.taskId).toBeUndefined();
    expect(unlinked.task).toBeUndefined();
    expect(core.tasks.get(b.id)!.threadId).toBeUndefined();

    const noThread = await tools.invoke("helm_thread_link_task", { task: a.id }, { requester: OWNER });
    expect(noThread.status).not.toBe("ok");
    const main = core.ensureRoleMainThread();
    const onMain = await tools.invoke("helm_thread_link_task", { thread: main.id, task: a.id }, { requester: OWNER });
    expect(onMain.status).not.toBe("ok");
  } finally {
    await t.stop();
  }
});
