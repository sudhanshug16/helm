import { afterEach, beforeEach, expect, test } from "bun:test";
import { resetNative } from "./helpers/native-mocks";
import { newId, type HelmStreamEvent, type Thread } from "@helm/protocol";
import { FakeSocket } from "./helpers/fixtures";

const { PodClient } = await import("../lib/pod-client");
const { cachedThread, watchThread } = await import("../lib/thread-watch");

const threadFixture = (patch: Partial<Thread> = {}): Thread => ({
  id: newId("thread"), roleId: newId("agent"), title: "Chat", kind: "side_chat", status: "active", autoArchiveOnTaskLand: false,
  unreadCount: 0, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...patch,
});

type Answer = (params: any) => unknown | Promise<unknown>;
const refuse = (code: string, message: string) => Object.assign(new Error(message), { code });
const originalFetch = globalThis.fetch;
const originalSocket = globalThis.WebSocket;
const stops: (() => void)[] = [];

/** The real `PodClient` against a pod holding `threads` (newest first); `old` predates `threads.get`. */
async function setup(threads: Thread[], options: { old?: boolean; get?: Answer; list?: Answer } = {}) {
  const calls: { method: string; params: any }[] = [];
  const handlers: Record<string, Answer> = {
    "threads.list": options.list ?? (({ status, limit }) => ({ items: threads.filter((t) => t.status === status).slice(0, limit) })),
    ...(!options.old && {
      "threads.get": options.get ?? (({ threadId }) => {
        const thread = threads.find((t) => t.id === threadId);
        if (!thread) throw refuse("not_found", `thread not found: ${threadId}`);
        return { thread };
      }),
    }),
  };
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init.body));
    calls.push({ method, params });
    try {
      const handler = handlers[method];
      if (!handler) throw refuse("not_found", `unknown method ${method}`);
      return Response.json({ id, ok: true, result: await handler(params) });
    } catch (error) {
      const { code, message } = error as { code?: string; message: string };
      if (!code) throw error;
      return Response.json({ id, ok: false, error: { code, message } });
    }
  }) as unknown as typeof fetch;
  const pod = new PodClient();
  stops.push(() => pod.stop());
  await pod.addPod("https://helm.example", "tok");
  const seen: (Thread | undefined)[] = [];
  const watch = (threadId: Thread["id"], retryMs?: number[]) => {
    const stop = watchThread(pod, threadId, (thread) => seen.push(thread), retryMs);
    stops.push(stop);
    return stop;
  };
  const emit = (event: HelmStreamEvent) => (pod as unknown as { emit(event: HelmStreamEvent): void }).emit(event);
  return { pod, calls, seen, watch, emit, methods: () => calls.map((call) => call.method) };
}

const settle = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));
/** Retries run on timers, which a busy machine delays: wait for `count` requests, however long they take. */
async function requests(calls: unknown[], count: number) {
  const end = Date.now() + 4_000;
  while (calls.length < count && Date.now() < end) await settle(1);
}

beforeEach(() => {
  resetNative();
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  globalThis.fetch = originalFetch;
  globalThis.WebSocket = originalSocket;
});

test("finds a thread older than the newest 500 with one request", async () => {
  const threads = Array.from({ length: 501 }, (_, i) => threadFixture({ title: `Chat ${i}` }));
  const t = await setup(threads);
  t.watch(threads[500]!.id);
  await settle();
  expect(t.seen).toEqual([threads[500]]);
  expect(t.calls).toEqual([{ method: "threads.get", params: { threadId: threads[500]!.id } }]);
});

test("finds an archived thread with one request", async () => {
  const archived = threadFixture({ status: "archived" });
  const t = await setup([threadFixture(), archived]);
  t.watch(archived.id);
  await settle();
  expect(t.seen).toEqual([archived]);
  expect(t.methods()).toEqual(["threads.get"]);
});

test("an unknown or deleted id clears the thread, without a search or a retry", async () => {
  const t = await setup([threadFixture()]);
  t.watch(newId("thread"), [1, 1]);
  await settle();
  expect(t.seen).toEqual([undefined]);
  expect(t.methods()).toEqual(["threads.get"]);
});

test("a pod without threads.get is searched, active then archived", async () => {
  const active = threadFixture();
  const archived = threadFixture({ status: "archived" });
  const t = await setup([active, archived], { old: true });
  t.watch(archived.id);
  await settle();
  expect(t.seen).toEqual([archived]);
  expect(t.calls.slice(1).map((call) => call.params)).toEqual([{ status: "active", limit: 500 }, { status: "archived", limit: 500 }]);
});

test("an older pod's search that finds nothing does not clear a thread already shown", async () => {
  const threads = Array.from({ length: 501 }, () => threadFixture());
  const t = await setup(threads, { old: true });
  t.watch(threads[500]!.id);
  await settle();
  expect(t.methods()).toEqual(["threads.get", "threads.list", "threads.list"]);
  expect(t.seen).toEqual([]);
});

test("a search that fails on an older pod is not downloaded again", async () => {
  const t = await setup([], { old: true, list: () => { throw new Error("Network request failed"); } });
  t.watch(newId("thread"), [1, 1]);
  await settle();
  expect(t.seen).toEqual([]);
  expect(t.methods()).toEqual(["threads.get", "threads.list"]);
});

test("a dropped connection is retried with threads.get, never the search", async () => {
  const thread = threadFixture();
  let tries = 0;
  const t = await setup([thread], { get: () => { if (++tries < 3) throw new Error("Network request failed"); return { thread }; } });
  t.watch(thread.id, [1, 1]);
  await requests(t.calls, 3);
  await settle();
  expect(t.seen).toEqual([thread]);
  expect(t.methods()).toEqual(["threads.get", "threads.get", "threads.get"]);
});

test("a pod that never answers gets a bounded number of retries and keeps what is shown", async () => {
  const t = await setup([], { get: () => { throw new Error("Pod request timed out"); } });
  t.watch(newId("thread"), [1, 1]);
  await requests(t.calls, 3);
  // Long enough for a fourth, which would follow after 1 ms.
  await settle(60);
  expect(t.seen).toEqual([]);
  expect(t.methods()).toEqual(["threads.get", "threads.get", "threads.get"]);
});

test("another refusal from the pod is neither retried nor searched", async () => {
  const t = await setup([], { get: () => { throw refuse("internal", "database is locked"); } });
  t.watch(newId("thread"), [1, 1]);
  await settle();
  expect(t.seen).toEqual([]);
  expect(t.methods()).toEqual(["threads.get"]);
});

test("rename, archive and task link arrive as events without another request", async () => {
  const thread = threadFixture();
  const t = await setup([thread]);
  t.watch(thread.id);
  await settle();
  const renamed = { ...thread, title: "Renamed" };
  const linked = { ...renamed, taskId: newId("task") };
  const archived = { ...linked, status: "archived" as const };
  t.emit({ type: "thread.updated", thread: threadFixture({ title: "Another chat" }) });
  for (const next of [renamed, linked, archived]) t.emit({ type: "thread.updated", thread: next });
  expect(t.seen).toEqual([thread, renamed, linked, archived]);
  expect(t.methods()).toEqual(["threads.get"]);
});

test("a reply older than a live update does not undo it", async () => {
  const thread = threadFixture();
  const reply = Promise.withResolvers<unknown>();
  const t = await setup([thread], { get: () => reply.promise });
  t.watch(thread.id);
  await settle(5);
  const renamed = { ...thread, title: "Renamed" };
  t.emit({ type: "thread.updated", thread: renamed });
  reply.resolve({ thread });
  await settle();
  expect(t.seen).toEqual([renamed]);
});

test("nothing is reported or retried after the screen closes", async () => {
  const thread = threadFixture();
  const t = await setup([thread], { get: () => { throw new Error("Network request failed"); } });
  const stop = t.watch(thread.id, [10]);
  await settle(5);
  stop();
  t.emit({ type: "thread.updated", thread });
  await settle(40);
  expect(t.seen).toEqual([]);
  expect(t.methods()).toEqual(["threads.get"]);
});

test("cachedThread reads the lists Chat already loaded", async () => {
  const active = threadFixture();
  const archived = threadFixture({ status: "archived" });
  const t = await setup([active, archived]);
  expect(cachedThread(t.pod, active.id)).toBeUndefined();
  await t.pod.rpc("threads.list", { status: "active", limit: 100 });
  await t.pod.rpc("threads.list", { status: "archived", limit: 100 });
  expect(cachedThread(t.pod, active.id)).toEqual(active);
  expect(cachedThread(t.pod, archived.id)).toEqual(archived);
  expect(cachedThread(t.pod, newId("thread"))).toBeUndefined();
});
