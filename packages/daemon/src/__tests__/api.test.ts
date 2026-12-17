import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PROTOCOL_VERSION, RpcMethods, RpcResponse, helmAgentTemplate } from "@helm/protocol";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig } from "../config";
import { cleanupDirs, OWNER_TOKEN, openStream, startDaemon, type TestDaemon } from "./helpers";

const HELM_ROLE = helmAgentTemplate();

let t: TestDaemon;

beforeAll(async () => {
  t = await startDaemon({ script: [{ text: "Hello from the builder agent!" }] });
});
afterAll(async () => {
  await t.stop();
  cleanupDirs();
});

describe("health + canonical RPC", () => {
  test("GET /health and /api/health report pod, version, runs, browser, peers", async () => {
    for (const path of ["/health", "/api/health"]) {
      const res = await fetch(`${t.url}${path}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, any>;
      expect(body.ok).toBe(true);
      expect(body.service).toBe("helmd");
      expect(body.podId).toBe(t.daemon.core.podId);
      expect(body.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(typeof body.activeRuns).toBe("number");
      expect(body.browser.capabilities).toEqual([]);
      expect(body.mode).toBe("standalone");
      expect(body.anchorPodId).toBe(t.daemon.core.podId);
    }
  });

  test("POST /api/rpc speaks the protocol envelope (desktop HelmClient contract)", async () => {
    const health = RpcMethods["system.health"].output.parse(await t.rpc("system.health", {}));
    expect(health.protocolVersion).toBe(PROTOCOL_VERSION);
    const { task } = await t.rpc("tasks.create", { title: "Wire up helmd" });
    expect(task.key).toBe("T-1");
    const list = RpcMethods["tasks.list"].output.parse(await t.rpc("tasks.list", {}));
    expect(list.items.map((x) => x.id)).toContain(task.id);
    const { body } = await t.rpcRaw("nope.method", {});
    expect(RpcResponse.parse(body)).toMatchObject({ ok: false, error: { code: "not_found" } });
    const bad = await t.rpcRaw("tasks.create", { title: "" });
    expect(bad.body.error.code).toBe("bad_request");
  });

  test("daemon-level RPC: tools.list exposes the canonical surface", async () => {
    const { tools } = await t.rpc("tools.list");
    const names = tools.map((x: { name: string }) => x.name);
    for (const n of ["helm_task_create", "helm_thread_read", "helm_handoff", "memory_search", "memory_remember", "helm_browser_action", "mcp_call", "cli_run"]) {
      expect(names).toContain(n);
    }
    // Click-to-approve decision tools are retired (high-impact calls ask in chat).
    for (const n of ["helm_decision_list", "helm_decision_request", "helm_decision_resolve"]) expect(names).not.toContain(n);
    // Sub-agents are threads of the one Helm agent: no role-cloning / agent-messaging tools.
    for (const n of ["helm_agent_create", "helm_agent_message", "helm_agent_list"]) expect(names).not.toContain(n);
    // Apps & Automations: the retired "macro" naming has no tools, aliases or descriptions left.
    for (const n of ["list", "get", "save", "run", "render", "runs", "delete", "publish"]) expect(names).toContain(`helm_automation_${n}`);
    expect(JSON.stringify(tools)).not.toMatch(/macro/i);
  });

  test("remote clients need the bearer token; loopback no-auth can be disabled", async () => {
    const locked = await startDaemon({ config: { allowLoopbackNoAuth: false } });
    try {
      const anon = await locked.rpcRaw("system.health", {});
      expect(anon.status).toBe(401);
      const authed = await locked.rpcRaw("system.health", {}, { authorization: `Bearer ${OWNER_TOKEN}` });
      expect(authed.body.ok).toBe(true);
      const wrong = await locked.rpcRaw("system.health", {}, { authorization: "Bearer nope" });
      expect(wrong.status).toBe(401);
      // Public health omits pod internals.
      const h = (await (await fetch(`${locked.url}/health`)).json()) as Record<string, unknown>;
      expect(h.ok).toBe(true);
      expect(h.peers).toBeUndefined();
    } finally {
      await locked.stop();
    }
  });

  test("foreign browser origins are rejected (CORS + WS upgrade)", async () => {
    const pre = await fetch(`${t.url}/api/rpc`, { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "POST" } });
    expect(pre.status).toBe(403);
    const ok = await fetch(`${t.url}/api/rpc`, { method: "OPTIONS", headers: { origin: "tauri://localhost", "access-control-request-method": "POST" } });
    expect(ok.status).toBe(204);
    expect(ok.headers.get("access-control-allow-origin")).toBe("tauri://localhost");
    const ws = await fetch(`${t.url}/ws/events`, { headers: { origin: "https://evil.example", upgrade: "websocket", connection: "Upgrade" } });
    expect(ws.status).toBe(403);
  });

  test("configured browser origins can use owner credentials and still require them", async () => {
    const origin = "https://desktop.example.test";
    const locked = await startDaemon({ config: { allowedOrigins: [origin] } });
    try {
      const preflight = await fetch(`${locked.url}/api/rpc`, { method: "OPTIONS", headers: { origin } });
      expect(preflight.status).toBe(204);
      expect((await locked.rpcRaw("system.health", {}, { origin })).status).toBe(401);
      const withToken = await locked.rpcRaw("system.health", {}, { origin, authorization: `Bearer ${OWNER_TOKEN}` });
      expect(withToken.body.ok).toBe(true);
    } finally {
      await locked.stop();
    }
  });

  test("existing pairing credentials retain their values when mesh credentials are added", () => {
    const dataDir = t.daemon.config.dataDir;
    const options = { dataDir };
    const pairing = { ownerToken: OWNER_TOKEN, chromeToken: "existing-pairing-token" };
    writeFileSync(join(dataDir, "credentials.json"), JSON.stringify(pairing), { mode: 0o600 });
    const config = resolveConfig(options, {});
    expect(config).toMatchObject(pairing);
    expect(config.meshToken).toBeTruthy();
    expect(config.meshToken).not.toBe(config.ownerToken);
    expect(resolveConfig(options, {}).meshToken).toBe(config.meshToken);
  });

  test("agent CLI runs are not mechanically gated: even a force-push runs (the agent checks in via chat per habits)", async () => {
    const { role } = t.daemon.core.upsertRole({ role: { ...HELM_ROLE, slug: "cli-builder" } });
    const result = await t.rpc("tools.call", { name: "cli_run", arguments: { cli: "git", args: ["--version"] }, asRole: role.id });
    expect(result).toMatchObject({ status: "ok", output: { exitCode: 0 } });
    const dir = mkdtempSync(join(tmpdir(), "helm-cli-push-"));
    // Runs git for real (no remote configured → git's own error), proving the call was not intercepted.
    const push = await t.rpc("tools.call", { name: "cli_run", arguments: { cli: "git", args: ["push", "--force", "origin", "feat/x"], cwd: dir }, asRole: role.id });
    expect(push.status).not.toBe("needs_confirmation");
    expect(push.confirmation).toBeUndefined();
    expect(JSON.stringify(push)).not.toContain("needs_chat_confirmation");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("live event stream", () => {
  test("/ws/events: hello → subscribe → sequenced events, replay from sinceSeq, rpc frames", async () => {
    const s = await openStream(t.url);
    const hello = await s.waitFor((f) => f.kind === "hello");
    expect(hello).toMatchObject({ kind: "hello", podId: t.daemon.core.podId, protocolVersion: PROTOCOL_VERSION });
    s.send({ kind: "subscribe", topics: [] });
    await Bun.sleep(20);
    const { task } = await t.rpc("tasks.create", { title: "Stream me" });
    const ev = await s.waitEvent("task.created", (e) => e.task.id === task.id);
    expect(ev.task.title).toBe("Stream me");
    const frame = s.frames.find((f) => f.kind === "event" && f.event.type === "task.created" && f.event.task.id === task.id);
    const seq = (frame as { seq: number }).seq;
    expect(seq).toBeGreaterThan(0);

    // RPC over the socket.
    s.send({ kind: "rpc", request: { id: "ws-1", method: "tasks.get", params: { id: task.id } } });
    const rr = await s.waitFor((f) => f.kind === "rpc_result" && f.response.id === "ws-1");
    expect((rr as any).response.ok).toBe(true);
    s.close();

    // Reconnect with sinceSeq replays what was missed, filtered by topic.
    await t.rpc("tasks.create", { title: "Missed while offline" });
    const s2 = await openStream(t.url);
    await s2.waitFor((f) => f.kind === "hello");
    s2.send({ kind: "subscribe", topics: ["task"], sinceSeq: seq });
    const missed = await s2.waitEvent("task.created", (e) => e.task.title === "Missed while offline");
    expect(missed.task.title).toBe("Missed while offline");
    expect(s2.frames.some((f) => f.kind === "event" && f.event.type === "task.created" && f.event.task.id === task.id)).toBe(false);
    s2.close();
  });

  test("mobile /ws accepts a bearer-authenticated upgrade; streamed agent deltas finalize under the same message id", async () => {
    t.daemon.core.upsertRole({ role: HELM_ROLE });
    const s = await openStream(t.url, "/ws", { Authorization: `Bearer ${OWNER_TOKEN}` });
    await s.waitFor((f) => f.kind === "hello");
    s.send({ kind: "subscribe", topics: ["task", "decision", "memory", "thread", "message", "run", "pod"] });
    await Bun.sleep(20);
    const { runId, threadId } = await t.rpc("run.dispatch", { agent: "builder", content: "Say hello" });
    const created = await s.waitEvent("message.created", (e) => e.message.runId === runId && e.message.authorType === "agent");
    const deltas = s.frames.filter((f) => f.kind === "event" && f.event.type === "message.delta" && f.event.runId === runId) as any[];
    expect(deltas.length).toBeGreaterThan(0);
    expect(new Set(deltas.map((d) => d.event.messageId))).toEqual(new Set([created.message.id]));
    expect(deltas.map((d) => d.event.delta).join("")).toBe("Hello from the builder agent!");
    expect(created.message.threadId).toBe(threadId);
    const finished = await s.waitEvent("run.finished", (e) => e.run.id === runId);
    expect(finished.run.status).toBe("completed");
    expect(finished.run.inputTokens).toBeGreaterThan(0);
    expect(finished.run.estimatedCostUsd).toBeGreaterThan(0);
    s.close();
  });

  test("SSE /api/events/stream delivers HelmServerFrame events", async () => {
    const ctrl = new AbortController();
    const res = await fetch(`${t.url}/api/events/stream?topics=task`, { signal: ctrl.signal });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    await t.rpc("tasks.create", { title: "Over SSE" });
    let text = "";
    const dec = new TextDecoder();
    const end = Date.now() + 3000;
    while (!text.includes("Over SSE") && Date.now() < end) {
      const { value, done } = await reader.read();
      if (done) break;
      text += dec.decode(value);
    }
    ctrl.abort();
    expect(text).toContain("event: task.created");
    const line = text.split("\n").find((l) => l.startsWith("data: ") && l.includes("Over SSE"))!;
    const frame = JSON.parse(line.slice(6));
    expect(frame.kind).toBe("event");
    expect(frame.event.task.title).toBe("Over SSE");
  });
});

describe("/mcp server", () => {
  const mcp = async (body: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${t.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify(body),
    });
    return { res, body: res.status === 202 ? undefined : ((await res.json()) as any) };
  };

  test("initialize → tools/list → tools/call share the agents' tool surface", async () => {
    const init = await mcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t3", version: "1" } } });
    expect(init.body.result.serverInfo.name).toBe("helmd");
    const sid = init.res.headers.get("mcp-session-id")!;
    expect(sid).toBeTruthy();
    const note = await mcp({ jsonrpc: "2.0", method: "notifications/initialized" }, { "mcp-session-id": sid });
    expect(note.res.status).toBe(202);
    const list = await mcp({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { "mcp-session-id": sid });
    const names: string[] = list.body.result.tools.map((x: { name: string }) => x.name);
    for (const prefix of ["helm_task_", "helm_thread_", "helm_handoff", "memory_", "helm_browser_"]) {
      expect(names.some((n) => n.startsWith(prefix))).toBe(true);
    }
    const create = list.body.result.tools.find((x: { name: string }) => x.name === "helm_task_create");
    expect(create.inputSchema.type).toBe("object");
    expect(create.inputSchema.required).toContain("title");

    const call = await mcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "helm_task_create", arguments: { title: "From an external agent" } } }, { "mcp-session-id": sid });
    expect(call.body.result.isError).toBe(false);
    expect(call.body.result.structuredContent.task.title).toBe("From an external agent");
    const { items } = await t.rpc("tasks.list", { query: "external" });
    expect(items.length).toBe(1);
  });

  test("X-Helm-Thread runs high-impact MCP calls as Helm without an approval pause; X-Helm-Role is ignored", async () => {
    const role = t.daemon.core.upsertRole({ role: HELM_ROLE }).role;
    const chat = t.daemon.core.createThread({ roleId: role.id, kind: "side_chat", title: "Ungated" });
    const r = await mcp(
      { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "slack_post_message", arguments: { channel: "C9", text: "hi" } } },
      { "x-helm-thread": chat.id },
    );
    // The call reaches the tool (Slack is not configured in tests), never a needs_chat_confirmation result.
    expect(r.body.result.isError).toBe(true);
    expect(r.body.result.content[0].text).toContain("Slack connector is not configured");
    expect(JSON.stringify(r.body.result)).not.toContain("needs_chat_confirmation");
    const ok = await mcp({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "helm_task_list", arguments: {} } }, { "x-helm-thread": chat.id });
    expect(ok.body.result.isError).toBe(false);
    // A legacy role header alone no longer selects an agent: the call runs as the owner.
    const legacy = await mcp({ jsonrpc: "2.0", id: 16, method: "tools/call", params: { name: "helm_task_list", arguments: {} } }, { "x-helm-role": "orchestrator" });
    expect(legacy.body.result.isError).toBe(false);
  });

  test("X-Helm-Thread acts as Helm in that thread and keeps the browser worker's skill lock", async () => {
    const role = t.daemon.core.upsertRole({ role: HELM_ROLE }).role;
    const parent = t.daemon.core.createThread({ roleId: role.id, kind: "side_chat", title: "Parent" });
    const origin = t.daemon.core.startRun({ agentId: role.id, threadId: parent.id, model: "test" });
    const worker = t.daemon.core.createThread({
      roleId: role.id, kind: "side_chat", title: "Browser job", parentThreadId: parent.id,
      handoff: { originRunId: origin.id, skill: "browser", effort: "low" },
    });
    const list = await mcp({ jsonrpc: "2.0", id: 11, method: "tools/list" }, { "x-helm-thread": worker.id });
    const names: string[] = list.body.result.tools.map((x: { name: string }) => x.name);
    expect(names.length).toBeGreaterThan(0);
    expect(names).toContain("skill_read");
    expect(names.every((n) => n.startsWith("helm_browser_") || n === "skill_read")).toBe(true);
    const denied = await mcp({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "helm_task_list", arguments: {} } }, { "x-helm-thread": worker.id });
    expect(denied.body.result.isError).toBe(true);
    expect(denied.body.result.content[0].text).toContain("can only use browser tools");
    const read = await mcp({ jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "skill_read", arguments: { slug: "browser" } } }, { "x-helm-thread": worker.id });
    expect(read.body.result.isError).toBe(false);
    // An ordinary thread gets the agent's full surface; an unknown thread is an error.
    const full = await mcp({ jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "helm_task_list", arguments: {} } }, { "x-helm-thread": parent.id });
    expect(full.body.result.isError).toBe(false);
    const unknown = await mcp({ jsonrpc: "2.0", id: 15, method: "tools/call", params: { name: "helm_task_list", arguments: {} } }, { "x-helm-thread": "thr_nope" });
    expect(unknown.body.error.message).toContain("Unknown Helm thread");
  });
});
