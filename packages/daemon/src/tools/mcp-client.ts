import { McpServerConfig } from "@helm/protocol";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { SecretStore } from "../secrets";
import { childEnv } from "../util/child-path";
import { parseSse } from "../util/sse";

export const MCP_PROTOCOL_VERSION = "2025-06-18";

export { McpServerConfig };

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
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
  notify(method: string, params?: unknown): Promise<void>;
  close(): void;
}

function abortError(method: string, signal?: AbortSignal): Error {
  const reason = signal?.reason;
  return reason instanceof Error ? reason : new Error(`MCP ${method} aborted`);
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
    if (timedOut) throw new Error(`MCP ${method} timed out`);
    if (opts.signal?.aborted) throw abortError(method, opts.signal);
    throw e;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

class HttpConnection implements Connection {
  private sessionId?: string;
  private nextId = 1;

  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
    private readonly fetchImpl: typeof fetch,
  ) {}

  private async post(message: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      ...this.headers,
    };
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    const res = await this.fetchImpl(this.url, { method: "POST", headers, body: JSON.stringify(message), ...(signal ? { signal } : {}) });
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    return res;
  }

  async request(method: string, params?: unknown, opts: RequestOptions = {}): Promise<unknown> {
    return withDeadline(method, opts, (signal) => this.send(method, params, signal));
  }

  private async send(method: string, params: unknown, signal: AbortSignal | undefined): Promise<unknown> {
    const id = this.nextId++;
    const res = await this.post({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }, signal);
    if (!res.ok) throw new Error(`MCP HTTP ${res.status} for ${method}`);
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

  async notify(method: string, params?: unknown): Promise<void> {
    await this.post({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
  }

  close(): void {
    if (!this.sessionId) return;
    const headers: Record<string, string> = { ...this.headers, "mcp-session-id": this.sessionId };
    void this.fetchImpl(this.url, { method: "DELETE", headers }).catch(() => undefined);
  }
}

class StdioConnection implements Connection {
  private readonly proc: ReturnType<typeof Bun.spawn>;
  private readonly pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  private nextId = 1;
  private closed = false;

  constructor(cfg: McpServerConfig, env: Record<string, string>) {
    this.proc = Bun.spawn([cfg.command as string, ...cfg.args], {
      cwd: cfg.cwd,
      env: childEnv({ ...process.env, ...env }, cfg.command as string),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    void this.readLoop();
    void this.proc.exited.then(() => this.fail(new Error("MCP server exited")));
  }

  private fail(err: Error): void {
    this.closed = true;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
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

  constructor(
    private readonly secrets: SecretStore,
    private readonly file?: string,
    private readonly fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {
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
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileSync(this.file, JSON.stringify([...this.servers.values()], null, 2), { mode: 0o600 });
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
    this.disconnect(cfg.id);
    this.servers.set(cfg.id, cfg.name ? cfg : { ...cfg, name: cfg.id });
    this.persist();
    return this.servers.get(cfg.id)!;
  }

  remove(id: string): boolean {
    this.disconnect(id);
    const ok = this.servers.delete(id);
    this.persist();
    return ok;
  }

  private disconnect(id: string): void {
    const conn = this.connections.get(id);
    this.connections.delete(id);
    this.toolCache.delete(id);
    void conn?.then((c) => c.close()).catch(() => undefined);
  }

  private connect(id: string): Promise<Connection> {
    const existing = this.connections.get(id);
    if (existing) return existing;
    const cfg = this.servers.get(id);
    if (!cfg) return Promise.reject(new Error(`unknown MCP server ${id}`));
    if (!cfg.enabled) return Promise.reject(new Error(`MCP server ${id} is disabled`));
    const p = (async () => {
      const conn: Connection =
        cfg.transport === "http"
          ? new HttpConnection(cfg.url as string, this.secrets.resolveRecord(cfg.headers), this.fetchImpl)
          : new StdioConnection(cfg, this.secrets.resolveRecord(cfg.env));
      await conn.request("initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "helmd", version: "0.1.0" },
      });
      await conn.notify("notifications/initialized");
      return conn;
    })();
    this.connections.set(id, p);
    p.catch(() => this.connections.delete(id));
    return p;
  }

  async discoverTools(id: string, opts: { refresh?: boolean } = {}): Promise<McpToolInfo[]> {
    if (!opts.refresh && this.toolCache.has(id)) return this.toolCache.get(id)!;
    const conn = await this.connect(id);
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    do {
      const page = (await conn.request("tools/list", cursor ? { cursor } : {})) as { tools?: McpToolInfo[]; nextCursor?: string };
      tools.push(...(page.tools ?? []));
      cursor = page.nextCursor;
    } while (cursor);
    this.toolCache.set(id, tools);
    return tools;
  }

  /**
   * Call one MCP tool. `opts.meta` travels as `_meta` in the `tools/call`
   * params; any `_meta` the server returns is surfaced on the result as both
   * `_meta` and `meta`.
   */
  async callTool(id: string, tool: string, args: Record<string, unknown> = {}, opts: McpCallOptions = {}): Promise<McpCallResult> {
    const conn = await this.connect(id);
    const params: Record<string, unknown> = { name: tool, arguments: args };
    if (opts.meta) params._meta = opts.meta;
    const raw = (await conn.request("tools/call", params, { timeoutMs: opts.timeoutMs, signal: opts.signal })) as McpCallResult | undefined;
    const result: McpCallResult = raw && typeof raw === "object" ? raw : { content: [] };
    if (!Array.isArray(result.content)) result.content = [];
    const meta = result._meta;
    if (meta && typeof meta === "object" && !Array.isArray(meta)) result.meta = meta;
    return result;
  }

  close(): void {
    for (const id of [...this.connections.keys()]) this.disconnect(id);
  }
}
