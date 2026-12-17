import { afterEach, describe, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import { DEFAULT_FLAGSHIP_MODEL, HubMasterTemplateSchema } from "@helm/protocol";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { WebAppsStore } from "../browser/web-apps";
import { DictationService } from "../dictation/service";
import { applyHubMasterTemplate, evaluateTemplateChecklist, type HubTemplateDeps } from "../hub/template";
import { SecretStore } from "../secrets";
import { oauthCallbackPage } from "../server";
import { McpClientManager } from "../tools/mcp-client";
import {
  authServerMetadataUrls, isSecureOAuthUrl, McpOAuthManager, parseWwwAuthenticate, pkceChallenge, protectedResourceMetadataUrls,
} from "../tools/mcp-oauth";
import { startDaemon, type TestDaemon } from "./helpers";

/* ------------------------- mock OAuth 2.1 + MCP server ----------------------- */

const b64url = (buf: Buffer) => buf.toString("base64url");

interface MockOAuthServer {
  base: string;
  issuer: string;
  hits: { register: number; authCode: number; refresh: number; unauthorized: number; mcp: number };
  registrations: Record<string, unknown>[];
  revoked: string[];
  /** Every token this server ever issued (to prove none leak through RPC). */
  issued: string[];
  currentAccess(): string | undefined;
  currentRefresh(): string | undefined;
  revokeAccess(token: string): void;
  revokeRefresh(token: string): void;
  lastAuthorizeParams?: URLSearchParams;
  stop(): void;
}

function startMockOAuthServer(opts: { refreshDelayMs?: number; httpTokenEndpoint?: string } = {}): MockOAuthServer {
  const clients = new Map<string, { redirectUris: string[] }>();
  const codes = new Map<string, { clientId: string; redirectUri: string; challenge: string; scope: string; resource: string }>();
  const access = new Map<string, { active: boolean; scope: string }>();
  const refresh = new Map<string, { active: boolean; clientId: string; scope: string; access: string }>();
  let lastAccess: string | undefined;
  let lastRefresh: string | undefined;
  let n = 0;
  const token = (kind: string) => `${kind}-${++n}-${b64url(Buffer.from(crypto.getRandomValues(new Uint8Array(12))))}`;
  const state: MockOAuthServer = {
    base: "", issuer: "",
    hits: { register: 0, authCode: 0, refresh: 0, unauthorized: 0, mcp: 0 },
    registrations: [], revoked: [], issued: [],
    currentAccess: () => lastAccess,
    currentRefresh: () => lastRefresh,
    revokeAccess: (t) => { const a = access.get(t); if (a) a.active = false; },
    revokeRefresh: (t) => { const r = refresh.get(t); if (r) r.active = false; },
    stop: () => server.stop(true),
  };
  const issue = (clientId: string, scope: string) => {
    const a = token("at");
    const r = token("rt");
    access.set(a, { active: true, scope });
    refresh.set(r, { active: true, clientId, scope, access: a });
    state.issued.push(a, r);
    lastAccess = a;
    lastRefresh = r;
    return Response.json({ access_token: a, token_type: "Bearer", expires_in: 3600, refresh_token: r, scope });
  };
  const oauthError = (error: string, status = 400) => Response.json({ error, error_description: `mock: ${error}` }, { status });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const base = state.base;
      switch (url.pathname) {
        case "/.well-known/oauth-protected-resource/mcp":
          return Response.json({ resource: `${base}/mcp`, authorization_servers: [state.issuer], scopes_supported: ["mcp:read", "mcp:write"] });
        case "/.well-known/oauth-authorization-server/tenant":
          return Response.json({
            issuer: state.issuer,
            authorization_endpoint: `${base}/oauth/authorize`,
            token_endpoint: opts.httpTokenEndpoint ?? `${base}/oauth/token`,
            registration_endpoint: `${base}/oauth/register`,
            revocation_endpoint: `${base}/oauth/revoke`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
            scopes_supported: ["mcp:read", "mcp:write"],
          });
        case "/oauth/register": {
          state.hits.register++;
          const body = (await req.json()) as Record<string, unknown>;
          state.registrations.push(body);
          if (!Array.isArray(body.redirect_uris) || !body.redirect_uris.length) return oauthError("invalid_redirect_uri");
          const clientId = `client-${state.hits.register}`;
          clients.set(clientId, { redirectUris: body.redirect_uris as string[] });
          return Response.json({ client_id: clientId, client_name: body.client_name, redirect_uris: body.redirect_uris, token_endpoint_auth_method: "none" }, { status: 201 });
        }
        case "/oauth/authorize": {
          const q = url.searchParams;
          state.lastAuthorizeParams = q;
          const client = clients.get(q.get("client_id") ?? "");
          const redirectUri = q.get("redirect_uri") ?? "";
          if (!client || !client.redirectUris.includes(redirectUri)) return new Response("bad client", { status: 400 });
          if (q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256" || !q.get("code_challenge")) return new Response("PKCE S256 required", { status: 400 });
          const code = token("code");
          codes.set(code, { clientId: q.get("client_id")!, redirectUri, challenge: q.get("code_challenge")!, scope: q.get("scope") ?? "", resource: q.get("resource") ?? "" });
          const back = new URL(redirectUri);
          back.searchParams.set("code", code);
          back.searchParams.set("state", q.get("state") ?? "");
          back.searchParams.set("iss", state.issuer);
          return new Response(null, { status: 302, headers: { location: back.toString() } });
        }
        case "/oauth/token": {
          const form = new URLSearchParams(await req.text());
          if (form.get("grant_type") === "authorization_code") {
            state.hits.authCode++;
            const grant = codes.get(form.get("code") ?? "");
            codes.delete(form.get("code") ?? "");
            if (!grant) return oauthError("invalid_grant");
            if (grant.clientId !== form.get("client_id") || grant.redirectUri !== form.get("redirect_uri")) return oauthError("invalid_grant");
            if (b64url(createHash("sha256").update(form.get("code_verifier") ?? "").digest()) !== grant.challenge) return oauthError("invalid_grant");
            if (form.get("resource") !== grant.resource) return oauthError("invalid_target");
            return issue(grant.clientId, grant.scope);
          }
          if (form.get("grant_type") === "refresh_token") {
            state.hits.refresh++;
            if (opts.refreshDelayMs) await Bun.sleep(opts.refreshDelayMs);
            const rt = refresh.get(form.get("refresh_token") ?? "");
            // Rotation: a refresh token works exactly once.
            if (!rt?.active || rt.clientId !== form.get("client_id")) return oauthError("invalid_grant");
            rt.active = false;
            const old = access.get(rt.access);
            if (old) old.active = false;
            return issue(rt.clientId, rt.scope);
          }
          return oauthError("unsupported_grant_type");
        }
        case "/oauth/revoke": {
          const form = new URLSearchParams(await req.text());
          const t = form.get("token") ?? "";
          state.revoked.push(t);
          state.revokeAccess(t);
          state.revokeRefresh(t);
          return new Response(null, { status: 200 });
        }
        case "/mcp": {
          const bearer = req.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
          if (!bearer || !access.get(bearer)?.active) {
            state.hits.unauthorized++;
            return new Response("unauthorized", {
              status: 401,
              headers: { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="mcp:read mcp:write"` },
            });
          }
          state.hits.mcp++;
          const msg = (await req.json()) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
          if (msg.id === undefined) return new Response(null, { status: 202 });
          const result = msg.method === "initialize"
            ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1" } }
            : msg.method === "tools/list"
              ? { tools: [{ name: "list_records", description: "List records", inputSchema: { type: "object" } }] }
              : msg.method === "tools/call"
                ? { content: [{ type: "text", text: `records:${JSON.stringify(msg.params?.arguments ?? {})}` }], _meta: { helm: { sqlCount: 3, rowsReturned: 2 } } }
                : {};
          return Response.json({ jsonrpc: "2.0", id: msg.id, result });
        }
      }
      return new Response("not found", { status: 404 });
    },
  });
  state.base = `http://127.0.0.1:${server.port}`;
  state.issuer = `${state.base}/tenant`;
  return state;
}

/* ---------------------------------- helpers ---------------------------------- */

const mocks: MockOAuthServer[] = [];
const daemons: TestDaemon[] = [];
afterEach(async () => {
  for (const m of mocks.splice(0)) m.stop();
  for (const d of daemons.splice(0)) await d.stop();
});

async function setup(mockOpts: Parameters<typeof startMockOAuthServer>[0] = {}) {
  const mock = startMockOAuthServer(mockOpts);
  mocks.push(mock);
  let skewMs = 0;
  const t = await startDaemon({ coreOptions: { clock: () => new Date(Date.now() + skewMs) } });
  daemons.push(t);
  await t.rpc("mcp.servers.register", { id: "acme", name: "Acme", transport: "http", url: `${mock.base}/mcp`, oauth: {} });
  const tokenFile = join(t.daemon.config.dataDir, "mcp-oauth-tokens.json");
  const stored = () => JSON.parse(readFileSync(tokenFile, "utf8")) as { tokens: Record<string, { accessToken: string; refreshToken?: string }> };
  return { mock, t, tokenFile, stored, skew: (ms: number) => { skewMs += ms; } };
}

/** Play the browser: open the authorize URL, follow the redirect back to helmd's callback. */
async function browserSignIn(authorizeUrl: string): Promise<{ callbackUrl: string; status: number; html: string }> {
  const auth = await fetch(authorizeUrl, { redirect: "manual" });
  expect(auth.status).toBe(302);
  const callbackUrl = auth.headers.get("location")!;
  const res = await fetch(callbackUrl);
  return { callbackUrl, status: res.status, html: await res.text() };
}

/* ----------------------------------- tests ----------------------------------- */

describe("MCP OAuth 2.1 helpers", () => {
  test("parses WWW-Authenticate challenges and builds RFC 8414 / RFC 9728 well-known URLs", () => {
    expect(parseWwwAuthenticate('Bearer realm="mcp", resource_metadata="https://api.test/.well-known/oauth-protected-resource/mcp", scope="mcp:read mcp:write", error="invalid_token"'))
      .toEqual({ realm: "mcp", resource_metadata: "https://api.test/.well-known/oauth-protected-resource/mcp", scope: "mcp:read mcp:write", error: "invalid_token" });
    expect(parseWwwAuthenticate('Bearer error=invalid_token, scope="a \\"b\\""')).toEqual({ error: "invalid_token", scope: 'a "b"' });
    expect(parseWwwAuthenticate(null)).toEqual({});
    expect(authServerMetadataUrls("https://auth.test")).toEqual([
      "https://auth.test/.well-known/oauth-authorization-server", "https://auth.test/.well-known/openid-configuration",
    ]);
    expect(authServerMetadataUrls("https://auth.test/tenant1/")[0]).toBe("https://auth.test/.well-known/oauth-authorization-server/tenant1");
    expect(authServerMetadataUrls("https://auth.test/tenant1")).toContain("https://auth.test/tenant1/.well-known/openid-configuration");
    expect(protectedResourceMetadataUrls("https://app.test/mcp")).toEqual([
      "https://app.test/.well-known/oauth-protected-resource/mcp", "https://app.test/.well-known/oauth-protected-resource",
    ]);
    expect(isSecureOAuthUrl("https://auth.test/token")).toBe(true);
    for (const ok of [
      "http://127.0.0.1:9/x",
      "http://localhost/x",
      "http://[::1]:8/x",
      "http://jalebi.skate-liberty.ts.net:3773/mcp",
      "http://100.75.158.99:3773/mcp",
      "http://100.64.0.1/mcp",
      "http://100.127.255.254/mcp",
    ]) expect(isSecureOAuthUrl(ok)).toBe(true);
    for (const bad of [
      "http://auth.test/token",
      "http://ts.net/mcp",
      "http://100.63.0.1/mcp",
      "http://100.128.0.1/mcp",
      "https://user:pw@auth.test/",
      "javascript:alert(1)",
      "nope",
    ]) expect(isSecureOAuthUrl(bad)).toBe(false);
    // RFC 7636 appendix B test vector.
    expect(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  test("rejects an authorization server whose token endpoint is plain HTTP off loopback", async () => {
    const { t } = await setup({ httpTokenEndpoint: "http://auth.example.com/oauth/token" });
    const res = await t.rpcRaw("mcp.oauth.start", { serverId: "acme" });
    expect(res.body.ok).toBe(false);
    expect(res.body.error.message).toContain("token_endpoint must use HTTPS");
    const { statuses } = await t.rpc("mcp.oauth.status", { serverId: "acme" });
    expect(statuses[0]).toMatchObject({ state: "error", lastError: expect.stringContaining("HTTPS") });
  });

  test("callback page is static, escaped HTML", () => {
    const html = oauthCallbackPage({ ok: false, serverName: "<b>Acme</b>", error: `<script>alert("x")</script>` });
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>Acme");
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(oauthCallbackPage({ ok: true, serverName: "Acme" })).toContain("Signed in to Acme");
  });
});

describe("MCP OAuth 2.1 end to end", () => {
  test("discovery + DCR + PKCE sign-in, Bearer calls, coalesced rotating refresh, 401 retry, expiry, and disconnect", async () => {
    const { mock, t, tokenFile, stored, skew } = await setup({ refreshDelayMs: 40 });

    // Before sign-in: a clear, actionable 401.
    await expect(t.daemon.mcpClients.callTool("acme", "list_records")).rejects.toThrow("MCP HTTP 401 (OAuth sign-in required for 'acme')");
    expect((await t.rpc("mcp.oauth.status", {})).statuses).toEqual([expect.objectContaining({ serverId: "acme", enabled: true, state: "disconnected" })]);

    /* 1. start: discovery via 401 WWW-Authenticate, dynamic registration, S256 + state */
    const start = await t.rpc("mcp.oauth.start", { serverId: "acme" });
    expect(start.redirectUri).toBe(`${t.url}/api/mcp/oauth/callback`);
    const authorize = new URL(start.authorizeUrl);
    expect(authorize.origin + authorize.pathname).toBe(`${mock.base}/oauth/authorize`);
    const q = authorize.searchParams;
    expect(q.get("response_type")).toBe("code");
    expect(q.get("client_id")).toBe("client-1");
    expect(q.get("redirect_uri")).toBe(start.redirectUri);
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("code_challenge")).toMatch(/^[\w-]{43}$/);
    expect(q.get("state")).toBe(start.state);
    expect(start.state).toMatch(/^[\w-]{43}$/);
    expect(q.get("scope")).toBe("mcp:read mcp:write");
    expect(q.get("resource")).toBe(`${mock.base}/mcp`);
    expect(Date.parse(start.expiresAt) - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(mock.registrations).toEqual([{
      client_name: "Helm", redirect_uris: [start.redirectUri], grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"], token_endpoint_auth_method: "none",
    }]);
    expect((await t.rpc("mcp.oauth.status", { serverId: "acme" })).statuses[0]).toMatchObject({ state: "pending", authorizationServer: mock.issuer });

    /* 2. the browser redirect: code exchange, 0600 token file, single-use state */
    const signIn = await browserSignIn(start.authorizeUrl);
    expect(signIn.status).toBe(200);
    expect(signIn.html).toContain("Signed in to Acme");
    expect(mock.hits.authCode).toBe(1);
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    const first = stored().tokens.acme!;
    expect(first.accessToken).toBe(mock.currentAccess()!);
    const replay = await fetch(signIn.callbackUrl);
    expect(replay.status).toBe(400);
    expect(replay.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(await replay.text()).toContain("already used");
    expect(mock.hits.authCode).toBe(1);
    const authorized = (await t.rpc("mcp.oauth.status", { serverId: "acme" })).statuses[0];
    expect(authorized).toMatchObject({ serverId: "acme", enabled: true, state: "authorized", scopes: ["mcp:read", "mcp:write"], hasRefreshToken: true, authorizationServer: mock.issuer, lastError: null });
    expect(Date.parse(authorized.expiresAt)).toBeGreaterThan(Date.now());

    /* 3. tool discovery and calls carry the Bearer token and surface `_meta` */
    expect((await t.daemon.mcpClients.discoverTools("acme")).map((tool) => tool.name)).toEqual(["list_records"]);
    const result = await t.daemon.mcpClients.callTool("acme", "list_records", { limit: 2 });
    expect(result.content[0]?.text).toBe('records:{"limit":2}');
    expect(result._meta).toEqual({ helm: { sqlCount: 3, rowsReturned: 2 } });
    expect(result.meta).toEqual(result._meta);

    /* 4. expired access token + 5 concurrent calls → exactly one refresh, rotated token saved */
    skew(2 * 3600_000);
    const unauthorizedBefore = mock.hits.unauthorized;
    const oldRefresh = first.refreshToken!;
    const batch = await Promise.all(Array.from({ length: 5 }, (_, i) => t.daemon.mcpClients.callTool("acme", "list_records", { i })));
    expect(batch.map((r) => r.content[0]?.text)).toEqual([0, 1, 2, 3, 4].map((i) => `records:{"i":${i}}`));
    expect(mock.hits.refresh).toBe(1);
    expect(mock.hits.unauthorized).toBe(unauthorizedBefore);
    const rotated = stored().tokens.acme!;
    expect(rotated.refreshToken).toBe(mock.currentRefresh()!);
    expect(rotated.refreshToken).not.toBe(oldRefresh);
    expect(rotated.accessToken).toBe(mock.currentAccess()!);
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    // The old refresh token is spent for good.
    const reuse = await fetch(`${mock.base}/oauth/token`, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: oldRefresh, client_id: "client-1" }) });
    expect(reuse.status).toBe(400);
    expect(mock.hits.refresh).toBe(2);

    /* 5a. server-side revocation of the access token → one refresh + one retry, transparently */
    mock.revokeAccess(mock.currentAccess()!);
    const retried = await t.daemon.mcpClients.callTool("acme", "list_records", { retry: true });
    expect(retried.content[0]?.text).toBe('records:{"retry":true}');
    expect(mock.hits.refresh).toBe(3);
    expect(mock.hits.unauthorized).toBe(unauthorizedBefore + 1);

    /* 5b. refresh token revoked too → clean "expired" state and sign-in-required error */
    mock.revokeAccess(mock.currentAccess()!);
    mock.revokeRefresh(mock.currentRefresh()!);
    await expect(t.daemon.mcpClients.callTool("acme", "list_records")).rejects.toThrow("MCP HTTP 401 (OAuth sign-in required for 'acme')");
    expect(mock.hits.refresh).toBe(4);
    const expired = (await t.rpc("mcp.oauth.status", { serverId: "acme" })).statuses[0];
    expect(expired).toMatchObject({ state: "expired", hasRefreshToken: false, expiresAt: null });
    expect(expired.lastError).toContain("invalid_grant");
    expect(stored().tokens.acme).toBeUndefined();

    /* 6. sign in again (DCR client reused), then disconnect: revoke + forget */
    const again = await t.rpc("mcp.oauth.start", { serverId: "acme", scopes: ["mcp:read"] });
    expect(new URL(again.authorizeUrl).searchParams.get("scope")).toBe("mcp:read");
    expect(mock.hits.register).toBe(1);
    expect((await browserSignIn(again.authorizeUrl)).status).toBe(200);
    expect((await t.rpc("mcp.oauth.status", { serverId: "acme" })).statuses[0]).toMatchObject({ state: "authorized", scopes: ["mcp:read"] });
    const refreshed = await t.rpc("mcp.oauth.refresh", { serverId: "acme" });
    expect(refreshed.status).toMatchObject({ state: "authorized" });
    const final = stored().tokens.acme!;
    const statusJson = JSON.stringify([
      await t.rpc("mcp.oauth.status", {}), refreshed, await t.rpc("mcp.servers.list", {}),
    ]);
    for (const secret of mock.issued) expect(statusJson).not.toContain(secret);

    expect(await t.rpc("mcp.oauth.disconnect", { serverId: "acme" })).toEqual({ ok: true });
    expect(mock.revoked.sort()).toEqual([final.accessToken, final.refreshToken!].sort());
    expect(stored().tokens.acme).toBeUndefined();
    expect(JSON.stringify(stored())).not.toContain("client-1");
    expect((await t.rpc("mcp.oauth.status", { serverId: "acme" })).statuses[0]).toMatchObject({ state: "disconnected", hasRefreshToken: false });
    await expect(t.daemon.mcpClients.callTool("acme", "list_records")).rejects.toThrow("OAuth sign-in required for 'acme'");
  });

  test("provider errors on the callback mark the server as errored; removing a server forgets its tokens", async () => {
    const { t, tokenFile, stored } = await setup();
    const start = await t.rpc("mcp.oauth.start", { serverId: "acme" });
    const denied = await fetch(`${start.redirectUri}?state=${start.state}&error=access_denied&error_description=${encodeURIComponent("<b>nope</b>")}`);
    expect(denied.status).toBe(400);
    const html = await denied.text();
    expect(html).toContain("access_denied: &lt;b&gt;nope&lt;/b&gt;");
    expect((await t.rpc("mcp.oauth.status", { serverId: "acme" })).statuses[0]).toMatchObject({ state: "error", lastError: "access_denied: <b>nope</b>" });

    // An unknown state never touches any server.
    expect((await fetch(`${start.redirectUri}?state=forged&code=x`)).status).toBe(400);

    const ok = await t.rpc("mcp.oauth.start", { serverId: "acme" });
    expect((await browserSignIn(ok.authorizeUrl)).status).toBe(200);
    expect(stored().tokens.acme).toBeDefined();
    expect(await t.rpc("mcp.servers.remove", { id: "acme" })).toEqual({ ok: true });
    await Bun.sleep(20);
    expect(existsSync(tokenFile) && stored().tokens.acme).toBeFalsy();
    expect((await t.rpcRaw("mcp.oauth.start", { serverId: "acme" })).body.error.code).toBe("not_found");
    // stdio servers cannot use OAuth.
    await t.rpc("mcp.servers.register", { id: "local", transport: "stdio", command: "true" });
    expect((await t.rpcRaw("mcp.oauth.start", { serverId: "local" })).body.error.message).toContain("not an HTTP server");
  });
});

describe("Hub Master Template OAuth MCP servers", () => {
  test("applies `oauth` to registered servers and adds a live sign-in checklist item", async () => {
    const core = new HelmCore({});
    try {
      core.ensureDefaultMainAgent({ modelConfig: DEFAULT_FLAGSHIP_MODEL });
      const secrets = new SecretStore(undefined, {});
      const oauth = new McpOAuthManager({ redirectBaseUrl: () => "http://127.0.0.1:4242" });
      const mcp = new McpClientManager(secrets, undefined, undefined, oauth);
      let state: "disconnected" | "authorized" = "disconnected";
      const deps: HubTemplateDeps = {
        core, webApps: new WebAppsStore(core), mcp, secrets, dictation: new DictationService({ core, secrets, env: {} }),
        which: () => null, mcpOAuthState: () => state,
      };
      const template = HubMasterTemplateSchema.parse({
        mcpServers: [
          { id: "backend", name: "Backend", transport: "http", url: "https://app.example.com/mcp", oauth: { scopes: ["mcp:read", "mcp:write"] } },
          { id: "plain", name: "Plain", transport: "http", url: "https://plain.example.com/mcp" },
        ],
      });
      const before = evaluateTemplateChecklist(template, deps).find((i) => i.id === "mcp-oauth:backend");
      expect(before).toMatchObject({ kind: "mcp", refId: "backend", done: false, title: "Sign in to Backend", detail: expect.stringContaining("Apply the template") });
      const result = await applyHubMasterTemplate(template, deps);
      expect(result.addedMcpServers).toBe(2);
      expect(mcp.get("backend")?.oauth).toEqual({ enabled: true, scopes: ["mcp:read", "mcp:write"], clientName: "Helm" });
      expect(mcp.get("plain")?.oauth).toBeUndefined();
      expect(result.checklist.find((i) => i.id === "mcp-oauth:backend")).toMatchObject({ done: false, detail: "Sign in with your browser (OAuth 2.1)" });
      expect(result.checklist.some((i) => i.id === "mcp-oauth:plain")).toBe(false);
      state = "authorized";
      expect(evaluateTemplateChecklist(template, deps).find((i) => i.id === "mcp-oauth:backend")).toMatchObject({ done: true, detail: "Signed in with OAuth" });

      // An explicit onboarding step for the server covers the auto item and checks sign-in itself.
      const stepped = HubMasterTemplateSchema.parse({ ...template, onboardingSteps: [{ id: "connect-backend", title: "Connect Backend", kind: "mcp", refId: "backend" }] });
      state = "disconnected";
      const items = evaluateTemplateChecklist(stepped, deps);
      expect(items.filter((i) => i.refId === "backend")).toEqual([expect.objectContaining({ id: "connect-backend", done: false, detail: "Sign in with your browser (OAuth 2.1)" })]);
    } finally {
      core.close();
    }
  });
});
