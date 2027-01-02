import { expect, test } from "bun:test";
import { NOBODY, REPLICATION_EVENT_LIMIT, RUN_CHECKING_TEXT, type HelmStreamEvent, type PodId, type RunId, type Thread } from "@helm/protocol";
import { messageFixture, now, runFixture, secretFixture, taskFixture, threadFixture, toolCallFixture } from "./helpers/fixtures";
import { HelmStreamStore, resolveMobilePodLabel, runPause, selectThreadLive, threadLiveReader, type StreamPod } from "../lib/stream-store";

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
/** Waits for something that must happen, however busy the machine is. */
const waitFor = async (check: () => boolean) => {
  const deadline = Date.now() + 3_000;
  while (!check() && Date.now() < deadline) await sleep(2);
};

test("message.delta streams text per thread and restarts on a new messageId", () => {
  const { pod, emit } = fakePod();
  const store = new HelmStreamStore(pod, 10_000, undefined, undefined, 0);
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

test("message.live replaces live text: what a gap swallowed is back, and replies that ended in it are gone", () => {
  const { pod, emit, set } = fakePod();
  const store = new HelmStreamStore(pod, 10_000, undefined, undefined, 0);
  store.start();
  const [run, over] = [runFixture(), runFixture()];
  const { threadId, id: runId } = run;
  const messageId = messageFixture().id;
  const live = () => store.getSnapshot().streamingByThread;
  const delta = (text: string) => emit({ type: "message.delta", threadId, runId, messageId, delta: text });
  delta("one ");
  emit({ type: "message.delta", threadId: over.threadId, runId: over.id, messageId: messageFixture().id, delta: "ended" });
  const done = toolCallFixture({ status: "succeeded", output: "long", finishedAt: now() });
  emit({ type: "message.tool_call", threadId, runId, messageId, toolCall: done });

  set({ streaming: false });
  set({ streaming: true });
  const { output, ...rest } = done;
  const next = toolCallFixture({ id: "call-2" });
  emit({ type: "message.live", messages: [
    { threadId, runId, messageId: messageFixture().id, text: "", tools: [{ at: 0, call: toolCallFixture({ id: "earlier" }) }] },
    { threadId, runId, messageId, text: "one two ", tools: [{ at: 4, call: { ...rest, input: null, omitted: ["input", "output"] } }, { at: 8, call: next }] },
  ] });
  delta("three");
  expect(Object.keys(live())).toEqual([threadId]);
  expect(live()[threadId]).toMatchObject({ messageId, runId, text: "one two three", toolCalls: [done, next] });
  store.stop();
});

test("a pod that cannot send live text again: the gap is marked once", () => {
  const { pod, emit, set } = fakePod();
  const store = new HelmStreamStore(pod, 10_000, undefined, undefined, 0);
  store.start();
  const { threadId, id: runId } = runFixture();
  const messageId = messageFixture().id;
  const delta = (text: string) => emit({ type: "message.delta", threadId, runId, messageId, delta: text });
  delta("before");
  set({ streaming: false });
  set({ streaming: true });
  delta("after");
  delta(" and on");
  expect(store.getSnapshot().streamingByThread[threadId]!.text).toBe("before […] after and on");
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
  expect(selectThreadLive(store.getSnapshot(), run.threadId).doing?.text).toBe("Web ls");

  // An owner message does not finalize the assistant stream.
  emit({ type: "message.created", message: messageFixture({ threadId: run.threadId, authorType: "owner" }) });
  expect(store.getSnapshot().streamingByThread[run.threadId]).toBeDefined();
  emit({ type: "message.created", message: messageFixture({ id: messageId, threadId: run.threadId }) });
  expect(store.getSnapshot().streamingByThread[run.threadId]).toBeUndefined();
  store.stop();
});

test("a refused tool call is not the one in progress", () => {
  const { pod, emit } = fakePod();
  const store = new HelmStreamStore(pod, 10_000);
  store.start();
  const { threadId, id: runId } = runFixture();
  const messageId = messageFixture().id;
  const active = () => selectThreadLive(store.getSnapshot(), threadId).doing?.text;
  emit({ type: "message.tool_call", threadId, runId, messageId, toolCall: toolCallFixture({ tool: "web" }) });
  emit({ type: "message.tool_call", threadId, runId, messageId, toolCall: toolCallFixture({ id: "call-2", tool: "github", status: "blocked", error: "owner-only", finishedAt: now() }) });
  expect(active()).toBe("Web ls");
  emit({ type: "message.tool_call", threadId, runId, messageId, toolCall: toolCallFixture({ tool: "web", status: "succeeded", finishedAt: now() }) });
  expect(active()).toBeUndefined();
  store.stop();
});

test("a run queued behind the one that goes on waits, and takes over when that one ends", () => {
  const { pod, emit } = fakePod();
  const store = new HelmStreamStore(pod, 10_000);
  store.start();
  const going = runFixture();
  const { threadId } = going;
  const [next, later] = [runFixture({ threadId, status: "queued" }), runFixture({ threadId, status: "queued" })];
  emit({ type: "run.started", run: going });
  emit({ type: "message.delta", threadId, runId: going.id, messageId: messageFixture().id, delta: "partial" });
  emit({ type: "run.started", run: next });
  emit({ type: "run.started", run: later });
  const live = () => selectThreadLive(store.getSnapshot(), threadId);
  expect(live()).toMatchObject({ activeRun: { id: going.id }, queuedRuns: [{ id: next.id }, { id: later.id }], live: { text: "partial" } });
  emit({ type: "run.finished", run: { ...going, status: "completed" } });
  expect(live().activeRun?.id).toBe(next.id);
  expect(live().queuedRuns?.map((run) => run.id)).toEqual([later.id]);
  // One that was called off while it waited is gone, and the run that goes on is not.
  emit({ type: "run.updated", run: { ...next, status: "running" } });
  emit({ type: "run.finished", run: { ...later, status: "cancelled" } });
  expect(live().activeRun?.id).toBe(next.id);
  expect(live().queuedRuns).toBeUndefined();
  store.stop();
});

test("runs move from active to last run, and terminal runs clear streaming", () => {
  const { pod, emit } = fakePod();
  const store = new HelmStreamStore(pod, 10_000);
  store.start();
  const run = runFixture({ status: "queued" });
  emit({ type: "run.started", run });
  expect(store.getSnapshot().activeRunsByThread[run.threadId]?.status).toBe("queued");
  emit({ type: "run.updated", run: { ...run, status: "waiting_input" } });
  expect(store.getSnapshot().badges.activeRuns).toBe(1);
  emit({ type: "message.delta", threadId: run.threadId, runId: run.id, messageId: messageFixture().id, delta: "partial" });

  emit({ type: "run.finished", run: { ...run, status: "failed", error: "boom" } });
  const state = store.getSnapshot();
  expect(state.activeRunsByThread[run.threadId]).toBeUndefined();
  expect(state.lastRunByThread[run.threadId]).toMatchObject({ status: "failed", error: "boom" });
  expect(state.streamingByThread[run.threadId]).toBeUndefined();
  expect(state.badges.activeRuns).toBe(0);

  // Skipped (missed or called off) is also terminal and clears active state.
  const skipped = runFixture({ threadId: run.threadId, status: "queued" });
  emit({ type: "run.started", run: skipped });
  expect(store.getSnapshot().activeRunsByThread[run.threadId]?.id).toBe(skipped.id);
  emit({ type: "run.finished", run: { ...skipped, status: "skipped", error: "Laptop was offline" } });
  expect(store.getSnapshot().activeRunsByThread[run.threadId]).toBeUndefined();
  expect(store.getSnapshot().lastRunByThread[run.threadId]).toMatchObject({ id: skipped.id, status: "skipped", error: "Laptop was offline" });
  store.stop();
});

test("secret requests are tracked live", () => {
  const { pod, emit } = fakePod();
  const store = new HelmStreamStore(pod, 10_000);
  store.start();
  const run = runFixture();
  const request = secretFixture({ threadId: run.threadId });
  emit({ type: "secret_request.created", request });
  emit({ type: "secret_request.created", request: secretFixture() });
  expect(store.getSnapshot().pendingSecrets).toHaveLength(2);
  expect(selectThreadLive(store.getSnapshot(), run.threadId).pendingSecrets.map((entry) => entry.id)).toEqual([request.id]);
  emit({ type: "secret_request.resolved", request: { ...request, status: "submitted" } });
  expect(store.getSnapshot().pendingSecrets).toHaveLength(1);
  store.stop();
});

test("refreshSummary hydrates secrets, active runs and unread threads", async () => {
  const active = runFixture({ status: "running" });
  const { pod, calls } = fakePod({
    "secrets.requests.list": () => ({ items: [secretFixture(), secretFixture({ status: "submitted" })] }),
    "runs.list": () => ({ items: [active] }),
    "threads.list": () => ({ items: [{ unreadCount: 2 }, { unreadCount: 0 }, { unreadCount: 1 }] }),
  });
  const store = new HelmStreamStore(pod, 10_000);
  await store.refreshSummary();
  const { badges, activeRunsByThread, pendingSecrets } = store.getSnapshot();
  expect(badges).toEqual({ unreadThreads: 2, needsYouThreads: 0, activeRuns: 1 });
  expect(pendingSecrets).toHaveLength(1);
  expect(activeRunsByThread[active.threadId]?.id).toBe(active.id);
  expect(calls.find((call) => call.method === "secrets.requests.list")!.params).toEqual({ status: ["pending"] });
  expect(calls.find((call) => call.method === "runs.list")!.params).toEqual({ status: ["queued", "running", "waiting_input"], limit: 50 });
  expect(calls.find((call) => call.method === "threads.list")!.params).toEqual({ status: "active", limit: 100 });
});

test("refetches the summary when the live stream reconnects, since events may have been missed", async () => {
  const { pod, calls, set } = fakePod({
    "secrets.requests.list": () => ({ items: [] }), "runs.list": () => ({ items: [] }),
    "threads.list": () => ({ items: [] }),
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
  });
  const store = new HelmStreamStore(pod, 20);
  store.start();
  await sleep(40);
  calls.length = 0;
  for (let index = 0; index < 5; index++) emit({ type: "task.updated", task: taskFixture(), changed: ["status"] });
  await sleep(60);
  expect(calls.filter((call) => call.method === "runs.list")).toHaveLength(1);
  store.stop();
});

test("run progress updates state without refetching; status changes still refresh", async () => {
  const run = runFixture({ status: "running" });
  const { pod, emit, calls } = fakePod({
    "secrets.requests.list": () => ({ items: [] }),
    "runs.list": () => ({ items: [run] }),
    "threads.list": () => ({ items: [] }),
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
  expect(calls.find((call) => call.method === "run.dispatch")!.params).toEqual({
    threadId: run.threadId, from: "phone", timezone: expect.any(String),
  });
  await store.submitSecret(request.id, { key: "v" });
  expect(store.getSnapshot().pendingSecrets).toEqual([]);
  store.stop();
});

/* Chat lists and the unread badge. `thread-list-sync.test.ts` compares them with a real daemon. */

/** A started store whose first downloads are done. `page` is what the pod answers to `threads.list`. */
async function chatStore(items: Thread[], retryMs?: number) {
  const page = { items, nextCursor: undefined as string | undefined };
  const fake = fakePod({
    "secrets.requests.list": () => ({ items: [] }),
    "runs.list": () => ({ items: [] }),
    "threads.list": () => ({ ...page }),
  });
  const store = new HelmStreamStore(fake.pod, 5, retryMs);
  store.start();
  await waitFor(() => Boolean(store.getSnapshot().threads.active && store.getSnapshot().summaryAt));
  await sleep(10);
  fake.calls.length = 0;
  const lists = () => fake.calls.filter((call) => call.method === "threads.list").length;
  return { ...fake, store, page, lists, unread: () => store.getSnapshot().badges.unreadThreads };
}

test("thread events update the list and the unread badge without a request", async () => {
  const [a, b] = [threadFixture({ updatedAt: "2026-12-07T12:00:02.000Z" }), threadFixture({ updatedAt: "2026-12-07T12:00:01.000Z" })];
  const { store, emit, calls, unread } = await chatStore([a, b]);
  emit({ type: "message.created", message: messageFixture({ threadId: b.id }) });
  emit({ type: "thread.updated", thread: { ...b, unreadCount: 1, updatedAt: "2026-12-07T12:00:03.000Z" } });
  expect(store.getSnapshot().threads.active!.items.map((thread) => thread.id)).toEqual([b.id, a.id]);
  expect(unread()).toBe(1);
  emit({ type: "thread.updated", thread: { ...b, updatedAt: "2026-12-07T12:00:03.000Z" } });
  expect(unread()).toBe(0);
  // Screens read `badges`: a change that keeps every count must not re-render them.
  const same = store.getSnapshot().badges;
  emit({ type: "thread.updated", thread: { ...a, title: "Renamed" } });
  expect(store.getSnapshot().badges).toBe(same);
  emit({ type: "thread.created", thread: threadFixture({ kind: "system_internal", unreadCount: 1 }) });
  expect(store.getSnapshot().threads.active!.items).toHaveLength(2);
  await sleep(60);
  expect(calls).toEqual([]);
  store.stop();
});

test("task events refresh the summary but not the chat list", async () => {
  const { store, emit, calls, lists } = await chatStore([]);
  emit({ type: "task.created", task: taskFixture() });
  emit({ type: "task.updated", task: taskFixture({ status: "in_review" }), changed: ["status"] });
  await waitFor(() => calls.some((call) => call.method === "runs.list"));
  expect(calls.filter((call) => call.method === "runs.list")).toHaveLength(1);
  expect(lists()).toBe(0);
  store.stop();
});

test("changes an older pod does not announce still download the list", async () => {
  const task = taskFixture({ status: "shipped" });
  const side = threadFixture({ taskId: task.id, autoArchiveOnTaskLand: true });
  const { store, emit, page, lists, unread } = await chatStore([side]);
  // A message in a task's thread, without its thread.
  const taskThread = threadFixture({ kind: "task_thread", taskId: task.id, unreadCount: 1 });
  page.items = [taskThread, side];
  emit({ type: "message.created", message: messageFixture({ threadId: taskThread.id }) });
  await waitFor(() => unread() === 1);
  expect([lists(), unread()]).toEqual([1, 1]);
  // Landing the task archived its side chat.
  page.items = [taskThread];
  emit({ type: "task.updated", task, changed: ["status"] });
  await waitFor(() => store.getSnapshot().threads.active!.items.length === 1);
  expect(lists()).toBe(2);
  expect(store.getSnapshot().threads.active!.items).toEqual([taskThread]);
  store.stop();
});

test("a sync too big to stream events downloads the list when it ends; a small one does not", async () => {
  const { store, emit, lists } = await chatStore([]);
  const sync = (phase: "applying" | "idle", ops: number) => emit({ type: "mesh.sync.progress",
    progress: { peerUrl: "mesh:incoming", phase, pulledOps: ops, appliedOps: ops, pushedOps: 0, updatedAt: now() } });
  sync("applying", REPLICATION_EVENT_LIMIT);
  sync("idle", REPLICATION_EVENT_LIMIT);
  await sleep(25);
  expect(lists()).toBe(0);
  sync("applying", REPLICATION_EVENT_LIMIT + 1);
  sync("idle", REPLICATION_EVENT_LIMIT + 1);
  sync("idle", REPLICATION_EVENT_LIMIT + 1);
  await waitFor(() => lists() > 0);
  await sleep(25);
  expect(lists()).toBe(1);
  store.stop();
});

test("a response that was in flight when an event arrived does not overwrite it", async () => {
  const thread = threadFixture({ unreadCount: 1 });
  const { store, emit, unread } = await chatStore([thread]);
  const loading = store.refreshThreads("active");
  const read = { ...thread, unreadCount: 0, title: "Newer" };
  emit({ type: "thread.updated", thread: read });
  await loading;
  expect(store.getSnapshot().threads.active!.items).toEqual([read]);
  expect(unread()).toBe(0);

  // The same for the owner's own action: a message that arrived meanwhile stays unread.
  await store.changeThreads([thread.id], async () => { emit({ type: "thread.updated", thread: { ...read, unreadCount: 1 } }); }, { unreadCount: 0 });
  expect(unread()).toBe(1);
  await store.changeThreads([thread.id], async () => undefined, { unreadCount: 0 });
  expect(unread()).toBe(0);
  store.stop();
});

test("a failed download keeps the list, reports the error and is tried again", async () => {
  const thread = threadFixture();
  const { store, page, lists } = await chatStore([thread], 20);
  const items = page.items;
  Object.defineProperty(page, "items", { configurable: true, enumerable: true, get: () => { throw new Error("Pod request timed out"); } });
  await store.refreshThreads("active");
  expect(store.getSnapshot().threads.active!.items).toEqual([thread]);
  expect(store.getSnapshot().threadsError).toEqual({ message: "Pod request timed out" });
  Object.defineProperty(page, "items", { value: items, enumerable: true });
  await waitFor(() => !store.getSnapshot().threadsError);
  expect(lists()).toBe(2);
  expect(store.getSnapshot().threadsError).toBeUndefined();
  store.stop();
});

test("the list survives a disconnect, is downloaded again on reconnect and dropped on a pod switch", async () => {
  const thread = threadFixture({ unreadCount: 1 });
  const { store, set, lists, unread } = await chatStore([thread]);
  set({ state: "offline", streaming: false });
  expect(store.getSnapshot().threads.active!.items).toEqual([thread]);
  expect(unread()).toBe(0);
  set({ state: "online" });
  set({ streaming: true });
  await waitFor(() => unread() === 1);
  expect(lists()).toBe(1);
  expect(unread()).toBe(1);
  // The stream alone dropped and came back.
  set({ streaming: false });
  set({ streaming: true });
  await waitFor(() => lists() === 2);
  await sleep(10);
  expect(lists()).toBe(2);
  // A download that starts now covers the one still waiting for its debounce.
  set({ streaming: false });
  set({ streaming: true });
  await store.refreshSummary();
  await sleep(25);
  expect(lists()).toBe(3);
  set({ revision: 2, state: "checking", streaming: false });
  expect(store.getSnapshot().threads).toEqual({});
  store.stop();
});

test("a thread's live view is the same object until that thread changes", async () => {
  const run = runFixture();
  const { threadId } = run;
  const request = secretFixture({ threadId });
  // The pod answers with new objects every time, as JSON does.
  const { pod, emit, set } = fakePod({
    "secrets.requests.list": () => ({ items: [{ ...request }, secretFixture()] }),
    "runs.list": () => ({ items: [{ ...run }, runFixture()] }),
    "threads.list": () => ({ items: [] }),
  });
  const store = new HelmStreamStore(pod, 10_000, undefined, undefined, 0);
  store.start();
  const read = threadLiveReader(store, threadId);
  let last = read();
  /** Whether the view was replaced. Either way it must be right, and stay put when read again. */
  const changed = () => {
    const next = read();
    expect(read()).toBe(next);
    expect({ ...next }).toEqual({ ...selectThreadLive(store.getSnapshot(), threadId) });
    const replaced = next !== last;
    last = next;
    return replaced;
  };
  const elsewhere = () => {
    const other = runFixture();
    const secret = secretFixture({ threadId: other.threadId });
    emit({ type: "run.started", run: other });
    emit({ type: "message.delta", threadId: other.threadId, runId: other.id, messageId: messageFixture().id, delta: "Hi" });
    emit({ type: "message.tool_call", threadId: other.threadId, runId: other.id, messageId: messageFixture().id, toolCall: toolCallFixture() });
    emit({ type: "secret_request.created", request: secret });
    emit({ type: "secret_request.resolved", request: { ...secret, status: "submitted" } });
    emit({ type: "thread.updated", thread: threadFixture({ id: other.threadId }), changed: ["title"] } as unknown as HelmStreamEvent);
    emit({ type: "run.finished", run: { ...other, status: "completed" } });
  };
  elsewhere();
  expect(changed()).toBe(false);

  const messageId = messageFixture().id;
  const steps: HelmStreamEvent[] = [
    { type: "run.started", run },
    { type: "message.delta", threadId, runId: run.id, messageId, delta: "Hel" },
    { type: "message.delta", threadId, runId: run.id, messageId, delta: "lo" },
    { type: "message.tool_call", threadId, runId: run.id, messageId, toolCall: toolCallFixture() },
    { type: "message.tool_call", threadId, runId: run.id, messageId, toolCall: toolCallFixture({ status: "succeeded", output: "ok" }) },
    { type: "run.updated", run: { ...run, status: "waiting_input" } },
    { type: "run.updated", run: { ...run, status: "running", summary: "Step 2" } },
    { type: "secret_request.created", request },
    { type: "secret_request.resolved", request: { ...request, status: "submitted" } },
    { type: "message.created", message: messageFixture({ id: messageId, threadId }) },
    { type: "run.finished", run: { ...run, status: "failed", error: "boom" } },
  ];
  for (const event of steps) {
    emit(event);
    expect({ event: event.type, replaced: changed() }).toEqual({ event: event.type, replaced: true });
    elsewhere();
    expect({ event: event.type, replaced: changed() }).toEqual({ event: event.type, replaced: false });
  }

  // A summary brings this thread's run and request once. Downloading the same again changes nothing.
  await store.refreshSummary();
  expect(changed()).toBe(true);
  expect(last).toMatchObject({ activeRun: { id: run.id }, pendingSecrets: [{ id: request.id }] });
  await store.refreshSummary();
  expect(changed()).toBe(false);

  store.reset();
  expect(changed()).toBe(true);
  expect(last.activeRun).toBeUndefined();
  emit({ type: "run.started", run });
  expect(changed()).toBe(true);
  set({ revision: 2, url: "https://other.example" });
  expect(changed()).toBe(true);
  expect(last).toMatchObject({ pendingSecrets: [] });
  expect(last.lastRun).toBeUndefined();

  const none = threadLiveReader(store, undefined);
  expect(none()).toBe(threadLiveReader(store, undefined)());
  store.stop();
});

test("a failed list download is retried alone, and not at all when another is waiting or has replaced it", async () => {
  let fail = true;
  const { pod, calls } = fakePod({
    "threads.list": async (params) => {
      const cut = fail && (params as { status: string }).status === "active";
      await sleep(5);
      if (cut) throw new Error("The operation was aborted.");
      return { items: [] };
    },
  });
  const store = new HelmStreamStore(pod, 5, 40);
  const unwatch = store.watchArchived();
  const asked = (status: string) => calls.filter((call) => (call.params as { status: string }).status === status).length;
  await store.refreshThreads("active");
  fail = false;
  await waitFor(() => asked("active") === 2);
  await sleep(60);
  expect([asked("active"), asked("archived")]).toEqual([2, 1]);

  fail = true;
  const cut = store.refreshThreads("active");
  fail = false;
  const replacement = store.refreshThreads("active");
  await Promise.all([cut, replacement]);
  await sleep(80);
  expect([asked("active"), asked("archived")]).toEqual([4, 1]);

  fail = true;
  await store.refreshThreads("active");
  fail = false;
  await store.refreshThreads("active");
  await sleep(80);
  expect(asked("active")).toBe(6);
  unwatch();
  store.stop();
});

test("summary refresh learns pod names from mesh.pods.list and resolves machine labels on mobile", async () => {
  const { pod } = fakePod({
    "secrets.requests.list": () => ({ items: [] }),
    "runs.list": () => ({ items: [] }),
    "mesh.pods.list": () => ({
      pods: [{ id: "pod_01MAC", name: "studio.local" }],
      podNames: { pod_01CLOUD: "cloud-pod" },
      computers: [{ podId: "pod_01MAC", online: false }, { podId: "pod_01CLOUD", online: true }],
    }),
  });
  const store = new HelmStreamStore(pod, 5);
  store.start();
  await waitFor(() => Boolean(store.getSnapshot().summaryAt));
  const names = store.getSnapshot().podNamesById;
  expect(names).toEqual({ pod_01MAC: "studio.local", pod_01CLOUD: "cloud-pod" });
  expect(resolveMobilePodLabel("pod_01MAC", names)).toBe("studio.local");
  expect(resolveMobilePodLabel("pod_01CLOUD", names)).toBe("cloud-pod");
  expect(resolveMobilePodLabel("pod_01SAVED", names, [{ podId: "pod_01SAVED", name: "debian-vm" }])).toBe("debian-vm");
  expect(resolveMobilePodLabel("pod_01UNKNOWN999999999", names)).toBe("pod_01UNKNOW…");
  expect(resolveMobilePodLabel(undefined, names)).toBeUndefined();
  expect(resolveMobilePodLabel(NOBODY, names)).toBeUndefined();
  // A run on a computer that is away waits for it, until the pod says that it is back.
  const pauseFor = (podId: string, id = "run_01TEST" as RunId) => runPause({ id, podId: podId as PodId }, store.getSnapshot());
  expect(pauseFor("pod_01MAC")).toEqual({ checking: false, text: "Waiting for studio.local" });
  expect(pauseFor("pod_01CLOUD")).toBeUndefined();
  expect(pauseFor(NOBODY)).toEqual({ checking: false, text: "Waits for a computer with a signed-in AI" });
  expect(runPause({ id: "run_01TEST" as RunId, podId: NOBODY }, store.getSnapshot(), { provider: "acp", acpPreset: "antigravity-acp" })).toEqual({ checking: false, text: "Waits for a computer with Antigravity" });
  store.handle({ type: "run.computers", computers: [{ podId: "pod_01MAC" as PodId, online: true }] });
  expect(pauseFor("pod_01MAC")).toBeUndefined();
  store.stop();
});

test("run.checking marks held runs with the shared Hub waiting text and continueRunHere releases them", async () => {
  const { pod, calls } = fakePod({
    "secrets.requests.list": () => ({ items: [] }),
    "runs.list": () => ({ items: [] }),
    "mesh.pods.list": () => ({ pods: [{ id: "pod_01MAC", name: "Mac" }], computers: [{ podId: "pod_01MAC", online: false }] }),
    "runs.continue_here": () => ({}),
  });
  const store = new HelmStreamStore(pod, 5);
  store.start();
  await waitFor(() => Boolean(store.getSnapshot().summaryAt));
  const run = runFixture({ podId: "pod_01MAC" as PodId });
  store.handle({ type: "run.started", run });
  expect(runPause(run, store.getSnapshot())).toEqual({ checking: false, text: "Waiting for Mac" });
  store.handle({ type: "run.checking", runIds: [run.id] });
  expect(runPause(run, store.getSnapshot())).toEqual({ checking: true, text: RUN_CHECKING_TEXT });
  await store.continueRunHere(run.id);
  expect(calls.find((call) => call.method === "runs.continue_here")).toEqual({ method: "runs.continue_here", params: { runId: run.id } });
  store.handle({ type: "run.checking", runIds: [] });
  expect(runPause(run, store.getSnapshot())).toEqual({ checking: false, text: "Waiting for Mac" });
  store.handle({ type: "run.checking", runIds: [run.id] });
  store.reset();
  expect(store.getSnapshot().checkingRunIds).toEqual([]);
  store.stop();
});

test("streamed text batches rapid deltas in ~50 ms steps and flushes before tool_call / message.created", async () => {
  const { pod, emit } = fakePod();
  const store = new HelmStreamStore(pod, 10_000, undefined, undefined, 50);
  store.start();
  const run = runFixture();
  const messageId = messageFixture().id;

  let streamNotifies = 0;
  let messageNotifies = 0;
  let listNotifies = 0;
  let rowNotifies = 0;
  let runNotifies = 0;
  let streamingIdNotifies = 0;

  store.subscribeThreadStream(run.threadId, () => { streamNotifies++; });
  store.subscribeMessageStream(messageId, () => { messageNotifies++; });
  store.subscribeThreadList("active", () => { listNotifies++; });
  store.subscribeThreadRow(run.threadId, () => { rowNotifies++; });
  store.subscribeThreadRun(run.threadId, () => { runNotifies++; });
  store.subscribeStreamingId(run.threadId, () => { streamingIdNotifies++; });

  // Emit 20 deltas synchronously: 1st commits on leading edge, next 19 coalesce into 1 trailing flush at ~50 ms.
  for (let i = 0; i < 20; i++) {
    emit({ type: "message.delta", threadId: run.threadId, runId: run.id, messageId, delta: `w${i} ` });
  }
  expect(store.getStreamingText(messageId)).toBe("w0 ");
  expect(streamNotifies).toBe(1);
  expect(messageNotifies).toBe(1);
  expect(streamingIdNotifies).toBe(1);
  expect([listNotifies, rowNotifies, runNotifies]).toEqual([0, 0, 0]);

  await sleep(65);
  expect(store.getStreamingText(messageId)).toBe(Array.from({ length: 20 }, (_, i) => `w${i} `).join(""));
  expect(streamNotifies).toBe(2);
  expect(messageNotifies).toBe(2);
  expect(streamingIdNotifies).toBe(1);
  expect([listNotifies, rowNotifies, runNotifies]).toEqual([0, 0, 0]);

  // A buffered delta followed immediately by a tool_call must not lose the delta or misplace the tool offset.
  emit({ type: "message.delta", threadId: run.threadId, runId: run.id, messageId, delta: "before-tool " });
  emit({ type: "message.tool_call", threadId: run.threadId, runId: run.id, messageId, toolCall: toolCallFixture() });
  const live = store.getSnapshot().streamingByThread[run.threadId]!;
  expect(live.text.endsWith("before-tool ")).toBe(true);
  expect(live.tools).toHaveLength(1);
  expect(live.tools[0]!.at).toBe(live.text.length);
  expect(runNotifies).toBe(1); // `doing` changed when tool started

  // Finalizing with message.created clears any buffered delta and notifies streamingId once.
  emit({ type: "message.delta", threadId: run.threadId, runId: run.id, messageId, delta: "tail" });
  emit({ type: "message.created", message: messageFixture({ id: messageId, threadId: run.threadId }) });
  expect(store.getSnapshot().streamingByThread[run.threadId]).toBeUndefined();
  expect(store.getStreamingText(messageId)).toBe("");
  expect(streamingIdNotifies).toBe(2);
  store.stop();
});

test("equal refreshSummary and refreshThreads responses keep snapshot identity and fire zero listeners", async () => {
  const thread = threadFixture({ title: "Stable", unreadCount: 1 });
  const run = runFixture({ threadId: thread.id, status: "running" });
  const secret = secretFixture({ threadId: thread.id });
  const { pod } = fakePod({
    "secrets.requests.list": () => ({ items: [{ ...secret }] }),
    "runs.list": () => ({ items: [{ ...run }] }),
    "threads.list": () => ({ items: [{ ...thread }] }),
    "mesh.pods.list": () => ({ pods: [{ id: "pod_1", name: "Mac" }], computers: [{ podId: "pod_1", online: true }] }),
  });
  const store = new HelmStreamStore(pod, 10_000);
  await store.refreshSummary();
  const snapBefore = store.getSnapshot();
  const listBefore = snapBefore.threads.active;
  const threadBefore = listBefore!.items[0];
  const runsBefore = snapBefore.activeRunsByThread;
  const secretsBefore = snapBefore.pendingSecrets;

  let notified = 0;
  store.subscribe(() => { notified++; });
  await store.refreshSummary();
  expect(notified).toBe(0);
  expect(store.getSnapshot()).toBe(snapBefore);
  expect(store.getSnapshot().threads.active).toBe(listBefore);
  expect(store.getSnapshot().threads.active!.items[0]).toBe(threadBefore);
  expect(store.getSnapshot().activeRunsByThread).toBe(runsBefore);
  expect(store.getSnapshot().pendingSecrets).toBe(secretsBefore);
  store.stop();
});
