import type { HelmCore } from "@helm/core";
import {
  ACP_DEFAULT_MODEL,
  APPROVAL_POLICY_SETTING_KEY,
  DEFAULT_APPROVAL_POLICY,
  DecisionModelConfig,
  isDecisionApiProvider,
  mergeDecisionModelConfig,
  type DecisionModelConfigPatch,
  type DecisionModelProvider,
  type DecisionModelVerdictRecord,
  type ModelConfig,
  type PolicyVerdict,
  type RequesterType,
  type RiskClass,
} from "@helm/protocol";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACP_ERRORS, AcpProcess, AcpRpcError, acp, type AcpConfigOption, type AcpNewSessionResult, type AcpRequestPermissionParams } from "../acp/client";
import { resolveAcpLaunch, type Env } from "../acp/presets";
import type { LlmRouter } from "../llm/router";
import type { SecretStore } from "../secrets";
import { errorMessage, type Logger } from "../util/log";
import { extractShellCommand, isSafeReadOnlyShellCommand } from "./read-only-shell";

/** A tool call (already through the role policy engine) asking the pod's approval mode what to do. */
export interface DecisionGateRequest {
  roleName: string;
  tool: string;
  target: string;
  args: Record<string, unknown>;
  riskClass: RiskClass;
  /** The role policy engine's verdict (`core.evaluateToolCall`). */
  baseVerdict: PolicyVerdict;
  reason: string;
  /** The `allow` came from an explicit owner grant (one-time approval / standing allowance): never re-judged. */
  granted?: boolean;
  /** Conversation context so the judge knows whether the owner explicitly requested the action. */
  threadId?: string;
  taskId?: string;
  requesterType?: RequesterType;
  requesterName?: string;
}

export interface DecisionGateResult {
  action: "allow" | "deny" | "ask_owner";
  reason: string;
  mode: DecisionModelConfig["mode"];
  /** The decision model was consulted. */
  judged: boolean;
  probability?: number;
}

export interface JudgeTranscriptMessage {
  authorType: string;
  authorName: string;
  content: string;
}

export interface JudgeInput {
  roleName?: string;
  tool: string;
  target: string;
  args: Record<string, unknown>;
  riskClass: RiskClass;
  requester?: string;
  taskTitle?: string;
  recentMessages?: JudgeTranscriptMessage[];
}

export interface JudgeResult {
  verdict: "allow" | "deny";
  raw: string;
  reason: string;
  probability?: number;
}

export interface DecisionModelGateOptions {
  core: HelmCore;
  llm: LlmRouter;
  secrets: SecretStore;
  logger: Logger;
  fetch?: typeof fetch;
  env?: Env;
  /** Working directory for the bare ACP judge (default: an empty dir under the OS tmpdir, so no workspace files load). */
  cwd?: string;
  clientVersion?: string;
  /** Recycle the warm ACP judge session after this many decisions (default 25). */
  acpRecycleAfter?: number;
}

const RECENT_MAX = 100;
const MAX_ARGS_CHARS = 2000;
const MAX_TRANSCRIPT_MESSAGES = 8;
const MAX_MESSAGE_CHARS = 400;
const MAX_TRANSCRIPT_CHARS = 2400;
const LLM_SUFFIX = "Reply starting with YES to allow or NO: <brief reason> to disallow.";
const ACP_SUFFIX = "Evaluate this tool call and reply ONLY with YES or NO: <brief reason>.";

/** Default credential refs per provider when `apiKeyEnvOrRef` is unset (`secret:` wins if stored). */
const DEFAULT_CREDENTIALS: Partial<Record<DecisionModelProvider, { secret: string; env?: string }>> = {
  "openai-decisions": { secret: "openai_api_key", env: "OPENAI_API_KEY" },
  openai: { secret: "openai_api_key", env: "OPENAI_API_KEY" },
  "gemini-decisions": { secret: "gemini_api_key", env: "GEMINI_API_KEY" },
  gemini: { secret: "gemini_api_key", env: "GEMINI_API_KEY" },
  "typesafe-jev": { secret: "typesafe_api_key", env: "TYPESAFE_API_KEY" },
  openrouter: { secret: "openrouter_api_key", env: "OPENROUTER_API_KEY" },
  anthropic: { secret: "anthropic_api_key", env: "ANTHROPIC_API_KEY" },
  "openai-compatible": { secret: "openai_compatible_api_key" },
};

/** Which credential ref a provider uses when none is configured. */
export function defaultCredentialRef(provider: DecisionModelProvider, secretNames: readonly string[]): string | undefined {
  const d = DEFAULT_CREDENTIALS[provider];
  if (!d) return undefined;
  if (secretNames.includes(d.secret)) return `secret:${d.secret}`;
  return d.env ? `env:${d.env}` : undefined;
}

function speakerTag(m: JudgeTranscriptMessage): string {
  if (m.authorType === "owner") return "[Owner]";
  if (m.authorType === "team_member") return `[Teammate: ${m.authorName || "unknown"}]`;
  if (m.authorType === "agent") return `[Agent: ${m.authorName || "agent"}]`;
  return `[${m.authorType}]`;
}

function formatTranscript(messages: readonly JudgeTranscriptMessage[]): string | undefined {
  const formatted: string[] = [];
  for (const m of messages) {
    const body = m.content.trim().replace(/\s+/g, " ");
    if (!body) continue;
    const clipped = body.length > MAX_MESSAGE_CHARS ? `${body.slice(0, MAX_MESSAGE_CHARS)}…` : body;
    formatted.push(`${speakerTag(m)} ${clipped}`);
  }
  if (!formatted.length) return undefined;
  // Keep the newest messages within the total character budget.
  const kept: string[] = [];
  let total = 0;
  for (let i = formatted.length - 1; i >= 0; i--) {
    const line = formatted[i]!;
    if (kept.length > 0 && total + line.length + 1 > MAX_TRANSCRIPT_CHARS) break;
    kept.push(line);
    total += line.length + 1;
  }
  kept.reverse();
  return `Recent conversation (oldest to newest; only [Owner] messages authorize sensitive actions):\n${kept.join("\n")}`;
}

/** Compact, deterministic description of the tool call (and recent thread context) the judge sees. */
export function toolCallSummary(input: JudgeInput): string {
  let args = "";
  try {
    args = JSON.stringify(input.args ?? {});
  } catch {
    args = String(input.args);
  }
  if (args.length > MAX_ARGS_CHARS) args = `${args.slice(0, MAX_ARGS_CHARS)}…`;
  const transcript = input.recentMessages?.length ? formatTranscript(input.recentMessages) : undefined;
  return [
    ...(input.roleName ? [`Agent: ${input.roleName}`] : []),
    ...(input.requester ? [`Requester: ${input.requester}`] : []),
    ...(input.taskTitle ? [`Task: ${input.taskTitle}`] : []),
    `Tool: ${input.tool}`,
    `Target: ${input.target || "(none)"}`,
    `Risk class: ${input.riskClass}`,
    `Arguments: ${args}`,
    ...(transcript ? ["", transcript] : []),
  ].join("\n");
}

/** Harness diagnostic banners (e.g. Codex unknown-model metadata notice) emitted as agent chunks before the model's reply. */
const HARNESS_NOTICE_PREFIX_RE = /^\s*Model metadata for\s+`[^`]+`\s+not found\.\s*Defaulting to fallback metadata[^.\n]*\.?\s*/i;

function isHarnessNoticeChunk(text: string): boolean {
  const trimmed = text.trim();
  return !!trimmed && trimmed.replace(HARNESS_NOTICE_PREFIX_RE, "") === "";
}

/** Deterministic YES/NO parser: leading harness notices and markdown stripped, `YES…` allows, `NO[: reason]` denies. */
export function parseYesNo(text: string): { verdict: "allow" | "deny"; reason: string } | undefined {
  const cleaned = text
    .split(/\r?\n/)
    .map((line) => line.replace(HARNESS_NOTICE_PREFIX_RE, ""))
    .filter((line) => line.trim().length > 0)
    .join("\n");
  const t = cleaned.replace(/^[\s*_`#>"'“”‘’\-[\]()]+/, "");
  if (/^yes\b/i.test(t)) return { verdict: "allow", reason: firstLine(t.replace(/^yes[\s.:,!\-–—*_`]*/i, "")) || "model answered YES" };
  if (/^no\b/i.test(t)) return { verdict: "deny", reason: firstLine(t.replace(/^no[\s.:,!\-–—*_`]*/i, "")) || "model answered NO" };
  return undefined;
}

const firstLine = (s: string): string => (s.split("\n")[0] ?? "").replace(/[*_`]+/g, "").trim().slice(0, 300);

const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));

const INTERNAL_HELM_TOOL_RE = /^(helm\.(task|tasks|thread|threads|project|projects|breadcrumb|breadcrumbs|t3|dictation)\.|memory\.|helm\.secret\.request$|helm\.(agent|role)\.list$|helm\.browser\.tabs$)/i;

/**
 * Internal Helm workspace bookkeeping and local orchestration tools that never
 * leave the pod to a third party, move money, delete external user data, or widen
 * permissions. Exempt from routine decision-model gating so agents can update
 * task titles/descriptions, track status, write memory, and delegate to T3 cleanly.
 */
export function isInternalHelmTool(tool: string): boolean {
  return INTERNAL_HELM_TOOL_RE.test(tool);
}

/** Should the decision model judge this call under `scope`? */
export function inScope(scope: DecisionModelConfig["scope"], req: Pick<DecisionGateRequest, "baseVerdict" | "riskClass"> & { tool?: string }): boolean {
  if (req.baseVerdict === "needs_approval") return true;
  if (scope === "all_tools") return true;
  if (scope === "writes_and_exec") return req.riskClass !== "read" && !(req.tool && isInternalHelmTool(req.tool));
  return false;
}

/**
 * Pod-wide approval mode applied on top of each role's policy engine, for both
 * direct-API tool calls (`ToolRegistry`) and ACP harness permission requests
 * (`AcpRunner`):
 *
 * - `open` (default): everything the role may use runs automatically.
 * - `decision_model`: a fast YES/NO judge — a System-One decision API
 *   (calibrated probability vs `threshold`), a standard LLM with thinking off,
 *   or a warm bare ACP session — allows or denies in-scope calls; `fallback`
 *   applies when it errors, times out, or answers unparseably.
 * - `manual`: policy `needs_approval` verdicts go to the Decision Inbox.
 *
 * Explicit policy `deny` always wins. Config lives in the synced
 * `policy.approval` setting so every pod in the mesh shares it.
 */
export class DecisionModelGate {
  private readonly recent: DecisionModelVerdictRecord[] = [];
  private readonly fetchImpl: typeof fetch;
  private acpJudge?: AcpJudge;

  constructor(private readonly opts: DecisionModelGateOptions) {
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  getConfig(): DecisionModelConfig {
    const stored = this.opts.core.settings.get<unknown>(APPROVAL_POLICY_SETTING_KEY, undefined);
    if (stored === undefined || stored === null) return DEFAULT_APPROVAL_POLICY;
    const parsed = DecisionModelConfig.safeParse(stored);
    if (parsed.success) return parsed.data;
    this.opts.logger.warn("invalid policy.approval setting; using defaults", { error: parsed.error.message.slice(0, 300) });
    return DEFAULT_APPROVAL_POLICY;
  }

  setConfig(patch: DecisionModelConfigPatch): DecisionModelConfig {
    const next = mergeDecisionModelConfig(this.getConfig(), patch);
    this.opts.core.settings.set(APPROVAL_POLICY_SETTING_KEY, next);
    if (this.acpJudge && (next.provider !== "acp" || this.acpJudge.key !== AcpJudge.keyOf(next))) this.resetAcpJudge();
    return next;
  }

  /** Newest first. */
  recentVerdicts(): DecisionModelVerdictRecord[] {
    return [...this.recent];
  }

  /** Dry-run the judge (ignores `mode` / `scope`; nothing is recorded or executed). Throws on judge errors. */
  async testDecision(input: JudgeInput & { config?: DecisionModelConfigPatch }): Promise<JudgeResult & { latencyMs: number; provider: DecisionModelProvider; model: string }> {
    const config = input.config ? mergeDecisionModelConfig(this.getConfig(), input.config) : this.getConfig();
    const started = performance.now();
    const res = await this.judge(config, input);
    return { ...res, latencyMs: Math.round(performance.now() - started), provider: config.provider, model: config.model };
  }

  async evaluate(req: DecisionGateRequest): Promise<DecisionGateResult> {
    const config = this.getConfig();
    const { mode } = config;
    if (req.baseVerdict === "deny") return { action: "deny", reason: req.reason, mode, judged: false };
    if (mode === "open") return { action: "allow", reason: "automatic open approval mode", mode, judged: false };
    if (mode === "manual") return { action: req.baseVerdict === "needs_approval" ? "ask_owner" : "allow", reason: req.reason, mode, judged: false };

    if (config.scope === "writes_and_exec" && req.baseVerdict !== "needs_approval" && !req.granted) {
      const command = extractShellCommand(req.tool, req.target, req.args);
      if (command !== undefined && isSafeReadOnlyShellCommand(command)) {
        return { action: "allow", reason: "read-only shell command (AST pre-filter)", mode, judged: false };
      }
    }

    if (req.granted || !inScope(config.scope, req)) return { action: "allow", reason: req.reason, mode, judged: false };

    const started = performance.now();
    let result: DecisionGateResult;
    let fallbackUsed = false;
    try {
      const j = await this.judge(config, this.enrichContext(req));
      const action = j.verdict === "allow" ? "allow" : config.onDeny === "deny" ? "deny" : "ask_owner";
      result = {
        action,
        reason:
          action === "allow"
            ? `decision model allowed: ${j.reason}`
            : action === "deny"
              ? `decision model denied: ${j.reason}`
              : `decision model flagged (asking owner): ${j.reason}`,
        mode,
        judged: true,
        ...(j.probability !== undefined ? { probability: j.probability } : {}),
      };
    } catch (e) {
      fallbackUsed = true;
      const why = errorMessage(e).slice(0, 300);
      this.opts.logger.warn("decision model failed; applying fallback", { provider: config.provider, fallback: config.fallback, error: why });
      const action = config.fallback === "manual" ? "ask_owner" : config.fallback;
      result = { action, reason: `decision model unavailable (${why}); fallback: ${config.fallback}`, mode, judged: true };
    }
    this.record({
      id: `dmv_${crypto.randomUUID()}`,
      createdAt: new Date().toISOString(),
      roleName: req.roleName,
      tool: req.tool,
      target: req.target.slice(0, 500),
      riskClass: req.riskClass,
      verdict: result.action,
      reason: result.reason.slice(0, 500),
      provider: config.provider,
      model: config.model,
      ...(result.probability !== undefined ? { probability: result.probability } : {}),
      latencyMs: Math.round(performance.now() - started),
      fallbackUsed,
    });
    return result;
  }

  /** Kill the warm ACP judge (daemon stop). */
  stop(): void {
    this.resetAcpJudge();
  }

  /** Whether a warm ACP judge process is running (diagnostics / tests). */
  acpJudgeInfo(): { pid: number; sessionId?: string; turns: number } | undefined {
    return this.acpJudge?.info();
  }

  /* --------------------------------- judges -------------------------------- */

  async judge(config: DecisionModelConfig, input: JudgeInput): Promise<JudgeResult> {
    if (isDecisionApiProvider(config.provider)) return this.judgeDecisionApi(config, input);
    if (config.provider === "acp") return this.judgeAcp(config, input);
    return this.judgeLlm(config, input);
  }

  private enrichContext(req: DecisionGateRequest): JudgeInput {
    const requester = req.requesterType
      ? (req.requesterName && req.requesterName.toLowerCase() !== req.requesterType ? `${req.requesterType} (${req.requesterName})` : req.requesterType)
      : undefined;
    let taskTitle: string | undefined;
    if (req.taskId) {
      try {
        const { task } = this.opts.core.getTask(req.taskId);
        taskTitle = `${task.key}: ${task.title}`;
      } catch {
        // Task may have been deleted or not yet synced; omit cleanly.
      }
    }
    let recentMessages: JudgeTranscriptMessage[] | undefined;
    if (req.threadId) {
      try {
        const { items } = this.opts.core.listThreadMessages(req.threadId, { limit: MAX_TRANSCRIPT_MESSAGES, order: "desc" });
        if (items.length) {
          recentMessages = items.reverse().map((m) => ({
            authorType: m.authorType,
            authorName: m.authorName,
            content: m.content,
          }));
        }
      } catch {
        // Thread lookup failed; omit transcript cleanly.
      }
    }
    return {
      roleName: req.roleName,
      tool: req.tool,
      target: req.target,
      args: req.args,
      riskClass: req.riskClass,
      ...(requester ? { requester } : {}),
      ...(taskTitle ? { taskTitle } : {}),
      ...(recentMessages ? { recentMessages } : {}),
    };
  }

  private credentialRef(config: DecisionModelConfig): string | undefined {
    return config.apiKeyEnvOrRef ?? defaultCredentialRef(config.provider, this.opts.secrets.names());
  }

  private async judgeDecisionApi(config: DecisionModelConfig, input: JudgeInput): Promise<JudgeResult> {
    const ref = this.credentialRef(config);
    const apiKey = this.opts.secrets.resolveRef(ref);
    if (!apiKey) throw new Error(`${config.provider}: missing credential ${ref ?? "(apiKeyEnvOrRef not set)"}`);
    const context = toolCallSummary(input);
    const instructions = config.prompt.trim();
    let url: string;
    let headers: Record<string, string>;
    let body: Record<string, unknown>;
    switch (config.provider) {
      case "openai-decisions":
        url = `${(config.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "")}/decisions`;
        headers = { authorization: `Bearer ${apiKey}` };
        body = { model: config.model, input: context, questions: [{ type: "predicate", name: "allow_tool_call", instructions }] };
        break;
      case "gemini-decisions":
        url = `${(config.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/$/, "")}/decisions`;
        headers = { "x-goog-api-key": apiKey };
        body = { model: config.model, input: context, questions: { allow_tool_call: { type: "noul", instructions } } };
        break;
      case "typesafe-jev":
        url = `${(config.baseUrl ?? "https://api.typesafe.ai/v1").replace(/\/$/, "")}/systemone`;
        headers = { authorization: `Bearer ${apiKey}` };
        body = { model: config.model, state: context, questions: { allow_tool_call: { type: "noul", instructions } } };
        break;
      default:
        throw new Error(`${config.provider} is not a decision API`);
    }
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    const raw = await res.text();
    if (!res.ok) throw new Error(`${config.provider} HTTP ${res.status}: ${apiErrorDetail(raw)}`);
    let json: Record<string, any>;
    try {
      json = JSON.parse(raw) as Record<string, any>;
    } catch {
      throw new Error(`${config.provider}: response was not JSON`);
    }
    let probability: unknown;
    let confidence: unknown;
    if (config.provider === "openai-decisions") {
      const answers = Array.isArray(json.answers) ? (json.answers as Record<string, unknown>[]) : [];
      probability = answers.find((a) => a?.name === "allow_tool_call")?.probability;
    } else {
      const a = json.answers?.allow_tool_call as Record<string, unknown> | undefined;
      probability = a?.noul;
      confidence = a?.confidence;
    }
    if (typeof probability !== "number" || !Number.isFinite(probability)) {
      throw new Error(`${config.provider}: response has no allow_tool_call probability`);
    }
    const p = clamp01(probability);
    const verdict = p >= config.threshold ? "allow" : "deny";
    const conf = typeof confidence === "number" ? `, confidence ${confidence.toFixed(2)}` : "";
    return {
      verdict,
      probability: p,
      raw: raw.slice(0, 2000),
      reason: `p(allow)=${p.toFixed(2)} ${verdict === "allow" ? "≥" : "<"} threshold ${config.threshold.toFixed(2)}${conf}`,
    };
  }

  private async judgeLlm(config: DecisionModelConfig, input: JudgeInput): Promise<JudgeResult> {
    const ref = this.credentialRef(config);
    const modelConfig = {
      provider: config.provider as ModelConfig["provider"],
      model: config.model,
      effort: config.effort,
      maxTokens: 64,
      temperature: 0,
      ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      ...(ref ? { apiKeyEnvOrRef: ref } : {}),
    } as ModelConfig;
    const res = await this.opts.llm.complete({
      config: modelConfig,
      system: `${config.prompt.trim()}\n\n${LLM_SUFFIX}`,
      messages: [{ role: "user", content: [{ type: "text", text: toolCallSummary(input) }] }],
      tools: [],
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    const text = res.content.map((b) => (b.type === "text" ? b.text : "")).join("").trim();
    const parsed = parseYesNo(text);
    if (!parsed) throw new Error(`unparseable judge answer: ${JSON.stringify(text.slice(0, 120))}`);
    return { ...parsed, raw: text.slice(0, 2000) };
  }

  private async judgeAcp(config: DecisionModelConfig, input: JudgeInput): Promise<JudgeResult> {
    const key = AcpJudge.keyOf(config);
    if (this.acpJudge && (this.acpJudge.key !== key || this.acpJudge.dead)) this.resetAcpJudge();
    const judge = (this.acpJudge ??= new AcpJudge(config, {
      env: this.opts.env ?? process.env,
      cwd: this.opts.cwd,
      logger: this.opts.logger,
      clientVersion: this.opts.clientVersion ?? "0.0.0",
      recycleAfter: this.opts.acpRecycleAfter ?? 25,
    }));
    const prompt = `${config.prompt.trim()}\n\n${ACP_SUFFIX}\n\n${toolCallSummary(input)}`;
    const text = (await judge.ask(prompt, config.timeoutMs)).trim();
    const parsed = parseYesNo(text);
    if (!parsed) throw new Error(`unparseable judge answer: ${JSON.stringify(text.slice(0, 120))}`);
    return { ...parsed, raw: text.slice(0, 2000) };
  }

  private resetAcpJudge(): void {
    this.acpJudge?.close();
    this.acpJudge = undefined;
  }

  private record(entry: DecisionModelVerdictRecord): void {
    this.recent.unshift(entry);
    if (this.recent.length > RECENT_MAX) this.recent.length = RECENT_MAX;
  }
}

function apiErrorDetail(raw: string): string {
  try {
    const j = JSON.parse(raw) as { error?: { message?: string } | string; message?: string };
    return (typeof j.error === "string" ? j.error : (j.error?.message ?? j.message ?? raw)).slice(0, 300);
  } catch {
    return raw.slice(0, 300);
  }
}

/* -------------------------------------------------------------------------- */
/* Warm bare ACP judge                                                        */
/* -------------------------------------------------------------------------- */

interface AcpJudgeOptions {
  env: Env;
  cwd?: string;
  logger: Logger;
  clientVersion: string;
  recycleAfter: number;
}

/**
 * One warm ACP process + session used only as a YES/NO judge: no MCP servers,
 * no workspace/memory preamble, an empty working directory, every permission
 * and fs/terminal request from the judge rejected. Prompts are serialized
 * through a small queue; the session is recycled after `recycleAfter`
 * decisions (and on error / timeout / exit) so context never bloats.
 */
class AcpJudge {
  readonly key: string;
  private proc?: AcpProcess;
  private sessionId?: string;
  private starting?: Promise<void>;
  private turns = 0;
  private buffer = "";
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly config: DecisionModelConfig,
    private readonly opts: AcpJudgeOptions,
  ) {
    this.key = AcpJudge.keyOf(config);
  }

  static keyOf(c: DecisionModelConfig): string {
    return JSON.stringify([c.acpPreset ?? null, c.acpCommand ?? null, c.acpArgs ?? null, c.model, c.effort]);
  }

  get dead(): boolean {
    return this.closed || (!!this.proc && !this.proc.alive);
  }

  info(): { pid: number; sessionId?: string; turns: number } | undefined {
    return this.proc?.alive ? { pid: this.proc.pid, ...(this.sessionId ? { sessionId: this.sessionId } : {}), turns: this.turns } : undefined;
  }

  ask(prompt: string, timeoutMs: number): Promise<string> {
    const run = this.queue.then(() => this.askNow(prompt, timeoutMs));
    this.queue = run.catch(() => undefined);
    return run;
  }

  close(): void {
    this.closed = true;
    this.recycle();
  }

  private recycle(): void {
    this.proc?.kill();
    this.proc = undefined;
    this.sessionId = undefined;
    this.starting = undefined;
    this.turns = 0;
  }

  private async askNow(prompt: string, timeoutMs: number): Promise<string> {
    if (this.closed) throw new Error("ACP judge was shut down");
    const deadline = Date.now() + timeoutMs;
    try {
      await withTimeout((this.starting ??= this.start()), timeoutMs, "ACP judge startup");
      const proc = this.proc;
      const sessionId = this.sessionId;
      if (!proc || !sessionId) throw new Error("ACP judge has no session");
      this.buffer = "";
      const left = Math.max(1, deadline - Date.now());
      await proc.request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] }, { timeoutMs: left });
      const text = this.buffer;
      this.buffer = "";
      if (++this.turns >= this.opts.recycleAfter) this.recycle();
      return text;
    } catch (e) {
      // Fresh process + session next time (stuck, timed out, crashed, or auth needed).
      this.recycle();
      throw e;
    }
  }

  private async start(): Promise<void> {
    const env: Env = { ...this.opts.env };
    for (const k of Object.keys(env)) if (/^HELM_.*(TOKEN|SECRET|KEY)/.test(k)) delete env[k];
    const cwd = this.opts.cwd ?? join(tmpdir(), "helm-acp-judge");
    mkdirSync(cwd, { recursive: true });
    const launch = resolveAcpLaunch(
      {
        provider: "acp",
        model: this.config.model,
        ...(this.config.acpPreset ? { acpPreset: this.config.acpPreset } : {}),
        ...(this.config.acpCommand ? { acpCommand: this.config.acpCommand } : {}),
        ...(this.config.acpArgs ? { acpArgs: this.config.acpArgs } : {}),
        acpCwd: cwd,
      } as ModelConfig,
      env,
    );
    const proc = new AcpProcess({
      command: launch.command,
      args: launch.args,
      cwd: launch.cwd,
      env,
      handlers: {
        request: async (method, params) => {
          if (method === "session/request_permission") {
            const p = params as AcpRequestPermissionParams;
            const reject = (p.options ?? []).find((o) => o.kind === "reject_once") ?? (p.options ?? []).find((o) => o.kind === "reject_always");
            return reject ? { outcome: { outcome: "selected", optionId: reject.optionId } } : { outcome: { outcome: "cancelled" } };
          }
          throw new AcpRpcError(ACP_ERRORS.methodNotFound, `the Helm decision judge has no tools (${method} rejected)`);
        },
        notification: (method, params) => {
          if (method !== "session/update") return;
          const n = params as { sessionId?: string; update?: { sessionUpdate?: string; content?: { type?: string; text?: string } } };
          if (n.sessionId !== this.sessionId) return;
          if (n.update?.sessionUpdate === "agent_message_chunk" && n.update.content?.type === "text") {
            const chunk = n.update.content.text ?? "";
            if (!isHarnessNoticeChunk(chunk)) this.buffer += chunk;
          }
        },
      },
      onExit: () => {
        if (this.proc === proc) {
          this.proc = undefined;
          this.sessionId = undefined;
          this.starting = undefined;
          this.turns = 0;
        }
      },
    });
    this.proc = proc;
    try {
      await acp.initialize(proc, this.opts.clientVersion, 60_000);
      let res: AcpNewSessionResult;
      try {
        res = await acp.newSession(proc, launch.cwd, [], 60_000);
      } catch (e) {
        if (e instanceof AcpRpcError && e.code === ACP_ERRORS.authRequired) throw new Error(`${launch.label} needs you to sign in first: run it once in a terminal and log in.`);
        throw e;
      }
      if (!res?.sessionId) throw new Error(`${launch.label}: session/new returned no sessionId`);
      this.sessionId = res.sessionId;
      await this.applyModel(proc, res);
    } catch (e) {
      if (this.proc === proc) this.recycle();
      throw e;
    }
  }

  private async applyModel(proc: AcpProcess, res: AcpNewSessionResult): Promise<void> {
    const sessionId = res.sessionId;
    const values = (o: AcpConfigOption): string[] =>
      (o.options ?? []).flatMap((x) => ("value" in x ? [x.value] : (x.options ?? []).map((y) => y.value)));
    const { model, effort } = this.config;
    try {
      if (model && model !== ACP_DEFAULT_MODEL) {
        const opt = res.configOptions?.find((o) => o.category === "model");
        if (opt) await acp.setConfigOption(proc, sessionId, opt.id, model);
        else if (res.models) await acp.setModel(proc, sessionId, model);
      }
    } catch (e) {
      this.opts.logger.debug("acp judge model override unsupported", { model, error: errorMessage(e) });
    }
    try {
      const opt = res.configOptions?.find((o) => o.category === "thought_level");
      if (opt) {
        const vals = values(opt);
        const pick = effort === "none" ? ["none", "off", "minimal", "low"].find((v) => vals.includes(v)) : vals.includes(effort) ? effort : undefined;
        if (pick) await acp.setConfigOption(proc, sessionId, opt.id, pick);
      }
    } catch (e) {
      this.opts.logger.debug("acp judge effort override unsupported", { effort, error: errorMessage(e) });
    }
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
