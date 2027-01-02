import { afterEach, describe, expect, test } from "bun:test";
import { ANTIGRAVITY_PROXY_PREFIX, AntigravityHubProxy } from "../acp/antigravity-proxy";
import { cleanupDirs, startDaemon, until } from "./helpers";

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
  cleanupDirs();
});

describe("AntigravityHubProxy (loopback-only scoped Gemini proxy)", () => {
  test("rejects wrong/missing token, revoked token, non-loopback IP/Host/Origin/Forwarded, disallowed paths, disallowed methods, and bad query params", async () => {
    const upstreamSeen: Array<{ url: string; method: string; key: string | null }> = [];
    const proxy = new AntigravityHubProxy({
      baseUrl: () => `http://127.0.0.1:4242${ANTIGRAVITY_PROXY_PREFIX}`,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        upstreamSeen.push({ url: req.url, method: req.method, key: req.headers.get("x-goog-api-key") });
        return Response.json({ ok: true });
      }) as typeof fetch,
    });
    const grant = proxy.issue("https://hub.example/p/team-agy", "hk_real_hub_secret_key");
    const call = (path: string, opts: { method?: string; ip?: string | undefined; host?: string; headers?: Record<string, string>; body?: string } = {}) => {
      const url = `http://${opts.host ?? "127.0.0.1:4242"}${path}`;
      const headers = new Headers({ host: opts.host ?? "127.0.0.1:4242", ...opts.headers });
      return proxy.handle(
        new Request(url, { method: opts.method ?? "GET", headers, ...(opts.body !== undefined ? { body: opts.body } : {}) }),
        "ip" in opts ? opts.ip : "127.0.0.1",
      );
    };

    // Allowed endpoints forward with real Hub key (never local token) and strip `key` query param.
    for (const [method, sub] of [
      ["GET", "/v1beta/models"],
      ["GET", "/v1/models?pageSize=10"],
      ["POST", "/v1beta/models/gemini-4-neon:generateContent"],
      ["POST", "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse"],
      ["POST", "/v1beta/models/gemini-3.1-flash-lite:countTokens"],
    ] as const) {
      const res = await call(`${ANTIGRAVITY_PROXY_PREFIX}${sub}`, {
        method,
        headers: { "x-goog-api-key": grant.token, "content-type": "application/json" },
        ...(method === "POST" ? { body: "{}" } : {}),
      });
      expect(res.status, `${method} ${sub}`).toBe(200);
    }
    expect(upstreamSeen.map((u) => `${u.method} ${u.url}`)).toEqual([
      "GET https://hub.example/p/team-agy/v1beta/models",
      "GET https://hub.example/p/team-agy/v1/models?pageSize=10",
      "POST https://hub.example/p/team-agy/v1beta/models/gemini-4-neon:generateContent",
      "POST https://hub.example/p/team-agy/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
      "POST https://hub.example/p/team-agy/v1beta/models/gemini-3.1-flash-lite:countTokens",
    ]);
    for (const u of upstreamSeen) expect(u.key).toBe("hk_real_hub_secret_key");

    // Query ?key= auth strips `key` before forwarding upstream.
    upstreamSeen.length = 0;
    const viaQuery = await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models/gemini-4-neon:streamGenerateContent?key=${grant.token}&alt=sse`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(viaQuery.status).toBe(200);
    expect(upstreamSeen[0]!.url).toBe("https://hub.example/p/team-agy/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse");
    expect(upstreamSeen[0]!.url).not.toContain(grant.token);

    upstreamSeen.length = 0;

    // Missing or wrong token -> 401.
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`)).status).toBe(401);
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`, { headers: { "x-goog-api-key": "wrong-token" } })).status).toBe(401);
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`, { headers: { "x-goog-api-key": "hk_real_hub_secret_key" } })).status).toBe(401);

    // Non-loopback TCP IP, non-loopback or wrong-port Host, Origin, Cookie, Sec-Fetch-Site != "none", or proxy forwarding headers -> 403.
    const auth = { "x-goog-api-key": grant.token };
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`, { ip: "100.75.158.99", headers: auth })).status).toBe(403);
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`, { ip: "192.168.1.5", headers: auth })).status).toBe(403);
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`, { ip: undefined, headers: auth })).status).toBe(403);
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`, { host: "evil.example:4242", headers: auth })).status).toBe(403);
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`, { host: "127.0.0.1:9999", headers: auth })).status).toBe(403);
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`, { host: "localhost:9999", headers: auth })).status).toBe(403);
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`, { host: "127.0.0.2:4242", headers: auth })).status).toBe(403);
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`, { host: "127.0.0.1", headers: auth })).status).toBe(403);
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`, { headers: { ...auth, origin: "http://127.0.0.1:4242" } })).status).toBe(403);
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`, { headers: { ...auth, cookie: "helm_session=1" } })).status).toBe(403);
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`, { headers: { ...auth, "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`, { headers: { ...auth, "sec-fetch-site": "same-origin" } })).status).toBe(403);
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`, { headers: { ...auth, "sec-fetch-site": "same-site" } })).status).toBe(403);
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`, { headers: { ...auth, "sec-fetch-site": "" } })).status).toBe(403);
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`, { headers: { ...auth, "x-forwarded-for": "127.0.0.1" } })).status).toBe(403);
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`, { headers: { ...auth, forwarded: "for=127.0.0.1" } })).status).toBe(403);

    // Sec-Fetch-Site: none and own loopback host aliases on the exact port are allowed.
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`, { headers: { ...auth, "sec-fetch-site": "none" } })).status).toBe(200);
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`, { host: "localhost:4242", headers: auth })).status).toBe(200);
    upstreamSeen.length = 0;

    // Disallowed paths and path-traversal / encoding tricks -> 403.
    for (const badPath of [
      ANTIGRAVITY_PROXY_PREFIX,
      `${ANTIGRAVITY_PROXY_PREFIX}/api/me`,
      `${ANTIGRAVITY_PROXY_PREFIX}/api/sync/ops`,
      `${ANTIGRAVITY_PROXY_PREFIX}/p/other/v1beta/models`,
      `${ANTIGRAVITY_PROXY_PREFIX}/v1beta/files`,
      `${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models/..:generateContent`,
      `${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models/.:generateContent`,
      `${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models/gemini-4-neon:delete`,
      `${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models/a%2fb:generateContent`,
      `${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models/..%2f..%2fapi%2fme`,
      `${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models/a\\b:generateContent`,
      `${ANTIGRAVITY_PROXY_PREFIX}//v1beta/models`,
    ]) {
      const res = await call(badPath, { method: "POST", headers: auth, body: "{}" });
      expect(res.status, `badPath ${badPath}`).toBe(403);
    }

    // Disallowed HTTP methods -> 405.
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`, { method: "POST", headers: auth, body: "{}" })).status).toBe(405);
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`, { method: "DELETE", headers: auth })).status).toBe(405);
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models/gemini-4-neon:generateContent`, { method: "GET", headers: auth })).status).toBe(405);
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models/gemini-4-neon:generateContent`, { method: "PUT", headers: auth, body: "{}" })).status).toBe(405);

    // Disallowed query params -> 400.
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models/gemini-4-neon:streamGenerateContent?alt=evil`, { method: "POST", headers: auth, body: "{}" })).status).toBe(400);
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models/gemini-4-neon:generateContent?extra=1`, { method: "POST", headers: auth, body: "{}" })).status).toBe(400);

    // Revoking the grant immediately invalidates the token -> 401.
    grant.revoke();
    expect(proxy.activeCount()).toBe(0);
    expect((await call(`${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models`, { headers: auth })).status).toBe(401);

    // Nothing reached upstream from any rejected request.
    expect(upstreamSeen).toEqual([]);
  });

  test("enforces body size limits (declared and chunked) and idle timeout", async () => {
    let aborted = false;
    const proxy = new AntigravityHubProxy({
      baseUrl: () => `http://127.0.0.1:4242${ANTIGRAVITY_PROXY_PREFIX}`,
      maxBodyBytes: 64,
      idleTimeoutMs: 120,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        const signal = init?.signal ?? req.signal;
        if (req.url.includes("stall")) {
          return new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              aborted = true;
              reject(signal.reason ?? new Error("aborted"));
            }, { once: true });
          });
        }
        // Drain streaming request body so chunked size limit triggers.
        await req.text();
        return Response.json({ ok: true });
      }) as typeof fetch,
    });
    const grant = proxy.issue("https://hub.example/p/agy", "hk_real");
    const target = `http://127.0.0.1:4242${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models/gemini-4-neon:generateContent`;

    // Declared Content-Length over limit -> 413 immediately.
    const declared = await proxy.handle(
      new Request(target, {
        method: "POST",
        headers: { host: "127.0.0.1:4242", "x-goog-api-key": grant.token, "content-length": "128" },
        body: "x".repeat(128),
      }),
      "127.0.0.1",
    );
    expect(declared.status).toBe(413);

    // Chunked streaming body over limit -> 413.
    const chunkedStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("a".repeat(40)));
        c.enqueue(new TextEncoder().encode("b".repeat(40)));
        c.close();
      },
    });
    const chunked = await proxy.handle(
      new Request(target, {
        method: "POST",
        headers: { host: "127.0.0.1:4242", "x-goog-api-key": grant.token, "transfer-encoding": "chunked" },
        body: chunkedStream,
        duplex: "half",
      } as RequestInit),
      "127.0.0.1",
    );
    expect(chunked.status).toBe(413);

    // Idle timeout aborts stalled upstream and returns 504.
    const stalled = await proxy.handle(
      new Request(`http://127.0.0.1:4242${ANTIGRAVITY_PROXY_PREFIX}/v1beta/models/stall:generateContent`, {
        method: "POST",
        headers: { host: "127.0.0.1:4242", "x-goog-api-key": grant.token },
        body: "{}",
      }),
      "127.0.0.1",
    );
    expect(stalled.status).toBe(504);
    expect(aborted).toBe(true);
    grant.revoke();
  });

  test("streams SSE responses in pieces without buffering, propagates client cancel to upstream, and never opens /api/rpc", async () => {
    let releaseChunk2!: () => void;
    const chunk2Gate = new Promise<void>((r) => (releaseChunk2 = r));
    let upstreamCancelSignalAborted = false;

    // Local fake Hub upstream over real HTTP on loopback.
    const fakeHub = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/me") {
          return Response.json({ hubId: "hub_1", userId: "usr_1", email: "a@example.com", name: "A", role: "member", gitUserRepoUrl: "", gitOrgRepoUrl: "", allowedProviders: [] });
        }
        if (url.pathname === "/api/providers") {
          return Response.json({ items: [], vendors: [] });
        }
        if (!url.pathname.startsWith("/p/")) {
          return Response.json({});
        }
        expect(req.headers.get("x-goog-api-key")).toBe("hk_real_hub_secret");
        if (url.pathname.includes("cancel-me")) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('data: {"chunk":1}\n\n'));
              req.signal.addEventListener("abort", () => {
                upstreamCancelSignalAborted = true;
                try { controller.close(); } catch { /* closed */ }
              }, { once: true });
            },
            cancel() {
              upstreamCancelSignalAborted = true;
            },
          });
          return new Response(stream, { headers: { "content-type": "text/event-stream" } });
        }
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"piece":1}\n\n'));
            await chunk2Gate;
            controller.enqueue(new TextEncoder().encode('data: {"piece":2}\n\n'));
            controller.close();
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      },
    });
    cleanups.push(() => fakeHub.stop(true));

    const t = await startDaemon({ env: { PATH: "" } });
    cleanups.push(() => t.stop());

    // Configure Hub key so live key check passes while connected.
    t.daemon.secrets.set("hub_api_key", "hk_real_hub_secret");
    await t.rpc("hub.configure", { config: { url: `http://127.0.0.1:${fakeHub.port}`, apiKeyRef: "secret:hub_api_key", enabled: true } });

    const grant = t.daemon.antigravityProxy.issue(`http://127.0.0.1:${fakeHub.port}/p/agy`, "hk_real_hub_secret");
    cleanups.push(() => grant.revoke());

    // 1. Proxy token opens NOTHING else on helmd (/api/rpc -> 401, /mcp -> 401, /api/files/list -> 401),
    // and the bare proxy prefix without a Gemini subpath is refused (401 without token, 403 with token).
    const bareNoAuth = await fetch(`${t.daemon.url}${ANTIGRAVITY_PROXY_PREFIX}`);
    expect(bareNoAuth.status).toBe(401);
    const bareProxyRes = await fetch(`${t.daemon.url}${ANTIGRAVITY_PROXY_PREFIX}`, {
      headers: { "x-goog-api-key": grant.token },
    });
    expect(bareProxyRes.status).toBe(403);
    const rpcRes = await fetch(`${t.daemon.url}/api/rpc`, {
      method: "POST",
      headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json" },
      body: JSON.stringify({ id: "1", method: "system.status", params: {} }),
    });
    expect(rpcRes.status).toBe(401);
    const mcpRes = await fetch(`${t.daemon.url}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(mcpRes.status).toBe(401);
    const filesRes = await fetch(`${t.daemon.url}/api/files/list`, {
      headers: { authorization: `Bearer ${grant.token}` },
    });
    expect(filesRes.status).toBe(401);

    // 2. Streaming arrives in pieces: chunk 1 arrives BEFORE chunk 2 is even released by upstream.
    const streamRes = await fetch(`${grant.baseUrl}/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "x-goog-api-key": grant.token, "content-type": "application/json" },
      body: JSON.stringify({ contents: [] }),
    });
    expect(streamRes.status).toBe(200);
    const reader = streamRes.body!.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(decoder.decode(first.value)).toContain('"piece":1');
    releaseChunk2();
    let rest = "";
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      rest += decoder.decode(next.value);
    }
    expect(rest).toContain('"piece":2');

    // 3. Cancelling downstream stream propagates cancel to upstream immediately.
    const ac = new AbortController();
    const cancelRes = await fetch(`${grant.baseUrl}/v1beta/models/cancel-me:streamGenerateContent?alt=sse`, {
      method: "POST",
      headers: { "x-goog-api-key": grant.token, "content-type": "application/json" },
      body: "{}",
      signal: ac.signal,
    });
    expect(cancelRes.status).toBe(200);
    const cancelReader = cancelRes.body!.getReader();
    const c1 = await cancelReader.read();
    expect(decoder.decode(c1.value)).toContain('"chunk":1');
    ac.abort();
    await cancelReader.cancel().catch(() => {});
    await until(() => upstreamCancelSignalAborted, 5_000);
    expect(upstreamCancelSignalAborted).toBe(true);

    // 4. Hub key rotation immediately revokes grants issued for the old key.
    await t.rpc("hub.configure", { config: { url: `http://127.0.0.1:${fakeHub.port}`, enabled: true }, apiKey: "hk_rotated_hub_key" });
    expect(t.daemon.antigravityProxy.activeCount()).toBe(0);
    expect((await fetch(`${grant.baseUrl}/v1beta/models`, { headers: { "x-goog-api-key": grant.token } })).status).toBe(401);

    // 5. Deleting the Hub key secret immediately revokes active grants.
    const grant2 = t.daemon.antigravityProxy.issue(`http://127.0.0.1:${fakeHub.port}/p/agy`, "hk_rotated_hub_key");
    cleanups.push(() => grant2.revoke());
    await t.rpc("secrets.delete", { name: "hub_api_key" });
    expect(t.daemon.antigravityProxy.activeCount()).toBe(0);
    expect((await fetch(`${grant2.baseUrl}/v1beta/models`, { headers: { "x-goog-api-key": grant2.token } })).status).toBe(401);

    // 6. Leaving company (`enabled: false`) immediately revokes active grants.
    await t.rpc("hub.configure", { config: { url: `http://127.0.0.1:${fakeHub.port}`, enabled: true }, apiKey: "hk_real_hub_secret" });
    const grant3 = t.daemon.antigravityProxy.issue(`http://127.0.0.1:${fakeHub.port}/p/agy`, "hk_real_hub_secret");
    cleanups.push(() => grant3.revoke());
    await t.rpc("hub.configure", { config: { enabled: false } });
    expect(t.daemon.antigravityProxy.activeCount()).toBe(0);
    const afterLeave = await fetch(`${grant3.baseUrl}/v1beta/models`, { headers: { "x-goog-api-key": grant3.token } });
    expect(afterLeave.status).toBe(401);
  }, 20_000);
});
