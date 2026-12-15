import type { HelmCore } from "@helm/core";
import {
  DEFAULT_INTERNAL_MODEL,
  INTERNAL_MODEL_SETTING_KEY,
  INTERNAL_CLOUD_DEFAULT_MODELS,
  INTERNAL_MODEL_DEFAULT_CODEX_MODEL,
  InternalModelConfig,
  isTerminalRunStatus,
  mergeInternalModelConfig,
  newId,
  RECENT_MATTERS_IN_CONTEXT,
  type Matter,
  type InternalCloudProvider,
  type InternalModelConfigPatch,
  type InternalModelMode,
  type InternalPurpose,
  type ModelConfig,
  type AgentRole,
  type AgentRun,
  type AgentRunStatus,
  type ConnectorConfig,
  type HelmStreamEvent,
  type MessageId,
  type PodId,
  type RequesterType,
  type RunId,
  type Thread,
  type ThreadMessage,
  type ToolCall,
  type Skill,
  BROWSER_SKILL_PATTERN,
  BUILTIN_SKILLS,
  skillToolMatch,
} from "@helm/protocol";
import { z } from "zod";
import { abortError, InternalBackendUnavailableError, InternalToolUseError, type InternalCompletionResult, type InternalCompletionUsage } from "../acp/bare-session";
import { messageOrigins, type PromptCore } from "../acp/prompt";
import { AcpRunner, type AcpRunnerOptions } from "../acp/runner";
import { LlmError, type LlmBlock, type LlmMessage, type LlmRouter, type LlmToolDef } from "../llm/router";
import type { EventHub } from "../stream/event-hub";
import { errorMessage, type Logger } from "../util/log";
import { chatInstructions, routeChat } from "./chat-routing";
import {
  CLOUD_CREDENTIAL_REFS,
  INTERNAL_FALLBACK_ORDER,
  InternalCompleteError,
  parseStructured,
  repairPrompt,
  type InternalBackend,
} from "./internal-model";
import { postAgentMessage } from "./messages";
import { finalizeCancelledToolCalls, publishToolCall } from "./tool-call-stream";
import { appsAndAutomationsPromptSection } from "./automation-tools";
import type { McpServerAccessInfo } from "./mcp-access";
import { toolJsonSchema, workerToolScope, type ToolContext, type ToolInvocation, type ToolRegistry } from "./tool-registry";

type ToolUse = Extract<LlmBlock, { type: "tool_use" }>;
type ToolResult = Extract<LlmBlock, { type: "tool_result" }>;

interface RunState {
  run: AgentRun;
  role: AgentRole;
  thread: Thread;
  requester: ToolContext["requester"];
  system: string;
  tools: LlmToolDef[];
  messages: LlmMessage[];
  toolCalls: ToolCall[];
  /** Message id of the current LLM iteration: its `message.delta` and live `message.tool_call` frames share it. */
  messageId?: MessageId;
  /** Text streamed so far in the current LLM iteration (salvaged when the run is cancelled). */
  partialText: string;
  /** Tool call currently executing (not yet in `toolCalls`). */
  inflight?: ToolCall;
  /** A cancelled run's partial output was already persisted. */
  salvaged?: boolean;
  turns: number;
  hop: number;
  abort: AbortController;
}

/** What `finish` needs from a run, shared by the direct-API loop and ACP turns. */
type FinishState = Pick<RunState, "run" | "role" | "thread" | "toolCalls">;

export interface DispatchInput {
  /** Role id or slug. Required unless `threadId` is given. */
  agent?: string;
  threadId?: string;
  taskId?: string;
  content?: string;
  title?: string;
  targetPodId?: PodId;
  author?: { type: "owner" | "team_member" | "system"; id: string; name: string };
}

/** `AgentRuntime.complete()`: one tool-less internal request on a hidden `system_internal` thread. */
export interface CompleteInput<T = unknown> {
  /** Which internal feature is asking (one hidden thread per purpose). */
  purpose: InternalPurpose;
  system: string;
  user: string;
  /** Validate the reply as JSON against this schema (one repair retry on failure). */
  schema?: z.ZodType<T>;
  /** Internal completions are always tool-less; callers may state it explicitly (`tools: []`). */
  tools?: readonly [];
  /**
   * Backend: omitted = the pod's internal model setting (with fallback); `"fast"` = that setting at low
   * effort / priority tier; an explicit config = exactly that backend (no fallback unless `fallback: true`).
   */
  model?: z.input<typeof InternalModelConfig> | "fast";
  /** Role the hidden thread / run is attributed to (default: the default agent). */
  roleId?: string;
  /** Default 120s. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface CompleteResult<T = unknown> {
  text: string;
  /** Parsed + validated reply when `schema` was given. */
  json?: T;
  usage?: InternalCompletionUsage;
  runId: RunId;
  threadId: string;
  /** Backend that answered (after fallback) and its harness label. */
  backend: InternalModelMode;
  harness: string;
  model: string;
  /** True when a schema repair turn was needed. */
  repaired?: boolean;
}

/** Text of a tool invocation that did not run. */
function toolFailureText(inv: Exclude<ToolInvocation, { status: "ok" }>): string {
  if (inv.status === "denied") return `DENIED: ${inv.reason}`;
  if (inv.status === "needs_confirmation") return `NEEDS CHAT CONFIRMATION: ${inv.confirmation.reason}`;
  return `ERROR: ${inv.error}`;
}

/** Default wall-clock bound for one `complete()` (all attempts included). */
export const INTERNAL_COMPLETE_TIMEOUT_MS = 120_000;

/** Stream events about hidden `system_internal` threads (their threads, messages and runs): never sent to clients. */
export function isSystemInternalEvent(core: Pick<HelmCore, "getThread">, e: HelmStreamEvent): boolean {
  try {
    if (e.type === "thread.created" || e.type === "thread.updated") return e.thread.kind === "system_internal";
    if (e.type === "run.started" || e.type === "run.updated" || e.type === "run.finished") return core.getThread(e.run.threadId)?.kind === "system_internal";
    if (e.type === "message.created") return core.getThread(e.message.threadId)?.kind === "system_internal";
  } catch {
    return false;
  }
  return false;
}

/** Helm's system prompt for a chat turn: the stable part keys harness sessions; the volatile part tracks memory. */
export interface SystemPrompt {
  stable: string;
  volatile: string;
}

export const joinSystemPrompt = (p: SystemPrompt): string => [p.stable, p.volatile].filter((x) => x.trim()).join("\n\n");

export interface RunFinishedInfo {
  run: AgentRun;
  role: AgentRole;
  thread: Thread;
  finalText: string;
}

const MAX_RESULT_CHARS = 60_000;
/** Max chars of a skill's one-line description in the on-demand skill index. */
const SKILL_SUMMARY_CHARS = 140;

/** The single memory rule in every agent's stable prompt. */
export const MEMORY_RULE =
  "Memory is past evidence; live records win. Use `memory_search` for full details or older history, and `memory_remember` only when the user explicitly asks you to remember something.";

/** `<helm-memory>` block of the volatile prompt: `- [<id>] <title>: <summary>` per recent Matter. */
export function recentMemoriesSection(matters: readonly Pick<Matter, "id" | "title" | "summary">[]): string | undefined {
  if (!matters.length) return undefined;
  const line = (m: Pick<Matter, "id" | "title" | "summary">) => {
    const summary = m.summary.replace(/\s+/g, " ").trim();
    return `- [${m.id}] ${m.title.replace(/\s+/g, " ").trim()}${summary ? `: ${summary}` : ""}`;
  };
  return ["<helm-memory>", "## Recent memories (summaries only)", ...matters.map(line), "</helm-memory>"].join("\n");
}

const oneLine = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
};

/** Default one-line connector status for the prompt (Slack and GitHub: the integrations agents most often probe for). */
export function connectorSummaryLine(connectors: readonly Pick<ConnectorConfig, "kind" | "enabled" | "status">[]): string {
  const state = (kind: ConnectorConfig["kind"]) => {
    const c = connectors.find((x) => x.kind === kind);
    return !c ? "not configured" : !c.enabled ? "disabled" : c.status;
  };
  return `Connectors: slack (${state("slack")}), github (${state("github")}). Check helm_connector_list only if this looks stale.`;
}

/** Fallback skill summary (no description): its first `# Heading` plus the first body line. */
export function summarizeSkill(content: string): string {
  const lines = content.replace(/^---\n[\s\S]*?\n---\n?/, "").split("\n").map((l) => l.trim()).filter(Boolean);
  const heading = lines.find((l) => /^#{1,6}\s/.test(l))?.replace(/^#+\s*/, "");
  const body = lines.find((l) => !/^#{1,6}\s/.test(l) && !/^```/.test(l))?.replace(/^[-*>]\s*/, "");
  return oneLine([heading, body].filter(Boolean).join(" — ") || "Skill", SKILL_SUMMARY_CHARS);
}

/**
 * `## Available skills (on demand)`: one `- <slug>: <description>` line per non-archived skill instead
 * of its body; agents call `skill_read` only when the task matches. Browser workers see only browser /
 * login skills (never the worker skills themselves).
 */
export function skillIndexSection(skills: readonly Pick<Skill, "slug" | "title" | "description" | "body" | "archivedAt">[], opts: { browserOnly?: boolean } = {}): string | undefined {
  const lines: string[] = [];
  for (const sk of skills) {
    if (sk.archivedAt) continue;
    const description = oneLine(sk.description.trim() || summarizeSkill(sk.body) || sk.title, SKILL_SUMMARY_CHARS);
    if (opts.browserOnly && (sk.slug === "browser" || !BROWSER_SKILL_PATTERN.test(`${sk.slug} ${sk.title} ${description}`))) continue;
    lines.push(`- ${sk.slug}: ${description}`);
  }
  if (!lines.length) return undefined;
  return ["## Available skills (on demand)", "Call skill_read with the skill's slug only when the current task matches it.", ...lines].join("\n");
}
const MAX_HISTORY = 200;
/** Tail of streamed text kept per live run for debug inspection. */
const LIVE_TEXT_CHARS = 8_000;
/** Most tool calls kept per live run for debug inspection. */
const LIVE_TOOL_CALLS = 100;

/** Read-only trace of what a run has streamed so far (any harness), kept only while it is active. */
interface LiveTrace {
  threadId: string;
  messageId?: string;
  text: string;
  toolCalls: Map<string, ToolCall>;
  lastEventAt: string;
}

/** `AgentRuntime.liveRunSnapshot`: the thread's active run plus what it has streamed so far. */
export interface LiveRunSnapshot {
  run: AgentRun;
  /** `direct-api:<provider>`, `codex-app-server`, `claude-cli`, or `acp`. */
  harness: string;
  /** Harness session (native / ACP harnesses only). */
  session?: { sessionId: string; pid: number };
  /** Streamed text of the current turn so far (tail-bounded). */
  text: string;
  /** Tool calls streamed during this run, oldest first; the in-flight one has status `running` / `pending` / `blocked`. */
  toolCalls: ToolCall[];
  /** The run's live summary (`⚙ Bash: git status`). */
  summary?: string;
  lastEventAt?: string;
}

/**
 * Flagship-first agent loop. Each run hydrates the role's instructions,
 * working memory (global + role + task) and thread history, then loops model
 * turns with the role's tool surface. Every tool call passes the impact-tier
 * authorization gate: high-impact calls without a habit or an explicit go-ahead
 * come back as `needs_chat_confirmation` results, so the agent asks the user in
 * plain chat and the run never parks on a click-to-approve card. Tokens and
 * cost are recorded on every turn. Side chats of ephemeral agents archive and
 * post their result to the Task Board when they finish.
 */
export class AgentRuntime {
  private readonly states = new Map<string, RunState>();
  private readonly active = new Set<string>();
  private readonly hops = new Map<string, number>();
  private readonly finishedListeners = new Set<(info: RunFinishedInfo) => void>();
  /** Live text / tool-call trace per active run, fed by the same stream events the chat UIs render. */
  private readonly live = new Map<string, LiveTrace>();
  private unsubscribe?: () => void;
  private unsubscribeLive?: () => void;
  /** Abort handles of in-flight `complete()` runs (Stop / cancel reaches them through the run status). */
  private readonly internalRuns = new Map<string, AbortController>();
  /** `${roleId}:${purpose}` → hidden `system_internal` thread id. */
  private readonly internalThreads = new Map<string, string>();
  /** Runs roles whose provider is `acp` through local ACP harnesses. */
  readonly acp?: AcpRunner;

  constructor(
    private readonly deps: {
      core: HelmCore;
      hub: EventHub;
      llm: LlmRouter;
      tools: ToolRegistry;
      logger: Logger;
      maxTurns: number;
      maxHops?: number;
      promptAugment?: (role: AgentRole, thread: Thread) => string | undefined;
      /** Helm Hub universal webhook URL template (`<webhookBaseUrl>/<topic>`) when connected. */
      hubWebhookUrl?: () => string | undefined;
      /** Enabled MCP servers with OAuth status and whether `role` may call each one (prompt inventory). */
      mcpInventory?: (role: AgentRole) => McpServerAccessInfo[];
      /** One compact line of connector status (`Connectors: slack (connected), github (not configured)`), saving a discovery round-trip. */
      connectorSummary?: () => string | undefined;
      acp?: Omit<AcpRunnerOptions, "core" | "hub" | "logger">;
    },
  ) {
    if (deps.acp) this.acp = new AcpRunner({ ...deps.acp, core: deps.core, hub: deps.hub, logger: deps.logger });
  }

  start(): void {
    const { core } = this.deps;
    if (this.unsubscribe) return;
    this.unsubscribe = core.subscribe((e, remote) => this.onCoreEvent(e, remote));
    this.unsubscribeLive = this.deps.hub.subscribe((frame) => this.onLiveEvent(frame.event));
    this.acp?.start();
    // Restore local work from the persisted run and decision state.
    for (const run of core.listActiveRuns()) {
      if (run.podId !== core.podId) continue;
      if (run.status === "waiting_input") core.updateRunStatus(run.id, "failed", { error: "daemon restarted while waiting for secret input" });
      else if (run.status === "running") core.updateRunStatus(run.id, "failed", { error: "daemon restarted during the run" });
      else if (run.status === "queued") this.defer(() => this.execute(run.id));
      // Click-to-approve decisions are retired: a run parked on one before the upgrade cannot resume.
      else if (run.status === "waiting_decision") core.updateRunStatus(run.id, "failed", { error: "approval cards were retired; ask again in chat" });
    }
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.unsubscribeLive?.();
    this.unsubscribeLive = undefined;
    this.live.clear();
    for (const s of this.states.values()) s.abort.abort(new Error("daemon stopping"));
    this.states.clear();
    this.acp?.stop();
  }

  onRunFinished(fn: (info: RunFinishedInfo) => void): () => void {
    this.finishedListeners.add(fn);
    return () => this.finishedListeners.delete(fn);
  }

  get activeRunIds(): string[] {
    return [...this.active];
  }

  private defer(work: () => Promise<void>): void {
    const subscription = this.unsubscribe;
    queueMicrotask(() => {
      if (!subscription || this.unsubscribe !== subscription) return;
      void work().catch((e) => this.deps.logger.warn("agent runtime event failed", { error: errorMessage(e) }));
    });
  }

  private onCoreEvent(e: HelmStreamEvent, remote: boolean): void {
    const { core } = this.deps;
    if (e.type === "run.started" || e.type === "run.updated" || e.type === "run.finished") {
      const run = e.run;
      if (run.podId !== core.podId) return;
      if (e.type === "run.started" && run.status === "queued") this.defer(() => this.execute(run.id));
      else if (isTerminalRunStatus(run.status)) {
        const state = this.states.get(run.id);
        state?.abort.abort(new Error(`run ${run.status}`));
        this.internalRuns.get(run.id)?.abort(new Error(`run ${run.status}`));
        this.states.delete(run.id);
        // Direct-API run stopped mid-flight / parked: keep what it streamed (text + tool calls) in the transcript.
        if (state && run.status === "cancelled") this.defer(async () => this.salvageCancelled(state));
        this.live.delete(run.id);
        this.acp?.cancel(run.id);
        if (!remote && e.type === "run.finished" && run.status !== "cancelled") this.returnHandoff(run);
      }
    }
  }

  private returnHandoff(run: AgentRun): void {
    const { core } = this.deps;
    const child = core.getThread(run.threadId);
    if (!child?.handoff || !child.parentThreadId) return;
    const parent = core.getThread(child.parentThreadId);
    if (!parent || parent.status !== "active" || parent.roleId !== child.roleId) return;
    const answer = core.listThreadMessages(child.id, { limit: 10 }).items.find((m) =>
      m.runId === run.id && m.authorType === "agent" && m.content.trim());
    const content = run.status === "failed" ? "This work is blocked. Open the background chat for details."
      : answer?.content || run.summary || "Finished.";
    postAgentMessage(core, parent.id, newId("message"), {
      authorId: child.roleId, authorName: "Helm", content: `**${child.title}**\n\n${content}`, runId: run.id,
    });
  }

  /** Record streamed text and tool calls per run, whichever harness (direct API, ACP, Codex, Claude CLI) emits them. */
  private onLiveEvent(e: HelmStreamEvent): void {
    if (e.type !== "message.delta" && e.type !== "message.tool_call") return;
    try {
      const run = this.deps.core.runs.get(e.runId);
      // Only this pod's runs: their terminal status (handled in onCoreEvent) is what clears the trace.
      if (!run || run.podId !== this.deps.core.podId || isTerminalRunStatus(run.status)) {
        this.live.delete(e.runId);
        return;
      }
      let trace = this.live.get(e.runId);
      if (!trace) {
        trace = { threadId: e.threadId, text: "", toolCalls: new Map(), lastEventAt: "" };
        this.live.set(e.runId, trace);
        // Safety bound: drop traces of runs that are no longer active (a missed terminal event).
        if (this.live.size > 64) {
          const active = new Set<string>(this.deps.core.listActiveRuns().map((r) => r.id));
          for (const id of this.live.keys()) if (!active.has(id)) this.live.delete(id);
        }
      }
      trace.lastEventAt = new Date().toISOString();
      if (trace.messageId !== e.messageId) {
        // A new LLM iteration / ACP turn: the previous text was finalized as its own message.
        trace.messageId = e.messageId;
        trace.text = "";
      }
      if (e.type === "message.delta") {
        trace.text = (trace.text + e.delta).slice(-LIVE_TEXT_CHARS);
      } else {
        trace.toolCalls.delete(e.toolCall.id);
        trace.toolCalls.set(e.toolCall.id, e.toolCall);
        if (trace.toolCalls.size > LIVE_TOOL_CALLS) trace.toolCalls.delete(trace.toolCalls.keys().next().value as string);
      }
    } catch {
      // debug telemetry only
    }
  }

  /** Which harness runs `role` on this pod. */
  harnessFor(role: AgentRole): string {
    if (role.modelConfig.provider !== "acp") return `direct-api:${role.modelConfig.provider}`;
    return this.acp?.harnessFor(role) ?? "acp";
  }

  /**
   * Read-only view of the thread's active run (newest first when several): streamed text, every tool
   * call streamed so far (including one still in flight) and the live summary. `undefined` when the
   * thread has no active run on this pod.
   */
  liveRunSnapshot(threadId: string): LiveRunSnapshot | undefined {
    const { core } = this.deps;
    const run = core.listActiveRuns().filter((r) => r.threadId === threadId && r.podId === core.podId).at(-1);
    if (!run) return undefined;
    const role = core.getRole(run.agentId);
    const trace = this.live.get(run.id);
    // The direct-API loop also keeps its own records (covers runs resumed after a decision).
    const state = this.states.get(run.id);
    const calls = new Map<string, ToolCall>();
    for (const c of state?.toolCalls ?? []) calls.set(c.id, c);
    for (const c of trace?.toolCalls.values() ?? []) calls.set(c.id, c);
    const session = this.acp?.sessionInfo(threadId);
    return {
      run,
      harness: role ? this.harnessFor(role) : "unknown",
      ...(session ? { session } : {}),
      text: trace?.text ?? "",
      toolCalls: [...calls.values()],
      ...(run.summary ? { summary: run.summary } : {}),
      ...(trace?.lastEventAt ? { lastEventAt: trace.lastEventAt } : {}),
    };
  }

  /** Start a run: post `content` (if any) to the thread and wake its agent. */
  dispatch(input: DispatchInput): { runId: RunId; threadId: string; messageId?: string } {
    const { core } = this.deps;
    let thread: Thread | undefined = input.threadId ? core.getThread(input.threadId) : undefined;
    if (input.threadId && !thread) throw new Error(`unknown thread ${input.threadId}`);
    if (!thread) {
      if (!input.agent) throw new Error("agent or threadId is required");
      const role = core.getRole(input.agent.replace(/^@/, ""));
      if (!role) throw new Error(`unknown agent ${input.agent}`);
      thread = input.taskId
        ? core.createThread({ roleId: role.id, kind: "side_chat", title: input.title ?? "", taskId: core.getTask(input.taskId).task.id })
        : core.ensureRoleMainThread(role.id);
    }
    const author = input.author ?? { type: "owner", id: "owner", name: "Owner" };
    if (input.content) {
      const r = core.sendToThread(thread.id, { authorType: author.type, authorId: author.id, authorName: author.name, content: input.content, wake: true, targetPodId: input.targetPodId });
      return { runId: r.runId as RunId, threadId: thread.id, messageId: r.message.id };
    }
    const run = core.startRun({ agentId: thread.roleId, threadId: thread.id, taskId: thread.taskId, targetPodId: input.targetPodId });
    return { runId: run.id, threadId: thread.id };
  }

  /** Resolve when the run reaches one of `statuses` (default: terminal). */
  waitForRun(runId: string, statuses: AgentRunStatus[] = ["completed", "failed", "cancelled"], timeoutMs = 10_000): Promise<AgentRun> {
    const { core } = this.deps;
    return new Promise((resolve, reject) => {
      const check = () => {
        const run = core.runs.get(runId);
        if (run && statuses.includes(run.status)) {
          cleanup();
          resolve(run);
          return true;
        }
        return false;
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`run ${runId} did not reach ${statuses.join("/")} (now ${core.runs.get(runId)?.status})`));
      }, timeoutMs);
      const unsub = core.subscribe((e) => {
        if ((e.type === "run.updated" || e.type === "run.finished" || e.type === "run.started") && e.run.id === runId) check();
      });
      const cleanup = () => {
        clearTimeout(timer);
        unsub();
      };
      check();
    });
  }

  /**
   * Cancel a run exactly like the owner's Stop button (`runs.cancel`): the run goes `cancelled`, and
   * this runtime reacts to that status by aborting the direct-API loop or cancelling the harness turn.
   * Whatever the run streamed so far is persisted to the transcript as it unwinds.
   */
  cancelRun(runId: string): AgentRun {
    return this.deps.core.cancelRun(runId);
  }

  /* --------------------------- internal one-shots --------------------------- */

  /** The pod's internal / background model (synced `agents.internalModel` setting). */
  getInternalModel(): InternalModelConfig {
    const stored = this.deps.core.settings.get<unknown>(INTERNAL_MODEL_SETTING_KEY, undefined);
    if (stored === undefined || stored === null) return DEFAULT_INTERNAL_MODEL;
    const parsed = InternalModelConfig.safeParse(stored);
    if (parsed.success) return parsed.data;
    this.deps.logger.warn("invalid agents.internalModel setting; using defaults", { error: parsed.error.message.slice(0, 300) });
    return DEFAULT_INTERNAL_MODEL;
  }

  setInternalModel(patch: InternalModelConfigPatch): InternalModelConfig {
    const next = mergeInternalModelConfig(this.getInternalModel(), patch);
    this.deps.core.settings.set(INTERNAL_MODEL_SETTING_KEY, next);
    return next;
  }

  /** Which internal backends this pod can run now, and the one `complete()` would pick. */
  internalModelStatus(config = this.getInternalModel()): { available: Record<InternalModelMode, boolean>; effective?: InternalModelMode } {
    const available = {
      codex: !!this.acp?.codexAvailable(),
      acp: !!this.acp?.acpAvailable(config),
      cloud: !!this.cloudConfig(config, true),
    };
    const order = [config.mode, ...(config.fallback ? INTERNAL_FALLBACK_ORDER[config.mode] : [])];
    const effective = order.find((m) => available[m]);
    return { available, ...(effective ? { effective } : {}) };
  }

  /**
   * Helm's one canonical internal one-shot: a tool-less request (Memory Writer, Habit Learner,
   * Authorization Judge, Studio, ...) recorded as a real `AgentRun` on a hidden `system_internal`
   * thread per purpose, so tokens / cost, Stop, diagnostics and debug links work like any run. Skips
   * chat prompts, routing, history, message posting, auto-archive and `onRunFinished` listeners.
   *
   * Backends: `codex` (shared app-server, ephemeral read-only thread), `acp` (warm bare session) or
   * `cloud` (`LlmRouter` with `tools: []`, Hub proxy honored). With the configured setting, a backend
   * that is not available on this pod falls back to the next one that is. With `schema`, the reply is
   * parsed as JSON (fences stripped), validated, and repaired at most once.
   *
   * Throws `InternalCompleteError` (`reason`: unavailable / tool_use / malformed / cancelled / timeout / failed).
   */
  async complete<T = unknown>(input: CompleteInput<T>): Promise<CompleteResult<T>> {
    const { core, logger } = this.deps;
    const startedAt = performance.now();
    const configured = this.getInternalModel();
    const explicit = typeof input.model === "object";
    const base: InternalModelConfig = explicit
      ? InternalModelConfig.parse({ fallback: false, ...(input.model as object) })
      : input.model === "fast"
        ? { ...configured, effort: configured.mode === "cloud" ? "none" : "low", fast: true } as InternalModelConfig
        : configured;
    const backends = this.internalBackends(base);
    if (!backends.length) {
      throw new InternalCompleteError("unavailable", `No internal model backend is available on this pod (configured: ${base.mode}). Install the Codex CLI, configure an ACP harness, or add a cloud API key in Settings → Harnesses & Runs.`);
    }
    const thread = this.internalThread(input.purpose, input.roleId);
    const firstModel = backendModel(backends[0] as InternalBackend);
    const run = core.startRun({ agentId: thread.roleId, threadId: thread.id, model: firstModel, targetPodId: core.podId, status: "running" });
    const stop = new AbortController();
    this.internalRuns.set(run.id, stop);
    const timeoutMs = input.timeoutMs ?? INTERNAL_COMPLETE_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([stop.signal, timeout, ...(input.signal ? [input.signal] : [])]);
    const usage: InternalCompletionUsage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 };
    const record = (u?: InternalCompletionUsage) => {
      if (!u) return;
      usage.inputTokens += u.inputTokens;
      usage.outputTokens += u.outputTokens;
      usage.cachedTokens += u.cachedTokens;
      usage.costUsd += u.costUsd;
      try {
        core.updateRunTokens(run.id, u);
      } catch {
        // run finished concurrently
      }
    };
    const responseFormat = input.schema ? jsonSchemaFormat(input.purpose, input.schema) : undefined;
    let backend: InternalBackend | undefined;
    try {
      let res: InternalCompletionResult | undefined;
      let lastUnavailable: Error | undefined;
      for (const [i, candidate] of backends.entries()) {
        try {
          res = await this.completeOn(candidate, input.purpose, input.system, input.user, signal, responseFormat, i === backends.length - 1);
          backend = candidate;
          break;
        } catch (e) {
          if (!(e instanceof InternalBackendUnavailableError) || signal.aborted) throw e;
          lastUnavailable = e;
          logger.info("internal model backend unavailable; trying the next", { area: "internal", purpose: input.purpose, runId: run.id, backend: candidate.mode, error: errorMessage(e) });
        }
      }
      if (!res || !backend) throw new InternalCompleteError("unavailable", lastUnavailable ? errorMessage(lastUnavailable) : "no internal backend answered", run.id);
      record(res.usage);
      let text = res.text.trim();
      let json: T | undefined;
      let repaired = false;
      if (input.schema) {
        let parsed = parseStructured(text, input.schema);
        if (!parsed.ok) {
          logger.info("internal completion reply invalid; one repair attempt", { area: "internal", purpose: input.purpose, runId: run.id, error: parsed.error.slice(0, 300) });
          repaired = true;
          const again = await this.completeOn(backend, input.purpose, input.system, repairPrompt(input.user, text, parsed.error), signal, responseFormat, true);
          record(again.usage);
          text = again.text.trim();
          parsed = parseStructured(text, input.schema);
          if (!parsed.ok) throw new InternalCompleteError("malformed", `The internal model's reply did not match the expected shape: ${parsed.error}`, run.id);
        }
        json = parsed.value;
      }
      const ms = Math.round(performance.now() - startedAt);
      if (!isTerminalRunStatus(core.runs.get(run.id)?.status ?? "completed")) {
        core.updateRunStatus(run.id, "completed", { summary: `${input.purpose} via ${res.harness}${repaired ? " (repaired)" : ""} in ${ms}ms`.slice(0, 280) });
      }
      logger.info("internal completion finished", { area: "internal", purpose: input.purpose, runId: run.id, harness: res.harness, ms, repaired, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens });
      return {
        text,
        ...(json !== undefined ? { json } : {}),
        ...(usage.inputTokens || usage.outputTokens || usage.costUsd ? { usage } : {}),
        runId: run.id,
        threadId: thread.id,
        backend: backend.mode,
        harness: res.harness,
        model: backendModel(backend),
        ...(repaired ? { repaired } : {}),
      };
    } catch (e) {
      const err = this.internalError(e, { run: run.id, stop: stop.signal, timeout, caller: input.signal, timeoutMs });
      const now = core.runs.get(run.id);
      if (now && !isTerminalRunStatus(now.status)) {
        if (err.reason === "cancelled") core.updateRunStatus(run.id, "cancelled", { summary: `${input.purpose} cancelled` });
        else core.updateRunStatus(run.id, "failed", { error: err.message.slice(0, 1000) });
      }
      logger.warn("internal completion failed", { area: "internal", purpose: input.purpose, runId: run.id, backend: backend?.mode ?? backends[0]?.mode, reason: err.reason, error: err.message.slice(0, 500) });
      throw err;
    } finally {
      this.internalRuns.delete(run.id);
    }
  }

  private internalError(e: unknown, ctx: { run: string; stop: AbortSignal; timeout: AbortSignal; caller?: AbortSignal; timeoutMs: number }): InternalCompleteError {
    if (e instanceof InternalCompleteError) return e.runId ? e : new InternalCompleteError(e.reason, e.message, ctx.run);
    if (ctx.caller?.aborted || ctx.stop.aborted) return new InternalCompleteError("cancelled", "Internal request cancelled.", ctx.run);
    if (ctx.timeout.aborted) return new InternalCompleteError("timeout", `Internal request timed out after ${ctx.timeoutMs}ms (last error: ${errorMessage(e)})`, ctx.run);
    if (e instanceof InternalToolUseError) return new InternalCompleteError("tool_use", e.message, ctx.run);
    if (e instanceof InternalBackendUnavailableError) return new InternalCompleteError("unavailable", e.message, ctx.run);
    return new InternalCompleteError("failed", e instanceof LlmError ? e.message : errorMessage(e), ctx.run);
  }

  /** Candidate backends in order: the configured one, then (with `fallback`) the others available here. */
  private internalBackends(config: InternalModelConfig): InternalBackend[] {
    const out: InternalBackend[] = [];
    const primary = this.backendFor(config.mode, config, true);
    if (primary) out.push(primary);
    if (!config.fallback) return out;
    for (const mode of INTERNAL_FALLBACK_ORDER[config.mode]) {
      const b = this.backendFor(mode, config, false);
      if (b) out.push(b);
    }
    return out;
  }

  private backendFor(mode: InternalModelMode, config: InternalModelConfig, primary: boolean): InternalBackend | undefined {
    if (mode === "codex") {
      if (!this.acp || (!primary && !this.acp.codexAvailable())) return undefined;
      const own = config.mode === "codex";
      const effort = own ? config.effort : "low";
      return { mode, model: own ? config.model : INTERNAL_MODEL_DEFAULT_CODEX_MODEL, ...(effort ? { effort } : {}), fast: own ? config.fast : true };
    }
    if (mode === "acp") {
      if (!this.acp || !(config.acpCommand || (config.acpPreset && config.acpPreset !== "custom"))) return undefined;
      if (!primary && !this.acp.acpAvailable(config)) return undefined;
      return {
        mode,
        model: config.mode === "acp" ? config.model : "default",
        ...(config.effort ? { effort: config.effort } : {}),
        ...(config.acpPreset ? { acpPreset: config.acpPreset } : {}),
        ...(config.acpCommand ? { acpCommand: config.acpCommand } : {}),
        ...(config.acpArgs ? { acpArgs: config.acpArgs } : {}),
      };
    }
    const cloud = this.cloudConfig(config, !primary);
    return cloud ? { mode, config: cloud } : undefined;
  }

  /**
   * The direct-API model config for `cloud`: the configured provider / model / credential (or, as a
   * fallback, the first provider with a resolvable default credential). `requireCredential` checks
   * the credential (or Hub proxy) without a network call.
   */
  private cloudConfig(config: InternalModelConfig, requireCredential: boolean): ModelConfig | undefined {
    const { llm } = this.deps;
    const providers: InternalCloudProvider[] = config.provider ? [config.provider] : config.mode === "cloud" ? ["openai"] : ["openai", "anthropic", "gemini", "openrouter"];
    for (const provider of providers) {
      const model = config.mode === "cloud" && (config.provider ?? "openai") === provider ? config.model : INTERNAL_CLOUD_DEFAULT_MODELS[provider];
      const cloud = config.mode === "cloud";
      const effort = cloud ? config.effort : "none";
      const baseCfg = {
        provider,
        model,
        ...(effort ? { effort } : {}),
        ...(config.fast ? { fast: true } : {}),
        ...(cloud && config.maxTokens ? { maxTokens: config.maxTokens } : {}),
        ...(cloud && config.temperature !== undefined ? { temperature: config.temperature } : {}),
        ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      } as ModelConfig;
      if (provider === "openai-compatible" && !config.baseUrl) continue;
      const refs = config.apiKeyEnvOrRef ? [config.apiKeyEnvOrRef] : CLOUD_CREDENTIAL_REFS[provider];
      for (const ref of [undefined, ...refs]) {
        const cfg = ref ? { ...baseCfg, apiKeyEnvOrRef: ref } : baseCfg;
        if (llm.canServe(cfg)) return cfg;
      }
      if (!requireCredential) return config.apiKeyEnvOrRef ? { ...baseCfg, apiKeyEnvOrRef: config.apiKeyEnvOrRef } : baseCfg;
    }
    return undefined;
  }

  private async completeOn(
    b: InternalBackend,
    purpose: string,
    system: string,
    user: string,
    signal: AbortSignal,
    responseFormat: { name: string; schema: Record<string, unknown> } | undefined,
    last: boolean,
  ): Promise<InternalCompletionResult> {
    if (signal.aborted) throw abortError(signal);
    if (b.mode === "codex") {
      if (!this.acp) throw new InternalBackendUnavailableError("local harnesses are not enabled on this daemon");
      return this.acp.completeInternalCodex({ system, user, signal, model: b.model, ...(b.effort ? { effort: b.effort } : {}), fast: b.fast });
    }
    if (b.mode === "acp") {
      if (!this.acp) throw new InternalBackendUnavailableError("local harnesses are not enabled on this daemon");
      return this.acp.completeInternalAcp(
        { model: b.model, ...(b.effort ? { effort: b.effort } : {}), ...(b.acpPreset ? { acpPreset: b.acpPreset } : {}), ...(b.acpCommand ? { acpCommand: b.acpCommand } : {}), ...(b.acpArgs ? { acpArgs: b.acpArgs } : {}) },
        purpose,
        { system, user, signal },
      );
    }
    const { llm } = this.deps;
    if (!last && !llm.canServe(b.config)) throw new InternalBackendUnavailableError(`${b.config.provider}: no credential configured`);
    const res = await llm.complete({
      config: b.config,
      system,
      messages: [{ role: "user", content: [{ type: "text", text: user }] }],
      tools: [],
      signal,
      ...(responseFormat ? { responseFormat } : {}),
    });
    if (res.stopReason === "max_tokens") throw new Error("the reply was cut off (max tokens)");
    if (res.stopReason === "refusal") throw new Error("the model declined the request");
    const toolUse = res.content.find((c) => c.type === "tool_use");
    if (toolUse && toolUse.type === "tool_use") throw new InternalToolUseError(toolUse.name);
    return {
      text: res.content.map((c) => (c.type === "text" ? c.text : "")).join(""),
      harness: `direct-api:${b.config.provider}`,
      usage: {
        inputTokens: res.usage.inputTokens + res.usage.cacheWriteTokens,
        outputTokens: res.usage.outputTokens,
        cachedTokens: res.usage.cacheReadTokens,
        costUsd: res.costUsd,
      },
    };
  }

  /** The hidden `system_internal` thread for a purpose (created once, reused for every request). */
  private internalThread(purpose: string, roleId?: string): Thread {
    const { core } = this.deps;
    const role = roleId ? core.getRole(roleId) : undefined;
    const ownerId = role?.id ?? core.getDefaultRoleId() ?? core.roles.list()[0]?.id;
    if (!ownerId) throw new InternalCompleteError("unavailable", "Internal requests need at least one agent on this pod.");
    const title = `internal:${purpose}`;
    const key = `${ownerId}:${purpose}`;
    const cached = this.internalThreads.get(key);
    const known = cached ? core.getThread(cached) : undefined;
    if (known && known.status === "active" && known.kind === "system_internal") return known;
    const existing = core.listThreads({ kind: "system_internal", roleId: ownerId, status: "active", limit: 200 }).items.find((t) => t.title === title);
    const thread = existing ?? core.createThread({ roleId: ownerId, kind: "system_internal", title });
    this.internalThreads.set(key, thread.id);
    return thread;
  }

  /* ------------------------------ execution ------------------------------ */

  async execute(runId: string, note?: string): Promise<void> {
    const { core, logger } = this.deps;
    if (this.active.has(runId)) return;
    const run = core.runs.get(runId);
    if (!run || isTerminalRunStatus(run.status) || run.podId !== core.podId) return;
    if (run.status !== "queued") return;
    this.active.add(runId);
    try {
      const original = core.getRole(run.agentId);
      const thread = core.getThread(run.threadId);
      if (!original || !thread) throw new Error("run role or thread no longer exists");
      if (thread.kind === "system_internal") throw new Error("internal threads run only through AgentRuntime.complete()");
      const history = core.threads.transcript(thread.id).slice(-MAX_HISTORY);
      const role = routeChat(original, thread, history);
      if (role.modelConfig.model !== run.model) core.runs.setRoutedModel(run.id, role.modelConfig.model);
      const hop = this.hopFor(history);
      this.hops.set(run.id, hop);
      if (hop > (this.deps.maxHops ?? 6)) {
        core.updateRunStatus(run.id, "failed", { error: `agent-to-agent hop limit reached (${hop})` });
        return;
      }
      if (role.modelConfig.provider === "acp") {
        await this.executeAcp(run, role, thread, history, note);
        return;
      }
      core.updateRunStatus(run.id, "running");
      const state: RunState = {
        run,
        role,
        thread,
        requester: requesterOf(history),
        system: joinSystemPrompt(this.systemPrompt(role, thread)),
        tools: this.deps.tools.forRole(role, thread.id).map((t) => ({ name: t.name, description: t.description, inputSchema: toolJsonSchema(t) })),
        messages: toLlmHistory(history, role, thread, core, note),
        toolCalls: [],
        partialText: "",
        turns: 0,
        hop,
        abort: new AbortController(),
      };
      this.states.set(run.id, state);
      await this.loop(state);
    } catch (e) {
      this.fail(runId, e);
      logger.warn("run failed", { runId, error: errorMessage(e) });
    } finally {
      this.active.delete(runId);
    }
  }

  /** One ACP turn: the harness owns the tool loop; Helm streams, gates permissions, and records the reply. */
  private async executeAcp(run: AgentRun, role: AgentRole, thread: Thread, history: ThreadMessage[], note?: string): Promise<void> {
    const { core } = this.deps;
    if (!this.acp) throw new Error("ACP agents are not enabled on this daemon");
    const prompt = this.systemPrompt(role, thread);
    const res = await this.acp.runTurn({
      run,
      role,
      thread,
      history,
      system: prompt.stable,
      volatile: prompt.volatile,
      memoryRev: core.memory.memoryRev,
      note,
      requester: requesterOf(history),
    });
    const now = core.runs.get(run.id);
    if (!now) return;
    if (now.status === "cancelled" || res.stopReason === "cancelled") {
      // Stopped (owner / interrupt) or cancelled by the harness: keep the streamed text + tool calls.
      this.persistCancelled({ run, role, thread, toolCalls: res.toolCalls }, res.text, res.messageId);
      if (!isTerminalRunStatus(now.status)) core.updateRunStatus(run.id, "cancelled", { summary: "Cancelled by the ACP agent" });
      return;
    }
    if (isTerminalRunStatus(now.status)) return;
    const state: FinishState = { run, role, thread, toolCalls: res.toolCalls };
    if (res.stopReason === "refusal") this.finish(state, res.text || "The agent declined this request.", res.messageId, "refusal");
    else if (res.stopReason === "max_turn_requests") this.finish(state, res.text || "Stopped: the ACP agent hit its turn limit.", res.messageId, "turn_limit");
    else if (res.stopReason === "max_tokens") this.finish(state, `${res.text}\n\n…[stopped: max tokens]`.trim(), res.messageId);
    else this.finish(state, res.text, res.messageId);
  }

  private fail(runId: string, e: unknown): void {
    const { core } = this.deps;
    this.states.delete(runId);
    const run = core.runs.get(runId);
    if (run && !isTerminalRunStatus(run.status)) core.updateRunStatus(runId, "failed", { error: errorMessage(e).slice(0, 1000) });
  }

  private hopFor(history: ThreadMessage[]): number {
    const last = [...history].reverse().find((m) => m.authorType !== "system");
    if (!last || last.authorType !== "agent" || !last.runId) return 0;
    return (this.hops.get(last.runId) ?? 0) + 1;
  }

  /**
   * Helm's system prompt, split for prompt caching and harness sessions. `stable` (role instructions,
   * chat rules, project, runtime rules) only changes with the role / thread and is part of harness
   * session keys. `volatile` (recent Matter summaries, guides, context, MCP / automation inventory, integrations)
   * follows memory and pod state: direct API runs send `stable + volatile` every turn; harness sessions
   * get it on their first turn and again only when `MemoryEngine.memoryRev` moved.
   */
  systemPrompt(role: AgentRole, thread: Thread): SystemPrompt {
    const { core } = this.deps;
    const projectId = thread.handoff?.projectId;
    let workerSkill: Pick<Skill, "slug" | "title" | "body"> | undefined;
    try {
      const slug = thread.handoff?.skill;
      workerSkill = slug ? core.skills.getBySlug(slug) ?? BUILTIN_SKILLS.find((b) => b.slug === slug) : undefined;
    } catch {
      workerSkill = undefined;
    }
    const parts = [
      role.systemInstructions.trim(),
      chatInstructions(thread, workerSkill),
      ...(projectId ? [`Working project: ${core.getProject(projectId)?.name ?? ""} (${projectId}). Use this project for related tasks.`] : []),
      [
        "## Helm runtime",
        `You are Helm, running on pod ${core.podId}.`,
        "UI = Agent: your tools are the same surface the owner's apps use (tasks, threads, memory, skills, decisions, browser, MCP servers, CLIs).",
        "Every side-effecting tool call is checked by the owner's policy engine. If a call needs approval the run pauses until the owner decides; never try to route around a denial.",
        "Messages in history are prefixed with [message id] author (type).",
        MEMORY_RULE,
        "Prefer structured tools (registered MCP servers, connectors like Slack and GitHub, T3 Code, and discovered CLIs) over browser automation when an integration exists. Browser automation is slower and uses more tokens. For browser work, delegate with helm_handoff and skill browser when available. Pass the relevant tab reference and specific question in the brief.",
        "When handling browser work directly in the browser worker or if handoff is unavailable, use helm_browser_tabs to find it, helm_browser_open if the Web App is closed, and helm_browser_action with its tabId. Never attempt to read cookies or credentials from the browser.",
        "Sub-agents: there is one Helm agent. Start background work with helm_handoff (clean slate, its final answer returns to this chat automatically; no nesting). Fork a chat at a message with helm_thread_branch. helm_thread_read peeks at a thread's status and latest message only. Messages labelled \"from another thread\" are incoming (a handoff result or a steering message), not your own earlier replies.",
        "To steer another thread's agent while it is running (an urgent correction, \"stop\", a changed requirement), call helm_thread_send with interrupt: true: its current turn is cancelled and it restarts immediately with your message. Without interrupt the message queues until that turn finishes; the result's queuedBehindActiveRun tells you when that happened. Use helm_thread_send for follow-up questions or summaries too.",
        "When driving the owner's own browser (helm_browser_open mode \"user-chrome\") in the background, open a background sub-tab (newTab: true, activate: false) instead of taking over the owner's active tab, and close it when you are done.",
        "When the user refers to what they are looking at or something they checked recently (\"this order\", \"the thread I just had open\", \"the page from a minute ago\"), call helm_user_activity to see their current Helm view and recent navigation (Web Apps, Browser tabs, Board tasks, threads, Apps & Automations, Clips) before asking.",
        "Reply with your final answer as plain text when you are done.",
      ].join("\n"),
    ];
    const stable = parts.join("\n\n");
    parts.length = 0;
    const done = (): SystemPrompt => ({ stable, volatile: parts.join("\n\n") });
    const browserWorker = thread.handoff?.skill === "browser";
    // Unified memory: only one-line summaries of the most recent Matters (never evidence text or
    // legacy non-guide working-memory blocks); `memory_search` fetches details on demand.
    if (!browserWorker) {
      const recent = recentMemoriesSection(core.matters.recent(RECENT_MATTERS_IN_CONTEXT));
      if (recent) parts.push(recent);
    }
    // Skills load on demand: a one-line index here, the body via skill_read. A worker whose skill
    // scope excludes skill_read gets no index.
    const scope = workerToolScope(core, thread.handoff);
    if (!scope || scope.some((p) => skillToolMatch(p, "skill_read"))) {
      let skills: Skill[] = [];
      try {
        skills = core.skills.list();
      } catch {
        skills = [];
      }
      const index = skillIndexSection(skills, { browserOnly: browserWorker });
      if (index) parts.push(index);
    }
    let connectors: string | undefined;
    try {
      connectors = (this.deps.connectorSummary?.() ?? connectorSummaryLine(core.listConnectors().connectors))?.trim();
    } catch {
      connectors = undefined;
    }
    const ctx = [`## Context`, `Thread: ${thread.id} (${thread.kind}${thread.title ? `, "${thread.title}"` : ""})`];
    if (thread.taskId) {
      try {
        const { task } = core.getTask(thread.taskId);
        ctx.push(`Task: ${task.key} "${task.title}" — status ${task.status}, priority ${task.priority}${task.pr ? `, PR ${task.pr.repo}#${task.pr.number} CI ${task.pr.ciStatus}` : ""}`);
        if (task.origin) {
          const { source, channelOrRepo, threadRef, actorName, actorId } = task.origin;
          ctx.push(`Task origin: ${[source, channelOrRepo, threadRef, actorName || actorId].filter(Boolean).join(" / ")}`);
        }
        if (task.description) ctx.push(`Task description: ${task.description.slice(0, 2000)}`);
        ctx.push(
          "Task hygiene: if the task title is a raw/truncated prompt or the description is raw/empty, silently call helm_task_update to set a crisp short title (<= 80 chars) and a clean structured Markdown description capturing every requirement from the prompt.",
          "Decision discipline: work autonomously on reversible steps and hold at the PR/merge boundary for UX or risky changes rather than asking before building. When you genuinely need the owner's input, post one short, concrete question with named options directly in this task thread and move status to needs_decision.",
        );
      } catch {
        // task removed
      }
    }
    if (connectors) ctx.push(connectors);
    parts.push(ctx.join("\n"));
    // A browser worker only reads / drives tabs: it never authors automations or launches coding threads.
    if (browserWorker) return done();
    let webhookUrl: string | undefined;
    try {
      webhookUrl = this.deps.hubWebhookUrl?.();
    } catch {
      webhookUrl = undefined;
    }
    let mcpServers: McpServerAccessInfo[] = [];
    try {
      mcpServers = this.deps.mcpInventory?.(role) ?? [];
    } catch {
      mcpServers = [];
    }
    parts.push(appsAndAutomationsPromptSection({ webhookUrlTemplate: webhookUrl, mcpServers }));
    const augmentation = this.deps.promptAugment?.(role, thread)?.trim();
    if (augmentation) parts.push(augmentation);
    return done();
  }

  private async loop(state: RunState): Promise<void> {
    const { core, llm, hub } = this.deps;
    const maxTurns = this.deps.maxTurns;
    while (state.turns < maxTurns) {
      if (state.abort.signal.aborted) return;
      state.turns++;
      const messageId = newId("message") as MessageId;
      state.messageId = messageId;
      state.partialText = "";
      const res = await llm.complete({
        config: state.role.modelConfig,
        system: state.system,
        messages: state.messages,
        tools: state.tools,
        signal: state.abort.signal,
        onTextDelta: (delta) => {
          if (!state.abort.signal.aborted) {
            state.partialText += delta;
            hub.publish({ type: "message.delta", threadId: state.thread.id, runId: state.run.id, messageId, delta });
          }
        },
      });
      if (state.abort.signal.aborted) return;
      core.updateRunTokens(state.run.id, {
        inputTokens: res.usage.inputTokens + res.usage.cacheWriteTokens,
        outputTokens: res.usage.outputTokens,
        cachedTokens: res.usage.cacheReadTokens,
        costUsd: res.costUsd,
      });
      state.messages.push({ role: "assistant", content: res.content });
      const text = res.content
        .filter((b): b is Extract<LlmBlock, { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      const calls = res.content.filter((b): b is ToolUse => b.type === "tool_use");

      if (res.stopReason === "refusal") {
        this.finish(state, text || "The model declined this request.", messageId, "refusal");
        return;
      }
      if (!calls.length) {
        this.finish(state, text, messageId);
        return;
      }
      if (text) {
        postAgentMessage(core, state.thread.id, messageId, {
          content: text,
          authorId: state.role.id,
          authorName: state.role.name,
          runId: state.run.id,
        });
      }
      if (res.stopReason === "max_tokens") {
        // Tool inputs may be truncated: never execute them.
        state.messages.push({
          role: "user",
          content: calls.map((c) => ({ type: "tool_result", toolUseId: c.id, toolName: c.name, content: "Output was truncated (max_tokens); the call was not executed. Retry with a smaller input.", isError: true })),
        });
        continue;
      }
      const outcome = await this.runTools(state, calls);
      if (outcome === "parked") return;
    }
    this.finish(state, `Stopped after ${maxTurns} turns without a final answer.`, newId("message") as MessageId, "turn_limit");
  }

  private ctxFor(state: RunState): ToolContext {
    return {
      roleId: state.role.id,
      runId: state.run.id,
      threadId: state.thread.id,
      ...(state.thread.taskId ? { taskId: state.thread.taskId } : {}),
      requester: state.requester,
      signal: state.abort.signal,
    };
  }

  private async runTools(state: RunState, calls: ToolUse[]): Promise<"continued" | "parked"> {
    const results: ToolResult[] = [];
    for (const call of calls) {
      if (state.abort.signal.aborted) return "parked";
      const startedAt = new Date().toISOString();
      let result: ToolResult;
      const record: ToolCall = { id: call.id, tool: call.name, input: call.input, status: "running", startedAt };
      const live = () => this.publishToolCall(state, record);
      if (call.invalidInput !== undefined) {
        result = { type: "tool_result", toolUseId: call.id, toolName: call.name, content: "INVALID_JSON: tool input was not valid JSON; re-issue the call.", isError: true };
        record.status = "failed";
        record.error = "invalid JSON input";
      } else {
        live();
        state.inflight = record;
        const inv = await this.deps.tools.invoke(call.name, call.input, this.ctxFor(state));
        if (state.abort.signal.aborted) {
          // Cancelled while the tool ran: record its real outcome for the salvaged message.
          if (inv.status === "ok") Object.assign(record, { status: "succeeded", output: inv.output });
          else Object.assign(record, { status: inv.status === "error" ? "failed" : "blocked", error: toolFailureText(inv) });
          record.finishedAt = new Date().toISOString();
          return "parked";
        }
        state.inflight = undefined;
        if (inv.status === "ok") {
          result = { type: "tool_result", toolUseId: call.id, toolName: call.name, content: truncate(stringify(inv.output)) };
          record.status = "succeeded";
          record.output = inv.output;
        } else if (inv.status === "needs_confirmation") {
          // Not an error: the agent asks the user plainly in chat and retries after a go-ahead.
          result = { type: "tool_result", toolUseId: call.id, toolName: call.name, content: stringify(inv.confirmation) };
          record.status = "blocked";
          record.output = inv.confirmation;
          record.error = toolFailureText(inv);
        } else {
          const msg = toolFailureText(inv);
          result = { type: "tool_result", toolUseId: call.id, toolName: call.name, content: msg, isError: true };
          record.status = inv.status === "denied" ? "blocked" : "failed";
          record.error = msg;
        }
      }
      record.finishedAt = new Date().toISOString();
      state.toolCalls.push(record);
      live();
      results.push(result);
    }
    state.messages.push({ role: "user", content: results });
    return "continued";
  }

  /**
   * Stream a tool call live under the current iteration's message id. The persisted copy lands on the
   * run's final message; clients drop the live row once a `message.created` carries the same call id.
   */
  private publishToolCall(state: RunState, call: ToolCall): void {
    if (!state.messageId || state.abort.signal.aborted) return;
    publishToolCall(this.deps.hub, { threadId: state.thread.id, runId: state.run.id, messageId: state.messageId }, call);
  }

  private finish(state: FinishState, text: string, messageId: MessageId, reason?: "refusal" | "turn_limit"): void {
    const { core } = this.deps;
    this.states.delete(state.run.id);
    if (text || state.toolCalls.length > 0) {
      postAgentMessage(core, state.thread.id, messageId, {
        content: text,
        authorId: state.role.id,
        authorName: state.role.name,
        runId: state.run.id,
        toolCalls: state.toolCalls,
      });
    }
    const summary = (reason === "turn_limit" ? text : text.split("\n")[0] ?? "").slice(0, 280);
    const run = core.updateRunStatus(state.run.id, "completed", summary ? { summary } : {});
    this.autoArchive(state, text);
    const thread = core.getThread(state.thread.id) ?? state.thread;
    // Hidden internal threads never reach user-run listeners (boundary learner, notifications).
    if (thread.kind === "system_internal") return;
    for (const fn of this.finishedListeners) {
      try {
        fn({ run, role: state.role, thread, finalText: text });
      } catch {
        // ignore
      }
    }
  }

  /**
   * Persist a cancelled run's partial reply (streamed text and / or tool calls) under the message id
   * its live frames used, so Stop never wipes the transcript. In-flight calls are settled as failed
   * ("Cancelled"); the run keeps its terminal `cancelled` status. No-op when there is nothing to keep
   * or the message already exists.
   */
  private persistCancelled(state: FinishState, text: string, messageId: MessageId): ThreadMessage | undefined {
    const { core, logger } = this.deps;
    const content = text.trim();
    if (!content && !state.toolCalls.length) return undefined;
    try {
      if (core.threads.getMessage(messageId)) return undefined;
      return postAgentMessage(core, state.thread.id, messageId, {
        content,
        authorId: state.role.id,
        authorName: state.role.name,
        runId: state.run.id,
        toolCalls: finalizeCancelledToolCalls(state.toolCalls),
      });
    } catch (e) {
      logger.warn("persisting cancelled run output failed", { runId: state.run.id, error: errorMessage(e) });
      return undefined;
    }
  }

  /** Direct-API run cancelled: persist the current iteration's streamed text and every tool call it ran. */
  private salvageCancelled(state: RunState): void {
    if (state.salvaged) return;
    state.salvaged = true;
    const toolCalls = [...state.toolCalls];
    if (state.inflight && !toolCalls.some((c) => c.id === state.inflight?.id)) toolCalls.push(state.inflight);
    // An iteration's commentary is posted before its tools run: then only the calls are new.
    const posted = state.messageId ? !!this.deps.core.threads.getMessage(state.messageId) : true;
    const messageId = posted || !state.messageId ? (newId("message") as MessageId) : state.messageId;
    this.persistCancelled({ ...state, toolCalls }, posted ? "" : state.partialText, messageId);
  }

  /**
   * Side chats linked to a task: when the task landed during the run (core
   * auto-archived the chat) or an ephemeral agent finished its side chat,
   * archive it and post the outcome to the Task Board.
   */
  private autoArchive(state: FinishState, text: string): void {
    const { core } = this.deps;
    const thread = core.getThread(state.thread.id);
    if (!thread || thread.kind !== "side_chat" || !thread.taskId) return;
    const landedNow = thread.status === "archived" && state.thread.status !== "archived";
    const ephemeralDone = state.role.kind === "ephemeral" && thread.autoArchiveOnTaskLand && thread.status === "active";
    if (!landedNow && !ephemeralDone) return;
    try {
      if (ephemeralDone) core.archiveThread(thread.id);
      if (text || state.toolCalls.length > 0) {
        core.postTaskResult(thread.taskId, {
          authorType: "agent",
          authorId: state.role.id,
          authorName: state.role.name,
          runId: state.run.id,
          content: text,
          toolCalls: state.toolCalls,
        });
      }
    } catch (e) {
      this.deps.logger.warn("auto-archive failed", { threadId: thread.id, error: errorMessage(e) });
    }
  }
}

/* -------------------------------------------------------------------------- */

function requesterOf(history: ThreadMessage[]): { type: RequesterType; id: string; name: string } {
  const last = [...history].reverse().find((m) => m.authorType === "owner" || m.authorType === "team_member");
  if (!last) return { type: "owner", id: "owner", name: "Owner" };
  return { type: last.authorType as RequesterType, id: last.authorId, name: last.authorName || last.authorId };
}

export function toLlmHistory(history: ThreadMessage[], role: AgentRole, thread: Thread, core: PromptCore, note?: string): LlmMessage[] {
  const { origin, sourceThread } = messageOrigins(core, role, thread);
  const out: LlmMessage[] = [];
  const push = (r: "user" | "assistant", text: string) => {
    const last = out.at(-1);
    if (last && last.role === r) last.content.push({ type: "text", text });
    else out.push({ role: r, content: [{ type: "text", text }] });
  };
  for (const m of history) {
    if (!m.content.trim()) continue;
    const o = origin(m);
    if (o === "own") push("assistant", m.content);
    else if (o === "same_role_elsewhere") {
      // The same role writing from another thread (parent / sibling chat): an incoming instruction, not this thread's reply.
      const from = sourceThread(m);
      push("user", `[${m.id}] ${m.authorName || m.authorId} (${m.authorType}, from another thread${from && from !== thread.id ? ` ${from}` : ""}): ${m.content}`);
    } else push("user", `[${m.id}] ${m.authorName || m.authorId} (${m.authorType}): ${m.content}`);
  }
  while (out[0]?.role === "assistant") out.shift();
  if (note) push("user", `[system] ${note}`);
  if (!out.length) out.push({ role: "user", content: [{ type: "text", text: "[system] You were started without a message. Check your tasks and continue." }] });
  if (out.at(-1)?.role === "assistant") push("user", "[system] Continue.");
  return out;
}

const stringify = (v: unknown): string => {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
};

const truncate = (s: string): string => (s.length > MAX_RESULT_CHARS ? `${s.slice(0, MAX_RESULT_CHARS)}\n…[truncated ${s.length - MAX_RESULT_CHARS} chars]` : s);

const backendModel = (b: InternalBackend): string => (b.mode === "cloud" ? b.config.model : b.model);

/** JSON Schema response format for providers with structured output (never fails the request). */
function jsonSchemaFormat(purpose: string, schema: z.ZodType): { name: string; schema: Record<string, unknown> } | undefined {
  try {
    const { $schema: _s, ...json } = z.toJSONSchema(schema, { io: "output", unrepresentable: "any" }) as Record<string, unknown>;
    void _s;
    return { name: purpose.replace(/[^\w-]/g, "_").slice(0, 64) || "reply", schema: json };
  } catch {
    return undefined;
  }
}
