import type { McpOAuthState, McpOAuthStatus, McpServerConfig } from "@helm/protocol";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { writePrivateJson } from "../config";
import type { Logger } from "../util/log";

/**
 * OAuth 2.1 client for remote MCP servers, per the MCP authorization spec:
 *
 * - discovery: `401` + `WWW-Authenticate: Bearer resource_metadata=…` (RFC 9728), falling back to
 *   `/.well-known/oauth-protected-resource[/path]`, then Authorization Server Metadata (RFC 8414,
 *   with OpenID Connect discovery as a fallback);
 * - client: a configured `client_id`, else Dynamic Client Registration (RFC 7591), cached per
 *   `(issuer, redirect_uri)`;
 * - authorization code + PKCE `S256` with a one-time `state`, redirected to helmd's own loopback
 *   callback (`/api/mcp/oauth/callback`), and the RFC 8707 `resource` indicator;
 * - rotating refresh tokens, with concurrent refreshes per server coalesced into one request.
 *
 * Tokens persist in `<dataDir>/mcp-oauth-tokens.json` (0600, atomic rename). They are never
 * written to the op log, returned over RPC, or logged.
 */

export const MCP_OAUTH_CALLBACK_PATH = "/api/mcp/oauth/callback";
/** Pending authorization flows expire after this long. */
export const MCP_OAUTH_PENDING_TTL_MS = 10 * 60_000;
/** Access tokens this close to expiry are refreshed before use. */
const EXPIRY_SKEW_MS = 60_000;
const HTTP_TIMEOUT_MS = 15_000;

export class McpOAuthError extends Error {
  constructor(message: string, readonly code: "not_configured" | "discovery" | "registration" | "expired" | "token" | "state" = "token") {
    super(message);
    this.name = "McpOAuthError";
  }
}

export interface ProtectedResourceMetadata {
  resource: string;
  authorizationServers: string[];
  scopesSupported: string[];
}

export interface AuthorizationServerMetadata {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  revocationEndpoint?: string;
  scopesSupported: string[];
}

export interface McpOAuthDiscovery {
  resource: string;
  resourceMetadataUrl?: string;
  /** `scope` from the server's `WWW-Authenticate` challenge, if any. */
  challengeScopes: string[];
  resourceScopes: string[];
  authServer: AuthorizationServerMetadata;
}

interface StoredTokens {
  accessToken: string;
  refreshToken?: string;
  /** Epoch ms; absent when the server did not say. */
  expiresAt?: number;
  scopes: string[];
  issuer: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  clientId: string;
  clientSecret?: string;
  resource: string;
  /** MCP server URL the tokens were issued for (a changed URL invalidates them). */
  serverUrl: string;
  obtainedAt: number;
}

interface StoredClient {
  issuer: string;
  redirectUri: string;
  clientId: string;
  clientSecret?: string;
  registeredAt: number;
}

interface StoredState {
  state: Extract<McpOAuthState, "expired" | "error">;
  lastError: string;
  issuer?: string;
}

interface TokenFile {
  version: 1;
  tokens: Record<string, StoredTokens>;
  clients: Record<string, StoredClient>;
  states: Record<string, StoredState>;
}

interface PendingFlow {
  serverId: string;
  serverUrl: string;
  codeVerifier: string;
  redirectUri: string;
  clientId: string;
  clientSecret?: string;
  issuer: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  resource: string;
  scopes: string[];
  expiresAt: number;
}

export interface McpOAuthServers {
  get(id: string): McpServerConfig | undefined;
  list(): McpServerConfig[];
  /** Drop the cached connection (and tool list) so the next call reconnects with fresh credentials. */
  resetConnection(id: string): void;
}

export interface McpOAuthManagerOptions {
  /** Token store; omit for an in-memory store (ephemeral pods, tests). */
  file?: string;
  fetch?: typeof fetch;
  /** helmd's loopback origin (resolved lazily so ephemeral ports work), e.g. `http://127.0.0.1:4242`. */
  redirectBaseUrl: () => string;
  now?: () => number;
  logger?: Logger;
}

export interface McpOAuthCallbackResult {
  ok: boolean;
  serverId?: string;
  serverName?: string;
  error?: string;
}

const b64url = (buf: Buffer) => buf.toString("base64url");
export const randomUrlToken = (bytes = 32) => b64url(randomBytes(bytes));
export const pkceChallenge = (verifier: string) => b64url(createHash("sha256").update(verifier).digest());

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** Tailscale MagicDNS (`*.ts.net`) or CGNAT (`100.64.0.0/10`) — already WireGuard-encrypted end-to-end. */
function isTailscaleHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host.endsWith(".ts.net") && host.length > ".ts.net".length) return true;
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!parts) return false;
  const [a, b, c, d] = parts.slice(1).map(Number);
  return a === 100 && b! >= 64 && b! <= 127 && c! <= 255 && d! <= 255;
}

/** HTTPS, or plain HTTP only on a loopback or Tailscale (WireGuard-encrypted) host. */
export function isSecureOAuthUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.username || url.password) return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && (LOOPBACK_HOSTS.has(url.hostname) || isTailscaleHost(url.hostname));
  } catch {
    return false;
  }
}

function requireSecureUrl(value: unknown, what: string): string {
  if (typeof value !== "string" || !value) throw new McpOAuthError(`OAuth metadata is missing ${what}`, "discovery");
  if (!isSecureOAuthUrl(value)) throw new McpOAuthError(`OAuth ${what} must use HTTPS (or loopback/Tailscale HTTP): ${value}`, "discovery");
  return value;
}

/** Parse the auth-params of a `WWW-Authenticate: Bearer …` challenge (lower-cased keys). */
export function parseWwwAuthenticate(header: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  const bearer = header.search(/\bbearer\b/i);
  const params = bearer >= 0 ? header.slice(bearer + 6) : header;
  const re = /([\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g;
  for (let m = re.exec(params); m; m = re.exec(params)) {
    const key = m[1]!.toLowerCase();
    if (!(key in out)) out[key] = m[2] !== undefined ? m[2].replace(/\\(.)/g, "$1") : m[3]!;
  }
  return out;
}

const splitScopes = (value: unknown): string[] =>
  typeof value === "string" ? value.split(/\s+/).filter(Boolean) : Array.isArray(value) ? value.filter((s): s is string => typeof s === "string" && !!s) : [];

const truncate = (s: string, n = 300) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** RFC 8414 / OIDC well-known metadata URLs for an issuer, in the order the MCP spec tries them. */
export function authServerMetadataUrls(issuer: string): string[] {
  const url = new URL(issuer);
  const path = url.pathname.replace(/\/+$/, "");
  const origin = url.origin;
  if (!path) return [`${origin}/.well-known/oauth-authorization-server`, `${origin}/.well-known/openid-configuration`];
  return [
    `${origin}/.well-known/oauth-authorization-server${path}`,
    `${origin}/.well-known/openid-configuration${path}`,
    `${origin}${path}/.well-known/openid-configuration`,
    `${origin}${path}/.well-known/oauth-authorization-server`,
  ];
}

/** RFC 9728 well-known Protected Resource Metadata URLs for an MCP server URL. */
export function protectedResourceMetadataUrls(serverUrl: string): string[] {
  const url = new URL(serverUrl);
  const path = url.pathname.replace(/\/+$/, "");
  const root = `${url.origin}/.well-known/oauth-protected-resource`;
  return path ? [`${root}${path}`, root] : [root];
}

export class McpOAuthManager {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private data: TokenFile = { version: 1, tokens: {}, clients: {}, states: {} };
  private readonly pending = new Map<string, PendingFlow>();
  private readonly refreshing = new Map<string, Promise<string | undefined>>();
  private servers?: McpOAuthServers;
  private pruneTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly opts: McpOAuthManagerOptions) {
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.now = opts.now ?? Date.now;
    this.load();
  }

  /** Called by `McpClientManager` to give the manager its server registry. */
  attach(servers: McpOAuthServers): void {
    this.servers = servers;
  }

  get redirectUri(): string {
    return `${this.opts.redirectBaseUrl().replace(/\/+$/, "")}${MCP_OAUTH_CALLBACK_PATH}`;
  }

  /* ------------------------------ persistence ----------------------------- */

  private load(): void {
    const file = this.opts.file;
    if (!file || !existsSync(file)) return;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<TokenFile>;
      this.data = {
        version: 1,
        tokens: raw.tokens && typeof raw.tokens === "object" ? raw.tokens : {},
        clients: raw.clients && typeof raw.clients === "object" ? raw.clients : {},
        states: raw.states && typeof raw.states === "object" ? raw.states : {},
      };
    } catch {
      this.opts.logger?.warn("ignoring unreadable MCP OAuth token store", { file });
    }
  }

  private persist(): void {
    if (this.opts.file) writePrivateJson(this.opts.file, this.data);
  }

  private setState(serverId: string, state: StoredState["state"], lastError: string, issuer?: string): void {
    this.data.states[serverId] = { state, lastError: truncate(lastError), ...(issuer ? { issuer } : {}) };
  }

  /** True when OAuth tokens are stored for `serverId`. */
  hasTokens(serverId: string): boolean {
    return !!this.data.tokens[serverId];
  }

  /* ------------------------------- discovery ------------------------------ */

  private async getJson(url: string, init: RequestInit = {}): Promise<{ status: number; body: Record<string, unknown> | undefined; res: Response }> {
    const res = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS), redirect: "follow" });
    let body: Record<string, unknown> | undefined;
    const text = await res.text().catch(() => "");
    try {
      const parsed: unknown = text ? JSON.parse(text) : undefined;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch {
      // not JSON
    }
    return { status: res.status, body, res };
  }

  private async fetchProtectedResource(url: string): Promise<ProtectedResourceMetadata | undefined> {
    if (!isSecureOAuthUrl(url)) throw new McpOAuthError(`resource_metadata must use HTTPS (or loopback/Tailscale HTTP): ${url}`, "discovery");
    try {
      const { status, body } = await this.getJson(url, { headers: { accept: "application/json" } });
      if (status !== 200 || !body) return undefined;
      const servers = Array.isArray(body.authorization_servers) ? body.authorization_servers.filter((s): s is string => typeof s === "string" && !!s) : [];
      if (!servers.length) return undefined;
      return {
        resource: typeof body.resource === "string" ? body.resource : "",
        authorizationServers: servers,
        scopesSupported: splitScopes(body.scopes_supported),
      };
    } catch (e) {
      if (e instanceof McpOAuthError) throw e;
      return undefined;
    }
  }

  private async fetchAuthServerMetadata(issuer: string): Promise<AuthorizationServerMetadata> {
    requireSecureUrl(issuer, "authorization server issuer");
    for (const url of authServerMetadataUrls(issuer)) {
      let body: Record<string, unknown> | undefined;
      try {
        const r = await this.getJson(url, { headers: { accept: "application/json" } });
        if (r.status !== 200) continue;
        body = r.body;
      } catch {
        continue;
      }
      if (!body || typeof body.authorization_endpoint !== "string") continue;
      const methods = splitScopes(body.code_challenge_methods_supported);
      if (methods.length && !methods.includes("S256")) {
        throw new McpOAuthError(`authorization server ${issuer} does not support PKCE S256`, "discovery");
      }
      return {
        issuer: typeof body.issuer === "string" && body.issuer ? body.issuer : issuer,
        authorizationEndpoint: requireSecureUrl(body.authorization_endpoint, "authorization_endpoint"),
        tokenEndpoint: requireSecureUrl(body.token_endpoint, "token_endpoint"),
        ...(typeof body.registration_endpoint === "string" ? { registrationEndpoint: requireSecureUrl(body.registration_endpoint, "registration_endpoint") } : {}),
        ...(typeof body.revocation_endpoint === "string" && isSecureOAuthUrl(body.revocation_endpoint) ? { revocationEndpoint: body.revocation_endpoint } : {}),
        scopesSupported: splitScopes(body.scopes_supported),
      };
    }
    throw new McpOAuthError(`no OAuth authorization server metadata found for ${issuer}`, "discovery");
  }

  /** Discover the protected resource and its authorization server for an MCP server URL. */
  async discover(serverUrl: string): Promise<McpOAuthDiscovery> {
    if (!isSecureOAuthUrl(serverUrl)) throw new McpOAuthError(`OAuth needs an HTTPS MCP server URL (or loopback/Tailscale HTTP): ${serverUrl}`, "discovery");
    let challenge: Record<string, string> = {};
    try {
      const probe = await this.fetchImpl(serverUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "ping" }),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (probe.status === 401) challenge = parseWwwAuthenticate(probe.headers.get("www-authenticate"));
      await probe.body?.cancel().catch(() => undefined);
    } catch {
      // unreachable probe: still try well-known metadata
    }
    const challengeScopes = splitScopes(challenge.scope);
    let prm: ProtectedResourceMetadata | undefined;
    let resourceMetadataUrl: string | undefined;
    const candidates = [...(challenge.resource_metadata ? [challenge.resource_metadata] : []), ...protectedResourceMetadataUrls(serverUrl)];
    for (const url of candidates) {
      prm = await this.fetchProtectedResource(url);
      if (prm) {
        resourceMetadataUrl = url;
        break;
      }
    }
    // Pre-RFC 9728 servers (MCP 2025-03-26): the MCP server's origin is the authorization server.
    const issuer = prm?.authorizationServers[0] ?? new URL(serverUrl).origin;
    const authServer = await this.fetchAuthServerMetadata(issuer);
    return {
      resource: prm?.resource || serverUrl,
      ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
      challengeScopes,
      resourceScopes: prm?.scopesSupported ?? [],
      authServer,
    };
  }

  /* ------------------------------ registration ---------------------------- */

  private async clientFor(cfg: McpServerConfig, as: AuthorizationServerMetadata, redirectUri: string): Promise<{ clientId: string; clientSecret?: string }> {
    if (cfg.oauth?.clientId) return { clientId: cfg.oauth.clientId };
    const cached = this.data.clients[cfg.id];
    if (cached && cached.issuer === as.issuer && cached.redirectUri === redirectUri) {
      return { clientId: cached.clientId, ...(cached.clientSecret ? { clientSecret: cached.clientSecret } : {}) };
    }
    if (!as.registrationEndpoint) {
      throw new McpOAuthError(`${as.issuer} does not support dynamic client registration; set oauth.clientId for '${cfg.id}'`, "registration");
    }
    const { status, body } = await this.getJson(as.registrationEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_name: cfg.oauth?.clientName ?? "Helm",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    if (status < 200 || status >= 300 || typeof body?.client_id !== "string" || !body.client_id) {
      const detail = typeof body?.error_description === "string" ? body.error_description : typeof body?.error === "string" ? body.error : `HTTP ${status}`;
      throw new McpOAuthError(`dynamic client registration failed: ${truncate(detail)}`, "registration");
    }
    const client: StoredClient = {
      issuer: as.issuer,
      redirectUri,
      clientId: body.client_id,
      ...(typeof body.client_secret === "string" && body.client_secret ? { clientSecret: body.client_secret } : {}),
      registeredAt: this.now(),
    };
    this.data.clients[cfg.id] = client;
    this.persist();
    return { clientId: client.clientId, ...(client.clientSecret ? { clientSecret: client.clientSecret } : {}) };
  }

  /* -------------------------------- sign-in ------------------------------- */

  private prunePending(): void {
    const now = this.now();
    for (const [state, flow] of this.pending) if (flow.expiresAt <= now) this.pending.delete(state);
    if (!this.pending.size && this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = undefined;
    }
  }

  /** Begin the authorization-code + PKCE flow; returns the URL to open in the user's browser. */
  async startAuth(cfg: McpServerConfig, scopesOverride?: string[]): Promise<{ authorizeUrl: string; state: string; redirectUri: string; expiresAt: string }> {
    if (cfg.transport !== "http" || !cfg.url) throw new McpOAuthError(`MCP server '${cfg.id}' is not an HTTP server; OAuth needs the HTTP transport`, "not_configured");
    if (cfg.oauth && !cfg.oauth.enabled) throw new McpOAuthError(`OAuth is disabled for MCP server '${cfg.id}'`, "not_configured");
    this.prunePending();
    const redirectUri = this.redirectUri;
    let discovery: McpOAuthDiscovery;
    let client: { clientId: string; clientSecret?: string };
    try {
      discovery = await this.discover(cfg.url);
      client = await this.clientFor(cfg, discovery.authServer, redirectUri);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.setState(cfg.id, "error", message);
      this.persist();
      throw e instanceof McpOAuthError ? e : new McpOAuthError(message, "discovery");
    }
    const as = discovery.authServer;
    const scopes = scopesOverride?.length ? scopesOverride
      : cfg.oauth?.scopes.length ? cfg.oauth.scopes
      : discovery.challengeScopes.length ? discovery.challengeScopes
      : discovery.resourceScopes.length ? discovery.resourceScopes
      : as.scopesSupported;
    const state = randomUrlToken(32);
    const codeVerifier = randomUrlToken(32);
    const expiresAt = this.now() + MCP_OAUTH_PENDING_TTL_MS;
    this.pending.set(state, {
      serverId: cfg.id,
      serverUrl: cfg.url,
      codeVerifier,
      redirectUri,
      clientId: client.clientId,
      ...(client.clientSecret ? { clientSecret: client.clientSecret } : {}),
      issuer: as.issuer,
      tokenEndpoint: as.tokenEndpoint,
      ...(as.revocationEndpoint ? { revocationEndpoint: as.revocationEndpoint } : {}),
      resource: discovery.resource,
      scopes,
      expiresAt,
    });
    this.pruneTimer ??= setInterval(() => this.prunePending(), 60_000);
    (this.pruneTimer as { unref?: () => void }).unref?.();
    const url = new URL(as.authorizationEndpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", client.clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("code_challenge", pkceChallenge(codeVerifier));
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("state", state);
    if (scopes.length) url.searchParams.set("scope", scopes.join(" "));
    url.searchParams.set("resource", discovery.resource);
    return { authorizeUrl: url.toString(), state, redirectUri, expiresAt: new Date(expiresAt).toISOString() };
  }

  private async tokenRequest(endpoint: string, params: Record<string, string | undefined>): Promise<{ status: number; body: Record<string, unknown> | undefined }> {
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") form.set(k, v);
    const { status, body } = await this.getJson(endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: form.toString(),
    });
    return { status, body };
  }

  private tokensFrom(body: Record<string, unknown> | undefined, base: Omit<StoredTokens, "accessToken" | "refreshToken" | "expiresAt" | "scopes" | "obtainedAt">, previous?: StoredTokens, requestedScopes: string[] = []): StoredTokens {
    if (typeof body?.access_token !== "string" || !body.access_token) throw new McpOAuthError("token endpoint returned no access_token", "token");
    const type = typeof body.token_type === "string" ? body.token_type.toLowerCase() : "bearer";
    if (type !== "bearer") throw new McpOAuthError(`unsupported token_type '${truncate(String(body.token_type), 40)}'`, "token");
    const expiresIn = Number(body.expires_in);
    const scopes = splitScopes(body.scope);
    const refreshToken = typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : previous?.refreshToken;
    return {
      ...base,
      accessToken: body.access_token,
      ...(refreshToken ? { refreshToken } : {}),
      ...(Number.isFinite(expiresIn) && expiresIn > 0 ? { expiresAt: this.now() + expiresIn * 1000 } : {}),
      scopes: scopes.length ? scopes : previous?.scopes ?? requestedScopes,
      obtainedAt: this.now(),
    };
  }

  private oauthErrorText(status: number, body: Record<string, unknown> | undefined): string {
    const code = typeof body?.error === "string" ? body.error : `HTTP ${status}`;
    const desc = typeof body?.error_description === "string" ? `: ${body.error_description}` : "";
    return truncate(`${code}${desc}`);
  }

  /** Handle the browser redirect to `/api/mcp/oauth/callback`. Each `state` is single-use. */
  async handleCallback(query: URLSearchParams | Record<string, string | undefined>): Promise<McpOAuthCallbackResult> {
    const get = (k: string) => (query instanceof URLSearchParams ? query.get(k) ?? undefined : query[k]) || undefined;
    const state = get("state");
    const flow = state ? this.pending.get(state) : undefined;
    if (state) this.pending.delete(state);
    if (!flow) return { ok: false, error: "This sign-in link is invalid, expired, or was already used. Start sign-in again from Helm." };
    const serverName = this.servers?.get(flow.serverId)?.name || flow.serverId;
    const fail = (message: string): McpOAuthCallbackResult => {
      this.setState(flow.serverId, "error", message, flow.issuer);
      this.persist();
      return { ok: false, serverId: flow.serverId, serverName, error: message };
    };
    if (flow.expiresAt <= this.now()) return fail("Sign-in took too long (more than 10 minutes). Start again.");
    const error = get("error");
    if (error) return fail(truncate(`${error}${get("error_description") ? `: ${get("error_description")}` : ""}`));
    const iss = get("iss");
    if (iss && iss.replace(/\/+$/, "") !== flow.issuer.replace(/\/+$/, "")) return fail("Authorization response came from an unexpected issuer");
    const code = get("code");
    if (!code) return fail("Authorization response had no code");
    let tokens: StoredTokens;
    try {
      const { status, body } = await this.tokenRequest(flow.tokenEndpoint, {
        grant_type: "authorization_code",
        code,
        redirect_uri: flow.redirectUri,
        client_id: flow.clientId,
        client_secret: flow.clientSecret,
        code_verifier: flow.codeVerifier,
        resource: flow.resource,
      });
      if (status < 200 || status >= 300) return fail(`Token exchange failed (${this.oauthErrorText(status, body)})`);
      tokens = this.tokensFrom(body, {
        issuer: flow.issuer,
        tokenEndpoint: flow.tokenEndpoint,
        ...(flow.revocationEndpoint ? { revocationEndpoint: flow.revocationEndpoint } : {}),
        clientId: flow.clientId,
        ...(flow.clientSecret ? { clientSecret: flow.clientSecret } : {}),
        resource: flow.resource,
        serverUrl: flow.serverUrl,
      }, undefined, flow.scopes);
    } catch (e) {
      return fail(`Token exchange failed (${e instanceof Error ? e.message : String(e)})`);
    }
    this.data.tokens[flow.serverId] = tokens;
    delete this.data.states[flow.serverId];
    this.persist();
    this.servers?.resetConnection(flow.serverId);
    this.opts.logger?.info("MCP OAuth sign-in complete", { serverId: flow.serverId, issuer: flow.issuer, scopes: tokens.scopes.join(" ") });
    return { ok: true, serverId: flow.serverId, serverName };
  }

  /* ------------------------------ token access ---------------------------- */

  /**
   * A usable access token for `serverId`, refreshing it first when it is within 60s of expiry (or
   * `forceRefresh`). Concurrent refreshes for a server share one token request, so a rotating
   * refresh token is never spent twice. `rejectedToken` (the token a server just answered 401 to)
   * skips the refresh when another caller already replaced it.
   *
   * Returns `undefined` when there are no tokens; throws `McpOAuthError("expired")` when the
   * authorization server rejects the refresh (tokens are cleared and the user must sign in again).
   */
  async getValidAccessToken(serverId: string, opts: { forceRefresh?: boolean; rejectedToken?: string } = {}): Promise<string | undefined> {
    const inflight = this.refreshing.get(serverId);
    if (inflight) return inflight;
    const tokens = this.data.tokens[serverId];
    if (!tokens) return undefined;
    const serverUrl = this.servers?.get(serverId)?.url;
    if (serverUrl && tokens.serverUrl !== serverUrl) return undefined;
    if (opts.rejectedToken !== undefined && opts.rejectedToken !== tokens.accessToken) return tokens.accessToken;
    const fresh = tokens.expiresAt === undefined || tokens.expiresAt - this.now() > EXPIRY_SKEW_MS;
    if (fresh && !opts.forceRefresh) return tokens.accessToken;
    if (!tokens.refreshToken) {
      this.expire(serverId, tokens.issuer, "Access token expired and no refresh token was issued. Sign in again.");
      throw new McpOAuthError(`OAuth session for '${serverId}' expired; sign in again`, "expired");
    }
    const run = this.refresh(serverId, tokens).finally(() => this.refreshing.delete(serverId));
    this.refreshing.set(serverId, run);
    return run;
  }

  private expire(serverId: string, issuer: string, message: string, tokens?: StoredTokens): void {
    // A sign-in that completed while this refresh was in flight keeps its new tokens.
    if (tokens && this.data.tokens[serverId] !== tokens) return;
    delete this.data.tokens[serverId];
    this.setState(serverId, "expired", message, issuer);
    this.persist();
    this.servers?.resetConnection(serverId);
  }

  private async refresh(serverId: string, tokens: StoredTokens): Promise<string> {
    const { status, body } = await this.tokenRequest(tokens.tokenEndpoint, {
      grant_type: "refresh_token",
      refresh_token: tokens.refreshToken,
      client_id: tokens.clientId,
      client_secret: tokens.clientSecret,
      resource: tokens.resource,
    });
    if (status === 400 || status === 401) {
      const detail = this.oauthErrorText(status, body);
      this.expire(serverId, tokens.issuer, `Refresh failed (${detail}). Sign in again.`, tokens);
      this.opts.logger?.warn("MCP OAuth refresh rejected; sign-in required", { serverId, error: detail });
      throw new McpOAuthError(`OAuth session for '${serverId}' expired (${detail}); sign in again`, "expired");
    }
    if (status < 200 || status >= 300) throw new McpOAuthError(`OAuth token refresh for '${serverId}' failed (${this.oauthErrorText(status, body)})`, "token");
    const { accessToken: _a, refreshToken: _r, expiresAt: _e, scopes: _s, obtainedAt: _o, ...base } = tokens;
    const next = this.tokensFrom(body, base, tokens);
    // Only commit if nobody disconnected / re-signed-in while the request was in flight.
    if (this.data.tokens[serverId] === tokens) {
      this.data.tokens[serverId] = next;
      delete this.data.states[serverId];
      this.persist();
    }
    return next.accessToken;
  }

  /** `mcp.oauth.refresh`: refresh now and report the resulting status. */
  async refreshNow(serverId: string): Promise<McpOAuthStatus> {
    if (!this.data.tokens[serverId]) throw new McpOAuthError(`MCP server '${serverId}' is not signed in`, "not_configured");
    try {
      await this.getValidAccessToken(serverId, { forceRefresh: true });
    } catch (e) {
      if (!(e instanceof McpOAuthError && e.code === "expired")) throw e;
    }
    return this.status(serverId);
  }

  /** Sign out: best-effort RFC 7009 revocation, then forget tokens and the registered client. */
  async disconnect(serverId: string): Promise<void> {
    for (const [state, flow] of this.pending) if (flow.serverId === serverId) this.pending.delete(state);
    const tokens = this.data.tokens[serverId];
    const hadAny = !!tokens || !!this.data.clients[serverId] || !!this.data.states[serverId];
    delete this.data.tokens[serverId];
    delete this.data.clients[serverId];
    delete this.data.states[serverId];
    if (hadAny) this.persist();
    this.servers?.resetConnection(serverId);
    if (!tokens?.revocationEndpoint) return;
    const revoke = (token: string | undefined, hint: string) => token
      ? this.tokenRequest(tokens.revocationEndpoint!, { token, token_type_hint: hint, client_id: tokens.clientId, client_secret: tokens.clientSecret })
        .catch(() => undefined)
      : Promise.resolve(undefined);
    await Promise.all([revoke(tokens.refreshToken, "refresh_token"), revoke(tokens.accessToken, "access_token")]);
  }

  /* -------------------------------- status -------------------------------- */

  status(serverId: string): McpOAuthStatus {
    const cfg = this.servers?.get(serverId);
    const tokens = this.data.tokens[serverId];
    const stored = this.data.states[serverId];
    let pendingFlow: PendingFlow | undefined;
    const now = this.now();
    for (const flow of this.pending.values()) if (flow.serverId === serverId && flow.expiresAt > now) pendingFlow = flow;
    const usable = tokens && (!cfg?.url || tokens.serverUrl === cfg.url);
    const live = usable && (tokens.refreshToken || tokens.expiresAt === undefined || tokens.expiresAt > now);
    const state: McpOAuthState = pendingFlow ? "pending"
      : live ? "authorized"
      : usable ? "expired"
      : stored?.state ?? "disconnected";
    return {
      serverId,
      enabled: cfg ? cfg.transport === "http" && (cfg.oauth?.enabled ?? false) : !!tokens,
      state,
      scopes: tokens?.scopes ?? pendingFlow?.scopes ?? [],
      expiresAt: tokens?.expiresAt !== undefined ? new Date(tokens.expiresAt).toISOString() : null,
      hasRefreshToken: !!tokens?.refreshToken,
      authorizationServer: tokens?.issuer ?? pendingFlow?.issuer ?? stored?.issuer ?? null,
      lastError: state === "authorized" || state === "pending" ? null : stored?.lastError ?? (usable ? "Access token expired" : null),
    };
  }

  /** Statuses for every HTTP server with OAuth enabled or with OAuth state on file. */
  statuses(serverId?: string): McpOAuthStatus[] {
    if (serverId) return [this.status(serverId)];
    const ids = new Set<string>();
    for (const cfg of this.servers?.list() ?? []) if (cfg.transport === "http" && cfg.oauth?.enabled) ids.add(cfg.id);
    for (const id of [...Object.keys(this.data.tokens), ...Object.keys(this.data.states)]) if (!this.servers || this.servers.get(id)) ids.add(id);
    for (const flow of this.pending.values()) ids.add(flow.serverId);
    return [...ids].sort().map((id) => this.status(id));
  }

  close(): void {
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    this.pruneTimer = undefined;
    this.pending.clear();
  }
}
