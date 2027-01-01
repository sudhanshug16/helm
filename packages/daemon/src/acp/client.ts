import type { Subprocess } from "bun";
import { OWN_GROUP } from "../continuity/processes";
import { childEnv } from "../util/child-path";
import { killBeforeHelmd } from "../util/oom";

/* -------------------------------------------------------------------------- */
/* ACP wire types (Agent Client Protocol v1, the subset Helm speaks)          */
/* -------------------------------------------------------------------------- */

export const ACP_PROTOCOL_VERSION = 1;

export type AcpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource_link"; uri: string; name: string; mimeType?: string }
  | { type: string; [k: string]: unknown };

export type AcpEnvVariable = { name: string; value: string };
export type AcpHttpHeader = { name: string; value: string };

export type AcpMcpServer =
  | { type: "http"; name: string; url: string; headers: AcpHttpHeader[] }
  | { type: "sse"; name: string; url: string; headers: AcpHttpHeader[] }
  | { name: string; command: string; args: string[]; env: AcpEnvVariable[] };

export interface AcpInitializeResult {
  protocolVersion: number;
  agentCapabilities?: {
    loadSession?: boolean;
    promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
    mcpCapabilities?: { http?: boolean; sse?: boolean };
    [k: string]: unknown;
  };
  authMethods?: { id: string; name: string; description?: string | null }[];
  _meta?: { steering?: { supported?: boolean }; [k: string]: unknown } | null;
  agentInfo?: { name: string; title?: string; version?: string };
}

export interface AcpConfigOption {
  id: string;
  name: string;
  category?: string;
  type?: string;
  currentValue?: unknown;
  options?: { value: string; name?: string }[] | { group?: string; options: { value: string; name?: string }[] }[];
}

export interface AcpNewSessionResult {
  sessionId: string;
  models?: { currentModelId?: string; availableModels?: { modelId: string; name?: string }[] } | null;
  modes?: { currentModeId?: string; availableModes?: { id: string; name?: string }[] } | null;
  configOptions?: AcpConfigOption[] | null;
}

export type AcpStopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";

export interface AcpUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
}

export interface AcpPromptResult {
  stopReason: AcpStopReason;
  usage?: AcpUsage | null;
}

export type AcpToolKind = "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "switch_mode" | "other";
export type AcpToolStatus = "pending" | "in_progress" | "completed" | "failed";

export interface AcpToolCallFields {
  toolCallId: string;
  title?: string | null;
  kind?: AcpToolKind | null;
  status?: AcpToolStatus | null;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown[] | null;
  locations?: { path: string; line?: number | null }[] | null;
}

export type AcpSessionUpdate =
  | { sessionUpdate: "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk"; content: AcpContentBlock }
  | ({ sessionUpdate: "tool_call" | "tool_call_update" } & AcpToolCallFields)
  | { sessionUpdate: "plan"; entries: { content: string; priority?: string; status: "pending" | "in_progress" | "completed" }[] }
  | { sessionUpdate: "usage_update"; used?: number; size?: number; cost?: { amount: number; currency: string } | null }
  | { sessionUpdate: string; [k: string]: unknown };

export interface AcpSessionNotification {
  sessionId: string;
  update: AcpSessionUpdate;
}

export type AcpPermissionOptionKind = "allow_once" | "allow_always" | "reject_once" | "reject_always";

export interface AcpRequestPermissionParams {
  sessionId: string;
  toolCall: AcpToolCallFields;
  options: { optionId: string; name: string; kind: AcpPermissionOptionKind }[];
}

export type AcpPermissionOutcome = { outcome: { outcome: "cancelled" } | { outcome: "selected"; optionId: string } };

/* -------------------------------------------------------------------------- */
/* JSON-RPC 2.0 over newline-delimited JSON on stdio                          */
/* -------------------------------------------------------------------------- */

type JsonRpcId = string | number;

export class AcpRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "AcpRpcError";
  }
}

export const ACP_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  authRequired: -32000,
  resourceNotFound: -32002,
} as const;

export interface AcpClientHandlers {
  /** Agent → client request (`session/request_permission`, `fs/*`, `terminal/*`). Throw `AcpRpcError` to reply with an error. */
  request(method: string, params: unknown): Promise<unknown>;
  /** Agent → client notification (`session/update`). */
  notification(method: string, params: unknown): void;
}

export interface AcpProcessOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string | undefined>;
  handlers: AcpClientHandlers;
  onExit?: (info: { code: number | null; signal: string | null; stderr: string }) => void;
  /** Lines of stderr kept for error messages. */
  stderrLines?: number;
}

interface Pending {
  method: string;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

/** Gemini CLI asks for a Google sign-in on its own stdout and then waits for a key press, in the middle of a request. */
const SIGN_IN_PROMPT = /Do you want to continue\? \[Y\/n\]|Enter the authorization code/;

/**
 * A spawned ACP agent process speaking JSON-RPC 2.0 as newline-delimited
 * JSON over stdin/stdout (the ACP stdio transport). Requests are matched to
 * responses by id; agent-initiated requests and notifications are routed to
 * `handlers`. stderr is captured for diagnostics only.
 */
export class AcpProcess {
  private readonly proc: Subprocess<"pipe", "pipe", "pipe">;
  private nextId = 1;
  private readonly pending = new Map<JsonRpcId, Pending>();
  private readonly stderrTail: string[] = [];
  private readonly encoder = new TextEncoder();
  private exitedFlag = false;
  readonly exited: Promise<number | null>;

  constructor(private readonly opts: AcpProcessOptions) {
    try {
      this.proc = Bun.spawn([opts.command, ...opts.args], {
        cwd: opts.cwd,
        // Enriched PATH: a GUI/launchd-started daemon has a stripped PATH, so `/opt/homebrew/bin/npx`
        // would fail its `#!/usr/bin/env node` shebang without its own dir (and Homebrew/user dirs) on PATH.
        env: childEnv(opts.env ?? process.env, opts.command),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        ...OWN_GROUP,
      });
    } catch (e) {
      throw new Error(`failed to start ACP agent \`${opts.command}\`: ${(e as Error).message}`);
    }
    killBeforeHelmd(this.proc.pid);
    void this.readStdout();
    void this.readStderr();
    this.exited = this.proc.exited.then((code) => {
      this.exitedFlag = true;
      const err = new Error(`ACP agent \`${opts.command}\` exited (code ${code ?? this.proc.signalCode})${this.stderrSummary()}`);
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
      opts.onExit?.({ code, signal: this.proc.signalCode == null ? null : String(this.proc.signalCode), stderr: this.stderrTail.join("\n") });
      return code;
    });
  }

  get pid(): number {
    return this.proc.pid;
  }

  get alive(): boolean {
    return !this.exitedFlag;
  }

  stderrSummary(): string {
    const tail = this.stderrTail.slice(-6).join("\n").trim();
    return tail ? `\n--- agent stderr ---\n${tail.slice(-1500)}` : "";
  }

  request<T = unknown>(method: string, params: unknown, opts: { timeoutMs?: number } = {}): Promise<T> {
    if (!this.alive) return Promise.reject(new Error(`ACP agent \`${this.opts.command}\` is not running${this.stderrSummary()}`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = <F extends (...a: any[]) => void>(fn: F) =>
        ((...a: Parameters<F>) => {
          if (timer) clearTimeout(timer);
          this.pending.delete(id);
          fn(...a);
        }) as F;
      this.pending.set(id, { method, resolve: done(resolve as (v: unknown) => void), reject: done(reject) });
      if (opts.timeoutMs) {
        timer = setTimeout(() => this.pending.get(id)?.reject(new Error(`ACP ${method} timed out after ${opts.timeoutMs}ms`)), opts.timeoutMs);
      }
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (this.alive) this.write({ jsonrpc: "2.0", method, params });
  }

  kill(): void {
    if (!this.alive) return;
    try {
      this.proc.stdin.end();
    } catch {
      // already closed
    }
    this.proc.kill();
    const hard = setTimeout(() => {
      if (this.alive) this.proc.kill(9);
    }, 2000);
    void this.exited.finally(() => clearTimeout(hard));
  }

  /* ------------------------------- internals ------------------------------ */

  private write(msg: unknown): void {
    try {
      this.proc.stdin.write(this.encoder.encode(`${JSON.stringify(msg)}\n`));
      void this.proc.stdin.flush();
    } catch {
      // process exiting; `exited` rejects pending requests
    }
  }

  private async readStdout(): Promise<void> {
    const decoder = new TextDecoder();
    let buf = "";
    try {
      for await (const chunk of this.proc.stdout as unknown as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) this.onLine(line);
        }
        if (!buf.trimStart().startsWith("{") && SIGN_IN_PROMPT.test(buf)) {
          for (const p of this.pending.values()) p.reject(new AcpRpcError(ACP_ERRORS.authRequired, `ACP ${p.method}: Not logged in`));
          this.kill();
          return;
        }
      }
      if (buf.trim()) this.onLine(buf.trim());
    } catch {
      // stream closed
    }
  }

  private async readStderr(): Promise<void> {
    const decoder = new TextDecoder();
    const max = this.opts.stderrLines ?? 40;
    try {
      for await (const chunk of this.proc.stderr as unknown as AsyncIterable<Uint8Array>) {
        for (const line of decoder.decode(chunk, { stream: true }).split("\n")) {
          if (!line.trim()) continue;
          this.stderrTail.push(line);
          if (this.stderrTail.length > max) this.stderrTail.shift();
        }
      }
    } catch {
      // stream closed
    }
  }

  private onLine(line: string): void {
    let msg: { jsonrpc?: string; id?: JsonRpcId | null; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string; data?: unknown } };
    try {
      msg = JSON.parse(line);
    } catch {
      // Non-protocol output on stdout (a misbehaving agent's log line): keep it for diagnostics.
      this.stderrTail.push(`[stdout] ${line.slice(0, 500)}`);
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (typeof msg.method === "string") {
      if (msg.id === undefined || msg.id === null) {
        try {
          this.opts.handlers.notification(msg.method, msg.params);
        } catch {
          // handler errors never break the transport
        }
        return;
      }
      const id = msg.id;
      void this.opts.handlers
        .request(msg.method, msg.params)
        .then((result) => this.write({ jsonrpc: "2.0", id, result: result ?? null }))
        .catch((e: unknown) => {
          const err = e instanceof AcpRpcError ? e : new AcpRpcError(ACP_ERRORS.internal, (e as Error)?.message ?? String(e));
          this.write({ jsonrpc: "2.0", id, error: { code: err.code, message: err.message, ...(err.data !== undefined ? { data: err.data } : {}) } });
        });
      return;
    }
    if (msg.id === undefined || msg.id === null) return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    if (msg.error) p.reject(new AcpRpcError(msg.error.code, `ACP ${p.method}: ${msg.error.message}`, msg.error.data));
    else p.resolve(msg.result);
  }
}

/* -------------------------------------------------------------------------- */
/* Typed ACP client calls                                                     */
/* -------------------------------------------------------------------------- */

export const acp = {
  initialize: (p: AcpProcess, clientVersion: string, timeoutMs = 60_000) =>
    p.request<AcpInitializeResult>(
      "initialize",
      {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "helm", title: "Helm", version: clientVersion },
      },
      { timeoutMs },
    ),
  newSession: (p: AcpProcess, cwd: string, mcpServers: AcpMcpServer[], timeoutMs = 120_000) =>
    p.request<AcpNewSessionResult>("session/new", { cwd, mcpServers }, { timeoutMs }),
  setModel: (p: AcpProcess, sessionId: string, modelId: string) => p.request("session/set_model", { sessionId, modelId }, { timeoutMs: 30_000 }),
  setConfigOption: (p: AcpProcess, sessionId: string, configId: string, value: string) =>
    p.request<{ configOptions?: AcpConfigOption[] }>("session/set_config_option", { sessionId, configId, value }, { timeoutMs: 30_000 }),
  prompt: (p: AcpProcess, sessionId: string, prompt: AcpContentBlock[]) => p.request<AcpPromptResult>("session/prompt", { sessionId, prompt }),
  /** An extension that agents announce in `_meta.steering`, as OpenCode does: a message for the running turn. */
  steer: (p: AcpProcess, sessionId: string, prompt: AcpContentBlock[]) =>
    p.request<{ outcome?: "injected" | "promptRequired" }>("_session/steering", { sessionId, prompt }, { timeoutMs: 30_000 }),
  cancel: (p: AcpProcess, sessionId: string) => p.notify("session/cancel", { sessionId }),
};
