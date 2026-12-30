import { expect, test } from "bun:test";
import type { SecretRequest, Thread } from "@helm/protocol";
import { newsCount } from "../lib/attention";

test("the menu bar item counts chats with something new and secrets asked for, not messages or hidden chats", () => {
  const thread = (id: string, unreadCount: number, more: object = {}) => ({ id, status: "active", kind: "side_chat", unreadCount, ...more }) as unknown as Thread;
  const threads = [thread("a", 5), thread("b", 1), thread("read", 0), thread("archived", 2, { status: "archived" }), thread("worker", 3, { handoff: {} }), thread("title", 1, { kind: "system_internal" })];
  const secretRequests = [{ status: "pending" }, { status: "provided" }] as SecretRequest[];
  expect(newsCount({ threads, secretRequests })).toBe(3);
  expect(newsCount({ threads: [], secretRequests: [] })).toBe(0);
});
