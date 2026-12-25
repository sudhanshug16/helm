import { afterEach, expect, test } from "bun:test";
import { newId, nowIso, parseRpcParams, PROTOCOL_VERSION, QuietTimeConfig, RpcMethods, RpcRequest, DaemonSystemMethods, slugifyProjectName, type ClientUpdateRegistration, type DaemonSystemMethod, type DaemonSystemOutput, type HelmStreamEvent, type MeshUpdateStatus, type PeerSyncProgress, type Project, type ProjectId, type RpcMethod, type Task, type Thread, type ThreadMessage, type UpdateClientCommand, helmAgentTemplate, DEFAULT_MAIN_AGENT_ID, type AgentRole } from "@helm/protocol";
import type { ServerWebSocket } from "bun";
import { applyEvent, readActiveProject, useHelmStore, validActiveProject } from "../../store/useHelmStore";
import { emptyPodConfig } from "../pod-config";
import {
  activeProjects, activeSyncs, decisionProjectId, matchesBlockProject, matchesDecisionProject, matchesDomain, matchesFactProject, matchesProject,
  syncedText, syncPillText, syncStatsText, taskSearch,
} from "../presentation";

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
  const roles = seedDefaults ? [{ ...helmAgentTemplate(), id: DEFAULT_MAIN_AGENT_ID, createdAt: nowIso(), updatedAt: nowIso() } as AgentRole] : [];
  const tasks: Task[] = [];
  const projects: Project[] = [];
  const threads: Thread[] = [];
  const messages: ThreadMessage[] = [];
  const calls: string[] = [];
  let online = true;
  let sequence = 0;
  const sockets = new Set<ServerWebSocket<unknown>>();
  let updateStatus: MeshUpdateStatus | undefined;
  let updateHold: Promise<void> | undefined;
  let registration: URLSearchParams | undefined;
  let streamId = crypto.randomUUID();
  let syncStatus: DaemonSystemOutput<"mesh.sync_status"> | undefined;
  const page = <T,>(items: T[]) => ({ items });
  const handlers: Partial<Record<RpcMethod, (params: never) => unknown>> = {
    "system.health": () => ({ ok: true, podId, version: "test", protocolVersion: PROTOCOL_VERSION, uptimeSec: 1 }),
    "tasks.list": ({ status }: { status?: Task["status"][] }) => page(tasks.filter((task) => !status || status.includes(task.status))),
    "agents.list": () => ({ roles }),
    "projects.list": ({ includeArchived }: { includeArchived: boolean }) => ({ projects: projects.filter((p) => includeArchived || !p.archivedAt) }),
    "projects.create": (input: { name: string; color?: string }) => {
      const now = nowIso();
      const project: Project = { id: newId("project"), slug: slugifyProjectName(input.name), name: input.name, description: "",
        color: input.color ?? "#7c8cff", createdAt: now, updatedAt: now };
      projects.push(project);
      return { project };
    },
    "projects.archive": ({ id, archived }: { id: ProjectId; archived: boolean }) => {
      const project = projects.find((p) => p.id === id)!;
      if (archived) project.archivedAt = nowIso(); else delete project.archivedAt;
      return { project };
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
    "memory.matters.list": () => page([]),
    "events.list": () => page([]),
    "tasks.create": (input: { title: string; domain: Task["domain"]; status: Task["status"]; ownerRoleId?: Task["ownerRoleId"]; projectId?: ProjectId }) => {
      const now = nowIso();
      const task: Task = {
        id: newId("task"), key: `T-${tasks.length + 1}`, title: input.title, description: "", status: input.status, domain: input.domain,
        ...(input.projectId && { projectId: input.projectId }),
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
  const emit = (event: HelmStreamEvent) => {
    for (const ws of sockets) ws.send(JSON.stringify({ kind: "event", seq: ++sequence, at: nowIso(), event }));
  };
  const systemHandlers: Partial<Record<DaemonSystemMethod, (params: never) => unknown>> = {
    "mcp.servers.list": () => ({ servers: [] }),
    "board.dispatch": (input: { taskId: Task["id"]; body?: string }) => {
      const task = tasks.find((item) => item.id === input.taskId);
      if (!task) throw new Error("task not found");
      const role = roles.find((item) => item.slug === "orchestrator") ?? roles[0];
      const now = nowIso();
      if (role) {
        task.ownerRoleId = role.id;
        task.status = "working";
        task.updatedAt = now;
        const thread: Thread = {
          id: newId("thread"), roleId: role.id, taskId: task.id, kind: "task_thread", title: task.title,
          status: "active", autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: now, updatedAt: now,
        };
        threads.push(thread);
        const message: ThreadMessage = {
          id: newId("message"), threadId: thread.id, authorType: "owner", authorId: "owner", authorName: "Owner",
          content: input.body ?? task.title, attachments: [], toolCalls: [], createdAt: now,
        };
        messages.push(message);
        emit({ type: "thread.created", thread });
        emit({ type: "message.created", message });
        return {
          task,
          event: {
            id: newId("event"), dedupeKey: `board:${task.id}`, source: "board", connectorId: "conn_00000000000000000000000006",
            actorId: "owner", actorName: "Owner", isOwner: true, channelOrRepo: "global", summary: task.title, payload: {}, receivedAt: now, status: "routed",
          },
          matchedRuleId: newId("rule"),
          action: "wake_role",
          threadId: thread.id,
          runId: newId("run"),
        };
      }
      return {
        task,
        event: {
          id: newId("event"), dedupeKey: `board:${task.id}`, source: "board", connectorId: "conn_00000000000000000000000006",
          actorId: "owner", actorName: "Owner", isOwner: true, channelOrRepo: "global", summary: task.title, payload: {}, receivedAt: now, status: "pending",
        },
      };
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
      if (request.method === "GET" && url.pathname === "/health") {
        return Response.json({ ok: true, service: "helmd", podId: "pod_mock", version: "0.1.0", coreVersion: "0.1.0", protocolVersion: PROTOCOL_VERSION, uptimeSec: 1 });
      }
      if (request.method === "GET" && url.pathname === "/ws/events") {
        registration = url.searchParams;
        if (srv.upgrade(request)) return;
        return new Response("Expected WebSocket upgrade", { status: 426 });
      }
      const body = (await request.json()) as { id: string; method: string; params?: unknown };
      if (body.method === "system.update_status") {
        calls.push(body.method);
        await updateHold;
        return Response.json(updateStatus
          ? { id: body.id, ok: true, result: DaemonSystemMethods["system.update_status"].output.parse(updateStatus) }
          : { id: body.id, ok: false, error: { code: "not_found", message: "unknown method system.update_status" } });
      }
      if (body.method === "mesh.sync_status") {
        calls.push(body.method);
        return Response.json(syncStatus
          ? { id: body.id, ok: true, result: DaemonSystemMethods["mesh.sync_status"].output.parse(syncStatus) }
          : { id: body.id, ok: false, error: { code: "not_found", message: "unknown method mesh.sync_status" } });
      }
      if (Object.hasOwn(DaemonSystemMethods, body.method)) {
        calls.push(body.method);
        const method = body.method as DaemonSystemMethod;
        const handler = systemHandlers[method];
        if (!handler) return Response.json({ id: body.id, ok: false, error: { code: "not_found", message: `unknown method ${method}` } });
        const result = handler(DaemonSystemMethods[method].input.parse(body.params ?? {}) as never);
        return Response.json({ id: body.id, ok: true, result: DaemonSystemMethods[method].output.parse(result) });
      }
      const { id, method, params } = RpcRequest.parse(body);
      calls.push(method);
      const handler = handlers[method as RpcMethod];
      if (!handler) return Response.json({ id, ok: false, error: { code: "not_found", message: `No mock for ${method}` } });
      const result = handler(parseRpcParams(method as RpcMethod, params) as never);
      return Response.json({ id, ok: true, result: RpcMethods[method as RpcMethod].output.parse(result) });
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
        ws.send(JSON.stringify({ kind: "hello", podId, protocolVersion: PROTOCOL_VERSION, serverVersion: "test", streamId }));
      },
      close(ws) { sockets.delete(ws); },
      message(ws) { ws.send(JSON.stringify({ kind: "event", seq: ++sequence, at: nowIso(), event: { type: "heartbeat" } })); },
    },
  });
  return {
    origin: server.url.origin, roles, tasks, projects, threads, messages, calls, handlers, systemHandlers,
    setOnline(value: boolean) { online = value; },
    get registration() { return registration; },
    setUpdateStatus(value: MeshUpdateStatus | undefined) { updateStatus = value; },
    /** Leave `system.update_status` unanswered until the returned function is called (a sleeping paired pod). */
    holdUpdateStatus() {
      const { promise, resolve } = Promise.withResolvers<void>();
      updateHold = promise;
      return () => { updateHold = undefined; resolve(); };
    },
    restartStream() {
      streamId = crypto.randomUUID();
      sequence = 0;
      for (const ws of sockets) ws.close();
    },
    setSyncStatus(value: DaemonSystemOutput<"mesh.sync_status">) { syncStatus = value; },
    emit,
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

// Connections remember pods in the shared config; start each test without paired pods (no auto failover targets).
afterEach(() => { useHelmStore.getState().stop(); useHelmStore.setState({ podConfig: emptyPodConfig(), podMode: "auto" }); });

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
  expect(initial.habits).toEqual([]);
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

    // Dispatch returns over HTTP while the first message arrives on a separate event stream.
    await waitFor(() => useHelmStore.getState().streamOnline, "dispatch stream");
    const task = await live.quickAdd("Verify immediate dispatch");
    expect(task.status).toBe("working");
    expect(task.ownerRoleId).toBe(DEFAULT_MAIN_AGENT_ID);
    expect(useHelmStore.getState().tasks.map(({ id }) => id)).toEqual([task.id]);
    expect(pod.threads).toHaveLength(1);
    expect(pod.threads[0]).toMatchObject({ taskId: task.id, kind: "task_thread" });
    expect(pod.messages[0]?.content).toBe("Verify immediate dispatch");
    const received = await waitFor(() => useHelmStore.getState().messages[pod.threads[0]!.id], "dispatched message");
    expect(received).toHaveLength(1);
    expect(received[0]?.id).toBe(pod.messages[0]!.id);
    expect(useHelmStore.getState().notices.at(-1)).toContain("dispatched");
  } finally {
    pod.stop();
  }
});

test("streamed text is merged into few store updates, stays ordered against tool calls and never outlives the connection", async () => {
  const pod = mockPod();
  let updates = 0;
  let unsubscribe = () => {};
  try {
    useHelmStore.getState().connect(pod.origin);
    await waitFor(() => useHelmStore.getState().mode === "live" && useHelmStore.getState().streamOnline, "live stream");
    const [threadId, runId, messageId] = [newId("thread"), newId("run"), newId("message")];
    const delta = (text: string) => pod.emit({ type: "message.delta", threadId, runId, messageId, delta: text });
    const stream = () => useHelmStore.getState().streaming[messageId];

    unsubscribe = useHelmStore.subscribe((state, before) => { if (state.streaming !== before.streaming) updates++; });
    const words = Array.from({ length: 100 }, (_, i) => `w${i} `);
    for (const word of words) delta(word);
    await waitFor(() => stream()?.text === words.join(""), "merged text");
    expect(updates).toBeLessThan(20);

    // A tool call applies the text that preceded it first, so the reply keeps its order.
    delta("before tool");
    pod.emit({ type: "message.tool_call", threadId, runId, messageId, toolCall: { id: "call_1", tool: "shell", input: {}, status: "running" } as never });
    await waitFor(() => Object.keys(stream()?.toolCalls ?? {}).length === 1, "tool call");
    expect(stream()!.text).toBe(`${words.join("")}before tool`);

    delta("late");
    await Bun.sleep(5);
    useHelmStore.getState().disconnect();
    await Bun.sleep(150);
    expect(useHelmStore.getState().streaming).toEqual({});
  } finally {
    unsubscribe();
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

const progress = (overrides: Partial<PeerSyncProgress> = {}): PeerSyncProgress => ({
  peerUrl: "http://100.75.158.99:4242", peerPodId: newId("pod"), peerName: "jalebi", phase: "pulling",
  pulledOps: 1420, appliedOps: 1420, pushedOps: 0, totalRemoteOps: 2800, totalPushOps: 0, percent: 50.7,
  opsPerSec: 480, etaSec: 3, startedAt: nowIso(), updatedAt: nowIso(), ...overrides,
});

test("mesh.sync.progress events update per-peer sync state and ignore stale frames", () => {
  let state = useHelmStore.getInitialState();
  const receive = (event: HelmStreamEvent) => { state = { ...state, ...applyEvent(state, event) }; };
  expect(state.syncProgress).toEqual({});

  const first = progress({ pulledOps: 500, appliedOps: 500, percent: 17.8, updatedAt: "2026-12-08T10:00:01.000Z" });
  receive({ type: "mesh.sync.progress", progress: first });
  expect(state.syncProgress[first.peerUrl]).toEqual(first);
  expect(activeSyncs(state.syncProgress)).toEqual([first]);

  const second = progress({ updatedAt: "2026-12-08T10:00:02.000Z" });
  receive({ type: "mesh.sync.progress", progress: second });
  expect(state.syncProgress[first.peerUrl]?.pulledOps).toBe(1420);
  // A replayed older frame does not roll progress back.
  receive({ type: "mesh.sync.progress", progress: first });
  expect(state.syncProgress[first.peerUrl]?.pulledOps).toBe(1420);

  // A second peer is tracked independently.
  const other = progress({ peerUrl: "http://100.64.0.9:4242", peerName: "laptop", phase: "pushing", pushedOps: 10, totalPushOps: 40 });
  receive({ type: "mesh.sync.progress", progress: other });
  expect(Object.keys(state.syncProgress)).toHaveLength(2);

  const done = progress({ phase: "idle", pulledOps: 2800, appliedOps: 2800, percent: 100, etaSec: 0, updatedAt: "2026-12-08T10:00:06.000Z",
    lastSyncedAt: "2026-12-08T10:00:06.000Z" });
  receive({ type: "mesh.sync.progress", progress: done });
  expect(activeSyncs(state.syncProgress).map((p) => p.peerName)).toEqual(["laptop"]);
});

test("sync progress copy reads like the sidebar pill and pod rows", () => {
  const live = progress();
  expect(syncPillText(live)).toBe("Syncing from jalebi · 1,420 / 2,800 ops · 50%");
  expect(syncStatsText(live)).toBe("Pulling 1,420 / 2,800 ops · 480 ops/s · ~3s left");
  expect(syncStatsText(progress({ phase: "pushing", pushedOps: 200, totalPushOps: 600, etaSec: 90 }))).toBe("Pushing 200 / 600 ops · 480 ops/s · ~2m left");
  expect(syncPillText(progress({ phase: "connecting", percent: undefined }))).toBe("Connecting to jalebi…");
  const now = Date.parse("2026-12-08T10:00:18.000Z");
  expect(syncedText(progress({ phase: "idle", pulledOps: 2800, appliedOps: 2800, lastSyncedAt: "2026-12-08T10:00:06.000Z" }), now)).toBe("Synced · 2,800 ops · 12s ago");
  expect(syncedText(progress({ phase: "idle", pulledOps: 0, appliedOps: 0, lastSyncedAt: "2026-12-08T10:00:17.000Z" }), now)).toBe("Synced · up to date · just now");
});

test("connecting hydrates sync progress from mesh.sync_status, then streams live updates and refreshes on completion", async () => {
  const pod = mockPod();
  const peerUrl = "http://100.75.158.99:4242";
  pod.setSyncStatus({ active: true, overallPercent: 10, peers: [progress({ peerUrl, pulledOps: 280, appliedOps: 280, percent: 10, updatedAt: "2026-12-08T10:00:00.000Z" })] });
  try {
    useHelmStore.getState().connect(pod.origin);
    const live = await waitFor(() => useHelmStore.getState().mode === "live" && useHelmStore.getState(), "live");
    expect(pod.calls).toContain("mesh.sync_status");
    expect(live.syncProgress[peerUrl]?.pulledOps).toBe(280);
    await waitFor(() => useHelmStore.getState().streamOnline, "event stream");

    pod.emit({ type: "mesh.sync.progress", progress: progress({ peerUrl, pulledOps: 1420, updatedAt: "2026-12-08T10:00:03.000Z" }) });
    await waitFor(() => useHelmStore.getState().syncProgress[peerUrl]?.pulledOps === 1420, "live progress");

    // Ops applied by a backfill do not stream as task events: the store reloads once the sync lands.
    const listed = pod.calls.filter((call) => call === "tasks.list").length;
    pod.tasks.push({ id: newId("task"), key: "T-99", title: "Synced from jalebi", description: "", status: "working", domain: "engineering",
      priority: "normal", assigneeRoleIds: [], labels: [], createdBy: "owner", createdAt: nowIso(), updatedAt: nowIso() });
    pod.emit({ type: "mesh.sync.progress", progress: progress({ peerUrl, phase: "idle", pulledOps: 2800, appliedOps: 2800, percent: 100,
      updatedAt: "2026-12-08T10:00:06.000Z", lastSyncedAt: "2026-12-08T10:00:06.000Z" }) });
    await waitFor(() => useHelmStore.getState().syncProgress[peerUrl]?.phase === "idle", "idle progress");
    await waitFor(() => pod.calls.filter((call) => call === "tasks.list").length > listed && useHelmStore.getState().tasks.some((task) => task.key === "T-99"), "refresh after sync");
    expect(activeSyncs(useHelmStore.getState().syncProgress)).toEqual([]);
  } finally {
    pod.stop();
  }
});

test("pods without mesh.sync_status still connect with empty sync progress", async () => {
  const pod = mockPod();
  try {
    useHelmStore.getState().connect(pod.origin);
    const live = await waitFor(() => useHelmStore.getState().mode === "live" && useHelmStore.getState(), "live");
    expect(live.syncProgress).toEqual({});
  } finally {
    pod.stop();
  }
});

test("Desktop hydrates mesh update status, registers its native version, and merges pod progress", async () => {
  const pod = mockPod();
  const client: ClientUpdateRegistration = {
    clientId: "thin-desktop", clientKind: "desktop", version: "0.1.0", platform: "linux-x64", canSelfUpdate: true,
  };
  const entry = {
    podId: "pod_local", podName: "Local pod", baseUrl: pod.origin, daemonVersion: "0.1.0", desktopInstalled: false,
    updateAvailable: true, phase: "available" as const,
  };
  const initial = { repo: "test/helm", latestVersion: "0.2.0", autoUpdate: false, pods: [entry], clients: [] };
  pod.setUpdateStatus(initial);
  try {
    useHelmStore.getState().connect(pod.origin, undefined, { describe: async () => client, install: async () => {} });
    const status = await waitFor(() => useHelmStore.getState().updateStatus, "update status");
    expect(pod.calls).toContain("system.update_status");
    expect(status).toMatchObject(initial);
    await waitFor(() => useHelmStore.getState().streamOnline, "event stream");
    expect(pod.registration?.get("clientId")).toBe(client.clientId);
    expect(pod.registration?.get("clientKind")).toBe("desktop");
    expect(pod.registration?.get("clientVersion")).toBe("0.1.0");
    expect(pod.registration?.get("clientPlatform")).toBe("linux-x64");
    expect(pod.registration?.get("canSelfUpdate")).toBe("true");
    pod.emit({ type: "system.update.status", status: { ...entry, phase: "downloading", progressPercent: 52 } });
    await waitFor(() => useHelmStore.getState().updateStatus?.pods[0]?.progressPercent === 52, "update progress");
    pod.emit({ type: "system.update.status", status: { ...initial, autoUpdate: true } });
    await waitFor(() => useHelmStore.getState().updateStatus?.autoUpdate, "synced update settings");
  } finally {
    pod.stop();
  }
});

/* ---------------- a slow system.update_status (one paired pod asleep) ---------------- */

const updatePod = (extra: Partial<MeshUpdateStatus["pods"][number]> = {}): MeshUpdateStatus["pods"][number] => ({
  podId: "pod_local", podName: "Local pod", baseUrl: "http://127.0.0.1:1", daemonVersion: "0.1.0", desktopInstalled: false,
  updateAvailable: true, phase: "available", ...extra,
});
const meshStatus = (latestVersion: string): MeshUpdateStatus => ({ repo: "test/helm", latestVersion, autoUpdate: false, pods: [updatePod()], clients: [] });
const liveState = () => waitFor(() => useHelmStore.getState().mode === "live" && useHelmStore.getState().streamOnline && useHelmStore.getState(), "live");
const updateReplyHandled = () => waitFor(() => !useHelmStore.getState().updateStatusWait, "update status reply handled");

test("a slow update status does not delay going live; pod events during the wait are replayed onto the reply", async () => {
  const pod = mockPod();
  pod.setUpdateStatus(meshStatus("0.2.0"));
  const release = pod.holdUpdateStatus();
  try {
    useHelmStore.getState().connect(pod.origin);
    const live = await liveState();
    expect(pod.calls).toContain("system.update_status");
    expect(live.updateStatus).toBeNull();
    expect(live.issue).toBeUndefined();

    pod.emit({ type: "system.update.status", status: updatePod({ phase: "downloading", progressPercent: 10 }) });
    pod.emit({ type: "system.update.status", status: updatePod({ phase: "downloading", progressPercent: 52 }) });
    await waitFor(() => useHelmStore.getState().updateStatusWait?.pods.length === 2, "held pod events");
    expect(useHelmStore.getState().updateStatus).toBeNull();

    release();
    const status = await waitFor(() => useHelmStore.getState().updateStatus ?? undefined, "update status");
    expect(status.latestVersion).toBe("0.2.0");
    expect(status.pods).toEqual([updatePod({ phase: "downloading", progressPercent: 52 })]);
    expect(useHelmStore.getState().updateStatusWait).toBeUndefined();
  } finally {
    release();
    pod.stop();
  }
});

test("a failed update status leaves the pod live, without an issue, and keeps the status it had", async () => {
  const pod = mockPod();
  const release = pod.holdUpdateStatus();
  try {
    useHelmStore.getState().connect(pod.origin);
    await liveState();
    release();
    await updateReplyHandled();
    expect(useHelmStore.getState()).toMatchObject({ mode: "live", updateStatus: null });
    expect(useHelmStore.getState().issue).toBeUndefined();

    pod.setUpdateStatus(meshStatus("0.2.0"));
    await useHelmStore.getState().refreshLive();
    await waitFor(() => useHelmStore.getState().updateStatus, "update status");
    pod.setUpdateStatus(undefined);
    await useHelmStore.getState().refreshLive();
    await updateReplyHandled();
    expect(useHelmStore.getState()).toMatchObject({ mode: "live", updateStatus: { latestVersion: "0.2.0" } });
    expect(useHelmStore.getState().issue).toBeUndefined();
  } finally {
    release();
    pod.stop();
  }
});

test("a manual update check or a full summary event that lands first wins over the slow reply", async () => {
  const pod = mockPod();
  pod.setUpdateStatus(meshStatus("0.2.0"));
  pod.systemHandlers["system.update_check"] = () => meshStatus("0.3.0");
  let release = pod.holdUpdateStatus();
  try {
    useHelmStore.getState().connect(pod.origin);
    const live = await liveState();
    // What Settings → Updates → "Check now" does.
    useHelmStore.setState({ updateStatus: await live.callSystem("system.update_check", {}) });
    pod.emit({ type: "system.update.status", status: updatePod({ phase: "downloading", progressPercent: 5 }) });
    await waitFor(() => useHelmStore.getState().updateStatus?.pods[0]?.progressPercent === 5, "progress after the check");
    release();
    await updateReplyHandled();
    expect(useHelmStore.getState().updateStatus).toMatchObject({ latestVersion: "0.3.0", pods: [{ progressPercent: 5 }] });

    release = pod.holdUpdateStatus();
    await useHelmStore.getState().refreshLive();
    expect(useHelmStore.getState().updateStatusWait).toBeDefined();
    pod.emit({ type: "system.update.status", status: meshStatus("0.4.0") });
    await waitFor(() => useHelmStore.getState().updateStatus?.latestVersion === "0.4.0", "full summary");
    release();
    await Bun.sleep(100);
    expect(useHelmStore.getState().updateStatus?.latestVersion).toBe("0.4.0");
  } finally {
    release();
    pod.stop();
  }
});

test("a reconnect keeps the previous update status and streams live events while the new one is pending", async () => {
  const pod = mockPod();
  pod.setUpdateStatus(meshStatus("0.2.0"));
  let release = () => {};
  try {
    useHelmStore.getState().connect(pod.origin);
    await liveState();
    await waitFor(() => useHelmStore.getState().updateStatus, "update status");

    release = pod.holdUpdateStatus();
    pod.setUpdateStatus(meshStatus("0.3.0"));
    const asked = pod.calls.filter((call) => call === "system.update_status").length;
    pod.restartStream();
    await waitFor(() => pod.calls.filter((call) => call === "system.update_status").length > asked, "refresh after reconnect");
    const messageId = newId("message");
    pod.emit({ type: "message.delta", threadId: newId("thread"), runId: newId("run"), messageId, delta: "Still streaming" });
    pod.emit({ type: "system.update.status", status: updatePod({ phase: "downloading", progressPercent: 52 }) });
    await waitFor(() => useHelmStore.getState().streaming[messageId]?.text === "Still streaming", "streamed text");
    await waitFor(() => useHelmStore.getState().updateStatus?.pods[0]?.progressPercent === 52, "progress on the previous status");
    expect(useHelmStore.getState().updateStatus?.latestVersion).toBe("0.2.0");

    release();
    await waitFor(() => useHelmStore.getState().updateStatus?.latestVersion === "0.3.0", "new update status");
    expect(useHelmStore.getState().updateStatus?.pods[0]?.progressPercent).toBe(52);
  } finally {
    release();
    pod.stop();
  }
});

test("an update status reply from the previous pod is dropped after switching pods", async () => {
  const [first, second] = [mockPod(), mockPod()];
  first.setUpdateStatus(meshStatus("0.2.0"));
  second.setUpdateStatus(meshStatus("0.3.0"));
  const releases = [first.holdUpdateStatus(), second.holdUpdateStatus()] as const;
  try {
    useHelmStore.getState().connect(first.origin);
    await liveState();
    useHelmStore.getState().connect(second.origin);
    await waitFor(() => useHelmStore.getState().origin === second.origin && useHelmStore.getState().mode === "live", "second pod live");
    releases[0]();
    await Bun.sleep(100);
    expect(useHelmStore.getState().updateStatus).toBeNull();
    releases[1]();
    const status = await waitFor(() => useHelmStore.getState().updateStatus ?? undefined, "second pod's status");
    expect(status.latestVersion).toBe("0.3.0");
  } finally {
    releases.forEach((release) => release());
    first.stop();
    second.stop();
  }
});

test("Desktop ignores commands for other clients and deduplicates command IDs across a daemon restart", async () => {
  const pod = mockPod();
  const client: ClientUpdateRegistration = {
    clientId: "thin-client", clientKind: "desktop", version: "0.1.0", platform: "linux-x64", canSelfUpdate: true,
  };
  const command: UpdateClientCommand = {
    commandId: "update-one", targetVersion: "0.2.0", releaseTag: "v0.2.0",
    releaseUrl: "https://github.com/test/helm/releases/tag/v0.2.0",
    sha256SumsUrl: "https://github.com/test/helm/releases/download/v0.2.0/SHA256SUMS.txt",
    assets: [{
      platform: "linux-x64", name: "Helm_0.2.0_amd64.AppImage",
      url: "https://github.com/test/helm/releases/download/v0.2.0/Helm_0.2.0_amd64.AppImage",
    }],
    targetClientIds: [client.clientId], reason: "manual",
  };
  const installs: string[] = [];
  const status = { repo: "test/helm", latestVersion: "0.2.0", autoUpdate: false, pods: [], clients: [] };
  pod.setUpdateStatus(status);
  try {
    useHelmStore.getState().connect(pod.origin, undefined, {
      describe: async () => client,
      async install({ commandId }) { installs.push(commandId); },
    });
    await waitFor(() => useHelmStore.getState().streamOnline && useHelmStore.getState().mode === "live", "event stream");
    pod.emit({ type: "system.update.client_command", command: { ...command, commandId: "other-client", targetClientIds: ["someone-else"] } });
    pod.emit({ type: "system.update.client_command", command });
    await waitFor(() => installs.length && !useHelmStore.getState().clientUpdating, "native updater");
    for (let i = 0; i < 10; i++) pod.emit({ type: "heartbeat" });
    pod.restartStream();
    await waitFor(() => !useHelmStore.getState().streamOnline, "stream closing");
    await waitFor(() => useHelmStore.getState().streamOnline, "stream reopening");
    pod.emit({ type: "system.update.client_command", command });
    pod.emit({ type: "system.update.client_command", command: { ...command, commandId: "update-two" } });
    await waitFor(() => installs.length >= 2, "a new command after restart");
    expect(installs).toEqual(["update-one", "update-two"]);
  } finally {
    pod.stop();
  }
});

/* ------------------------------- projects ------------------------------- */

const at = "2026-12-08T10:00:00.000Z";
const projectOf = (name: string, extra: Partial<Project> = {}): Project => ({
  id: newId("project"), slug: slugifyProjectName(name), name, description: "", color: "#7c8cff", createdAt: at, updatedAt: at, ...extra,
});
const taskOf = (title: string, projectId?: ProjectId): Task => ({
  id: newId("task"), key: "T-1", title, description: "", status: "working", domain: "engineering", priority: "normal",
  assigneeRoleIds: [], labels: [], createdBy: "owner", createdAt: at, updatedAt: at, ...(projectId && { projectId }),
});

test("project filters: All shows everything, a project shows its items (decisions via their task too)", () => {
  const core = projectOf("Core");
  const support = projectOf("Support");
  const inCore = taskOf("core work", core.id);
  const global = taskOf("global work");
  expect([inCore, global].filter((task) => matchesProject(task.projectId, null))).toHaveLength(2);
  expect([inCore, global].filter((task) => matchesProject(task.projectId, core.id))).toEqual([inCore]);

  const decision = (extra: Partial<import("@helm/protocol").DecisionRequest>) => ({
    id: newId("decision"), roleId: newId("agent"), requesterType: "agent" as const, requesterName: "b", actionTool: "x", actionTarget: "",
    actionDigest: "abcdef0123", riskClass: "read" as const, summary: "s", previewPayload: {}, urgentBypass: false, status: "pending" as const,
    createdAt: at, ...extra,
  });
  const viaTask = decision({ taskId: inCore.id });
  const explicit = decision({ projectId: support.id });
  const standalone = decision({});
  const tasks = [inCore, global];
  expect([viaTask, explicit, standalone].filter((d) => matchesDecisionProject(d, tasks, core.id))).toEqual([viaTask]);
  expect([viaTask, explicit, standalone].filter((d) => matchesDecisionProject(d, tasks, support.id))).toEqual([explicit]);
  expect([viaTask, explicit, standalone].filter((d) => matchesDecisionProject(d, tasks, null))).toHaveLength(3);
  expect(decisionProjectId(viaTask, tasks)).toBe(core.id);
  expect(decisionProjectId(standalone, tasks)).toBeUndefined();

  const block = (scope: "global" | "project" | "role", scopeId: string) => ({
    id: newId("block"), scope, scopeId, label: scope, content: "", version: 0, updatedBy: "owner", updatedAt: at,
  });
  const blocks = [block("global", "global"), block("project", core.id), block("project", support.id), block("role", newId("agent"))];
  expect(blocks.filter((b) => matchesBlockProject(b, core.id)).map((b) => b.scopeId)).toEqual([blocks[0]!.scopeId, core.id, blocks[3]!.scopeId]);
  expect(blocks.filter((b) => matchesBlockProject(b, null))).toHaveLength(4);

  const fact = (scopeProjectId?: ProjectId) => ({
    id: newId("memory"), entity: "e", predicate: "p", object: "o", factType: "entity" as const, confidence: 1, provenanceMessageIds: [],
    validFrom: at, ingestedAt: at, ...(scopeProjectId && { scopeProjectId }),
  });
  const facts = [fact(), fact(core.id), fact(support.id)];
  expect(facts.filter((f) => matchesFactProject(f, core.id))).toHaveLength(2);
  expect(facts.filter((f) => matchesFactProject(f, core.id, true))).toHaveLength(3);
  expect(activeProjects([support, projectOf("Archived", { archivedAt: at }), core]).map((p) => p.name)).toEqual(["Core", "Support"]);
});

test("project stream events upsert projects and archiving the active project falls back to All", () => {
  const core = projectOf("Core");
  const state = { ...useHelmStore.getState(), projects: [], activeProjectId: core.id };
  const created = applyEvent(state, { type: "project.created", project: core });
  expect(created.projects).toEqual([core]);
  expect(created.activeProjectId).toBeUndefined();
  const renamed = applyEvent({ ...state, projects: [core] }, { type: "project.updated", project: { ...core, name: "Core Platform" } });
  expect(renamed.projects?.[0]?.name).toBe("Core Platform");
  const archived = applyEvent({ ...state, projects: [core] }, { type: "project.archived", project: { ...core, archivedAt: at } });
  expect(archived.activeProjectId).toBeNull();
  expect(validActiveProject([core], core.id)).toBe(core.id);
  expect(validActiveProject([{ ...core, archivedAt: at }], core.id)).toBeNull();
  expect(validActiveProject([], core.id)).toBeNull();
});

test("projects hydrate on connect; creating, switching (persisted) and Quick Add pre-fill the active project", async () => {
  const pod = mockPod({ seedDefaults: true });
  const growth = projectOf("Growth");
  pod.projects.push(growth, projectOf("Old", { archivedAt: at }));
  try {
    localStorage.removeItem("helm.projectId");
    useHelmStore.setState({ activeProjectId: null });
    useHelmStore.getState().connect(pod.origin);
    const live = await waitFor(() => useHelmStore.getState().mode === "live" && useHelmStore.getState(), "live");
    expect(live.projects.map((p) => p.name).sort()).toEqual(["Growth", "Old"]);
    expect(live.activeProjectId).toBeNull();

    // Global by default.
    const global = await live.quickAdd("Global task");
    expect(global.projectId).toBeUndefined();

    const core = await useHelmStore.getState().createProject({ name: "Core" });
    expect(useHelmStore.getState().projects.some((p) => p.id === core.id)).toBe(true);
    useHelmStore.getState().setActiveProject(core.id);
    expect(useHelmStore.getState().activeProjectId).toBe(core.id);
    expect(readActiveProject()).toBe(core.id);

    const scoped = await useHelmStore.getState().quickAdd("Core task");
    expect(scoped.projectId).toBe(core.id);
    const retargeted = await useHelmStore.getState().quickAdd("Growth task", { projectId: growth.id });
    expect(retargeted.projectId).toBe(growth.id);
    const forcedGlobal = await useHelmStore.getState().quickAdd("Back to global", { projectId: null });
    expect(forcedGlobal.projectId).toBeUndefined();
    const visible = useHelmStore.getState().tasks.filter((task) => matchesProject(task.projectId, useHelmStore.getState().activeProjectId));
    expect(visible.map((task) => task.title)).toEqual(["Core task"]);

    // Archiving the active project returns every view to All projects.
    await useHelmStore.getState().archiveProject(core.id);
    expect(useHelmStore.getState().activeProjectId).toBeNull();
    expect(readActiveProject()).toBeNull();
    useHelmStore.getState().setActiveProject(null);
  } finally {
    pod.stop();
  }
});

test("a persisted project that the pod does not know resets to All projects on hydrate", async () => {
  const pod = mockPod();
  try {
    const ghost = newId("project");
    useHelmStore.getState().setActiveProject(ghost);
    expect(readActiveProject()).toBe(ghost);
    useHelmStore.getState().connect(pod.origin);
    const live = await waitFor(() => useHelmStore.getState().mode === "live" && useHelmStore.getState(), "live");
    expect(live.activeProjectId).toBeNull();
  } finally {
    useHelmStore.getState().setActiveProject(null);
    pod.stop();
  }
});
