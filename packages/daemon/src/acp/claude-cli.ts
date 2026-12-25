/**
 * Native Claude Code CLI backend: runs Helm turns through the installed
 * `claude` binary in headless print mode instead of Zed's
 * `@zed-industries/claude-agent-acp` adapter.
 *
 * One `claude -p` process per turn; the Claude session id is kept per Helm
 * thread and continued with `--resume`. Every flag below was checked against
 * `claude --help` (Claude Code 2.1.x):
 *
 *   claude -p --output-format stream-json --verbose --include-partial-messages
 *          --mcp-config <file> --allowedTools mcp__helm
 *          --permission-mode <mode> [--permission-prompts none]
 *          [--model <m>] [--effort low|medium|high|xhigh|max]
 *          [--session-id <uuid> --append-system-prompt <system>] | [--resume <session>]
 *
 * The prompt goes over stdin (default `--input-format text`), so long and
 * multiline prompts never hit argv limits. Helm's `/mcp` endpoint is passed
 * as an HTTP MCP server with bearer + `X-Helm-Thread` header
 * in a 0600 temp file removed after the turn.
 */
import {
  ACP_DEFAULT_MODEL,
  DIRECT_PROVIDER_MODELS,
  isNewerVersion,
  isTerminalRunStatus,
  newId,
  ReasoningEffort,
  type AcpModelOption,
  type AcpModelsResult,
  type AgentRole,
  type AgentRun,
  type MessageId,
  type ToolCall,
} from "@helm/protocol";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { finalizeCancelledToolCalls, publishToolCall } from "../agents/tool-call-stream";
import type { ToolContext } from "../agents/tool-registry";
import type { AttachmentResolver } from "../attachments/prompt";
import { childEnv } from "../util/child-path";
import { errorMessage } from "../util/log";
import type { AcpStopReason } from "./client";
import { findExecutable, type Env } from "./presets";
import { nextCursor, promptKey, promptTurn, volatileBlock, type PromptCore, type VolatileCursor } from "./prompt";
import type { AcpRunnerOptions, AcpTurnInput, AcpTurnResult } from "./runner";

export const CLAUDE_CLI_COMMAND = "claude";

/** `--effort` choices of `claude --help` (Helm's `none` has no CLI equivalent and is omitted). */
export const CLAUDE_CLI_EFFORTS: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];

/** Model aliases `claude --model` resolves to the latest model of each family. */
export const CLAUDE_CLI_MODEL_ALIASES: readonly AcpModelOption[] = [
  { id: "opus", name: "Opus (latest)", description: "Alias for the latest Claude Opus" },
  { id: "sonnet", name: "Sonnet (latest)", description: "Alias for the latest Claude Sonnet" },
  { id: "haiku", name: "Haiku (latest)", description: "Alias for the latest Claude Haiku" },
  { id: "fable", name: "Fable (latest)", description: "Alias for the latest Claude Fable" },
];

export const CLAUDE_ATTACHMENT_NOTE = "[system] Use your Read tool on these local paths to inspect attached images/files.";

const MAX_PREVIEW = 4000;
const STDERR_TAIL = 4000;
/** Last Claude Code whose resumed `-p` runs report only their own cost; newer ones report the whole session's. */
const LAST_PER_CALL_COST_VERSION = "2.1.276";

/* ------------------------------- stream parser ------------------------------- */

export interface ClaudeUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

export type ClaudeStreamEvent =
  | { kind: "init"; sessionId: string; model?: string; version?: string }
  | { kind: "text_start" }
  | { kind: "text_delta"; text: string }
  | { kind: "thinking" }
  | { kind: "assistant_text"; text: string; messageId?: string }
  | { kind: "tool_use"; id: string; name: string; input?: unknown }
  | { kind: "tool_result"; toolUseId: string; isError: boolean; output: unknown }
  | {
      kind: "result";
      subtype: string;
      isError: boolean;
      text: string;
      sessionId?: string;
      costUsd?: number;
      usage?: ClaudeUsage;
      stopReason?: string;
      errors: string[];
      startupFailureReason?: string;
    };

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/**
 * Parse one NDJSON line of `claude -p --output-format stream-json --verbose
 * [--include-partial-messages]` into Helm-relevant events. Unknown / blank /
 * malformed lines yield `[]`. Messages from subagents (`parent_tool_use_id`
 * set) are skipped so only the top-level conversation reaches the thread.
 */
export function parseClaudeStreamLine(line: string): ClaudeStreamEvent[] {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return [];
  let m: Record<string, any>;
  try {
    m = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!m || typeof m !== "object") return [];
  if (m.parent_tool_use_id) return [];
  switch (m.type) {
    case "system": {
      if (m.subtype !== "init" || !str(m.session_id)) return [];
      return [{ kind: "init", sessionId: m.session_id, ...(str(m.model) ? { model: m.model } : {}), ...(str(m.claude_code_version) ? { version: m.claude_code_version } : {}) }];
    }
    case "stream_event": {
      const ev = m.event ?? {};
      if (ev.type === "content_block_delta") {
        const d = ev.delta ?? {};
        if (d.type === "text_delta" && typeof d.text === "string" && d.text) return [{ kind: "text_delta", text: d.text }];
        if (d.type === "thinking_delta") return [{ kind: "thinking" }];
        return [];
      }
      if (ev.type === "content_block_start") {
        const b = ev.content_block ?? {};
        if (b.type === "text") return [{ kind: "text_start" }];
        if (b.type === "thinking" || b.type === "redacted_thinking") return [{ kind: "thinking" }];
        if ((b.type === "tool_use" || b.type === "server_tool_use") && str(b.id)) {
          const input = b.input && typeof b.input === "object" && Object.keys(b.input).length ? b.input : undefined;
          return [{ kind: "tool_use", id: b.id, name: str(b.name) ?? "tool", ...(input ? { input } : {}) }];
        }
      }
      return [];
    }
    case "assistant": {
      const content = Array.isArray(m.message?.content) ? m.message.content : [];
      const out: ClaudeStreamEvent[] = [];
      const text = content
        .filter((b: any) => b?.type === "text" && typeof b.text === "string")
        .map((b: any) => b.text as string)
        .join("");
      if (text) out.push({ kind: "assistant_text", text, ...(str(m.message?.id) ? { messageId: m.message.id } : {}) });
      for (const b of content) {
        if ((b?.type === "tool_use" || b?.type === "server_tool_use") && str(b.id)) {
          out.push({ kind: "tool_use", id: b.id, name: str(b.name) ?? "tool", ...(b.input !== undefined ? { input: b.input } : {}) });
        }
      }
      return out;
    }
    case "user": {
      const content = Array.isArray(m.message?.content) ? m.message.content : [];
      return content
        .filter((b: any) => b?.type === "tool_result" && str(b.tool_use_id))
        .map((b: any) => ({ kind: "tool_result", toolUseId: b.tool_use_id, isError: b.is_error === true, output: toolResultOutput(b.content) }));
    }
    case "result": {
      const errors = Array.isArray(m.errors) ? m.errors.filter((e: unknown): e is string => typeof e === "string") : [];
      const usage = m.usage && typeof m.usage === "object" ? (m.usage as ClaudeUsage) : undefined;
      return [
        {
          kind: "result",
          subtype: str(m.subtype) ?? "success",
          isError: m.is_error === true,
          text: str(m.result) ?? "",
          ...(str(m.session_id) ? { sessionId: m.session_id } : {}),
          ...(num(m.total_cost_usd) !== undefined ? { costUsd: m.total_cost_usd } : {}),
          ...(usage ? { usage } : {}),
          ...(str(m.stop_reason) ? { stopReason: m.stop_reason } : {}),
          errors,
          ...(str(m.startup_failure_reason) ? { startupFailureReason: m.startup_failure_reason } : {}),
        },
      ];
    }
    default:
      return [];
  }
}

function toolResultOutput(content: unknown): unknown {
  if (typeof content === "string") return preview(content);
  if (Array.isArray(content)) {
    const text = content
      .map((c: any) => (c?.type === "text" && typeof c.text === "string" ? c.text : c?.type ? `[${c.type}]` : ""))
      .filter(Boolean)
      .join("\n");
    return preview(text);
  }
  return preview(content);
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

/** Helm's `acp.<kind>` tool family for a Claude Code tool name (matches the ACP adapter's kinds). */
export function claudeToolKind(name: string): string {
  if (name.startsWith("mcp__")) return "mcp";
  switch (name) {
    case "Read":
    case "NotebookRead":
      return "read";
    case "Glob":
    case "Grep":
    case "LS":
    case "ToolSearch":
      return "search";
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
      return "edit";
    case "Bash":
    case "BashOutput":
    case "KillShell":
    case "PowerShell":
      return "execute";
    case "WebFetch":
    case "WebSearch":
      return "fetch";
    case "TodoWrite":
    case "Task":
    case "Agent":
      return "think";
    case "ExitPlanMode":
    case "EnterPlanMode":
      return "switch_mode";
    default:
      return "other";
  }
}

/** One-line run summary for a tool use (`⚙ Bash: git status`). */
function toolTitle(name: string, input: unknown): string {
  if (input && typeof input === "object") {
    const r = input as Record<string, unknown>;
    for (const k of ["command", "file_path", "path", "pattern", "url", "query", "description"]) {
      const v = r[k];
      if (typeof v === "string" && v) return `${name}: ${v}`.slice(0, 200);
    }
  }
  return name;
}

function mapStopReason(subtype: string, stopReason?: string): AcpStopReason {
  if (subtype === "error_max_turns") return "max_turn_requests";
  if (stopReason === "max_tokens") return "max_tokens";
  if (stopReason === "refusal") return "refusal";
  return "end_turn";
}

/* --------------------------------- launcher --------------------------------- */

/**
 * `--permission-mode` for the Claude CLI: `-p` has no host to answer prompts, so ordinary work runs
 * without them. Helm's own MCP tools (external sends, integrations) are always allowed and pass
 * Helm's impact-tier authorization gate inside `ToolRegistry.invoke`.
 */
export function claudePermissionArgs(): string[] {
  return ["--permission-mode", "bypassPermissions"];
}

export interface ClaudeCliArgsInput {
  mcpConfigPath: string;
  model?: string;
  effort?: ReasoningEffort;
  /** First turn: pin the session id and append Helm's system prompt. */
  newSessionId?: string;
  appendSystemPrompt?: string;
  /** Follow-up turn: continue this Claude session. */
  resumeSessionId?: string;
}

export function buildClaudeCliArgs(a: ClaudeCliArgsInput): string[] {
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"];
  // Variadic options (`--mcp-config`, `--allowedTools`) are always followed by another flag.
  args.push("--mcp-config", a.mcpConfigPath, "--allowedTools", "mcp__helm");
  args.push(...claudePermissionArgs());
  if (a.model && a.model !== ACP_DEFAULT_MODEL) args.push("--model", a.model);
  if (a.effort && CLAUDE_CLI_EFFORTS.includes(a.effort)) args.push("--effort", a.effort);
  if (a.resumeSessionId) {
    args.push("--resume", a.resumeSessionId);
  } else {
    if (a.newSessionId) args.push("--session-id", a.newSessionId);
    if (a.appendSystemPrompt) args.push("--append-system-prompt", a.appendSystemPrompt);
  }
  return args;
}

/* ---------------------------------- runner ---------------------------------- */

interface Session extends VolatileCursor {
  threadId: string;
  key: string;
  claudeSessionId: string;
  /** Last thread message the Claude session has processed. */
  lastMessageId?: string;
  /** The previous turn was cancelled / failed before it finished. */
  interrupted?: boolean;
  /** Last non-zero `total_cost_usd` reported for this Claude session. */
  lastCostUsd: number;
  pid: number;
  lastUsed: number;
}

/** The part of a reported `total_cost_usd` that belongs to this turn; moves the session's baseline to `total`. */
function turnCostUsd(session: Session | undefined, total: number | undefined, version: string | undefined): number {
  // Error results can carry a zeroed total: it says nothing about the session's spend.
  if (total === undefined || total <= 0) return 0;
  const baseline = session?.lastCostUsd ?? 0;
  if (session) session.lastCostUsd = total;
  // Per-call or unknown CLI version, or the CLI started counting again: the total is the best figure there is.
  if (!isNewerVersion(version, LAST_PER_CALL_COST_VERSION) || total < baseline) return total;
  return total - baseline;
}

interface Turn {
  runId: string;
  role: AgentRole;
  thread: AcpTurnInput["thread"];
  requester: ToolContext["requester"];
  messageId: MessageId;
  text: string;
  assistantText: string;
  streamed: boolean;
  toolCalls: Map<string, ToolCall>;
  cancelled: boolean;
  abort: AbortController;
  child?: ChildProcess;
  lastSummaryAt: number;
  thinking: boolean;
}

export type ClaudeCliRunnerOptions = AcpRunnerOptions & {
  /** `claude` binary (absolute path or name on PATH). Default: `claude` resolved via PATH + known locations. */
  command?: string;
};

/**
 * Runs Helm agent turns through the installed Claude Code CLI. Drop-in
 * alternative to `AcpRunner` for Claude roles: same turn contract, same
 * `message.delta` / `run.updated` telemetry; the final reply is written by
 * `AgentRuntime` from the returned text.
 */
export class ClaudeCliRunner {
  private readonly sessions = new Map<string, Session>();
  private readonly turnsByRun = new Map<string, Turn>();
  private readonly threadLocks = new Map<string, Promise<void>>();
  private readonly wakeAfter = new Set<string>();
  private readonly closeAfter = new Set<string>();
  private unsubscribe?: () => void;

  constructor(private readonly opts: ClaudeCliRunnerOptions) {}

  start(): void {
    this.unsubscribe = this.opts.core.subscribe((e) => {
      if (e.type === "thread.updated" && e.thread.status === "archived") {
        if (this.busy(e.thread.id)) this.closeAfter.add(e.thread.id);
        else this.dropSession(e.thread.id);
      }
    });
  }

  stop(): void {
    this.unsubscribe?.();
    for (const turn of this.turnsByRun.values()) {
      turn.cancelled = true;
      turn.abort.abort();
      turn.child?.kill("SIGKILL");
    }
    this.sessions.clear();
  }

  busy(threadId: string): boolean {
    return this.threadLocks.has(threadId);
  }

  requestWake(threadId: string): void {
    this.wakeAfter.add(threadId);
  }

  hasSession(threadId: string): boolean {
    return this.sessions.has(threadId);
  }

  sessionInfo(threadId: string): { sessionId: string; pid: number } | undefined {
    const s = this.sessions.get(threadId);
    return s ? { sessionId: s.claudeSessionId, pid: s.pid } : undefined;
  }

  dropSession(threadId: string): void {
    this.sessions.delete(threadId);
  }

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

  /** SIGINT the turn's `claude` process, SIGKILL after the grace period; the turn resolves `cancelled`. */
  cancel(runId: string): boolean {
    const turn = this.turnsByRun.get(runId);
    if (!turn || turn.cancelled) return false;
    turn.cancelled = true;
    turn.abort.abort();
    const child = turn.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGINT");
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          this.opts.logger.warn("claude ignored SIGINT; killing it", { runId, pid: child.pid });
          child.kill("SIGKILL");
        }
      }, this.opts.cancelGraceMs ?? 5_000);
      (timer as { unref?: () => void }).unref?.();
    }
    return true;
  }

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
            this.opts.logger.warn("claude follow-up wake failed", { threadId, error: errorMessage(e) });
          }
        }, 0);
      }
    }
  }

  private env(): Env {
    const env = { ...(this.opts.env ?? process.env) };
    // Never leak Helm's own credentials into third-party agent processes.
    for (const k of Object.keys(env)) if (/^HELM_.*(TOKEN|SECRET|KEY)/.test(k)) delete env[k];
    // Chats often resume after the default 5-minute prompt cache has expired. Claude Code ranks this below its
    // other cache TTL controls, so those still win: https://code.claude.com/docs/en/prompt-caching#choose-the-ttl-yourself
    if (env.ENABLE_PROMPT_CACHING_1H === undefined) env.ENABLE_PROMPT_CACHING_1H = "1";
    return env;
  }

  private resolveCommand(env: Env): string {
    const want = this.opts.command ?? CLAUDE_CLI_COMMAND;
    const found = findExecutable(want, env);
    if (found) return found.path;
    throw new Error(`Claude Code: \`${want}\` was not found on PATH. Install Claude Code or pick another harness.`);
  }

  private async turnLocked(input: AcpTurnInput): Promise<AcpTurnResult> {
    const { core } = this.opts;
    const messageId = newId("message") as MessageId;
    const cancelled = (toolCalls: ToolCall[] = []): AcpTurnResult => ({ text: "", messageId, toolCalls, stopReason: "cancelled" });
    const current = core.runs.get(input.run.id);
    if (!current || current.podId !== core.podId ||
        (current.status !== "queued" && !(current.status === "waiting_decision" && input.note))) return cancelled();
    core.updateRunStatus(current.id, "running");

    const env = this.env();
    const command = this.resolveCommand(env);
    const config = { ...input.role.modelConfig, ...input.role.podOverrides?.[core.podId] };
    const cwd = config.acpCwd ?? process.cwd();
    const key = JSON.stringify([command, cwd, input.role.id, input.role.systemInstructions, input.role.allowedTools, input.role.allowedMcpServers, promptKey(input.system)]);
    const existing = this.sessions.get(input.thread.id);
    if (existing && existing.key !== key) this.dropSession(input.thread.id);

    const turn: Turn = {
      runId: input.run.id,
      role: input.role,
      thread: input.thread,
      requester: input.requester,
      messageId,
      text: "",
      assistantText: "",
      streamed: false,
      toolCalls: new Map(),
      cancelled: false,
      abort: new AbortController(),
      lastSummaryAt: 0,
      thinking: false,
    };
    const latest = core.runs.get(input.run.id);
    if (!latest || isTerminalRunStatus(latest.status)) return cancelled();
    this.turnsByRun.set(input.run.id, turn);

    const dir = mkdtempSync(join(tmpdir(), "helm-claude-"));
    const mcpConfigPath = join(dir, "mcp.json");
    try {
      writeFileSync(mcpConfigPath, JSON.stringify(this.mcpConfig(input)), { mode: 0o600 });
      chmodSync(mcpConfigPath, 0o600);
      const lastSeen = input.history.at(-1)?.id;
      let attempt = await this.attempt(turn, input, { command, cwd, env, key, mcpConfigPath, config });
      if (attempt.resumeMissing && !turn.cancelled) {
        // The stored Claude transcript is gone (deleted / other machine): start a fresh session once.
        this.opts.logger.info("claude session not found; starting a fresh one", { threadId: input.thread.id });
        this.dropSession(input.thread.id);
        attempt = await this.attempt(turn, input, { command, cwd, env, key, mcpConfigPath, config });
      }
      const toolCalls = [...turn.toolCalls.values()];
      if (turn.cancelled) {
        // Partial output of a cancelled turn: persisted by the runtime so streamed tool calls survive Stop.
        const text = (turn.streamed ? turn.text : turn.assistantText || turn.text).trim();
        const s = this.sessions.get(input.thread.id);
        if (s) {
          s.interrupted = true;
          s.lastMessageId = nextCursor(s.lastMessageId, lastSeen, { completed: false, producedOutput: !!text || toolCalls.length > 0 });
        }
        return { text, messageId, toolCalls: finalizeCancelledToolCalls(toolCalls), stopReason: "cancelled" };
      }
      const res = attempt.result;
      if (!res) {
        throw new Error(`Claude Code exited (${attempt.exit}) without a result${attempt.stderr ? `: ${attempt.stderr.trim().slice(-1000)}` : ""}`);
      }
      const session = this.sessions.get(input.thread.id);
      const costUsd = turnCostUsd(session, res.costUsd, attempt.version);
      if (res.usage || costUsd) {
        const u = res.usage ?? {};
        core.updateRunTokens(input.run.id, {
          inputTokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
          outputTokens: u.output_tokens ?? 0,
          cachedTokens: u.cache_read_input_tokens ?? 0,
          costUsd,
        });
      }
      if (res.isError || (res.subtype !== "success" && res.subtype !== "error_max_turns")) {
        if (session) session.interrupted = true;
        const detail = res.errors.join("; ") || res.text || res.subtype;
        throw new Error(`Claude Code failed: ${detail}`.slice(0, 1000));
      }
      if (session) {
        session.lastMessageId = nextCursor(session.lastMessageId, lastSeen, { completed: true, producedOutput: true });
        session.interrupted = false;
      }
      // `result` is the text after the last tool call. Everything before it was progress ("Let me check…"),
      // already streamed live; keeping it would bury the answer.
      const all = (turn.streamed ? turn.text : turn.assistantText || turn.text).trim();
      const text = (toolCalls.length && res.text.trim()) || all || res.text.trim();
      return { text, messageId, toolCalls, stopReason: mapStopReason(res.subtype, res.stopReason) };
    } finally {
      turn.abort.abort();
      this.turnsByRun.delete(input.run.id);
      rmSync(dir, { recursive: true, force: true });
      const s = this.sessions.get(input.thread.id);
      if (s) s.lastUsed = Date.now();
    }
  }

  private mcpConfig(input: AcpTurnInput): unknown {
    return {
      mcpServers: {
        helm: {
          type: "http",
          url: this.opts.mcpUrl(),
          headers: {
            Authorization: `Bearer ${this.opts.ownerToken}`,
            "X-Helm-Thread": input.thread.id,
          },
        },
      },
    };
  }

  private attempt(
    turn: Turn,
    input: AcpTurnInput,
    l: { command: string; cwd: string; env: Env; key: string; mcpConfigPath: string; config: AgentRole["modelConfig"] },
  ): Promise<{ result?: Extract<ClaudeStreamEvent, { kind: "result" }>; exit: string; stderr: string; resumeMissing: boolean; version?: string }> {
    const existing = this.sessions.get(input.thread.id);
    const fresh = !existing;
    const newSessionId = fresh ? randomUUID() : undefined;
    const args = buildClaudeCliArgs({
      mcpConfigPath: l.mcpConfigPath,
      model: l.config.model,
      effort: l.config.effort,
      ...(fresh ? { newSessionId, appendSystemPrompt: helmSystemPrompt(input.system) } : { resumeSessionId: existing.claudeSessionId }),
    });
    const base = buildClaudePrompt(input, fresh ? {} : { lastMessageId: existing.lastMessageId, interrupted: existing.interrupted }, this.opts.core, this.opts.resolveAttachment);
    // Memory / context changes ride on the next prompt of the same Claude session (never a reset).
    const volatile: VolatileCursor = fresh ? {} : { lastMemoryRev: existing.lastMemoryRev, lastVolatileHash: existing.lastVolatileHash };
    const memory = volatileBlock(input, volatile, fresh);
    const prompt = memory ? `${memory}\n\n${base}` : base;
    const child = spawn(l.command, args, { cwd: l.cwd, env: childEnv(l.env, l.command), stdio: ["pipe", "pipe", "pipe"] });
    const spawnedAt = Date.now();
    this.opts.logger.info("claude turn started", { area: "harness", harness: "claude", command: l.command, pid: child.pid, model: l.config.model, resume: !fresh });
    turn.child = child;
    let stderr = "";
    let result: Extract<ClaudeStreamEvent, { kind: "result" }> | undefined;
    let sawInit = false;
    let version: string | undefined;
    const recordSession = (sessionId: string) => {
      const s = this.sessions.get(input.thread.id);
      if (s && s.claudeSessionId === sessionId) {
        s.pid = child.pid ?? s.pid;
        s.lastMemoryRev = volatile.lastMemoryRev;
        s.lastVolatileHash = volatile.lastVolatileHash;
        return;
      }
      this.sessions.set(input.thread.id, {
        threadId: input.thread.id,
        key: l.key,
        claudeSessionId: sessionId,
        ...(s?.lastMessageId && s.claudeSessionId === sessionId ? { lastMessageId: s.lastMessageId } : {}),
        ...(s?.interrupted && s.claudeSessionId === sessionId ? { interrupted: true } : {}),
        ...(volatile.lastMemoryRev !== undefined ? { lastMemoryRev: volatile.lastMemoryRev } : {}),
        ...(volatile.lastVolatileHash ? { lastVolatileHash: volatile.lastVolatileHash } : {}),
        lastCostUsd: 0,
        pid: child.pid ?? 0,
        lastUsed: Date.now(),
      });
    };

    return new Promise((resolve, reject) => {
      let settled = false;
      child.on("error", (e) => {
        if (settled) return;
        settled = true;
        this.opts.logger.warn("claude failed to start", { area: "harness", harness: "claude", command: l.command, error: errorMessage(e) });
        reject(new Error(`failed to start Claude Code (${l.command}): ${errorMessage(e)}`));
      });
      child.stderr?.on("data", (d: Buffer) => {
        stderr = (stderr + d.toString("utf8")).slice(-STDERR_TAIL);
      });
      child.stdin?.on("error", () => {
        // child exited before reading stdin; reported via exit / result
      });
      child.stdin?.end(prompt);
      const rl = createInterface({ input: child.stdout! });
      rl.on("line", (line) => {
        for (const ev of parseClaudeStreamLine(line)) {
          if (ev.kind === "init") {
            sawInit = true;
            version = ev.version;
            recordSession(ev.sessionId);
          } else if (ev.kind === "result") {
            result = ev;
            if (ev.sessionId && sawInit) recordSession(ev.sessionId);
          } else {
            this.onEvent(turn, ev);
          }
        }
      });
      const closed = new Promise<void>((r) => rl.once("close", () => r()));
      child.once("close", async (code, signal) => {
        await closed;
        if (turn.child === child) turn.child = undefined;
        if (settled) return;
        settled = true;
        this.opts.logger[code === 0 || signal ? "info" : "warn"]("claude turn exited", {
          area: "harness", harness: "claude", code, signal, durationMs: Date.now() - spawnedAt, gotResult: !!result,
          ...(code !== 0 && !signal ? { stderr: stderr.slice(-500) } : {}),
        });
        const resumeMissing = !fresh && !sawInit &&
          (result?.startupFailureReason === "resume_target_not_found" || /No conversation found/i.test(stderr) ||
            !!result?.errors.some((e) => /No conversation found/i.test(e)));
        resolve({ ...(result ? { result } : {}), exit: signal ? `signal ${signal}` : `code ${code}`, stderr, resumeMissing, ...(version ? { version } : {}) });
      });
    });
  }

  private onEvent(turn: Turn, ev: ClaudeStreamEvent): void {
    if (turn.cancelled) return;
    switch (ev.kind) {
      case "text_start": {
        turn.thinking = false;
        // Separate text blocks split by tool calls, like a chat transcript.
        if (turn.text && !turn.text.endsWith("\n")) this.emitText(turn, "\n\n");
        return;
      }
      case "text_delta":
        turn.thinking = false;
        turn.streamed = true;
        this.emitText(turn, ev.text);
        return;
      case "assistant_text":
        turn.assistantText += (turn.assistantText && !turn.assistantText.endsWith("\n") ? "\n\n" : "") + ev.text;
        // Without --include-partial-messages support, surface the whole block at once.
        if (!turn.streamed) {
          turn.text = turn.assistantText;
          this.opts.hub.publish({ type: "message.delta", threadId: turn.thread.id, runId: turn.runId as AgentRun["id"], messageId: turn.messageId, delta: ev.text });
        }
        return;
      case "thinking":
        if (!turn.thinking) {
          turn.thinking = true;
          this.telemetry(turn, "Thinking…", true);
        }
        return;
      case "tool_use": {
        turn.thinking = false;
        const prev = turn.toolCalls.get(ev.id);
        const prevInput = (prev?.input as { input?: unknown } | undefined)?.input;
        const input = ev.input !== undefined ? ev.input : prevInput;
        turn.toolCalls.set(ev.id, {
          ...prev,
          id: ev.id,
          tool: `acp.${claudeToolKind(ev.name)}`,
          input: { title: ev.name, ...(input !== undefined ? { input: preview(input) } : {}) },
          status: prev?.status ?? "running",
          startedAt: prev?.startedAt ?? new Date().toISOString(),
        });
        this.publishToolCall(turn, ev.id);
        // content_block_start arrives first (no input yet); the full assistant message repeats it with input.
        if (!prev || (ev.input !== undefined && prevInput === undefined)) {
          this.telemetry(turn, `⚙ ${toolTitle(ev.name, ev.input)}`, true);
        }
        return;
      }
      case "tool_result": {
        const prev = turn.toolCalls.get(ev.toolUseId);
        const now = new Date().toISOString();
        turn.toolCalls.set(ev.toolUseId, {
          ...prev,
          id: ev.toolUseId,
          tool: prev?.tool ?? "acp.other",
          input: prev?.input ?? { title: "tool" },
          status: ev.isError ? "failed" : "succeeded",
          startedAt: prev?.startedAt ?? now,
          finishedAt: now,
          ...(ev.isError ? { error: typeof ev.output === "string" ? ev.output.slice(0, 1000) : "tool failed" } : { output: ev.output }),
        });
        this.publishToolCall(turn, ev.toolUseId);
        return;
      }
      default:
        return;
    }
  }

  /** Stream a tool call's current state live (`message.tool_call`) under the turn's message id. */
  private publishToolCall(turn: Turn, id: string): void {
    publishToolCall(this.opts.hub, { threadId: turn.thread.id, runId: turn.runId, messageId: turn.messageId }, turn.toolCalls.get(id));
  }

  private emitText(turn: Turn, text: string): void {
    turn.text += text;
    this.opts.hub.publish({ type: "message.delta", threadId: turn.thread.id, runId: turn.runId as AgentRun["id"], messageId: turn.messageId, delta: text });
  }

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
}

/** Helm's role prompt plus the Helm-tools note, appended to Claude Code's own system prompt on the first turn. */
export function helmSystemPrompt(system: string): string {
  return [
    "<helm-context>",
    system,
    "",
    "## Helm tools",
    "Helm's tools (tasks, threads, agents, memory, decisions, browser pod, MCP servers, CLIs, Android) are available through the `helm` MCP server attached to this session (tools named `mcp__helm__*`). Use them for anything that touches the owner's workspace.",
    "Every Helm tool call is checked by the owner's Helm policy; denied actions must not be retried or routed around.",
    "Only the text after your last tool call is kept as your reply. Finish every tool call first, task updates included, then write the complete answer once.",
    "</helm-context>",
  ].join("\n");
}

/**
 * stdin prompt: the whole thread on a fresh session, else only messages after `lastMessageId` minus
 * this thread's own prior replies (same-role messages sent from other threads are always delivered).
 */
export function buildClaudePrompt(
  input: Pick<AcpTurnInput, "history" | "note" | "role" | "thread">,
  cursor: { lastMessageId?: string; interrupted?: boolean },
  core: PromptCore,
  resolveAttachment?: AttachmentResolver,
): string {
  const fresh = !cursor.lastMessageId;
  const { lines, messages } = promptTurn(input, { fresh, ...cursor }, core, resolveAttachment);
  // Text input works on every CLI version: Claude Code opens images, PDFs and text files itself.
  if (resolveAttachment && messages.some((m) => m.attachments?.some((a) => resolveAttachment(a)))) lines.push(CLAUDE_ATTACHMENT_NOTE);
  return fresh ? `## Thread ${input.thread.id}\n${lines.join("\n\n")}` : lines.join("\n\n");
}

/* ------------------------------- model listing ------------------------------- */

export type ClaudeCliModels = Pick<AcpModelsResult, "models" | "defaultModelId" | "efforts" | "defaultEffort"> & {
  label: string;
  version?: string;
};

/** `--effort <level> … (low, medium, high, xhigh, max)` from `claude --help`, mapped onto Helm efforts. */
export function parseClaudeHelpEfforts(help: string): ReasoningEffort[] | undefined {
  const flat = help.replace(/\s+/g, " ");
  const m = /--effort <[^>]+>[^(]*\(([^)]+)\)/.exec(flat);
  if (!m) return undefined;
  const values = new Set(
    m[1]!.split(",").map((v) => v.trim().toLowerCase()).filter((v) => ReasoningEffort.safeParse(v).success) as ReasoningEffort[],
  );
  const efforts = ReasoningEffort.options.filter((e) => values.has(e));
  return efforts.length ? efforts : undefined;
}

/**
 * Models + efforts for the native Claude Code backend: CLI aliases (`opus`,
 * `sonnet`, `haiku`, `fable`) then Helm's Anthropic catalog; efforts read from
 * the binary's `--help` (falls back to the verified 2.1.x set). Throws if the
 * binary is missing.
 */
export async function probeClaudeCliModels(opts: { env?: Env; command?: string; timeoutMs?: number } = {}): Promise<ClaudeCliModels> {
  const env = { ...(opts.env ?? process.env) };
  for (const k of Object.keys(env)) if (/^HELM_.*(TOKEN|SECRET|KEY)/.test(k)) delete env[k];
  const want = opts.command ?? CLAUDE_CLI_COMMAND;
  const found = findExecutable(want, env);
  if (!found) throw new Error(`Claude Code: \`${want}\` was not found on PATH`);
  // Non-blocking: a wedged CLI must never freeze helmd's event loop.
  const run = (args: string[]) =>
    new Promise<string | undefined>((resolve) => {
      execFile(
        found.path,
        args,
        { env: childEnv(env, found.path), encoding: "utf8", timeout: opts.timeoutMs ?? 10_000, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024 },
        (err, stdout) => resolve(err ? undefined : `${stdout ?? ""}`),
      );
    });
  const [versionOut, help] = await Promise.all([run(["--version"]), run(["--help"])]);
  const version = versionOut?.trim().split(/\s+/)[0];
  const efforts = (help && parseClaudeHelpEfforts(help)) || [...CLAUDE_CLI_EFFORTS];
  const seen = new Set<string>();
  const models: AcpModelOption[] = [];
  for (const m of [...CLAUDE_CLI_MODEL_ALIASES, ...DIRECT_PROVIDER_MODELS.anthropic]) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    models.push({ ...m, efforts: [...efforts] });
  }
  return { models, efforts, label: "Claude Code", ...(version ? { version } : {}) };
}
