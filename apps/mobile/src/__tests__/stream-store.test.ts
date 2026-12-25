import { expect, test } from "bun:test";
import type { HelmStreamEvent } from "@helm/protocol";
import { messageFixture, runFixture, secretFixture, taskFixture, toolCallFixture } from "./helpers/fixtures";
import { HelmStreamStore, selectThreadLive, type StreamPod } from "../lib/stream-store";

type Snapshot = ReturnType<StreamPod["getSnapshot"]>;

function fakePod(responses: Partial<Record<string, (params: unknown) => unknown>> = {}) {
  let snapshot: Snapshot = { state: "online", revision: 1, url: "https://helm.example", streaming: true };
  const listeners = new Set<() => void>();
  const events = new Set<(event: HelmStreamEvent) => void>();
  const calls: { method: string; params: unknown }[] = [];
  const answer = async (method: string, params: unknown) => {
    calls.push({ method, params });
    const handler = responses[method];
    if (!handler) throw new Error(`Unexpected ${method}`);
    return handler(params);
  };
  const pod = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    onEvent: (listener: (event: HelmStreamEvent) => void) => { events.add(listener); return () => { events.delete(listener); }; },
    rpc: (method: string, params: unknown) => answer(method, params),
    callSystem: (method: string, params: unknown) => answer(method, params),
  } as unknown as StreamPod;
  return {
    pod, calls,
    emit: (event: HelmStreamEvent) => events.forEach((listener) => listener(event)),
    set: (patch: Partial<Snapshot>) => { snapshot = { ...snapshot, ...patch }; listeners.forEach((listener) => listener()); },
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("message.delta streams text per thread and restarts on a new messageId", () => {
  const { pod, emit } = fakePod();
  const store = new HelmStreamStore(pod, 10_000);
  store.start();
  const run = runFixture();
  const messageId = messageFixture().id;
  emit({ type: "message.delta", threadId: run.threadId, runId: run.id, messageId, delta: "Hel" });
  emit({ type: "message.delta", threadId: run.threadId, runId: run.id, messageId, delta: "lo" });
  expect(store.getSnapshot().streamingByThread[run.threadId]).toMatchObject({ messageId, runId: run.id, text: "Hello" });

  const nextId = messageFixture().id;
  emit({ type: "message.delta", threadId: run.threadId, runId: run.id, messageId: nextId, delta: "Next" });
  expect(store.getSnapshot().streamingByThread[run.threadId]).toMatchObject({ messageId: nextId, text: "Next", toolCalls: [] });
  store.stop();
});

test("streamed text leaves the active-run map untouched, so screens selecting it do not re-render", () => {
  const { pod, emit } = fakePod();
  const store = new HelmStreamStore(pod, 10_000);
  store.start();
  const run = runFixture({ status: "running" });
  emit({ type: "run.started", run });
  const before = store.getSnapshot().activeRunsByThread;
  emit({ type: "message.delta", threadId: run.threadId, runId: run.id, messageId: messageFixture().id, delta: "Hi" });
  expect(store.getSnapshot().activeRunsByThread).toBe(before);
  emit({ type: "run.finished", run: { ...run, status: "completed" } });
  expect(store.getSnapshot().activeRunsByThread).not.toBe(before);
  store.stop();
});

test("message.tool_call upserts by id and message.created finalizes the stream", () => {
  const { pod, emit } = fakePod();
  const store = new HelmStreamStore(pod, 10_000);
  store.start();
  const run = runFixture();
  const messageId = messageFixture().id;
  emit({ type: "message.tool_call", threadId: run.threadId, runId: run.id, messageId, toolCall: toolCallFixture() });
  emit({ type: "message.tool_call", threadId: run.threadId, runId: run.id, messageId, toolCall: toolCallFixture({ id: "call-2", tool: "web" }) });
  emit({ type: "message.tool_call", threadId: run.threadId, runId: run.id, messageId, toolCall: toolCallFixture({ status: "succeeded", output: "ok" }) });
  const live = store.getSnapshot().streamingByThread[run.threadId]!;
  expect(live.toolCalls.map((call) => [call.id, call.status])).toEqual([["call-1", "succeeded"], ["call-2", "running"]]);
  expect(selectThreadLive(store.getSnapshot(), run.threadId).activeToolName).toBe("web");

  // An owner message does not finalize the assistant stream.
  emit({ type: "message.created", message: messageFixture({ threadId: run.threadId, authorType: "owner" }) });
  expect(store.getSnapshot().streamingByThread[run.threadId]).toBeDefined();
  emit({ type: "message.created", message: messageFixture({ id: messageId, threadId: run.threadId }) });
  expect(store.getSnapshot().streamingByThread[run.threadId]).toBeUndefined();
  store.stop();
});

test("runs move from active to last run, and terminal runs clear streaming", () => {
  const { pod, emit } = fakePod();
  const store = new HelmStreamStore(pod, 10_000);
  store.start();
  const run = runFixture({ status: "queued" });
  emit({ type: "run.started", run });
  expect(store.getSnapshot().activeRunsByThread[run.threadId]?.status).toBe("queued");
  emit({ type: "run.updated", run: { ...run, status: "waiting_decision" } });
  expect(store.getSnapshot().badges.activeRuns).toBe(1);
  emit({ type: "message.delta", threadId: run.threadId, runId: run.id, messageId: messageFixture().id, delta: "partial" });

  emit({ type: "run.finished", run: { ...run, status: "failed", error: "boom" } });
  const state = store.getSnapshot();
  expect(state.activeRunsByThread[run.threadId]).toBeUndefined();
  expect(state.lastRunByThread[run.threadId]).toMatchObject({ status: "failed", error: "boom" });
  expect(state.streamingByThread[run.threadId]).toBeUndefined();
  expect(state.badges.activeRuns).toBe(0);
  store.stop();
});

test("secret requests are tracked live and counted in badges", () => {
  const { pod, emit } = fakePod();
  const store = new HelmStreamStore(pod, 10_000);
  store.start();
  const run = runFixture();
  const request = secretFixture({ threadId: run.threadId });
  emit({ type: "secret_request.created", request });
  emit({ type: "secret_request.created", request: secretFixture() });
  expect(store.getSnapshot().badges.pendingSecrets).toBe(2);
  expect(selectThreadLive(store.getSnapshot(), run.threadId).pendingSecrets.map((entry) => entry.id)).toEqual([request.id]);
  emit({ type: "secret_request.resolved", request: { ...request, status: "submitted" } });
  expect(store.getSnapshot().pendingSecrets).toHaveLength(1);
  expect(store.getSnapshot().badges.pendingSecrets).toBe(1);
  store.stop();
});

test("refreshSummary hydrates secrets, active runs, unread threads and needs-you tasks", async () => {
  const active = runFixture({ status: "running" });
  const { pod, calls } = fakePod({
    "secrets.requests.list": () => ({ items: [secretFixture(), secretFixture({ status: "submitted" })] }),
    "runs.list": () => ({ items: [active] }),
    "threads.list": () => ({ items: [{ unreadCount: 2 }, { unreadCount: 0 }, { unreadCount: 1 }] }),
    "tasks.list": () => ({ items: [taskFixture()], counts: { needs_decision: 2, in_review: 1, working: 4 } }),
  });
  const store = new HelmStreamStore(pod, 10_000);
  await store.refreshSummary();
  const { badges, activeRunsByThread } = store.getSnapshot();
  expect(badges).toEqual({ pendingSecrets: 1, unreadThreads: 2, needsYouTasks: 3, activeRuns: 1 });
  expect(activeRunsByThread[active.threadId]?.id).toBe(active.id);
  expect(calls.find((call) => call.method === "secrets.requests.list")!.params).toEqual({ status: ["pending"] });
  expect(calls.find((call) => call.method === "runs.list")!.params).toEqual({ status: ["queued", "running", "waiting_decision", "waiting_input"], limit: 50 });
  expect(calls.find((call) => call.method === "threads.list")!.params).toEqual({ status: "active", limit: 100 });
  expect(calls.find((call) => call.method === "tasks.list")!.params).toEqual({ limit: 1 });
});

test("refetches the summary when the live stream reconnects, since events may have been missed", async () => {
  const { pod, calls, set } = fakePod({
    "secrets.requests.list": () => ({ items: [] }), "runs.list": () => ({ items: [] }),
    "threads.list": () => ({ items: [] }), "tasks.list": () => ({ items: [], counts: {} }),
  });
  const store = new HelmStreamStore(pod, 5);
  store.start();
  await sleep(30);
  calls.length = 0;
  set({ streaming: false });
  await sleep(30);
  expect(calls).toEqual([]);
  set({ streaming: true });
  await sleep(30);
  expect(calls.map((call) => call.method)).toContain("runs.list");
  store.stop();
});

test("event bursts debounce into one summary refresh", async () => {
  const { pod, emit, calls } = fakePod({
    "secrets.requests.list": () => ({ items: [] }),
    "runs.list": () => ({ items: [] }),
    "threads.list": () => ({ items: [] }),
    "tasks.list": () => ({ items: [], counts: {} }),
  });
  const store = new HelmStreamStore(pod, 20);
  store.start();
  await sleep(40);
  calls.length = 0;
  for (let index = 0; index < 5; index++) emit({ type: "task.updated", task: taskFixture(), changed: ["status"] });
  await sleep(60);
  expect(calls.filter((call) => call.method === "tasks.list")).toHaveLength(1);
  store.stop();
});

test("run progress updates state without refetching; status changes still refresh", async () => {
  const run = runFixture({ status: "running" });
  const { pod, emit, calls } = fakePod({
    "secrets.requests.list": () => ({ items: [] }),
    "runs.list": () => ({ items: [run] }),
    "threads.list": () => ({ items: [] }),
    "tasks.list": () => ({ items: [], counts: {} }),
  });
  const store = new HelmStreamStore(pod, 5);
  store.start();
  await sleep(30);
  calls.length = 0;
  for (let index = 0; index < 10; index++) {
    emit({ type: "run.updated", run: { ...run, summary: `Step ${index}` } });
    await sleep(8);
  }
  expect(calls).toEqual([]);
  expect(store.getSnapshot().activeRunsByThread[run.threadId]?.summary).toBe("Step 9");

  emit({ type: "run.updated", run: { ...run, status: "waiting_input" } });
  await sleep(30);
  expect(calls.filter((call) => call.method === "runs.list")).toHaveLength(1);
  emit({ type: "run.finished", run: { ...run, status: "completed" } });
  await sleep(30);
  expect(calls.filter((call) => call.method === "runs.list")).toHaveLength(2);
  store.stop();
});

test("state resets on pod switch and disconnect", () => {
  const { pod, emit, set } = fakePod();
  const store = new HelmStreamStore(pod, 10_000);
  store.start();
  emit({ type: "secret_request.created", request: secretFixture() });
  emit({ type: "run.started", run: runFixture() });
  set({ state: "offline", streaming: false });
  expect(store.getSnapshot().pendingSecrets).toEqual([]);
  expect(store.getSnapshot().badges.activeRuns).toBe(0);

  set({ state: "online" });
  emit({ type: "secret_request.created", request: secretFixture() });
  set({ revision: 2, state: "checking" });
  expect(store.getSnapshot()).toMatchObject({ revision: 2, pendingSecrets: [] });
  store.stop();
});

test("actions route through runs.cancel, run.dispatch and secrets.requests.*", async () => {
  const run = runFixture();
  const request = secretFixture({ threadId: run.threadId });
  const { pod, emit, calls } = fakePod({
    "runs.cancel": () => ({ run: { ...run, status: "cancelled" } }),
    "run.dispatch": () => ({ runId: runFixture().id, threadId: run.threadId }),
    "secrets.requests.submit": () => ({ request: { ...request, status: "submitted" } }),
  });
  const store = new HelmStreamStore(pod, 10_000);
  store.start();
  emit({ type: "run.started", run });
  emit({ type: "secret_request.created", request });
  await store.cancelRun(run.id);
  expect(store.getSnapshot().activeRunsByThread[run.threadId]).toBeUndefined();
  expect(store.getSnapshot().lastRunByThread[run.threadId]?.status).toBe("cancelled");
  await store.retryThread(run.threadId);
  expect(calls.find((call) => call.method === "run.dispatch")!.params).toEqual({ threadId: run.threadId });
  await store.submitSecret(request.id, { key: "v" });
  expect(store.getSnapshot().pendingSecrets).toEqual([]);
  store.stop();
});
