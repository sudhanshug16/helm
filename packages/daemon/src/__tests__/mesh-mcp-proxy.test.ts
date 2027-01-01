import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  createMeshAwareMcpFetch, handleMeshMcpProxy, isMcpConnectionError, matchMeshPeerForHost, MESH_MCP_PROXY_PATH, type MeshMcpPeerAccess,
} from "../mesh/mcp-proxy";
import { MESH_TOKEN_HEADER, SIGNATURE_HEADER, signBody } from "../mesh/sync-manager";
import { cleanupDirs, MESH_TOKEN, startDaemon, type TestDaemon } from "./helpers";

const DEVBOX = "devbox";
const BEARER = "Bearer t3-oauth-access-token";

/** A loopback-only fake T3 Code MCP server that insists on the remote Host + bearer token. */
function startLoopbackMcp() {
  const seen: { host: string | null; auth: string | null; method: string }[] = [];
  let expectedHost = "";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const host = req.headers.get("host");
      const auth = req.headers.get("authorization");
      if (req.method === "DELETE") return new Response(null, { status: 204 });
      const body = (await req.json()) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
      seen.push({ host, auth, method: body.method });
      if (host !== expectedHost) return Response.json({ error: `wrong host ${host}` }, { status: 421 });
      if (auth !== BEARER) {
        return Response.json({ error: "unauthorized" }, { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="http://${expectedHost}/.well-known/oauth-protected-resource/mcp"` } });
      }
      const reply = (result: unknown, headers: Record<string, string> = {}) =>
        Response.json({ jsonrpc: "2.0", id: body.id, result }, { headers });
      if (body.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "t3code", version: "1" } }, { "mcp-session-id": "sess-1" });
      if (body.method.startsWith("notifications/")) return new Response(null, { status: 202 });
      if (body.method === "tools/list") {
        return reply({ tools: [
          { name: "t3_project_list", description: "List projects", inputSchema: { type: "object" } },
          { name: "t3_environment_links", description: "Links", inputSchema: { type: "object" } },
          { name: "echo", description: "Echo", inputSchema: { type: "object" } },
        ] });
      }
      if (body.method === "tools/call") {
        const name = body.params?.name;
        if (name === "t3_project_list") return reply({ content: [{ type: "text", text: JSON.stringify({ projects: [{ id: "p-helm", title: "helm", workspaceRoot: "/repos/helm" }] }) }] });
        if (name === "t3_environment_links") return reply({ content: [{ type: "text", text: JSON.stringify({ links: [] }) }] });
        return reply({ content: [{ type: "text", text: `echo:${JSON.stringify(body.params?.arguments ?? {})}` }] });
      }
      return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "nope" } });
    },
  });
  return {
    server, seen,
    port: server.port as number,
    setExpectedHost: (h: string) => { expectedHost = h; },
  };
}

let laptop: TestDaemon;
let devbox: TestDaemon;
let mcp: ReturnType<typeof startLoopbackMcp>;
let remoteUrl: string;
const refused: string[] = [];

beforeAll(async () => {
  mcp = startLoopbackMcp();
  const remoteHost = `${DEVBOX}.example.ts.net:${mcp.port}`;
  mcp.setExpectedHost(remoteHost);
  remoteUrl = `http://${remoteHost}/mcp`;
  devbox = await startDaemon({ config: { podName: DEVBOX }, coreOptions: { seedDefaults: false } });
  // The laptop can't open TCP to the devbox's T3 port (it binds 127.0.0.1 only): simulate ECONNREFUSED.
  const laptopFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (new URL(url).hostname.endsWith(".example.ts.net")) {
      refused.push(url);
      throw Object.assign(new Error(`Unable to connect. Is the computer able to access the url?`), { code: "ConnectionRefused" });
    }
    return fetch(input, init);
  }) as typeof fetch;
  laptop = await startDaemon({ config: { podName: "laptop", peers: [devbox.url] }, fetch: laptopFetch });
  await laptop.rpc("mesh.sync");
  laptop.daemon.secrets.set("t3_token", BEARER.replace(/^Bearer /, ""));
  laptop.daemon.mcpClients.register({ id: "t3code", name: "T3 Code", transport: "http", url: remoteUrl, headers: { Authorization: "Bearer ${secret:t3_token}" } });
});

afterAll(async () => {
  await laptop.stop();
  await devbox.stop();
  mcp.server.stop(true);
  cleanupDirs();
});

describe("mesh peer loopback MCP relay (two live pods)", () => {
  test("discoverTools + callTool relay through the devbox's loopback, preserving Host and Authorization", async () => {
    const tools = await laptop.daemon.mcpClients.discoverTools("t3code", { refresh: true });
    expect(tools.map((t) => t.name)).toContain("echo");
    const result = await laptop.daemon.mcpClients.callTool("t3code", "echo", { hello: "world" });
    expect(result.isError).toBeFalsy();
    expect(result.content[0]?.text).toBe(`echo:{"hello":"world"}`);
    expect(refused.length).toBeGreaterThan(0);
    expect(mcp.seen.length).toBeGreaterThan(0);
    for (const req of mcp.seen) {
      expect(req.host).toBe(`${DEVBOX}.example.ts.net:${mcp.port}`);
      expect(req.auth).toBe(BEARER);
    }
    expect(mcp.seen.map((r) => r.method)).toEqual(expect.arrayContaining(["initialize", "tools/list", "tools/call"]));
  });

  test("integrations.t3_code.get reports connected viaPeer", async () => {
    const { status } = await laptop.rpc("integrations.t3_code.get", { refresh: true });
    expect(status).toMatchObject({ connected: true, serverName: "t3code", viaPeer: DEVBOX });
    expect(status.projects).toEqual([{ id: "p-helm", title: "helm", workspaceRoot: "/repos/helm" }]);
    expect(status.fixCommand).toBeUndefined();
  });

  const signedPost = (url: string, body: unknown, token = MESH_TOKEN) => {
    const text = JSON.stringify(body);
    return fetch(`${url}${MESH_MCP_PROXY_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", [MESH_TOKEN_HEADER]: token, [SIGNATURE_HEADER]: signBody(token, text) },
      body: text,
    });
  };

  test("rejects SSRF / loops: helmd's own port, '..' paths, unauthenticated requests", async () => {
    const ownPort = Number(new URL(devbox.url).port);
    const own = await signedPost(devbox.url, { method: "GET", port: ownPort, path: "/api/health" });
    expect(own.status).toBe(400);
    expect(await own.text()).toContain("own port");

    const dots = await signedPost(devbox.url, { method: "GET", port: mcp.port, path: "/mcp/../secret" });
    expect(dots.status).toBe(400);
    const crlf = await signedPost(devbox.url, { method: "GET", port: mcp.port, path: "/mcp\r\nX: y" });
    expect(crlf.status).toBe(400);
    const lowPort = await signedPost(devbox.url, { method: "GET", port: 22, path: "/" });
    expect(lowPort.status).toBe(400);

    const unauth = await signedPost(devbox.url, { method: "POST", port: mcp.port, path: "/mcp", body: "{}" }, "wrong-mesh-token");
    expect(unauth.status).toBe(401);
    const unsigned = await fetch(`${devbox.url}${MESH_MCP_PROXY_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(unsigned.status).toBe(401);
  });
});

describe("mesh MCP relay helpers", () => {
  const pods: MeshMcpPeerAccess["pods"] = [
    { id: "pod_self", name: "laptop.local", baseUrl: "http://100.64.0.1:4242", status: "online" },
    { id: "pod_cloud-box", name: "cloud-box", tailscaleIp: "100.64.0.9", baseUrl: "http://100.64.0.9:4242", status: "online" },
    { id: "pod_mba", name: "studio.local", baseUrl: "http://100.64.0.9:4242", status: "online" },
  ];
  const peers = [
    { baseUrl: "http://100.64.0.9:4242", podId: "pod_cloud-box", podName: "cloud-box", failures: 0, lastOkAt: "2026-12-18T00:00:00Z" },
    { baseUrl: "http://100.64.0.9:4242", podId: "pod_mba", podName: "studio.local", failures: 0, lastOkAt: "2026-12-18T00:00:00Z" },
  ];

  test("matchMeshPeerForHost: tailscale IP, pod name, .local, first DNS label; never loopback or self", () => {
    expect(matchMeshPeerForHost("100.64.0.9", pods, peers, "pod_self")?.podName).toBe("cloud-box");
    expect(matchMeshPeerForHost("CLOUD-BOX.", pods, peers, "pod_self")?.podName).toBe("cloud-box");
    expect(matchMeshPeerForHost("cloud-box.example-net.ts.net", pods, peers, "pod_self")).toEqual({ podId: "pod_cloud-box", podName: "cloud-box", baseUrl: "http://100.64.0.9:4242" });
    expect(matchMeshPeerForHost("studio", pods, peers, "pod_self")?.podId).toBe("pod_mba");
    expect(matchMeshPeerForHost("studio.local", pods, peers, "pod_self")?.podId).toBe("pod_mba");
    expect(matchMeshPeerForHost("127.0.0.1", pods, peers, "pod_self")).toBeUndefined();
    expect(matchMeshPeerForHost("localhost", pods, peers, "pod_self")).toBeUndefined();
    expect(matchMeshPeerForHost("[::1]", pods, peers, "pod_self")).toBeUndefined();
    expect(matchMeshPeerForHost("cloud-box", pods, peers, "pod_cloud-box")).toBeUndefined();
    expect(matchMeshPeerForHost("other-box", pods, peers, "pod_self")).toBeUndefined();
    const offline: MeshMcpPeerAccess["pods"] = pods.map((p) => p.id === "pod_cloud-box" ? { ...p, status: "offline" } : p);
    expect(matchMeshPeerForHost("cloud-box", offline, peers, "pod_self")).toBeUndefined();
  });

  test("isMcpConnectionError: connection failures yes; aborts and HTTP status errors no", () => {
    expect(isMcpConnectionError(Object.assign(new Error("x"), { code: "ECONNREFUSED" }))).toBe(true);
    expect(isMcpConnectionError(new Error("connect ECONNREFUSED 100.64.0.9:3773"))).toBe(true);
    expect(isMcpConnectionError(new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "ENOTFOUND" }) }))).toBe(true);
    expect(isMcpConnectionError(new Error("Unable to connect. Is the computer able to access the url?"))).toBe(true);
    expect(isMcpConnectionError(new DOMException("aborted", "AbortError"))).toBe(false);
    expect(isMcpConnectionError(new Error("MCP HTTP 401 for initialize"))).toBe(false);
    expect(isMcpConnectionError(undefined)).toBe(false);
  });

  test("createMeshAwareMcpFetch: direct first, relay on refusal, cached relay, direct fallback when the relay dies", async () => {
    let directUp = false;
    let relayUp = true;
    const direct: string[] = [];
    const relayed: unknown[] = [];
    const baseFetch = (async (input: string | URL | Request) => {
      direct.push(String(input));
      if (!directUp) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      return new Response("direct", { status: 200 });
    }) as typeof fetch;
    const access: MeshMcpPeerAccess = {
      selfPodId: "pod_self", pods, peers,
      postToPeer: async (_url, _path, body) => {
        relayed.push(body);
        if (!relayUp) throw new Error("peer down");
        const response = await handleMeshMcpProxy(body, {
          ownPorts: [4242],
          fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => new Response(`relayed:${String(url)}:${new Headers(init?.headers).get("host")}`, { headers: { "content-type": "text/plain", "set-cookie": "nope" } })) as typeof fetch,
        });
        return Response.json(response);
      },
    };
    let t = 0;
    const wrapped = createMeshAwareMcpFetch({ baseFetch, getPeers: () => access, now: () => t });
    const url = "http://cloud-box.example-net.ts.net:3773/mcp?x=1";

    const first = await wrapped.fetch(url, { method: "POST", headers: new Headers({ authorization: "Bearer a", "x-other": "dropped" }), body: "{}" });
    expect(await first.text()).toBe("relayed:http://127.0.0.1:3773/mcp?x=1:cloud-box.example-net.ts.net:3773");
    expect(first.headers.get("set-cookie")).toBeNull();
    expect((relayed[0] as { headers: Record<string, string> }).headers).toMatchObject({ authorization: "Bearer a" });
    expect(wrapped.relayPeerFor(url)).toBe("cloud-box");
    expect(direct).toHaveLength(1);

    // Cached: the relay goes first, no direct attempt.
    await wrapped.fetch(url, { method: "POST", body: "{}" });
    expect(direct).toHaveLength(1);
    expect(relayed).toHaveLength(2);

    // Relay dies → cache cleared, direct retried (and now works).
    relayUp = false;
    directUp = true;
    expect(await (await wrapped.fetch(url, { method: "POST", body: "{}" })).text()).toBe("direct");
    expect(wrapped.relayPeerFor(url)).toBeUndefined();

    // Cache expiry.
    directUp = false;
    relayUp = true;
    await wrapped.fetch(url, { method: "POST", body: "{}" });
    expect(wrapped.relayPeerFor(url)).toBe("cloud-box");
    t += 61_000;
    expect(wrapped.relayPeerFor(url)).toBeUndefined();

    // Loopback / https / unknown hosts never relay.
    const before = relayed.length;
    await expect(wrapped.fetch("http://127.0.0.1:3773/mcp")).rejects.toThrow("ECONNREFUSED");
    await expect(wrapped.fetch("https://cloud-box.example-net.ts.net/mcp")).rejects.toThrow("ECONNREFUSED");
    await expect(wrapped.fetch("http://unknown-host:3773/mcp")).rejects.toThrow("ECONNREFUSED");
    expect(relayed.length).toBe(before);
  });
});
