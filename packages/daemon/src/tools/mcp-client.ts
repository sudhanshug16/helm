import { McpServerConfig } from "@helm/protocol";
import { existsSync, readFileSync } from "node:fs";
import { writePrivateJson } from "../config";
import { SecretStore } from "../secrets";
import { childEnv } from "../util/child-path";
import { errorMessage, type Logger } from "../util/log";
import { killBeforeHelmd } from "../util/oom";
import { parseSse } from "../util/sse";
import { McpOAuthError, type McpOAuthManager } from "./mcp-oauth";

export const MCP_PROTOCOL_VERSION = "2025-06-18";

/** Limit for each HTTP handshake step; the same as the stdio default for a request. */
const HANDSHAKE_TIMEOUT_MS = 60_000;

export { McpServerConfig };

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  /** Raw `_meta` declared on the tool (e.g. MCP Apps `_meta.ui.resourceUri`). */
  _meta?: Record<string, unknown>;
}

export interface McpResourceContent {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
  _meta?: Record<string, unknown>;
}

export interface McpResourceReadResult {
  contents: McpResourceContent[];
}

export interface McpCallResult {
  content: { type: string; text?: string; [k: string]: unknown }[];
  structuredContent?: unknown;
  isError?: boolean;
  /** Raw `_meta` returned by the server (e.g. Helm's `_meta.helm` cost telemetry). */
  _meta?: Record<string, unknown>;
  /** Alias of `_meta` for callers that prefer a non-underscored field. */
  meta?: Record<string, unknown>;
}

export interface McpCallOptions {
  /** Sent as `_meta` inside the `tools/call` params (MCP request metadata). */
  meta?: Record<string, unknown>;
  /** Per-call timeout; rejects with a timeout error when exceeded. */
  timeoutMs?: number;
  /** Aborts the call (the server is not notified; the result is discarded). */
  signal?: AbortSignal;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface RequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

interface Connection {
  request(method: string, params?: unknown, opts?: RequestOptions): Promise<unknown>;
  notify(method: string, params?: unknown, opts?: RequestOptions): Promise<void>;
  close(): void;
}

function abortError(method: string, signal?: AbortSignal): Error {
  const reason = signal?.reason;
  return reason instanceof Error ? reason : new Error(`MCP ${method} aborted`);
}

class McpTimeoutError extends Error {
  constructor(readonly method: string) {
    super(`MCP ${method} timed out`);
    this.name = "McpTimeoutError";
  }
}

/** Run `fn` with a combined timeout + caller abort signal (HTTP transport). */
async function withDeadline<T>(method: string, opts: RequestOptions, fn: (signal?: AbortSignal) => Promise<T>): Promise<T> {
  if (!opts.timeoutMs && !opts.signal) return fn(undefined);
  if (opts.signal?.aborted) throw abortError(method, opts.signal);
  const controller = new AbortController();
  let timedOut = false;
  const timer = opts.timeoutMs ? setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`MCP ${method} timed out`));
  }, opts.timeoutMs) : undefined;
  const onAbort = () => controller.abort(opts.signal?.reason ?? new Error(`MCP ${method} aborted`));
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await fn(controller.signal);
  } catch (e) {
    if (timedOut) throw new McpTimeoutError(method);
    if (opts.signal?.aborted) throw abortError(method, opts.signal);
    throw e;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

/** Dynamic `Authorization` for an HTTP MCP connection (OAuth). */
export interface HttpConnectionAuth {
  /** Current `Authorization` header value (e.g. `Bearer …`), or undefined to send none. */
  getAuthHeader?: () => Promise<string | undefined>;
  /**
   * Called once when the server answers 401, with the header that was rejected. Returns a new
   * header to retry with once, or undefined to give up.
   */
  onUnauthorized?: (rejected: string | undefined) => Promise<string | undefined>;
  /** Appended to the 401 error, e.g. `OAuth sign-in required for 'linear'`. */
  unauthorizedHint?: () => string | undefined;
}

/**
 * MCP Streamable HTTP (2025-06-18): HTTP 404 for a request carrying `Mcp-Session-Id`
 * means the server dropped the session (e.g. after a restart) and the client must
 * re-initialize a fresh session without the stale header.
 */
class McpSessionExpiredError extends Error {
  constructor(method: string) {
    super(`MCP HTTP 404 for ${method}`);
    this.name = "McpSessionExpiredError";
  }
}

class HttpConnection implements Connection {
  private sessionId?: string;
  private nextId = 1;
  private lastAuth?: string;

  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
    private readonly fetchImpl: typeof fetch,
    private readonly auth: HttpConnectionAuth = {},
  ) {}

  /** Static headers plus the dynamic `Authorization` (which replaces a static one, without mutating it). */
  private headersWith(auth: string | undefined, extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    for (const [k, v] of Object.entries(this.headers)) if (!(auth && k.toLowerCase() === "authorization")) headers[k] = v;
    if (auth) headers.authorization = auth;
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    return headers;
  }

  private async post(message: Record<string, unknown>, signal?: AbortSignal, auth?: string): Promise<Response> {
    const headers = this.headersWith(auth, {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
    });
    const res = await this.fetchImpl(this.url, { method: "POST", headers, body: JSON.stringify(message), ...(signal ? { signal } : {}) });
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    return res;
  }

  /** POST with the current auth; on 401, ask `onUnauthorized` once for a new header and retry once. */
  private async postAuthed(message: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    let auth = await this.auth.getAuthHeader?.();
    let res = await this.post(message, signal, auth);
    if (res.status === 401 && this.auth.onUnauthorized) {
      await res.body?.cancel().catch(() => undefined);
      const next = await this.auth.onUnauthorized(auth);
      if (next) {
        auth = next;
        res = await this.post(message, signal, auth);
      }
    }
    this.lastAuth = auth;
    return res;
  }

  async request(method: string, params?: unknown, opts: RequestOptions = {}): Promise<unknown> {
    return withDeadline(method, opts, (signal) => this.send(method, params, signal));
  }

  private async send(method: string, params: unknown, signal: AbortSignal | undefined): Promise<unknown> {
    const id = this.nextId++;
    const sentSessionId = this.sessionId;
    const res = await this.postAuthed({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }, signal);
    if (res.status === 401) {
      await res.body?.cancel().catch(() => undefined);
      const hint = this.auth.unauthorizedHint?.();
      throw new Error(`MCP HTTP 401${hint ? ` (${hint})` : ""} for ${method}`);
    }
    if (res.status === 404 && sentSessionId && method !== "initialize") {
      await res.body?.cancel().catch(() => undefined);
      if (this.sessionId === sentSessionId) this.sessionId = undefined;
      throw new McpSessionExpiredError(method);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`MCP HTTP ${res.status} for ${method}`);
    }
    const type = res.headers.get("content-type") ?? "";
    let msg: JsonRpcResponse | undefined;
    if (type.includes("text/event-stream")) {
      for await (const ev of parseSse(res.body)) {
        if (!ev.data) continue;
        const parsed = JSON.parse(ev.data) as JsonRpcResponse | JsonRpcResponse[];
        const found = (Array.isArray(parsed) ? parsed : [parsed]).find((m) => m.id === id);
        if (found) {
          msg = found;
          break;
        }
      }
    } else {
      const parsed = (await res.json()) as JsonRpcResponse | JsonRpcResponse[];
      msg = (Array.isArray(parsed) ? parsed : [parsed]).find((m) => m.id === id);
    }
    if (!msg) throw new Error(`MCP: no response for ${method}`);
    if (msg.error) throw new Error(`MCP ${method} failed: ${msg.error.message}`);
    return msg.result;
  }

  async notify(method: string, params?: unknown, opts: RequestOptions = {}): Promise<void> {
    await withDeadline(method, opts, async (signal) => {
      const res = await this.postAuthed({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) }, signal);
      await res.body?.cancel().catch(() => undefined);
    });
  }

  close(): void {
    if (!this.sessionId) return;
    void this.fetchImpl(this.url, { method: "DELETE", headers: this.headersWith(this.lastAuth) }).catch(() => undefined);
  }
}

class StdioConnection implements Connection {
  private readonly proc: ReturnType<typeof Bun.spawn>;
  private readonly pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  private nextId = 1;
  private closed = false;

  constructor(cfg: McpServerConfig, env: Record<string, string>, private readonly onClosed?: () => void) {
    this.proc = Bun.spawn([cfg.command as string, ...cfg.args], {
      cwd: cfg.cwd,
      env: childEnv({ ...process.env, ...env }, cfg.command as string),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    killBeforeHelmd(this.proc.pid);
    void this.readLoop();
    void this.proc.exited.then(() => this.fail(new Error("MCP server exited")));
  }

  private fail(err: Error): void {
    const wasClosed = this.closed;
    this.closed = true;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    if (!wasClosed) this.onClosed?.();
  }

  private async readLoop(): Promise<void> {
    const stdout = this.proc.stdout as ReadableStream<Uint8Array>;
    const reader = stdout.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line) as JsonRpcResponse;
            if (typeof msg.id === "number" && this.pending.has(msg.id)) {
              const p = this.pending.get(msg.id)!;
              this.pending.delete(msg.id);
              if (msg.error) p.reject(new Error(msg.error.message));
              else p.resolve(msg.result);
            }
          } catch {
            // ignore non-JSON log lines
          }
        }
      }
    } catch {
      // stream closed
    }
  }

  private write(message: Record<string, unknown>): void {
    const stdin = this.proc.stdin as { write(s: string): void; flush?(): void };
    stdin.write(`${JSON.stringify(message)}\n`);
    stdin.flush?.();
  }

  request(method: string, params?: unknown, opts: RequestOptions = {}): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("MCP server is not running"));
    if (opts.signal?.aborted) return Promise.reject(abortError(method, opts.signal));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(abortError(method, opts.signal));
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        opts.signal?.removeEventListener("abort", onAbort);
        reject(new Error(`MCP ${method} timed out`));
      }, opts.timeoutMs ?? 60_000);
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      const settle = () => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
      };
      this.pending.set(id, {
        resolve: (v) => (settle(), resolve(v)),
        reject: (e) => (settle(), reject(e)),
      });
      this.write({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  async notify(method: string, params?: unknown): Promise<void> {
    if (!this.closed) this.write({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
  }

  close(): void {
    this.closed = true;
    try {
      this.proc.kill();
    } catch {
      // already gone
    }
  }
}

/**
 * Registry + client for user/agent-registered MCP servers (stdio and
 * Streamable HTTP). Configs persist locally (`<dataDir>/mcp-servers.json`)
 * and hold only credential references.
 */
export class McpClientManager {
  private servers = new Map<string, McpServerConfig>();
  private readonly connections = new Map<string, Promise<Connection>>();
  private readonly toolCache = new Map<string, McpToolInfo[]>();
  /** Last background `tools/list` attempt per server (see `warmTools`). */
  private readonly warmAttempts = new Map<string, number>();

  constructor(
    private readonly secrets: SecretStore,
    private readonly file?: string,
    private readonly fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
    /** Per-user OAuth 2.1 tokens for HTTP servers. */
    readonly oauth?: McpOAuthManager,
    /** Connection / tool failures go here (`area: "mcp"`, never arguments or results). */
    private readonly logger?: Logger,
    /** Limit for each HTTP handshake step (injectable for tests). */
    private readonly handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS,
  ) {
    oauth?.attach({ get: (id) => this.get(id), list: () => this.list(), resetConnection: (id) => this.disconnect(id) });
    if (file && existsSync(file)) {
      try {
        for (const raw of JSON.parse(readFileSync(file, "utf8")) as unknown[]) {
          const cfg = McpServerConfig.safeParse(raw);
          if (cfg.success) this.servers.set(cfg.data.id, cfg.data);
        }
      } catch {
        // ignore a corrupt registry
      }
    }
  }

  private persist(): void {
    if (!this.file) return;
    writePrivateJson(this.file, [...this.servers.values()]);
  }

  list(): McpServerConfig[] {
    return [...this.servers.values()];
  }

  get(id: string): McpServerConfig | undefined {
    return this.servers.get(id);
  }

  register(input: unknown): McpServerConfig {
    const cfg = McpServerConfig.parse(input);
    for (const [k, v] of [...Object.entries(cfg.env), ...Object.entries(cfg.headers)]) {
      if (/(token|secret|key|password|authorization)/i.test(k) && !/^(env|secret):/.test(v) && !SecretStore.hasEmbeddedRef(v)) {
        throw new Error(`${k} must be an env:VAR or secret:name reference (or embed one, e.g. "Bearer \${secret:name}")`);
      }
    }
    const previous = this.servers.get(cfg.id);
    this.disconnect(cfg.id);
    // Tokens were issued for the old URL; a different server (or OAuth switched off) signs out.
    if (previous && (previous.url !== cfg.url || (previous.oauth?.enabled && cfg.oauth?.enabled === false))) this.forgetOAuth(cfg.id);
    this.servers.set(cfg.id, cfg.name ? cfg : { ...cfg, name: cfg.id });
    this.persist();
    return this.servers.get(cfg.id)!;
  }

  remove(id: string): boolean {
    this.disconnect(id);
    this.forgetOAuth(id);
    const ok = this.servers.delete(id);
    this.persist();
    return ok;
  }

  private forgetOAuth(id: string): void {
    if (this.oauth?.hasTokens(id) || this.oauth?.statuses().some((s) => s.serverId === id)) void this.oauth.disconnect(id).catch(() => undefined);
  }

  private httpAuth(cfg: McpServerConfig): HttpConnectionAuth {
    const oauth = this.oauth;
    if (!oauth || cfg.transport !== "http" || cfg.oauth?.enabled === false) return {};
    const bearer = (token: string | undefined) => (token ? `Bearer ${token}` : undefined);
    const expiredIsNone = (e: unknown) => {
      if (e instanceof McpOAuthError && e.code === "expired") return undefined;
      throw e;
    };
    return {
      getAuthHeader: () => oauth.getValidAccessToken(cfg.id).then(bearer, expiredIsNone),
      onUnauthorized: (rejected) => {
        const rejectedToken = rejected?.replace(/^Bearer\s+/i, "");
        if (!rejectedToken && !oauth.hasTokens(cfg.id)) return Promise.resolve(undefined);
        return oauth.getValidAccessToken(cfg.id, { forceRefresh: true, ...(rejectedToken ? { rejectedToken } : {}) }).then(bearer, expiredIsNone);
      },
      unauthorizedHint: () => (cfg.oauth?.enabled || oauth.statuses().some((s) => s.serverId === cfg.id) ? `OAuth sign-in required for '${cfg.id}'` : undefined),
    };
  }

  private disconnect(id: string): void {
    const conn = this.connections.get(id);
    this.connections.delete(id);
    this.toolCache.delete(id);
    this.warmAttempts.delete(id);
    void conn?.then((c) => c.close()).catch(() => undefined);
  }

  private invalidateIfSame(id: string, connPromise: Promise<Connection>): void {
    if (this.connections.get(id) !== connPromise) return;
    this.connections.delete(id);
    this.toolCache.delete(id);
    this.warmAttempts.delete(id);
    void connPromise.then((c) => c.close()).catch(() => undefined);
  }

  private connect(id: string): Promise<Connection> {
    const existing = this.connections.get(id);
    if (existing) return existing;
    const cfg = this.servers.get(id);
    if (!cfg) return Promise.reject(new Error(`unknown MCP server ${id}`));
    if (!cfg.enabled) return Promise.reject(new Error(`MCP server ${id} is disabled`));
    let p!: Promise<Connection>;
    p = (async () => {
      const conn: Connection =
        cfg.transport === "http"
          ? new HttpConnection(cfg.url as string, this.secrets.resolveRecord(cfg.headers), this.fetchImpl, this.httpAuth(cfg))
          : new StdioConnection(cfg, this.secrets.resolveRecord(cfg.env), () => this.invalidateIfSame(id, p));
      // Stdio keeps its own default request timeout.
      const limit: RequestOptions = cfg.transport === "http" ? { timeoutMs: this.handshakeTimeoutMs } : {};
      try {
        await conn.request("initialize", {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            extensions: {
              "io.modelcontextprotocol/ui": {
                mimeTypes: ["text/html;profile=mcp-app"],
              },
            },
          },
          clientInfo: { name: "helmd", version: "0.1.0" },
        }, limit);
        await conn.notify("notifications/initialized", undefined, limit);
      } catch (e) {
        if (e instanceof McpTimeoutError) throw new Error(`MCP server '${id}' did not respond to ${e.method} (timed out)`);
        throw e;
      }
      return conn;
    })();
    this.connections.set(id, p);
    const startedAt = Date.now();
    p.then(
      () => this.logger?.info("mcp server connected", { area: "mcp", serverId: id, transport: cfg.transport, latencyMs: Date.now() - startedAt }),
      (e) => {
        if (this.connections.get(id) === p) this.connections.delete(id);
        this.logger?.warn("mcp server connect failed", { area: "mcp", serverId: id, transport: cfg.transport, error: errorMessage(e) });
      },
    );
    return p;
  }

  /**
   * Wait for a connection, but let a caller stop at its own `deadline` or `signal`.
   * The handshake is shared, so it keeps running for other callers up to its own limit.
   */
  private waitForConnection(
    id: string,
    conn: Promise<Connection>,
    deadline?: number,
    signal?: AbortSignal,
  ): Promise<Connection> {
    if (deadline === undefined && !signal) return conn;
    if (signal?.aborted) return Promise.reject(new Error(`MCP server '${id}' connection cancelled`));
    if (deadline !== undefined && Date.now() >= deadline) {
      return Promise.reject(new Error(`MCP server '${id}' did not respond while connecting (timed out)`));
    }
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(new Error(`MCP server '${id}' connection cancelled`));
      };
      const timer = deadline !== undefined
        ? setTimeout(() => {
            cleanup();
            reject(new Error(`MCP server '${id}' did not respond while connecting (timed out)`));
          }, Math.max(1, deadline - Date.now()))
        : undefined;
      signal?.addEventListener("abort", onAbort, { once: true });
      void conn.then(
        (c) => { cleanup(); resolve(c); },
        (e) => { cleanup(); reject(e); },
      );
    });
  }

  /**
   * Run one operation against server `id`; if the Streamable HTTP server answers
   * 404 for a stale `Mcp-Session-Id` (e.g. after the server restarted), drop the
   * cached connection, re-initialize a fresh session, and retry once.
   */
  private async withSessionRetry<T>(
    id: string,
    op: (conn: Connection) => Promise<T>,
    opts: { signal?: AbortSignal; deadline?: number } = {},
  ): Promise<T> {
    const connPromise = this.connect(id);
    // Stdio servers do not use the HTTP handshake limit or the caller's deadline while starting.
    const connectDeadline = this.servers.get(id)?.transport === "http" ? opts.deadline : undefined;
    const conn = await this.waitForConnection(id, connPromise, connectDeadline, opts.signal);
    try {
      return await op(conn);
    } catch (e) {
      if (!(e instanceof McpSessionExpiredError)) throw e;
      this.invalidateIfSame(id, connPromise);
      if (opts.signal?.aborted || (opts.deadline !== undefined && Date.now() >= opts.deadline)) throw e;
      this.logger?.info("mcp session expired; re-initializing", { area: "mcp", serverId: id });
      const fresh = await this.waitForConnection(id, this.connect(id), connectDeadline, opts.signal);
      return op(fresh);
    }
  }

  async discoverTools(
    id: string,
    opts: { refresh?: boolean; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<McpToolInfo[]> {
    if (!opts.refresh && this.toolCache.has(id)) return this.toolCache.get(id)!;
    const startedAt = Date.now();
    const deadline = opts.timeoutMs !== undefined ? startedAt + opts.timeoutMs : undefined;
    const tools = await this.withSessionRetry(
      id,
      async (conn) => {
        const list: McpToolInfo[] = [];
        let cursor: string | undefined;
        do {
          const remaining = deadline !== undefined ? deadline - Date.now() : undefined;
          if (remaining !== undefined && remaining <= 0) {
            throw new McpTimeoutError("tools/list");
          }
          const page = (await conn.request("tools/list", cursor ? { cursor } : {}, {
            ...(remaining !== undefined ? { timeoutMs: Math.max(1, remaining) } : {}),
            ...(opts.signal ? { signal: opts.signal } : {}),
          })) as { tools?: McpToolInfo[]; nextCursor?: string };
          list.push(...(page.tools ?? []));
          cursor = page.nextCursor;
        } while (cursor);
        return list;
      },
      { signal: opts.signal, deadline },
    );
    this.toolCache.set(id, tools);
    return tools;
  }

  /** Tools discovered for `id` since its last (re)connect, without connecting. */
  cachedTools(id: string): readonly McpToolInfo[] | undefined {
    return this.toolCache.get(id);
  }

  /**
   * Discover `id`'s tools in the background so later prompts can list them
   * (`cachedTools`). Never blocks; a failed attempt is retried after `retryMs`.
   */
  warmTools(id: string, retryMs = 5 * 60_000): void {
    if (this.toolCache.has(id) || !this.servers.get(id)?.enabled) return;
    const now = Date.now();
    const last = this.warmAttempts.get(id);
    if (last !== undefined && last <= now && now - last < retryMs) return;
    this.warmAttempts.set(id, now);
    void this.discoverTools(id).catch(() => undefined);
  }

  /**
   * Call one MCP tool. `opts.meta` travels as `_meta` in the `tools/call`
   * params; any `_meta` the server returns is surfaced on the result as both
   * `_meta` and `meta`.
   */
  async callTool(id: string, tool: string, args: Record<string, unknown> = {}, opts: McpCallOptions = {}): Promise<McpCallResult> {
    const params: Record<string, unknown> = { name: tool, arguments: args };
    if (opts.meta) params._meta = opts.meta;
    const startedAt = Date.now();
    const deadline = opts.timeoutMs ? startedAt + opts.timeoutMs : undefined;
    let raw: McpCallResult | undefined;
    try {
      raw = (await this.withSessionRetry(
        id,
        (conn) => {
          const remaining = deadline !== undefined ? Math.max(1, deadline - Date.now()) : undefined;
          return conn.request("tools/call", params, { timeoutMs: remaining, signal: opts.signal });
        },
        { signal: opts.signal, deadline },
      )) as McpCallResult | undefined;
    } catch (e) {
      if (!opts.signal?.aborted) this.logger?.warn("mcp tool call failed", { area: "mcp", serverId: id, tool, durationMs: Date.now() - startedAt, error: errorMessage(e) });
      throw e;
    }
    if (raw && typeof raw === "object" && raw.isError) this.logger?.info("mcp tool returned an error result", { area: "mcp", serverId: id, tool, durationMs: Date.now() - startedAt });
    const result: McpCallResult = raw && typeof raw === "object" ? raw : { content: [] };
    if (!Array.isArray(result.content)) result.content = [];
    const meta = result._meta;
    if (meta && typeof meta === "object" && !Array.isArray(meta)) result.meta = meta;
    return result;
  }

  /** Read one MCP resource by URI (e.g. MCP Apps `ui://…` views). */
  async readResource(id: string, uri: string, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<McpResourceReadResult> {
    const startedAt = Date.now();
    const deadline = opts.timeoutMs ? startedAt + opts.timeoutMs : undefined;
    const raw = (await this.withSessionRetry(
      id,
      (conn) => {
        const remaining = deadline !== undefined ? Math.max(1, deadline - Date.now()) : undefined;
        return conn.request("resources/read", { uri }, { timeoutMs: remaining, signal: opts.signal });
      },
      { signal: opts.signal, deadline },
    )) as McpResourceReadResult | undefined;
    const contents = Array.isArray(raw?.contents) ? raw.contents : [];
    return { contents };
  }

  close(): void {
    for (const id of [...this.connections.keys()]) this.disconnect(id);
  }
}
