import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { isTerminalRunStatus, newId, nowIso, PROTOCOL_VERSION, type AgentRun, type HelmStreamEvent, type Thread, type ThreadMessage } from "@helm/protocol";
import type { ServerWebSocket } from "bun";
import { useDeveloperMode } from "../lib/dev-mode";
import { emptyPodConfig } from "../lib/pod-config";
import { buildPointChatSnapshot } from "../lib/point-ask";
import { latestRun } from "../lib/presentation";
import { mergeRuns, RECENT_RUNS, useHelmStore } from "../store/useHelmStore";
import { button, installDom, type TestDom } from "./helpers/dom";

const agentId = newId("agent");
const podId = newId("pod");
const base = Date.parse("2026-12-01T00:00:00.000Z");
const at = (minute: number) => new Date(base + minute * 60_000).toISOString();

const makeRun = (minute: number, overrides: Partial<AgentRun> = {}): AgentRun => ({
  id: newId("run"), agentId, threadId: newId("thread"), podId, status: "completed", model: `model-${minute % 3}`,
  inputTokens: 1000, outputTokens: 200, cachedTokens: 0, estimatedCostUsd: 0.01, startedAt: at(minute), finishedAt: at(minute + 1), ...overrides,
});
const makeThread = (overrides: Partial<Thread> = {}): Thread => ({
  id: newId("thread"), roleId: agentId, title: "Synthetic chat", kind: "side_chat", status: "active",
  autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: at(0), updatedAt: at(0), ...overrides,
});
const makeMessage = (threadId: Thread["id"], minute: number, overrides: Partial<ThreadMessage> = {}): ThreadMessage => ({
  id: newId("message"), threadId, authorType: "agent", authorId: agentId, authorName: "Helm", content: `Answer ${minute}`,
  attachments: [], toolCalls: [], createdAt: at(minute), ...overrides,
});

interface Call { method: string; params: { threadId?: string; status?: string[]; limit?: number; cursor?: string; runId?: string } }

/** A pod with a run history (newest first, like the real one) speaking just enough of the protocol to connect to. */
function historyPod() {
  const runs: AgentRun[] = [];
  const threads: Thread[] = [];
  const messages: ThreadMessage[] = [];
  const calls: Call[] = [];
  const failing = new Set<string>();
  const unknown = new Set<string>();
  const holds = new Map<string, Promise<void>>();
  const sockets = new Set<ServerWebSocket<unknown>>();
  let streamId = crypto.randomUUID();
  let seq = 0;
  const page = <T,>(items: T[], { limit = 50, cursor }: Call["params"]) => {
    const start = Number(cursor ?? 0);
    return { items: items.slice(start, start + limit), ...(start + limit < items.length && { nextCursor: String(start + limit) }) };
  };
  const newestFirst = () => [...runs].sort((a, b) => b.startedAt!.localeCompare(a.startedAt!));
  const handlers: Record<string, (params: Call["params"]) => unknown> = {
    "system.health": () => ({ ok: true, podId, version: "test", protocolVersion: PROTOCOL_VERSION, uptimeSec: 1 }),
    "tasks.list": () => ({ items: [] }),
    "agents.list": () => ({ roles: [] }),
    "projects.list": () => ({ projects: [] }),
    "threads.list": (params) => page(threads, params),
    "threads.markRead": () => ({}),
    "threads.messages": (params) => page(messages.filter((m) => m.threadId === params.threadId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)), params),
    "runs.list": (params) => page(newestFirst().filter((run) =>
      (!params.threadId || run.threadId === params.threadId) && (!params.status || params.status.includes(run.status))), params),
    "runs.get": ({ runId }) => {
      const run = runs.find((item) => item.id === runId);
      if (!run) throw new Error(`run not found: ${runId}`);
      return { run };
    },
  };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request, srv) {
      const url = new URL(request.url);
      if (url.pathname === "/health") {
        return Response.json({ ok: true, service: "helmd", podId, version: "0.1.0", coreVersion: "0.1.0", protocolVersion: PROTOCOL_VERSION, uptimeSec: 1 });
      }
      if (url.pathname === "/ws/events") return srv.upgrade(request) ? undefined : new Response("no", { status: 426 });
      const { id, method, params = {} } = await request.json() as Call & { id: string };
      calls.push({ method, params });
      const handler = unknown.has(method) ? undefined : handlers[method];
      const fail = (message: string) => Response.json({ id, ok: false, error: { code: "not_found", message } });
      if (!handler) return fail(`unknown method ${method}`);
      if (failing.has(method)) return fail("pod is busy");
      try {
        const result = handler(params);
        await holds.get(method);
        return Response.json({ id, ok: true, result });
      } catch (error) {
        return fail((error as Error).message);
      }
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
        ws.send(JSON.stringify({ kind: "hello", podId, protocolVersion: PROTOCOL_VERSION, serverVersion: "test", streamId }));
      },
      close(ws) { sockets.delete(ws); },
      message() {},
    },
  });
  return {
    origin: server.url.origin, runs, threads, messages, calls, failing, unknown,
    /** Compute replies to `method` right away but deliver them only once the returned function is called. */
    hold(method: string) {
      const { promise, resolve } = Promise.withResolvers<void>();
      holds.set(method, promise);
      return () => { holds.delete(method); resolve(); };
    },
    runCalls: () => calls.filter(({ method }) => method.startsWith("runs.")),
    emit(event: HelmStreamEvent) {
      for (const ws of sockets) ws.send(JSON.stringify({ kind: "event", seq: ++seq, at: nowIso(), event }));
    },
    /** Drop the event stream and come back without its history, so the store has to refresh. */
    restartStream() {
      streamId = crypto.randomUUID();
      seq = 0;
      for (const ws of sockets) ws.close();
    },
    stop: () => server.stop(true),
  };
}
type Pod = ReturnType<typeof historyPod>;

async function waitFor(check: () => unknown, label: string) {
  for (const deadline = Date.now() + 3000; Date.now() < deadline; await Bun.sleep(10)) if (await check()) return;
  throw new Error(`Timed out waiting for ${label} (${useHelmStore.getState().mode}: ${useHelmStore.getState().issue})`);
}
/** `waitFor` on what React renders: `act` only flushes state updates when it returns. */
const settle = (check: () => unknown, label: string) => waitFor(async () => { await act(() => Bun.sleep(5)); return check(); }, label);
const store = () => useHelmStore.getState();
const loaded = (id: string) => store().runs.find((run) => run.id === id);

async function connect(pod: Pod) {
  store().connect(pod.origin);
  await waitFor(() => store().mode === "live" && store().origin === pod.origin && store().streamOnline, "live");
}
async function reconnect(pod: Pod) {
  const listed = pod.calls.filter(({ method }) => method === "agents.list").length;
  const refreshed = store().roles;
  pod.restartStream();
  await waitFor(() => pod.calls.filter(({ method }) => method === "agents.list").length > listed && store().roles !== refreshed, "refresh");
}

let pods: Pod[] = [];
const startPod = () => { const pod = historyPod(); pods.push(pod); return pod; };
afterEach(() => {
  store().disconnect();
  useHelmStore.setState({ podConfig: emptyPodConfig(), podMode: "auto", notices: [], section: "board" });
  for (const pod of pods) pod.stop();
  pods = [];
});

/** `count` finished runs, all newer than anything a test calls old. */
const fillHistory = (pod: Pod, count = RECENT_RUNS + 50, from = 1000) => {
  const runs = Array.from({ length: count }, (_, index) => makeRun(from + index));
  pod.runs.push(...runs);
  return runs;
};

describe("connecting", () => {
  test("loads active runs, however old, plus the newest finished ones, in two parallel requests", async () => {
    const pod = startPod();
    const stuck = makeRun(1, { status: "waiting_input", finishedAt: undefined });
    const old = makeRun(2);
    pod.runs.push(stuck, old);
    const history = fillHistory(pod);
    const release = pod.hold("runs.list");
    store().connect(pod.origin);
    await waitFor(() => pod.runCalls().length === 2, "both requests before either reply");
    release();
    await waitFor(() => store().mode === "live", "live");
    expect(pod.runCalls()).toHaveLength(2);
    expect(loaded(stuck.id)?.status).toBe("waiting_input");
    expect(loaded(old.id)).toBeUndefined();
    expect(store().runs).toHaveLength(RECENT_RUNS + 1);
    expect(loaded(history.at(-1)!.id)).toBeDefined();
  });
});

test("a Web App pop-out loads no runs", async () => {
  const pod = startPod();
  const live = makeRun(1, { status: "running", finishedAt: undefined });
  pod.runs.push(live);
  fillHistory(pod);
  useHelmStore.setState({ popoutTarget: { kind: "app", appId: "synthetic-app", key: "app:synthetic-app" } });
  try {
    await connect(pod);
    expect(pod.runCalls()).toEqual([]);
  } finally {
    useHelmStore.setState({ popoutTarget: undefined });
  }
});

describe("reconnecting", () => {
  test("keeps older runs loaded since, ends live runs that finished meanwhile and drops ones the pod no longer has", async () => {
    const pod = startPod();
    const thread = makeThread();
    const old = makeRun(1, { threadId: thread.id });
    const finishing = makeRun(2, { status: "running", finishedAt: undefined });
    const vanishing = makeRun(3, { status: "running", finishedAt: undefined });
    pod.threads.push(thread);
    pod.runs.push(old, finishing, vanishing);
    fillHistory(pod);
    await connect(pod);
    await store().loadMessages(thread.id);
    expect(loaded(old.id)).toEqual(old);
    expect(loaded(finishing.id)?.status).toBe("running");
    const pointAsk = () => buildPointChatSnapshot({ state: store(), sessionId: "synthetic", threadId: finishing.threadId }).phase;
    expect(pointAsk()).toBe("working");

    pod.runs.splice(pod.runs.indexOf(finishing), 1, { ...finishing, status: "failed", error: "Synthetic failure", finishedAt: at(5000) });
    pod.runs.splice(pod.runs.indexOf(vanishing), 1);
    const [fresh] = fillHistory(pod, 1, 4000);
    await reconnect(pod);
    expect(loaded(old.id)).toEqual(old);
    expect(loaded(fresh!.id)).toBeDefined();
    expect(loaded(finishing.id)).toMatchObject({ status: "failed", error: "Synthetic failure" });
    expect(pointAsk()).toBe("error");
    expect(loaded(vanishing.id)).toBeUndefined();
    expect(store().runs.filter((run) => !isTerminalRunStatus(run.status))).toEqual([]);
    expect(store().notices).toEqual([]);
  });

  test("catches up on everything when more than a page of runs was missed", async () => {
    const pod = startPod();
    fillHistory(pod);
    await connect(pod);
    const missed = fillHistory(pod, RECENT_RUNS * 2, 3000);
    await reconnect(pod);
    expect(missed.every((run) => loaded(run.id))).toBe(true);
  });

  test("a reply overtaken by an event does not bring a finished run back to life", () => {
    const live = makeRun(1, { status: "running", finishedAt: undefined });
    const done = { ...live, status: "completed" as const, finishedAt: at(2) };
    expect(mergeRuns([done], [live])).toEqual([done]);
    expect(mergeRuns([live], [done])).toEqual([done]);
    const newer = { ...live, summary: "Step 2" };
    expect(mergeRuns([newer], [live])).toEqual([newer]);
  });
});

describe("opening an old chat", () => {
  let dom: TestDom;
  beforeEach(async () => { dom = await installDom(); });
  afterEach(async () => { await dom.cleanup(); await dom.restore(); });
  const openChat = async (threadId: Thread["id"]) => {
    const { ThreadMessages, useThreadRead } = await import("../components/ThreadMessages");
    const Chat = () => { useThreadRead(threadId); return <ThreadMessages threadId={threadId} />; };
    const view = await dom.mount(<Chat />);
    return view.container;
  };

  test("shows token counts and the failed-run banner", async () => {
    const pod = startPod();
    const thread = makeThread();
    const answered = makeRun(1, { threadId: thread.id });
    const failed = makeRun(5, { threadId: thread.id, status: "failed", error: "Synthetic outage" });
    pod.threads.push(thread);
    pod.runs.push(answered, failed);
    pod.messages.push(makeMessage(thread.id, 2, { runId: answered.id }));
    fillHistory(pod);
    await connect(pod);
    expect(latestRun(store().runs, thread.id)).toBeUndefined();
    const chat = await openChat(thread.id);
    await settle(() => chat.querySelector("[data-run-usage]") && chat.querySelector("[role=alert]"), "run details");
    expect(chat.querySelector("[data-run-usage]")!.textContent).toBe("1.2k tok");
    expect(chat.querySelector("[role=alert]")!.textContent).toContain("Synthetic outage");
    expect(button(chat, "Retry")).toBeDefined();
  });

  test("shows messages without waiting for runs", async () => {
    const pod = startPod();
    const thread = makeThread();
    pod.threads.push(thread);
    pod.messages.push(makeMessage(thread.id, 2));
    await connect(pod);
    const release = pod.hold("runs.list");
    const loading = store().loadMessages(thread.id);
    await waitFor(() => store().messages[thread.id]?.length === 1, "messages");
    release();
    await loading;
  });

  test("shows token counts for answers that name another chat's run: handoff results and forked history", async () => {
    const pod = startPod();
    const parent = makeThread();
    const worker = makeThread({ parentThreadId: parent.id, handoff: { originRunId: newId("run"), skill: "general", effort: "high" } });
    const fork = makeThread({ parentThreadId: parent.id, branchFromMessageId: newId("message") });
    const own = makeRun(1, { threadId: parent.id });
    const delegated = makeRun(2, { threadId: worker.id });
    pod.threads.push(parent, worker, fork);
    pod.runs.push(own, delegated);
    pod.messages.push(makeMessage(parent.id, 3, { runId: delegated.id }));
    pod.messages.push(makeMessage(fork.id, 2, { runId: own.id }), makeMessage(fork.id, 3, { runId: delegated.id }));
    fillHistory(pod);
    await connect(pod);
    await store().loadMessages(parent.id);
    expect(loaded(delegated.id)).toEqual(delegated);

    await connect(pod);
    expect(loaded(own.id)).toBeUndefined();
    const chat = await openChat(fork.id);
    await settle(() => chat.querySelectorAll("[data-run-usage]").length === 2, "both token counts");
  });

  test("loads the runs of older pages with them", async () => {
    const pod = startPod();
    const thread = makeThread();
    const runs = Array.from({ length: 150 }, (_, index) => makeRun(index, { threadId: thread.id }));
    pod.threads.push(thread);
    pod.runs.push(...runs);
    pod.messages.push(...runs.map((run, index) => makeMessage(thread.id, index, { runId: run.id })));
    fillHistory(pod);
    await connect(pod);
    await store().loadMessages(thread.id);
    expect(runs.filter((run) => loaded(run.id))).toHaveLength(100);
    await store().loadOlderMessages(thread.id);
    await waitFor(() => runs.every((run) => loaded(run.id)), "older runs");
    expect(pod.calls.filter(({ method }) => method === "runs.get")).toEqual([]);
  });

  test("on an older pod without runs.get, falls back to the whole history", async () => {
    const pod = startPod();
    pod.unknown.add("runs.get");
    const parent = makeThread();
    const delegated = makeRun(2);
    pod.threads.push(parent);
    pod.runs.push(delegated);
    pod.messages.push(makeMessage(parent.id, 3, { runId: delegated.id }));
    fillHistory(pod);
    await connect(pod);
    await store().loadMessages(parent.id);
    expect(loaded(delegated.id)).toEqual(delegated);
  });
});

describe("a background answer whose originating run is old", () => {
  const setup = async (origin: AgentRun) => {
    const pod = startPod();
    const main = makeThread({ id: origin.threadId, kind: "role_main" });
    const worker = makeThread({ parentThreadId: main.id, handoff: { originRunId: origin.id, skill: "general", effort: "high" } });
    const work = makeRun(2, { threadId: worker.id, status: "running", finishedAt: undefined });
    pod.threads.push(main, worker);
    pod.runs.push(origin, work);
    pod.messages.push(makeMessage(main.id, 1, { authorType: "owner", authorId: "owner" }));
    fillHistory(pod);
    await connect(pod);
    useHelmStore.setState({ section: "board", messages: { [main.id]: pod.messages.slice() } });
    expect(loaded(origin.id)).toBeUndefined();
    const answer = (status: "completed" | "failed") => {
      pod.emit({ type: "run.finished", run: { ...work, status, finishedAt: at(5000) } });
      const message = makeMessage(main.id, 5000, { runId: work.id });
      pod.emit({ type: "message.created", message });
      pod.emit({ type: "message.created", message });
      return message;
    };
    return { pod, main, answer };
  };

  test("is still announced, once", async () => {
    const { pod, main, answer } = await setup(makeRun(1));
    const message = answer("completed");
    await waitFor(() => store().notices.length, "notice");
    await Bun.sleep(50);
    expect(store().notices).toEqual(["Your reply is ready in Chat"]);
    expect(store().messages[main.id]!.filter((item) => item.id === message.id)).toHaveLength(1);
    expect(pod.calls.filter(({ method }) => method === "runs.get")).toHaveLength(1);
  });

  test("stays quiet when an event, not the owner, started it", async () => {
    const origin = makeRun(1, { triggerEventId: newId("event") });
    const { answer } = await setup(origin);
    answer("completed");
    await waitFor(() => loaded(origin.id), "origin");
    expect(store().notices).toEqual([]);
  });
});

test("runs still loading when the pod changes never reach the next pod's view", async () => {
  const [first, second] = [startPod(), startPod()];
  const thread = makeThread();
  const old = makeRun(1, { threadId: thread.id });
  first.threads.push(thread);
  first.runs.push(old);
  fillHistory(first);
  const [other] = fillHistory(second, 1);
  await connect(first);
  const release = first.hold("runs.list");
  const pending = [store().loadMessages(thread.id), store().loadAllRuns(new AbortController().signal)].map((load) => load.catch(() => {}));
  await waitFor(() => first.runCalls().length === 4, "requests on the first pod");
  await connect(second);
  release();
  await Promise.all(pending);
  expect(store().runs).toEqual([other!]);
  expect(store().allRuns).toBe(false);
});

describe("Settings → Harnesses & Runs", () => {
  let dom: TestDom;
  beforeEach(async () => {
    dom = await installDom();
    useDeveloperMode.getState().setDeveloperMode(true);
  });
  afterEach(async () => {
    useDeveloperMode.getState().resetForTests();
    await dom.cleanup();
    await dom.restore();
  });
  const openPanel = async () => {
    const { SettingsLayout } = await import("../views/SettingsView");
    return dom.mount(<SettingsLayout tab="harnesses" onSelect={() => {}} />);
  };
  const tokens = (runs: AgentRun[]) => runs.reduce((sum, run) => sum + run.inputTokens + run.outputTokens, 0);

  test("shows a loading state, then totals over every run, and stays complete across a reconnect", async () => {
    const pod = startPod();
    pod.runs.push(makeRun(1, { model: "retired-model" }));
    fillHistory(pod, 1100);
    await connect(pod);
    const release = pod.hold("runs.list");
    const panel = await openPanel();
    expect(panel.container.textContent).toContain("Loading run history…");
    expect(panel.container.textContent).not.toContain("runs loaded");
    expect(panel.container.textContent).not.toContain("model-0");
    release();
    await settle(() => store().allRuns, "full history");
    expect(panel.container.textContent).toContain("1,101 runs loaded");
    expect(panel.container.textContent).toContain("retired-model1 run");
    expect(tokens(store().runs)).toBe(tokens(pod.runs));

    fillHistory(pod, 250, 9000);
    await act(() => reconnect(pod));
    expect(panel.container.textContent).toContain("1,351 runs loaded");

    // Closed again: a reconnect goes back to loading only recent runs.
    await panel.unmount();
    expect(store().allRuns).toBe(false);
    const before = pod.runCalls().length;
    await reconnect(pod);
    expect(pod.runCalls().slice(before).map(({ params }) => params.limit)).toEqual([RECENT_RUNS, 500]);
  }, 15_000); // first load of the Settings view, then two real reconnect delays of about 1 s each

  test("offers a retry instead of partial totals when the history cannot be loaded", async () => {
    const pod = startPod();
    fillHistory(pod);
    await connect(pod);
    pod.failing.add("runs.list");
    const { container } = await openPanel();
    await settle(() => container.textContent!.includes("Couldn’t load run history"), "error");
    expect(container.textContent).not.toContain("runs loaded");
    pod.failing.clear();
    await act(async () => button(container, "Retry").click());
    await settle(() => store().allRuns, "full history");
    expect(container.textContent).toContain(`${RECENT_RUNS + 50} runs loaded`);
  });
});

test("events that change nothing wake no subscriber, and the next real change still does", async () => {
  const pod = startPod();
  const thread = makeThread(), done = makeMessage(thread.id, 5), run = makeRun(9, { status: "running" });
  pod.threads.push(thread);
  await connect(pod);
  pod.emit({ type: "message.created", message: done });
  await waitFor(() => store().messages[thread.id]?.length, "the message");
  let woken = 0, idle = 0;
  const off = useHelmStore.subscribe((state, before) => {
    woken++;
    if (Object.entries(state).every(([key, value]) => before[key as keyof typeof before] === value)) idle++;
  });
  try {
    pod.emit({ type: "heartbeat" });
    pod.emit({ type: "message.delta", threadId: thread.id, runId: run.id, messageId: done.id, delta: "late text" });
    pod.emit({ type: "heartbeat" });
    // Text still waiting in the delta buffer is flushed by the next event, whatever that event is.
    const streaming = newId("message");
    for (const delta of ["one ", "two "]) pod.emit({ type: "message.delta", threadId: thread.id, runId: run.id, messageId: streaming, delta });
    pod.emit({ type: "heartbeat" });
    pod.emit({ type: "run.updated", run });
    await waitFor(() => loaded(run.id), "the run");
    expect(store().streaming[streaming]?.text).toBe("one two ");
    expect(store().streaming[done.id]).toBeUndefined();
    expect(idle).toBe(0);
    expect(woken).toBeGreaterThanOrEqual(3);
  } finally { off(); }
});
