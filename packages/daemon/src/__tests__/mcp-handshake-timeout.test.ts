import { afterEach, describe, expect, test } from "bun:test";
import { SecretStore } from "../secrets";
import { McpClientManager } from "../tools/mcp-client";

type Step = "initialize" | "notifications/initialized" | "tools/call";
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

/** Local MCP server that accepts every request and can go silent (or slow) at one step. */
function syntheticServer() {
  const state = {
    silentAt: undefined as Step | undefined,
    /** Send response headers and an open event stream before going silent. */
    openStream: false,
    delayMs: 0,
    seen: [] as string[],
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(req) {
      if (req.method !== "POST") {
        state.seen.push(req.method);
        return new Response(null, { status: 204 });
      }
      const msg = (await req.json()) as { id?: number; method: string };
      state.seen.push(msg.method);
      if (msg.method === state.silentAt) {
        if (!state.openStream) return new Promise<Response>(() => {});
        const body = new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(": open\n\n")) });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      if (state.delayMs && msg.method !== "tools/call") await Bun.sleep(state.delayMs);
      const headers = { "mcp-session-id": "synthetic-session" };
      if (msg.id === undefined) return new Response(null, { status: 202, headers });
      const result = msg.method === "tools/call" ? { content: [{ type: "text", text: "ok" }] } : {};
      return Response.json({ jsonrpc: "2.0", id: msg.id, result }, { headers });
    },
  });
  cleanups.push(() => void server.stop(true));
  return { state, url: `http://127.0.0.1:${server.port}/mcp`, count: (method: string) => state.seen.filter((m) => m === method).length };
}

function manager(url: string, handshakeTimeoutMs: number): McpClientManager {
  const mgr = new McpClientManager(new SecretStore(undefined, {}), undefined, undefined, undefined, undefined, handshakeTimeoutMs);
  mgr.register({ id: "synthetic", transport: "http", url });
  cleanups.push(() => mgr.close());
  return mgr;
}

/** Outcome of a call and how long the caller waited for it. */
async function timed(call: () => Promise<{ content: { text?: string }[] }>): Promise<{ text: string; ms: number }> {
  const started = performance.now(); // before the call, or a slow start makes the wait look shorter than the limit
  const text = await call().then((r) => r.content[0]?.text ?? "", (e: Error) => e.message);
  return { text, ms: performance.now() - started };
}

describe("HTTP MCP server that goes silent during the handshake", () => {
  const silent = [
    { name: "initialize", step: "initialize", openStream: false },
    { name: "initialize after opening an event stream", step: "initialize", openStream: true },
    { name: "notifications/initialized", step: "notifications/initialized", openStream: false },
  ] as const;

  for (const { name, step, openStream } of silent) {
    test(`silence at ${name}: fails at the limit, and the next call reconnects`, async () => {
      const server = syntheticServer();
      Object.assign(server.state, { silentAt: step, openStream });
      const mgr = manager(server.url, 200);

      // No caller timeout: only the handshake limit can end this.
      const first = await timed(() => mgr.callTool("synthetic", "x"));
      expect(first.text).toBe(`MCP server 'synthetic' did not respond to ${step} (timed out)`);
      expect(first.ms).toBeGreaterThanOrEqual(190);
      expect(first.ms).toBeLessThan(2_000);
      expect(server.count("tools/call")).toBe(0);

      server.state.silentAt = undefined;
      expect((await timed(() => mgr.callTool("synthetic", "x"))).text).toBe("ok");
      expect(server.count("initialize")).toBe(2);
    });

    test(`silence at ${name}: a shorter caller deadline wins`, async () => {
      const server = syntheticServer();
      Object.assign(server.state, { silentAt: step, openStream });
      const mgr = manager(server.url, 30_000);

      const call = await timed(() => mgr.callTool("synthetic", "x", {}, { timeoutMs: 100 }));
      expect(call.text).toBe("MCP server 'synthetic' did not respond while connecting (timed out)");
      expect(call.ms).toBeLessThan(2_000);
    });
  }

  test("callers sharing a connection each stop at their own deadline, and it survives", async () => {
    const server = syntheticServer();
    server.state.delayMs = 300; // 600 ms for both steps
    const mgr = manager(server.url, 30_000);

    const [short, long, unlimited] = await Promise.all([
      timed(() => mgr.callTool("synthetic", "x", {}, { timeoutMs: 100 })),
      timed(() => mgr.callTool("synthetic", "x", {}, { timeoutMs: 10_000 })),
      timed(() => mgr.callTool("synthetic", "x")),
    ]);
    expect(short.text).toContain("'synthetic' did not respond");
    expect(short.ms).toBeLessThan(long.ms);
    expect([long.text, unlimited.text]).toEqual(["ok", "ok"]);
    // One handshake, never closed, and the caller that gave up sent no tool call.
    expect(server.state.seen).toEqual(["initialize", "notifications/initialized", "tools/call", "tools/call"]);
  });

  test("a slow but healthy handshake inside the limit succeeds", async () => {
    const server = syntheticServer();
    server.state.delayMs = 300;
    const mgr = manager(server.url, 5_000);
    expect((await timed(() => mgr.callTool("synthetic", "x"))).text).toBe("ok");
    expect(server.count("initialize")).toBe(1);
  });

  test("the handshake limit does not apply to the tool call itself", async () => {
    const server = syntheticServer();
    server.state.silentAt = "tools/call";
    const mgr = manager(server.url, 100);
    const result = await timed(() => mgr.callTool("synthetic", "x", {}, { timeoutMs: 600 }));
    expect(result.text).toBe("MCP tools/call timed out");
    expect(result.ms).toBeGreaterThanOrEqual(590);
  });

  test("stdio servers do not use the HTTP handshake limit or the caller's deadline while starting", async () => {
    const script = `
      const rl = require("readline").createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const m = JSON.parse(line);
        if (m.id === undefined) return;
        const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
        if (m.method === "initialize") setTimeout(() => reply({}), 400);
        else reply({ content: [{ type: "text", text: "ok" }] });
      });`;
    const mgr = new McpClientManager(new SecretStore(undefined, {}), undefined, undefined, undefined, undefined, 50);
    cleanups.push(() => mgr.close());
    mgr.register({ id: "local", transport: "stdio", command: process.execPath, args: ["-e", script] });
    const [plain, short] = await Promise.all([
      timed(() => mgr.callTool("local", "x")),
      timed(() => mgr.callTool("local", "x", {}, { timeoutMs: 100 })),
    ]);
    expect(plain.text).toBe("ok");
    expect(short.ms).toBeGreaterThanOrEqual(390);
  });
});
