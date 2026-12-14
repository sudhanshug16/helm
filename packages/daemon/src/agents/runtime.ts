import type { HelmCore } from "@helm/core";
import {
  isTerminalRunStatus,
  newId,
  type AgentRole,
  type AgentRun,
  type AgentRunStatus,
  type ConnectorConfig,
  type DecisionRequest,
  type HelmStreamEvent,
  type MessageId,
  type PodId,
  type RequesterType,
  type RunId,
  type Thread,
  type ThreadMessage,
  type ToolCall,
  type WorkingMemoryBlock,
} from "@helm/protocol";
import { messageOrigins, type PromptCore } from "../acp/prompt";
import { AcpRunner, type AcpRunnerOptions } from "../acp/runner";
import type { LlmBlock, LlmMessage, LlmRouter, LlmToolDef } from "../llm/router";
import type { EventHub } from "../stream/event-hub";
import { errorMessage, type Logger } from "../util/log";
import { chatInstructions, routeChat } from "./chat-routing";
import { postAgentMessage } from "./messages";
import { finalizeCancelledToolCalls, publishToolCall } from "./tool-call-stream";
import { macroPromptSection } from "./macro-tools";
import { roleHasMcpTools, type McpServerAccessInfo } from "./mcp-access";
import { toolJsonSchema, type ToolContext, type ToolRegistry } from "./tool-registry";

type ToolUse = Extract<LlmBlock, { type: "tool_use" }>;
type ToolResult = Extract<LlmBlock, { type: "tool_result" }>;

interface PendingApproval {
  calls: ToolUse[];
  index: number;
  results: ToolResult[];
  decisionId: string;
}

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
  pending?: PendingApproval;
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

export interface RunFinishedInfo {
  run: AgentRun;
  role: AgentRole;
  thread: Thread;
  finalText: string;
}

const MAX_RESULT_CHARS = 60_000;
/** Max chars of a guide's one-line description in the on-demand guide index. */
const GUIDE_SUMMARY_CHARS = 140;
/** Guides a browser handoff worker may need. */
const BROWSER_GUIDE = /browser|login|log[- ]?in|sign[- ]?in|\btabs?\b|chrome|web ?app/i;

/** Imported runbooks (`guide:<slug>`) load on demand instead of riding along in every prompt. */
export const isGuideLabel = (label: string): boolean => label.startsWith("guide:");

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

/** Fallback guide summary: its first `# Heading` plus the first body line. */
export function summarizeGuide(content: string): string {
  const lines = content.replace(/^---\n[\s\S]*?\n---\n?/, "").split("\n").map((l) => l.trim()).filter(Boolean);
  const heading = lines.find((l) => /^#{1,6}\s/.test(l))?.replace(/^#+\s*/, "");
  const body = lines.find((l) => !/^#{1,6}\s/.test(l) && !/^```/.test(l))?.replace(/^[-*>]\s*/, "");
  return oneLine([heading, body].filter(Boolean).join(" — ") || "Guide", GUIDE_SUMMARY_CHARS);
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
 * turns with the role's tool surface. Every tool call passes the policy gate;
 * `needs_approval` parks the run in `waiting_decision` and the loop resumes
 * exactly where it stopped once the owner resolves the decision. Tokens and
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
      else if (run.status === "waiting_decision") this.defer(() => this.reconcileDecision(run.id));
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
    if (e.type === "decision.resolved" && e.decision.runId) {
      this.defer(() => this.resume(e.decision));
    } else if (e.type === "run.started" || e.type === "run.updated" || e.type === "run.finished") {
      const run = e.run;
      if (run.podId !== core.podId) return;
      if (e.type === "run.started" && run.status === "queued") this.defer(() => this.execute(run.id));
      else if (run.status === "waiting_decision" && !this.active.has(run.id)) this.defer(() => this.reconcileDecision(run.id));
      else if (isTerminalRunStatus(run.status)) {
        const state = this.states.get(run.id);
        state?.abort.abort(new Error(`run ${run.status}`));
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

  private async reconcileDecision(runId: string): Promise<void> {
    if (this.deps.core.runs.get(runId)?.status !== "waiting_decision") return;
    const decision = this.deps.core.decisions.latestForRun(runId);
    if (decision && decision.status !== "pending") await this.resume(decision);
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

  /* ------------------------------ execution ------------------------------ */

  async execute(runId: string, note?: string): Promise<void> {
    const { core, logger } = this.deps;
    if (this.active.has(runId)) return;
    const run = core.runs.get(runId);
    if (!run || isTerminalRunStatus(run.status) || run.podId !== core.podId) return;
    if (run.status !== "queued" && !(run.status === "waiting_decision" && note)) return;
    this.active.add(runId);
    try {
      const original = core.getRole(run.agentId);
      const thread = core.getThread(run.threadId);
      if (!original || !thread) throw new Error("run role or thread no longer exists");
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
        system: this.systemPrompt(role, thread),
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
    const res = await this.acp.runTurn({
      run,
      role,
      thread,
      history,
      system: this.systemPrompt(role, thread),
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

  /**
   * A decision opened by an ACP agent's MCP call into helmd (not an in-band
   * permission request): tell the agent the outcome in its thread and wake it
   * to retry when approved.
   */
  private acpDecisionFollowUp(decision: DecisionRequest, approved: boolean, targetPodId: PodId): void {
    const { core } = this.deps;
    const threadId = decision.threadId as string;
    const thread = core.getThread(threadId);
    if (!thread || thread.status !== "active" || !this.acp) return;
    const busy = this.acp.busy(threadId) || core.listActiveRuns().some((r) => r.podId === core.podId && r.threadId === threadId);
    core.sendToThread(threadId, {
      authorType: "system",
      authorId: "helm",
      authorName: "Helm",
      content: `Owner ${approved ? "approved" : "denied"} decision ${decision.id} (${decision.actionTool}${decision.actionTarget ? ` on ${decision.actionTarget}` : ""}). ${approved ? "Retry that action now." : "Do not retry it."}`,
      wake: approved && !busy,
      targetPodId,
    });
    if (approved && busy) this.acp.requestWake(threadId);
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

  private systemPrompt(role: AgentRole, thread: Thread): string {
    const { core } = this.deps;
    const projectId = thread.handoff?.projectId;
    const blocks = core.memory.getContextBlocks({ roleId: role.id, taskId: thread.taskId, projectId });
    const parts = [
      role.systemInstructions.trim(),
      chatInstructions(thread),
      ...(projectId ? [`Working project: ${core.getProject(projectId)?.name ?? ""} (${projectId}). Use this project for related tasks.`] : []),
      [
        "## Helm runtime",
        `You are @${role.slug} (${role.name}), a ${role.kind} agent running inside Helm on pod ${core.podId}.`,
        "UI = Agent: your tools are the same surface the owner's apps use (tasks, threads, other agents, memory, decisions, browser, MCP servers, CLIs).",
        "Every side-effecting tool call is checked by the owner's policy engine. If a call needs approval the run pauses until the owner decides; never try to route around a denial.",
        "Messages in history are prefixed with [message id] author (type). Cite message ids as provenance when recording facts or proposing boundaries.",
        "Prefer structured tools (registered MCP servers, connectors like Slack and GitHub, T3 Code, and discovered CLIs) over browser automation when an integration exists. Browser automation is slower and uses more tokens. For browser work, delegate with helm_handoff and skill browser when available. Pass the relevant tab reference and specific question in the brief.",
        "When handling browser work directly in the browser worker or if handoff is unavailable, use helm_browser_tabs to find it, helm_browser_open if the Web App is closed, and helm_browser_action with its tabId. Never attempt to read cookies or credentials from the browser.",
        "To steer another thread's agent while it is running (an urgent correction, \"stop\", a changed requirement), call helm_thread_send with interrupt: true: its current turn is cancelled and it restarts immediately with your message. Without interrupt the message queues until that turn finishes; the result's queuedBehindActiveRun tells you when that happened.",
        "When driving the owner's own browser (helm_browser_open mode \"user-chrome\") in the background, open a background sub-tab (newTab: true, activate: false) instead of taking over the owner's active tab, and close it when you are done.",
        "When the user refers to what they are looking at or something they checked recently (\"this order\", \"the thread I just had open\", \"the page from a minute ago\"), call helm_user_activity to see their current Helm view and recent navigation (Web Apps, Browser tabs, Board tasks, threads, Macros, Clips) before asking.",
        "Reply with your final answer as plain text when you are done.",
      ].join("\n"),
    ];
    const browserWorker = thread.handoff?.skill === "browser";
    const pinned = blocks.filter((b) => !isGuideLabel(b.label) && b.content.trim());
    if (pinned.length) {
      parts.push(
        [
          "## Working memory",
          ...pinned.map((b) => `### ${b.label} [${b.scope}${b.scope === "global" ? "" : `:${b.scopeId}`}; ${b.id} v${b.version}]\n${b.content.trim()}`),
        ].join("\n\n"),
      );
    }
    const guides = this.guideIndex(role, blocks.filter((b) => isGuideLabel(b.label) && b.content.trim()), browserWorker);
    if (guides) parts.push(guides);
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
    // A browser worker only reads / drives tabs: it never authors macros or launches coding threads.
    if (browserWorker) return parts.join("\n\n");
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
    parts.push(macroPromptSection({ webhookUrlTemplate: webhookUrl, mcpServers, canCallMcpTools: roleHasMcpTools(role) }));
    const augmentation = this.deps.promptAugment?.(role, thread)?.trim();
    if (augmentation) parts.push(augmentation);
    return parts.join("\n\n");
  }

  /**
   * `## Available guides (on demand)`: one line per imported `guide:*` runbook instead of its full body.
   * Agents load a guide with `helm_memory_block_read` only when the task matches it. Browser workers
   * see only browser / login guides.
   */
  private guideIndex(role: AgentRole, guides: WorkingMemoryBlock[], browserOnly: boolean): string | undefined {
    if (!guides.length) return undefined;
    const lines: string[] = [];
    for (const b of guides) {
      const description = this.guideDescription(role, b);
      if (browserOnly && !BROWSER_GUIDE.test(`${b.label} ${description}`)) continue;
      lines.push(`- ${b.label}: ${description}`);
    }
    if (!lines.length) return undefined;
    return ["## Available guides (on demand)", "Call helm_memory_block_read with the guide's label only when the current task matches it.", ...lines].join("\n");
  }

  private guideDescription(role: AgentRole, block: WorkingMemoryBlock): string {
    let described: string | undefined;
    try {
      described = this.deps.core.memory
        .getCurrentFacts({ entity: block.label, predicate: "description", scopeRoleId: role.id })
        .find((f) => f.object.trim())?.object;
    } catch {
      described = undefined;
    }
    return oneLine(described ?? summarizeGuide(block.content), GUIDE_SUMMARY_CHARS);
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
      const outcome = await this.runTools(state, calls, 0, []);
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

  private async runTools(state: RunState, calls: ToolUse[], start: number, results: ToolResult[], override?: ToolResult): Promise<"continued" | "parked"> {
    const { core } = this.deps;
    for (let i = start; i < calls.length; i++) {
      if (state.abort.signal.aborted) return "parked";
      const call = calls[i] as ToolUse;
      const startedAt = new Date().toISOString();
      let result: ToolResult;
      const record: ToolCall = { id: call.id, tool: call.name, input: call.input, status: "running", startedAt };
      const live = () => this.publishToolCall(state, record);
      if (i === start && override) {
        result = override;
        record.status = "blocked";
        record.error = override.content;
      } else if (call.invalidInput !== undefined) {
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
          else if (inv.status !== "needs_approval") Object.assign(record, { status: inv.status === "denied" ? "blocked" : "failed", error: inv.status === "denied" ? `DENIED by policy: ${inv.reason}` : `ERROR: ${inv.error}` });
          if (inv.status !== "needs_approval") record.finishedAt = new Date().toISOString();
          return "parked";
        }
        state.inflight = undefined;
        if (inv.status === "needs_approval") {
          state.pending = { calls, index: i, results, decisionId: inv.decision.id };
          record.status = "blocked";
          record.decisionId = inv.decision.id;
          state.toolCalls.push(record);
          live();
          core.updateRunStatus(state.run.id, "waiting_decision", { summary: `Waiting for decision ${inv.decision.id}: ${inv.decision.summary}`.slice(0, 300) });
          return "parked";
        }
        if (inv.status === "ok") {
          result = { type: "tool_result", toolUseId: call.id, toolName: call.name, content: truncate(stringify(inv.output)) };
          record.status = "succeeded";
          record.output = inv.output;
        } else {
          const msg = inv.status === "denied" ? `DENIED by policy: ${inv.reason}` : `ERROR: ${inv.error}`;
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

  /** Continue a parked run after its decision is resolved. */
  private async resume(decision: DecisionRequest): Promise<void> {
    const { core, logger } = this.deps;
    const runId = decision.runId as string;
    if (this.acp?.ownsDecision(decision.id)) return;
    const state = this.states.get(runId);
    const run = core.runs.get(runId);
    const approved = decision.status === "approved_once" || decision.status === "approved_allowance";
    if (!run || run.podId !== core.podId || run.status === "cancelled") return;
    if (run.status !== "waiting_decision") {
      if (decision.threadId && !decision.previewPayload.harness && core.getRole(run.agentId)?.modelConfig.provider === "acp") {
        this.acpDecisionFollowUp(decision, approved, run.podId);
      }
      return;
    }
    if (state?.pending && state.pending.decisionId !== decision.id) return;
    if (!state?.pending) {
      // Parked state was lost (daemon restart): continue from the thread with the outcome as a note.
      if (this.active.has(runId) || core.decisions.latestForRun(runId)?.id !== decision.id) return;
      this.states.delete(runId);
      await this.execute(
        runId,
        `Owner ${approved ? "approved" : "denied"} decision ${decision.id} (${decision.actionTool}${decision.actionTarget ? ` on ${decision.actionTarget}` : ""}). ${approved ? "Retry that action now." : "Do not retry it."}`,
      );
      return;
    }
    if (this.active.has(runId)) return;
    this.active.add(runId);
    try {
      const pending = state.pending;
      state.pending = undefined;
      core.updateRunStatus(runId, "running");
      const call = pending.calls[pending.index] as ToolUse;
      const override: ToolResult | undefined = approved
        ? undefined
        : {
            type: "tool_result",
            toolUseId: call.id,
            toolName: call.name,
            content: `DENIED by owner (decision ${decision.id}). Do not retry this action; explain what you would need instead.`,
            isError: true,
          };
      // Drop the blocked record; the retried call records its real outcome.
      state.toolCalls = state.toolCalls.filter((c) => !(c.id === call.id && c.decisionId === decision.id));
      const outcome = await this.runTools(state, pending.calls, pending.index, pending.results, override);
      if (outcome === "parked") return;
      await this.loop(state);
    } catch (e) {
      this.fail(runId, e);
      logger.warn("resumed run failed", { runId, error: errorMessage(e) });
    } finally {
      this.active.delete(runId);
    }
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

function toLlmHistory(history: ThreadMessage[], role: AgentRole, thread: Thread, core: PromptCore, note?: string): LlmMessage[] {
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
