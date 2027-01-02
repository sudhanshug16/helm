/**
 * Warm, bare ACP sessions for `AgentRuntime.complete()` (internal one-shot work). Owned by `AcpRunner`;
 * never used directly by features.
 *
 * Each session runs with no MCP servers, an empty temporary working directory, Helm's own credentials
 * stripped from the environment, and every permission / fs / terminal request refused. Requests are
 * serialized per session; a session is recycled (process killed, temp dir removed) every
 * `recycleAfter` turns, when its prompt budget is spent, on any error, cancellation or tool use.
 */
import { ACP_DEFAULT_MODEL, type ModelConfig, type ReasoningEffort } from "@helm/protocol";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errorMessage, type Logger } from "../util/log";
import {
  ACP_ERRORS,
  AcpProcess,
  AcpRpcError,
  acp,
  type AcpConfigOption,
  type AcpNewSessionResult,
  type AcpRequestPermissionParams,
} from "./client";
import { HarnessLoginError, isLoginError, sameLaunch, type HarnessAccess, type HarnessLaunch } from "./access";
import { resolveAcpLaunch, type Env } from "./presets";

/** One internal completion request (already bounded by the caller's signal / timeout). */
export interface InternalCompletionRequest {
  system: string;
  user: string;
  signal: AbortSignal;
  /** Hidden internal thread id, sent in `x-helm-chat` when routed to the connected Hub. */
  chatId?: string;
}

export interface InternalCompletionUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
}

export interface InternalCompletionResult {
  text: string;
  usage?: InternalCompletionUsage;
  /** Harness label for diagnostics (`codex-app-server`, `acp:<label>`). */
  harness: string;
}

/** The model reached for a tool during an internal (tool-less) completion. */
export class InternalToolUseError extends Error {
  constructor(readonly tool: string) {
    super(`the agent tried to use a tool (${tool}); internal completions run without tools`);
    this.name = "InternalToolUseError";
  }
}

/** The configured backend cannot run on this pod (binary missing, not signed in, ...). */
export class InternalBackendUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InternalBackendUnavailableError";
  }
}

export const BARE_ACP_RECYCLE_TURNS = 25;
/** Recycle once this many prompt characters went through one session (bounds the harness's growing history). */
const BARE_ACP_PROMPT_BUDGET = 400_000;

export interface BareAcpLaunchConfig {
  acpPreset?: ModelConfig["acpPreset"];
  acpCommand?: string;
  acpArgs?: string[];
  model: string;
  effort?: ReasoningEffort;
}

export interface BareAcpSessionOptions {
  access: HarnessAccess;
  clientVersion: string;
  logger: Logger;
  /** Purpose label (temp dir prefix, diagnostics). */
  purpose: string;
  recycleAfter?: number;
}

/** Harness diagnostic banners (e.g. Codex unknown-model notices) emitted as agent chunks before the reply. */
const HARNESS_NOTICE = /^\s*Model metadata for\s+`[^`]+`\s+not found\.\s*Defaulting to fallback metadata[^.\n]*\.?\s*$/i;

export function stripHelmSecretsEnv(env: Env): Env {
  const out: Env = { ...env };
  for (const k of Object.keys(out)) if (/^HELM_.*(TOKEN|SECRET|KEY)/.test(k)) delete out[k];
  return out;
}

export class BareAcpSession {
  private proc?: AcpProcess;
  private sessionId?: string;
  private cwd?: string;
  private starting?: Promise<void>;
  /** Login the running process was started with. */
  private launch?: HarnessLaunch;
  private turns = 0;
  private promptChars = 0;
  private costSeen = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private active?: { text: string; onToolUse: (tool: string) => void };
  private closed = false;
  label = "ACP";

  constructor(
    private readonly config: BareAcpLaunchConfig,
    private readonly opts: BareAcpSessionOptions,
  ) {
  }

  static keyOf(c: BareAcpLaunchConfig, purpose: string): string {
    return JSON.stringify([c.acpPreset ?? null, c.acpCommand ?? null, c.acpArgs ?? null, c.model, c.effort ?? null, purpose]);
  }

  complete(req: InternalCompletionRequest): Promise<InternalCompletionResult> {
    const run = this.queue.then(() => this.completeNow(req));
    this.queue = run.catch(() => undefined);
    return run;
  }

  close(): void {
    this.closed = true;
    this.recycle();
  }

  private recycle(): void {
    const proc = this.proc;
    const sessionId = this.sessionId;
    if (proc?.alive && sessionId) {
        proc.notify("session/cancel", { sessionId });
    }
    proc?.kill();
    this.launch?.release?.();
    if (this.cwd) rmSync(this.cwd, { recursive: true, force: true });
    this.proc = undefined;
    this.sessionId = undefined;
    this.cwd = undefined;
    this.starting = undefined;
    this.launch = undefined;
    this.turns = 0;
    this.promptChars = 0;
    this.costSeen = 0;
  }

  private async completeNow(req: InternalCompletionRequest): Promise<InternalCompletionResult> {
    if (this.closed) throw new Error("internal ACP session was shut down");
    if (req.signal.aborted) throw abortError(req.signal);
    let rejectStop!: (e: Error) => void;
    const stopped = new Promise<never>((_, reject) => (rejectStop = reject));
    stopped.catch(() => {});
    const onAbort = () => rejectStop(abortError(req.signal));
    req.signal.addEventListener("abort", onAbort, { once: true });
    const race = <T>(p: Promise<T>) => Promise.race([p, stopped]);
    // An own command brings its own login.
    const harness = this.config.acpCommand ? undefined : this.config.acpPreset;
    let launch: HarnessLaunch | undefined;
    try {
      const pendingLaunch = this.opts.access.launch(harness, { chatId: req.chatId });
      let active = await race(pendingLaunch.then((l) => {
        if (req.signal.aborted) l.release?.();
        return l;
      }));
      if (this.launch && sameLaunch(this.launch, active)) {
        active.release?.();
        active = this.launch;
      } else {
        this.recycle();
        this.launch = active;
      }
      launch = active;
      const stop = (tool: string) => rejectStop(new InternalToolUseError(tool));
      try {
        return await this.askOn(active, req, race, stop);
      } catch (e) {
        const refused = harness && harness !== "custom" && !req.signal.aborted && !(e instanceof InternalToolUseError) && isLoginError(e);
        const next = refused ? await race(this.opts.access.afterRefusedLogin(harness, active, { chatId: req.chatId })) : undefined;
        if (!next) throw e;
        this.recycle();
        this.launch = launch = active = next;
        return await this.askOn(active, req, race, stop);
      }
    } catch (e) {
      // Fresh process + session next time (tool use, cancelled, stuck, crashed, or sign-in needed).
      this.active = undefined;
      launch?.release?.();
      this.recycle();
      if (!launch || req.signal.aborted || e instanceof InternalToolUseError || e instanceof InternalBackendUnavailableError || e instanceof HarnessLoginError) throw e;
      throw await this.opts.access.explain(harness, launch, e);
    } finally {
      req.signal.removeEventListener("abort", onAbort);
    }
  }

  private async askOn(launch: HarnessLaunch, req: InternalCompletionRequest, race: <T>(p: Promise<T>) => Promise<T>, onToolUse: (tool: string) => void): Promise<InternalCompletionResult> {
    await race((this.starting ??= this.start(launch)));
    const proc = this.proc;
    const sessionId = this.sessionId;
    if (!proc || !sessionId) throw new Error(`${this.label}: no session`);
    const prompt = [
      this.turns > 0 ? "[New independent request. Ignore every earlier request and reply in this session.]\n" : "",
      req.system,
      "",
      req.user,
    ].join("\n").trim();
    this.active = { text: "", onToolUse };
    const costBefore = this.costSeen;
    const res = await race(acp.prompt(proc, sessionId, [{ type: "text", text: prompt }]));
    const text = this.active.text;
    this.active = undefined;
    this.turns++;
    this.promptChars += prompt.length;
    if (res?.stopReason === "cancelled") throw new Error(`${this.label} cancelled the request`);
    if (res?.stopReason === "refusal") throw new Error(`${this.label} declined the request`);
    const u = res?.usage ?? undefined;
    const costUsd = Math.max(0, this.costSeen - costBefore);
    if (this.turns >= (this.opts.recycleAfter ?? BARE_ACP_RECYCLE_TURNS) || this.promptChars >= BARE_ACP_PROMPT_BUDGET) this.recycle();
    return {
      text,
      harness: `acp:${this.label}`,
      ...(u || costUsd
        ? {
            usage: {
              inputTokens: (u?.inputTokens ?? 0) + (u?.cachedWriteTokens ?? 0),
              outputTokens: (u?.outputTokens ?? 0) + (u?.thoughtTokens ?? 0),
              cachedTokens: u?.cachedReadTokens ?? 0,
              costUsd,
            },
          }
        : {}),
    };
  }

  private async start({ env, args }: HarnessLaunch): Promise<void> {
    const safePurpose = this.opts.purpose.replace(/[^\w-]/g, "_").slice(0, 40) || "internal";
    const cwd = mkdtempSync(join(tmpdir(), `helm-internal-${safePurpose}-`));
    this.cwd = cwd;
    let launch;
    try {
      launch = resolveAcpLaunch({
        provider: "acp",
        model: this.config.model,
        ...(this.config.acpPreset ? { acpPreset: this.config.acpPreset } : {}),
        ...(this.config.acpCommand ? { acpCommand: this.config.acpCommand } : {}),
        ...(this.config.acpArgs ? { acpArgs: this.config.acpArgs } : {}),
        acpCwd: cwd,
      } as ModelConfig, env);
    } catch (e) {
      this.recycle();
      throw new InternalBackendUnavailableError(errorMessage(e));
    }
    this.label = launch.label;
    let proc: AcpProcess;
    try {
      proc = new AcpProcess({
        command: launch.command,
        args: [...launch.args, ...args],
        cwd: launch.cwd,
        env,
        handlers: {
          request: async (method, params) => {
            if (method === "session/request_permission") {
              const p = params as AcpRequestPermissionParams;
              this.active?.onToolUse(String(p.toolCall?.title ?? p.toolCall?.kind ?? "a tool"));
              const reject = (p.options ?? []).find((o) => o.kind === "reject_once") ?? (p.options ?? []).find((o) => o.kind === "reject_always");
              return reject ? { outcome: { outcome: "selected", optionId: reject.optionId } } : { outcome: { outcome: "cancelled" } };
            }
            this.active?.onToolUse(method);
            throw new AcpRpcError(ACP_ERRORS.methodNotFound, `Helm internal completions have no tools (${method} rejected)`);
          },
          notification: (method, params) => {
            if (method !== "session/update") return;
            const n = params as { sessionId?: string; update?: Record<string, any> };
            if (!this.sessionId || n.sessionId !== this.sessionId || !n.update) return;
            const u = n.update;
            if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") {
              const chunk = String(u.content.text ?? "");
              if (this.active && !(this.active.text === "" && HARNESS_NOTICE.test(chunk))) this.active.text += chunk;
            } else if (u.sessionUpdate === "tool_call" && u.kind !== "think") {
              this.active?.onToolUse(String(u.title || u.kind || "a tool"));
            } else if (u.sessionUpdate === "usage_update" && typeof u.cost?.amount === "number" && String(u.cost.currency ?? "USD").toUpperCase() === "USD") {
              this.costSeen = Math.max(this.costSeen, u.cost.amount);
            }
          },
        },
        onExit: ({ code, stderr }) => {
          if (this.proc === proc) {
            this.opts.logger.debug("internal acp session exited", { area: "harness", harness: "acp-internal", purpose: this.opts.purpose, code, stderr: stderr.slice(-300) });
            this.launch?.release?.();
            this.launch = undefined;
            this.proc = undefined;
            this.sessionId = undefined;
            this.starting = undefined;
          }
        },
      });
    } catch (e) {
      this.recycle();
      throw new InternalBackendUnavailableError(`${launch.label}: ${errorMessage(e)}`);
    }
    this.proc = proc;
    try {
      try {
        await acp.initialize(proc, this.opts.clientVersion, 60_000);
      } catch (e) {
        throw new InternalBackendUnavailableError(`${launch.label} failed to start over ACP: ${errorMessage(e)}`);
      }
      let res: AcpNewSessionResult;
      try {
        res = await acp.newSession(proc, launch.cwd, [], 60_000);
      } catch (e) {
        if (e instanceof AcpRpcError && e.code === ACP_ERRORS.authRequired) throw new InternalBackendUnavailableError(`${launch.label} needs you to sign in first`);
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
    const values = (o: AcpConfigOption): string[] => (o.options ?? []).flatMap((x) => ("value" in x ? [x.value] : (x.options ?? []).map((y) => y.value)));
    const { model, effort } = this.config;
    try {
      if (model && model !== ACP_DEFAULT_MODEL) {
        const opt = res.configOptions?.find((o) => o.category === "model");
        if (opt) await acp.setConfigOption(proc, sessionId, opt.id, model);
        else if (res.models) await acp.setModel(proc, sessionId, model);
      }
    } catch {
      // keep the harness's own model
    }
    try {
      const opt = res.configOptions?.find((o) => o.category === "thought_level");
      if (opt && effort) {
        const vals = values(opt);
        const pick = effort === "none" ? ["none", "off", "minimal", "low"].find((v) => vals.includes(v)) : vals.includes(effort) ? effort : undefined;
        if (pick) await acp.setConfigOption(proc, sessionId, opt.id, pick);
      }
    } catch {
      // keep the harness's own effort
    }
  }
}

/** Warm bare sessions keyed by launch config + purpose (one serialized queue each). */
export class BareAcpPool {
  private readonly sessions = new Map<string, BareAcpSession>();

  constructor(private readonly opts: Omit<BareAcpSessionOptions, "purpose">) {}

  complete(config: BareAcpLaunchConfig, purpose: string, req: InternalCompletionRequest): Promise<InternalCompletionResult> {
    const key = BareAcpSession.keyOf(config, purpose);
    let session = this.sessions.get(key);
    if (!session) {
      session = new BareAcpSession(config, { ...this.opts, purpose });
      this.sessions.set(key, session);
    }
    return session.complete(req);
  }

  stop(): void {
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
  }
}

export function abortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const e = new Error(typeof reason === "string" ? reason : "aborted");
  e.name = "AbortError";
  return e;
}
