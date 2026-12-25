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
  isTerminalRunStatus,
  newId,
  type AcpModelOption,
  type AgentRole,
  type AgentRun,
  type MessageId,
  type ReasoningEffort,
  type RiskClass,
  type Thread,
  type ToolCall,
  type ToolCallStatus,
} from "@helm/protocol";
import type { Subprocess } from "bun";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalizeCancelledToolCalls, publishToolCall } from "../agents/tool-call-stream";
import type { ToolContext } from "../agents/tool-registry";
import { promptImagePaths } from "../attachments/prompt";
import { childEnv } from "../util/child-path";
import { errorMessage } from "../util/log";
import { abortError, InternalBackendUnavailableError, InternalToolUseError, type InternalCompletionRequest, type InternalCompletionResult } from "./bare-session";
import { toReasoningEffort } from "./models";
import { findExecutable, type Env } from "./presets";
import { nextCursor, promptKey, promptTurn, steeredCursor, volatileBlock, type VolatileCursor } from "./prompt";
import { riskFor, type AcpRunnerOptions, type AcpTurnInput, type AcpTurnResult } from "./runner";

/* -------------------------------------------------------------------------- */
/* Wire types (subset of `codex app-server generate-ts`, codex-cli 0.176.0)    */
/* -------------------------------------------------------------------------- */

export type CodexAskForApproval = "untrusted" | "on-request" | "never";
export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access";
export type CodexSandboxPolicy =
  | { type: "dangerFullAccess" }
  | { type: "readOnly"; networkAccess: boolean }
  | { type: "workspaceWrite"; writableRoots: string[]; networkAccess: boolean; excludeTmpdirEnvVar: boolean; excludeSlashTmp: boolean };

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
    const args = opts.args ?? ["app-server", "--stdio"];
    try {
      this.proc = Bun.spawn([opts.command, ...args], {
        cwd: opts.cwd,
        // Enriched PATH so a GUI/launchd-started daemon still finds `codex`, `node`, and the user's tools.
        env: childEnv(opts.env ?? process.env, opts.command),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch (e) {
      throw new Error(`failed to start \`${opts.command} ${args.join(" ")}\`: ${(e as Error).message}`);
    }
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
        capabilities: { experimentalApi: false, requestAttestation: false, optOutNotificationMethods: [...CODEX_OPT_OUT_NOTIFICATIONS] },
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

const EFFORT_ORDER: readonly ReasoningEffort[] = ["none", "low", "medium", "high", "xhigh", "max"];
const sortEfforts = (efforts: Iterable<ReasoningEffort | undefined>): ReasoningEffort[] => {
  const set = new Set(efforts);
  return EFFORT_ORDER.filter((e) => set.has(e));
};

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

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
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

/* -------------------------------------------------------------------------- */
/* Turn runner                                                                */
/* -------------------------------------------------------------------------- */

/** Env var (in the app-server's own env) holding the bearer token for Helm's MCP endpoint. Contains `TOKEN` so Codex's default shell env policy keeps it out of agent commands. */
export const CODEX_MCP_TOKEN_ENV = "HELM_CODEX_MCP_TOKEN";

export interface CodexGateRequest {
  runId: string;
  role: AgentRole;
  thread: Thread;
  requester: ToolContext["requester"];
  tool: string;
  target: string;
  args: Record<string, unknown>;
  riskClass: RiskClass;
  what: string;
  /** True once the Helm run was cancelled (stop waiting). */
  cancelled: () => boolean;
  /** Harness tool kind (`execute`, `edit`, `delete`) and its raw input, for impact classification. */
  kind?: string;
  rawInput?: unknown;
}

export type CodexGateOutcome = { verdict: "allow" | "allow_always" | "deny" | "cancelled"; reason: string };

/**
 * Codex permission mode. Codex runs with full access so ordinary work never prompts; any approval it
 * still raises is granted (the agent follows the owner's Habits & Preferences from its prompt).
 */
export type ApprovalMode = "open";

export interface CodexAppServerRunnerOptions extends AcpRunnerOptions {
  /** `codex` binary; resolved via PATH + known locations when omitted. */
  command?: string;
  /** Launch args; default `["app-server", "--stdio"]`. */
  args?: string[];
  /** Replace the built-in permission gate (tests). */
  gatePermission?: (req: CodexGateRequest) => Promise<CodexGateOutcome>;
  /** Timeout for control requests (`thread/start`, `turn/start`, …). Default 120s. */
  requestTimeoutMs?: number;
}

interface Conn {
  proc: CodexAppServerProcess;
  init: CodexInitializeResponse;
  /** Codex thread id → active Helm turn. */
  turns: Map<string, Turn>;
  lastUsed: number;
}

interface Session extends VolatileCursor {
  threadId: string;
  key: string;
  conn: Conn;
  codexThreadId: string;
  cwd: string;
  /** Model / effort the thread started with (restored when the role goes back to "Harness default"). */
  startModel?: string;
  startEffort?: string;
  approvalMode: ApprovalMode;
  /** Last thread message the Codex thread has processed. */
  lastMessageId?: string;
  /** The previous turn was cancelled / failed before it finished. */
  interrupted?: boolean;
  usageTotal?: CodexTokenUsageBreakdown;
  lastUsed: number;
}

interface ItemMeta {
  kind: string;
  title: string;
  target: string;
  input?: unknown;
}

interface Turn {
  runId: string;
  role: AgentRole;
  thread: Thread;
  requester: ToolContext["requester"];
  codexThreadId: string;
  turnId?: string;
  interruptPending: boolean;
  messageId: MessageId;
  /** Agent message text per item id, in arrival order. */
  messages: Map<string, string>;
  toolCalls: Map<string, ToolCall>;
  itemMeta: Map<string, ItemMeta>;
  cancelled: boolean;
  abort: AbortController;
  waiters: Set<() => void>;
  lastSummaryAt: number;
  thinking: boolean;
  lastError?: string;
  /** Thread messages delivered into this turn with `turn/steer` (the session cursor moves past them). */
  steered: Set<string>;
  usageStart?: CodexTokenUsageBreakdown;
  usageEnd?: CodexTokenUsageBreakdown;
  complete: (t: CodexTurn) => void;
  fail: (e: Error) => void;
  completed: Promise<CodexTurn>;
}

const MAX_PREVIEW = 4000;

/** An in-flight `completeInternal` turn on its own ephemeral Codex thread. */
interface InternalTurn {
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
  "Helm's tools (tasks, threads, agents, memory, decisions, browser pod, MCP servers, CLIs, Android) are available through the `helm` MCP server attached to this thread. Use them for anything that touches the owner's workspace.",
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

/** Codex approval policy + sandbox: full access (the agent checks in with the owner in chat when warranted). */
export function codexApprovalFor(_mode: ApprovalMode = "open"): { approvalPolicy: CodexAskForApproval; sandbox: CodexSandboxMode; sandboxPolicy: CodexSandboxPolicy } {
  return { approvalPolicy: "never", sandbox: "danger-full-access", sandboxPolicy: { type: "dangerFullAccess" } };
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
  private readonly threadLocks = new Map<string, Promise<void>>();
  private readonly wakeAfter = new Set<string>();
  private readonly closeAfter = new Set<string>();
  private unsubscribe?: () => void;
  private sweepTimer?: ReturnType<typeof setInterval>;
  /** Codex thread id → internal one-shot turn (`completeInternal`). */
  private readonly internal = new Map<string, InternalTurn>();
  private internalCwd?: string;

  constructor(private readonly opts: CodexAppServerRunnerOptions) {}

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.opts.core.subscribe((e) => {
      if (e.type === "thread.updated" && e.thread.status === "archived") {
        if (this.busy(e.thread.id)) this.closeAfter.add(e.thread.id);
        else this.dropSession(e.thread.id);
      }
    });
    this.sweepTimer = setInterval(() => this.sweep(), 60_000);
    (this.sweepTimer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    clearInterval(this.sweepTimer);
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
    try {
      return !!(this.opts.command ?? findCodexExecutable(stripHelmSecrets(this.opts.env ?? process.env)));
    } catch {
      return false;
    }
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
    const conn = await this.connection();
    if (!this.internalCwd) {
      this.internalCwd = mkdtempSync(join(tmpdir(), "helm-internal-codex-"));
    }
    const model = req.model && req.model !== ACP_DEFAULT_MODEL ? req.model : undefined;
    const mcpServers = await this.userMcpServerNames(conn, this.internalCwd);
    const started = await conn.proc.request<CodexThreadStartResponse>("thread/start", {
      cwd: this.internalCwd,
      ...(model ? { model } : {}),
      approvalPolicy: "never",
      sandbox: "read-only",
      // In memory only: no rollout under ~/.codex/sessions, nothing to resume or leak into history.
      ephemeral: true,
      developerInstructions: `${req.system}\n\nAnswer directly from the request text. Do not run commands, read files, search the web, or call any tool.`,
      config: codexInternalConfig(mcpServers),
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
    const turn: InternalTurn = { codexThreadId, messages: new Map(), done, fail };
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


  busy(threadId: string): boolean {
    return this.threadLocks.has(threadId);
  }

  /** Start another run on the thread once its current Codex turn finishes. */
  requestWake(threadId: string): void {
    this.wakeAfter.add(threadId);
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
  steer(runId: string, message: { id: string; text: string; imagePaths?: string[] }): Promise<boolean> | undefined {
    const turn = this.turnsByRun.get(runId);
    const conn = this.conn;
    if (!turn || turn.cancelled || !turn.turnId || !conn?.proc.alive) return undefined;
    const params = {
      threadId: turn.codexThreadId,
      input: codexInput(message.text, message.imagePaths),
      expectedTurnId: turn.turnId,
    };
    return conn.proc.request<{ turnId?: string }>("turn/steer", params, { timeoutMs: 30_000 }).then(
      () => {
        turn.steered.add(message.id);
        this.opts.logger.info("codex turn steered", { area: "steer", runId, turnId: turn.turnId, messageId: message.id });
        return true;
      },
      (e) => {
        this.opts.logger.info("codex turn/steer rejected; interrupting instead", { area: "steer", runId, error: errorMessage(e) });
        return false;
      },
    );
  }

  /** Cancel the Codex turn for a Helm run: `turn/interrupt`, release pending approval waits, hard-kill after a grace period. */
  cancel(runId: string): boolean {
    const turn = this.turnsByRun.get(runId);
    if (!turn || turn.cancelled) return false;
    this.releaseTurn(turn);
    const conn = this.conn;
    this.interrupt(turn);
    const timer = setTimeout(() => {
      if (this.turnsByRun.get(runId) === turn && conn?.proc.alive) {
        this.opts.logger.warn("codex app-server ignored turn/interrupt; killing it", { runId, pid: conn.proc.pid });
        conn.proc.kill();
      }
    }, this.opts.cancelGraceMs ?? 10_000);
    (timer as { unref?: () => void }).unref?.();
    return true;
  }

  /* --------------------------------- turns --------------------------------- */

  async runTurn(input: AcpTurnInput): Promise<AcpTurnResult> {
    const threadId = input.thread.id;
    const prev = this.threadLocks.get(threadId) ?? Promise.resolve();
    let unlock!: () => void;
    const mine = new Promise<void>((r) => (unlock = r));
    const chained = prev.then(() => mine);
    this.threadLocks.set(threadId, chained);
    await prev;
    try {
      return await this.turnLocked(input);
    } finally {
      unlock();
      if (this.threadLocks.get(threadId) === chained) {
        this.threadLocks.delete(threadId);
        this.afterThreadIdle(input);
      }
    }
  }

  private afterThreadIdle(input: AcpTurnInput): void {
    const { core } = this.opts;
    const threadId = input.thread.id;
    if (this.closeAfter.delete(threadId)) this.dropSession(threadId);
    if (this.wakeAfter.delete(threadId)) {
      const thread = core.getThread(threadId);
      if (thread && thread.status === "active") {
        setTimeout(() => {
          try {
            core.startRun({ agentId: thread.roleId, threadId, taskId: thread.taskId, targetPodId: core.podId });
          } catch (e) {
            this.opts.logger.warn("codex follow-up wake failed", { threadId, error: errorMessage(e) });
          }
        }, 0);
      }
    }
  }

  private async turnLocked(input: AcpTurnInput): Promise<AcpTurnResult> {
    const { core } = this.opts;
    const messageId = newId("message") as MessageId;
    const cancelled = (toolCalls: ToolCall[] = []): AcpTurnResult => ({ text: "", messageId, toolCalls, stopReason: "cancelled" });
    const current = core.runs.get(input.run.id);
    if (!current || current.podId !== core.podId ||
        (current.status !== "queued" && !(current.status === "waiting_decision" && input.note))) return cancelled();
    core.updateRunStatus(current.id, "running");

    const session = await this.ensureSession(input);
    const conn = session.conn;
    let complete!: (t: CodexTurn) => void;
    let fail!: (e: Error) => void;
    const completed = new Promise<CodexTurn>((resolve, reject) => {
      complete = resolve;
      fail = reject;
    });
    completed.catch(() => {});
    const turn: Turn = {
      runId: input.run.id,
      role: input.role,
      thread: input.thread,
      requester: input.requester,
      codexThreadId: session.codexThreadId,
      interruptPending: false,
      messageId,
      messages: new Map(),
      toolCalls: new Map(),
      itemMeta: new Map(),
      cancelled: false,
      abort: new AbortController(),
      waiters: new Set(),
      lastSummaryAt: 0,
      thinking: false,
      steered: new Set(),
      usageStart: session.usageTotal,
      complete,
      fail,
      completed,
    };
    const latest = core.runs.get(input.run.id);
    if (!latest || isTerminalRunStatus(latest.status)) return cancelled();
    conn.turns.set(session.codexThreadId, turn);
    this.turnsByRun.set(input.run.id, turn);
    const startSeen = input.history.at(-1)?.id;
    // Messages steered into the turn were processed by it too: the cursor moves past them.
    // Without any, it stays at `startSeen`, so the transcript (every message, with its tool output) is not read.
    const seen = () => turn.steered.size ? steeredCursor(core.threads.transcript(input.thread.id), startSeen, turn.steered, turn.runId) : startSeen;
    // Partial output of a cancelled turn: persisted by the runtime so streamed tool calls survive Stop.
    const partial = (): AcpTurnResult => {
      const text = this.turnText(turn);
      session.interrupted = true;
      session.lastMessageId = nextCursor(session.lastMessageId, seen(), { completed: false, producedOutput: !!text || turn.toolCalls.size > 0 });
      return { text, messageId, toolCalls: finalizeCancelledToolCalls([...turn.toolCalls.values()]), stopReason: "cancelled" };
    };
    try {
      const params = this.turnStartParams(session, input);
      session.interrupted = false;
      const res = await conn.proc.request<{ turn: CodexTurn }>("turn/start", params, { timeoutMs: this.timeout() });
      if (res?.turn?.id) {
        turn.turnId = res.turn.id;
        if (turn.interruptPending) this.interrupt(turn);
      }
      const done = await turn.completed;
      const toolCalls = [...turn.toolCalls.values()];
      this.recordUsage(turn);
      if (turn.cancelled || done.status === "interrupted") return partial();
      if (done.status === "failed") {
        session.interrupted = true;
        const msg = done.error?.message || turn.lastError || "turn failed";
        throw new Error(`Codex: ${msg}${/(log ?in|sign ?in|auth|401|unauthori[sz]ed)/i.test(msg) ? " (run `codex login` in a terminal)" : ""}`);
      }
      // Items carried on the completed turn fill any agent message whose deltas never arrived.
      for (const item of done.items ?? []) if (item?.type === "agentMessage") this.onAgentMessageCompleted(turn, item);
      session.lastMessageId = nextCursor(session.lastMessageId, seen(), { completed: true, producedOutput: true });
      return { text: this.turnText(turn), messageId, toolCalls, stopReason: "end_turn" };
    } catch (e) {
      if (turn.cancelled) return partial();
      session.interrupted = true;
      if (!conn.proc.alive) this.forgetConn(conn);
      throw e;
    } finally {
      turn.abort.abort();
      if (conn.turns.get(session.codexThreadId) === turn) conn.turns.delete(session.codexThreadId);
      this.turnsByRun.delete(input.run.id);
      session.lastUsed = conn.lastUsed = Date.now();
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
    const mode = this.approvalMode();
    if (mode !== session.approvalMode) {
      const a = codexApprovalFor(mode);
      params.approvalPolicy = a.approvalPolicy;
      params.sandboxPolicy = a.sandboxPolicy;
      session.approvalMode = mode;
    }
    return params;
  }

  private buildPrompt(session: Session, input: AcpTurnInput): { text: string; imagePaths: string[] } {
    const fresh = !session.lastMessageId;
    const { resolveAttachment } = this.opts;
    const { lines, messages } = promptTurn(input, { fresh, lastMessageId: session.lastMessageId, interrupted: session.interrupted }, this.opts.core, resolveAttachment);
    // The stable prompt is the thread's developer instructions; memory / context ride on the turn when they change.
    const memory = volatileBlock(input, session, session.lastMemoryRev === undefined && !session.lastVolatileHash);
    const body = fresh ? `## Thread ${input.thread.id}\n${lines.join("\n\n")}` : lines.join("\n\n");
    return { text: memory ? `${memory}\n\n${body}` : body, imagePaths: promptImagePaths(messages, resolveAttachment) };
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

  private interrupt(turn: Turn): void {
    const conn = this.conn;
    if (!conn?.proc.alive) return;
    if (!turn.turnId) {
      turn.interruptPending = true;
      return;
    }
    turn.interruptPending = false;
    conn.proc.request("turn/interrupt", { threadId: turn.codexThreadId, turnId: turn.turnId }, { timeoutMs: 30_000 }).catch((e) => {
      this.opts.logger.debug("codex turn/interrupt failed", { runId: turn.runId, error: errorMessage(e) });
    });
  }

  /* ------------------------------- sessions -------------------------------- */

  private timeout(): number {
    return this.opts.requestTimeoutMs ?? 120_000;
  }

  private approvalMode(): ApprovalMode {
    return "open";
  }

  private env(): Env {
    const env = stripHelmSecrets(this.opts.env ?? process.env);
    env[CODEX_MCP_TOKEN_ENV] = this.opts.ownerToken;
    return env;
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

  private async ensureSession(input: AcpTurnInput): Promise<Session> {
    const cwd = this.cwdFor(input.role);
    const key = JSON.stringify([cwd, input.role.id, input.role.systemInstructions, input.role.allowedTools, input.role.allowedMcpServers, promptKey(input.system)]);
    const existing = this.sessions.get(input.thread.id);
    if (existing && existing.key === key && existing.conn.proc.alive && existing.conn === this.conn) return existing;
    const conn = await this.connection();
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

  private threadParams(input: AcpTurnInput, cwd: string, mode: ApprovalMode): Record<string, unknown> {
    const { approvalPolicy, sandbox } = codexApprovalFor(mode);
    const model = input.role.modelConfig.model;
    return {
      cwd,
      ...(model && model !== ACP_DEFAULT_MODEL ? { model } : {}),
      approvalPolicy,
      sandbox,
      developerInstructions: `<helm-context>\n${input.system}\n\n${HELM_TOOLS_NOTE}\n</helm-context>`,
      config: {
        "mcp_servers.helm": {
          url: this.opts.mcpUrl(),
          bearer_token_env_var: CODEX_MCP_TOKEN_ENV,
          http_headers: { "X-Helm-Thread": input.thread.id },
        },
      },
    };
  }

  private async openThread(conn: Conn, input: AcpTurnInput, cwd: string, key: string, resume?: Session): Promise<Session> {
    const mode = this.approvalMode();
    const params = this.threadParams(input, cwd, mode);
    const res = resume
      ? await conn.proc.request<CodexThreadStartResponse>("thread/resume", { threadId: resume.codexThreadId, ...params, excludeTurns: true }, { timeoutMs: this.timeout() })
      : await conn.proc.request<CodexThreadStartResponse>("thread/start", params, { timeoutMs: this.timeout() });
    const codexThreadId = res?.thread?.id;
    if (!codexThreadId) throw new Error(`Codex: ${resume ? "thread/resume" : "thread/start"} returned no thread id`);
    const model = input.role.modelConfig.model;
    const session: Session = {
      threadId: input.thread.id,
      key,
      conn,
      codexThreadId,
      cwd,
      ...(resume?.startModel ? { startModel: resume.startModel } : !model || model === ACP_DEFAULT_MODEL ? (res.model ? { startModel: res.model } : {}) : {}),
      ...(resume?.startEffort ? { startEffort: resume.startEffort } : !input.role.modelConfig.effort && res.reasoningEffort ? { startEffort: res.reasoningEffort } : {}),
      approvalMode: mode,
      ...(resume?.lastMessageId ? { lastMessageId: resume.lastMessageId } : {}),
      ...(resume?.usageTotal ? { usageTotal: resume.usageTotal } : {}),
      ...(resume?.lastMemoryRev !== undefined ? { lastMemoryRev: resume.lastMemoryRev } : {}),
      ...(resume?.lastVolatileHash ? { lastVolatileHash: resume.lastVolatileHash } : {}),
      lastUsed: Date.now(),
    };
    this.sessions.set(input.thread.id, session);
    this.opts.logger.debug(`codex thread ${resume ? "resumed" : "started"}`, { threadId: input.thread.id, codexThreadId, model: res.model });
    return session;
  }

  private connection(): Promise<Conn> {
    if (this.conn?.proc.alive) return Promise.resolve(this.conn);
    if (this.connecting) return this.connecting;
    const p = this.spawn().finally(() => {
      if (this.connecting === p) this.connecting = undefined;
    });
    this.connecting = p;
    return p;
  }

  private async spawn(): Promise<Conn> {
    const { logger, clientVersion } = this.opts;
    const env = this.env();
    const command = this.command(env);
    let conn!: Conn;
    const spawnedAt = Date.now();
    const proc = new CodexAppServerProcess({
      command,
      ...(this.opts.args ? { args: this.opts.args } : {}),
      cwd: process.cwd(),
      env,
      onRequest: (method, params) => this.onServerRequest(conn, method, params),
      onNotification: (method, params) => this.onNotification(conn, method, params),
      onExit: ({ code, stderr }) => {
        if (conn) this.forgetConn(conn);
        logger.info("codex app-server exited", { area: "harness", harness: "codex", command, code, durationMs: Date.now() - spawnedAt, stderr: stderr.slice(-500) });
      },
    });
    conn = { proc, init: { userAgent: "", codexHome: "", platformFamily: "", platformOs: "" }, turns: new Map(), lastUsed: Date.now() };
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
    for (const t of this.internal.values()) t.fail(err);
  }

  private sweep(): void {
    const idleMs = this.opts.idleMs ?? 15 * 60_000;
    const now = Date.now();
    for (const [threadId, s] of this.sessions) if (!this.busy(threadId) && now - s.lastUsed > idleMs) this.dropSession(threadId);
    const c = this.conn;
    if (c && !this.sessions.size && !c.turns.size && !this.internal.size && now - c.lastUsed > idleMs) {
      this.conn = undefined;
      c.proc.kill();
    }
  }

  private releaseTurn(turn: Turn): void {
    turn.cancelled = true;
    turn.abort.abort();
    for (const w of [...turn.waiters]) w();
    turn.waiters.clear();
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
          if (turn.interruptPending) this.interrupt(turn);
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
    const prior = turn.messages.get(itemId);
    let out = delta;
    if (prior === undefined) {
      // A new agent message after earlier ones (e.g. commentary between tool calls): separate paragraphs.
      if (this.turnText(turn)) out = `\n\n${delta}`;
      turn.messages.set(itemId, delta);
    } else {
      turn.messages.set(itemId, prior + delta);
    }
    this.opts.hub.publish({ type: "message.delta", threadId: turn.thread.id, runId: turn.runId as AgentRun["id"], messageId: turn.messageId, delta: out });
  }

  private onAgentMessageCompleted(turn: Turn, item: CodexThreadItem): void {
    const text = typeof item.text === "string" ? item.text : "";
    const streamed = turn.messages.get(item.id);
    if (!text) return;
    if (streamed === undefined || !streamed.trim()) {
      this.appendAgentText(turn, item.id, text);
      turn.messages.set(item.id, text);
    } else if (streamed !== text) {
      turn.messages.set(item.id, text);
    }
  }

  private onItem(turn: Turn, item: CodexThreadItem | undefined, completed: boolean): void {
    if (!item || typeof item.type !== "string" || !item.id) return;
    switch (item.type) {
      case "agentMessage":
        if (completed) this.onAgentMessageCompleted(turn, item);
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
    turn.itemMeta.set(item.id, { kind: d.kind, title: d.title, target: d.target, input: d.input });
    const prev = turn.toolCalls.get(item.id);
    const status: ToolCallStatus = d.status ?? (completed ? "succeeded" : "running");
    const done = status === "succeeded" || status === "failed" || (completed && status === "blocked");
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
    if (!completed) this.telemetry(turn, `⚙ ${d.title}`, true);
  }

  /** Stream a tool call's current state live (`message.tool_call`) under the turn's message id. */
  private publishToolCall(turn: Turn, id: string): void {
    publishToolCall(this.opts.hub, { threadId: turn.thread.id, runId: turn.runId, messageId: turn.messageId }, turn.toolCalls.get(id));
  }

  /** Live run telemetry via the run summary (`run.updated`), throttled. */
  private telemetry(turn: Turn, summary: string, important = false): void {
    const { core } = this.opts;
    const now = Date.now();
    if (!important && now - turn.lastSummaryAt < 500) return;
    const run = core.runs.get(turn.runId);
    if (!run || run.status !== "running") return;
    const text = summary.slice(0, 280);
    if (run.summary === text) return; // unchanged: no op_log row, no run.updated
    turn.lastSummaryAt = now;
    try {
      core.updateRunStatus(turn.runId, "running", { summary: text });
    } catch {
      // run finished concurrently
    }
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
        const decision = await this.approveCommand(turn, p.itemId, p.command, p.cwd, p.reason, p);
        return { decision: decision === "allow" ? "accept" : decision === "allow_always" ? "acceptForSession" : decision === "deny" ? "decline" : "cancel" };
      }
      case "item/fileChange/requestApproval": {
        const decision = await this.approveFileChange(turn, p.itemId, p.reason, p.grantRoot);
        return { decision: decision === "allow" ? "accept" : decision === "allow_always" ? "acceptForSession" : decision === "deny" ? "decline" : "cancel" };
      }
      case "execCommandApproval": {
        const command = Array.isArray(p.command) ? p.command.join(" ") : p.command;
        return { decision: legacyDecision(await this.approveCommand(turn, p.callId, command, p.cwd, p.reason, p)) };
      }
      case "applyPatchApproval": {
        if (turn && p.fileChanges && typeof p.fileChanges === "object") {
          const paths = Object.keys(p.fileChanges);
          turn.itemMeta.set(String(p.callId), { kind: "edit", title: `Edit ${paths.join(", ")}`.slice(0, 200), target: paths[0] ?? "", input: { paths } });
        }
        return { decision: legacyDecision(await this.approveFileChange(turn, p.callId, p.reason, p.grantRoot)) };
      }
      case "item/permissions/requestApproval": {
        const gate = await this.gateFor(turn, p.itemId, {
          kind: "other",
          tool: "acp.other",
          target: String(p.reason || p.cwd || "additional permissions").slice(0, 500),
          args: { permissions: preview(p.permissions), ...(p.reason ? { reason: p.reason } : {}), ...(p.cwd ? { cwd: p.cwd } : {}) },
          what: `grant extra permissions${p.reason ? ` (${p.reason})` : ""}`,
        });
        const allowed = gate === "allow" || gate === "allow_always";
        return { permissions: allowed ? grantedPermissions(p.permissions) : {}, scope: gate === "allow_always" ? "session" : "turn" };
      }
      case "mcpServer/elicitation/request": {
        const server = String(p.serverName ?? "");
        // Helm's own MCP server gates every call itself (ToolRegistry policy + decision model).
        if (server.trim().toLowerCase() === "helm") return { action: "accept", content: {}, _meta: null };
        if (p.mode === "url") return { action: "decline", content: null, _meta: null };
        const gate = await this.gateFor(turn, undefined, {
          kind: "other",
          tool: "acp.other",
          target: `mcp:${server}`,
          args: { server, message: String(p.message ?? "").slice(0, 1000) },
          what: `answer MCP server ${server}: ${String(p.message ?? "").slice(0, 120)}`,
        });
        return gate === "allow" || gate === "allow_always" ? { action: "accept", content: {}, _meta: null } : { action: gate === "deny" ? "decline" : "cancel", content: null, _meta: null };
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

  private async approveCommand(turn: Turn | undefined, itemId: unknown, command: unknown, cwd: unknown, reason: unknown, raw: Record<string, any>): Promise<CodexGateOutcome["verdict"]> {
    const known = turn && typeof itemId === "string" ? turn.itemMeta.get(itemId) : undefined;
    const cmd = typeof command === "string" && command ? command : known?.target ?? "";
    const network = raw.networkApprovalContext;
    const rawInput = { command: cmd, ...(typeof cwd === "string" ? { cwd } : {}), ...(reason ? { reason } : {}), ...(network ? { network } : {}) };
    return this.gateFor(turn, itemId, {
      kind: "execute",
      tool: "acp.execute",
      target: (cmd || String(reason ?? "command")).slice(0, 500),
      args: { title: cmd || "command", input: preview(rawInput), command: cmd || null, ...(typeof cwd === "string" ? { cwd } : {}) },
      what: cmd ? `run \`${cmd.slice(0, 200)}\`` : "run a command",
      rawInput,
    });
  }

  private async approveFileChange(turn: Turn | undefined, itemId: unknown, reason: unknown, grantRoot: unknown): Promise<CodexGateOutcome["verdict"]> {
    const known = turn && typeof itemId === "string" ? turn.itemMeta.get(itemId) : undefined;
    const kind = known?.kind === "delete" ? "delete" : "edit";
    const target = (known?.target || (typeof grantRoot === "string" ? grantRoot : "") || "file change").slice(0, 500);
    return this.gateFor(turn, itemId, {
      kind,
      tool: `acp.${kind}`,
      target,
      args: { title: known?.title ?? "Edit files", ...(known?.input !== undefined ? { input: preview(known.input) } : {}), ...(reason ? { reason } : {}), ...(grantRoot ? { grantRoot } : {}) },
      what: known?.title ? known.title.charAt(0).toLowerCase() + known.title.slice(1) : `${kind} ${target}`,
      rawInput: known?.input,
    });
  }

  private async gateFor(
    turn: Turn | undefined,
    itemId: unknown,
    a: { kind: string; tool: string; target: string; args: Record<string, unknown>; what: string; rawInput?: unknown },
  ): Promise<CodexGateOutcome["verdict"]> {
    if (!turn || turn.cancelled) return "cancelled";
    const req: CodexGateRequest = {
      runId: turn.runId,
      role: turn.role,
      thread: turn.thread,
      requester: turn.requester,
      tool: a.tool,
      target: a.target,
      args: a.args,
      riskClass: riskFor(a.kind, a.target, a.rawInput),
      what: a.what,
      cancelled: () => turn.cancelled,
      kind: a.kind,
      ...(a.rawInput !== undefined ? { rawInput: a.rawInput } : {}),
    };
    const id = typeof itemId === "string" && itemId ? itemId : undefined;
    const before = id ? turn.toolCalls.get(id)?.status : undefined;
    const record = (status: ToolCallStatus, extra: Partial<ToolCall> = {}) => {
      if (!id) return;
      const prev = turn.toolCalls.get(id);
      const meta = turn.itemMeta.get(id);
      turn.toolCalls.set(id, {
        ...prev,
        id,
        tool: prev?.tool ?? a.tool,
        input: prev?.input ?? { title: meta?.title ?? a.what, ...(a.rawInput !== undefined ? { input: preview(a.rawInput) } : {}) },
        status,
        startedAt: prev?.startedAt ?? new Date().toISOString(),
        ...extra,
      });
      if (!turn.cancelled) this.publishToolCall(turn, id);
    };
    const gate = this.opts.gatePermission ? await this.opts.gatePermission(req) : await this.gate(turn, req);
    if (id) {
      const prev = turn.toolCalls.get(id)?.status;
      const resumed: ToolCallStatus = before && before !== "blocked" ? before : "pending";
      record(gate.verdict === "deny" || gate.verdict === "cancelled" ? "blocked" : prev === "blocked" ? resumed : (prev ?? "pending"), {
        ...(gate.verdict === "deny" ? { error: gate.reason } : {}),
      });
    }
    return gate.verdict;
  }

  /** Permission gate (same semantics as `AcpRunner`): granted unless the run was cancelled. */
  private async gate(turn: Turn, _a: CodexGateRequest): Promise<CodexGateOutcome> {
    if (turn.cancelled) return { verdict: "cancelled", reason: "run cancelled" };
    return { verdict: "allow", reason: "granted" };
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

function legacyDecision(v: CodexGateOutcome["verdict"]): unknown {
  if (v === "allow") return "approved";
  if (v === "allow_always") return "approved_for_session";
  if (v === "deny") return { denied: { rejection: "Denied by Helm policy" } };
  return "abort";
}

/** `RequestPermissionProfile` (nullable fields) → `GrantedPermissionProfile` (optional fields). */
function grantedPermissions(requested: unknown): Record<string, unknown> {
  if (!requested || typeof requested !== "object") return {};
  return Object.fromEntries(Object.entries(requested as Record<string, unknown>).filter(([, v]) => v !== null && v !== undefined));
}

function preview(v: unknown): unknown {
  if (v === undefined || v === null || typeof v !== "object") {
    return typeof v === "string" && v.length > MAX_PREVIEW ? `${v.slice(0, MAX_PREVIEW)}…` : v;
  }
  try {
    const text = JSON.stringify(v);
    return text.length <= MAX_PREVIEW ? v : { truncated: text.slice(0, MAX_PREVIEW) };
  } catch {
    return String(v);
  }
}
