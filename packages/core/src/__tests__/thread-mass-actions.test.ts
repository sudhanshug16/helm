import { describe, expect, test } from "bun:test";
import { newId, type HelmStreamEvent, type Thread } from "@helm/protocol";
import { HelmCore } from "../core";
import { createRpcHandlers, dispatchRpc } from "../rpc";
import { testClock } from "./helpers";
import { DEFAULT_ROLE_PACKS } from "@helm/protocol/role-fixtures";

function setup() {
  const clock = testClock();
  const core = new HelmCore({ seedRoles: DEFAULT_ROLE_PACKS, clock: clock.clock });
  const builder = core.getRole("builder")!.id;
  const events: HelmStreamEvent[] = [];
  core.subscribe((event) => events.push(event));
  const updated = () => events.filter((e): e is Extract<HelmStreamEvent, { type: "thread.updated" }> => e.type === "thread.updated").map((e) => e.thread);
  /** A side chat with `unread` agent replies. */
  const chat = (title: string, unread = 0): Thread => {
    const thread = core.createThread({ roleId: builder, title });
    for (let i = 0; i < unread; i++) core.replyToThread(thread.id, { content: `reply ${i}`, authorType: "agent", authorId: builder, authorName: "Builder" });
    return core.getThread(thread.id)!;
  };
  return { core, clock, builder, events, updated, chat, handlers: createRpcHandlers(core) };
}

describe("threads.archive / threads.unarchive", () => {
  test("archiving clears unread; unarchiving restores to active, keeps updatedAt and emits thread.updated", async () => {
    const { core, clock, chat, updated, handlers } = setup();
    const thread = chat("Spike", 3);
    expect(thread.unreadCount).toBe(3);
    clock.advance(60_000);
    core.archiveThread(thread.id);
    const archived = core.getThread(thread.id)!;
    expect(archived).toMatchObject({ status: "archived", unreadCount: 0 });

    clock.advance(60_000);
    const res = await dispatchRpc(handlers, { id: "1", method: "threads.unarchive", params: { threadId: thread.id } });
    expect(res.ok).toBe(true);
    const restored = (res as { result: { thread: Thread } }).result.thread;
    expect(restored).toMatchObject({ id: thread.id, status: "active", unreadCount: 0 });
    expect(restored.updatedAt).toBe(archived.updatedAt);
    expect(updated().at(-1)).toMatchObject({ id: thread.id, status: "active" });
    // Restored chats accept messages again.
    expect(() => core.replyToThread(thread.id, { content: "back", authorType: "owner", authorId: "owner" })).not.toThrow();
    // Unarchiving an active thread is a no-op, unknown ids are not found.
    expect(core.unarchiveThread(thread.id).status).toBe("active");
    const missing = await dispatchRpc(handlers, { id: "2", method: "threads.unarchive", params: { threadId: newId("thread") } });
    expect(missing).toMatchObject({ ok: false, error: { code: "not_found" } });
    core.close();
  });

  test("markThreadRead broadcasts the cleared badge only when something was unread", () => {
    const { core, chat, updated } = setup();
    const thread = chat("Notes", 2);
    core.markThreadRead(thread.id);
    expect(updated().at(-1)).toMatchObject({ id: thread.id, unreadCount: 0 });
    const before = updated().length;
    core.markThreadRead(thread.id);
    expect(updated()).toHaveLength(before);
    core.close();
  });
});

describe("threads.bulk", () => {
  test("mark_read clears every unread chat in one call and skips read / unknown ids", async () => {
    const { core, chat, updated, handlers } = setup();
    const a = chat("A", 2);
    const b = chat("B", 5);
    const read = chat("Read");
    const before = updated().length;
    const res = await dispatchRpc(handlers, {
      id: "1", method: "threads.bulk", params: { action: "mark_read", threadIds: [a.id, b.id, read.id, newId("thread"), a.id] },
    });
    expect(res).toMatchObject({ ok: true, result: { updated: 2, threadIds: [a.id, b.id] } });
    expect([a, b, read].map((t) => core.getThread(t.id)?.unreadCount)).toEqual([0, 0, 0]);
    expect(updated().slice(before).map((t) => t.id)).toEqual([a.id, b.id]);
    core.close();
  });

  test("archive clears unread and never archives a role main thread", () => {
    const { core, builder, chat } = setup();
    const main = core.ensureRoleMainThread(builder);
    core.replyToThread(main.id, { content: "hi", authorType: "agent", authorId: builder });
    const a = chat("A", 4);
    const b = chat("B");
    const changed = core.bulkUpdateThreads([main.id, a.id, b.id], "archive");
    expect(changed.map((t) => t.id)).toEqual([a.id, b.id]);
    expect(core.getThread(main.id)).toMatchObject({ status: "active", unreadCount: 1 });
    expect(core.getThread(a.id)).toMatchObject({ status: "archived", unreadCount: 0 });
    expect(core.getThread(b.id)?.status).toBe("archived");
    // Archiving again changes nothing.
    expect(core.bulkUpdateThreads([a.id, b.id], "archive")).toEqual([]);
    core.close();
  });

  test("unarchive restores only archived chats", () => {
    const { core, chat } = setup();
    const a = chat("A");
    const b = chat("B");
    const active = chat("Active");
    core.bulkUpdateThreads([a.id, b.id], "archive");
    const changed = core.bulkUpdateThreads([a.id, b.id, active.id], "unarchive");
    expect(changed.map((t) => t.id)).toEqual([a.id, b.id]);
    expect(changed.every((t) => t.status === "active")).toBe(true);
    core.close();
  });

  test("rejects empty and oversized batches", async () => {
    const { core, handlers } = setup();
    expect(await dispatchRpc(handlers, { id: "1", method: "threads.bulk", params: { action: "archive", threadIds: [] } })).toMatchObject({ ok: false });
    const many = Array.from({ length: 501 }, () => newId("thread"));
    expect(await dispatchRpc(handlers, { id: "2", method: "threads.bulk", params: { action: "archive", threadIds: many } })).toMatchObject({ ok: false });
    expect(await dispatchRpc(handlers, { id: "3", method: "threads.bulk", params: { action: "delete", threadIds: [newId("thread")] } })).toMatchObject({ ok: false });
    core.close();
  });
});
