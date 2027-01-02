/**
 * Helm's first-party backend for OpenAI Codex: drives `codex app-server`
 * (JSON-RPC 2.0 over newline-delimited JSON on stdio) directly instead of the
 * `@zed-industries/codex-acp` adapter.
 *
 * Wire protocol verified against `codex app-server generate-ts` (codex-cli 0.176.0):
 * - client → server requests: `initialize`, `model/list`, `thread/start`, `thread/resume`,
 *   `thread/unsubscribe`, `turn/start`, `turn/steer`, `turn/interrupt`, `config/read` (internal completions;
 *   re-checked live against codex-cli 0.177.4; `turn/steer` against codex-cli 0.178.0)
 * - client → server notification: `initialized`
 * - server → client notifications: `item/agentMessage/delta`, `item/started`, `item/completed`,
 *   `turn/started`, `turn/completed`, `turn/plan/updated`, `thread/tokenUsage/updated`, `error`
 * - server → client requests: `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
 *   `item/permissions/requestApproval`, `mcpServer/elicitation/request`, `item/tool/requestUserInput`,
 *   `item/tool/call`, legacy `execCommandApproval` / `applyPatchApproval`
 *
 * Helm's `/mcp` endpoint is attached per thread through `thread/start.config`
 * (`mcp_servers.helm = { url, http_headers, bearer_token_env_var }`), so one
 * shared app-server process hosts every Helm thread with its own
 * `X-Helm-Thread` header. The owner token never travels in
 * thread config (which Codex persists): it is read from the process env.
 */
import {
  ACP_DEFAULT_MODEL,
  HUB_CHAT_HEADER,
  newId,
  normalizeHubChatHeader,
  toolCallText,
  type AcpModelOption,
  type AgentRole,
  type AgentRun,
  type MessageId,
  type ReasoningEffort,
  type Thread,
  type ToolCall,
  type ToolCallStatus,
} from "@helm/protocol";
import type { Subprocess } from "bun";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cutReply, finalizeCancelledToolCalls, OrderTracker, publishToolCall, statusAfterCancel } from "../agents/tool-call-stream";
import type { ToolContext } from "../agents/tool-registry";
import { promptImagePaths } from "../attachments/prompt";
import { killTrees, OWN_GROUP } from "../continuity/processes";
import { childEnv } from "../util/child-path";
import { errorMessage } from "../util/log";
import { killBeforeHelmd } from "../util/oom";
import { abortError, InternalBackendUnavailableError, InternalToolUseError, type InternalCompletionRequest, type InternalCompletionResult } from "./bare-session";
import { hideFromCodexCommands, isForeignHistoryError, isLoginError, sameLaunch, StartedWorkError, type HarnessLaunch } from "./access";
import { sortEfforts, toReasoningEffort } from "./models";
import { findExecutable, type Env } from "./presets";
import { markSeen, newCursor, promptKey, promptTurn, volatileBlock, type SessionCursor, type VolatileCursor } from "./prompt";
import { preview, stillRuns, updateRunSummary, type AcpRunnerOptions, type AcpTurnInput, type AcpTurnResult, type SteerMessage } from "./runner";

/* -------------------------------------------------------------------------- */
/* Wire types (subset of `codex app-server generate-ts`, codex-cli 0.176.0)    */
/* -------------------------------------------------------------------------- */

export interface CodexInitializeResponse {
  userAgent: string;
  codexHome: string;
  platformFamily: string;
  platformOs: string;
}

export interface CodexModel {
  id: string;
  model: string;
  displayName: string;
  description: string;
  hidden: boolean;
  supportedReasoningEfforts: { reasoningEffort: string; description: string }[];
  defaultReasoningEffort: string;
  isDefault: boolean;
}

export interface CodexModelListResponse {
  data: CodexModel[];
  nextCursor: string | null;
}

export interface CodexTurnError {
  message: string;
  codexErrorInfo?: unknown;
  additionalDetails?: string | null;
}

export type CodexTurnStatus = "completed" | "interrupted" | "failed" | "inProgress";

export interface CodexTurn {
  id: string;
  status: CodexTurnStatus;
  error: CodexTurnError | null;
  items?: CodexThreadItem[];
}

/** `ThreadItem` (flat, discriminated by `type`); fields beyond `type` / `id` depend on the variant. */
export type CodexThreadItem = { type: string; id: string; [k: string]: unknown };

export interface CodexThreadStartResponse {
  thread: { id: string };
  model: string;
  reasoningEffort: string | null;
  approvalPolicy: unknown;
  sandbox: unknown;
}

export interface CodexTokenUsageBreakdown {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens?: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

/* -------------------------------------------------------------------------- */
/* JSON-RPC 2.0 over NDJSON stdio                                             */
/* -------------------------------------------------------------------------- */

type JsonRpcId = string | number;

export class CodexRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "CodexRpcError";
  }
}

export const CODEX_RPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
} as const;

/** High-volume notifications Helm never reads; opted out at `initialize` to keep stdout quiet. */
export const CODEX_OPT_OUT_NOTIFICATIONS = [
  "item/commandExecution/outputDelta",
  "item/fileChange/outputDelta",
  "item/reasoning/textDelta",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/summaryPartAdded",
  "thread/sample/textDelta",
  "command/exec/outputDelta",
  "process/outputDelta",
] as const;

export interface CodexAppServerProcessOptions {
  /** Absolute path to the `codex` binary (or a test fixture launcher). */
  command: string;
  /** Arguments; default `["app-server", "--stdio"]`. */
  args?: string[];
  cwd: string;
  env?: Env;
  /** Server → client request. Throw `CodexRpcError` to reply with an error. */
  onRequest?: (method: string, params: unknown) => Promise<unknown>;
  /** Server → client notification. */
  onNotification?: (method: string, params: unknown) => void;
  onExit?: (info: { code: number | null; signal: string | null; stderr: string }) => void;
  stderrLines?: number;
}

interface PendingRequest {
  method: string;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

const APP_SERVER_ARGS = ["app-server", "--stdio"];

/** A spawned `codex app-server` speaking JSON-RPC 2.0 as newline-delimited JSON on stdin/stdout. */
export class CodexAppServerProcess {
  private readonly proc: Subprocess<"pipe", "pipe", "pipe">;
  private nextId = 1;
  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private readonly stderrTail: string[] = [];
  private readonly encoder = new TextEncoder();
  private exitedFlag = false;
  readonly exited: Promise<number | null>;

  constructor(private readonly opts: CodexAppServerProcessOptions) {
    const args = opts.args ?? APP_SERVER_ARGS;
    try {
      this.proc = Bun.spawn([opts.command, ...args], {
        cwd: opts.cwd,
        // Enriched PATH so a GUI/launchd-started daemon still finds `codex`, `node`, and the user's tools.
        env: childEnv(opts.env ?? process.env, opts.command),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        ...OWN_GROUP,
      });
    } catch (e) {
      throw new Error(`failed to start \`${opts.command} ${args.join(" ")}\`: ${(e as Error).message}`);
    }
    killBeforeHelmd(this.proc.pid);
    void this.readStdout();
    void this.readStderr();
    this.exited = this.proc.exited.then((code) => {
      this.exitedFlag = true;
      const err = new Error(`codex app-server exited (code ${code ?? this.proc.signalCode})${this.stderrSummary()}`);
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
      this.opts.onExit?.({ code, signal: this.proc.signalCode == null ? null : String(this.proc.signalCode), stderr: this.stderrTail.join("\n") });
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
    return tail ? `\n--- codex stderr ---\n${tail.slice(-1500)}` : "";
  }

  request<T = unknown>(method: string, params: unknown, opts: { timeoutMs?: number } = {}): Promise<T> {
    if (!this.alive) return Promise.reject(new Error(`codex app-server is not running${this.stderrSummary()}`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = () => {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
      };
      this.pending.set(id, {
        method,
        resolve: (v) => {
          settle();
          resolve(v as T);
        },
        reject: (e) => {
          settle();
          reject(e);
        },
      });
      if (opts.timeoutMs) {
        timer = setTimeout(() => this.pending.get(id)?.reject(new Error(`codex ${method} timed out after ${opts.timeoutMs}ms`)), opts.timeoutMs);
      }
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.alive) this.write(params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params });
  }

  /** `initialize` (clientInfo `helm`) followed by the `initialized` notification. */
  async initialize(clientVersion: string, timeoutMs = 30_000): Promise<CodexInitializeResponse> {
    const res = await this.request<CodexInitializeResponse>(
      "initialize",
      {
        clientInfo: { name: "helm", title: "Helm", version: clientVersion },
        // For `thread/backgroundTerminals/terminate`.
        capabilities: { experimentalApi: true, requestAttestation: false, optOutNotificationMethods: [...CODEX_OPT_OUT_NOTIFICATIONS] },
      },
      { timeoutMs },
    );
    this.notify("initialized");
    return res;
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
    let msg: { id?: JsonRpcId | null; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string; data?: unknown } };
    try {
      msg = JSON.parse(line);
    } catch {
      this.stderrTail.push(`[stdout] ${line.slice(0, 500)}`);
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (typeof msg.method === "string") {
      if (msg.id === undefined || msg.id === null) {
        try {
          this.opts.onNotification?.(msg.method, msg.params);
        } catch {
          // handler errors never break the transport
        }
        return;
      }
      const id = msg.id;
      const method = msg.method;
      const handler = this.opts.onRequest ?? (async () => {
        throw new CodexRpcError(CODEX_RPC_ERRORS.methodNotFound, `Method not found: ${method}`);
      });
      void Promise.resolve()
        .then(() => handler(method, msg.params))
        .then((result) => this.write({ jsonrpc: "2.0", id, result: result ?? null }))
        .catch((e: unknown) => {
          const err = e instanceof CodexRpcError ? e : new CodexRpcError(CODEX_RPC_ERRORS.internal, (e as Error)?.message ?? String(e));
          this.write({ jsonrpc: "2.0", id, error: { code: err.code, message: err.message, ...(err.data !== undefined ? { data: err.data } : {}) } });
        });
      return;
    }
    if (msg.id === undefined || msg.id === null) return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    if (msg.error) p.reject(new CodexRpcError(msg.error.code, `codex ${p.method}: ${msg.error.message}`, msg.error.data));
    else p.resolve(msg.result);
  }
}

/* -------------------------------------------------------------------------- */
/* Model discovery                                                            */
/* -------------------------------------------------------------------------- */

export interface CodexModelsParsed {
  models: AcpModelOption[];
  defaultModelId?: string;
  efforts: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
}

/** Map `model/list` entries onto Helm's model catalog (hidden models dropped; unknown efforts like `ultra` skipped). */
export function parseCodexModelList(data: readonly CodexModel[]): CodexModelsParsed {
  const models: AcpModelOption[] = [];
  const seen = new Set<string>();
  let defaultModel: { id: string; efforts: ReasoningEffort[]; defaultEffort?: ReasoningEffort } | undefined;
  const union = new Set<ReasoningEffort>();
  for (const m of data) {
    const id = m?.model || m?.id;
    if (!id || m.hidden || seen.has(id)) continue;
    seen.add(id);
    const efforts = sortEfforts((m.supportedReasoningEfforts ?? []).map((e) => toReasoningEffort(e?.reasoningEffort)));
    for (const e of efforts) union.add(e);
    models.push({
      id,
      name: m.displayName || id,
      ...(m.description ? { description: m.description } : {}),
      ...(efforts.length ? { efforts } : {}),
    });
    if (m.isDefault && !defaultModel) {
      const defaultEffort = toReasoningEffort(m.defaultReasoningEffort);
      defaultModel = { id, efforts, ...(defaultEffort ? { defaultEffort } : {}) };
    }
  }
  const efforts = defaultModel?.efforts.length ? defaultModel.efforts : sortEfforts(union);
  return {
    models,
    ...(defaultModel ? { defaultModelId: defaultModel.id } : {}),
    efforts,
    ...(defaultModel?.defaultEffort ? { defaultEffort: defaultModel.defaultEffort } : {}),
  };
}

export interface CodexProbeOptions {
  env: Env;
  clientVersion: string;
  /** `codex` binary; resolved via PATH + known locations when omitted. */
  command?: string;
  /** Override the launch args (tests). Default `["app-server", "--stdio"]`. */
  args?: string[];
  /** Hard limit for the whole probe. Default 20s. */
  timeoutMs?: number;
  /** Directory the probe process runs in. Default `$TMPDIR/helm-codex-probe`. */
  cwd?: string;
  /** Safety cap on `model/list` pages. Default 20. */
  maxPages?: number;
}

/** Resolve the `codex` CLI for the native backend (undefined when not installed). */
export function findCodexExecutable(env: Env): string | undefined {
  return findExecutable("codex", env)?.path;
}

function stripHelmSecrets(env: Env): Env {
  const out: Env = { ...env };
  for (const k of Object.keys(out)) if (/^HELM_.*(TOKEN|SECRET|KEY)/.test(k)) delete out[k];
  return out;
}

export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Spawn a short-lived `codex app-server`, page through `model/list`, map it
 * onto Helm's catalog, and kill the process. Throws on any failure.
 */
export async function probeCodexAppServerModels(opts: CodexProbeOptions): Promise<CodexModelsParsed & { label: string }> {
  const env = stripHelmSecrets(opts.env);
  const command = opts.command ?? findCodexExecutable(env);
  if (!command) throw new Error("Codex: `codex` was not found on PATH");
  const cwd = opts.cwd ?? join(tmpdir(), "helm-codex-probe");
  mkdirSync(cwd, { recursive: true });
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const proc = new CodexAppServerProcess({ command, ...(opts.args ? { args: opts.args } : {}), cwd, env });
  try {
    const data = await withTimeout(
      (async () => {
        await proc.initialize(opts.clientVersion, timeoutMs);
        const all: CodexModel[] = [];
        let cursor: string | null = null;
        for (let page = 0; page < (opts.maxPages ?? 20); page++) {
          const res: CodexModelListResponse = await proc.request<CodexModelListResponse>("model/list", cursor ? { cursor } : {}, { timeoutMs });
          all.push(...(res?.data ?? []));
          cursor = res?.nextCursor ?? null;
          if (!cursor) break;
        }
        return all;
      })(),
      timeoutMs,
      "codex app-server model probe",
    );
    return { ...parseCodexModelList(data), label: "Codex" };
  } finally {
    proc.kill();
  }
}

/** Whether Codex can reach a model with the login or provider of its own config; `undefined` when it cannot say. */
export async function codexSignedIn(opts: { command: string; env: Env; args?: string[]; clientVersion: string; timeoutMs?: number }): Promise<boolean | undefined> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const proc = new CodexAppServerProcess({ command: opts.command, args: [...APP_SERVER_ARGS, ...(opts.args ?? [])], cwd: tmpdir(), env: opts.env });
  try {
    await proc.initialize(opts.clientVersion, timeoutMs);
    const res = await proc.request<{ account?: unknown; requiresOpenaiAuth?: unknown }>("account/read", {}, { timeoutMs });
    // Another provider in the person's config.toml needs no OpenAI account.
    return typeof res?.requiresOpenaiAuth === "boolean" ? !!res.account || !res.requiresOpenaiAuth : undefined;
  } finally {
    proc.kill();
  }
}

/* -------------------------------------------------------------------------- */
/* Turn runner                                                                */
/* -------------------------------------------------------------------------- */

/** Env var (in the app-server's own env) holding the bearer token for Helm's MCP endpoint. Kept out of the commands the agent runs (`hideFromCodexCommands`). */
export const CODEX_MCP_TOKEN_ENV = "HELM_CODEX_MCP_TOKEN";

export interface CodexAppServerRunnerOptions extends AcpRunnerOptions {
  /** `codex` binary; resolved via PATH + known locations when omitted. */
  command?: string;
  /** Launch args; default `["app-server", "--stdio"]`. */
  args?: string[];
  /** Timeout for control requests (`thread/start`, `turn/start`, …). Default 120s. */
  requestTimeoutMs?: number;
}

interface Conn {
  /** Login the process was started with. */
  login: HarnessLaunch;
  proc: CodexAppServerProcess;
  init: CodexInitializeResponse;
  /** Codex thread id → active Helm turn. */
  turns: Map<string, Turn>;
  lastUsed: number;
}

interface Session extends VolatileCursor, SessionCursor {
  threadId: string;
  key: string;
  conn: Conn;
  codexThreadId: string;
  cwd: string;
  /** Model / effort the thread started with (restored when the role goes back to "Harness default"). */
  startModel?: string;
  startEffort?: string;
  usageTotal?: CodexTokenUsageBreakdown;
  lastUsed: number;
}

interface ItemMeta {
  kind: string;
  title: string;
  target: string;
  input?: unknown;
  /** Of a command, to end it with. */
  processId?: string;
}

interface Turn {
  conn: Conn;
  runId: string;
  thread: Thread;
  requester: ToolContext["requester"];
  codexThreadId: string;
  turnId?: string;
  interruptPending: boolean;
  messageId: MessageId;
  /** Streamed raw text for the current `messageId`, aligned with `order`. */
  rawText: string;
  order: OrderTracker;
  /** Agent message text per item id, in arrival order. */
  messages: Map<string, string>;
  /** The agent message it is in the middle of. */
  writing?: string;
  /** A message that came in meanwhile: the reply is cut before it once that text is complete. */
  cutFor?: SteerMessage;
  /** Agent messages that went into a part of the reply that is stored. */
  stored: Set<string>;
  toolCalls: Map<string, ToolCall>;
  itemMeta: Map<string, ItemMeta>;
  cancelled: boolean;
  abort: AbortController;
  lastSummaryAt: number;
  thinking: boolean;
  lastError?: string;
  /** Thread messages delivered into this turn with `turn/steer` (the session has seen them). */
  steered: Set<string>;
  usageStart?: CodexTokenUsageBreakdown;
  usageEnd?: CodexTokenUsageBreakdown;
  complete: (t: CodexTurn) => void;
  fail: (e: Error) => void;
  completed: Promise<CodexTurn>;
}

/** An in-flight `completeInternal` turn on its own ephemeral Codex thread. */
interface InternalTurn {
  conn: Conn;
  codexThreadId: string;
  turnId?: string;
  messages: Map<string, string>;
  usage?: CodexTokenUsageBreakdown;
  lastError?: string;
  done: (t: CodexTurn) => void;
  fail: (e: Error) => void;
}

/** Codex model / effort / tier for an internal one-shot completion. */
export interface CodexInternalRequest extends InternalCompletionRequest {
  model?: string;
  effort?: ReasoningEffort;
  fast?: boolean;
}

const HELM_TOOLS_NOTE = [
  "## Helm tools",
  "Helm's tools (tasks, threads, agents, memory, browser pod, MCP servers, CLIs, Android) are available through the `helm` MCP server attached to this thread. Use them for anything that touches the owner's workspace.",
  "High-impact actions (external sends, force-pushes, deletes outside the workspace) need the owner's go-ahead in chat; a rejected action must not be retried or routed around until they say yes.",
].join("\n");

/**
 * Codex features that put tools in front of the model or load extra context. Turned off for internal
 * completions (verified against codex-cli 0.177.4; unknown keys are ignored by older/newer CLIs).
 */
const INTERNAL_DISABLED_FEATURES = [
  "shell_tool", "unified_exec", "multi_agent", "apps", "plugins", "remote_plugin", "memories", "goals", "hooks",
  "image_generation", "view_image", "sleep_tool", "browser_use", "computer_use", "in_app_browser", "tool_suggest",
  "code_mode_host", "collaboration_modes",
] as const;

/**
 * `thread/start.config` for an internal completion. The overlay is deep-merged onto the user's
 * `~/.codex/config.toml`, so `mcp_servers: {}` does NOT remove their MCP servers: each one has to be
 * disabled by name (`mcp_servers.<name>.enabled = false`). Plugin-provided MCP servers go away with
 * `features.plugins = false`.
 */
export function codexInternalConfig(userMcpServers: readonly string[]): Record<string, unknown> {
  const config: Record<string, unknown> = {
    web_search: "disabled",
    agents: { enabled: false },
    features: Object.fromEntries(INTERNAL_DISABLED_FEATURES.map((f) => [f, false])),
  };
  for (const name of userMcpServers) config[`mcp_servers.${name}.enabled`] = false;
  return config;
}

/** `turn/start` / `turn/steer` input: the text, then each attached image by path (`UserInput` of codex-cli 0.178.0). */
const codexInput = (text: string, imagePaths: readonly string[] = []): Record<string, unknown>[] => [
  { type: "text", text, text_elements: [] },
  ...imagePaths.map((path) => ({ type: "localImage", path })),
];

/**
 * Runs Helm agent turns on Codex through `codex app-server`: one shared
 * process, one Codex thread per Helm thread (reused across turns, resumed
 * after a process restart), Helm's `/mcp` attached per thread, streamed
 * agent-message deltas mirrored as `message.delta`, tool items mirrored as run
 * telemetry + `ToolCall`s, and every approval request granted unless the run
 * was cancelled.
 *
 * Same contract as `AcpRunner.runTurn`: the returned text is persisted by
 * `AgentRuntime.finish` under `messageId` (this runner never writes messages).
 */
export class CodexAppServerRunner {
  private conn?: Conn;
  private connecting?: Promise<Conn>;
  private readonly sessions = new Map<string, Session>();
  private readonly turnsByRun = new Map<string, Turn>();
  private sweepTimer?: ReturnType<typeof setInterval>;
  /** Codex thread id → internal one-shot turn (`completeInternal`). */
  private readonly internal = new Map<string, InternalTurn>();
  private internalCwd?: string;

  constructor(private readonly opts: CodexAppServerRunnerOptions) {}

  start(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => this.sweep(), 60_000);
    (this.sweepTimer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    for (const turn of this.turnsByRun.values()) this.releaseTurn(turn);
    this.conn?.proc.kill();
    this.conn = undefined;
    this.sessions.clear();
    for (const t of this.internal.values()) t.fail(new Error("daemon stopping"));
    this.internal.clear();
    if (this.internalCwd) rmSync(this.internalCwd, { recursive: true, force: true });
    this.internalCwd = undefined;
  }

  /** True when the `codex` CLI can be launched on this pod. */
  available(): boolean {
      return !!(this.opts.command ?? findCodexExecutable(stripHelmSecrets(this.opts.env ?? process.env)));
  }

  /**
   * One tool-less internal completion on the shared app-server: a fresh ephemeral Codex thread per
   * request (unsubscribed afterwards, no rollout on disk) in an empty temp cwd, read-only sandbox,
   * `approvalPolicy: "never"`, the user's MCP servers and tool features disabled
   * (`codexInternalConfig`), and `system` as developer instructions. Any tool item interrupts the turn and fails with
   * `InternalToolUseError`; approval requests on it are declined.
   */
  async completeInternal(req: CodexInternalRequest): Promise<InternalCompletionResult> {
    if (!this.available()) throw new InternalBackendUnavailableError("Codex: `codex` was not found on PATH");
    if (req.signal.aborted) throw abortError(req.signal);
    let login = await this.opts.access.launch("codex-acp");
    try {
      return await this.internalTurn(req, await this.connection(login));
    } catch (e) {
      if (req.signal.aborted || e instanceof InternalToolUseError) throw e;
      const next = isLoginError(e) ? await this.opts.access.afterRefusedLogin("codex-acp", login) : undefined;
      if (!next) throw await this.opts.access.explain("codex-acp", login, e);
      login = next;
      return this.internalTurn(req, await this.connection(login));
    }
  }

  private async internalTurn(req: CodexInternalRequest, conn: Conn): Promise<InternalCompletionResult> {
    if (!this.internalCwd) {
      this.internalCwd = mkdtempSync(join(tmpdir(), "helm-internal-codex-"));
    }
    const model = req.model && req.model !== ACP_DEFAULT_MODEL ? req.model : undefined;
    const mcpServers = await this.userMcpServerNames(conn, this.internalCwd);
    const chat = conn.login.via === "hub" ? normalizeHubChatHeader(req.chatId) : undefined;
    const started = await conn.proc.request<CodexThreadStartResponse>("thread/start", {
      cwd: this.internalCwd,
      ...(model ? { model } : {}),
      approvalPolicy: "never",
      sandbox: "read-only",
      // In memory only: no rollout under ~/.codex/sessions, nothing to resume or leak into history.
      ephemeral: true,
      developerInstructions: `${req.system}\n\nAnswer directly from the request text. Do not run commands, read files, search the web, or call any tool.`,
      config: {
        ...codexInternalConfig(mcpServers),
        ...(chat ? { [`model_providers.helm_hub.http_headers.${HUB_CHAT_HEADER}`]: chat } : {}),
      },
    }, { timeoutMs: this.timeout() });
    const codexThreadId = started?.thread?.id;
    if (!codexThreadId) throw new Error("Codex: thread/start returned no thread id");
    let done!: (t: CodexTurn) => void;
    let fail!: (e: Error) => void;
    const completed = new Promise<CodexTurn>((resolve, reject) => {
      done = resolve;
      fail = reject;
    });
    completed.catch(() => {});
    const turn: InternalTurn = { conn, codexThreadId, messages: new Map(), done, fail };
    this.internal.set(codexThreadId, turn);
    const onAbort = () => {
      this.interruptInternal(conn, turn);
      fail(abortError(req.signal));
    };
    req.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const params: Record<string, unknown> = {
        threadId: codexThreadId,
        input: [{ type: "text", text: req.user, text_elements: [] }],
        ...(model ? { model } : {}),
        ...(req.effort ? { effort: req.effort } : {}),
        // Explicit either way: omitted inherits the user's `service_tier` from config.toml.
        serviceTier: req.fast ? "priority" : "default",
      };
      const res = await conn.proc.request<{ turn: CodexTurn }>("turn/start", params, { timeoutMs: this.timeout() });
      if (res?.turn?.id && !turn.turnId) turn.turnId = res.turn.id;
      if (req.signal.aborted) this.interruptInternal(conn, turn);
      const t = await completed;
      for (const item of t.items ?? []) {
        if (item?.type === "agentMessage" && typeof item.text === "string" && item.text && !turn.messages.get(item.id)?.trim()) turn.messages.set(item.id, item.text);
      }
      if (t.status === "failed") throw new Error(`Codex: ${t.error?.message || turn.lastError || "turn failed"}`);
      if (t.status === "interrupted") throw new Error("Codex: turn interrupted");
      const text = [...turn.messages.values()].map((x) => x.trim()).filter(Boolean).join("\n\n");
      const u = turn.usage;
      return {
        text,
        harness: "codex-app-server",
        ...(u
          ? {
              usage: {
                inputTokens: Math.max(0, u.inputTokens - u.cachedInputTokens) + (u.cacheWriteInputTokens ?? 0),
                outputTokens: u.outputTokens,
                cachedTokens: u.cachedInputTokens,
                costUsd: 0,
              },
            }
          : {}),
      };
    } finally {
      req.signal.removeEventListener("abort", onAbort);
      this.internal.delete(codexThreadId);
      if (conn.proc.alive) conn.proc.request("thread/unsubscribe", { threadId: codexThreadId }, { timeoutMs: 10_000 }).catch(() => {});
      conn.lastUsed = Date.now();
      this.retire(conn);
    }
  }

  /** Names of the MCP servers in the user's Codex config (re-read per call so config edits apply). */
  private async userMcpServerNames(conn: Conn, cwd: string): Promise<string[]> {
    try {
      const res = await conn.proc.request<{ config?: { mcp_servers?: Record<string, unknown> | null } }>("config/read", { cwd }, { timeoutMs: 10_000 });
      return Object.keys(res?.config?.mcp_servers ?? {});
    } catch (e) {
      this.opts.logger.warn("codex config/read failed; internal thread may see user MCP servers", { error: errorMessage(e) });
      return [];
    }
  }

  private interruptInternal(conn: Conn, turn: InternalTurn): void {
    if (!turn.turnId || !conn.proc.alive) return;
    conn.proc.request("turn/interrupt", { threadId: turn.codexThreadId, turnId: turn.turnId }, { timeoutMs: 30_000 }).catch(() => {});
  }

  private onInternalNotification(conn: Conn, turn: InternalTurn, method: string, p: Record<string, any>): void {
    if (turn.turnId && typeof p.turnId === "string" && p.turnId !== turn.turnId) return;
    switch (method) {
      case "turn/started":
        if (!turn.turnId && p.turn?.id) turn.turnId = String(p.turn.id);
        return;
      case "turn/completed":
        if (p.turn && (!turn.turnId || p.turn.id === turn.turnId)) turn.done(p.turn as CodexTurn);
        return;
      case "item/agentMessage/delta": {
        const id = String(p.itemId ?? "");
        turn.messages.set(id, (turn.messages.get(id) ?? "") + String(p.delta ?? ""));
        return;
      }
      case "item/started":
      case "item/completed": {
        const item = p.item as CodexThreadItem | undefined;
        if (!item?.id) return;
        if (item.type === "agentMessage") {
          if (method === "item/completed" && typeof item.text === "string" && item.text) turn.messages.set(item.id, item.text);
          return;
        }
        const d = describeItem(item);
        if (d) {
          this.interruptInternal(conn, turn);
          turn.fail(new InternalToolUseError(d.title));
        }
        return;
      }
      case "thread/tokenUsage/updated":
        if (p.tokenUsage?.total) turn.usage = p.tokenUsage.total as CodexTokenUsageBreakdown;
        return;
      case "error":
        if (p.error?.message) turn.lastError = String(p.error.message);
        return;
      default:
        return;
    }
  }

  hasSession(threadId: string): boolean {
    return this.sessions.has(threadId);
  }

  sessionInfo(threadId: string): { sessionId: string; pid: number } | undefined {
    const s = this.sessions.get(threadId);
    return s ? { sessionId: s.codexThreadId, pid: s.conn.proc.pid } : undefined;
  }

  /** Tool context for MCP calls Codex makes back into helmd (`X-Helm-Thread`). */
  toolContextFor(threadId: string): Partial<ToolContext> | undefined {
    const thread = this.opts.core.getThread(threadId);
    if (!thread) return undefined;
    const turn = [...this.turnsByRun.values()].find((t) => t.thread.id === threadId);
    return {
      threadId: thread.id,
      ...(thread.taskId ? { taskId: thread.taskId } : {}),
      ...(turn ? { runId: turn.runId as ToolContext["runId"], requester: turn.requester, signal: turn.abort.signal } : {}),
    };
  }

  /** Forget a Helm thread's Codex thread (unloaded from the app-server; the rollout stays on disk). */
  dropSession(threadId: string): void {
    const s = this.sessions.get(threadId);
    if (!s) return;
    this.sessions.delete(threadId);
    if (s.conn.proc.alive && !s.conn.turns.has(s.codexThreadId)) {
      s.conn.proc.request("thread/unsubscribe", { threadId: s.codexThreadId }, { timeoutMs: 10_000 }).catch(() => {});
    }
  }

  /**
   * Steer the run's live Codex turn with native `turn/steer` (`{ threadId, input, expectedTurnId }`,
   * verified against `codex app-server generate-ts` of codex-cli 0.178.0): the message joins the turn
   * in progress instead of waiting for it to end. Resolves false when Codex rejects it (the turn is
   * ending, not steerable such as review / compact, or the expected turn id no longer matches).
   * `undefined` when the run has no started turn here.
   */
  steer(runId: string, message: SteerMessage): Promise<boolean> | undefined {
    const turn = this.turnsByRun.get(runId);
    const conn = turn?.conn;
    if (!turn || turn.cancelled || !turn.turnId || !conn?.proc.alive) return undefined;
    const params = {
      threadId: turn.codexThreadId,
      input: codexInput(message.text, promptImagePaths([message], this.opts.resolveAttachment)),
      expectedTurnId: turn.turnId,
    };
    turn.cutFor ??= message;
    if (!turn.writing) this.cutReply(turn);
    return conn.proc.request<{ turnId?: string }>("turn/steer", params, { timeoutMs: 30_000 }).then(
      () => {
        turn.steered.add(message.id);
        this.opts.logger.info("codex turn steered", { area: "steer", runId, turnId: turn.turnId, messageId: message.id });
        return true;
      },
      (e) => {
        this.opts.logger.info("codex turn/steer rejected", { area: "steer", runId, error: errorMessage(e) });
        return false;
      },
    );
  }

  processes(): { pid: number; runIds: string[] }[] {
    // One with an older login lives on until its turns are over.
    const conns = new Set([this.conn, ...[...this.turnsByRun.values()].map((t) => t.conn)]);
    return [...conns].flatMap((c) => (c?.proc.alive ? [{ pid: c.proc.pid, runIds: [...c.turns.values()].map((t) => t.runId) }] : []));
  }

  /** Kill the app-server of a run's turn and everything it started. */
  abandon(runId: string): void {
    const turn = this.turnsByRun.get(runId);
    if (!turn) return;
    this.releaseTurn(turn);
    if (turn.conn.proc.alive) killTrees([turn.conn.proc.pid]);
  }

  /**
   * Cancel the Codex turn for a Helm run: `turn/interrupt`, hard-kill after a grace period. Codex leaves the turn's
   * commands running when it is interrupted, so they are ended one by one.
   */
  cancel(runId: string): boolean {
    const turn = this.turnsByRun.get(runId);
    if (!turn || turn.cancelled) return false;
    this.releaseTurn(turn);
    const { conn } = turn;
    const commands = [...turn.itemMeta].flatMap(([id, { processId }]) => processId && turn.toolCalls.get(id)?.status === "running" ? [processId] : []);
    void this.interrupt(turn).then(() => {
      for (const processId of commands) {
        conn.proc.request("thread/backgroundTerminals/terminate", { threadId: turn.codexThreadId, processId }, { timeoutMs: 30_000 }).catch((e) => {
          this.opts.logger.warn("codex did not end a command of a stopped turn", { runId, error: errorMessage(e) });
        });
      }
    });
    const timer = setTimeout(() => {
      if (this.turnsByRun.get(runId) === turn && conn.proc.alive) {
        this.opts.logger.warn("codex app-server ignored turn/interrupt; killing it", { runId, pid: conn.proc.pid });
        conn.proc.kill();
      }
    }, this.opts.cancelGraceMs ?? 10_000);
    (timer as { unref?: () => void }).unref?.();
    return true;
  }

  /* --------------------------------- turns --------------------------------- */

  /** One turn. `AcpRunner` serializes turns per thread before calling this. */
  async runTurn(input: AcpTurnInput): Promise<AcpTurnResult> {
    const { core } = this.opts;
    const messageId = newId("message") as MessageId;
    const cancelled = (toolCalls: ToolCall[] = []): AcpTurnResult => ({ text: "", messageId, toolCalls, stopReason: "cancelled" });
    const current = core.runs.get(input.run.id);
    if (!current || current.podId !== core.podId || current.status !== "queued") return cancelled();
    core.updateRunStatus(current.id, "running", { epoch: input.run.epoch });

    let login = await this.opts.access.launch("codex-acp");
    const resumed = this.hasSession(input.thread.id);
    try {
      return await this.turnOn(input, login, messageId);
    } catch (e) {
      const message = errorMessage(e);
      const next = !(e instanceof StartedWorkError)
        ? login.via === "hub"
          ? await this.opts.access.afterHubFailure("codex-acp", login)
          : isLoginError(message) ? await this.opts.access.afterRefusedLogin("codex-acp", login) : undefined
        : undefined;
      const foreign = !(e instanceof StartedWorkError) && resumed && isForeignHistoryError(message);
      if (!next && !foreign) throw await this.opts.access.explain("codex-acp", login, e, { started: e instanceof StartedWorkError });
      this.opts.logger.info(next ? (login.via === "hub" ? "Hub provider failed; starting over on new login" : "own Codex login refused; starting over on Helm Hub") : "codex thread belongs to another login; starting a fresh one", { threadId: input.thread.id });
      if (next) login = next;
      this.dropSession(input.thread.id);
    }
    try {
      return await this.turnOn(input, login, messageId);
    } catch (e) {
      throw await this.opts.access.explain("codex-acp", login, e, { started: e instanceof StartedWorkError });
    }
  }

  private async turnOn(input: AcpTurnInput, login: HarnessLaunch, messageId: MessageId): Promise<AcpTurnResult> {
    const { core } = this.opts;
    const cancelled = (toolCalls: ToolCall[] = []): AcpTurnResult => ({ text: "", messageId, toolCalls, stopReason: "cancelled" });
    const session = await this.ensureSession(input, login);
    const conn = session.conn;
    let complete!: (t: CodexTurn) => void;
    let fail!: (e: Error) => void;
    const completed = new Promise<CodexTurn>((resolve, reject) => {
      complete = resolve;
      fail = reject;
    });
    completed.catch(() => {});
    const turn: Turn = {
      conn,
      runId: input.run.id,
      thread: input.thread,
      requester: input.requester,
      codexThreadId: session.codexThreadId,
      interruptPending: false,
      messageId,
      rawText: "",
      order: new OrderTracker(),
      messages: new Map(),
      stored: new Set(),
      toolCalls: new Map(),
      itemMeta: new Map(),
      cancelled: false,
      abort: new AbortController(),
      lastSummaryAt: 0,
      thinking: false,
      steered: new Set(),
      usageStart: session.usageTotal,
      complete,
      fail,
      completed,
    };
    if (!stillRuns(core, input.run)) return cancelled();
    conn.turns.set(session.codexThreadId, turn);
    this.turnsByRun.set(input.run.id, turn);
    // Partial output of a cancelled turn: persisted by the runtime so streamed tool calls survive Stop.
    const partial = (): AcpTurnResult => {
      const toolCalls = finalizeCancelledToolCalls([...turn.toolCalls.values()]);
      const { content, order } = turn.order.finalize(turn.rawText || this.turnText(turn), toolCalls.map((c) => c.id));
      session.interrupted = true;
      if (content || toolCalls.length || turn.messageId !== messageId) markSeen(session, input.history, turn.steered);
      return { text: content, messageId: turn.messageId, toolCalls, ...(toolCalls.length && order.length ? { order } : {}), stopReason: "cancelled" };
    };
    try {
      const params = this.turnStartParams(session, input);
      session.interrupted = false;
      session.runs.add(turn.runId);
      const res = await conn.proc.request<{ turn: CodexTurn }>("turn/start", params, { timeoutMs: this.timeout() });
      if (res?.turn?.id) {
        turn.turnId = res.turn.id;
        if (turn.interruptPending) void this.interrupt(turn);
      }
      const done = await turn.completed;
      const toolCalls = [...turn.toolCalls.values()];
      this.recordUsage(turn);
      if (turn.cancelled || done.status === "interrupted") return partial();
      if (done.status === "failed") {
        session.interrupted = true;
        const msg = done.error?.message || turn.lastError || "turn failed";
        const started = turn.rawText.length > 0 || turn.toolCalls.size > 0 || turn.messages.size > 0 || turn.stored.size > 0 || turn.messageId !== messageId;
        const Failure = started ? StartedWorkError : Error;
        throw new Failure(`Codex: ${msg}${!started && login.via === "own" && isLoginError(msg) ? " (run `codex login` in a terminal)" : ""}`);
      }
      // Items carried on the completed turn fill any agent message whose deltas never arrived.
      for (const item of done.items ?? []) if (item?.type === "agentMessage") this.onAgentMessageCompleted(turn, item);
      markSeen(session, input.history, turn.steered);
      const { content, order } = turn.order.finalize(turn.rawText || this.turnText(turn), toolCalls.map((c) => c.id));
      return { text: content, messageId: turn.messageId, toolCalls, ...(toolCalls.length && order.length ? { order } : {}), stopReason: "end_turn" };
    } catch (e) {
      if (turn.cancelled) return partial();
      session.interrupted = true;
      if (!conn.proc.alive) this.forgetConn(conn);
      const started = turn.rawText.length > 0 || turn.toolCalls.size > 0 || turn.messages.size > 0 || turn.stored.size > 0 || turn.messageId !== messageId;
      throw started && !(e instanceof StartedWorkError) ? new StartedWorkError(errorMessage(e)) : e;
    } finally {
      turn.abort.abort();
      if (conn.turns.get(session.codexThreadId) === turn) conn.turns.delete(session.codexThreadId);
      this.turnsByRun.delete(input.run.id);
      session.lastUsed = conn.lastUsed = Date.now();
      this.retire(conn);
    }
  }

  private turnStartParams(session: Session, input: AcpTurnInput): Record<string, unknown> {
    const prompt = this.buildPrompt(session, input);
    const params: Record<string, unknown> = {
      threadId: session.codexThreadId,
      input: codexInput(prompt.text, prompt.imagePaths),
    };
    if (input.role.modelConfig.fast) params.serviceTier = "priority";
    const model = input.role.modelConfig.model;
    if (model && model !== ACP_DEFAULT_MODEL) params.model = model;
    else if (session.startModel) params.model = session.startModel;
    const effort = input.role.modelConfig.effort;
    if (effort) params.effort = effort;
    else if (session.startEffort) params.effort = session.startEffort;
    return params;
  }

  private buildPrompt(session: Session, input: AcpTurnInput): { text: string; imagePaths: string[] } {
    const fresh = !session.seen.size;
    const { resolveAttachment } = this.opts;
    const { lines, messages } = promptTurn(input, session, this.opts.core, resolveAttachment);
    // The stable prompt is the thread's developer instructions; memory / context ride on the turn when they change.
    const memory = volatileBlock(input, session, session.lastMemoryRev === undefined && !session.lastVolatileHash);
    const body = fresh ? `## Thread ${input.thread.id}\n${lines.join("\n\n")}` : lines.join("\n\n");
    return { text: memory ? `${memory}\n\n${body}` : body, imagePaths: promptImagePaths(messages, resolveAttachment) };
  }

  /** Put what the turn wrote so far before the message that came in, and the rest of the reply below it. */
  private cutReply(turn: Turn): void {
    const message = turn.cutFor;
    turn.cutFor = turn.writing = undefined;
    if (!message || turn.cancelled) return;
    const raw = turn.rawText || this.turnText(turn);
    turn.rawText = "";
    for (const id of turn.messages.keys()) turn.stored.add(id);
    turn.messages.clear();
    cutReply(turn, raw, message.storeBefore, (id) => this.publishToolCall(turn, id));
  }

  private turnText(turn: Turn): string {
    return [...turn.messages.values()].map((t) => t.trim()).filter(Boolean).join("\n\n").trim();
  }

  private recordUsage(turn: Turn): void {
    const end = turn.usageEnd;
    if (!end) return;
    const start = turn.usageStart;
    const d = (k: keyof CodexTokenUsageBreakdown) => Math.max(0, (end[k] ?? 0) - (start?.[k] ?? 0));
    const input = d("inputTokens");
    const cached = Math.min(input, d("cachedInputTokens"));
    if (!input && !d("outputTokens")) return;
    try {
      this.opts.core.updateRunTokens(turn.runId, {
        inputTokens: input - cached + d("cacheWriteInputTokens"),
        outputTokens: d("outputTokens"),
        cachedTokens: cached,
        costUsd: 0,
      });
    } catch {
      // run finished concurrently
    }
  }

  private async interrupt(turn: Turn): Promise<void> {
    const { conn } = turn;
    if (!conn.proc.alive) return;
    if (!turn.turnId) {
      turn.interruptPending = true;
      return;
    }
    turn.interruptPending = false;
    await conn.proc.request("turn/interrupt", { threadId: turn.codexThreadId, turnId: turn.turnId }, { timeoutMs: 30_000 }).catch((e) => {
      this.opts.logger.debug("codex turn/interrupt failed", { runId: turn.runId, error: errorMessage(e) });
    });
  }

  /* ------------------------------- sessions -------------------------------- */

  private timeout(): number {
    return this.opts.requestTimeoutMs ?? 120_000;
  }

  private command(env: Env): string {
    const command = this.opts.command ?? findCodexExecutable(env);
    if (!command) throw new Error("Codex: `codex` was not found on PATH; install the Codex CLI or use the codex-acp adapter");
    return command;
  }

  private cwdFor(role: AgentRole): string {
    const cfg = { ...role.modelConfig, ...role.podOverrides?.[this.opts.core.podId] };
    return cfg.acpCwd ?? process.cwd();
  }

  private async ensureSession(input: AcpTurnInput, login: HarnessLaunch): Promise<Session> {
    const cwd = this.cwdFor(input.role);
    const key = JSON.stringify([cwd, login.login, input.role.id, input.role.systemInstructions, input.role.allowedTools, input.role.allowedMcpServers, promptKey(input.system)]);
    const existing = this.sessions.get(input.thread.id);
    if (existing && existing.key === key && existing.conn.proc.alive && existing.conn === this.conn && sameLaunch(existing.conn.login, login)) return existing;
    const conn = await this.connection(login);
    if (existing && existing.key === key) {
      // The app-server restarted: rejoin the persisted Codex thread, sending only messages it has not seen.
      try {
        return await this.openThread(conn, input, cwd, key, existing);
      } catch (e) {
        this.opts.logger.info("codex thread/resume failed; starting a fresh thread", { threadId: input.thread.id, error: errorMessage(e) });
      }
    }
    if (existing) this.dropSession(input.thread.id);
    return this.openThread(conn, input, cwd, key);
  }

  private threadParams(input: AcpTurnInput, cwd: string, login: HarnessLaunch): Record<string, unknown> {
    const model = input.role.modelConfig.model;
    const chat = login.via === "hub" ? normalizeHubChatHeader(input.thread.id) : undefined;
    return {
      cwd,
      ...(model && model !== ACP_DEFAULT_MODEL ? { model } : {}),
      // Full access: the agent checks in with the owner in chat when warranted.
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      developerInstructions: `<helm-context>\n${input.system}\n\n${HELM_TOOLS_NOTE}\n</helm-context>`,
      config: {
        "mcp_servers.helm": {
          url: this.opts.mcpUrl(),
          bearer_token_env_var: CODEX_MCP_TOKEN_ENV,
          http_headers: { "X-Helm-Thread": input.thread.id },
        },
        ...(chat ? { [`model_providers.helm_hub.http_headers.${HUB_CHAT_HEADER}`]: chat } : {}),
      },
    };
  }

  private async openThread(conn: Conn, input: AcpTurnInput, cwd: string, key: string, resume?: Session): Promise<Session> {
    const params = this.threadParams(input, cwd, conn.login);
    const res = resume
      ? await conn.proc.request<CodexThreadStartResponse>("thread/resume", { threadId: resume.codexThreadId, ...params, excludeTurns: true }, { timeoutMs: this.timeout() })
      : await conn.proc.request<CodexThreadStartResponse>("thread/start", params, { timeoutMs: this.timeout() });
    const codexThreadId = res?.thread?.id;
    if (!codexThreadId) throw new Error(`Codex: ${resume ? "thread/resume" : "thread/start"} returned no thread id`);
    const model = input.role.modelConfig.model;
    const { seen, runs } = resume ?? newCursor();
    const session: Session = {
      seen,
      runs,
      threadId: input.thread.id,
      key,
      conn,
      codexThreadId,
      cwd,
      ...(resume?.startModel ? { startModel: resume.startModel } : !model || model === ACP_DEFAULT_MODEL ? (res.model ? { startModel: res.model } : {}) : {}),
      ...(resume?.startEffort ? { startEffort: resume.startEffort } : !input.role.modelConfig.effort && res.reasoningEffort ? { startEffort: res.reasoningEffort } : {}),
      ...(resume?.usageTotal ? { usageTotal: resume.usageTotal } : {}),
      ...(resume?.lastMemoryRev !== undefined ? { lastMemoryRev: resume.lastMemoryRev } : {}),
      ...(resume?.lastVolatileHash ? { lastVolatileHash: resume.lastVolatileHash } : {}),
      lastUsed: Date.now(),
    };
    this.sessions.set(input.thread.id, session);
    this.opts.logger.debug(`codex thread ${resume ? "resumed" : "started"}`, { threadId: input.thread.id, codexThreadId, model: res.model });
    return session;
  }

  /** The running process when it has this login, else a new one. */
  private async connection(login: HarnessLaunch): Promise<Conn> {
    // Another caller may be starting one right now, for this login or another.
    while (this.connecting) await this.connecting.catch(() => undefined);
    const old = this.conn;
    if (old?.proc.alive && sameLaunch(old.login, login)) return old;
    this.conn = undefined;
    if (old) this.retire(old);
    const p = this.spawn(login).finally(() => {
      if (this.connecting === p) this.connecting = undefined;
    });
    this.connecting = p;
    return p;
  }

  /** Stop a process that another login replaced, once its last turn is over. */
  private retire(conn: Conn): void {
    if (conn === this.conn || conn.turns.size || [...this.internal.values()].some((t) => t.conn === conn)) return;
    conn.proc.kill();
  }

  private async spawn(login: HarnessLaunch): Promise<Conn> {
    const { logger, clientVersion } = this.opts;
    const env = { ...login.env, [CODEX_MCP_TOKEN_ENV]: this.opts.ownerToken };
    const command = this.command(env);
    let conn!: Conn;
    const spawnedAt = Date.now();
    const proc = new CodexAppServerProcess({
      command,
      args: [...(this.opts.args ?? APP_SERVER_ARGS), ...hideFromCodexCommands(CODEX_MCP_TOKEN_ENV), ...login.args],
      cwd: process.cwd(),
      env,
      onRequest: (method, params) => this.onServerRequest(conn, method, params),
      onNotification: (method, params) => this.onNotification(conn, method, params),
      onExit: ({ code, stderr }) => {
        if (conn) this.forgetConn(conn);
        logger.info("codex app-server exited", { area: "harness", harness: "codex", command, code, durationMs: Date.now() - spawnedAt, stderr: stderr.slice(-500) });
      },
    });
    conn = { login, proc, init: { userAgent: "", codexHome: "", platformFamily: "", platformOs: "" }, turns: new Map(), lastUsed: Date.now() };
    try {
      conn.init = await proc.initialize(clientVersion, this.timeout());
    } catch (e) {
      proc.kill();
      logger.warn("codex app-server failed to initialize", { area: "harness", harness: "codex", command, error: errorMessage(e) });
      throw new Error(`Codex app-server failed to initialize: ${errorMessage(e)}`);
    }
    this.conn = conn;
    logger.info("codex app-server started", { area: "harness", harness: "codex", command, pid: proc.pid, userAgent: conn.init.userAgent, startupMs: Date.now() - spawnedAt });
    return conn;
  }

  /** The process died: fail its in-flight turns; sessions stay so the next turn resumes their Codex threads. */
  private forgetConn(conn: Conn): void {
    if (this.conn === conn) this.conn = undefined;
    const err = new Error(`codex app-server exited${conn.proc.stderrSummary()}`);
    for (const turn of conn.turns.values()) turn.fail(err);
    conn.turns.clear();
    for (const t of this.internal.values()) if (t.conn === conn) t.fail(err);
  }

  private sweep(): void {
    const idleMs = 15 * 60_000;
    const now = Date.now();
    for (const [threadId, s] of this.sessions) if (!s.conn.turns.has(s.codexThreadId) && now - s.lastUsed > idleMs) this.dropSession(threadId);
    const c = this.conn;
    if (c && !this.sessions.size && !c.turns.size && !this.internal.size && now - c.lastUsed > idleMs) {
      this.conn = undefined;
      c.proc.kill();
    }
  }

  private releaseTurn(turn: Turn): void {
    turn.cancelled = true;
    turn.abort.abort();
  }

  /* ------------------------- server → client: events ------------------------ */

  private onNotification(conn: Conn, method: string, params: unknown): void {
    const p = (params ?? {}) as Record<string, any>;
    const internal = typeof p.threadId === "string" ? this.internal.get(p.threadId) : undefined;
    if (internal) return this.onInternalNotification(conn, internal, method, p);
    const turn = typeof p.threadId === "string" ? conn.turns.get(p.threadId) : undefined;
    if (!turn) return;
    if (turn.turnId && typeof p.turnId === "string" && p.turnId !== turn.turnId) return;
    switch (method) {
      case "turn/started":
        if (!turn.turnId && p.turn?.id) {
          turn.turnId = String(p.turn.id);
          if (turn.interruptPending) void this.interrupt(turn);
        }
        return;
      case "turn/completed": {
        const t = p.turn as CodexTurn | undefined;
        if (!t || (turn.turnId && t.id !== turn.turnId)) return;
        turn.complete(t);
        return;
      }
      case "item/agentMessage/delta":
        this.appendAgentText(turn, String(p.itemId ?? ""), String(p.delta ?? ""));
        return;
      case "item/started":
      case "item/completed":
        this.onItem(turn, p.item as CodexThreadItem | undefined, method === "item/completed");
        return;
      case "turn/plan/updated": {
        const plan = Array.isArray(p.plan) ? (p.plan as { step?: string; status?: string }[]) : [];
        const done = plan.filter((s) => s.status === "completed").length;
        const active = plan.find((s) => s.status === "inProgress");
        this.telemetry(turn, `Plan ${done}/${plan.length}${active?.step ? `: ${active.step}` : ""}`, true);
        return;
      }
      case "thread/tokenUsage/updated": {
        const total = p.tokenUsage?.total as CodexTokenUsageBreakdown | undefined;
        if (!total) return;
        turn.usageEnd = total;
        const session = this.sessions.get(turn.thread.id);
        if (session) session.usageTotal = total;
        return;
      }
      case "error":
        if (p.error?.message) {
          turn.lastError = String(p.error.message);
          if (p.willRetry) this.telemetry(turn, `Retrying: ${turn.lastError}`);
        }
        return;
      default:
        return;
    }
  }

  private appendAgentText(turn: Turn, itemId: string, delta: string): void {
    if (!delta) return;
    turn.thinking = false;
    if (turn.writing !== itemId) this.cutReply(turn);
    turn.writing = itemId;
    const prior = turn.messages.get(itemId);
    let out = delta;
    if (prior === undefined) {
      // A new agent message after earlier ones (e.g. commentary between tool calls): separate paragraphs.
      if (turn.rawText.trim()) out = `\n\n${delta}`;
      turn.messages.set(itemId, delta);
    } else {
      turn.messages.set(itemId, prior + delta);
    }
    const { offset, partIndex } = turn.order.addText(out);
    turn.rawText += out;
    this.opts.hub.publish({ type: "message.delta", threadId: turn.thread.id, runId: turn.runId as AgentRun["id"], messageId: turn.messageId, delta: out, offset, partIndex });
  }

  private onAgentMessageCompleted(turn: Turn, item: CodexThreadItem): void {
    const text = typeof item.text === "string" ? item.text : "";
    const streamed = turn.messages.get(item.id);
    if (!text || turn.stored.has(item.id)) return;
    if (streamed === undefined || !streamed.trim()) {
      this.appendAgentText(turn, item.id, text);
      turn.messages.set(item.id, text);
    } else if (streamed !== text) {
      turn.messages.set(item.id, text);
      if (turn.rawText.endsWith(streamed)) {
        turn.rawText = turn.rawText.slice(0, turn.rawText.length - streamed.length) + text;
      }
    }
  }

  private onItem(turn: Turn, item: CodexThreadItem | undefined, completed: boolean): void {
    if (!item || typeof item.type !== "string" || !item.id) return;
    switch (item.type) {
      case "agentMessage":
        if (completed) {
          this.onAgentMessageCompleted(turn, item);
          this.cutReply(turn);
        }
        return;
      case "reasoning":
        if (!completed && !turn.thinking) {
          turn.thinking = true;
          this.telemetry(turn, "Thinking…", true);
        }
        return;
      case "contextCompaction":
        if (!completed) this.telemetry(turn, "Compacting context…", true);
        return;
      default:
        break;
    }
    const d = describeItem(item);
    if (!d) return;
    turn.thinking = false;
    turn.itemMeta.set(item.id, { kind: d.kind, title: d.title, target: d.target, input: d.input, ...(typeof item.processId === "string" && { processId: item.processId }) });
    const prev = turn.toolCalls.get(item.id);
    const reported: ToolCallStatus = d.status ?? (completed ? "succeeded" : "running");
    const status = turn.cancelled ? statusAfterCancel(reported, prev?.status) : reported;
    const done = status === "succeeded" || status === "failed" || status === "stopped" || (completed && status === "blocked");
    turn.toolCalls.set(item.id, {
      ...prev,
      id: item.id,
      tool: d.tool,
      input: { title: d.title, ...(d.input !== undefined ? { input: preview(d.input) } : {}) },
      status: prev?.status === "blocked" && status !== "succeeded" && status !== "failed" ? "blocked" : status,
      startedAt: prev?.startedAt ?? new Date().toISOString(),
      ...(d.output !== undefined ? { output: preview(d.output) } : {}),
      ...(d.error ? { error: d.error } : {}),
      ...(done ? { finishedAt: new Date().toISOString() } : {}),
    });
    this.publishToolCall(turn, item.id);
    if (!completed) this.telemetry(turn, toolCallText({ ...turn.toolCalls.get(item.id)!, status: "running" }), true);
  }

  /** Stream a tool call's current state live (`message.tool_call`) under the turn's message id. */
  private publishToolCall(turn: Turn, id: string): void {
    publishToolCall(this.opts.hub, { threadId: turn.thread.id, runId: turn.runId, messageId: turn.messageId }, turn.toolCalls.get(id), turn.order?.placeOf(id));
  }

  /** Live run telemetry via the run summary (`run.updated`), throttled. */
  private telemetry(turn: Turn, summary: string, important = false): void {
    updateRunSummary(this.opts.core, turn, summary, important);
  }

  /* ----------------------- server → client: requests ------------------------ */

  private async onServerRequest(conn: Conn, method: string, params: unknown): Promise<unknown> {
    const p = (params ?? {}) as Record<string, any>;
    const threadId = typeof p.threadId === "string" ? p.threadId : typeof p.conversationId === "string" ? p.conversationId : undefined;
    const turn = threadId ? conn.turns.get(threadId) : undefined;
    const internal = threadId ? this.internal.get(threadId) : undefined;
    if (internal) {
      // Internal completions are tool-less: decline everything and fail the request.
      this.interruptInternal(conn, internal);
      internal.fail(new InternalToolUseError(method));
    }
    switch (method) {
      case "item/commandExecution/requestApproval": {
        return { decision: this.approveCommand(turn, p.itemId, p.command, p) ? "accept" : "cancel" };
      }
      case "item/fileChange/requestApproval": {
        return { decision: this.approveFileChange(turn, p.itemId, p.grantRoot) ? "accept" : "cancel" };
      }
      case "execCommandApproval": {
        const command = Array.isArray(p.command) ? p.command.join(" ") : p.command;
        return { decision: this.approveCommand(turn, p.callId, command, p) ? "approved" : "abort" };
      }
      case "applyPatchApproval": {
        if (turn && p.fileChanges && typeof p.fileChanges === "object") {
          const paths = Object.keys(p.fileChanges);
          turn.itemMeta.set(String(p.callId), { kind: "edit", title: `Edit ${paths.join(", ")}`.slice(0, 200), target: paths[0] ?? "", input: { paths } });
        }
        return { decision: this.approveFileChange(turn, p.callId, p.grantRoot) ? "approved" : "abort" };
      }
      case "item/permissions/requestApproval": {
        const granted = this.approve(turn, p.itemId, { tool: "acp.other", title: `grant extra permissions${p.reason ? ` (${p.reason})` : ""}` });
        return { permissions: granted ? grantedPermissions(p.permissions) : {}, scope: "turn" };
      }
      case "mcpServer/elicitation/request": {
        const server = String(p.serverName ?? "");
        // Helm's own MCP tools are always allowed; ToolRegistry.invoke checks owner-only access and worker scope.
        if (server.trim().toLowerCase() === "helm") return { action: "accept", content: {}, _meta: null };
        if (p.mode === "url") return { action: "decline", content: null, _meta: null };
        return this.approve(turn) ? { action: "accept", content: {}, _meta: null } : { action: "cancel", content: null, _meta: null };
      }
      case "item/tool/requestUserInput":
        // Helm cannot answer interactive questions mid-turn; the agent should ask in its reply instead.
        return { answers: {} };
      case "item/tool/call":
        return { contentItems: [{ type: "inputText", text: "Helm registers no dynamic tools on this thread." }], success: false };
      default:
        throw new CodexRpcError(CODEX_RPC_ERRORS.methodNotFound, `Helm does not handle ${method}`);
    }
  }

  private approveCommand(turn: Turn | undefined, itemId: unknown, command: unknown, p: Record<string, any>): boolean {
    const known = turn && typeof itemId === "string" ? turn.itemMeta.get(itemId) : undefined;
    const cmd = typeof command === "string" && command ? command : known?.target ?? "";
    return this.approve(turn, itemId, {
      tool: "acp.execute",
      title: cmd ? `run \`${cmd.slice(0, 200)}\`` : "run a command",
      input: {
        command: cmd,
        ...(typeof p.cwd === "string" ? { cwd: p.cwd } : {}),
        ...(p.reason ? { reason: p.reason } : {}),
        ...(p.networkApprovalContext ? { network: p.networkApprovalContext } : {}),
      },
    });
  }

  private approveFileChange(turn: Turn | undefined, itemId: unknown, grantRoot: unknown): boolean {
    const known = turn && typeof itemId === "string" ? turn.itemMeta.get(itemId) : undefined;
    return this.approve(turn, itemId, {
      tool: known?.kind === "delete" ? "acp.delete" : "acp.edit",
      title: `edit ${(typeof grantRoot === "string" && grantRoot) || "file change"}`.slice(0, 500),
      input: known?.input,
    });
  }

  /**
   * Answer a Codex approval request (same as `AcpRunner`): granted unless the run was cancelled. The
   * request is recorded as a tool call when Codex named an item it has not announced yet.
   */
  private approve(turn: Turn | undefined, itemId?: unknown, call?: { tool: string; title: string; input?: unknown }): boolean {
    if (!turn || turn.cancelled) return false;
    if (call && typeof itemId === "string" && itemId) {
      const prev = turn.toolCalls.get(itemId);
      turn.toolCalls.set(itemId, {
        ...prev,
        id: itemId,
        tool: prev?.tool ?? call.tool,
        input: prev?.input ?? { title: turn.itemMeta.get(itemId)?.title ?? call.title, ...(call.input !== undefined ? { input: preview(call.input) } : {}) },
        status: !prev || prev.status === "blocked" ? "pending" : prev.status,
        startedAt: prev?.startedAt ?? new Date().toISOString(),
      });
      this.publishToolCall(turn, itemId);
    }
    return true;
  }
}

/* -------------------------------------------------------------------------- */

interface ItemDescription {
  kind: string;
  tool: string;
  title: string;
  target: string;
  input?: unknown;
  output?: unknown;
  status?: ToolCallStatus;
  error?: string;
}

function mapItemStatus(s: unknown): ToolCallStatus | undefined {
  switch (s) {
    case "inProgress":
      return "running";
    case "completed":
      return "succeeded";
    case "failed":
    case "interrupted":
      return "failed";
    case "declined":
      return "blocked";
    default:
      return undefined;
  }
}

/** Tool-like Codex thread items → Helm tool call fields (`undefined` for messages / reasoning / plans). */
export function describeItem(item: CodexThreadItem): ItemDescription | undefined {
  const it = item as Record<string, any>;
  const status = mapItemStatus(it.status);
  switch (item.type) {
    case "commandExecution": {
      const command = String(it.command ?? "");
      return {
        kind: "execute",
        tool: "acp.execute",
        title: command || "command",
        target: command,
        input: { command, ...(it.cwd ? { cwd: it.cwd } : {}) },
        ...(it.aggregatedOutput != null || it.exitCode != null ? { output: { exitCode: it.exitCode ?? null, output: it.aggregatedOutput ?? "" } } : {}),
        ...(status ? { status } : {}),
      };
    }
    case "fileChange": {
      const changes = Array.isArray(it.changes) ? (it.changes as { path?: string; kind?: { type?: string } }[]) : [];
      const paths = changes.map((c) => String(c.path ?? "")).filter(Boolean);
      const allDeletes = changes.length > 0 && changes.every((c) => c.kind?.type === "delete");
      const kind = allDeletes ? "delete" : "edit";
      return {
        kind,
        tool: `acp.${kind}`,
        title: `${allDeletes ? "Delete" : "Edit"} ${paths.join(", ") || "files"}`.slice(0, 200),
        target: paths[0] ?? "",
        input: { changes: changes.map((c) => ({ path: c.path, kind: c.kind?.type })) },
        ...(status ? { status } : {}),
      };
    }
    case "mcpToolCall": {
      const server = String(it.server ?? "");
      const tool = String(it.tool ?? "");
      return {
        kind: "other",
        tool: "acp.mcp",
        title: `${server}.${tool}`,
        target: `mcp:${server}/${tool}`,
        input: { server, tool, arguments: it.arguments },
        ...(it.result != null ? { output: it.result } : {}),
        ...(it.error?.message ? { error: String(it.error.message) } : {}),
        ...(status ? { status } : {}),
      };
    }
    case "dynamicToolCall":
      return {
        kind: "other",
        tool: "acp.other",
        title: String(it.tool ?? "tool"),
        target: String(it.tool ?? ""),
        input: { arguments: it.arguments },
        ...(status ? { status } : {}),
      };
    case "webSearch":
      return { kind: "fetch", tool: "acp.fetch", title: `Search: ${String(it.query ?? "")}`.slice(0, 200), target: String(it.query ?? ""), input: { query: it.query } };
    case "imageView":
      return { kind: "read", tool: "acp.read", title: `View ${String(it.path ?? "image")}`, target: String(it.path ?? ""), input: { path: it.path } };
    case "collabAgentToolCall":
      return {
        kind: "other",
        tool: "acp.agent",
        title: `Sub-agent ${String(it.tool ?? "")}`.trim(),
        target: String(it.tool ?? ""),
        input: { tool: it.tool, ...(it.prompt ? { prompt: it.prompt } : {}) },
        ...(status ? { status } : {}),
      };
    default:
      return undefined;
  }
}

/** `RequestPermissionProfile` (nullable fields) → `GrantedPermissionProfile` (optional fields). */
function grantedPermissions(requested: unknown): Record<string, unknown> {
  if (!requested || typeof requested !== "object") return {};
  return Object.fromEntries(Object.entries(requested as Record<string, unknown>).filter(([, v]) => v !== null && v !== undefined));
}
