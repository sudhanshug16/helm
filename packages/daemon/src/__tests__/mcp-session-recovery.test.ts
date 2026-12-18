import { describe, expect, test } from "bun:test";
import { SecretStore } from "../secrets";
import { McpClientManager } from "../tools/mcp-client";

/** Fake Streamable HTTP MCP server whose active session ID resets on `restart()`. */
function statefulMcpServer() {
  let activeSession = "sess-1";
  let sessionSeq = 1;
  let initCount = 0;
  let toolCallCount = 0;
  let failAllAfterInit = false;
  const requests: { method: string; sessionId: string | null }[] = [];

  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const sid = headers.get("mcp-session-id");
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: Record<string, unknown> };
    requests.push({ method: body.method, sessionId: sid });

    if (body.method === "initialize") {
      initCount++;
      activeSession = `sess-${++sessionSeq}`;
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake-t3", version: "1.0.0" } } }),
        { status: 200, headers: { "content-type": "application/json", "mcp-session-id": activeSession } },
      );
    }
    if (body.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (failAllAfterInit || sid !== activeSession) {
      return new Response("Session not found", { status: 404 });
    }
    if (body.method === "tools/list") {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "t3_thread_read", inputSchema: { type: "object" } }] } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (body.method === "tools/call") {
      toolCallCount++;
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: `ok:${activeSession}:${String(body.params?.name)}` }] } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("Not found", { status: 404 });
  }) as unknown as typeof fetch;

  return {
    fetchImpl,
    requests,
    restart: () => { activeSession = `restarted-${++sessionSeq}`; },
    setFailAllAfterInit: (v: boolean) => { failAllAfterInit = v; },
    get initCount() { return initCount; },
    get toolCallCount() { return toolCallCount; },
  };
}

function makeClient(fetchImpl: typeof fetch): McpClientManager {
  const client = new McpClientManager(new SecretStore(undefined), undefined, fetchImpl);
  client.register({ id: "t3code", transport: "http", url: "http://t3.test/mcp" });
  return client;
}

describe("McpClientManager Streamable HTTP 404 session recovery", () => {
  test("callTool re-initializes and retries once when server restarts and rejects stale Mcp-Session-Id with 404", async () => {
    const server = statefulMcpServer();
    const client = makeClient(server.fetchImpl);

    const first = await client.callTool("t3code", "t3_thread_read", { threadId: "t1" });
    expect(first.content[0]?.text).toBe("ok:sess-2:t3_thread_read");
    expect(server.initCount).toBe(1);

    // Server restarts and forgets sess-2.
    server.restart();

    const second = await client.callTool("t3code", "t3_thread_read", { threadId: "t1" });
    expect(second.content[0]?.text).toBe("ok:sess-4:t3_thread_read");
    expect(server.initCount).toBe(2);

    // The re-initialize must NOT carry the stale session header.
    const inits = server.requests.filter((r) => r.method === "initialize");
    expect(inits.map((r) => r.sessionId)).toEqual([null, null]);

    // Subsequent calls reuse the refreshed session without re-initializing.
    const third = await client.callTool("t3code", "t3_thread_read", { threadId: "t2" });
    expect(third.content[0]?.text).toBe("ok:sess-4:t3_thread_read");
    expect(server.initCount).toBe(2);
  });

  test("discoverTools re-initializes and retries once on 404", async () => {
    const server = statefulMcpServer();
    const client = makeClient(server.fetchImpl);

    const first = await client.discoverTools("t3code");
    expect(first.map((t) => t.name)).toEqual(["t3_thread_read"]);
    expect(server.initCount).toBe(1);

    server.restart();

    const refreshed = await client.discoverTools("t3code", { refresh: true });
    expect(refreshed.map((t) => t.name)).toEqual(["t3_thread_read"]);
    expect(server.initCount).toBe(2);
  });

  test("concurrent callTool calls hitting 404 share a single re-initialization", async () => {
    const server = statefulMcpServer();
    const client = makeClient(server.fetchImpl);

    await client.callTool("t3code", "t3_thread_read");
    expect(server.initCount).toBe(1);

    server.restart();

    const [a, b] = await Promise.all([
      client.callTool("t3code", "t3_thread_read", { n: 1 }),
      client.callTool("t3code", "t3_thread_interrupt", { n: 2 }),
    ]);
    expect(a.content[0]?.text).toBe("ok:sess-4:t3_thread_read");
    expect(b.content[0]?.text).toBe("ok:sess-4:t3_thread_interrupt");
    expect(server.initCount).toBe(2);
  });

  test("does not retry 404 when no Mcp-Session-Id was issued (stateless server / bad URL)", async () => {
    let initCount = 0;
    let callCount = 0;
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string };
      if (body.method === "initialize") {
        initCount++;
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      callCount++;
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const client = makeClient(fetchImpl);
    await expect(client.callTool("t3code", "t3_thread_read")).rejects.toThrow("MCP HTTP 404 for tools/call");
    expect(initCount).toBe(1);
    expect(callCount).toBe(1);
  });

  test("gives up after one re-initialization if the server keeps returning 404", async () => {
    const server = statefulMcpServer();
    const client = makeClient(server.fetchImpl);

    await client.callTool("t3code", "t3_thread_read");
    server.setFailAllAfterInit(true);

    await expect(client.callTool("t3code", "t3_thread_read")).rejects.toThrow("MCP HTTP 404 for tools/call");
    expect(server.initCount).toBe(2);
  });
});
