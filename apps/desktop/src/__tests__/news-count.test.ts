import { expect, test } from "bun:test";
import type { SecretRequest, Thread } from "@helm/protocol";
import { news } from "../lib/attention";

const thread = (id: string, unreadCount: number, more: object = {}) => ({ id, title: id.toUpperCase(), status: "active", kind: "side_chat", unreadCount, updatedAt: "2026-01-01", ...more }) as unknown as Thread;
const ask = (more: object) => ({ status: "pending", title: "A key", ...more }) as unknown as SecretRequest;

test("the menu bar item counts chats with something new, not messages or hidden chats, newest first", () => {
  const threads = [thread("a", 5), thread("b", 1, { updatedAt: "2026-01-03" }), thread("read", 0), thread("archived", 2, { status: "archived" }), thread("worker", 3, { handoff: {} }), thread("title", 1, { kind: "system_internal" }), thread("c", 1, { title: "" , updatedAt: "2026-01-02" })];
  expect(news({ threads, secretRequests: [], tasks: [], runs: [] })).toEqual([{ kind: "new", id: "b", title: "B" }, { kind: "new", id: "c", title: "Chat" }, { kind: "new", id: "a", title: "A" }]);
  expect(news({ threads: [], secretRequests: [], tasks: [], runs: [] })).toEqual([]);
});

test("a chat that waits for an answer comes first and counts once, however much is asked in it", () => {
  const threads = [thread("a", 2), thread("b", 1), thread("work", 0, { taskId: "t1" }), thread("inner", 0, { handoff: {}, parentThreadId: "b" })];
  const secretRequests = [ask({ threadId: "a" }), ask({ threadId: "a" }), ask({ threadId: "inner" }), ask({ taskId: "t1" }), ask({ title: "Hub key" }), ask({ threadId: "a", status: "provided" })];
  const items = news({ threads, secretRequests, tasks: [], runs: [] });
  expect(items.map(({ kind, id, title }) => [kind, id, title])).toEqual([["waiting", "work", "WORK"], ["waiting", "b", "B"], ["waiting", "a", "A"], ["waiting", undefined, "Hub key"]]);
});
