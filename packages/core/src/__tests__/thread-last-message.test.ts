import { afterEach, describe, expect, test } from "bun:test";
import { HelmCore, createRpcHandlers } from "../index";

let cores: HelmCore[] = [];
afterEach(() => {
  for (const c of cores.splice(0)) c.close();
});

function makeCore() {
  const core = new HelmCore({ seedDefaults: true });
  cores.push(core);
  return core;
}

describe("Thread lastMessage preview, markUnread, and rename", () => {
  test("threads.list, threads.get, threads.changes, and thread.updated all include redacted lastMessage", async () => {
    const core = makeCore();
    const events: { type: string; thread?: { id: string; lastMessage?: { text: string; authorType: string; authorName?: string } } }[] = [];
    core.subscribe((event) => {
      if (event.type === "thread.updated") events.push(event);
    });

    const thread = core.createThread({ title: "Warehouse" });
    expect(core.threads.get(thread.id)?.lastMessage).toBeUndefined();

    core.replyToThread(thread.id, {
      authorType: "owner",
      authorId: "owner",
      content: "Check **order #42** please",
    });
    const afterOwner = core.threads.get(thread.id);
    expect(afterOwner?.lastMessage).toEqual({ text: "Check order #42 please", authorType: "owner" });
    expect(events.at(-1)?.thread?.lastMessage).toEqual(afterOwner?.lastMessage);

    core.replyToThread(thread.id, {
      authorType: "agent",
      authorId: thread.roleId,
      authorName: "Helm",
      content: "## Update\n\nAll parcels shipped.",
    });
    const listed = core.listThreads({ status: "active", limit: 10 }).items.find((item) => item.id === thread.id);
    expect(listed?.lastMessage).toEqual({ text: "Update All parcels shipped.", authorType: "agent", authorName: "Helm" });

    const changes = core.threadChanges({ limit: 50 });
    const synced = changes.threads.find((item) => item.id === thread.id);
    expect(synced?.lastMessage).toEqual(listed?.lastMessage);

    // Task threads read from task_messages too.
    const task = core.createTask({ title: "Fix printer" });
    const taskMsg = core.postTaskMessage(task.id, {
      authorType: "agent",
      authorId: thread.roleId,
      authorName: "Helm",
      content: "Paper jam cleared.",
    });
    const taskThread = core.listThreads({ status: "active", limit: 10 }).items.find((item) => item.id === taskMsg.threadId);
    expect(taskThread?.lastMessage).toEqual({ text: "Paper jam cleared.", authorType: "agent", authorName: "Helm" });
  });

  test("threads.markUnread and threads.rename work via RPC and preserve updatedAt on rename", async () => {
    const core = makeCore();
    const handlers = createRpcHandlers(core);
    const thread = core.createThread({ title: "Original" });
    const originalUpdatedAt = thread.updatedAt;

    expect(core.threads.get(thread.id)?.unreadCount).toBe(0);
    await handlers["threads.markUnread"]({ threadId: thread.id }, undefined as never);
    expect(core.threads.get(thread.id)?.unreadCount).toBe(1);

    await handlers["threads.markRead"]({ threadId: thread.id }, undefined as never);
    expect(core.threads.get(thread.id)?.unreadCount).toBe(0);

    const renamed = await handlers["threads.rename"]({ threadId: thread.id, title: "Renamed chat" }, undefined as never);
    expect(renamed.thread.title).toBe("Renamed chat");
    expect(renamed.thread.updatedAt).toBe(originalUpdatedAt);

    // Archived threads stay unreadCount = 0.
    await handlers["threads.archive"]({ threadId: thread.id }, undefined as never);
    await handlers["threads.markUnread"]({ threadId: thread.id }, undefined as never);
    expect(core.threads.get(thread.id)?.unreadCount).toBe(0);
  });

  test("threads.list with lastMessage stays fast for 2,000 chats", () => {
    const core = makeCore();
    core.db.tx(() => {
      for (let i = 0; i < 2000; i++) {
        const t = core.threads.create({ title: `Chat ${i}` });
        core.threads.reply(t.id, { authorType: "owner", authorId: "owner", content: `Question number ${i}` });
        core.threads.reply(t.id, { authorType: "agent", authorId: t.roleId, authorName: "Helm", content: `Answer number ${i}` });
      }
    });
    const started = performance.now();
    const page = core.listThreads({ status: "active", limit: 2000 });
    const elapsedMs = performance.now() - started;
    expect(page.items.length).toBeGreaterThanOrEqual(2000);
    expect(page.items[0]?.lastMessage?.text).toMatch(/^Answer number /);
    expect(elapsedMs).toBeLessThan(1500);
  });
});
