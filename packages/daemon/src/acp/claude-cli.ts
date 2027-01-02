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
 *          --input-format stream-json --replay-user-messages
 *          --mcp-config <file> --allowedTools mcp__helm --disallowedTools <clocks>
 *          --permission-mode bypassPermissions
 *          [--model <m>] [--effort low|medium|high|xhigh|max]
 *          [--session-id <uuid> --append-system-prompt <system>] | [--resume <session>]
 *
 * The prompt goes over stdin, so long and multiline prompts never hit argv
 * limits. stdin stays open while the turn or a background command runs:
 * Claude Code takes further messages up between two steps, without an
 * interrupt, and repeats each one on stdout when it does. A background command
 * can go on for ever, so a run queued behind the turn takes the process over
 * once only such commands go on. Helm's `/mcp` endpoint is passed
 * as an HTTP MCP server with bearer + `X-Helm-Thread` header
 * in a 0600 temp file removed after the turn.
 */
import {
  ACP_DEFAULT_MODEL,
  DIRECT_PROVIDER_MODELS,
  isNewerVersion,
  isToolCallGoing,
  newId,
  toolCallText,
  workEnded,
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
import { cutReply, finalizeCancelledToolCalls, OrderTracker, publishToolCall } from "../agents/tool-call-stream";
import type { ToolContext } from "../agents/tool-registry";
import type { AttachmentResolver } from "../attachments/prompt";
import { killTrees, OWN_GROUP } from "../continuity/processes";
import { childEnv } from "../util/child-path";
import { errorMessage } from "../util/log";
import { killBeforeHelmd } from "../util/oom";
import type { AcpStopReason } from "./client";
import { isForeignHistoryError, isLoginError, sameLaunch, type HarnessLaunch } from "./access";
import { findExecutable, type Env } from "./presets";
import { endedNotice, markSeen, newCursor, promptKey, promptTurn, volatileBlock, type PromptCore, type SessionCursor, type VolatileCursor } from "./prompt";
import { preview, stillRuns, updateRunSummary, type AcpRunnerOptions, type AcpTurnInput, type AcpTurnResult, type SteerMessage } from "./runner";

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

const STDERR_TAIL = 4000;
/** How long after the last background command ended Claude Code may take to start the turn that deals with it. */
const AFTER_BACKGROUND_MS = 1_000;
/** How long a message may wait for a tool that started after it was sent before the chat says so. */
const WAITS_MS = 1_000;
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
  /** A message from stdin is in the conversation now. */
  | { kind: "taken"; uuid: string }
  /** The command (or subagent) of a tool call started. Its result can come before it ends: then it is in the background. */
  | { kind: "task_started"; toolUseId: string }
  | { kind: "task_ended"; toolUseId: string; ok: boolean; summary?: string }
  /** How many commands and subagents run in the background. */
  | { kind: "background"; running: number }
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
      if (m.subtype === "task_started" && str(m.tool_use_id)) return [{ kind: "task_started", toolUseId: m.tool_use_id }];
      if (m.subtype === "task_notification" && str(m.tool_use_id)) {
        return [{ kind: "task_ended", toolUseId: m.tool_use_id, ok: m.status === "completed", ...(str(m.summary) ? { summary: m.summary } : {}) }];
      }
      if (m.subtype === "background_tasks_changed") return [{ kind: "background", running: Array.isArray(m.tasks) ? m.tasks.length : 0 }];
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
      // Claude Code's own words about an error, not the model's: the result carries them too.
      if (m.message?.model === "<synthetic>") return [];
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
      if (m.isReplay === true) return str(m.uuid) ? [{ kind: "taken", uuid: m.uuid }] : [];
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

function mapStopReason(subtype: string, stopReason?: string): AcpStopReason {
  if (subtype === "error_max_turns") return "max_turn_requests";
  if (stopReason === "max_tokens") return "max_tokens";
  if (stopReason === "refusal") return "refusal";
  return "end_turn";
}

/* --------------------------------- launcher --------------------------------- */

/**
 * `--permission-mode` for the Claude CLI: `-p` has no host to answer prompts, so ordinary work runs
 * without them. Helm's own MCP tools are always allowed;
 * `ToolRegistry.invoke` checks owner-only access and worker scope.
 */
export function claudePermissionArgs(): string[] {
  return ["--permission-mode", "bypassPermissions"];
}

/** Claude Code's own clocks end with its process, and the owner does not see them. Helm's are `helm_schedule_*`. */
const CLAUDE_CLOCKS = ["CronCreate", "CronDelete", "CronList", "ScheduleWakeup"];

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
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--input-format", "stream-json", "--replay-user-messages"];
  // Variadic options (`--mcp-config`, `--allowedTools`, `--disallowedTools`) are always followed by another flag.
  args.push("--mcp-config", a.mcpConfigPath, "--allowedTools", "mcp__helm", "--disallowedTools", ...CLAUDE_CLOCKS);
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

interface Session extends VolatileCursor, SessionCursor {
  key: string;
  claudeSessionId: string;
  /** Last non-zero `total_cost_usd` reported for this Claude session. */
  lastCostUsd: number;
  pid: number;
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

type Result = Extract<ClaudeStreamEvent, { kind: "result" }>;

/** `passedOn`: the process goes on, for the next run. */
type Attempt = { result?: Result; exit: string; stderr: string; resumeMissing: boolean; version?: string; passedOn?: boolean };

/** A `claude` process, and the turn it works on. */
interface Live {
  child: ChildProcess;
  turn: Turn;
  login: HarnessLaunch;
  result?: Result;
  version?: string;
  /** Ends the attempt of `turn`. */
  settle: (attempt: Attempt) => void;
  /** It was told to end. */
  ended?: boolean;
}

/** A message on the process's stdin. Without `message`: the prompt of a run that took the process over. */
interface Sent {
  message?: SteerMessage;
  settle: (taken: boolean) => void;
}
type Given = Sent & { message: SteerMessage };

/** What a failed attempt says went wrong; `undefined` when it finished. */
function attemptError(a: Attempt): string | undefined {
  const res = a.result;
  if (!res) return `Claude Code exited (${a.exit}) without a result${a.stderr ? `: ${a.stderr.trim().slice(-1000)}` : ""}`;
  if (!res.isError && (res.subtype === "success" || res.subtype === "error_max_turns")) return undefined;
  return `Claude Code failed: ${res.errors.join("; ") || res.text || res.subtype}`.slice(0, 1000);
}

/** How the Hub answers when somebody may not use a provider any more, or it is gone. */
const REFUSED = /\b40[134]\b/;

interface Turn {
  runId: string;
  thread: AcpTurnInput["thread"];
  requester: ToolContext["requester"];
  messageId: MessageId;
  order: OrderTracker;
  /** This result says that the login of a process it took over is not good any more, before the turn did anything. */
  refused?: (res: Result) => boolean;
  text: string;
  assistantText: string;
  streamed: boolean;
  /** It is in the middle of a text. */
  writing: boolean;
  /** What to keep of the text, from the result the turn ends with. Those before it are stored as they come. */
  answer?: string;
  /** Stores an answer while the turn goes on. */
  store: AcpTurnInput["store"];
  /** It took a message up since the last result. */
  partTaken: boolean;
  /** A tool ran since the last result. */
  partHadTools: boolean;
  usage?: Required<ClaudeUsage>;
  /** Ends the turn's input; Claude Code exits once it is done. */
  endInput?: () => void;
  /** Messages for this turn that Claude Code has not taken up yet, by the uuid they were sent with. */
  sent: Map<string, Sent>;
  /** Every message that came in for this turn: a process that starts it over needs them again. */
  given: Given[];
  /** Thread messages it took up. */
  steered: Set<string>;
  /** Tool calls whose command still runs; true once the call itself has returned. */
  tasks: Map<string, boolean>;
  background: number;
  /** The last of them ended while it worked. After its result, Claude Code does another step for that. */
  stepToCome: boolean;
  /** It gave a result and has not started anything since. */
  idle: boolean;
  toolCalls: Map<string, ToolCall>;
  cancelled: boolean;
  abort: AbortController;
  live?: Live;
  lastSummaryAt: number;
  thinking: boolean;
}

/** All the text a turn wrote since its reply was last cut (untrimmed, aligned with `turn.order`). */
const rawWrittenText = (turn: Turn): string => (turn.streamed ? turn.text : turn.assistantText || turn.text);

/** Claude Code takes a message up only once the tools it waits for are done. Background commands do not hold it. */
const waitsForTools = (turn: Turn): boolean => [...turn.toolCalls.values()].some((call) => isToolCallGoing(call) && !call.background);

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
  /** By thread: processes whose run is over, for the next run to go on in. */
  private readonly passedOn = new Map<string, Live>();

  constructor(private readonly opts: ClaudeCliRunnerOptions) {}

  stop(): void {
    for (const turn of this.turnsByRun.values()) {
      turn.cancelled = true;
      turn.abort.abort();
    }
    killTrees(this.processes().map((p) => p.pid));
    this.passedOn.clear();
    this.sessions.clear();
  }

  /** SIGINT, so that it ends its commands too, then SIGKILL after the grace period. */
  private end(live: Live): void {
    const { child } = live;
    live.ended = true;
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGINT");
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        this.opts.logger.warn("claude ignored SIGINT; killing it", { runId: live.turn.runId, pid: child.pid });
        child.kill("SIGKILL");
      }
    }, this.opts.cancelGraceMs ?? 5_000);
    (timer as { unref?: () => void }).unref?.();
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
    const live = this.passedOn.get(threadId);
    if (live) this.end(live);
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

  /** Every process, with the run it works for. One that goes on for the next turn works for that. */
  processes(): { pid: number; runIds: string[] }[] {
    const of = ({ child }: Live, runId?: string) => (child.pid && child.exitCode === null && child.signalCode === null ? [{ pid: child.pid, runIds: runId ? [runId] : [] }] : []);
    return [...[...this.turnsByRun.values()].flatMap((t) => (t.live ? of(t.live, t.runId) : [])), ...[...this.passedOn].flatMap(([threadId, live]) => of(live, this.next(threadId)?.id))];
  }

  /** Kill the process of a run and everything it started, also one that it was to take over. */
  abandon(runId: string): void {
    const turn = this.turnsByRun.get(runId);
    const threadId = this.opts.core.runs.get(runId)?.threadId;
    const passed = threadId && [runId, undefined].includes(this.next(threadId)?.id) ? this.passedOn.get(threadId) : undefined;
    const live = turn?.live ?? passed;
    if (turn) {
      turn.cancelled = true;
      turn.abort.abort();
    }
    if (live) live.ended = true;
    if (live?.child.pid) killTrees([live.child.pid]);
  }

  /** Hand a message to the running turn. Claude Code takes it up after the tools it is waiting for; commands go on. */
  steer(runId: string, message: SteerMessage): Promise<boolean> | undefined {
    const turn = this.turnsByRun.get(runId);
    if (!turn || turn.cancelled || !turn.endInput || !turn.live?.child.stdin?.writable) return undefined;
    return new Promise((settle) => {
      const sent = { message, settle };
      turn.given.push(sent);
      this.give(turn, sent);
      // Else it is cut when it takes the message up: below its text, or below the tools that are done by then.
      if (waitsForTools(turn)) message.waits();
      else if (!turn.writing) this.cutReply(turn, message);
      this.opts.logger.info("message sent into the claude turn", { area: "steer", runId, messageId: message.id });
    });
  }

  private give(turn: Turn, sent: Given): void {
    const uuid = randomUUID();
    const { text, attachments } = sent.message;
    const files = attachments?.some((a) => this.opts.resolveAttachment?.(a));
    turn.sent.set(uuid, sent);
    turn.idle = false;
    turn.live?.child.stdin?.write(userLine(files ? `${text}\n\n${CLAUDE_ATTACHMENT_NOTE}` : text, uuid));
  }

  /** Stop the turn and its `claude` process; the turn resolves `cancelled`. */
  cancel(runId: string): boolean {
    const turn = this.turnsByRun.get(runId);
    if (!turn) {
      // The run that was to take a process over will not. Nobody could see or stop its commands then.
      const threadId = this.passedOn.size ? this.opts.core.runs.get(runId)?.threadId : undefined;
      const live = threadId && this.passedOn.get(threadId);
      if (live && !this.hasNext(threadId)) this.end(live);
      return false;
    }
    if (turn.cancelled) return false;
    turn.cancelled = true;
    turn.abort.abort();
    if (turn.live) this.end(turn.live);
    return true;
  }

  /**
   * Once a thread's turn has answered and only background commands go on, the run queued behind it takes the process over,
   * with those commands. They can go on for ever, and ending them is for the owner.
   */
  passOn(threadId?: string): void {
    for (const turn of this.turnsByRun.values()) {
      if (threadId && turn.thread.id !== threadId) continue;
      const live = turn.live;
      if (!live || turn.cancelled || !turn.background || !this.hasNext(turn.thread.id)) continue;
      if (!this.sameAgent(turn)) {
        // The run is for another agent or model, so it waits for the commands, and the chat says so.
        for (const call of turn.toolCalls.values()) if (call.background) this.publishToolCall(turn, call.id);
        continue;
      }
      if (!turn.idle || !turn.endInput || turn.sent.size) {
        for (const call of turn.toolCalls.values()) if (call.background) this.publishToolCall(turn, call.id);
        continue;
      }
      turn.live = turn.endInput = undefined;
      this.passedOn.set(turn.thread.id, live);
      const { settle, result, version } = live;
      live.settle = () => {};
      settle({ ...(result ? { result } : {}), exit: "", stderr: "", resumeMissing: false, ...(version ? { version } : {}), passedOn: true });
    }
  }

  private hasNext(threadId: string): boolean {
    return !!this.next(threadId);
  }

  private next(threadId: string): AgentRun | undefined {
    const { core } = this.opts;
    return core.listActiveRuns().find((r) => r.threadId === threadId && r.podId === core.podId && r.status === "queued");
  }

  /** The next run is for the process `turn` has: the owner has not chosen another agent or model since. */
  private sameAgent(turn: Turn): boolean {
    return this.opts.sameAgent?.(turn.runId) ?? true;
  }

  private env(login: HarnessLaunch): Env {
    const env = { ...login.env };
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

  /** One turn. `AcpRunner` serializes turns per thread before calling this. */
  async runTurn(input: AcpTurnInput): Promise<AcpTurnResult> {
    const { core } = this.opts;
    const messageId = newId("message") as MessageId;
    const cancelled = (toolCalls: ToolCall[] = []): AcpTurnResult => ({ text: "", messageId, toolCalls, stopReason: "cancelled" });
    const current = core.runs.get(input.run.id);
    if (!current || current.podId !== core.podId || current.status !== "queued") return cancelled();
    core.updateRunStatus(current.id, "running", { epoch: input.run.epoch });

    let login = await this.opts.access.launch("claude-acp", { chatId: input.thread.id });
    const command = this.resolveCommand(login.env);
    const config = { ...input.role.modelConfig, ...input.role.podOverrides?.[core.podId] };
    const cwd = config.acpCwd ?? process.cwd();
    // The login is part of it: a session made with another one is not resumed, the thread is sent again instead.
    const keyFor = (l: HarnessLaunch) => JSON.stringify([command, cwd, l.login, input.role.id, input.role.systemInstructions, input.role.allowedTools, input.role.allowedMcpServers, promptKey(input.system)]);
    const existing = this.sessions.get(input.thread.id);
    const passed = this.passedOn.get(input.thread.id);
    const goOnIn = passed?.ended ? undefined : passed;
    // It ended between the two runs: say what ended with it, in the chat and to Claude.
    const ended = passed?.ended ? finalizeCancelledToolCalls([...passed.turn.toolCalls.values()].filter(isToolCallGoing)) : [];
    if (ended.length) input = { ...input, notice: [input.notice, endedNotice(workEnded(ended))].filter(Boolean).join("\n\n") };
    const over = !stillRuns(core, input.run);
    // Else it is for the run after this one.
    if (!over || ended.length) this.passedOn.delete(input.thread.id);
    if (over) return cancelled(ended);
    // One that goes on keeps the prompt and the login it has: a new process would end its commands. If the Hub no longer
    // lets it use that login, it is refused below and starts over.
    const oldLogin = !!goOnIn && !sameLaunch(goOnIn.login, login);
    if (goOnIn) login = goOnIn.login;
    else if (existing && existing.key !== keyFor(login)) this.dropSession(input.thread.id);

    const turn: Turn = {
      runId: input.run.id,
      thread: input.thread,
      requester: input.requester,
      messageId,
      order: new OrderTracker(),
      text: "",
      assistantText: "",
      streamed: false,
      writing: false,
      store: input.store,
      partTaken: false,
      partHadTools: false,
      sent: new Map(),
      given: [],
      steered: new Set(),
      tasks: new Map(),
      background: 0,
      stepToCome: false,
      idle: false,
      toolCalls: new Map(),
      cancelled: false,
      abort: new AbortController(),
      lastSummaryAt: 0,
      thinking: false,
    };
    if (ended.length) turn.order.reset(ended.map((c) => c.id));
    this.turnsByRun.set(input.run.id, turn);

    const dir = mkdtempSync(join(tmpdir(), "helm-claude-"));
    const mcpConfigPath = join(dir, "mcp.json");
    try {
      writeFileSync(mcpConfigPath, JSON.stringify(this.mcpConfig(input)), { mode: 0o600 });
      chmodSync(mcpConfigPath, 0o600);
      const run = () => this.attempt(turn, input, { command, cwd, env: this.env(login), login, loginArgs: login.args, key: keyFor(login), mcpConfigPath, config });
      const startOver = (reason: string) => {
        this.opts.logger.info(`${reason}; starting a fresh claude session`, { threadId: input.thread.id });
        this.dropSession(input.thread.id);
        turn.text = turn.assistantText = "";
        turn.streamed = turn.writing = turn.partTaken = turn.partHadTools = turn.stepToCome = turn.idle = false;
        turn.background = 0;
        turn.answer = turn.usage = undefined;
        turn.order.reset(ended.map((c) => c.id));
        turn.sent.clear();
        turn.steered.clear();
        return run();
      };
      const resumed = this.hasSession(input.thread.id);
      const before = goOnIn?.turn.toolCalls.size ?? 0;
      turn.refused = (res) => oldLogin && REFUSED.test(attemptError({ result: res, exit: "", stderr: "", resumeMissing: false }) ?? "") && turn.toolCalls.size === before && turn.messageId === messageId;
      let attempt = await (goOnIn ? this.goOn(goOnIn, turn, input) : run());
      // The stored Claude transcript is gone (deleted / other machine): start a fresh session once.
      if (attempt.resumeMissing && !turn.cancelled) attempt = await startOver("claude session not found");
      const refused = attemptError(attempt);
      const nothingDone = () => turn.toolCalls.size === before && turn.messageId === messageId && !turn.streamed && !turn.text && !turn.assistantText && !turn.answer;
      // Not once it did something, which a stored part of its reply can hold: that must not happen twice.
      if (refused && !turn.cancelled && nothingDone()) {
        const next = login.via === "hub"
          ? await this.opts.access.afterHubFailure("claude-acp", login, { chatId: input.thread.id })
          : isLoginError(refused) ? await this.opts.access.afterRefusedLogin("claude-acp", login, { chatId: input.thread.id }) : undefined;
        if (next) {
          login = next;
          if (goOnIn) {
            this.end(goOnIn);
            const stopped = [...turn.toolCalls.values()].filter(isToolCallGoing);
            ended.push(...finalizeCancelledToolCalls([...turn.toolCalls.values()]));
            turn.toolCalls.clear();
            turn.tasks.clear();
            if (stopped.length) input = { ...input, notice: [input.notice, endedNotice(workEnded(finalizeCancelledToolCalls(stopped)))].filter(Boolean).join("\n\n") };
          }
          if (!turn.cancelled) attempt = await startOver(next.via === "hub" ? "Hub provider changed" : "own Claude login refused");
        } else if (resumed && isForeignHistoryError(refused)) attempt = await startOver("claude session belongs to another login");
      }
      // The next run has the calls that go on.
      const toolCalls = attempt.passedOn ? ended : [...ended, ...turn.toolCalls.values()];
      if (turn.cancelled) {
        // Partial output of a cancelled turn: persisted by the runtime so streamed tool calls survive Stop.
        const finalizedCalls = finalizeCancelledToolCalls(toolCalls);
        const { content, order } = turn.order.finalize(turn.answer ?? rawWrittenText(turn), finalizedCalls.map((c) => c.id));
        const s = this.sessions.get(input.thread.id);
        if (s) {
          s.interrupted = true;
          if (content || turn.toolCalls.size || turn.messageId !== messageId) markSeen(s, input.history, turn.steered);
        }
        return { text: content, messageId: turn.messageId, toolCalls: finalizedCalls, ...(finalizedCalls.length && order.length ? { order } : {}), stopReason: "cancelled" };
      }
      const failure = attemptError(attempt);
      const res = attempt.result;
      if (!res) throw await this.opts.access.explain("claude-acp", login, new Error(failure), { started: !nothingDone() });
      const session = this.sessions.get(input.thread.id);
      const costUsd = turnCostUsd(session, res.costUsd, attempt.version);
      const u = turn.usage;
      if (u || costUsd) {
        core.updateRunTokens(input.run.id, {
          epoch: input.run.epoch,
          inputTokens: (u?.input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0),
          outputTokens: u?.output_tokens ?? 0,
          cachedTokens: u?.cache_read_input_tokens ?? 0,
          costUsd,
        });
      }
      if (failure) {
        if (session) session.interrupted = true;
        throw await this.opts.access.explain("claude-acp", login, new Error(failure), { started: !nothingDone() });
      }
      if (session) {
        markSeen(session, input.history, turn.steered);
        session.interrupted = false;
      }
      // Unless the next run has it, Claude Code is gone, and whatever it still had in the background with it.
      const finalizedCalls = finalizeCancelledToolCalls(toolCalls);
      const { content, order } = turn.order.finalize(turn.answer ?? "", finalizedCalls.map((c) => c.id));
      return { text: content, messageId: turn.messageId, toolCalls: finalizedCalls, ...(finalizedCalls.length && order.length ? { order } : {}), stopReason: mapStopReason(res.subtype, res.stopReason) };
    } finally {
      turn.abort.abort();
      // After the run's own end is stored: a message it never took up needs another run then.
      setTimeout(() => {
        for (const { settle } of turn.sent.values()) settle(false);
      });
      this.turnsByRun.delete(input.run.id);
      rmSync(dir, { recursive: true, force: true });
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

  /** The prompt for this turn. Memory / context changes ride on it in the same Claude session (never a reset). */
  private prompt(input: AcpTurnInput, session: Session | undefined, volatile: VolatileCursor): string {
    const base = buildClaudePrompt(input, session ?? newCursor(), this.opts.core, this.opts.resolveAttachment);
    const memory = volatileBlock(input, volatile, !session);
    return memory ? `${memory}\n\n${base}` : base;
  }

  /** Run `turn` in the process the run before it passed on, with the commands that go on there. */
  private goOn(live: Live, turn: Turn, input: AcpTurnInput): Promise<Attempt> {
    const session = this.sessions.get(input.thread.id);
    const { text, assistantText, streamed, writing, partHadTools, tasks, background, toolCalls } = live.turn;
    Object.assign(turn, { text, assistantText, streamed, writing, partHadTools, tasks, background, toolCalls, order: live.turn.order.clone() });
    live.turn = turn;
    live.result = undefined;
    if (session) {
      session.pid = live.child.pid ?? session.pid;
      session.runs.add(turn.runId);
    }
    this.takeInput(live);
    this.opts.logger.info("claude turn goes on in the process of the one before", { area: "harness", harness: "claude", pid: live.child.pid });
    for (const id of toolCalls.keys()) this.publishToolCall(turn, id);
    const uuid = randomUUID();
    turn.sent.set(uuid, { settle: () => {} });
    live.child.stdin?.write(userLine(this.prompt(input, session, session ?? {}), uuid));
    return new Promise((resolve) => (live.settle = resolve));
  }

  private takeInput(live: Live): void {
    const { turn, child } = live;
    turn.live = live;
    turn.endInput = () => {
      turn.endInput = undefined;
      child.stdin?.end();
    };
  }

  private attempt(
    turn: Turn,
    input: AcpTurnInput,
    l: { command: string; cwd: string; env: Env; login: HarnessLaunch; loginArgs: string[]; key: string; mcpConfigPath: string; config: AgentRole["modelConfig"] },
  ): Promise<Attempt> {
    const existing = this.sessions.get(input.thread.id);
    const fresh = !existing;
    const newSessionId = fresh ? randomUUID() : undefined;
    const args = [...l.loginArgs, ...buildClaudeCliArgs({
      mcpConfigPath: l.mcpConfigPath,
      model: l.config.model,
      effort: l.config.effort,
      ...(fresh ? { newSessionId, appendSystemPrompt: helmSystemPrompt(input.system) } : { resumeSessionId: existing.claudeSessionId }),
    })];
    const volatile: VolatileCursor = fresh ? {} : { lastMemoryRev: existing.lastMemoryRev, lastVolatileHash: existing.lastVolatileHash };
    const prompt = this.prompt(input, existing, volatile);
    const child = spawn(l.command, args, { cwd: l.cwd, env: childEnv(l.env, l.command), stdio: ["pipe", "pipe", "pipe"], ...OWN_GROUP });
    killBeforeHelmd(child.pid);
    const spawnedAt = Date.now();
    this.opts.logger.info("claude turn started", { area: "harness", harness: "claude", command: l.command, pid: child.pid, model: l.config.model, resume: !fresh });
    const live: Live = { child, turn, login: l.login, settle: () => {} };
    let stderr = "";
    let sawInit = false;
    const recordSession = (sessionId: string) => {
      const s = this.sessions.get(input.thread.id);
      if (s && s.claudeSessionId === sessionId) {
        s.pid = child.pid ?? s.pid;
        s.lastMemoryRev = volatile.lastMemoryRev;
        s.lastVolatileHash = volatile.lastVolatileHash;
        s.runs.add(live.turn.runId);
        return;
      }
      // A resumed session can come back under a new id: it still knows what `existing` did.
      const { seen, runs } = existing ?? newCursor();
      runs.add(live.turn.runId);
      this.sessions.set(input.thread.id, {
        seen,
        runs,
        key: l.key,
        claudeSessionId: sessionId,
        ...(volatile.lastMemoryRev !== undefined ? { lastMemoryRev: volatile.lastMemoryRev } : {}),
        ...(volatile.lastVolatileHash ? { lastVolatileHash: volatile.lastVolatileHash } : {}),
        lastCostUsd: 0,
        pid: child.pid ?? 0,
      });
    };

    return new Promise((resolve, reject) => {
      live.settle = resolve;
      let failed = false;
      child.on("error", (e) => {
        failed = true;
        this.opts.logger.warn("claude failed to start", { area: "harness", harness: "claude", command: l.command, error: errorMessage(e) });
        reject(new Error(`failed to start Claude Code (${l.command}): ${errorMessage(e)}`));
      });
      child.stderr?.on("data", (d: Buffer) => {
        stderr = (stderr + d.toString("utf8")).slice(-STDERR_TAIL);
      });
      child.stdin?.on("error", () => {
        // child exited before reading stdin; reported via exit / result
      });
      child.stdin?.write(userLine(prompt));
      this.takeInput(live);
      for (const sent of turn.given) this.give(turn, sent);
      const rl = createInterface({ input: child.stdout! });
      rl.on("line", (line) => {
        for (const ev of parseClaudeStreamLine(line)) {
          if (ev.kind === "init") {
            sawInit = true;
            this.onStep(live.turn);
            live.version = ev.version;
            recordSession(ev.sessionId);
          } else if (ev.kind === "result") {
            live.result = ev;
            if (ev.sessionId && sawInit) recordSession(ev.sessionId);
            this.onResult(live, ev);
          } else if (ev.kind === "background") {
            if (!ev.running && live.turn.background) live.turn.stepToCome = true;
            live.turn.background = ev.running;
            if (!ev.running) this.endSoon(live);
          } else {
            this.onEvent(live.turn, ev);
          }
        }
      });
      const closed = new Promise<void>((r) => rl.once("close", () => r()));
      child.once("close", async (code, signal) => {
        await closed;
        live.ended = true;
        if (live.turn.live === live) live.turn.live = live.turn.endInput = undefined;
        if (failed) return;
        const { result, version } = live;
        this.opts.logger[code === 0 || signal ? "info" : "warn"]("claude turn exited", {
          area: "harness", harness: "claude", code, signal, durationMs: Date.now() - spawnedAt, gotResult: !!result,
          ...(code !== 0 && !signal ? { stderr: stderr.slice(-500) } : {}),
        });
        const resumeMissing = !fresh && !sawInit &&
          (result?.startupFailureReason === "resume_target_not_found" || /No conversation found/i.test(stderr) ||
            !!result?.errors.some((e) => /No conversation found/i.test(e)));
        live.settle({ ...(result ? { result } : {}), exit: signal ? `signal ${signal}` : `code ${code}`, stderr, resumeMissing, ...(version ? { version } : {}) });
      });
    });
  }

  /** `message` comes into the turn here: what it wrote so far stands before it, and the rest of the reply below. */
  private cutReply(turn: Turn, message: SteerMessage): void {
    this.storePart(turn, rawWrittenText(turn), message.storeBefore);
  }

  private storePart(turn: Turn, text: string, store: AcpTurnInput["store"]): void {
    turn.text = turn.assistantText = "";
    turn.writing = turn.partTaken = turn.partHadTools = false;
    cutReply(turn, text, store, (id) => this.publishToolCall(turn, id));
  }

  /** End the input unless Claude Code goes on by then. */
  private endSoon(live: Live): void {
    setTimeout(() => {
      const { idle, sent, background, endInput } = live.turn;
      if (idle && !sent.size && !background) endInput?.();
    }, AFTER_BACKGROUND_MS);
  }

  /** Claude Code starts on a message, or on a command that ended. */
  private onStep(turn: Turn): void {
    turn.idle = false;
    if (!turn.sent.size) turn.stepToCome = false;
    // So what it said before was not its last answer.
    if (turn.answer === undefined || turn.cancelled) return;
    this.storePart(turn, turn.answer, turn.store);
    turn.answer = undefined;
  }

  /** It answered. The turn ends with that, unless a message or a background command is still there, or one just ended. */
  private onResult(live: Live, res: Result): void {
    const { turn } = live;
    turn.idle = true;
    turn.writing = false;
    if (turn.cancelled) return;
    if (res.usage) {
      const sum = (key: keyof ClaudeUsage) => (turn.usage?.[key] ?? 0) + (res.usage?.[key] ?? 0);
      turn.usage = { input_tokens: sum("input_tokens"), output_tokens: sum("output_tokens"), cache_creation_input_tokens: sum("cache_creation_input_tokens"), cache_read_input_tokens: sum("cache_read_input_tokens") };
    }
    // Its commands may run for hours, and each answer until then would be this error.
    if (turn.refused?.(res)) return live.settle({ result: res, exit: "", stderr: "", resumeMissing: false });
    // The turn fails with it.
    if (res.isError && !turn.background) return turn.endInput?.();
    // Keep all streamed text in order with tool calls so the stored message matches the live stream.
    const rawWritten = rawWrittenText(turn);
    const errSuffix = res.text.trim() || res.errors.join("; ");
    const answer = res.isError
      ? (rawWritten.trim() && errSuffix ? `${rawWritten}\n\n${errSuffix}` : rawWritten || errSuffix)
      : (rawWritten.trim() ? rawWritten : res.text);
    const [next] = turn.sent.values();
    // Without `live` it is the process of a run that is over, and waits for the next one.
    if (!next && !turn.background && !turn.stepToCome && turn.live) {
      turn.answer = answer;
      turn.text = turn.assistantText = "";
      return turn.endInput?.();
    }
    this.storePart(turn, answer, next?.message?.storeBefore ?? turn.store);
    if (!turn.background) this.endSoon(live);
    this.passOn(turn.thread.id);
  }

  private onEvent(turn: Turn, ev: ClaudeStreamEvent): void {
    if (turn.cancelled) return;
    switch (ev.kind) {
      case "taken": {
        const sent = turn.sent.get(ev.uuid);
        if (!sent) return;
        turn.sent.delete(ev.uuid);
        if (sent.message) {
          turn.steered.add(sent.message.id);
          this.cutReply(turn, sent.message);
          turn.partTaken = true;
        }
        sent.settle(true);
        return;
      }
      case "task_started":
        turn.tasks.set(ev.toolUseId, false);
        return;
      case "task_ended": {
        const returned = turn.tasks.get(ev.toolUseId);
        const call = turn.toolCalls.get(ev.toolUseId);
        turn.tasks.delete(ev.toolUseId);
        if (!returned || !call) return;
        const { background: _, ...done } = call;
        turn.toolCalls.set(ev.toolUseId, { ...done, status: ev.ok ? "succeeded" : "failed", finishedAt: new Date().toISOString(), ...(!ev.ok && { error: ev.summary ?? "The background command failed." }) });
        this.publishToolCall(turn, ev.toolUseId);
        return;
      }
      case "text_start": {
        turn.thinking = false;
        // Separate text blocks split by tool calls, like a chat transcript.
        if (turn.text && !turn.text.endsWith("\n")) this.emitText(turn, "\n\n");
        return;
      }
      case "text_delta":
        turn.thinking = false;
        turn.streamed = turn.writing = true;
        this.emitText(turn, ev.text);
        return;
      case "assistant_text": {
        turn.writing = false;
        const sep = turn.assistantText && !turn.assistantText.endsWith("\n") ? "\n\n" : "";
        const chunk = sep + ev.text;
        turn.assistantText += chunk;
        // Without --include-partial-messages support, surface the whole block at once.
        if (!turn.streamed) {
          turn.text = turn.assistantText;
          const { offset, partIndex } = turn.order.addText(chunk);
          this.opts.hub.publish({ type: "message.delta", threadId: turn.thread.id, runId: turn.runId as AgentRun["id"], messageId: turn.messageId, delta: chunk, offset, partIndex });
        }
        return;
      }
      case "thinking":
        if (!turn.thinking) {
          turn.thinking = true;
          this.telemetry(turn, "Thinking…", true);
        }
        return;
      case "tool_use": {
        turn.thinking = false;
        turn.partHadTools = true;
        turn.writing = false;
        const prev = turn.toolCalls.get(ev.id);
        const prevInput = (prev?.input as { input?: unknown } | undefined)?.input;
        const input = ev.input !== undefined ? ev.input : prevInput;
        if (!prev && turn.sent.size) setTimeout(() => {
          if (this.turnsByRun.get(turn.runId) === turn && !turn.cancelled && waitsForTools(turn)) for (const { message } of turn.sent.values()) message?.waits();
        }, WAITS_MS);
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
          this.telemetry(turn, toolCallText({ ...turn.toolCalls.get(ev.id)!, status: "running" }), true);
        }
        return;
      }
      case "tool_result": {
        const prev = turn.toolCalls.get(ev.toolUseId);
        const now = new Date().toISOString();
        // The call returned, but its command goes on in the background.
        const goesOn = !ev.isError && turn.tasks.has(ev.toolUseId);
        if (goesOn) turn.tasks.set(ev.toolUseId, true);
        turn.toolCalls.set(ev.toolUseId, {
          ...prev,
          id: ev.toolUseId,
          tool: prev?.tool ?? "acp.other",
          input: prev?.input ?? { title: "tool" },
          status: goesOn ? "running" : ev.isError ? "failed" : "succeeded",
          startedAt: prev?.startedAt ?? now,
          ...(goesOn ? { background: true } : { finishedAt: now }),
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
    let call = turn.toolCalls.get(id);
    // For another agent the next message waits for it.
    if (call?.background && !this.sameAgent(turn)) call = { ...call, background: false };
    publishToolCall(this.opts.hub, { threadId: turn.thread.id, runId: turn.runId, messageId: turn.messageId }, call, turn.order?.placeOf(id));
  }

  private emitText(turn: Turn, text: string): void {
    const { offset, partIndex } = turn.order.addText(text);
    turn.text += text;
    this.opts.hub.publish({ type: "message.delta", threadId: turn.thread.id, runId: turn.runId as AgentRun["id"], messageId: turn.messageId, delta: text, offset, partIndex });
  }

  private telemetry(turn: Turn, summary: string, important = false): void {
    updateRunSummary(this.opts.core, turn, summary, important);
  }
}

/** Helm's role prompt plus the Helm-tools note, appended to Claude Code's own system prompt on the first turn. */
export function helmSystemPrompt(system: string): string {
  return [
    "<helm-context>",
    system,
    "",
    "## Helm tools",
    "Helm's tools (tasks, threads, agents, memory, browser pod, MCP servers, CLIs, Android) are available through the `helm` MCP server attached to this session (tools named `mcp__helm__*`). Use them for anything that touches the owner's workspace.",
    "</helm-context>",
  ].join("\n");
}

/** One message on the CLI's stdin. */
const userLine = (text: string, uuid: string = randomUUID()): string =>
  `${JSON.stringify({ type: "user", uuid, message: { role: "user", content: [{ type: "text", text }] }, parent_tool_use_id: null })}\n`;

/** The prompt: the whole thread on a fresh session, else only what the Claude session has not taken in (see `promptTurn`). */
export function buildClaudePrompt(
  input: Pick<AcpTurnInput, "history" | "role" | "thread" | "notice">,
  cursor: SessionCursor,
  core: PromptCore,
  resolveAttachment?: AttachmentResolver,
): string {
  const { lines, messages } = promptTurn(input, cursor, core, resolveAttachment);
  // Text input works on every CLI version: Claude Code opens images, PDFs and text files itself.
  if (resolveAttachment && messages.some((m) => m.attachments?.some((a) => resolveAttachment(a)))) lines.push(CLAUDE_ATTACHMENT_NOTE);
  return !cursor.seen.size ? `## Thread ${input.thread.id}\n${lines.join("\n\n")}` : lines.join("\n\n");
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
