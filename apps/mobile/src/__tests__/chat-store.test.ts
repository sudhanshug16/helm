import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId, type ThreadId } from "@helm/protocol";
import { ChatStore } from "../lib/chat-store";
import { HelmStreamStore } from "../lib/stream-store";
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

test("damage anywhere in the file doesn't stop the app, now or later, and unsent messages outlive it unless it hit them", () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-phone-"));
  dirs.push(dir);
  const make = (path: string) => {
    const sql = openSql(path);
    const store = new ChatStore(sql, NOW);
    for (let i = 0; i < 40; i++) {
      const thread = threadFixture({ updatedAt: at(i) });
      store.save({ threads: [thread], messages: [messageFixture({ threadId: thread.id, createdAt: at(i) })], runs: [runFixture({ threadId: thread.id })] }, { cursor: { pod_a: i + 1 } });
      store.putOutbox({ id: newId("message"), threadId: thread.id, content: "unsent", files: [], createdAt: at(i), state: "waiting" });
    }
    sql.close();
    const db = new Database(path);
    const parts = db.query("SELECT name, tbl_name AS part, rootpage AS page FROM sqlite_master WHERE rootpage > 0").all() as { name: string; part: string; page: number }[];
    const { page_size: size } = db.query("PRAGMA page_size").get() as { page_size: number };
    db.close();
    return { parts, size };
  };
  const { parts } = make(join(dir, "whole.db"));
  expect(new Set(parts.map(({ part }) => part))).toEqual(new Set(["meta", "threads", "messages", "runs", "outbox"]));
  for (const { name, part } of parts) {
    const path = join(dir, `${name}.db`);
    const { parts, size } = make(path);
    const file = openSync(path, "r+");
    writeSync(file, new Uint8Array(size).fill(0xff), 0, size, (parts.find((other) => other.name === name)!.page - 1) * size);
    closeSync(file);

    // What the app does while it loads.
    const store = new ChatStore(openSql(path), NOW);
    const pod = { getSnapshot: () => ({ revision: 1, state: "offline", streaming: false }) };
    new HelmStreamStore(pod as never, undefined, undefined, () => store.cursor() && { threads: store.threads("active", 100), runs: store.runs() });
    const unsent = store.outbox().length;
    // And then with what a pod sends, for a chat it has and for a new one.
    const thread = threadFixture();
    store.save({ threads: [thread], messages: [messageFixture({ threadId: thread.id })], runs: [runFixture({ threadId: thread.id })] }, { cursor: { pod_a: 99 } });
    store.savePage(thread.id, []);
    store.messages(thread.id);
    store.unpaged(20);
    store.settle({ pod_a: 1 });
    store.clear();
    store.putOutbox({ id: newId("message"), threadId: thread.id, content: "later", files: [], createdAt: at(1), state: "waiting" });
    if (part !== "outbox") expect([name, unsent, store.outbox().length]).toEqual([name, 40, 41]);
    else expect([name, store.durable]).toEqual([name, true]);
  }
});
