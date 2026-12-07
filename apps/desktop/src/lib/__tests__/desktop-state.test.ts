import { expect, test } from "bun:test";
import { newId, nowIso, parseRpcParams, PROTOCOL_VERSION, RpcRequest, type HelmStreamEvent, type ThreadMessage } from "@helm/protocol";
import { applyEvent, useHelmStore } from "../../store/useHelmStore";
import { DemoTransport } from "../demo-transport";
import { matchesDomain, taskSearch } from "../presentation";

test("demo data supports task lookup, PR search, and exact transition rules", async () => {
  const demo = new DemoTransport(() => {});
  try {
    const { task } = await demo.call("tasks.get", { key: "T-138" });
    expect(taskSearch(task, "PR #482")).toBe(true);
    expect(taskSearch(task, "reconnect")).toBe(true);
    expect(taskSearch(task, "PR #481")).toBe(false);
    expect(matchesDomain(task, "hybrid")).toBe(true);
    expect(matchesDomain(task, "ops")).toBe(false);
    await expect(demo.call("tasks.update", { id: task.id, patch: { status: "shipped" } })).rejects.toThrow("status transition");

    const { task: ready } = await demo.call("tasks.update", { id: task.id, patch: { status: "ready" } });
    expect(ready.status).toBe("ready");
    await demo.call("tasks.update", { id: task.id, patch: { status: "shipped" } });
    expect((await demo.call("threads.list", { taskId: task.id, status: "archived" })).items.some((item) => item.kind === "side_chat")).toBe(true);

    const first = await demo.call("tasks.list", { status: ["shipped"], limit: 1 });
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).toBeDefined();
    const second = await demo.call("tasks.list", { status: ["shipped"], limit: 1, cursor: first.nextCursor });
    expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
  } finally {
    demo.dispose();
  }
});

test("demo resolves and revokes allowances, and guards memory versions", async () => {
  const demo = new DemoTransport(() => {});
  try {
    const { items: decisions } = await demo.call("decisions.list", { status: ["pending"] });
    const decision = decisions[0]!;
    const { allowance, decision: resolved } = await demo.call("decisions.resolve", {
      id: decision.id,
      resolution: { kind: "approve_allowance", allowance: { maxUsesPerDay: 2 } },
    });
    expect(resolved.status).toBe("approved_allowance");
    expect(allowance).toMatchObject({ roleId: decision.roleId, toolPattern: decision.actionTool, maxUsesPerDay: 2 });
    await demo.call("allowances.revoke", { id: allowance!.id });
    expect((await demo.call("allowances.list", {})).items.some((item) => item.id === allowance?.id)).toBe(false);

    const { blocks } = await demo.call("memory.blocks.list", { scope: "global" });
    const block = blocks[0]!;
    const result = await demo.call("memory.blocks.update", { id: block.id, content: "# Current brief", expectedVersion: block.version });
    expect(result.block.version).toBe(block.version + 1);
    await expect(demo.call("memory.blocks.update", { id: block.id, content: "old edit", expectedVersion: block.version })).rejects.toThrow("block changed");
  } finally {
    demo.dispose();
  }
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

test("store falls back to demo, dispatches tasks, and replaces demo state on daemon recovery", async () => {
  const local = new DemoTransport(() => {});
  let online = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      if (!online) return new Response("Daemon starting", { status: 503 });
      if (request.method === "GET") {
        if (server.upgrade(request)) return;
        return new Response("Expected WebSocket upgrade", { status: 426 });
      }
      const { id, method, params } = RpcRequest.parse(await request.json());
      return Response.json({ id, ok: true, result: await local.call(method, parseRpcParams(method, params)) });
    },
    websocket: {
      async open(ws) {
        const { podId } = await local.call("system.health", {});
        ws.send(JSON.stringify({ kind: "hello", podId, protocolVersion: PROTOCOL_VERSION, serverVersion: "0.1.0" }));
      },
      message() {},
    },
  });
  const waitFor = async (mode: "demo" | "live") => {
    for (let attempt = 0; attempt < 50; attempt++) {
      if (useHelmStore.getState().mode === mode) return useHelmStore.getState();
      await Bun.sleep(30);
    }
    throw new Error(`Workspace did not switch to ${mode}`);
  };
  try {
    useHelmStore.getState().connect(server.url.origin);
    const demo = await waitFor("demo");
    expect(demo.roles.map(({ name }) => name)).toEqual(["Orchestrator", "Builder", "Support", "BizOps", "Growth"]);
    const task = await demo.quickAdd("Verify immediate dispatch");
    expect(task.status).toBe("working");
    expect(useHelmStore.getState().runs.some((item) => item.taskId === task.id && item.status === "running")).toBe(true);

    online = true;
    useHelmStore.getState().connect(server.url.origin);
    const live = await waitFor("live");
    expect(live.tasks.some((item) => item.id === task.id)).toBe(false);
    expect(live.roles.map(({ id }) => id)).not.toEqual(demo.roles.map(({ id }) => id));
  } finally {
    useHelmStore.getState().stop();
    local.dispose();
    server.stop(true);
  }
});
