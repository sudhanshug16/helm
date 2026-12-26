import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type HelmStreamEvent, type Task, type Thread } from "@helm/protocol";
import { HelmCore } from "../core";
import { createRpcHandlers, dispatchRpc } from "../rpc";
import { testClock } from "./helpers";

function setup() {
  const clock = testClock();
  const core = new HelmCore({ seedDefaults: true, clock: clock.clock });
  const helm = core.getRole("helm")!.id;
  const events: HelmStreamEvent[] = [];
  core.subscribe((event) => events.push(event));
  const threadEvents = () => events.filter((e): e is Extract<HelmStreamEvent, { type: "thread.updated" }> => e.type === "thread.updated").map((e) => e.thread);
  const taskEvents = () => events.filter((e): e is Extract<HelmStreamEvent, { type: "task.updated" }> => e.type === "task.updated");
  const chat = (title: string): Thread => {
    const thread = core.createThread({ roleId: helm, title, kind: "side_chat" });
    core.replyToThread(thread.id, { content: "can you plan the launch?", authorType: "owner", authorId: "owner" });
    core.replyToThread(thread.id, { content: "here is a plan", authorType: "agent", authorId: helm, authorName: "Helm" });
    return core.getThread(thread.id)!;
  };
  const task = (title: string): Task => core.createTask({ title }, { actor: "owner" });
  return { core, clock, helm, events, threadEvents, taskEvents, chat, task, handlers: createRpcHandlers(core) };
}

const storedIn = (core: HelmCore, threadId: string) => ({
  thread: core.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM thread_messages WHERE thread_id = ?", threadId)!.n,
  task: core.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM task_messages WHERE thread_id = ?", threadId)!.n,
});

describe("linkThreadToTask", () => {
  test("links an unlinked side chat: thread.taskId + task.threadId set, side_chat kind and thread_messages kept", () => {
    const { core, chat, task, threadEvents, taskEvents } = setup();
    const thread = chat("Launch");
    const t = task("Plan launch");
    const res = core.linkThreadToTask(thread.id, t.key);
    expect(res.thread).toMatchObject({ id: thread.id, kind: "side_chat", taskId: t.id });
    expect(res.task).toMatchObject({ id: t.id, threadId: thread.id });
    expect(core.tasks.get(t.id)!.threadId).toBe(thread.id);
    expect(storedIn(core, thread.id)).toEqual({ thread: 2, task: 0 });
    expect(core.listThreadMessages(thread.id).items.map((m) => m.content).sort()).toEqual(["can you plan the launch?", "here is a plan"]);
    expect(threadEvents().at(-1)).toMatchObject({ id: thread.id, taskId: t.id });
    expect(taskEvents().at(-1)).toMatchObject({ task: { id: t.id, threadId: thread.id }, changed: ["threadId"] });

    // Idempotent: relinking to the same task emits nothing and changes nothing.
    const before = { threads: threadEvents().length, tasks: taskEvents().length };
    core.linkThreadToTask(thread.id, t.id);
    expect({ threads: threadEvents().length, tasks: taskEvents().length }).toEqual(before);
    core.close();
  });

  test("does not steal the primary thread from a task that already has one", () => {
    const { core, chat, task } = setup();
    const t = task("Has a thread");
    const dedicated = core.threads.ensureTaskThread(t.id);
    const thread = chat("Side");
    const res = core.linkThreadToTask(thread.id, t.id);
    expect(res.thread.taskId).toBe(t.id);
    expect(core.tasks.get(t.id)!.threadId).toBe(dedicated.id);
    core.close();
  });

  test("relinks to another task (clearing the previous task's threadId) and unlinks with null", () => {
    const { core, chat, task, taskEvents } = setup();
    const thread = chat("Launch");
    const a = task("A");
    const b = task("B");
    core.linkThreadToTask(thread.id, a.id);
    const relinked = core.linkThreadToTask(thread.id, b.id);
    expect(relinked.thread).toMatchObject({ kind: "side_chat", taskId: b.id });
    expect(relinked.previousTask).toMatchObject({ id: a.id });
    expect(core.tasks.get(a.id)!.threadId).toBeUndefined();
    expect(core.tasks.get(b.id)!.threadId).toBe(thread.id);
    expect(taskEvents().filter((e) => e.task.id === a.id).at(-1)!.task.threadId).toBeUndefined();

    const unlinked = core.linkThreadToTask(thread.id, null);
    expect(unlinked.thread.taskId).toBeUndefined();
    expect(unlinked.thread.kind).toBe("side_chat");
    expect(unlinked.task).toBeUndefined();
    expect(core.tasks.get(b.id)!.threadId).toBeUndefined();
    expect(storedIn(core, thread.id)).toEqual({ thread: 2, task: 0 });
    core.close();
  });

  test("rejects the main chat and a task's dedicated thread; unknown tasks are not found", () => {
    const { core, task, chat } = setup();
    const t = task("A");
    const main = core.ensureRoleMainThread();
    expect(() => core.linkThreadToTask(main.id, t.id)).toThrow(/main chat/);
    const dedicated = core.threads.ensureTaskThread(t.id);
    expect(() => core.linkThreadToTask(dedicated.id, null)).toThrow(/dedicated/);
    expect(() => core.linkThreadToTask(dedicated.id, task("B").id)).toThrow(/dedicated/);
    expect(() => core.linkThreadToTask(chat("x").id, "T-9999")).toThrow();
    core.close();
  });

  test("task messages posted to a task whose primary is a linked side chat go to a dedicated task thread", () => {
    const { core, chat, task } = setup();
    const thread = chat("Launch");
    const t = task("A");
    core.linkThreadToTask(thread.id, t.id);
    const m = core.tasks.postMessage(t.id, { content: "result", authorType: "agent", authorId: "helm" });
    expect(m.threadId).not.toBe(thread.id);
    expect(core.getThread(m.threadId)!.kind).toBe("task_thread");
    expect(core.tasks.get(t.id)!.threadId).toBe(thread.id);
    expect(storedIn(core, thread.id)).toEqual({ thread: 2, task: 0 });
    // A second post reuses the same dedicated thread.
    const again = core.tasks.postMessage(t.id, { content: "more", authorType: "agent", authorId: "helm" });
    expect(again.threadId).toBe(m.threadId);
    core.close();
  });

  test("threads.linkTask RPC links, relinks and unlinks", async () => {
    const { core, chat, task, handlers } = setup();
    const thread = chat("Launch");
    const a = task("A");
    const res = await dispatchRpc(handlers, { id: "1", method: "threads.linkTask", params: { threadId: thread.id, taskId: a.id } });
    expect(res).toMatchObject({ ok: true, result: { thread: { id: thread.id, taskId: a.id, kind: "side_chat" }, task: { id: a.id, threadId: thread.id } } });
    const off = await dispatchRpc(handlers, { id: "2", method: "threads.linkTask", params: { threadId: thread.id, taskId: null } });
    expect(off.ok).toBe(true);
    const offResult = (off as { result: { thread: Thread; task?: Task } }).result;
    expect(offResult.thread.taskId).toBeUndefined();
    expect(offResult.task).toBeUndefined();
    const main = core.ensureRoleMainThread();
    const bad = await dispatchRpc(handlers, { id: "3", method: "threads.linkTask", params: { threadId: main.id, taskId: a.id } });
    expect(bad).toMatchObject({ ok: false, error: { code: "bad_request" } });
    core.close();
  });

  test("updating a task's title retitles its task_thread and emits thread.updated", () => {
    const { core, task, events } = setup();
    const t = task("https://noscrubsgroup.slack.com/archives/C123/p999");
    const taskThread = core.threads.ensureTaskThread(t.id);
    expect(taskThread.title).toBe(`${t.key}: https://noscrubsgroup.slack.com/archives/C123/p999`);
    events.length = 0;

    core.updateTask(t.id, { title: "Fold L4: fix ticket assignment" });

    expect(core.getThread(taskThread.id)!.title).toBe(`${t.key}: Fold L4: fix ticket assignment`);
    expect(events.some((e) => e.type === "thread.updated" && e.thread.id === taskThread.id && e.thread.title === `${t.key}: Fold L4: fix ticket assignment`)).toBe(true);
    core.close();
  });

  test("reopening a database repairs stale task_thread titles (including shipped tasks) and is a no-op once synced", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-task-thread-sync-"));
    const dbPath = join(dir, "core.db");
    try {
      const first = new HelmCore({ path: dbPath, seedDefaults: true });
      const t = first.createTask({ title: "Fix scrubber pay bug", status: "working" }, { actor: "owner" });
      const taskThread = first.threads.ensureTaskThread(t.id);
      // Simulate a pre-fix DB where the task was renamed without retitling its task_thread, then shipped.
      first.db.run("UPDATE threads SET title = ? WHERE id = ?", `${t.key}: check this out https://slack.example/p1`, taskThread.id);
      first.moveTaskStatus(t.id, "in_review", "owner");
      first.moveTaskStatus(t.id, "shipped", "owner");
      first.close();

      const second = new HelmCore({ path: dbPath });
      expect(second.getThread(taskThread.id)!.title).toBe(`${t.key}: Fix scrubber pay bug`);
      const opsAfterRepair = second.oplog.count();
      second.close();

      const third = new HelmCore({ path: dbPath });
      expect(third.getThread(taskThread.id)!.title).toBe(`${t.key}: Fix scrubber pay bug`);
      expect(third.oplog.count()).toBe(opsAfterRepair);
      third.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("chats started for a task", () => {
  test("creating a chat for a task without one makes it the task's chat and tells clients; later chats and forks never take over", () => {
    const { core, helm, task, taskEvents } = setup();
    const t = task("Win back customers");
    const chat = core.createThread({ roleId: helm, title: "Win back", kind: "side_chat", taskId: t.id });
    expect(core.tasks.get(t.id)!.threadId).toBe(chat.id);
    expect(taskEvents().at(-1)).toMatchObject({ task: { id: t.id, threadId: chat.id }, changed: ["threadId"] });
    core.createThread({ roleId: helm, title: "Second", kind: "side_chat", taskId: t.id });
    expect(core.tasks.get(t.id)!.threadId).toBe(chat.id);

    const other = task("Forked");
    core.linkThreadToTask(chat.id, other.id);
    core.db.run("UPDATE tasks SET thread_id = NULL WHERE id = ?", other.id);
    const { message } = core.sendToThread(chat.id, { content: "hi", authorType: "owner", authorId: "owner", wake: false });
    core.branchThread(chat.id, message.id);
    expect(core.tasks.get(other.id)!.threadId).toBeUndefined();
    core.close();
  });

  test("opening an existing database repairs tasks whose chat was never linked, once", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-orphan-chat-"));
    try {
      const path = join(dir, "helm.db");
      const first = new HelmCore({ path, seedDefaults: true });
      const t = first.createTask({ title: "Orphan" }, { actor: "owner" });
      const chat = first.createThread({ title: "Orphan chat", kind: "side_chat", taskId: t.id });
      first.db.run("UPDATE tasks SET thread_id = NULL WHERE id = ?", t.id);
      first.close();
      const second = new HelmCore({ path });
      expect(second.tasks.get(t.id)!.threadId).toBe(chat.id);
      expect(second.threads.linkOrphanTaskChats()).toBe(0);
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("shipping or archiving a task auto-archives its task_thread, and one-time upgrade backfill cleans historical shipped tasks without undoing manual revives", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-shipped-task-archive-"));
    const dbPath = join(dir, "core.db");
    try {
      const first = new HelmCore({ path: dbPath, seedDefaults: true });
      const liveEvents: { type: string; thread?: { id: string; status: string } }[] = [];
      first.subscribe((ev) => {
        if (ev.type === "thread.updated") liveEvents.push({ type: ev.type, thread: { id: ev.thread.id, status: ev.thread.status } });
      });
      const t1 = first.createTask({ title: "Shipped feature", status: "working" }, { actor: "owner" });
      const th1 = first.threads.ensureTaskThread(t1.id);
      first.moveTaskStatus(t1.id, "ready", "owner");
      const res = first.moveTaskStatus(t1.id, "shipped", "owner");
      expect(res.archivedThreadIds).toContain(th1.id);
      expect(first.getThread(th1.id)?.status).toBe("archived");
      expect(liveEvents).toContainEqual({ type: "thread.updated", thread: { id: th1.id, status: "archived" } });

      // Simulate a pre-upgrade pod where an already-shipped task still has an active task_thread.
      const t2 = first.createTask({ title: "Legacy shipped task", status: "working" }, { actor: "owner" });
      const th2 = first.threads.ensureTaskThread(t2.id);
      first.moveTaskStatus(t2.id, "ready", "owner");
      first.moveTaskStatus(t2.id, "shipped", "owner");
      first.db.run("UPDATE threads SET status = 'active', archived_at = NULL WHERE id = ?", th2.id);
      first.db.run("DELETE FROM local_meta WHERE key = 'archived_landed_task_threads_v1'");
      first.close();

      // Reopening runs the one-time backfill and archives legacy shipped task_threads.
      const second = new HelmCore({ path: dbPath });
      expect(second.getThread(th2.id)?.status).toBe("archived");
      // Owner explicitly revives th2 from History.
      second.unarchiveThread(th2.id);
      expect(second.getThread(th2.id)?.status).toBe("active");
      second.close();

      // Subsequent restarts respect the owner's manual revive and never re-archive it.
      const third = new HelmCore({ path: dbPath });
      expect(third.getThread(th2.id)?.status).toBe("active");
      third.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("linking a generic side chat as a task's primary chat retitles it to the task title, syncs on task rename, and repairs legacy primary chats on reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-primary-chat-title-"));
    const dbPath = join(dir, "core.db");
    try {
      const first = new HelmCore({ path: dbPath, seedDefaults: true });
      const helm = first.getRole("helm")!.id;
      const chat = first.createThread({ roleId: helm, title: "Build the proposed project", kind: "side_chat" });
      const task = first.createTask({ title: "ActiveAdmin pickup slot dropdown: highlight unavailable slots in red", status: "working" }, { actor: "owner" });

      // Linking promotes `chat` to `task.threadId` and immediately syncs its title to `T-N: <task.title>`.
      const linked = first.linkThreadToTask(chat.id, task.id);
      expect(linked.task?.threadId).toBe(chat.id);
      expect(linked.thread.title).toBe(`${task.key}: ActiveAdmin pickup slot dropdown: highlight unavailable slots in red`);

      // Linking a secondary side chat to the same task does NOT clobber its custom title.
      const secondary = first.createThread({ roleId: helm, title: "QA notes", kind: "side_chat" });
      const secLinked = first.linkThreadToTask(secondary.id, task.id);
      expect(secLinked.thread.title).toBe("QA notes");

      // Renaming the task retitles its primary side_chat automatically (and leaves secondary side chats alone).
      first.updateTask(task.id, { title: "ActiveAdmin pickup slot red highlight" });
      expect(first.getThread(chat.id)?.title).toBe(`${task.key}: ActiveAdmin pickup slot red highlight`);
      expect(first.getThread(secondary.id)?.title).toBe("QA notes");

      // Simulate a pre-fix DB where the primary side_chat still has a generic title.
      first.db.run("UPDATE threads SET title = ? WHERE id = ?", "Build the proposed project", chat.id);
      first.close();

      // Reopening repairs historical primary side_chat titles too, with zero extra oplog writes once synced.
      const second = new HelmCore({ path: dbPath });
      expect(second.getThread(chat.id)?.title).toBe(`${task.key}: ActiveAdmin pickup slot red highlight`);
      const opsAfterRepair = second.oplog.count();
      second.close();

      const third = new HelmCore({ path: dbPath });
      expect(third.getThread(chat.id)?.title).toBe(`${task.key}: ActiveAdmin pickup slot red highlight`);
      expect(third.oplog.count()).toBe(opsAfterRepair);
      third.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
