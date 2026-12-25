import { HelmError, type HelmCore } from "@helm/core";
import {
  emptyAutomationRunTelemetry,
  HELM_MCP_META_KEY,
  AutomationUiSpecSchema,
  ulid,
  type HubAutomationRunReport,
  type HubNPlusOneWarning,
  type AutomationBudget,
  type AutomationLogEntry,
  type AutomationLogLevel,
  type AutomationManifest,
  type AutomationRunRecord,
  type AutomationRunStatus,
  type AutomationRunTelemetry,
  type AutomationSource,
  type AutomationTriggerKind,
  type AutomationUiRenderResult,
  type AutomationUiSpec,
} from "@helm/protocol";
import type { McpCallOptions, McpCallResult } from "../tools/mcp-client";
import type { Logger } from "../util/log";
import { compileAutomation, type AutomationModule } from "./compile";
import { loaderFor } from "./lint";
import type { AutomationStore } from "./store";

/** Thrown inside a run when a budget limit is hit; ends the run with status `budget_exceeded`. */
export class AutomationBudgetExceededError extends Error {
  override readonly name = "AutomationBudgetExceededError";
  constructor(
    message: string,
    readonly limit: "maxMcpCalls" | "maxCallsPerTool" | "maxDurationMs" | "maxRowsReturned" | "nPlusOne",
  ) {
    super(message);
  }
}

/** An MCP tool returned `isError: true`. */
export class AutomationMcpToolError extends Error {
  override readonly name = "AutomationMcpToolError";
  constructor(message: string, readonly serverId: string, readonly tool: string) {
    super(message);
  }
}

export interface AutomationNotification {
  automationId: string;
  automationName: string;
  runId: string;
  title: string;
  body?: string;
  tone?: "neutral" | "accent" | "ok" | "warn" | "danger";
}

export interface AutomationRunnerHubHooks {
  userId(): string | undefined;
  deviceId(): string;
  /** Best-effort; must not throw. */
  reportAutomationRun(report: HubAutomationRunReport): void;
}

export interface AutomationRunnerDeps {
  store: Pick<AutomationStore, "require">;
  core: Pick<HelmCore, "automationRuns" | "automationKv" | "clock">;
  mcp: {
    callTool(serverId: string, tool: string, args?: Record<string, unknown>, opts?: McpCallOptions): Promise<McpCallResult>;
    get(serverId: string): unknown;
  };
  /** This pod's name, used to say where a required MCP server is missing. */
  podName?: string;
  logger?: Logger;
  notify?: (n: AutomationNotification) => void;
  emit?: (topic: string, payload: Record<string, unknown>, source: { automationId: string; runId: string }) => void;
  hub?: AutomationRunnerHubHooks;
  /** Monotonic ms clock for durations / deadlines (tests inject). */
  now?: () => number;
}

export interface AutomationTriggerInput {
  kind: AutomationTriggerKind;
  eventId?: string;
  /** Webhook / cron payload exposed as `ctx.event`. */
  event?: Record<string, unknown>;
}

/**
 * Restricts which MCP servers a run may call (e.g. an agent's `allowedMcpServers`). `deniedMessage`
 * words the failure for the caller (e.g. naming the agent and where to grant access).
 */
export type AutomationServerGuard = ((serverId: string) => boolean) & { deniedMessage?: (serverIds: string[]) => string };

function serverDeniedMessage(guard: AutomationServerGuard, serverIds: string[]): string {
  return guard.deniedMessage?.(serverIds) ?? `MCP server(s) not allowed for this run: ${serverIds.join(", ")}`;
}

interface ExecuteOptions {
  allowServer?: AutomationServerGuard;
  trigger: AutomationTriggerInput;
  input?: Record<string, unknown>;
  entry: "run" | "render" | "onAction";
  action?: { name: string; payload: Record<string, unknown> };
}

interface ExecuteResult {
  record: AutomationRunRecord;
  value: unknown;
  /** `render()` output after an action (UI flows). */
  rendered?: unknown;
  module?: AutomationModule;
}

const MAX_LOGS = 500;
const MAX_LOG_CHARS = 2_000;
const MAX_ERROR_CHARS = 2_000;
const MAX_RESULT_BYTES = 256_000;
const ROW_ARRAY_KEYS = ["items", "rows", "data", "results", "records", "nodes", "edges", "list"];

/** Infer how many rows an MCP payload carried when the server did not say. */
export function inferRows(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  if (value && typeof value === "object") {
    for (const key of ROW_ARRAY_KEYS) {
      const v = (value as Record<string, unknown>)[key];
      if (Array.isArray(v)) return v.length;
    }
  }
  return 0;
}

/** Decode an MCP tool result into a value: structured content, JSON text, or plain text. */
export function decodeMcpResult(result: McpCallResult): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const texts = result.content.filter((c) => c.type === "text" && typeof c.text === "string").map((c) => c.text as string);
  if (texts.length === 1) {
    const text = texts[0] as string;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  if (texts.length > 1) return texts.join("\n");
  return result.content;
}

interface ResponseMeta {
  sqlCount?: number;
  rowsReturned?: number;
  nPlusOne?: { count: number; message: string };
  warnings?: string[];
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined;
}

/**
 * Parse telemetry from an MCP tool response `_meta`.
 * Supports generic top-level `_meta` (`sqlCount`, `rowsReturned`, `nPlusOne`, `warnings`),
 * `_meta.telemetry`, and `_meta.helm` so backend MCP servers never need Helm-specific keys.
 */
export function parseResponseMeta(meta: Record<string, unknown> | undefined): ResponseMeta {
  if (!meta || typeof meta !== "object") return {};
  const nested =
    (meta[HELM_MCP_META_KEY] && typeof meta[HELM_MCP_META_KEY] === "object"
      ? (meta[HELM_MCP_META_KEY] as Record<string, unknown>)
      : meta.telemetry && typeof meta.telemetry === "object"
        ? (meta.telemetry as Record<string, unknown>)
        : undefined);
  const h = nested ?? meta;
  const out: ResponseMeta = {};
  const sql = num(h.sqlCount);
  if (sql !== undefined) out.sqlCount = sql;
  const rows = num(h.rowsReturned);
  if (rows !== undefined) out.rowsReturned = rows;
  const n1 = h.nPlusOne as { count?: unknown; message?: unknown } | undefined;
  if (n1 && typeof n1 === "object") {
    out.nPlusOne = { count: num(n1.count) ?? sql ?? 1, message: typeof n1.message === "string" ? n1.message : "server reported an N+1 query pattern" };
  } else if (h.nPlusOneSuspected === true) {
    const detail = h.nPlusOneDetail;
    out.nPlusOne = {
      count: num((detail as { count?: unknown } | undefined)?.count) ?? sql ?? 1,
      message: typeof detail === "string" ? detail : typeof (detail as { message?: unknown } | undefined)?.message === "string"
        ? (detail as { message: string }).message : "server suspects an N+1 query pattern",
    };
  }
  if (Array.isArray(h.warnings)) out.warnings = h.warnings.filter((w): w is string => typeof w === "string");
  return out;
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function jsonSafe(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    const json = JSON.stringify(value);
    if (json === undefined) return undefined;
    if (json.length > MAX_RESULT_BYTES) return { truncated: true, preview: json.slice(0, 2_000) };
    return JSON.parse(json);
  } catch {
    return { unserializable: String(value) };
  }
}

function errorMessageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Executes Deterministic Automations. Each execution (headless run, UI render, UI action) gets
 * a fresh module instance in a shadowed `AsyncFunction` scope, a typed `ctx`, and a hard
 * budget enforced inside `ctx.mcp.call`: call caps, per-tool N+1 detection, server-reported
 * `_meta.helm` cost telemetry, row caps and a wall-clock deadline. Every execution is
 * recorded in `core.automationRuns` and reported to Helm Hub when connected.
 */
export class AutomationRunner {
  private readonly now: () => number;

  constructor(private readonly deps: AutomationRunnerDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  /** Run a headless (or any) automation's `run(ctx)`. */
  async run(id: string, opts: { trigger?: AutomationTriggerInput; input?: Record<string, unknown>; allowServer?: AutomationServerGuard } = {}): Promise<AutomationRunRecord> {
    const source = this.deps.store.require(id);
    const { record } = await this.execute(source, { trigger: opts.trigger ?? { kind: "manual" }, input: opts.input, entry: "run", allowServer: opts.allowServer });
    return record;
  }

  /** Same as `run` for an already-loaded source. */
  async runSource(source: AutomationSource, opts: { trigger: AutomationTriggerInput; input?: Record<string, unknown> }): Promise<AutomationRunRecord> {
    return (await this.execute(source, { ...opts, entry: "run" })).record;
  }

  /**
   * Cron path. A missing required MCP server fails every tick the same way, so it is recorded once: while the
   * newest stored run already gives this exact reason, the tick is skipped and returns undefined. The state is
   * read from history, so it survives restarts and clears itself once the servers are registered.
   */
  async runScheduled(source: AutomationSource, opts: { trigger: AutomationTriggerInput }): Promise<AutomationRunRecord | undefined> {
    const blocked = this.missingServersError(source.manifest);
    if (blocked && this.deps.core.automationRuns.list({ automationId: source.manifest.id, limit: 1 })[0]?.error === blocked) return undefined;
    return this.runSource(source, opts);
  }

  /** Why this automation cannot run on this pod, or undefined when every required server is registered. Sorted, so the text only depends on the set. */
  private missingServersError(manifest: AutomationManifest): string | undefined {
    const missing = [...new Set(manifest.requiredMcps)].filter((id) => !this.deps.mcp.get(id)).sort();
    if (!missing.length) return undefined;
    const pod = this.deps.podName ? ` (${this.deps.podName})` : "";
    return `required MCP server(s) not registered on this pod${pod}: ${missing.join(", ")}`.slice(0, MAX_ERROR_CHARS);
  }

  /** Render a UI automation. `allowServer` restricts MCP servers (agent renders honor `allowedMcpServers`). */
  async renderUi(id: string, params: Record<string, unknown> = {}, opts: { allowServer?: AutomationServerGuard } = {}): Promise<AutomationUiRenderResult> {
    const source = this.requireUi(id);
    const res = await this.execute(source, { trigger: { kind: "ui_render" }, input: params, entry: "render", allowServer: opts.allowServer });
    return this.uiResult(source, res, res.value);
  }

  async runUiAction(
    id: string, action: string, payload: Record<string, unknown> = {}, params: Record<string, unknown> = {},
    opts: { allowServer?: AutomationServerGuard } = {},
  ): Promise<AutomationUiRenderResult> {
    const source = this.requireUi(id);
    const res = await this.execute(source, {
      trigger: { kind: "ui_action" },
      input: params,
      entry: "onAction",
      action: { name: action, payload },
      allowServer: opts.allowServer,
    });
    return this.uiResult(source, res, res.rendered, res.value);
  }

  private requireUi(id: string): AutomationSource {
    const source = this.deps.store.require(id);
    if (source.manifest.kind !== "ui") throw new HelmError("bad_request", `automation ${id} is headless; use automations.run`);
    return source;
  }

  private uiResult(source: AutomationSource, res: ExecuteResult, rendered: unknown, actionResult?: unknown): AutomationUiRenderResult {
    const mode = source.manifest.uiMode ?? "structured";
    const base = {
      runId: res.record.runId,
      mode,
      telemetry: res.record.telemetry,
      durationMs: res.record.durationMs,
      error: res.record.error ?? null,
    };
    if (res.record.status !== "ok") return base;
    const action = actionResult && typeof actionResult === "object" ? (actionResult as Record<string, unknown>) : undefined;
    const toast = action?.toast as AutomationUiSpec["toast"] | string | undefined;
    const toastSpec = typeof toast === "string" ? { message: toast } : toast;
    try {
      if (mode === "structured") {
        const candidate = action && Array.isArray(action.blocks) ? action : action?.spec ?? rendered;
        if (candidate === undefined) return { ...base, error: "render() returned nothing" };
        const spec = AutomationUiSpecSchema.parse(candidate);
        return { ...base, spec: toastSpec && !spec.toast ? { ...spec, toast: toastSpec } : spec };
      }
      const out = (action?.html !== undefined ? action : rendered) as Record<string, unknown> | string | undefined;
      const html = typeof out === "string" ? out : typeof out?.html === "string" ? out.html : this.sandboxHtml(source);
      const initialData = action && "data" in action ? action.data
        : typeof out === "object" && out && "initialData" in out ? out.initialData
          : typeof out === "object" && out && !("html" in out) ? out : undefined;
      if (!html) return { ...base, error: "sandbox automation has no ui file and render() returned no html" };
      return { ...base, html, ...(initialData !== undefined ? { initialData: jsonSafe(initialData) } : {}) };
    } catch (e) {
      return { ...base, error: `invalid UI from automation: ${errorMessageOf(e)}`.slice(0, 2_000) };
    }
  }

  /** HTML for sandbox mode from the automation's UI file (`.html` verbatim; `.ts/.tsx/.js` transpiled into a module script). */
  private sandboxHtml(source: AutomationSource): string | undefined {
    const ui = source.uiCode;
    const file = source.manifest.uiEntryFile;
    if (ui === undefined || !file) return undefined;
    const loader = loaderFor(file);
    if (!loader) return ui;
    const js = new Bun.Transpiler({ loader, target: "browser" }).transformSync(ui).replace(/<\/script/gi, "<\\/script");
    return `<!doctype html>\n<html><head><meta charset="utf-8"></head><body><div id="root"></div>\n<script type="module">\n${js}\n</script></body></html>`;
  }

  private async execute(source: AutomationSource, opts: ExecuteOptions): Promise<ExecuteResult> {
    const { manifest } = source;
    const budget: AutomationBudget = manifest.budget;
    const runId = `mrun_${ulid()}`;
    const startedAtIso = this.deps.core.clock().toISOString();
    const started = this.now();
    const deadline = started + budget.maxDurationMs;
    const logs: AutomationLogEntry[] = [];
    const telemetry: AutomationRunTelemetry = emptyAutomationRunTelemetry();
    const controller = new AbortController();
    let budgetError: AutomationBudgetExceededError | undefined;
    const fail = (err: AutomationBudgetExceededError): never => {
      budgetError ??= err;
      if (!controller.signal.aborted) controller.abort(err);
      throw err;
    };

    const log = (level: AutomationLogLevel, ...args: unknown[]) => {
      if (logs.length >= MAX_LOGS) return;
      logs.push({ ts: this.deps.core.clock().toISOString(), level, message: args.map(stringify).join(" ").slice(0, MAX_LOG_CHARS) });
    };
    const logFn = Object.assign((...args: unknown[]) => log("info", ...args), {
      debug: (...a: unknown[]) => log("debug", ...a),
      info: (...a: unknown[]) => log("info", ...a),
      warn: (...a: unknown[]) => log("warn", ...a),
      error: (...a: unknown[]) => log("error", ...a),
    });
    const consoleShim = { log: logFn.info, info: logFn.info, debug: logFn.debug, warn: logFn.warn, error: logFn.error };

    const userId = this.deps.hub?.userId();
    const deviceId = this.deps.hub?.deviceId();
    const warnedClient = new Map<string, HubNPlusOneWarning>();

    const callRaw = async (serverId: string, tool: string, args: Record<string, unknown> = {}): Promise<{ result: McpCallResult; value: unknown }> => {
      if (typeof serverId !== "string" || typeof tool !== "string") throw new TypeError("ctx.mcp.call(serverId, toolName, args)");
      if (opts.allowServer && !opts.allowServer(serverId)) throw new Error(serverDeniedMessage(opts.allowServer, [serverId]));
      if (controller.signal.aborted) throw budgetError ?? new Error("automation run aborted");
      const remainingMs = deadline - this.now();
      if (remainingMs <= 0) fail(new AutomationBudgetExceededError(`maxDurationMs (${budget.maxDurationMs}) exceeded`, "maxDurationMs"));
      if (telemetry.mcpCalls + 1 > budget.maxMcpCalls) {
        fail(new AutomationBudgetExceededError(`maxMcpCalls (${budget.maxMcpCalls}) exceeded calling ${serverId}:${tool}`, "maxMcpCalls"));
      }
      const key = `${serverId}:${tool}`;
      const count = (telemetry.callsByTool[key] ?? 0) + 1;
      telemetry.callsByTool[key] = count;
      telemetry.mcpCalls++;
      if (count > budget.maxCallsPerTool) {
        const existing = warnedClient.get(key);
        if (existing) existing.count = count;
        else {
          const warning: HubNPlusOneWarning = {
            serverId, tool, count, source: "client_loop",
            message: `${key} called ${count}× in one run (maxCallsPerTool ${budget.maxCallsPerTool}); batch these calls into one aggregate tool call.`,
          };
          warnedClient.set(key, warning);
          telemetry.nPlusOneWarnings.push(warning);
          log("warn", `N+1 suspected: ${warning.message}`);
        }
        if (budget.blockOnNPlusOne) {
          fail(new AutomationBudgetExceededError(`N+1 blocked: ${key} called more than maxCallsPerTool (${budget.maxCallsPerTool}) times`, "nPlusOne"));
        }
      }
      // Generic convention: remainingCalls counts THIS call (servers refuse < 1), so the last allowed call sends 1.
      // `telemetry.mcpCalls` already includes this call, and the guard above keeps it ≤ maxMcpCalls.
      const remainingCalls = Math.max(1, budget.maxMcpCalls - telemetry.mcpCalls + 1);
      const remainingRows = Math.max(0, budget.maxRowsReturned - telemetry.rowsReturned);
      const timeoutMs = Math.max(1, Math.floor(remainingMs));
      const budgetMeta = { maxRows: remainingRows, timeoutMs, remainingCalls };
      const traceMeta = {
        automationId: manifest.id,
        runId,
        ...(userId ? { userId } : {}),
        ...(deviceId ? { deviceId } : {}),
      };
      const meta = {
        // Generic standard fields so backend MCP servers never need Helm-specific keys.
        budget: budgetMeta,
        trace: traceMeta,
        [HELM_MCP_META_KEY]: {
          ...traceMeta,
          remainingCalls,
          remainingRows,
          deadlineMs: Math.floor(Date.now() + remainingMs),
          budget: { maxRows: remainingRows, timeoutMs },
        },
      };
      let result: McpCallResult;
      try {
        result = await this.deps.mcp.callTool(serverId, tool, args, { meta, timeoutMs: Math.max(1, Math.floor(remainingMs)), signal: controller.signal });
      } catch (e) {
        if (budgetError) throw budgetError;
        if (this.now() >= deadline) fail(new AutomationBudgetExceededError(`maxDurationMs (${budget.maxDurationMs}) exceeded during ${key}`, "maxDurationMs"));
        throw e;
      }
      const value = decodeMcpResult(result);
      const rmeta = parseResponseMeta(result._meta ?? result.meta);
      if (rmeta.sqlCount !== undefined) telemetry.sqlCount += rmeta.sqlCount;
      telemetry.rowsReturned += rmeta.rowsReturned ?? inferRows(value);
      for (const w of rmeta.warnings ?? []) log("warn", `${key}: ${w}`);
      if (rmeta.nPlusOne) {
        const warning: HubNPlusOneWarning = {
          serverId, tool, count: rmeta.nPlusOne.count, source: "server_meta",
          message: `${key}: ${rmeta.nPlusOne.message}`.slice(0, 500),
        };
        telemetry.nPlusOneWarnings.push(warning);
        log("warn", `Backend N+1 reported: ${warning.message}`);
        if (budget.blockOnNPlusOne) fail(new AutomationBudgetExceededError(`N+1 blocked: ${warning.message}`, "nPlusOne"));
      }
      if (telemetry.rowsReturned > budget.maxRowsReturned) {
        fail(new AutomationBudgetExceededError(`maxRowsReturned (${budget.maxRowsReturned}) exceeded: ${telemetry.rowsReturned} rows`, "maxRowsReturned"));
      }
      if (result.isError) {
        const text = typeof value === "string" ? value : stringify(value);
        throw new AutomationMcpToolError(`${key} failed: ${text}`.slice(0, 1_000), serverId, tool);
      }
      return { result, value };
    };

    const kv = this.deps.core.automationKv;
    const ctx = Object.freeze({
      automation: Object.freeze({ id: manifest.id, name: manifest.name, version: manifest.version, scope: manifest.scope }),
      runId,
      trigger: Object.freeze({ kind: opts.trigger.kind, ...(opts.trigger.eventId ? { eventId: opts.trigger.eventId } : {}) }),
      event: opts.trigger.event ?? null,
      input: opts.input ?? {},
      params: opts.input ?? {},
      budget: Object.freeze({ ...budget }),
      signal: controller.signal,
      user: Object.freeze({ ...(userId ? { id: userId } : {}), ...(deviceId ? { deviceId } : {}) }),
      now: () => this.deps.core.clock(),
      mcp: Object.freeze({
        call: async (serverId: string, tool: string, args?: Record<string, unknown>) => (await callRaw(serverId, tool, args)).value,
        callRaw: async (serverId: string, tool: string, args?: Record<string, unknown>) => {
          const { result, value } = await callRaw(serverId, tool, args);
          return { value, content: result.content, isError: !!result.isError, meta: result._meta ?? result.meta ?? null };
        },
      }),
      kv: Object.freeze({
        get: async <T>(key: string, fallback?: T) => kv.get<T | undefined>(manifest.id, key, fallback),
        set: async <T>(key: string, value: T) => kv.set(manifest.id, key, value),
        delete: async (key: string) => kv.delete(manifest.id, key),
        list: async (prefix?: string) => kv.list(manifest.id, prefix),
      }),
      notify: async (msg: string | { title: string; body?: string; tone?: AutomationNotification["tone"] }) => {
        const n = typeof msg === "string" ? { title: msg } : msg;
        if (!n?.title) throw new TypeError("ctx.notify needs a title");
        log("info", `notify: ${n.title}`);
        this.deps.notify?.({
          automationId: manifest.id, automationName: manifest.name, runId,
          title: String(n.title).slice(0, 200),
          ...(n.body ? { body: String(n.body).slice(0, 2_000) } : {}),
          ...(n.tone ? { tone: n.tone } : {}),
        });
      },
      emit: async (topic: string, payload: Record<string, unknown> = {}) => {
        if (typeof topic !== "string" || !topic.trim()) throw new TypeError("ctx.emit needs a topic");
        log("debug", `emit: ${topic}`);
        this.deps.emit?.(topic.trim(), (jsonSafe(payload) ?? {}) as Record<string, unknown>, { automationId: manifest.id, runId });
      },
      log: logFn,
    });

    let status: AutomationRunStatus = "ok";
    let error: string | null = null;
    let value: unknown;
    let rendered: unknown;
    let module: AutomationModule | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const blocked = this.missingServersError(manifest);
      if (blocked) throw new Error(blocked);
      const denied = opts.allowServer ? manifest.requiredMcps.filter((id) => !opts.allowServer!(id)) : [];
      if (denied.length) throw new Error(serverDeniedMessage(opts.allowServer!, denied));
      const factory = compileAutomation(source.code, manifest.entryFile);
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const err = new AutomationBudgetExceededError(`maxDurationMs (${budget.maxDurationMs}) exceeded`, "maxDurationMs");
          budgetError ??= err;
          controller.abort(err);
          reject(err);
        }, Math.max(1, deadline - this.now()));
      });
      const work = (async () => {
        module = await factory(consoleShim);
        if (opts.entry === "run") {
          if (typeof module.run !== "function") throw new Error(`automation ${manifest.id} does not export run(ctx)`);
          value = await module.run(ctx);
        } else if (opts.entry === "render") {
          if (typeof module.render !== "function") {
            if (manifest.uiMode === "sandbox" && source.uiCode !== undefined) value = undefined;
            else throw new Error(`automation ${manifest.id} does not export render(ctx)`);
          } else value = await module.render(ctx);
        } else {
          if (typeof module.onAction !== "function") throw new Error(`automation ${manifest.id} does not export onAction(action, payload, ctx)`);
          value = await module.onAction(opts.action!.name, opts.action!.payload, ctx);
          const v = value as Record<string, unknown> | undefined;
          const needsRender = !(v && (Array.isArray(v.blocks) || v.spec !== undefined || typeof v.html === "string"));
          if (needsRender && typeof module.render === "function") rendered = await module.render(ctx);
        }
      })();
      work.catch(() => undefined);
      await Promise.race([work, timeout]);
      if (budgetError) throw budgetError;
    } catch (e) {
      const err = budgetError ?? e;
      status = err instanceof AutomationBudgetExceededError ? "budget_exceeded" : "error";
      error = errorMessageOf(err).slice(0, MAX_ERROR_CHARS);
      log("error", error);
    } finally {
      clearTimeout(timer);
      if (!controller.signal.aborted) controller.abort(new Error("automation run finished"));
    }

    const durationMs = Math.max(0, Math.round(this.now() - started));
    const record: AutomationRunRecord = {
      runId,
      automationId: manifest.id,
      automationName: manifest.name,
      triggerKind: opts.trigger.kind,
      triggerEventId: opts.trigger.eventId ?? null,
      status,
      startedAt: startedAtIso,
      finishedAt: this.deps.core.clock().toISOString(),
      durationMs,
      logs,
      telemetry,
      error,
    };
    if (opts.entry === "run" && status === "ok" && value !== undefined) record.resultJson = jsonSafe(value);
    else if (opts.entry === "onAction") record.resultJson = jsonSafe({ action: opts.action?.name });
    const saved = this.recordRun(record, manifest);
    return { record: saved, value, rendered, module };
  }

  private recordRun(record: AutomationRunRecord, manifest: AutomationManifest): AutomationRunRecord {
    let saved = record;
    try {
      saved = this.deps.core.automationRuns.record(record);
    } catch (e) {
      this.deps.logger?.warn("automation run record failed", { automationId: manifest.id, error: errorMessageOf(e) });
    }
    if (this.deps.hub) {
      try {
        const userId = this.deps.hub.userId();
        this.deps.hub.reportAutomationRun({
          runId: record.runId,
          automationId: record.automationId,
          automationName: record.automationName,
          ...(userId ? { userId } : {}),
          deviceId: this.deps.hub.deviceId(),
          triggerKind: record.triggerKind,
          status: record.status,
          startedAt: record.startedAt,
          finishedAt: record.finishedAt,
          durationMs: record.durationMs,
          mcpCalls: record.telemetry.mcpCalls,
          rowsReturned: record.telemetry.rowsReturned,
          sqlCount: record.telemetry.sqlCount,
          nPlusOneWarnings: record.telemetry.nPlusOneWarnings,
          error: record.error ?? null,
        });
      } catch (e) {
        this.deps.logger?.debug("automation run hub report failed", { error: errorMessageOf(e) });
      }
    }
    return saved;
  }
}
