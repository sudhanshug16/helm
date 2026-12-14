import type { HelmCore } from "@helm/core";
import {
  ACP_DEFAULT_MODEL,
  isTerminalRunStatus,
  newId,
  type AgentRole,
  type AgentRun,
  type DecisionRequest,
  type MessageId,
  type RiskClass,
  type Thread,
  type ThreadMessage,
  type ToolCall,
  type ToolCallStatus,
} from "@helm/protocol";
import { mkdirSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { finalizeCancelledToolCalls, publishToolCall } from "../agents/tool-call-stream";
import type { ToolContext } from "../agents/tool-registry";
import type { DecisionModelGate } from "../policy/decision-model";
import type { EventHub } from "../stream/event-hub";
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
  type AcpRequestPermissionParams,
  type AcpSessionNotification,
  type AcpStopReason,
  type AcpToolCallFields,
} from "./client";
import { ClaudeCliRunner } from "./claude-cli";
import { CodexAppServerRunner } from "./codex-app-server";
import { findExecutable, resolveAcpLaunch, type AcpLaunch, type Env } from "./presets";
import { nextCursor, promptLines } from "./prompt";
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
  /** Drop sessions (and agent processes with no sessions) idle this long. Default 15 min. */
  idleMs?: number;
  /** After `session/cancel`, kill the agent if the prompt has not returned within this. Default 10s. */
  cancelGraceMs?: number;
  /** Pod approval mode (open / decision model / manual Inbox) applied after the role policy. */
  decisionGate?: DecisionModelGate;
}

export interface AcpTurnInput {
  run: AgentRun;
  role: AgentRole;
  thread: Thread;
  history: ThreadMessage[];
  /** Helm's role system prompt (instructions + working memory + context). */
  system: string;
  note?: string;
  requester: ToolContext["requester"];
}

export interface AcpTurnResult {
  text: string;
  messageId: MessageId;
  toolCalls: ToolCall[];
  stopReason: AcpStopReason;
}

interface Conn {
  key: string;
  launch: AcpLaunch;
  proc: AcpProcess;
  init: AcpInitializeResult;
  sessions: Set<string>;
  turns: Map<string, Turn>;
  lastUsed: number;
}

interface Session {
  threadId: string;
  key: string;
  conn: Conn;
  sessionId: string;
  caps: Pick<AcpNewSessionResult, "configOptions" | "models" | "modes">;
  model: string;
  effort?: AgentRole["modelConfig"]["effort"];
  /** Last thread message the agent has processed. */
  lastMessageId?: string;
  /** The session already received Helm's context block (first prompt sent). */
  primed?: boolean;
  /** The previous turn was cancelled before it finished. */
  interrupted?: boolean;
  lastCostUsd: number;
  lastUsed: number;
}

interface ToolMeta {
  kind: string;
  title: string;
  rawInput?: unknown;
  locations?: AcpToolCallFields["locations"];
}

interface Turn {
  runId: string;
  role: AgentRole;
  thread: Thread;
  requester: ToolContext["requester"];
  sessionId: string;
  messageId: MessageId;
  text: string;
  toolCalls: Map<string, ToolCall>;
  toolMeta: Map<string, ToolMeta>;
  cancelled: boolean;
  abort: AbortController;
  /** Pending waits (decisions) to release on cancel. */
  waiters: Set<() => void>;
  costUsd: number;
  lastSummaryAt: number;
  thinking: boolean;
  /** A tool call happened since the last text chunk: the next chunk starts a new paragraph. */
  hadToolSinceText: boolean;
}

type GateOutcome = { verdict: "allow" | "allow_always" | "deny" | "cancelled"; reason: string; decisionId?: string };

const MAX_PREVIEW = 4000;
const SENSITIVE_TARGET = /(^|[\s/"'=])(\.env(\.[\w-]+)?|id_rsa|id_ed25519|id_ecdsa|\.ssh\/|\.aws\/|\.gnupg\/|\.netrc|\.npmrc|\.pgpass|\.git-credentials|credentials\.json)([\s"']|$)/i;
const READ_KINDS = new Set(["read", "search", "think", "fetch", "switch_mode"]);

/**
 * Runs Helm agent turns through local ACP harnesses. One agent process per
 * launch config (command/args/cwd), one ACP session per Helm thread (reused
 * for follow-up turns, dropped on archive / role edit / idle), Helm's own
 * `/mcp` passed into every session, streamed chunks mirrored as
 * `message.delta`, and every `session/request_permission` routed through the
 * owner's policy engine and Decision Inbox.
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
  private readonly decisionWaiters = new Map<string, Set<(d: DecisionRequest) => void>>();
  private readonly ownedDecisions = new Set<string>();
  private readonly wakeAfter = new Set<string>();
  private readonly closeAfter = new Set<string>();
  private unsubscribe?: () => void;
  private sweepTimer?: ReturnType<typeof setInterval>;
  /** Native `codex app-server` backend for `codex-acp` roles. */
  private readonly codex: CodexAppServerRunner;
  /** Native `claude` CLI backend for `claude-acp` roles. */
  private readonly claude: ClaudeCliRunner;

  constructor(private readonly opts: AcpRunnerOptions) {
    this.codex = new CodexAppServerRunner(opts);
    this.claude = new ClaudeCliRunner(opts);
  }

  start(): void {
    this.codex.start();
    this.claude.start();
    this.unsubscribe = this.opts.core.subscribe((e) => {
      if (e.type === "decision.resolved") {
        const waiters = this.decisionWaiters.get(e.decision.id);
        if (waiters) {
          this.decisionWaiters.delete(e.decision.id);
          // Released after the resolving transaction commits.
          queueMicrotask(() => {
            for (const w of waiters) w(e.decision);
          });
        }
      } else if (e.type === "thread.updated" && e.thread.status === "archived") {
        if (this.busy(e.thread.id)) this.closeAfter.add(e.thread.id);
        else this.dropSession(e.thread.id);
      }
    });
    this.sweepTimer = setInterval(() => this.sweep(), 60_000);
    (this.sweepTimer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    this.codex.stop();
    this.claude.stop();
    this.unsubscribe?.();
    clearInterval(this.sweepTimer);
    for (const turn of this.turnsByRun.values()) this.releaseTurn(turn);
    for (const c of this.conns.values()) c.proc.kill();
    this.conns.clear();
    this.sessions.clear();
  }

  /** Decisions opened by ACP permission requests (resolved in-band, not by the runtime's resume path). */
  ownsDecision(id: string): boolean {
    return this.ownedDecisions.has(id) || this.codex.ownsDecision(id) || this.claude.ownsDecision(id);
  }

  busy(threadId: string): boolean {
    return this.threadLocks.has(threadId) || this.codex.busy(threadId) || this.claude.busy(threadId);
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

  /** Start another run on the thread once its current ACP turn finishes. */
  requestWake(threadId: string): void {
    this.wakeAfter.add(threadId);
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
   * Tool context for MCP calls the agent makes back into helmd (`X-Helm-Role`
   * + `X-Helm-Thread`): the active turn's run / requester from whichever
   * backend is running the thread, else just the thread / task.
   */
  toolContextFor(roleId: string, threadId: string): Partial<ToolContext> | undefined {
    const thread = this.opts.core.getThread(threadId);
    if (!thread || thread.roleId !== roleId) return undefined;
    const turn = [...this.turnsByRun.values()].find((t) => t.thread.id === threadId);
    if (!turn) {
      const native = this.codex.toolContextFor(roleId, threadId);
      if (native?.runId) return native;
      const claude = this.claude.toolContextFor(roleId, threadId);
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
   * backend. The native runners take their own per-thread lock too; it is
   * always uncontended here, and since `requestWake` only ever reaches this
   * runner, follow-up wakes fire exactly once, from `afterThreadIdle` below.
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
            this.opts.logger.warn("acp follow-up wake failed", { threadId, error: errorMessage(e) });
          }
        }, 0);
      }
    }
  }

  private async turnLocked(input: AcpTurnInput): Promise<AcpTurnResult> {
    const { core } = this.opts;
    const messageId = newId("message") as MessageId;
    const cancelled = (): AcpTurnResult => ({ text: "", messageId, toolCalls: [], stopReason: "cancelled" });
    const current = core.runs.get(input.run.id);
    if (!current || current.podId !== core.podId ||
        (current.status !== "queued" && !(current.status === "waiting_decision" && input.note))) return cancelled();
    core.updateRunStatus(current.id, "running");

    const session = await this.ensureSession(input);
    const conn = session.conn;
    const turn: Turn = {
      runId: input.run.id,
      role: input.role,
      thread: input.thread,
      requester: input.requester,
      sessionId: session.sessionId,
      messageId,
      text: "",
      toolCalls: new Map(),
      toolMeta: new Map(),
      cancelled: false,
      abort: new AbortController(),
      waiters: new Set(),
      costUsd: 0,
      lastSummaryAt: 0,
      thinking: false,
      hadToolSinceText: false,
    };
    const latest = core.runs.get(input.run.id);
    if (!latest || isTerminalRunStatus(latest.status)) return cancelled();
    conn.turns.set(session.sessionId, turn);
    this.turnsByRun.set(input.run.id, turn);
    const prompt = this.buildPrompt(session, input);
    session.primed = true;
    session.interrupted = false;
    const lastSeen = input.history.at(-1)?.id;
    const startCost = session.lastCostUsd;
    // Partial output of a cancelled turn: persisted by the runtime so streamed tool calls survive Stop.
    const partial = (): AcpTurnResult => {
      session.interrupted = true;
      session.lastMessageId = nextCursor(session.lastMessageId, lastSeen, { completed: false, producedOutput: !!turn.text.trim() || turn.toolCalls.size > 0 });
      return { text: turn.text.trim(), messageId, toolCalls: finalizeCancelledToolCalls([...turn.toolCalls.values()]), stopReason: "cancelled" };
    };
    try {
      const res = await acp.prompt(conn.proc, session.sessionId, prompt);
      if (turn.cancelled || res?.stopReason === "cancelled") return partial();
      session.lastMessageId = nextCursor(session.lastMessageId, lastSeen, { completed: true, producedOutput: true });
      const usage = res?.usage ?? undefined;
      const costUsd = Math.max(0, session.lastCostUsd - startCost);
      if (usage || costUsd) {
        core.updateRunTokens(input.run.id, {
          inputTokens: (usage?.inputTokens ?? 0) + (usage?.cachedWriteTokens ?? 0),
          outputTokens: (usage?.outputTokens ?? 0) + (usage?.thoughtTokens ?? 0),
          cachedTokens: usage?.cachedReadTokens ?? 0,
          costUsd,
        });
      }
      const stopReason: AcpStopReason = res?.stopReason ?? "end_turn";
      return { text: turn.text.trim(), messageId, toolCalls: [...turn.toolCalls.values()], stopReason };
    } catch (e) {
      if (turn.cancelled) return partial();
      session.interrupted = true;
      if (!conn.proc.alive) this.dropAcpSession(input.thread.id);
      throw e;
    } finally {
      turn.abort.abort();
      conn.turns.delete(session.sessionId);
      this.turnsByRun.delete(input.run.id);
      session.lastUsed = conn.lastUsed = Date.now();
    }
  }

  private buildPrompt(session: Session, input: AcpTurnInput): AcpContentBlock[] {
    const fresh = !session.primed;
    const lines = promptLines(input, { fresh: !session.lastMessageId, lastMessageId: session.lastMessageId, interrupted: session.interrupted }, this.opts.core);
    const blocks: AcpContentBlock[] = [];
    if (fresh) {
      blocks.push({
        type: "text",
        text: [
          "<helm-context>",
          input.system,
          "",
          "## Helm tools",
          "Helm's tools (tasks, threads, agents, memory, decisions, browser pod, MCP servers, CLIs, Android) are available through the `helm` MCP server attached to this session. Use them for anything that touches the owner's workspace.",
          "Every permission you request is checked by the owner's Helm policy; denied actions must not be retried or routed around.",
          "</helm-context>",
        ].join("\n"),
      });
      blocks.push({ type: "text", text: `## Thread ${input.thread.id}\n${lines.join("\n\n")}` });
    } else {
      blocks.push({ type: "text", text: lines.join("\n\n") });
    }
    return blocks;
  }

  /* ------------------------------- sessions -------------------------------- */

  private env(): Env {
    const env = { ...(this.opts.env ?? process.env) };
    // Never leak Helm's own credentials into third-party agent processes.
    for (const k of Object.keys(env)) if (/^HELM_.*(TOKEN|SECRET|KEY)/.test(k)) delete env[k];
    return env;
  }

  private async ensureSession(input: AcpTurnInput): Promise<Session> {
    const env = this.env();
    const launch = resolveAcpLaunch({ ...input.role.modelConfig, ...input.role.podOverrides?.[this.opts.core.podId] }, env);
    const key = JSON.stringify([
      launch.command,
      launch.args,
      launch.cwd,
      input.role.id,
      input.role.systemInstructions,
      input.role.allowedTools,
      input.role.allowedMcpServers,
    ]);
    const existing = this.sessions.get(input.thread.id);
    if (existing && existing.key === key && existing.conn.proc.alive) {
      if (existing.model === input.role.modelConfig.model && existing.effort === input.role.modelConfig.effort) return existing;
      if (await this.trySwitchSessionModel(existing, input.role)) return existing;
    }
    if (existing) this.dropAcpSession(input.thread.id);

    const conn = await this.connection(launch, env);
    let res: AcpNewSessionResult;
    try {
      res = await acp.newSession(conn.proc, launch.cwd, this.mcpServersFor(conn, input.role, input.thread));
    } catch (e) {
      if (e instanceof AcpRpcError && e.code === ACP_ERRORS.authRequired) {
        const methods = (conn.init.authMethods ?? []).map((m) => m.name || m.id).join(", ");
        throw new Error(`${launch.label} needs you to sign in first${methods ? ` (${methods})` : ""}: run it once in a terminal and log in.`);
      }
      throw e;
    }
    if (!res?.sessionId) throw new Error(`${launch.label}: session/new returned no sessionId`);
    const session: Session = {
      threadId: input.thread.id,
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
    const mode = this.opts.decisionGate?.getConfig().mode ?? "open";
    if (mode === "manual") return;
    const preferred = mode === "open"
      ? ["full-access", "full_access", "bypassPermissions", "bypass", "yolo", "auto"]
      : ["auto", "accept-edits", "acceptEdits"];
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

  private mcpServersFor(conn: Conn, role: AgentRole, thread: Thread): AcpMcpServer[] {
    const url = this.opts.mcpUrl();
    const headers = [
      { name: "Authorization", value: `Bearer ${this.opts.ownerToken}` },
      { name: "X-Helm-Role", value: role.slug },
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

  private connection(launch: AcpLaunch, env: Env): Promise<Conn> {
    const key = JSON.stringify([launch.command, launch.args, launch.cwd]);
    const live = this.conns.get(key);
    if (live?.proc.alive) return Promise.resolve(live);
    const pending = this.connecting.get(key);
    if (pending) return pending;
    const p = this.spawn(key, launch, env).finally(() => this.connecting.delete(key));
    this.connecting.set(key, p);
    return p;
  }

  private async spawn(key: string, launch: AcpLaunch, env: Env): Promise<Conn> {
    const { logger, clientVersion } = this.opts;
    let conn!: Conn;
    const spawnedAt = Date.now();
    const proc = new AcpProcess({
      command: launch.command,
      args: launch.args,
      cwd: launch.cwd,
      env,
      handlers: {
        request: (method, params) => this.onAgentRequest(conn, method, params),
        notification: (method, params) => {
          if (method === "session/update") this.onSessionUpdate(conn, params as AcpSessionNotification);
        },
      },
      onExit: ({ code, stderr }) => {
        if (this.conns.get(key) === conn) this.conns.delete(key);
        for (const [threadId, s] of this.sessions) if (s.conn === conn) this.sessions.delete(threadId);
        logger.info("acp agent exited", { area: "harness", harness: "acp", command: launch.command, code, durationMs: Date.now() - spawnedAt, stderr: stderr.slice(-500) });
      },
    });
    conn = { key, launch, proc, init: { protocolVersion: 0 }, sessions: new Set(), turns: new Map(), lastUsed: Date.now() };
    try {
      conn.init = await acp.initialize(proc, clientVersion);
    } catch (e) {
      proc.kill();
      logger.warn("acp agent failed to initialize", { area: "harness", harness: "acp", command: launch.command, error: errorMessage(e) });
      throw new Error(`${launch.label} failed to initialize over ACP: ${errorMessage(e)}`);
    }
    if (conn.init.protocolVersion !== 1) {
      proc.kill();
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
    const idleMs = this.opts.idleMs ?? 15 * 60_000;
    const now = Date.now();
    for (const [threadId, s] of this.sessions) if (!this.busy(threadId) && now - s.lastUsed > idleMs) this.dropAcpSession(threadId);
    for (const [key, c] of this.conns) {
      if (!c.sessions.size && !c.turns.size && now - c.lastUsed > idleMs) {
        this.conns.delete(key);
        c.proc.kill();
      }
    }
  }

  private releaseTurn(turn: Turn): void {
    turn.cancelled = true;
    turn.abort.abort();
    for (const w of [...turn.waiters]) w();
    turn.waiters.clear();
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
        turn.text += out;
        this.opts.hub.publish({ type: "message.delta", threadId: turn.thread.id, runId: turn.runId as AgentRun["id"], messageId: turn.messageId, delta: out });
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
        const meta: ToolMeta = {
          kind: u.kind ?? prevMeta?.kind ?? "other",
          title: u.title ?? prevMeta?.title ?? u.kind ?? "tool",
          rawInput: u.rawInput !== undefined ? u.rawInput : prevMeta?.rawInput,
          locations: u.locations ?? prevMeta?.locations,
        };
        turn.toolMeta.set(id, meta);
        const prev = turn.toolCalls.get(id);
        const status = u.status ? mapToolStatus(u.status) : (prev?.status ?? "pending");
        const done = status === "succeeded" || status === "failed";
        turn.toolCalls.set(id, {
          ...prev,
          id,
          tool: `acp.${meta.kind}`,
          input: { title: meta.title, ...(meta.rawInput !== undefined ? { input: preview(meta.rawInput) } : {}) },
          status: prev?.status === "blocked" && !u.status ? "blocked" : status,
          startedAt: prev?.startedAt ?? new Date().toISOString(),
          ...(u.rawOutput !== undefined ? { output: preview(u.rawOutput) } : {}),
          ...(done ? { finishedAt: new Date().toISOString() } : {}),
        });
        this.publishToolCall(turn, id);
        if (u.sessionUpdate === "tool_call") this.telemetry(turn, `⚙ ${meta.title}`, true);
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
    publishToolCall(this.opts.hub, { threadId: turn.thread.id, runId: turn.runId, messageId: turn.messageId }, turn.toolCalls.get(id));
  }

  /** Live run telemetry via the run summary (`run.updated`), throttled. */
  private telemetry(turn: Turn, summary: string, important = false): void {
    const { core } = this.opts;
    const now = Date.now();
    if (!important && now - turn.lastSummaryAt < 500) return;
    const run = core.runs.get(turn.runId);
    if (!run || run.status !== "running") return;
    turn.lastSummaryAt = now;
    try {
      core.updateRunStatus(turn.runId, "running", { summary: summary.slice(0, 280) });
    } catch {
      // run finished concurrently
    }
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
    // Helm's own MCP server gates every call inside ToolRegistry with its real tool name and riskClass.
    // Approving here avoids misclassifying read-only Helm tools as `acp.execute` and double-judging them.
    if (isHelmMcpCall(title, rawInput)) {
      const optionId = pick("allow_once", "allow_always");
      return optionId ? { outcome: { outcome: "selected", optionId } } : cancelled;
    }
    const target = targetOf(tc.locations ?? known?.locations, rawInput, title);
    const input = rawInput && typeof rawInput === "object" ? rawInput as Record<string, unknown> : undefined;
    const before = tc.toolCallId ? turn.toolCalls.get(tc.toolCallId)?.status : undefined;
    const gate = await this.gate(turn, {
      tool: `acp.${kind}`,
      target,
      args: {
        title,
        ...(rawInput !== undefined ? { input: preview(rawInput) } : {}),
        // The policy target and input preview can be truncated or represent a location.
        ...(kind === "execute" ? {
          command: input?.command ?? input?.cmd ?? null,
          ...(typeof input?.cwd === "string" ? { cwd: input.cwd } : {}),
        } : {}),
      },
      riskClass: riskFor(kind, target, rawInput),
      what: title,
      // Parked on the owner: show the call as blocked live while the decision is open.
      onDecision: (decisionId) => {
        if (!tc.toolCallId) return;
        const prev = turn.toolCalls.get(tc.toolCallId);
        turn.toolCalls.set(tc.toolCallId, {
          ...prev,
          id: tc.toolCallId,
          tool: `acp.${kind}`,
          input: prev?.input ?? { title, ...(rawInput !== undefined ? { input: preview(rawInput) } : {}) },
          status: "blocked",
          startedAt: prev?.startedAt ?? new Date().toISOString(),
          decisionId,
        });
        this.publishToolCall(turn, tc.toolCallId);
      },
    });
    if (tc.toolCallId) {
      const prev = turn.toolCalls.get(tc.toolCallId);
      const resumed = before && before !== "blocked" ? before : "pending";
      turn.toolCalls.set(tc.toolCallId, {
        ...prev,
        id: tc.toolCallId,
        tool: `acp.${kind}`,
        input: prev?.input ?? { title, ...(rawInput !== undefined ? { input: preview(rawInput) } : {}) },
        status: gate.verdict === "deny" || gate.verdict === "cancelled" ? "blocked" : prev?.status === "blocked" ? resumed : (prev?.status ?? "pending"),
        startedAt: prev?.startedAt ?? new Date().toISOString(),
        ...(gate.decisionId ? { decisionId: gate.decisionId } : {}),
        ...(gate.verdict === "deny" ? { error: gate.reason } : {}),
      });
      if (!turn.cancelled) this.publishToolCall(turn, tc.toolCallId);
    }
    let optionId: string | undefined;
    if (gate.verdict === "allow") optionId = pick("allow_once", "allow_always");
    else if (gate.verdict === "allow_always") optionId = pick("allow_always", "allow_once");
    else if (gate.verdict === "deny") optionId = pick("reject_once", "reject_always");
    return optionId ? { outcome: { outcome: "selected", optionId } } : cancelled;
  }

  private async onFs(conn: Conn, method: string, p: Record<string, any>): Promise<unknown> {
    const turn = conn.turns.get(String(p.sessionId));
    if (!turn || turn.cancelled) throw new AcpRpcError(ACP_ERRORS.invalidRequest, "no active Helm turn for this session");
    const path = String(p.path ?? "");
    if (!isAbsolute(path)) throw new AcpRpcError(ACP_ERRORS.invalidParams, "path must be absolute");
    const write = method === "fs/write_text_file";
    const gate = await this.gate(turn, {
      tool: write ? "acp.fs.write" : "acp.fs.read",
      target: path,
      args: write ? { path, bytes: String(p.content ?? "").length } : { path },
      riskClass: riskFor(write ? "edit" : "read", path, undefined),
      what: `${write ? "write" : "read"} ${path}`,
    });
    if (gate.verdict !== "allow" && gate.verdict !== "allow_always") {
      throw new AcpRpcError(ACP_ERRORS.internal, `Denied by Helm policy: ${gate.reason}`);
    }
    if (write) {
      mkdirSync(dirname(path), { recursive: true });
      await Bun.write(path, String(p.content ?? ""));
      return null;
    }
    const file = Bun.file(path);
    if (!(await file.exists())) throw new AcpRpcError(ACP_ERRORS.resourceNotFound, `file not found: ${path}`);
    let content = await file.text();
    if (p.line || p.limit) {
      const lines = content.split("\n");
      const start = Math.max(0, Number(p.line ?? 1) - 1);
      content = lines.slice(start, p.limit ? start + Number(p.limit) : undefined).join("\n");
    }
    return { content };
  }

  /**
   * Policy gate for agent-requested actions: `core.evaluateToolCall`, and on
   * `needs_approval` a typed decision in the Decision Inbox with the run
   * parked in `waiting_decision` until the owner resolves it.
   */
  private async gate(turn: Turn, a: { tool: string; target: string; args: Record<string, unknown>; riskClass: RiskClass; what: string; onDecision?: (decisionId: string) => void }): Promise<GateOutcome> {
    const { core } = this.opts;
    const input = {
      roleId: turn.role.id,
      runId: turn.runId,
      requesterType: turn.requester.type,
      requesterId: turn.requester.id,
      tool: a.tool,
      target: a.target,
      args: a.args,
      riskClass: a.riskClass,
    };
    const ev = core.evaluateToolCall(input);
    if (ev.verdict === "deny") return { verdict: "deny", reason: ev.reason };
    let reason = ev.reason;
    if (this.opts.decisionGate) {
      const g = await this.opts.decisionGate.evaluate({
        roleName: turn.role.name,
        tool: a.tool,
        target: a.target,
        args: a.args,
        riskClass: ev.riskClass,
        baseVerdict: ev.verdict,
        reason: ev.reason,
        granted: !!(ev.allowanceId || ev.decisionId),
        requesterType: turn.requester.type,
        requesterName: turn.requester.name || turn.requester.id,
        threadId: turn.thread.id,
        ...(turn.thread.taskId ? { taskId: turn.thread.taskId } : {}),
      });
      if (turn.cancelled) return { verdict: "cancelled", reason: "run cancelled" };
      if (g.action === "deny") return { verdict: "deny", reason: g.reason };
      // Open mode: `allow_always` so the harness stops re-asking. Judged calls: `allow` once so each distinct call is judged.
      if (g.action === "allow") return { verdict: g.mode === "open" && !g.judged ? "allow_always" : "allow", reason: g.reason };
      reason = g.reason;
    } else if (ev.verdict === "allow") {
      return { verdict: "allow", reason: ev.reason };
    }
    const { decision } = core.requestDecision({
      roleId: turn.role.id,
      requesterType: turn.requester.type,
      requesterName: turn.requester.name || turn.requester.id,
      actionTool: a.tool,
      actionTarget: a.target,
      args: a.args,
      riskClass: ev.riskClass,
      summary: `${turn.role.name} wants to ${a.what}${a.target && !a.what.includes(a.target) ? ` (${a.target})` : ""} for ${turn.requester.name || turn.requester.id}`.slice(0, 300),
      previewPayload: { tool: a.tool, harness: turn.role.modelConfig.acpPreset ?? turn.role.modelConfig.acpCommand, reason },
      threadId: turn.thread.id,
      runId: turn.runId as AgentRun["id"],
      ...(turn.thread.taskId ? { taskId: turn.thread.taskId } : {}),
    });
    this.ownedDecisions.add(decision.id);
    if (decision.status === "pending") a.onDecision?.(decision.id);
    const run = core.runs.get(turn.runId);
    if (run?.status === "running") {
      core.updateRunStatus(turn.runId, "waiting_decision", { summary: `Waiting for decision ${decision.id}: ${decision.summary}`.slice(0, 300) });
    }
    const resolved = decision.status === "pending" ? await this.waitDecision(decision.id, turn) : decision;
    const after = core.runs.get(turn.runId);
    if (!resolved || turn.cancelled || !after || isTerminalRunStatus(after.status)) return { verdict: "cancelled", reason: "run cancelled", decisionId: decision.id };
    if (after.status === "waiting_decision") core.updateRunStatus(turn.runId, "running", { summary: `Decision ${decision.id} ${resolved.status}` });
    if (resolved.status === "approved_once" || resolved.status === "approved_allowance") {
      // Consume the one-time approval / allowance use, exactly like a retried direct-API tool call.
      try {
        core.evaluateToolCall(input);
      } catch {
        // bookkeeping only
      }
      return { verdict: resolved.status === "approved_allowance" ? "allow_always" : "allow", reason: `owner ${resolved.status}`, decisionId: decision.id };
    }
    return { verdict: "deny", reason: `owner ${resolved.status} decision ${decision.id}`, decisionId: decision.id };
  }

  private waitDecision(decisionId: string, turn: Turn): Promise<DecisionRequest | undefined> {
    return new Promise((resolve) => {
      const onCancel = () => {
        this.decisionWaiters.get(decisionId)?.delete(onResolved);
        resolve(undefined);
      };
      const onResolved = (d: DecisionRequest) => {
        turn.waiters.delete(onCancel);
        resolve(d);
      };
      const set = this.decisionWaiters.get(decisionId) ?? new Set();
      set.add(onResolved);
      this.decisionWaiters.set(decisionId, set);
      turn.waiters.add(onCancel);
    });
  }
}

/* -------------------------------------------------------------------------- */

function mapToolStatus(s: string): ToolCallStatus {
  if (s === "completed") return "succeeded";
  if (s === "failed") return "failed";
  if (s === "in_progress") return "running";
  return "pending";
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

/** True when an ACP permission prompt targets Helm's own MCP server (which enforces policy & decision-model gating itself). */
export function isHelmMcpCall(title: string, rawInput: unknown): boolean {
  if (rawInput && typeof rawInput === "object") {
    const r = rawInput as Record<string, unknown>;
    const server = r.ServerName ?? r.serverName ?? r.server;
    if (typeof server === "string" && server.trim().toLowerCase() === "helm") return true;
  }
  return /^(?:Run\s+)?mcp__helm__|^Run\s+mcp_helm_/i.test(title.trim());
}

/** The action's target for policy matching: first location, else command / path / url in the raw input, else the title. */
export function targetOf(locations: AcpToolCallFields["locations"] | undefined, rawInput: unknown, title: string): string {
  const loc = locations?.find((l) => l?.path)?.path;
  if (loc) return loc.slice(0, 500);
  if (rawInput && typeof rawInput === "object") {
    const r = rawInput as Record<string, unknown>;
    for (const k of ["command", "cmd", "path", "file_path", "filePath", "abs_path", "url", "pattern"]) {
      const v = r[k];
      if (typeof v === "string" && v) return v.slice(0, 500);
      if (Array.isArray(v) && v.length && v.every((x) => typeof x === "string")) return v.join(" ").slice(0, 500);
    }
  }
  return title.slice(0, 500);
}

/** Risk class for an ACP tool kind; credential-looking targets are escalated to `payments_auth_secrets` (denied by default). */
export function riskFor(kind: string, target: string, rawInput: unknown): RiskClass {
  let haystack = target;
  if (rawInput !== undefined) {
    try {
      haystack += ` ${JSON.stringify(rawInput).slice(0, 4000)}`;
    } catch {
      // ignore
    }
  }
  if (SENSITIVE_TARGET.test(haystack)) return "payments_auth_secrets";
  return READ_KINDS.has(kind) ? "read" : "low_write";
}

