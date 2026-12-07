import { afterEach, expect, test } from "bun:test";
import {
  instantiateDefaultRolePacks, newId, nowIso, parseRpcParams, PROTOCOL_VERSION, QuietTimeConfig, RpcMethods, RpcRequest,
  type AgentId, type HelmStreamEvent, type RpcMethod, type Task, type Thread, type ThreadMessage,
} from "@helm/protocol";
import { applyEvent, useHelmStore } from "../../store/useHelmStore";
import { matchesDomain, taskSearch } from "../presentation";

const memory = new Map<string, string>();
if (!globalThis.localStorage) {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => void memory.set(key, value),
      removeItem: (key: string) => void memory.delete(key),
      clear: () => memory.clear(),
      key: () => null,
      get length() { return memory.size; },
    } as Storage,
  });
}

/** A minimal in-memory Helm pod speaking the real RPC + WebSocket protocol. */
function mockPod({ token, seedDefaults = false }: { token?: string; seedDefaults?: boolean } = {}) {
  const podId = newId("pod");
  const roles = seedDefaults ? instantiateDefaultRolePacks() : [];
  const tasks: Task[] = [];
  const threads: Thread[] = [];
  const messages: ThreadMessage[] = [];
  const calls: string[] = [];
  let online = true;
  let sequence = 0;
  const page = <T,>(items: T[]) => ({ items });
  const handlers: Partial<Record<RpcMethod, (params: never) => unknown>> = {
    "system.health": () => ({ ok: true, podId, version: "test", protocolVersion: PROTOCOL_VERSION, uptimeSec: 1 }),
    "tasks.list": ({ status }: { status?: Task["status"][] }) => page(tasks.filter((task) => !status || status.includes(task.status))),
    "agents.list": () => ({ roles }),
    "agents.delete": ({ id }: { id: AgentId }) => {
      const index = roles.findIndex((role) => role.id === id);
      if (index === -1) return { deleted: false };
      roles.splice(index, 1);
      return { deleted: true };
    },
    "threads.list": () => page(threads),
    "decisions.list": () => page([]),
    "runs.list": () => page([]),
    "mesh.pods.list": () => ({ pods: [] }),
    "quietTime.get": () => ({ config: QuietTimeConfig.parse({}) }),
    "memory.blocks.list": () => ({ blocks: [] }),
    "routing.rules.list": () => ({ rules: [] }),
    "connectors.list": () => ({ connectors: [] }),
    "allowances.list": () => page([]),
    "memory.proposals.list": () => page([]),
    "events.list": () => page([]),
    "tasks.create": (input: { title: string; domain: Task["domain"]; status: Task["status"]; ownerRoleId?: Task["ownerRoleId"] }) => {
      const now = nowIso();
      const task: Task = {
        id: newId("task"), key: `T-${tasks.length + 1}`, title: input.title, description: "", status: input.status, domain: input.domain,
        priority: "normal", ownerRoleId: input.ownerRoleId, assigneeRoleIds: [], labels: [], createdBy: "owner", createdAt: now, updatedAt: now,
      };
      tasks.push(task);
      return { task };
    },
    "threads.create": (input: { roleId: Thread["roleId"]; taskId?: Thread["taskId"]; kind: Thread["kind"]; title: string }) => {
      const now = nowIso();
      const thread: Thread = { id: newId("thread"), roleId: input.roleId, taskId: input.taskId, kind: input.kind, title: input.title,
        status: "active", autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: now, updatedAt: now };
      threads.push(thread);
      return { thread };
    },
    "threads.send": (input: { threadId: Thread["id"]; content: string }) => {
      const message: ThreadMessage = { id: newId("message"), threadId: input.threadId, authorType: "owner", authorId: "owner", authorName: "Owner",
        content: input.content, attachments: [], toolCalls: [], createdAt: nowIso() };
      messages.push(message);
      return { message };
    },
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, srv) {
      if (!online) return new Response("Pod starting", { status: 503 });
      const url = new URL(request.url);
      const presented = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? url.searchParams.get("token") ?? undefined;
      if (token && presented !== token) return Response.json({ error: "unauthorized" }, { status: 401 });
      if (request.method === "GET" && url.pathname === "/ws/events") {
        if (srv.upgrade(request)) return;
        return new Response("Expected WebSocket upgrade", { status: 426 });
      }
      const { id, method, params } = RpcRequest.parse(await request.json());
      calls.push(method);
      const handler = handlers[method as RpcMethod];
      if (!handler) return Response.json({ id, ok: false, error: { code: "not_found", message: `No mock for ${method}` } });
      const result = handler(parseRpcParams(method as RpcMethod, params) as never);
      return Response.json({ id, ok: true, result: RpcMethods[method as RpcMethod].output.parse(result) });
    },
    websocket: {
      open(ws) { ws.send(JSON.stringify({ kind: "hello", podId, protocolVersion: PROTOCOL_VERSION, serverVersion: "test" })); },
      message(ws) { ws.send(JSON.stringify({ kind: "event", seq: ++sequence, at: nowIso(), event: { type: "heartbeat" } })); },
    },
  });
  return {
    origin: server.url.origin, roles, tasks, threads, messages, calls,
    setOnline(value: boolean) { online = value; },
    stop() { server.stop(true); },
  };
}

async function waitFor<T>(read: () => T | undefined | false, label: string, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

afterEach(() => { useHelmStore.getState().stop(); });

test("presentation helpers search keys, titles and PR numbers and respect the domain lens", () => {
  const now = nowIso();
  const task: Task = {
    id: newId("task"), key: "T-138", title: "Reconnect the event stream", description: "", status: "working", domain: "engineering",
    priority: "high", assigneeRoleIds: [], labels: [], createdBy: "owner", createdAt: now, updatedAt: now,
    pr: { repo: "helm/helm", number: 482, url: "https://github.com/helm/helm/pull/482", headSha: "abcdef1234", ciStatus: "passed",
      codexClean: true, hasUxChanges: false, screenshotsAttached: false, deployStatus: "none" },
  };
  expect(taskSearch(task, "PR #482")).toBe(true);
  expect(taskSearch(task, "t-138 reconnect")).toBe(true);
  expect(taskSearch(task, "PR #481")).toBe(false);
  expect(matchesDomain(task, "hybrid")).toBe(true);
  expect(matchesDomain(task, "engineering")).toBe(true);
  expect(matchesDomain(task, "ops")).toBe(false);
});

test("stream deltas are combined, finalized messages replace them and replay is idempotent", () => {
  const threadId = newId("thread");
  const messageId = newId("message");
  const runId = newId("run");
  let state = useHelmStore.getInitialState();
  const receive = (event: HelmStreamEvent) => { state = { ...state, ...applyEvent(state, event) }; };
  receive({ type: "message.delta", threadId, messageId, runId, delta: "Hello " });
  receive({ type: "message.delta", threadId, messageId, runId, delta: "Helm" });
  expect(state.streaming[messageId]?.text).toBe("Hello Helm");
  const message: ThreadMessage = {
    id: messageId, threadId, runId, content: "Hello Helm", createdAt: nowIso(),
    authorId: "builder", authorName: "Builder", authorType: "agent", attachments: [], toolCalls: [],
  };
  receive({ type: "message.created", message });
  receive({ type: "message.created", message });
  receive({ type: "message.delta", threadId, messageId, runId, delta: "Replay" });
  expect(state.messages[threadId]).toEqual([message]);
  expect(state.streaming[messageId]).toBeUndefined();
});

test("the store starts idle and has no workspace until a pod connects", () => {
  const initial = useHelmStore.getInitialState();
  expect(initial.mode).toBe("idle");
  expect(initial.tasks).toEqual([]);
  expect(initial.roles).toEqual([]);
  expect(initial.decisions).toEqual([]);
  expect(initial.runs).toEqual([]);
});

test("an unreachable pod stays offline with an actionable issue, then goes live once it answers", async () => {
  const pod = mockPod();
  pod.setOnline(false);
  try {
    useHelmStore.getState().connect(pod.origin);
    const offline = await waitFor(() => useHelmStore.getState().mode === "offline" && useHelmStore.getState(), "offline");
    expect(offline.issue).toBeTruthy();
    expect(offline.nextRetryAt).toBeGreaterThan(Date.now() - 1);
    expect(offline.tasks).toEqual([]);
    await expect(offline.call("tasks.list", {})).rejects.toThrow("Connect to a Helm pod first");

    pod.setOnline(true);
    useHelmStore.getState().retryNow();
    const live = await waitFor(() => useHelmStore.getState().mode === "live" && useHelmStore.getState(), "live");
    expect(live.issue).toBeUndefined();
    expect(live.roles.map(({ name }) => name)).toEqual(pod.roles.map(({ name }) => name));
    await waitFor(() => useHelmStore.getState().streamOnline, "event stream");
  } finally {
    pod.stop();
  }
});

test("a token-protected pod reports unauthorized without retry loops and connects with the pairing token", async () => {
  const pod = mockPod({ token: "pair-123" });
  try {
    useHelmStore.getState().connect(pod.origin);
    const denied = await waitFor(() => useHelmStore.getState().mode === "offline" && useHelmStore.getState(), "unauthorized");
    expect(denied.issueCode).toBe("unauthorized");
    expect(denied.nextRetryAt).toBeUndefined();

    useHelmStore.getState().connect(pod.origin, "pair-123");
    const live = await waitFor(() => useHelmStore.getState().mode === "live" && useHelmStore.getState(), "live with token");
    expect(live.hasToken).toBe(true);
    await waitFor(() => useHelmStore.getState().streamOnline, "authenticated stream");
  } finally {
    pod.stop();
  }
});

test("quick add creates a working task on the live pod and dispatches it to a task thread", async () => {
  const pod = mockPod({ seedDefaults: true });
  try {
    useHelmStore.getState().connect(pod.origin);
    const live = await waitFor(() => useHelmStore.getState().mode === "live" && useHelmStore.getState(), "live");
    expect(live.tasks).toEqual([]);

    const task = await live.quickAdd("Verify immediate dispatch");
    expect(task.status).toBe("working");
    expect(task.ownerRoleId).toBe(pod.roles.find((role) => role.slug === "orchestrator")?.id);
    expect(useHelmStore.getState().tasks.map(({ id }) => id)).toEqual([task.id]);
    expect(pod.threads).toHaveLength(1);
    expect(pod.threads[0]).toMatchObject({ taskId: task.id, kind: "task_thread" });
    expect(pod.messages[0]?.content).toBe("Verify immediate dispatch");
    expect(useHelmStore.getState().messages[pod.threads[0]!.id]).toHaveLength(1);
    expect(useHelmStore.getState().notices.at(-1)).toContain("dispatched");
  } finally {
    pod.stop();
  }
});

test("agent deletion updates Desktop state while retaining thread history", async () => {
  const pod = mockPod({ seedDefaults: true });
  try {
    useHelmStore.getState().connect(pod.origin);
    const live = await waitFor(() => useHelmStore.getState().mode === "live" && useHelmStore.getState(), "live");
    const task = await live.quickAdd("Existing agent chat");
    const [thread] = pod.threads;
    const agentId = task.ownerRoleId!;
    live.openThread(thread!.id, pod.messages[0]?.id);
    expect(await live.deleteAgent(agentId)).toBe(true);
    const state = useHelmStore.getState();
    expect(state.roles).toEqual(pod.roles);
    expect(state.threadId).toBeUndefined();
    expect(state.messageId).toBeUndefined();
    expect(state.threads).toEqual([thread!]);
    expect(applyEvent(state, { type: "agent.deleted", agentId }).roles).toEqual(state.roles);
  } finally {
    pod.stop();
  }
});

test("disconnect returns to idle and clears the workspace", async () => {
  const pod = mockPod();
  try {
    useHelmStore.getState().connect(pod.origin);
    await waitFor(() => useHelmStore.getState().mode === "live", "live");
    useHelmStore.getState().disconnect();
    const state = useHelmStore.getState();
    expect(state.mode).toBe("idle");
    expect(state.roles).toEqual([]);
    expect(state.streamOnline).toBe(false);
  } finally {
    pod.stop();
  }
});
