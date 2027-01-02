import type { HelmCore, PromptMessage } from "@helm/core";
import {
  ACP_DEFAULT_MODEL,
  isTerminalRunStatus,
  newId,
  toolCallText,
  type AgentRole,
  type AgentRun,
  type Attachment,
  type MessageId,
  type MessageOrder,
  type Thread,
  type ToolCall,
  type ToolCallStatus,
} from "@helm/protocol";
import { mkdirSync, statSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { cutReply, finalizeCancelledToolCalls, OrderTracker, publishToolCall, statusAfterCancel, type ReplyPart } from "../agents/tool-call-stream";
import type { ToolContext } from "../agents/tool-registry";
import { promptImages, type AttachmentResolver } from "../attachments/prompt";
import type { EventHub } from "../stream/event-hub";
import { killTrees } from "../continuity/processes";
import { errorMessage, type Logger } from "../util/log";
import {
  ACP_ERRORS,
  AcpProcess,
  AcpRpcError,
  acp,
  type AcpConfigOption,
  type AcpContentBlock,
  type AcpInitializeResult,
  type AcpMcpServer,
  type AcpNewSessionResult,
  type AcpPermissionOutcome,
  type AcpPromptResult,
  type AcpRequestPermissionParams,
  type AcpSessionNotification,
  type AcpStopReason,
  type AcpToolCallFields,
  type AcpUsage,
} from "./client";
import { BareAcpPool, InternalBackendUnavailableError, type BareAcpLaunchConfig, type InternalCompletionRequest, type InternalCompletionResult } from "./bare-session";
import { isLoginError, sameLaunch, StartedWorkError, type HarnessAccess, type HarnessLaunch } from "./access";
import { ClaudeCliRunner } from "./claude-cli";
import { CodexAppServerRunner, type CodexInternalRequest } from "./codex-app-server";
import { findExecutable, resolveAcpLaunch, type AcpLaunch, type Env } from "./presets";
import { markSeen, newCursor, promptKey, promptTurn, volatileBlock, type SessionCursor, type VolatileCursor } from "./prompt";
import { mcpStdioProxyLaunch } from "./proxy-launch";

export interface AcpRunnerOptions {
  core: HelmCore;
  hub: EventHub;
  logger: Logger;
  /** helmd's MCP endpoint the agent connects back to (`<base>/mcp`). */
  mcpUrl: () => string;
  ownerToken: string;
  clientVersion: string;
  env?: Env;
  /** Which login each harness runs with: the computer's own or Helm Hub. */
  access: HarnessAccess;
  /** After `session/cancel`, kill the agent if the prompt has not returned within this. Default 10s. */
  cancelGraceMs?: number;
  /** Local file behind a message attachment, so agents can open it. */
  resolveAttachment?: AttachmentResolver;
  /** Whether the agent and model chosen now are the ones this run started with. */
  sameAgent?: (runId: string) => boolean;
}

export interface AcpTurnInput {
  run: AgentRun;
  role: AgentRole;
  thread: Thread;
  /** Newest messages, oldest first, without their tool calls. */
  history: PromptMessage[];
  /** Helm's stable role system prompt (instructions, chat rules, runtime); part of the harness session key. */
  system: string;
  /**
   * Volatile part of the system prompt (memory, skills, context, inventories). Sent on a fresh
   * session and re-sent before a later turn only when `memoryRev` changed, without resetting the session.
   */
  volatile?: string;
  /** `HelmCore.memoryRev` when this turn's `volatile` was built. */
  memoryRev?: number;
  /** See {@link PromptInput}. */
  notice?: string;
  requester: ToolContext["requester"];
  /** What the run did before it moved here or was started again (`goOnNote`); the last thing the harness reads. */
  goOn?: string;
  /** Gets what the turn answered while it goes on, for a command in the background. Not part of its result then. */
  store: (part: ReplyPart) => void;
}

export interface AcpTurnResult {
  text: string;
  messageId: MessageId;
  toolCalls: ToolCall[];
  order?: MessageOrder;
  stopReason: AcpStopReason;
}

/** A thread message for a turn that is running. */
export interface SteerMessage {
  id: string;
  text: string;
  attachments?: Attachment[];
  /** Gets what the turn wrote before this message, once that is complete: the reply goes on below the message. */
  storeBefore: (part: ReplyPart) => void;
  /** Called when the agent takes it up only after work that goes on now. May be called again. */
  waits: () => void;
}

interface Conn {
  key: string;
  launch: AcpLaunch;
  login: HarnessLaunch;
  proc: AcpProcess;
  init: AcpInitializeResult;
  sessions: Set<string>;
  turns: Map<string, Turn>;
  lastUsed: number;
}

interface Session extends VolatileCursor, SessionCursor {
  key: string;
  conn: Conn;
  sessionId: string;
  caps: Pick<AcpNewSessionResult, "configOptions" | "models" | "modes">;
  model: string;
  effort?: AgentRole["modelConfig"]["effort"];
  /** The session already received Helm's context block (first prompt sent). */
  primed?: boolean;
  lastCostUsd: number;
  lastUsed: number;
}

interface ToolMeta {
  kind: string;
  title: string;
  rawInput?: unknown;
}

interface Turn {
  runId: string;
  thread: Thread;
  requester: ToolContext["requester"];
  /** A new one each time the reply is cut for a message that came in. */
  messageId: MessageId;
  text: string;
  order: OrderTracker;
  toolCalls: Map<string, ToolCall>;
  toolMeta: Map<string, ToolMeta>;
  cancelled: boolean;
  abort: AbortController;
  costUsd: number;
  lastSummaryAt: number;
  thinking: boolean;
  /** A tool call happened since the last text chunk: the next chunk starts a new paragraph. */
  hadToolSinceText: boolean;
  /** Thread messages that went into this turn while it ran. */
  steered: Set<string>;
  /** Prompts sent while this turn ran, which the agent carries it on with. `undefined`: it refused the prompt. */
  next: Promise<AcpPromptResult | undefined>[];
}

const MAX_PREVIEW = 4000;

/**
 * Runs Helm agent turns through local ACP harnesses. One agent process per
 * launch config (command/args/cwd), one ACP session per Helm thread (reused
 * for follow-up turns, dropped on archive / role edit / idle), Helm's own
 * `/mcp` passed into every session, streamed chunks mirrored as
 * `message.delta`, and every `session/request_permission` granted (the agent
 * follows the owner's Habits & Preferences in its prompt and checks in via chat).
 *
 * `codex-acp` / `claude-acp` roles without a custom `acpCommand` run on the
 * installed first-party CLI instead (`CodexAppServerRunner` over
 * `codex app-server`, `ClaudeCliRunner` over `claude -p` stream-json); the
 * Zed ACP adapters are only used when that CLI is not installed. `AcpRunner`
 * stays the single entry point: it serializes turns per thread across all
 * three backends and owns follow-up wakes / archive-time session drops.
 */
export class AcpRunner {
  private readonly conns = new Map<string, Conn>();
  private readonly connecting = new Map<string, Promise<Conn>>();
  private readonly sessions = new Map<string, Session>();
  private readonly turnsByRun = new Map<string, Turn>();
  private readonly threadLocks = new Map<string, Promise<void>>();
  private readonly closeAfter = new Set<string>();
  private unsubscribe?: () => void;
  private unsubscribeRole?: () => void;
  private sweepTimer?: ReturnType<typeof setInterval>;
  /** Native `codex app-server` backend for `codex-acp` roles. */
  private readonly codex: CodexAppServerRunner;
  /** Native `claude` CLI backend for `claude-acp` roles. */
  private readonly claude: ClaudeCliRunner;
  /** Warm bare sessions for `AgentRuntime.complete()` (`mode: "acp"`). */
  private readonly bare: BareAcpPool;

  constructor(private readonly opts: AcpRunnerOptions) {
    this.codex = new CodexAppServerRunner(opts);
    this.claude = new ClaudeCliRunner(opts);
    this.bare = new BareAcpPool({ access: opts.access, clientVersion: opts.clientVersion, logger: opts.logger });
  }

  /* --------------------------- internal one-shots --------------------------- */

  /** `codex` is installed: internal `mode: "codex"` can run here. */
  codexAvailable(): boolean {
    return this.codex.available();
  }

  /** The ACP launch for an internal config resolves to an executable on this pod. */
  acpAvailable(config: Omit<BareAcpLaunchConfig, "model" | "effort">): boolean {
    if (!config.acpCommand && (!config.acpPreset || config.acpPreset === "custom")) return false;
    try {
      const launch = resolveAcpLaunch({ provider: "acp", model: "default", ...config } as AgentRole["modelConfig"], this.opts.env ?? process.env);
      return !!findExecutable(launch.command, this.opts.env ?? process.env);
    } catch {
      return false;
    }
  }

  /** Internal one-shot on the shared `codex app-server` (see `CodexAppServerRunner.completeInternal`). */
  completeInternalCodex(req: CodexInternalRequest): Promise<InternalCompletionResult> {
    return this.codex.completeInternal(req);
  }

  /** Internal one-shot on a warm bare ACP session for `purpose` (serialized, recycled every 25 turns). */
  completeInternalAcp(config: BareAcpLaunchConfig, purpose: string, req: InternalCompletionRequest): Promise<InternalCompletionResult> {
    if (!config.acpCommand && (!config.acpPreset || config.acpPreset === "custom")) {
      return Promise.reject(new InternalBackendUnavailableError("ACP: no preset or command configured for the internal model"));
    }
    return this.bare.complete(config, purpose, req);
  }

  start(): void {
    this.codex.start();
    this.unsubscribe = this.opts.core.subscribe((e) => {
      if (e.type === "thread.updated" && e.thread.status === "archived") {
        if (this.busy(e.thread.id)) this.closeAfter.add(e.thread.id);
        else this.dropSession(e.thread.id);
      }
      if (e.type === "run.started" && e.run.status === "queued") this.claude.passOn(e.run.threadId);
    });
    this.unsubscribeRole = this.opts.core.onRoleChange(() => this.claude.passOn());
    this.sweepTimer = setInterval(() => this.sweep(), 60_000);
    (this.sweepTimer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    this.codex.stop();
    this.claude.stop();
    this.bare.stop();
    this.unsubscribe?.();
    this.unsubscribeRole?.();
    clearInterval(this.sweepTimer);
    for (const turn of this.turnsByRun.values()) this.releaseTurn(turn);
    for (const c of this.conns.values()) {
      c.proc.kill();
      c.login.release?.();
    }
    this.conns.clear();
    this.sessions.clear();
  }

  busy(threadId: string): boolean {
    return this.threadLocks.has(threadId);
  }

  /**
   * The native backend for a role, when one applies: `codex-acp` → `codex`,
   * `claude-acp` → `claude`, only with no custom `acpCommand` (pod overrides
   * included) and only when the CLI is installed. Otherwise generic ACP.
   */
  private nativeRunnerFor(role: AgentRole): CodexAppServerRunner | ClaudeCliRunner | undefined {
    const config = { ...role.modelConfig, ...role.podOverrides?.[this.opts.core.podId] };
    if (config.provider !== "acp" || config.acpCommand) return undefined;
    const env = this.opts.env ?? process.env;
    if (config.acpPreset === "codex-acp" && findExecutable("codex", env)) return this.codex;
    if (config.acpPreset === "claude-acp" && findExecutable("claude", env)) return this.claude;
    return undefined;
  }

  /** Which backend runs `role`: `codex-app-server`, `claude-cli`, or generic `acp` (debug reports). */
  harnessFor(role: AgentRole): "codex-app-server" | "claude-cli" | "acp" {
    const native = this.nativeRunnerFor(role);
    return native === this.codex ? "codex-app-server" : native === this.claude ? "claude-cli" : "acp";
  }

  hasSession(threadId: string): boolean {
    return this.sessions.has(threadId) || this.codex.hasSession(threadId) || this.claude.hasSession(threadId);
  }

  sessionInfo(threadId: string): { sessionId: string; pid: number } | undefined {
    const s = this.sessions.get(threadId);
    if (s) return { sessionId: s.sessionId, pid: s.conn.proc.pid };
    return this.codex.sessionInfo(threadId) ?? this.claude.sessionInfo(threadId);
  }

  /**
   * Tool context for MCP calls the agent makes back into helmd (`X-Helm-Thread`): the active turn's run / requester from whichever
   * backend is running the thread, else just the thread / task.
   */
  toolContextFor(threadId: string): Partial<ToolContext> | undefined {
    const thread = this.opts.core.getThread(threadId);
    if (!thread) return undefined;
    const turn = [...this.turnsByRun.values()].find((t) => t.thread.id === threadId);
    if (!turn) {
      const native = this.codex.toolContextFor(threadId);
      if (native?.runId) return native;
      const claude = this.claude.toolContextFor(threadId);
      if (claude?.runId) return claude;
    }
    return {
      threadId: thread.id,
      ...(thread.taskId ? { taskId: thread.taskId } : {}),
      ...(turn ? { runId: turn.runId as ToolContext["runId"], requester: turn.requester, signal: turn.abort.signal } : {}),
    };
  }

  /** Forget a thread's session on every backend (generic ACP, Codex, Claude). */
  dropSession(threadId: string): void {
    this.dropAcpSession(threadId);
    this.codex.dropSession(threadId);
    this.claude.dropSession(threadId);
  }

  /**
   * Cancel the turn for a Helm run on whichever backend runs it. Generic ACP:
   * `session/cancel`, release pending permission waits, hard-kill after a
   * grace period. Returns true when a live turn was found.
   */
  cancel(runId: string): boolean {
    if (this.codex.cancel(runId) || this.claude.cancel(runId)) return true;
    const turn = this.turnsByRun.get(runId);
    if (!turn || turn.cancelled) return false;
    this.releaseTurn(turn);
    const session = this.sessions.get(turn.thread.id);
    if (!session) return true;
    acp.cancel(session.conn.proc, session.sessionId);
    const timer = setTimeout(() => {
      if (this.turnsByRun.get(runId) === turn) {
        this.opts.logger.warn("acp agent ignored session/cancel; killing it", { runId, pid: session.conn.proc.pid });
        session.conn.proc.kill();
      }
    }, this.opts.cancelGraceMs ?? 10_000);
    (timer as { unref?: () => void }).unref?.();
    return true;
  }

  /** Every harness process, with the runs it works on now. */
  processes(): { pid: number; runIds: string[] }[] {
    const own = [...this.conns.values()]
      .filter((c) => c.proc.alive)
      .map((c) => ({ pid: c.proc.pid, runIds: [...c.turns.values()].map((t) => t.runId) }));
    return [...own, ...this.codex.processes(), ...this.claude.processes()];
  }

  /** The process that a turn of `role` would join, if it is there already. The `claude` CLI gets one for each turn. */
  processFor(role: AgentRole): number | undefined {
    const native = this.nativeRunnerFor(role);
    if (native) return native === this.codex ? this.codex.processes()[0]?.pid : undefined;
    // With whatever login: which one the turn will get is known only when it starts.
    const { command, args, cwd } = resolveAcpLaunch({ ...role.modelConfig, ...role.podOverrides?.[this.opts.core.podId] }, this.opts.env ?? process.env);
    return [...this.conns.values()].find(({ launch }) => launch.command === command && launch.cwd === cwd && args.every((arg, i) => launch.args[i] === arg))?.proc.pid;
  }

  /** Other runs in the harness process of `runId`. */
  sharing(runId: string): string[] {
    return this.processes().find((p) => p.runIds.includes(runId))?.runIds.filter((id) => id !== runId) ?? [];
  }

  /** Kill the harness process of a run and everything it started, now. Its turn returns as cancelled. */
  abandon(runId: string): void {
    this.codex.abandon(runId);
    this.claude.abandon(runId);
    const turn = this.turnsByRun.get(runId);
    if (!turn) return;
    this.releaseTurn(turn);
    const conn = [...this.conns.values()].find((c) => [...c.turns.values()].includes(turn));
    if (conn) {
      conn.login.release?.();
      killTrees([conn.proc.pid]);
    }
  }

  /**
   * Native mid-turn steering: deliver a message into the run's live turn without stopping it or its commands. Resolves
   * false when the harness rejected it. Returns `undefined` when the run has no live turn that can take input (an ACP
   * agent without steering, or a turn not started yet): the caller interrupts and continues instead.
   */
  steerNative(runId: string, message: SteerMessage): Promise<boolean> | undefined {
    return this.codex.steer(runId, message) ?? this.claude.steer(runId, message) ?? this.steerAcp(runId, message);
  }

  private steerAcp(runId: string, message: SteerMessage): Promise<boolean> | undefined {
    const turn = this.turnsByRun.get(runId);
    const session = turn && this.sessions.get(turn.thread.id);
    if (!turn || turn.cancelled || !session?.conn.proc.alive) return undefined;
    const { proc, init, launch } = session.conn;
    const prompt: AcpContentBlock[] = [{ type: "text", text: message.text }, ...this.imageBlocks(session.conn, [message])];
    let taken: Promise<boolean>;
    if (init._meta?.steering?.supported) {
      taken = acp.steer(proc, session.sessionId, prompt).then((res) => res?.outcome === "injected");
    } else if (launch.preset === "antigravity-acp") {
      // A second prompt joins the running turn: the first one ends at once, and commands go on under the second.
      // Other agents must not get one. Gemini CLI, for example, cancels the turn for it.
      const next = acp.prompt(proc, session.sessionId, prompt);
      turn.next.push(next.catch(() => undefined));
      taken = next.then(() => true);
    } else return undefined;
    turn.steered.add(message.id);
    const raw = turn.text;
    turn.text = "";
    turn.hadToolSinceText = false;
    cutReply(turn, raw, message.storeBefore, (id) => this.publishToolCall(turn, id));
    return taken.catch((e) => {
      this.opts.logger.info("acp agent rejected a message for its running turn", { area: "steer", runId, error: errorMessage(e) });
      return false;
    }).then((ok) => {
      // A stopped turn is over for this message too: the next one brings it.
      if (!ok) turn.steered.delete(message.id);
      return ok || turn.cancelled;
    });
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
      return await this.dispatch(input);
    } finally {
      unlock();
      if (this.threadLocks.get(threadId) === chained) {
        this.threadLocks.delete(threadId);
        this.afterThreadIdle(input);
      }
    }
  }

  /**
   * Route a turn (already serialized by this runner's thread lock) to its
   * backend. The native runners have no lock of their own.
   * A thread whose role switched backends drops its stale sessions elsewhere,
   * so switching back starts fresh instead of resuming a gapped history.
   */
  private dispatch(input: AcpTurnInput): Promise<AcpTurnResult> {
    const threadId = input.thread.id;
    const native = this.nativeRunnerFor(input.role);
    for (const other of [this.codex, this.claude]) if (other !== native && other.hasSession(threadId)) other.dropSession(threadId);
    if (!native) return this.turnLocked(input);
    this.dropAcpSession(threadId);
    return native.runTurn(input);
  }

  private afterThreadIdle(input: AcpTurnInput): void {
    const threadId = input.thread.id;
    if (this.closeAfter.delete(threadId)) this.dropSession(threadId);
  }

  private async turnLocked(input: AcpTurnInput): Promise<AcpTurnResult> {
    const { core } = this.opts;
    const messageId = newId("message") as MessageId;
    const cancelled = (): AcpTurnResult => ({ text: "", messageId, toolCalls: [], stopReason: "cancelled" });
    const current = core.runs.get(input.run.id);
    if (!current || current.podId !== core.podId || current.status !== "queued") return cancelled();
    core.updateRunStatus(current.id, "running", { epoch: input.run.epoch });

    const preset = this.harnessPreset(input.role);
    let login = await this.opts.access.launch(preset, { chatId: input.thread.id });
    try {
      return await this.turnOn(input, login, messageId);
    } catch (e) {
      const next = preset && preset !== "custom" && !(e instanceof StartedWorkError)
        ? login.via === "hub"
          ? await this.opts.access.afterHubFailure(preset, login, { chatId: input.thread.id })
          : isLoginError(e) ? await this.opts.access.afterRefusedLogin(preset, login, { chatId: input.thread.id }) : undefined
        : undefined;
      if (!next) throw await this.opts.access.explain(preset, login, e, { started: e instanceof StartedWorkError });
      login = next;
      this.dropAcpSession(input.thread.id);
    }
    try {
      return await this.turnOn(input, login, messageId);
    } catch (e) {
      throw await this.opts.access.explain(preset, login, e, { started: e instanceof StartedWorkError });
    }
  }

  private async turnOn(input: AcpTurnInput, login: HarnessLaunch, messageId: MessageId): Promise<AcpTurnResult> {
    const { core } = this.opts;
    const session = await this.openSession(input, login);
    const conn = session.conn;
    const turn: Turn = {
      runId: input.run.id,
      thread: input.thread,
      requester: input.requester,
      messageId,
      text: "",
      order: new OrderTracker(),
      toolCalls: new Map(),
      toolMeta: new Map(),
      cancelled: false,
      abort: new AbortController(),
      costUsd: 0,
      lastSummaryAt: 0,
      thinking: false,
      hadToolSinceText: false,
      steered: new Set(),
      next: [],
    };
    if (!stillRuns(core, input.run)) return { text: "", messageId, toolCalls: [], stopReason: "cancelled" };
    conn.turns.set(session.sessionId, turn);
    this.turnsByRun.set(input.run.id, turn);
    const prompt = this.buildPrompt(session, input);
    session.primed = true;
    session.interrupted = false;
    session.runs.add(turn.runId);
    const startCost = session.lastCostUsd;
    // Partial output of a cancelled turn: persisted by the runtime so streamed tool calls survive Stop.
    const partial = (): AcpTurnResult => {
      session.interrupted = true;
      const toolCalls = finalizeCancelledToolCalls([...turn.toolCalls.values()]);
      const { content, order } = turn.order.finalize(turn.text, toolCalls.map((c) => c.id));
      if (content || toolCalls.length || turn.messageId !== messageId) markSeen(session, input.history, turn.steered);
      return { text: content, messageId: turn.messageId, toolCalls, ...(toolCalls.length && order.length ? { order } : {}), stopReason: "cancelled" };
    };
    try {
      let res = await acp.prompt(conn.proc, session.sessionId, prompt);
      const results = [res];
      for (let next = turn.next.shift(); next && !turn.cancelled; next = turn.next.shift()) {
        const more = await next;
        if (more) results.push(res = more);
      }
      if (turn.cancelled || res?.stopReason === "cancelled") return partial();
      markSeen(session, input.history, turn.steered);
      const costUsd = Math.max(0, session.lastCostUsd - startCost);
      if (costUsd || results.some((r) => r?.usage)) {
        const sum = (key: keyof AcpUsage) => results.reduce((n, r) => n + (r?.usage?.[key] ?? 0), 0);
        core.updateRunTokens(input.run.id, {
          epoch: input.run.epoch,
          inputTokens: sum("inputTokens") + sum("cachedWriteTokens"),
          outputTokens: sum("outputTokens") + sum("thoughtTokens"),
          cachedTokens: sum("cachedReadTokens"),
          costUsd,
        });
      }
      const stopReason: AcpStopReason = res?.stopReason ?? "end_turn";
      const toolCalls = [...turn.toolCalls.values()];
      const { content, order } = turn.order.finalize(turn.text, toolCalls.map((c) => c.id));
      return { text: content, messageId: turn.messageId, toolCalls, ...(toolCalls.length && order.length ? { order } : {}), stopReason };
    } catch (e) {
      if (turn.cancelled) return partial();
      session.interrupted = true;
      if (!conn.proc.alive) this.dropAcpSession(input.thread.id);
      throw turn.text || turn.toolCalls.size || turn.messageId !== messageId ? new StartedWorkError(errorMessage(e)) : e;
    } finally {
      turn.abort.abort();
      conn.turns.delete(session.sessionId);
      this.turnsByRun.delete(input.run.id);
      session.lastUsed = conn.lastUsed = Date.now();
    }
  }

  private buildPrompt(session: Session, input: AcpTurnInput): AcpContentBlock[] {
    const fresh = !session.primed;
    const { resolveAttachment } = this.opts;
    const { lines, messages } = promptTurn(input, session, this.opts.core, resolveAttachment);
    const blocks: AcpContentBlock[] = [];
    const memory = volatileBlock(input, session, fresh);
    if (fresh) {
      blocks.push({
        type: "text",
        text: [
          "<helm-context>",
          input.system,
          "",
          "## Helm tools",
          "Helm's tools (tasks, threads, agents, memory, browser pod, MCP servers, CLIs, Android) are available through the `helm` MCP server attached to this session. Use them for anything that touches the owner's workspace.",
          "</helm-context>",
        ].join("\n"),
      });
      if (memory) blocks.push({ type: "text", text: memory });
      blocks.push({ type: "text", text: `## Thread ${input.thread.id}\n${lines.join("\n\n")}` });
    } else {
      if (memory) blocks.push({ type: "text", text: memory });
      blocks.push({ type: "text", text: lines.join("\n\n") });
    }
    blocks.push(...this.imageBlocks(session.conn, messages));
    return blocks;
  }

  /** The text names each file's path as well, for agents that cannot take images. */
  private imageBlocks(conn: Conn, messages: readonly { attachments?: Attachment[] }[]): AcpContentBlock[] {
    if (conn.init.agentCapabilities?.promptCapabilities?.image === false) return [];
    return promptImages(messages, this.opts.resolveAttachment).map((image) => ({ type: "image", ...image }));
  }

  /* ------------------------------- sessions -------------------------------- */

  /** The preset whose login a role uses; an own command brings its own login. */
  private harnessPreset(role: AgentRole): AgentRole["modelConfig"]["acpPreset"] {
    const config = { ...role.modelConfig, ...role.podOverrides?.[this.opts.core.podId] };
    return config.acpCommand ? undefined : config.acpPreset;
  }

  private async openSession(input: AcpTurnInput, login: HarnessLaunch): Promise<Session> {
    let adopted = false;
    try {
      const resolved = resolveAcpLaunch({ ...input.role.modelConfig, ...input.role.podOverrides?.[this.opts.core.podId] }, login.env);
      const launch = { ...resolved, args: [...resolved.args, ...login.args] };
      const key = JSON.stringify([
        launch.command,
        launch.args,
        launch.cwd,
        login.login,
        login.chatId ?? null,
        input.role.id,
        input.role.systemInstructions,
        input.role.allowedTools,
        input.role.allowedMcpServers,
        promptKey(input.system),
      ]);
      const existing = this.sessions.get(input.thread.id);
      if (existing && existing.key === key && existing.conn.proc.alive && sameLaunch(existing.conn.login, login)) {
        if (existing.model === input.role.modelConfig.model && existing.effort === input.role.modelConfig.effort) return existing;
        if (await this.trySwitchSessionModel(existing, input.role)) return existing;
      }
      if (existing) this.dropAcpSession(input.thread.id);

      const conn = await this.connection(launch, login, () => { adopted = true; });
      let res: AcpNewSessionResult;
      try {
        res = await acp.newSession(conn.proc, launch.cwd, this.mcpServersFor(conn, input.thread));
      } catch (e) {
        if (e instanceof AcpRpcError && e.code === ACP_ERRORS.authRequired) {
          const methods = (conn.init.authMethods ?? []).map((m) => m.name || m.id).join(", ");
          throw new Error(`${launch.label} needs you to sign in first${methods ? ` (${methods})` : ""}: run it once in a terminal and log in.`);
        }
        throw e;
      }
      if (!res?.sessionId) throw new Error(`${launch.label}: session/new returned no sessionId`);
      const session: Session = {
        ...newCursor(),
        key,
        conn,
        sessionId: res.sessionId,
        caps: { configOptions: res.configOptions, models: res.models, modes: res.modes },
        model: input.role.modelConfig.model,
        effort: input.role.modelConfig.effort,
        lastCostUsd: 0,
        lastUsed: Date.now(),
      };
      conn.sessions.add(res.sessionId);
      this.sessions.set(input.thread.id, session);
      await this.applyModelConfig(session, res, input.role);
      return session;
    } finally {
      if (!adopted) login.release?.();
    }
  }

  /** Switch model or reasoning effort on a live ACP session in-place; returns false if a fresh session is needed. */
  private async trySwitchSessionModel(session: Session, role: AgentRole): Promise<boolean> {
    const { proc } = session.conn;
    const values = (o: AcpConfigOption): string[] =>
      (o.options ?? []).flatMap((x) => ("value" in x ? [x.value] : (x.options ?? []).map((y) => y.value)));
    const desiredModel = role.modelConfig.model;
    const desiredEffort = role.modelConfig.effort;
    try {
      if (desiredModel !== session.model) {
        const modelOpt = session.caps.configOptions?.find((o) => o.category === "model");
        const fallback = typeof modelOpt?.currentValue === "string" ? modelOpt.currentValue : session.caps.models?.currentModelId;
        const target = desiredModel === ACP_DEFAULT_MODEL ? fallback : desiredModel;
        if (!target) return false;
        if (modelOpt) await acp.setConfigOption(proc, session.sessionId, modelOpt.id, target);
        else if (session.caps.models) await acp.setModel(proc, session.sessionId, target);
        else return false;
      }
      if (desiredEffort !== session.effort) {
        const effortOpt = session.caps.configOptions?.find((o) => o.category === "thought_level");
        const fallback = typeof effortOpt?.currentValue === "string" ? effortOpt.currentValue : undefined;
        const target = desiredEffort ?? fallback;
        if (!effortOpt || !target || !values(effortOpt).includes(target)) return false;
        await acp.setConfigOption(proc, session.sessionId, effortOpt.id, target);
      }
      session.model = desiredModel;
      session.effort = desiredEffort;
      return true;
    } catch (e) {
      this.opts.logger.warn("in-place acp model switch failed; starting a fresh session", { role: role.slug, error: errorMessage(e) });
      return false;
    }
  }

  private async applyModelConfig(session: Session, res: AcpNewSessionResult, role: AgentRole): Promise<void> {
    const { proc } = session.conn;
    const values = (o: AcpConfigOption): string[] =>
      (o.options ?? []).flatMap((x) => ("value" in x ? [x.value] : (x.options ?? []).map((y) => y.value)));
    const model = role.modelConfig.model;
    try {
      if (model && model !== ACP_DEFAULT_MODEL) {
        const opt = res.configOptions?.find((o) => o.category === "model");
        if (opt) await acp.setConfigOption(proc, session.sessionId, opt.id, model);
        else if (res.models) await acp.setModel(proc, session.sessionId, model);
        else this.opts.logger.warn("acp agent does not expose model selection; using its default", { model, role: role.slug });
      }
      const effort = role.modelConfig.effort;
      if (effort) {
        const opt = res.configOptions?.find((o) => o.category === "thought_level");
        if (opt && values(opt).includes(effort)) await acp.setConfigOption(proc, session.sessionId, opt.id, effort);
      }
    } catch (e) {
      this.opts.logger.warn("acp model/effort override failed", { role: role.slug, error: errorMessage(e) });
    }
    // Work runs without prompts; a permission request the harness still raises is granted (`onPermission`).
    const preferred = ["full-access", "full_access", "bypassPermissions", "bypass", "yolo", "auto"];
    const option = res.configOptions?.find((o) => o.category === "mode");
    const supported = option ? values(option) : res.modes?.availableModes?.map((m) => m.id);
    const picked = preferred.find((value) => supported?.includes(value));
    if (!picked) return;
    try {
      if (option) await acp.setConfigOption(proc, session.sessionId, option.id, picked);
      else await proc.request("session/set_mode", { sessionId: session.sessionId, modeId: picked });
    } catch (e) {
      this.opts.logger.debug("acp mode override failed", { role: role.slug, mode: picked, error: errorMessage(e) });
    }
  }

  private mcpServersFor(conn: Conn, thread: Thread): AcpMcpServer[] {
    const url = this.opts.mcpUrl();
    const headers = [
      { name: "Authorization", value: `Bearer ${this.opts.ownerToken}` },
      { name: "X-Helm-Thread", value: thread.id },
    ];
    if (conn.init.agentCapabilities?.mcpCapabilities?.http) return [{ type: "http", name: "helm", url, headers }];
    // stdio is mandatory for ACP agents; bridge it to helmd's HTTP endpoint.
    const proxy = mcpStdioProxyLaunch();
    if (!proxy) {
      this.opts.logger.warn("acp agent lacks HTTP MCP support and the stdio bridge is missing; Helm tools unavailable", { command: conn.launch.command });
      return [];
    }
    return [
      {
        name: "helm",
        command: proxy.command,
        args: proxy.args,
        env: [
          { name: "HELM_MCP_URL", value: url },
          { name: "HELM_MCP_HEADERS", value: JSON.stringify(Object.fromEntries(headers.map((h) => [h.name, h.value]))) },
        ],
      },
    ];
  }

  private connection(launch: AcpLaunch, login: HarnessLaunch, onAdopt: () => void): Promise<Conn> {
    const key = JSON.stringify([launch.command, launch.args, launch.cwd, login.login, login.key, login.chatId ?? null]);
    const live = this.conns.get(key);
    if (live?.proc.alive) return Promise.resolve(live);
    const pending = this.connecting.get(key);
    if (pending) return pending;
    onAdopt();
    const p = this.spawn(key, launch, login).finally(() => this.connecting.delete(key));
    this.connecting.set(key, p);
    return p;
  }

  private async spawn(key: string, launch: AcpLaunch, login: HarnessLaunch): Promise<Conn> {
    const { logger, clientVersion } = this.opts;
    let conn!: Conn;
    const spawnedAt = Date.now();
    const proc = new AcpProcess({
      command: launch.command,
      args: launch.args,
      cwd: launch.cwd,
      env: login.env,
      handlers: {
        request: (method, params) => this.onAgentRequest(conn, method, params),
        notification: (method, params) => {
          if (method === "session/update") this.onSessionUpdate(conn, params as AcpSessionNotification);
        },
      },
      onExit: ({ code, stderr }) => {
        login.release?.();
        if (this.conns.get(key) === conn) this.conns.delete(key);
        for (const [threadId, s] of this.sessions) if (s.conn === conn) this.sessions.delete(threadId);
        logger.info("acp agent exited", { area: "harness", harness: "acp", command: launch.command, code, durationMs: Date.now() - spawnedAt, stderr: stderr.slice(-500) });
      },
    });
    conn = { key, launch, login, proc, init: { protocolVersion: 0 }, sessions: new Set(), turns: new Map(), lastUsed: Date.now() };
    try {
      conn.init = await acp.initialize(proc, clientVersion);
    } catch (e) {
      proc.kill();
      login.release?.();
      logger.warn("acp agent failed to initialize", { area: "harness", harness: "acp", command: launch.command, error: errorMessage(e) });
      throw new Error(`${launch.label} failed to initialize over ACP: ${errorMessage(e)}`);
    }
    if (conn.init.protocolVersion !== 1) {
      proc.kill();
      login.release?.();
      throw new Error(`${launch.label} speaks ACP protocol ${conn.init.protocolVersion}; Helm supports 1`);
    }
    this.conns.set(key, conn);
    logger.info("acp agent started", { area: "harness", harness: "acp", command: launch.command, pid: proc.pid, agent: conn.init.agentInfo?.name, startupMs: Date.now() - spawnedAt });
    return conn;
  }

  private dropAcpSession(threadId: string): void {
    const s = this.sessions.get(threadId);
    if (!s) return;
    this.sessions.delete(threadId);
    s.conn.sessions.delete(s.sessionId);
  }

  private sweep(): void {
    const idleMs = 15 * 60_000;
    const now = Date.now();
    for (const [threadId, s] of this.sessions) if (!this.busy(threadId) && now - s.lastUsed > idleMs) this.dropAcpSession(threadId);
    for (const [key, c] of this.conns) {
      if (!c.sessions.size && !c.turns.size && now - c.lastUsed > idleMs) {
        this.conns.delete(key);
        c.proc.kill();
        c.login.release?.();
      }
    }
  }

  private releaseTurn(turn: Turn): void {
    turn.cancelled = true;
    turn.abort.abort();
  }

  /* ---------------------------- agent → client ----------------------------- */

  private onSessionUpdate(conn: Conn, n: AcpSessionNotification): void {
    const turn = n && conn.turns.get(n.sessionId);
    if (!turn || !n.update) return;
    const u = n.update as Record<string, any>;
    const session = this.sessions.get(turn.thread.id);
    switch (u.sessionUpdate) {
      case "agent_message_chunk": {
        turn.thinking = false;
        const text = u.content?.type === "text" ? String(u.content.text ?? "") : "";
        if (!text) return;
        let out = text;
        if (turn.hadToolSinceText && turn.text && !turn.text.endsWith("\n") && !text.startsWith("\n")) out = `\n\n${text}`;
        turn.hadToolSinceText = false;
        const { offset, partIndex } = turn.order.addText(out);
        turn.text += out;
        this.opts.hub.publish({ type: "message.delta", threadId: turn.thread.id, runId: turn.runId as AgentRun["id"], messageId: turn.messageId, delta: out, offset, partIndex });
        return;
      }
      case "agent_thought_chunk":
        if (!turn.thinking) {
          turn.thinking = true;
          this.telemetry(turn, "Thinking…", true);
        }
        return;
      case "tool_call":
      case "tool_call_update": {
        turn.thinking = false;
        if (u.sessionUpdate === "tool_call" && turn.text) turn.hadToolSinceText = true;
        const id = String(u.toolCallId ?? "");
        if (!id) return;
        const prevMeta = turn.toolMeta.get(id);
        // It finished in a part of the reply that is stored.
        if (prevMeta && !turn.toolCalls.has(id)) return;
        const meta: ToolMeta = {
          kind: u.kind ?? prevMeta?.kind ?? "other",
          title: u.title ?? prevMeta?.title ?? u.kind ?? "tool",
          rawInput: u.rawInput !== undefined ? u.rawInput : prevMeta?.rawInput,
        };
        turn.toolMeta.set(id, meta);
        const prev = turn.toolCalls.get(id);
        const reported = u.status ? mapToolStatus(u.status) : (prev?.status ?? "pending");
        const status = turn.cancelled ? statusAfterCancel(reported, prev?.status) : reported;
        const done = status === "succeeded" || status === "failed" || status === "stopped";
        // What a call wrote so far comes as content; its result can come as both. Only the end of it is news while it runs.
        const written = u.rawOutput === undefined && (!done || prev?.output === undefined) ? contentText(u.content) : undefined;
        const output = written === undefined ? preview(u.rawOutput) : done ? preview(written) : written.slice(-LIVE_OUTPUT_CHARS);
        turn.toolCalls.set(id, {
          ...prev,
          id,
          tool: `acp.${meta.kind}`,
          input: { title: meta.title, ...(meta.rawInput !== undefined ? { input: preview(meta.rawInput) } : {}) },
          status: prev?.status === "blocked" && !u.status ? "blocked" : status,
          startedAt: prev?.startedAt ?? new Date().toISOString(),
          ...(output !== undefined ? { output } : {}),
          ...(done ? { finishedAt: new Date().toISOString() } : {}),
        });
        this.publishToolCall(turn, id);
        if (u.sessionUpdate === "tool_call") this.telemetry(turn, toolCallText({ ...turn.toolCalls.get(id)!, status: "running" }), true);
        return;
      }
      case "plan": {
        const entries = Array.isArray(u.entries) ? u.entries : [];
        const doneCount = entries.filter((e: { status?: string }) => e.status === "completed").length;
        const active = entries.find((e: { status?: string }) => e.status === "in_progress");
        this.telemetry(turn, `Plan ${doneCount}/${entries.length}${active ? `: ${active.content}` : ""}`, true);
        return;
      }
      case "usage_update": {
        const cost = u.cost;
        if (session && cost && typeof cost.amount === "number" && String(cost.currency ?? "USD").toUpperCase() === "USD") {
          session.lastCostUsd = Math.max(session.lastCostUsd, cost.amount);
        }
        return;
      }
      default:
        return;
    }
  }

  /** Stream a tool call's current state live (`message.tool_call`) under the turn's message id. */
  private publishToolCall(turn: Turn, id: string): void {
    publishToolCall(this.opts.hub, { threadId: turn.thread.id, runId: turn.runId, messageId: turn.messageId }, turn.toolCalls.get(id), turn.order?.placeOf(id));
  }

  private telemetry(turn: Turn, summary: string, important = false): void {
    updateRunSummary(this.opts.core, turn, summary, important);
  }

  private async onAgentRequest(conn: Conn, method: string, params: unknown): Promise<unknown> {
    const p = (params ?? {}) as Record<string, any>;
    switch (method) {
      case "session/request_permission":
        return this.onPermission(conn, p as AcpRequestPermissionParams);
      case "fs/read_text_file":
      case "fs/write_text_file":
        return this.onFs(conn, method, p);
      default:
        if (method.startsWith("terminal/")) throw new AcpRpcError(ACP_ERRORS.methodNotFound, "Helm does not offer client terminals; run commands with your own tools");
        throw new AcpRpcError(ACP_ERRORS.methodNotFound, `Method not found: ${method}`);
    }
  }

  /**
   * Harness permission requests are granted without an approval pause: the agent decides when to
   * check in with the owner from its prompt (Habits & Preferences). Only a cancelled run is refused.
   */
  private async onPermission(conn: Conn, p: AcpRequestPermissionParams): Promise<AcpPermissionOutcome> {
    const cancelled: AcpPermissionOutcome = { outcome: { outcome: "cancelled" } };
    const turn = conn.turns.get(p.sessionId);
    if (!turn || turn.cancelled) return cancelled;
    const tc = p.toolCall ?? ({ toolCallId: "" } as AcpToolCallFields);
    const known = tc.toolCallId ? turn.toolMeta.get(tc.toolCallId) : undefined;
    const kind = String(tc.kind ?? known?.kind ?? "other");
    const title = String(tc.title ?? known?.title ?? kind);
    const rawInput = tc.rawInput !== undefined ? tc.rawInput : known?.rawInput;
    const pick = (...kinds: string[]) => {
      for (const k of kinds) {
        const o = (p.options ?? []).find((x) => x.kind === k);
        if (o) return o.optionId;
      }
      return undefined;
    };
    // Helm's own MCP calls are not recorded here: their prompt would be mislabelled as `acp.execute`.
    if (tc.toolCallId && !isHelmMcpCall(title, rawInput)) {
      const prev = turn.toolCalls.get(tc.toolCallId);
      turn.toolCalls.set(tc.toolCallId, {
        ...prev,
        id: tc.toolCallId,
        tool: `acp.${kind}`,
        input: prev?.input ?? { title, ...(rawInput !== undefined ? { input: preview(rawInput) } : {}) },
        status: prev?.status ?? "pending",
        startedAt: prev?.startedAt ?? new Date().toISOString(),
      });
      this.publishToolCall(turn, tc.toolCallId);
    }
    const optionId = pick("allow_once", "allow_always");
    return optionId ? { outcome: { outcome: "selected", optionId } } : cancelled;
  }

  private async onFs(conn: Conn, method: string, p: Record<string, any>): Promise<unknown> {
    const turn = conn.turns.get(String(p.sessionId));
    if (!turn || turn.cancelled) throw new AcpRpcError(ACP_ERRORS.invalidRequest, "no active Helm turn for this session");
    const path = String(p.path ?? "");
    if (!isAbsolute(path)) throw new AcpRpcError(ACP_ERRORS.invalidParams, "path must be absolute");
    const write = method === "fs/write_text_file";
    const stat = statSync(path, { throwIfNoEntry: false });
    // A pipe would hold the agent up for good, and some devices never end.
    if (stat && !stat.isFile()) throw new AcpRpcError(ACP_ERRORS.invalidParams, `not a file: ${path}`);
    if (write) {
      mkdirSync(dirname(path), { recursive: true });
      await Bun.write(path, String(p.content ?? ""));
      return null;
    }
    if (!stat) throw new AcpRpcError(ACP_ERRORS.resourceNotFound, `file not found: ${path}`);
    let content = await Bun.file(path).text();
    if (p.line || p.limit) {
      const lines = content.split("\n");
      const start = Math.max(0, Number(p.line ?? 1) - 1);
      content = lines.slice(start, p.limit ? start + Number(p.limit) : undefined).join("\n");
    }
    return { content };
  }
}

/* -------------------------------------------------------------------------- */

/** The run did not end, move or start again since `run` was read. */
export function stillRuns(core: HelmCore, run: AgentRun): boolean {
  const now = core.runs.get(run.id);
  return now?.podId === core.podId && now.epoch === run.epoch && !isTerminalRunStatus(now.status);
}

/** Live run telemetry via the run summary (`run.updated`), throttled. Shared by every harness runner. */
export function updateRunSummary(core: HelmCore, turn: { runId: string; lastSummaryAt: number }, summary: string, important: boolean): void {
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

/** Characters of a running call's output that are kept. */
const LIVE_OUTPUT_CHARS = 2_000;

/** The text in a tool call's content blocks. Diffs and terminals are left out. */
function contentText(content: AcpToolCallFields["content"]): string | undefined {
  const text = (content ?? []).flatMap((item) => {
    const block = (item as { content?: { type?: string; text?: unknown } } | null)?.content;
    return block?.type === "text" && typeof block.text === "string" ? [block.text] : [];
  }).join("\n");
  return text || undefined;
}

function mapToolStatus(s: string): ToolCallStatus {
  if (s === "completed") return "succeeded";
  if (s === "failed") return "failed";
  if (s === "in_progress") return "running";
  return "pending";
}

/** A tool input / output small enough to store with the run: long text and large objects are truncated. */
export function preview(v: unknown): unknown {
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

/** True when an ACP permission prompt targets Helm's own MCP server. */
export function isHelmMcpCall(title: string, rawInput: unknown): boolean {
  if (rawInput && typeof rawInput === "object") {
    const r = rawInput as Record<string, unknown>;
    const server = r.ServerName ?? r.serverName ?? r.server;
    if (typeof server === "string" && server.trim().toLowerCase() === "helm") return true;
  }
  return /^(?:Run\s+)?mcp__helm__|^Run\s+mcp_helm_/i.test(title.trim());
}
