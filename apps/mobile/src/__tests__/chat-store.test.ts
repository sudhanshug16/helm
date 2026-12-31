import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId, type ThreadId } from "@helm/protocol";
import { ChatStore } from "../lib/chat-store";
import { messageFixture, runFixture, threadFixture } from "./helpers/fixtures";
import { openSql } from "./helpers/sql";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const at = (minute: number) => new Date(Date.parse("2026-12-30T10:00:00.000Z") + minute * 60_000).toISOString();
const NOW = Date.parse(at(60));

test("chats, runs and the cursor are there again after the app restarts", () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-phone-"));
  dirs.push(dir);
  const path = join(dir, "chats.db");
  const [older, newer] = [threadFixture({ updatedAt: at(1) }), threadFixture({ updatedAt: at(2), unreadCount: 1 })];
  const messages = [1, 2, 3].map((minute) => messageFixture({ threadId: newer.id, createdAt: at(minute), content: `m${minute}` }));
  const run = runFixture({ threadId: newer.id, status: "failed", error: "No login" });
  const first = openSql(path);
  new ChatStore(first, NOW).save({ threads: [older, newer], messages, runs: [run] }, { cursor: { pod_a: 7 } });
  first.close();

  const store = new ChatStore(openSql(path), NOW);
  expect(store.threads("active", 10)).toEqual([newer, older]);
  expect(store.threads("archived", 10)).toEqual([]);
  expect(store.messages(newer.id).map((m) => m.content)).toEqual(["m3", "m2", "m1"]);
  expect(store.run(newer.id)).toEqual(run);
  expect(store.cursor()).toEqual({ pod_a: 7 });
});

test("a page and its cursor are stored together or not at all", () => {
  const store = new ChatStore(openSql(), NOW);
  const thread = threadFixture();
  const broken = { ...messageFixture(), toolCalls: undefined } as never;
  expect(() => store.save({ threads: [thread], messages: [broken] }, { cursor: { pod_a: 1 } })).toThrow();
  expect(store.threads("active", 10)).toEqual([]);
  expect(store.cursor()).toBeUndefined();
});

test("a pod that is behind does not overwrite a newer thread; one that is not may", () => {
  const store = new ChatStore(openSql(), NOW);
  const shown = threadFixture({ title: "New title", updatedAt: at(5) });
  store.save({ threads: [shown] });
  const old = { ...shown, title: "Old title", updatedAt: at(4) };
  store.save({ threads: [old] }, { behind: true });
  expect(store.thread(shown.id)!.title).toBe("New title");
  store.save({ threads: [old] });
  expect(store.thread(shown.id)!.title).toBe("Old title");
});

test("a full resync replaces chats but keeps unsent messages", () => {
  const store = new ChatStore(openSql(), NOW);
  const [gone, kept] = [threadFixture(), threadFixture()];
  store.save({ threads: [gone], messages: [messageFixture({ threadId: gone.id })], runs: [runFixture({ threadId: gone.id })] });
  store.putOutbox({ id: newId("message"), threadId: gone.id, content: "hi", files: [], createdAt: at(1), state: "waiting" });
  store.save({ threads: [kept] }, { replace: true, cursor: { pod_b: 1 } });
  expect(store.threads("active", 10)).toEqual([kept]);
  expect(store.messages(gone.id)).toEqual([]);
  expect(store.runs()).toEqual([]);
  expect(store.outbox()).toHaveLength(1);
});

test("the last run of a chat: a newer one wins, and an older one that ended never hides one that goes on", () => {
  const store = new ChatStore(openSql(), NOW);
  const threadId = newId("thread");
  const [first, second] = [runFixture({ threadId, status: "completed" }), runFixture({ threadId, status: "running" })];
  store.save({ runs: [second, first] });
  expect(store.run(threadId)).toEqual(second);
  store.save({ runs: [{ ...second, status: "completed" }] });
  store.save({ runs: [first] });
  expect(store.run(threadId)).toMatchObject({ id: second.id, status: "completed" });
});

test("prefetch asks for unread chats first, then recent ones, until their messages are here", () => {
  const store = new ChatStore(openSql(), NOW);
  const old = threadFixture({ unreadCount: 2, updatedAt: at(1) });
  const recent = [2, 3, 4].map((minute) => threadFixture({ updatedAt: at(minute) }));
  store.save({ threads: [old, ...recent, threadFixture({ status: "archived", unreadCount: 1 })] });
  expect(store.unpaged(2)).toEqual([old.id, recent[2]!.id, recent[1]!.id]);
  store.savePage(old.id, [messageFixture({ threadId: old.id, createdAt: at(1) })]);
  store.savePage(recent[2]!.id as ThreadId, []);
  expect(store.unpaged(2)).toEqual([recent[1]!.id]);
});

test("messages older than two months leave the phone, and their chat is downloaded again", () => {
  const sql = openSql();
  const store = new ChatStore(sql, NOW);
  const thread = threadFixture({ updatedAt: at(1) });
  store.save({ threads: [thread] });
  store.savePage(thread.id, [messageFixture({ threadId: thread.id, createdAt: at(1) })]);
  expect(new ChatStore(sql, NOW + 59 * 86_400_000).messages(thread.id)).toHaveLength(1);
  const later = new ChatStore(sql, NOW + 61 * 86_400_000);
  expect(later.messages(thread.id)).toEqual([]);
  expect(later.unpaged(5)).toEqual([thread.id]);
});

test("without a database nothing is kept and nothing fails", () => {
  const store = new ChatStore(undefined);
  store.save({ threads: [threadFixture()] }, { cursor: { pod_a: 1 } });
  expect([store.durable, store.threads("active", 5), store.cursor()]).toEqual([false, [], undefined]);
});

test("a damaged file doesn't stop the app: nothing is kept", () => {
  const damaged = { ...openSql(), run: () => { throw new Error("database disk image is malformed"); } };
  const store = new ChatStore(damaged, NOW);
  expect(store.durable).toBe(false);
  store.save({ threads: [threadFixture()] }, { cursor: { pod_a: 1 } });
  expect(store.threads("active", 10)).toEqual([]);
});
