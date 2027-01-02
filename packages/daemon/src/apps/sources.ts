import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HelmCore } from "@helm/core";
import {
  type AppConnectionMatch,
  type AppDoc,
  type AppSourceErrorKind,
  type AppSourceState,
  type AppsPageInput,
  type AppsPageResult,
  type AppToolSource,
  type AppScriptSource,
  AutomationUiSpecSchema,
  buildQueryCall,
  extractCurrencyFromText,
  hashAppDoc,
  HELM_MCP_META_KEY,
  normalizeQueryResult,
  type PageId,
  planPageQueries,
  type QueryId,
  readCurrencyFromRecord,
  readField,
  resolvePageParams,
  STUDIO_DEFAULT_PAGE_SIZE,
  STUDIO_LIMITS,
  type StudioPageState,
  type StudioQuery,
  type StudioRow,
  type StudioToolCall,
  toPlainError,
  ulid,
} from "@helm/protocol";
import { decodeMcpResult, inferRows, parseResponseMeta } from "../automations/runner";
import type { AutomationStore } from "../automations/store";
import { loaderFor } from "../automations/lint";
import type { McpCallOptions, McpCallResult, McpServerConfig, McpToolInfo } from "../tools/mcp-client";
import { McpOAuthError, type McpOAuthManager } from "../tools/mcp-oauth";
import { stripeListResult, stripeResources } from "./stripe";
import { AppAnswerCache, hashSourceArgs } from "./answer-cache";
import { AppMcpDoorError, callAppMcpTool, mapDoorErrorCode, slotProblemForMatch } from "./mcp-door";
import { getActivePartRecalls, getWholeAppRecall } from "./recalls";
import { AppSchemaWatch, checkToolArgsAgainstSchema, detectOutputFieldDrift } from "./schema-watch";

/** Canonical read-only KV namespace for a Helm App's script sources (keyed strictly by app id). */
export function appScriptKvNamespace(appId: string): string {
  return `appkv:${appId}`;
}

export interface RuntimeMcpClient {
  get(serverId: string): McpServerConfig | undefined;
  list(): McpServerConfig[];
  discoverTools(serverId: string, opts?: { refresh?: boolean; timeoutMs?: number; signal?: AbortSignal }): Promise<McpToolInfo[]>;
  callTool(serverId: string, tool: string, args?: Record<string, unknown>, opts?: McpCallOptions): Promise<McpCallResult>;
  cachedTools?(serverId: string): readonly McpToolInfo[] | undefined;
}

export interface SourcesRuntimeDeps {
  core: HelmCore;
  mcp: RuntimeMcpClient;
  mcpOAuth?: Pick<McpOAuthManager, "status" | "hasTokens">;
  automationStore?: Pick<AutomationStore, "get">;
  answerCache: AppAnswerCache;
  schemaWatch: AppSchemaWatch;
  clock: () => Date;
  identity?: { userId(): string | undefined; deviceId(): string | undefined };
  /** Optional hook invoked immediately as each individual source resolves (before slower sources finish). */
  onSourceReady?: (event: { appId: string; pageId: string; queryId: string; state: AppSourceState }) => void;
  /** Optional custom script loader for tests/embedded script sources when not using AutomationStore. */
  loadScript?: (automationId: string) => {
    code: string;
    entryFile?: string;
    approved?: boolean;
    scope?: "personal" | "shared";
    budget?: { maxMcpCalls?: number; maxCallsPerTool?: number; maxRowsReturned?: number; maxDurationMs?: number };
  } | null;
  /** Page load wall-clock timeout in ms (default 30_000). */
  pageTimeoutMs?: number;
}

const DEFAULT_PAGE_TIMEOUT_MS = 30_000;
const DEFAULT_SCRIPT_MAX_CALLS = 6;
const DEFAULT_SCRIPT_MAX_CALLS_PER_TOOL = 3;
const DEFAULT_SCRIPT_MAX_ROWS = 1_000;
const DEFAULT_SCRIPT_TIMEOUT_MS = 10_000;

// ---------------------------------------------------------------------------
// Connection matching (company auto-match vs personal ask-once consent)
// ---------------------------------------------------------------------------

export function normalizeConnectionSlotId(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+/, "").slice(0, 48);
}

/**
 * Resolve a script's `serverId` strictly against the app's declared connection slots.
 * Never allows reaching an undeclared MCP server; handles slot id, normalized id, bound id, or display name.
 */
export function resolveDeclaredSlotMatch(
  matches: readonly AppConnectionMatch[],
  slotOrId: string,
): AppConnectionMatch | undefined {
  const direct = matches.find((m) => m.slot === slotOrId);
  if (direct) return direct;
  const norm = normalizeConnectionSlotId(slotOrId);
  const byNorm = matches.find((m) => m.slot === norm);
  if (byNorm) return byNorm;
  const byBound = matches.find((m) => m.boundConnectionId === slotOrId);
  if (byBound) return byBound;
  const lower = slotOrId.trim().toLowerCase();
  return matches.find((m) => m.name.trim().toLowerCase() === lower);
}

/** True when a query on `pageId` feeds a `type: "blocks"` component. */
export function isQueryBoundToBlocks(doc: AppDoc, pageId: PageId, qid: QueryId): boolean {
  const page = doc.pages[pageId];
  if (!page) return false;
  for (const c of Object.values(doc.components)) {
    if (c.type === "blocks" && c.query === qid) return true;
  }
  return false;
}

/** Normalize an HTTP(S) URL for matching a connection slot to a registered MCP server. */
export function normalizeServerUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url.trim());
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}`;
  } catch {
    return null;
  }
}

/** Collect every connection slot referenced anywhere in an AppDoc. */
export function collectAppSlots(doc: AppDoc): Map<string, { name: string; why: string; url?: string; template?: string }> {
  const slots = new Map<string, { name: string; why: string; url?: string; template?: string }>();
  for (const [slot, meta] of Object.entries(doc.connections ?? {})) {
    slots.set(slot, {
      name: meta.name,
      why: meta.why,
      ...(meta.url ? { url: meta.url } : {}),
      ...(meta.template ? { template: meta.template } : {}),
    });
  }
  const addRef = (slot: string | undefined) => {
    if (!slot || slots.has(slot)) return;
    const label = slot.replace(/[-_]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());
    slots.set(slot, { name: label, why: `Used by this app's data and actions.`, template: slot });
  };
  for (const q of Object.values(doc.queries)) {
    if (q.kind !== "script") addRef(q.connection);
  }
  for (const c of Object.values(doc.components)) {
    if (c.type === "table") {
      if (c.batchAction) addRef(c.batchAction.connection);
      for (const b of c.rowButtons ?? []) if (b.action) addRef(b.action.connection);
    } else if (c.type === "detail") {
      for (const a of c.actions ?? []) addRef(a.connection);
    } else if (c.type === "form") {
      addRef(c.connection);
      for (const f of c.fields) if (f.lookup) addRef(f.lookup.connection);
    } else if (c.type === "recordHistory" || c.type === "recordComments") {
      addRef(c.connection);
    } else if (c.type === "widget" && c.kind === "button" && c.toolAction) {
      addRef(c.toolAction.connection);
    }
  }
  for (const a of Object.values(doc.actions ?? {})) addRef(a.connection);
  return slots;
}

/** Return the set of MCP server IDs that came from the active company setup. */
export function companyConnectionIds(core: HelmCore, servers: readonly McpServerConfig[]): Set<string> {
  const fromCompany = new Set<string>();
  const setupConns = core.setupItems.list({ kind: "connection", state: "on" });
  const companyUrls = new Set<string>();
  for (const item of setupConns) {
    fromCompany.add(item.itemId);
    const base = item.base as Record<string, unknown> | null;
    if (base && typeof base === "object") {
      if (typeof base.id === "string") fromCompany.add(base.id);
      const norm = normalizeServerUrl(typeof base.url === "string" ? base.url : undefined);
      if (norm) companyUrls.add(norm);
    }
  }
  for (const s of servers) {
    const norm = normalizeServerUrl(s.url);
    if (norm && companyUrls.has(norm)) fromCompany.add(s.id);
  }
  return fromCompany;
}

function serverNeedsSignIn(server: McpServerConfig, mcpOAuth?: Pick<McpOAuthManager, "status" | "hasTokens">): boolean {
  if (!mcpOAuth || server.transport !== "http" || server.oauth?.enabled !== true) return false;
  const st = mcpOAuth.status(server.id);
  return st?.state === "disconnected" || st?.state === "expired" || st?.state === "error" || !mcpOAuth.hasTokens(server.id);
}

/**
 * Match every connection slot of an AppDoc against the person's local MCP connections.
 *
 * Rules (per apps-contract.md ▸R):
 * - A remembered `slotBindings[slot]` wins if the server still exists.
 * - Otherwise auto-match ONLY to connections from the company setup (asking when ambiguous).
 * - For any personal connection (or a new slot not backed by a company connection), return
 *   `needs_consent` with candidates so the UI asks the person once before reading and saves
 *   the binding via `apps.bindSlot`.
 * - If nothing matches, return `missing`.
 */
export function matchAppConnections(
  doc: AppDoc,
  slotBindings: Readonly<Record<string, string>>,
  deps: Pick<SourcesRuntimeDeps, "core" | "mcp" | "mcpOAuth">,
): AppConnectionMatch[] {
  const servers = deps.mcp.list().filter((s) => s.enabled);
  const companyIds = companyConnectionIds(deps.core, servers);
  const slots = collectAppSlots(doc);
  const matches: AppConnectionMatch[] = [];

  for (const [slot, spec] of slots.entries()) {
    const boundId = slotBindings[slot];
    const boundServer = boundId ? servers.find((s) => s.id === boundId) : undefined;
    if (boundServer) {
      matches.push({
        slot,
        name: spec.name,
        why: spec.why,
        ...(spec.url ? { url: spec.url } : {}),
        ...(spec.template ? { template: spec.template } : {}),
        state: serverNeedsSignIn(boundServer, deps.mcpOAuth) ? "needs_signin" : "matched",
        boundConnectionId: boundServer.id,
        candidates: [
          {
            id: boundServer.id,
            name: boundServer.name || boundServer.id,
            ...(boundServer.url ? { url: boundServer.url } : {}),
            fromCompany: companyIds.has(boundServer.id),
          },
        ],
      });
      continue;
    }

    const wantedUrl = normalizeServerUrl(spec.url);
    const matching = servers.filter((s) => {
      if (wantedUrl && normalizeServerUrl(s.url) === wantedUrl) return true;
      if (spec.template && (s.id === spec.template || s.name.toLowerCase() === spec.template.toLowerCase())) return true;
      if (s.id === slot || s.name.toLowerCase() === spec.name.toLowerCase()) return true;
      return false;
    });

    const candidates = matching.map((s) => ({
      id: s.id,
      name: s.name || s.id,
      ...(s.url ? { url: s.url } : {}),
      fromCompany: companyIds.has(s.id),
    }));

    const companyMatches = matching.filter((s) => companyIds.has(s.id));
    if (companyMatches.length === 1) {
      const winner = companyMatches[0]!;
      matches.push({
        slot,
        name: spec.name,
        why: spec.why,
        ...(spec.url ? { url: spec.url } : {}),
        ...(spec.template ? { template: spec.template } : {}),
        state: serverNeedsSignIn(winner, deps.mcpOAuth) ? "needs_signin" : "matched",
        boundConnectionId: winner.id,
        candidates,
      });
    } else if (companyMatches.length > 1) {
      matches.push({
        slot,
        name: spec.name,
        why: spec.why,
        ...(spec.url ? { url: spec.url } : {}),
        ...(spec.template ? { template: spec.template } : {}),
        state: "ambiguous",
        candidates: candidates.filter((c) => c.fromCompany),
      });
    } else if (matching.length >= 1) {
      // Personal connection(s) match — never auto-read without asking once.
      matches.push({
        slot,
        name: spec.name,
        why: spec.why,
        ...(spec.url ? { url: spec.url } : {}),
        ...(spec.template ? { template: spec.template } : {}),
        state: "needs_consent",
        candidates,
      });
    } else {
      matches.push({
        slot,
        name: spec.name,
        why: spec.why,
        ...(spec.url ? { url: spec.url } : {}),
        ...(spec.template ? { template: spec.template } : {}),
        state: "missing",
        candidates: [],
      });
    }
  }

  return matches;
}

// ---------------------------------------------------------------------------
// Error classification (plain, kind, short English for non-technical people)
// ---------------------------------------------------------------------------

export interface ClassifiedError {
  kind: AppSourceErrorKind;
  message: string;
  details?: string;
  schemaDiff?: string;
  canRetry: boolean;
  canFixWithHelm: boolean;
}

export function extractStructuredError(value: unknown): {
  code?: string;
  message?: string;
  fields?: Record<string, string>;
} {
  if (typeof value === "string") return { message: value };
  if (!value || typeof value !== "object") return {};
  const obj = value as Record<string, unknown>;
  const err = obj.error;
  if (typeof err === "string") return { message: err };
  if (err && typeof err === "object") {
    const e = err as Record<string, unknown>;
    const fields =
      e.fields && typeof e.fields === "object" && !Array.isArray(e.fields)
        ? Object.fromEntries(
            Object.entries(e.fields as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
          )
        : undefined;
    return {
      ...(typeof e.code === "string" ? { code: e.code } : {}),
      ...(typeof e.message === "string" ? { message: e.message } : {}),
      ...(fields && Object.keys(fields).length > 0 ? { fields } : {}),
    };
  }
  if (typeof obj.message === "string") return { message: obj.message };
  return {};
}

export function classifyMcpFailure(
  label: string,
  err: unknown,
  opts: { structured?: { code?: string; message?: string }; schemaDiff?: string } = {},
): ClassifiedError {
  const raw = opts.structured?.message ?? (err instanceof Error ? err.message : String(err ?? ""));
  const plain = toPlainError(raw || err, {
    subject: label,
    ...(opts.structured?.code ? { code: opts.structured.code } : {}),
    ...(opts.schemaDiff ? { schemaDiff: opts.schemaDiff } : {}),
    ...(err instanceof McpOAuthError ? { kind: "not_signed_in" } : {}),
  });
  return {
    kind: plain.kind,
    message: plain.message,
    ...(plain.details ? { details: plain.details } : {}),
    ...(plain.schemaDiff ? { schemaDiff: plain.schemaDiff } : {}),
    canRetry: plain.canRetry,
    canFixWithHelm: plain.canFixWithHelm,
  };
}

function decodeAndValidateMcpResult(
  rawResult: McpCallResult,
  slotLabel: string,
): { ok: true; value: unknown } | { ok: false; error: ClassifiedError } {
  if (rawResult.structuredContent !== undefined) {
    return { ok: true, value: rawResult.structuredContent };
  }
  const texts = rawResult.content
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text as string);
  if (texts.length === 1) {
    const text = texts[0]!;
    const trimmed = text.trim();
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch {
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        return {
          ok: false,
          error: classifyMcpFailure(slotLabel, new Error(`Truncated JSON response: ${trimmed.slice(0, 180)}`)),
        };
      }
      return { ok: true, value: text };
    }
  }
  if (texts.length > 1) {
    const joined = texts.join("\n");
    const trimmed = joined.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return { ok: true, value: JSON.parse(joined) };
      } catch {
        return {
          ok: false,
          error: classifyMcpFailure(slotLabel, new Error(`Truncated JSON response: ${trimmed.slice(0, 180)}`)),
        };
      }
    }
    return { ok: true, value: joined };
  }
  return { ok: true, value: rawResult.content };
}

function extractValidatedRowList(
  list: readonly unknown[],
  slotLabel: string,
): { ok: true; rows: StudioRow[] } | { ok: false; error: ClassifiedError } {
  const rows: StudioRow[] = [];
  for (const item of list) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return {
        ok: false,
        error: classifyMcpFailure(slotLabel, new Error("Unexpected shape: corrupt row in response")),
      };
    }
    rows.push(item as StudioRow);
  }
  return { ok: true, rows };
}

function queryExpectsRows(doc: AppDoc, queryId: QueryId): boolean {
  for (const comp of Object.values(doc.components)) {
    if (comp.type === "table") {
      if (comp.query === queryId || comp.columns.some((c) => c.from === queryId)) return true;
    } else if (comp.type === "detail" || comp.type === "media" || comp.type === "custom") {
      if (comp.query === queryId) return true;
    } else if (comp.type === "widget" && "query" in comp && comp.query === queryId) {
      if (
        comp.kind === "list" ||
        comp.kind === "cards" ||
        comp.kind === "kanban" ||
        comp.kind === "barChart" ||
        comp.kind === "lineChart" ||
        comp.kind === "areaChart" ||
        comp.kind === "pieChart" ||
        comp.kind === "donutChart" ||
        comp.kind === "map" ||
        comp.kind === "calendar" ||
        comp.kind === "timeline" ||
        comp.kind === "recordTabs" ||
        comp.kind === "accordion" ||
        comp.kind === "tagList"
      ) {
        return true;
      }
    }
  }
  return false;
}

async function raceWithDeadline<T>(
  promise: Promise<T>,
  deadline: number,
  label: string,
  signal?: AbortSignal,
): Promise<T> {
  // Always observe the underlying promise so an early abort/timeout never triggers an unhandled rejection.
  promise.catch(() => {});
  if (signal?.aborted) throw new Error("Page load was cancelled.");
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error(`${label} timed out`);
  return await new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new Error("Page load was cancelled."));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`${label} timed out`));
    }, Math.max(1, remaining));
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (v) => { cleanup(); resolve(v); },
      (e) => { cleanup(); reject(e); },
    );
  });
}

// ---------------------------------------------------------------------------
// Isolated `script` source runner (child subprocess + zero-host-object node:vm)
// ---------------------------------------------------------------------------

/**
 * Code executed inside the isolated child Bun subprocess.
 *
 * Security model:
 * 1. Spawned with `env: {}` and an empty temp `cwd` (no secrets, tokens, HOME, or PATH).
 * 2. Deletes network/process globals in the child before running anything.
 * 3. Evaluates the user script inside `node:vm` with `codeGeneration: { strings: false, wasm: false }`
 *    so `eval`, `new Function`, `constructor.constructor`, `WebAssembly`, and dynamic `import()` are blocked.
 * 4. ZERO host objects, host functions, host Promises, or host Errors ever enter the VM context.
 *    Communication crosses the VM boundary strictly as primitive strings through a VM-owned
 *    `__outbox` array and a VM-owned `__deliver(jsonString)` function.
 * 5. Parent process enforces read-only tools, call/N+1/row budgets, and SIGKILL on timeout.
 */
const ISOLATED_CHILD_RUNNER = `
import vm from "node:vm";

const stdin = process.stdin;
const stdout = process.stdout;
const exit = process.exit.bind(process);

// Strip ambient network/runtime globals inside the child itself as defense in depth.
for (const key of ["fetch", "WebSocket", "XMLHttpRequest", "EventSource", "Bun", "require"]) {
  try { delete globalThis[key]; } catch {}
}

let buf = "";
let payload = null;
const pendingDeliver = [];
let vmDeliver = null;
let vmDrain = null;
let vmDone = false;

function sendLine(obj) {
  stdout.write(JSON.stringify(obj) + "\\n");
}

stdin.setEncoding("utf8");
stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.type === "init") {
      payload = msg;
      startVm(msg);
    } else if (msg.type === "mcp_reply" || msg.type === "kv_reply") {
      const str = JSON.stringify(msg);
      if (vmDeliver) {
        try { vmDeliver(str); } catch {}
      } else {
        pendingDeliver.push(str);
      }
    }
  }
});

function startVm(init) {
  const ctxObj = Object.create(null);
  const context = vm.createContext(ctxObj, {
    codeGeneration: { strings: false, wasm: false },
  });

  // Bootstrap an isolated, read-only VM bridge inside a closed IIFE.
  // Zero bridge names exist in globalThis or user code's lexical scope, and
  // VM built-in prototypes + globals + ctx are frozen before user code runs.
  const bootstrap = \`
    (function () {
      "use strict";
      const ObjectFreeze = Object.freeze;
      const ObjectCreate = Object.create;
      const ObjectDefineProperty = Object.defineProperty;
      const ObjectGetOwnPropertyNames = Object.getOwnPropertyNames;
      const ArrayIsArray = Array.isArray;
      const ArrayPush = Function.prototype.call.bind(Array.prototype.push);
      const ArraySplice = Function.prototype.call.bind(Array.prototype.splice);
      const JSONStringify = JSON.stringify;
      const JSONParse = JSON.parse;
      const MapCtor = Map;
      const MapGet = Function.prototype.call.bind(Map.prototype.get);
      const MapSet = Function.prototype.call.bind(Map.prototype.set);
      const MapDelete = Function.prototype.call.bind(Map.prototype.delete);
      const PromiseCtor = Promise;
      const PromiseResolve = Promise.resolve.bind(Promise);
      const DateCtor = Date;
      const ErrorCtor = Error;
      const TypeErrorCtor = TypeError;

      const outbox = [];
      const pending = new MapCtor();
      let seq = 0;

      const logs = [];
      const pushLog = (...a) => {
        if (logs.length < 100) {
          ArrayPush(logs, a.map(String).join(" ").slice(0, 500));
        }
      };

      const frozenConsole = ObjectFreeze({
        debug: pushLog,
        log: pushLog,
        info: pushLog,
        warn: pushLog,
        error: pushLog,
      });
      try {
        ObjectDefineProperty(globalThis, "console", {
          value: frozenConsole,
          writable: false,
          enumerable: false,
          configurable: false,
        });
      } catch {}

      function deepFreeze(val) {
        if (!val || typeof val !== "object") return val;
        if (ArrayIsArray(val)) {
          for (let i = 0; i < val.length; i++) deepFreeze(val[i]);
        } else {
          const keys = ObjectGetOwnPropertyNames(val);
          for (let i = 0; i < keys.length; i++) deepFreeze(val[keys[i]]);
        }
        return ObjectFreeze(val);
      }

      // Freeze built-in prototypes and constructors so user code cannot tamper with shared intrinsics.
      for (const target of [
        Object.prototype,
        Array.prototype,
        Function.prototype,
        Promise.prototype,
        String.prototype,
        Number.prototype,
        Boolean.prototype,
        Map.prototype,
        Set.prototype,
        RegExp.prototype,
        Error.prototype,
        Date.prototype,
        JSON,
        Math,
        Object,
        Array,
        Promise,
        Map,
        Set,
        Date,
        RegExp,
        Error,
        TypeError,
        Reflect,
        Proxy,
      ]) {
        try { ObjectFreeze(target); } catch {}
      }

      function drain() {
        if (outbox.length === 0) return "";
        const copy = ArraySplice(outbox, 0, outbox.length);
        return JSONStringify(copy);
      }

      function deliver(raw) {
        const msg = JSONParse(String(raw));
        const entry = MapGet(pending, msg.id);
        if (!entry) return;
        MapDelete(pending, msg.id);
        if (msg.ok) {
          if (entry.kvGet) entry.resolve(msg.found ? msg.value : entry.fallback);
          else entry.resolve(msg.value);
        } else {
          entry.reject(new ErrorCtor(String(msg.error || "Call failed")));
        }
      }

      function makeCtx(metaJson) {
        const meta = JSONParse(metaJson);
        const input = deepFreeze(meta.input && typeof meta.input === "object" ? meta.input : {});
        const logFn = Object.assign((...a) => pushLog(...a), {
          debug: pushLog,
          info: pushLog,
          warn: pushLog,
          error: pushLog,
        });
        ObjectFreeze(logFn);
        const sendMcp = (serverId, tool, args, raw) => new PromiseCtor((resolve, reject) => {
          if (typeof serverId !== "string" || typeof tool !== "string") {
            reject(new TypeErrorCtor("ctx.mcp.call(connection, tool, args) requires strings"));
            return;
          }
          const id = ++seq;
          MapSet(pending, id, { resolve, reject });
          ArrayPush(outbox, {
            type: "mcp_call",
            id,
            serverId,
            tool,
            args: args && typeof args === "object" ? args : {},
            raw: Boolean(raw),
          });
        });
        return ObjectFreeze({
          automation: deepFreeze(meta.automation || { id: "", name: "", version: 1, scope: "personal" }),
          user: deepFreeze(meta.user || {}),
          budget: deepFreeze(meta.budget || {}),
          input,
          params: input,
          now: () => new DateCtor(meta.nowIso || DateCtor.now()),
          mcp: ObjectFreeze({
            call(serverId, tool, args) { return sendMcp(serverId, tool, args, false); },
            callRaw(serverId, tool, args) { return sendMcp(serverId, tool, args, true); },
          }),
          kv: ObjectFreeze({
            get(key, fallback) {
              return new PromiseCtor((resolve, reject) => {
                if (typeof key !== "string" || !key) { reject(new TypeErrorCtor("ctx.kv.get(key) requires a string key")); return; }
                const id = ++seq;
                MapSet(pending, id, { resolve, reject, kvGet: true, fallback });
                ArrayPush(outbox, { type: "kv_op", id, op: "get", key });
              });
            },
            list(prefix) {
              return new PromiseCtor((resolve, reject) => {
                const id = ++seq;
                MapSet(pending, id, { resolve, reject });
                ArrayPush(outbox, { type: "kv_op", id, op: "list", prefix: typeof prefix === "string" ? prefix : undefined });
              });
            },
          }),
          notify(msg) {
            const title = typeof msg === "string" ? msg : (msg && typeof msg.title === "string" ? msg.title : "");
            if (title) pushLog("notify:", title);
            return PromiseResolve();
          },
          log: logFn,
        });
      }

      function finishOk(val) {
        let json = "null";
        try { json = JSONStringify({ type: "done", ok: true, value: val === undefined ? null : val, logs }); }
        catch (e) { json = JSONStringify({ type: "done", ok: false, error: "Script returned a non-JSON value." }); }
        ArrayPush(outbox, { type: "__raw_done", json });
      }

      function finishErr(err) {
        const message = err && typeof err === "object" && typeof err.message === "string" ? err.message : String(err);
        ArrayPush(outbox, { type: "__raw_done", json: JSONStringify({ type: "done", ok: false, error: message, logs }) });
      }

      function start(loadUserModule, metaJson, mode) {
        PromiseResolve()
          .then(() => {
            const mods = loadUserModule();
            const fn = mode === "render" ? (mods.render || mods.run) : (mods.run || mods.render);
            if (typeof fn !== "function") {
              throw new ErrorCtor(
                mode === "render"
                  ? "Script source must export a render(ctx) or run(ctx) function."
                  : "Script source must export a run(ctx) function."
              );
            }
            const ctx = makeCtx(metaJson);
            return fn(ctx);
          })
          .then(finishOk, finishErr);
      }

      return ObjectFreeze({ drain, deliver, start });
    })();
  \`;

  let bridge;
  try {
    bridge = vm.runInContext(bootstrap, context, { timeout: init.timeoutMs });
    vmDrain = bridge.drain;
    vmDeliver = bridge.deliver;
  } catch (e) {
    sendLine({ type: "done", ok: false, error: "Failed to initialize isolated script runtime." });
    exit(0);
    return;
  }

  for (const s of pendingDeliver.splice(0)) {
    try { vmDeliver(s); } catch {}
  }

  const pump = setInterval(() => {
    if (vmDone) return;
    try {
      const drained = vmDrain();
      if (!drained) return;
      const items = JSON.parse(drained);
      for (const item of items) {
        if (item.type === "__raw_done") {
          vmDone = true;
          clearInterval(pump);
          stdout.write(item.json + "\\n");
          setTimeout(() => exit(0), 5);
          return;
        }
        sendLine(item);
      }
    } catch (e) {
      vmDone = true;
      clearInterval(pump);
      sendLine({ type: "done", ok: false, error: String(e && e.message ? e.message : e) });
      setTimeout(() => exit(0), 5);
    }
  }, 2);

  const metaJson = JSON.stringify({
    input: init.input ?? {},
    automation: init.automation ?? { id: "", name: "", version: 1, scope: "personal" },
    user: init.user ?? {},
    budget: init.budget ?? {},
    nowIso: init.nowIso ?? new Date().toISOString(),
  });

  const userLoaderCode = \`
    (function () {
      "use strict";
      const __helm_exports = Object.create(null);
      const module = { exports: Object.create(null) };
      const exports = module.exports;
      \${init.js}
      return {
        render:
          typeof __helm_exports.render === "function" ? __helm_exports.render :
          typeof module.exports.render === "function" ? module.exports.render :
          typeof render === "function" ? render : null,
        run:
          typeof __helm_exports.run === "function" ? __helm_exports.run :
          typeof __helm_exports.default === "function" ? __helm_exports.default :
          typeof module.exports === "function" ? module.exports :
          typeof module.exports.run === "function" ? module.exports.run :
          typeof run === "function" ? run : null,
      };
    })
  \`;

  try {
    const loadUserModule = vm.runInContext(userLoaderCode, context, { timeout: init.timeoutMs });
    bridge.start(loadUserModule, metaJson, init.mode === "render" ? "render" : "run");
  } catch (e) {
    vmDone = true;
    clearInterval(pump);
    sendLine({ type: "done", ok: false, error: String(e && e.message ? e.message : e) });
    setTimeout(() => exit(0), 5);
  }
}
`;

function transpileScriptSource(code: string, entryFile = "index.ts"): string {
  const loader = loaderFor(entryFile) ?? "ts";
  const transpiler = new Bun.Transpiler({ loader, target: "browser" });
  const scanned = transpiler.scan(code);
  if (scanned.imports.length > 0) {
    throw new Error("Imports are not allowed inside an app script source. Use ctx.mcp.call(...) instead.");
  }
  let js = transpiler.transformSync(code);
  // Rewrite top-level ESM exports into `__helm_exports` assignments.
  const tail: string[] = [];
  js = js.replace(/^\s*export\s*\{([^}]*)\}\s*(from\s*["'][^"']*["'])?\s*;?/gm, (_m, list: string, from?: string) => {
    if (from) throw new Error("Re-exports are not allowed inside an app script source.");
    for (const part of list.split(",").map((p) => p.trim()).filter(Boolean)) {
      const [local, exported] = part.split(/\s+as\s+/).map((s) => s.trim()) as [string, string | undefined];
      tail.push(`__helm_exports[${JSON.stringify(exported ?? local)}] = ${local};`);
    }
    return "";
  });
  js = js.replace(/^(\s*)export\s+default\s+(async\s+function\b|function\b|class\b)(\s*\*?\s*)([A-Za-z_$][\w$]*)?/gm, (_m, ws: string, kw: string, star: string, name?: string) => {
    const local = name ?? "__helm_default";
    tail.push(`__helm_exports.default = ${local};`);
    return `${ws}${kw}${star}${local}`;
  });
  js = js.replace(/^(\s*)export\s+default\s+/gm, "$1__helm_exports.default = ");
  js = js.replace(/^(\s*)export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm, "$1");
  for (const name of scanned.exports.filter((n) => n !== "default")) {
    if (/^[A-Za-z_$][\w$]*$/.test(name)) {
      tail.push(`if (typeof ${name} !== "undefined" && !(${JSON.stringify(name)} in __helm_exports)) __helm_exports[${JSON.stringify(name)}] = ${name};`);
    }
  }
  return `${js}\n${tail.join("\n")}`;
}

export interface IsolatedScriptOptions {
  code: string;
  entryFile?: string;
  mode?: "run" | "render";
  input: Record<string, unknown>;
  automation?: { id: string; name: string; version?: number; scope?: string };
  user?: { id?: string; deviceId?: string };
  nowIso?: string;
  timeoutMs?: number;
  maxMcpCalls?: number;
  maxCallsPerTool?: number;
  maxRowsReturned?: number;
  /** Resolves a strictly read-only MCP call on behalf of the script; throws if forbidden/write/budget exceeded. */
  callReadOnlyMcp: (serverId: string, tool: string, args: Record<string, unknown>, budget: {
    remainingCalls: number;
    remainingRows: number;
    timeoutMs: number;
    raw?: boolean;
  }) => Promise<{ value: unknown; rows: number; nPlusOne?: string }>;
  kv?: {
    get: (key: string) => Promise<{ found: boolean; value: unknown }> | { found: boolean; value: unknown };
    list: (prefix?: string) => Promise<Record<string, unknown>> | Record<string, unknown>;
  };
  signal?: AbortSignal;
}

export interface IsolatedScriptResult {
  ok: true;
  value: unknown;
  mcpCalls: number;
  rowsReturned: number;
  warnings: string[];
}

export interface IsolatedScriptError {
  ok: false;
  error: string;
  budgetExceeded?: boolean;
  timedOut?: boolean;
  warnings: string[];
}

/**
 * Host-enforced message policy for the isolated script runner.
 * The host decides what is allowed purely from what it started (read-only script execution),
 * NEVER from flags supplied by the child message. Any disallowed message ends the run immediately.
 */
export function checkScriptHostMessage(
  msg: Record<string, unknown>,
): { ok: true; kind: "done" | "kv_read" | "mcp_read" } | { ok: false; error: string } {
  if (msg.type === "done") return { ok: true, kind: "done" };
  if (msg.type === "mcp_call") return { ok: true, kind: "mcp_read" };
  if (msg.type === "kv_op") {
    const op = typeof msg.op === "string" ? msg.op : "";
    if (op === "get" || op === "list") return { ok: true, kind: "kv_read" };
    return { ok: false, error: `Refused: disallowed script KV operation "${op}". Page scripts are read-only.` };
  }
  return { ok: false, error: `Refused: disallowed script host message "${String(msg.type ?? "")}".` };
}

/**
 * Execute an untrusted script source inside an isolated OS subprocess (`env: {}`)
 * running a zero-host-object `node:vm` context with strict read-only MCP brokering
 * and hard call/row/N+1/time budgets.
 */
export async function runIsolatedScriptSource(opts: IsolatedScriptOptions): Promise<IsolatedScriptResult | IsolatedScriptError> {
  const timeoutMs = Math.max(100, Math.min(30_000, opts.timeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS));
  const maxMcpCalls = Math.max(1, opts.maxMcpCalls ?? DEFAULT_SCRIPT_MAX_CALLS);
  const maxCallsPerTool = Math.max(1, opts.maxCallsPerTool ?? DEFAULT_SCRIPT_MAX_CALLS_PER_TOOL);
  const maxRowsReturned = Math.max(1, opts.maxRowsReturned ?? DEFAULT_SCRIPT_MAX_ROWS);

  let js: string;
  try {
    js = transpileScriptSource(opts.code, opts.entryFile);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), warnings: [] };
  }

  const scratchDir = mkdtempSync(join(tmpdir(), "helm-app-script-"));
  const proc = Bun.spawn([process.execPath, "-e", ISOLATED_CHILD_RUNNER], {
    cwd: scratchDir,
    env: {},
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  const warnings: string[] = [];
  let mcpCalls = 0;
  let rowsReturned = 0;
  const callsByTool = new Map<string, number>();
  const deadline = Date.now() + timeoutMs;
  let settled = false;
  let budgetError: string | null = null;

  const killChild = () => {
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
  };

  const cleanup = () => {
    killChild();
    try {
      rmSync(scratchDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  return await new Promise<IsolatedScriptResult | IsolatedScriptError>((resolve) => {
    const finish = (res: IsolatedScriptResult | IsolatedScriptError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      cleanup();
      resolve(res);
    };

    const onAbort = () => finish({ ok: false, error: "Page load was cancelled.", warnings });
    if (opts.signal?.aborted) {
      onAbort();
      return;
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      finish({
        ok: false,
        timedOut: true,
        error: `This script took longer than ${Math.round(timeoutMs / 1000)}s and was stopped. Simplify it or let the server do the filtering.`,
        warnings,
      });
    }, timeoutMs);

    const writeToChild = (msg: Record<string, unknown>) => {
      if (settled) return;
      try {
        proc.stdin.write(JSON.stringify(msg) + "\n");
      } catch {
        // ignore if child already exited
      }
    };

    // Send init payload to child (strictly read-only: mode is "run" or "render" only)
    writeToChild({
      type: "init",
      js,
      mode: opts.mode === "render" ? "render" : "run",
      input: opts.input,
      automation: opts.automation ?? { id: "", name: "", version: 1, scope: "personal" },
      user: opts.user ?? {},
      budget: { maxMcpCalls, maxCallsPerTool, maxRowsReturned, maxDurationMs: timeoutMs },
      nowIso: opts.nowIso ?? new Date().toISOString(),
      timeoutMs,
    });

    // Read child stdout lines
    (async () => {
      const decoder = new TextDecoder();
      let buf = "";
      try {
        for await (const chunk of proc.stdout) {
          if (settled) break;
          buf += decoder.decode(chunk, { stream: true });
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            let msg: Record<string, unknown>;
            try {
              const parsed = JSON.parse(line);
              if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                finish({ ok: false, error: "Refused: script sent a malformed host message.", warnings });
                return;
              }
              msg = parsed as Record<string, unknown>;
            } catch {
              finish({ ok: false, error: "Refused: script sent invalid host output.", warnings });
              return;
            }
            const checked = checkScriptHostMessage(msg);
            if (!checked.ok) {
              finish({ ok: false, error: checked.error, warnings });
              return;
            }
            if (checked.kind === "done") {
              if (budgetError) {
                finish({ ok: false, budgetExceeded: true, error: budgetError, warnings });
              } else if (msg.ok === true) {
                finish({ ok: true, value: msg.value, mcpCalls, rowsReturned, warnings });
              } else {
                finish({ ok: false, error: String(msg.error ?? "Script failed."), warnings });
              }
              return;
            }
            if (checked.kind === "kv_read") {
              const id = msg.id;
              const op = String(msg.op ?? "");
              if (!opts.kv) {
                writeToChild({ type: "kv_reply", id, ok: false, error: "Key-value storage is not available in this context." });
                continue;
              }
              try {
                if (op === "get") {
                  const res = await opts.kv.get(String(msg.key ?? ""));
                  writeToChild({ type: "kv_reply", id, ok: true, found: res.found, value: res.value });
                } else {
                  const res = await opts.kv.list(typeof msg.prefix === "string" ? msg.prefix : undefined);
                  writeToChild({ type: "kv_reply", id, ok: true, value: res });
                }
              } catch (e) {
                writeToChild({ type: "kv_reply", id, ok: false, error: e instanceof Error ? e.message : String(e) });
              }
              continue;
            }
            if (checked.kind === "mcp_read") {
              const id = msg.id;
              const serverId = String(msg.serverId ?? "");
              const tool = String(msg.tool ?? "");
              const args = (msg.args && typeof msg.args === "object" ? msg.args : {}) as Record<string, unknown>;
              const rawMode = msg.raw === true;

              const remainingMs = deadline - Date.now();
              if (remainingMs <= 0) {
                budgetError = `This script ran out of time (${timeoutMs}ms limit).`;
                finish({ ok: false, budgetExceeded: true, timedOut: true, error: budgetError, warnings });
                return;
              }

              const toolKey = `${serverId}:${tool}`;
              const nextToolCount = (callsByTool.get(toolKey) ?? 0) + 1;
              callsByTool.set(toolKey, nextToolCount);

              if (nextToolCount > maxCallsPerTool) {
                budgetError = `Stopped: this script called "${tool}" ${nextToolCount} times in one page load (row-by-row). Batch these reads into one call instead (for example using an "in" filter or an aggregate).`;
                warnings.push(budgetError);
                finish({ ok: false, budgetExceeded: true, error: budgetError, warnings });
                return;
              }

              if (mcpCalls + 1 > maxMcpCalls) {
                budgetError = `Stopped: this script tried to make more than ${maxMcpCalls} tool calls on one page load. Combine queries or let the server filter and page the rows.`;
                warnings.push(budgetError);
                finish({ ok: false, budgetExceeded: true, error: budgetError, warnings });
                return;
              }

              mcpCalls++;
              const remainingCalls = Math.max(1, maxMcpCalls - mcpCalls + 1);
              const remainingRows = Math.max(1, maxRowsReturned - rowsReturned);

              try {
                const res = await opts.callReadOnlyMcp(serverId, tool, args, {
                  remainingCalls,
                  remainingRows,
                  timeoutMs: Math.max(1, Math.floor(remainingMs)),
                  raw: rawMode,
                });
                rowsReturned += res.rows;
                if (res.nPlusOne) {
                  warnings.push(res.nPlusOne);
                }
                if (rowsReturned > maxRowsReturned) {
                  budgetError = `Stopped: this script loaded ${rowsReturned} rows (limit ${maxRowsReturned}). Ask the server for one page at a time instead of loading everything.`;
                  warnings.push(budgetError);
                  finish({ ok: false, budgetExceeded: true, error: budgetError, warnings });
                  return;
                }
                writeToChild({ type: "mcp_reply", id, ok: true, value: res.value });
              } catch (e) {
                writeToChild({
                  type: "mcp_reply",
                  id,
                  ok: false,
                  error: e instanceof Error ? e.message : String(e),
                });
              }
            }
          }
        }
      } catch {
        // Stream closed
      }
      await proc.exited.catch(() => undefined);
      if (!settled) {
        finish({ ok: false, error: budgetError ?? "Script stopped unexpectedly before returning data.", budgetExceeded: Boolean(budgetError), warnings });
      }
    })();
  });
}

// ---------------------------------------------------------------------------
// Page execution engine (records, tool, script + parallel + cache + budgets)
// ---------------------------------------------------------------------------

function extractTotal(value: unknown, totalPath?: string): number | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const raw = totalPath
    ? readField(value, totalPath)
    : (value as Record<string, unknown>).total ?? (value as Record<string, unknown>).totalCount;
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : undefined;
}

function buildPageState(doc: AppDoc, pageId: PageId, input: AppsPageInput): StudioPageState {
  const pages: Record<QueryId, number> = {};
  const sorts: Record<QueryId, { field: string; dir: "asc" | "desc" }> = {};
  for (const [qid, p] of Object.entries(input.paging ?? {})) {
    if (doc.queries[qid as QueryId]?.pageId === pageId) {
      pages[qid as QueryId] = p.page;
      if (p.sort) sorts[qid as QueryId] = p.sort;
    }
  }
  const inputs: Record<string, Record<string, unknown>> = {};
  if (input.filters) {
    for (const [k, v] of Object.entries(input.filters)) {
      if (k.startsWith("cmp_") && v && typeof v === "object" && !Array.isArray(v)) {
        inputs[k] = v as Record<string, unknown>;
      } else {
        // Allow flat filter keys to populate every filters/input component matching `key`.
        for (const [cid, c] of Object.entries(doc.components)) {
          if (c.type === "filters" && c.fields.some((f) => f.key === k)) {
            inputs[cid] ??= {};
            inputs[cid]![k] = v;
          } else if (c.type === "widget" && k === cid) {
            inputs[cid] ??= {};
            inputs[cid]!.value = v;
          }
        }
      }
    }
  }
  return {
    ...(Object.keys(inputs).length ? { inputs: inputs as StudioPageState["inputs"] } : {}),
    ...(Object.keys(pages).length ? { pages } : {}),
    ...(Object.keys(sorts).length ? { sorts } : {}),
  };
}

function expectedRowCount(call: StudioToolCall, fallback = STUDIO_DEFAULT_PAGE_SIZE): number {
  const n = typeof call.args.page_size === "number" ? call.args.page_size : typeof call.args.limit === "number" ? call.args.limit : fallback;
  return Math.max(1, Math.min(STUDIO_LIMITS.maxPageSize, Math.floor(n)));
}

function applyInMemorySearchSortPage(
  rows: StudioRow[],
  opts: {
    search?: string;
    sort?: { field: string; dir: "asc" | "desc" };
    page: number;
    pageSize: number;
  },
): { rows: StudioRow[]; scanned: number; total: number; hasMore: boolean } {
  const scanned = rows.length;
  let working = rows;
  if (opts.search && opts.search.trim()) {
    const needle = opts.search.trim().toLowerCase();
    working = working.filter((r) => Object.values(r).some((v) => v != null && String(v).toLowerCase().includes(needle)));
  }
  if (opts.sort) {
    const { field, dir } = opts.sort;
    const mult = dir === "desc" ? -1 : 1;
    working = [...working].sort((a, b) => {
      const av = readField(a, field);
      const bv = readField(b, field);
      if (av === bv) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      if (typeof av === "number" && typeof bv === "number") return (av - bv) * mult;
      return String(av).localeCompare(String(bv)) * mult;
    });
  }
  const total = working.length;
  const offset = (opts.page - 1) * opts.pageSize;
  const pageRows = working.slice(offset, offset + opts.pageSize);
  return { rows: pageRows, scanned, total, hasMore: offset + pageRows.length < total };
}

export async function runAppPage(
  doc: AppDoc,
  slotBindings: Readonly<Record<string, string>>,
  input: AppsPageInput,
  deps: SourcesRuntimeDeps,
  opts: {
    isCompanyApp?: boolean;
    signal?: AbortSignal;
    onSourceReady?: (queryId: QueryId, state: AppSourceState) => void;
    /** Set by un-described `auto:` fallback pages whose placeholder columns are guessed before first load. */
    skipOutputDriftCheck?: boolean;
  } = {},
): Promise<AppsPageResult> {
  const page = doc.pages[input.pageId];
  if (!page) {
    throw new Error(`Page "${input.pageId}" was not found in "${doc.name}".`);
  }

  const resolvedParams = resolvePageParams(doc, input.pageId, input.params ?? {});
  if (!resolvedParams.ok) {
    throw new Error(resolvedParams.message);
  }
  const params = resolvedParams.params;
  const pageState = buildPageState(doc, input.pageId, input);
  const plan = planPageQueries(doc, input.pageId);
  const connections = matchAppConnections(doc, slotBindings, deps);
  const connBySlot = new Map(connections.map((c) => [c.slot, c]));
  const warnings: string[] = [];

  const docHash = hashAppDoc(doc);
  const nowIso = deps.clock().toISOString();
  const userId = deps.identity?.userId() ?? "local";
  const deviceId = deps.identity?.deviceId();
  const runId = ulid();
  const timeoutMs = deps.pageTimeoutMs ?? DEFAULT_PAGE_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const canTellOwner = Boolean(opts.isCompanyApp);

  const sources: Record<string, AppSourceState> = {};

  if (plan.cycle.length > 0) {
    const msg = "Two data sources on this page wait on each other. Remove the circular join so the page can load.";
    warnings.push(msg);
    for (const qid of plan.cycle) {
      sources[qid] = {
        queryId: qid,
        status: "error",
        errorKind: "broken",
        errorMessage: msg,
        canRetry: false,
        canFixWithHelm: true,
        canTellOwner,
      };
    }
  }

  // Enforce per-page call budget with helpful words for the app's maker.
  const overBudgetQueries = new Set<QueryId>();
  if (plan.calls > STUDIO_LIMITS.pageCallBudget) {
    const msg = `This page asks for ${plan.calls} data calls at once, which is over the ${STUDIO_LIMITS.pageCallBudget}-call page budget. Combine related queries or move extra panels to another tab or page.`;
    warnings.push(msg);
    const flat = plan.stages.flat();
    for (const qid of flat.slice(STUDIO_LIMITS.pageCallBudget)) {
      overBudgetQueries.add(qid);
    }
  }

  // Pre-discover tools once per matched connection in parallel within the single page deadline.
  const toolsByConn = new Map<string, { ok: true; tools: McpToolInfo[] } | { ok: false; error: ClassifiedError }>();
  const matchedConnIds = new Set<string>();
  for (const m of connections) {
    if (m.state === "matched" && m.boundConnectionId) matchedConnIds.add(m.boundConnectionId);
  }
  await Promise.all(
    [...matchedConnIds].map(async (connId) => {
      const label = deps.mcp.get(connId)?.name ?? connId;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        toolsByConn.set(connId, { ok: false, error: classifyMcpFailure(label, new Error("timed out")) });
        return;
      }
      try {
        const tools = await raceWithDeadline(
          deps.mcp.discoverTools(connId, {
            ...(input.fresh ? { refresh: true } : {}),
            timeoutMs: Math.max(1, remaining),
            ...(opts.signal ? { signal: opts.signal } : {}),
          }),
          deadline,
          label,
          opts.signal,
        );
        const changes = deps.schemaWatch.observeTools(connId, tools);
        for (const ch of changes) warnings.push(ch.summary);
        toolsByConn.set(connId, { ok: true, tools });
      } catch (e) {
        toolsByConn.set(connId, { ok: false, error: classifyMcpFailure(label, e) });
      }
    }),
  );

  let callsMade = 0;
  const maxPageCalls = Math.min(plan.calls, STUDIO_LIMITS.pageCallBudget);
  let offlineSources = 0;
  let totalAttempted = 0;

  const makeMeta = (maxRows: number, remainingMs: number, remainingCalls: number) => {
    const trace = {
      appId: doc.id,
      pageId: input.pageId,
      runId,
      revision: doc.revision,
      ...(userId !== "local" ? { userId } : {}),
      ...(deviceId ? { deviceId } : {}),
    };
    const budget = { maxRows: Math.max(1, maxRows), timeoutMs: Math.max(1, Math.floor(remainingMs)), remainingCalls: Math.max(1, remainingCalls) };
    return {
      budget,
      trace,
      [HELM_MCP_META_KEY]: { ...trace, remainingCalls: budget.remainingCalls, budget: { maxRows: budget.maxRows, timeoutMs: budget.timeoutMs } },
    };
  };

  const emitReady = (qid: QueryId, state: AppSourceState) => {
    sources[qid] = state;
    opts.onSourceReady?.(qid, state);
    deps.onSourceReady?.({ appId: doc.id, pageId: input.pageId, queryId: qid, state });
  };

  const fallbackWithCache = (
    qid: QueryId,
    cacheKey: { userId: string; appId: string; pageId: string; queryId: string; argsHash: string },
    err: ClassifiedError,
  ): AppSourceState => {
    // Keep last good rows visible for every failure except auth/permission refusals (401/403).
    if (err.kind !== "not_signed_in" && err.kind !== "not_allowed") {
      const kept = deps.answerCache.get(cacheKey);
      if (kept) {
        return {
          ...kept.entry.state,
          queryId: qid,
          status: "cached",
          cached: true,
          stale: true,
          fetchedAt: kept.entry.fetchedAt,
          errorKind: err.kind,
          errorMessage: err.message,
          ...(err.details ? { errorDetails: err.details } : {}),
          ...(err.schemaDiff ? { schemaDiff: err.schemaDiff } : {}),
          canRetry: err.canRetry,
          canFixWithHelm: err.canFixWithHelm,
          canTellOwner,
        };
      }
    }
    return {
      queryId: qid,
      status: "error",
      errorKind: err.kind,
      errorMessage: err.message,
      ...(err.details ? { errorDetails: err.details } : {}),
      ...(err.schemaDiff ? { schemaDiff: err.schemaDiff } : {}),
      canRetry: err.canRetry,
      canFixWithHelm: err.canFixWithHelm,
      canTellOwner,
    };
  };

  const runSingleQuery = async (qid: QueryId): Promise<AppSourceState> => {
    const q = doc.queries[qid]!;
    if (overBudgetQueries.has(qid)) {
      return {
        queryId: qid,
        status: "error",
        errorKind: "broken",
        errorMessage: `Skipped because this page already used all ${STUDIO_LIMITS.pageCallBudget} data calls. Combine sources or move this part to another tab.`,
        canRetry: false,
        canFixWithHelm: true,
        canTellOwner,
      };
    }

    const argsSignature = {
      q,
      params,
      paging: input.paging?.[qid],
      filters: input.filters,
    };
    const cacheKey = {
      userId,
      appId: doc.id,
      pageId: input.pageId,
      queryId: qid,
      argsHash: hashSourceArgs(argsSignature),
    };

    // Script source
    if (q.kind === "script") {
      return runScriptSource(qid, q, cacheKey);
    }

    // Connection slot check (canonical mapping shared across all sources)
    const slotMatch = connBySlot.get(q.connection);
    const slotLabel = slotMatch?.name ?? q.connection;
    const slotProblem = slotProblemForMatch(slotMatch, slotLabel, "load");
    if (slotProblem) {
      return {
        queryId: qid,
        status: "error",
        errorKind: slotProblem.errorKind,
        errorMessage: slotProblem.message,
        canRetry: slotProblem.canRetry,
        canFixWithHelm: slotProblem.canFixWithHelm,
        canTellOwner,
      };
    }

    const connId = slotMatch!.boundConnectionId!;
    totalAttempted++;

    // Serve fresh kept answer if caller didn't force refresh
    if (!input.fresh) {
      const kept = deps.answerCache.get(cacheKey);
      if (kept && !kept.stale) {
        return {
          ...kept.entry.state,
          queryId: qid,
          status: "cached",
          cached: true,
          stale: false,
          fetchedAt: kept.entry.fetchedAt,
        };
      }
    }

    const toolAccess = toolsByConn.get(connId);
    if (!toolAccess || !toolAccess.ok) {
      const err = toolAccess && !toolAccess.ok ? toolAccess.error : classifyMcpFailure(slotLabel, new Error("Server unavailable"));
      if (err.kind === "server_away") offlineSources++;
      return fallbackWithCache(qid, cacheKey, err);
    }

    // Build tool call
    if (q.kind === "tool") {
      return runToolSource(qid, q, connId, slotLabel, toolAccess.tools, cacheKey);
    }
    return runRecordsSource(qid, q, connId, slotLabel, toolAccess.tools, cacheKey);
  };

  const runRecordsSource = async (
    qid: QueryId,
    q: Exclude<StudioQuery, AppToolSource | AppScriptSource>,
    connId: string,
    slotLabel: string,
    tools: McpToolInfo[],
    cacheKey: { userId: string; appId: string; pageId: string; queryId: string; argsHash: string },
  ): Promise<AppSourceState> => {
    let parentRows: readonly StudioRow[] | null | undefined;
    if ((q.kind === "lookup" || q.kind === "aggregate") && q.via) {
      const parent = sources[q.via.parent];
      parentRows = parent && (parent.status === "ok" || parent.status === "cached") ? (parent.rows ?? []) : null;
    }

    let planned;
    try {
      planned = buildQueryCall(doc, qid, { params, state: pageState, ...(parentRows !== undefined ? { parentRows } : {}) });
    } catch (e) {
      return {
        queryId: qid,
        status: "error",
        errorKind: "broken",
        errorMessage: e instanceof Error ? e.message : String(e),
        canRetry: false,
        canFixWithHelm: true,
        canTellOwner,
      };
    }

    if (planned.kind === "skip") {
      return {
        queryId: qid,
        status: "ok",
        rows: [],
        fetchedAt: deps.clock().toISOString(),
      };
    }

    // Attach optional flat `search` string when present for server-side list search
    const flatSearch = typeof input.filters?.search === "string" && input.filters.search.trim() ? input.filters.search.trim() : undefined;
    const callArgs: Record<string, unknown> = {
      ...planned.call.args,
      ...(q.kind === "list" && flatSearch ? { search: flatSearch } : {}),
    };

    const native =
      q.kind === "list" && !tools.some((t) => t.name === planned.call.tool)
        ? stripeResources(deps.mcp.get(connId), tools).find((r) => r.resource === q.resource)
        : undefined;
    const call: StudioToolCall = native?.stripeListTool
      ? { connection: connId, tool: native.stripeListTool, args: { limit: expectedRowCount(planned.call) } }
      : { connection: connId, tool: planned.call.tool, args: callArgs };

    const toolDef = tools.find((t) => t.name === call.tool);
    if (!toolDef) {
      const changed = deps.schemaWatch.getToolChange(connId, call.tool);
      if (changed) {
        return {
          queryId: qid,
          status: "error",
          errorKind: "changed",
          errorMessage: `${slotLabel} no longer offers "${call.tool}". This page needs an update.`,
          schemaDiff: changed.summary,
          canRetry: false,
          canFixWithHelm: true,
          canTellOwner,
        };
      }
      return {
        queryId: qid,
        status: "error",
        errorKind: "not_allowed",
        errorMessage: `You don't have permission to view ${q.resource} in ${slotLabel}. Ask your admin if you need access.`,
        canRetry: false,
        canFixWithHelm: false,
        canTellOwner,
      };
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return fallbackWithCache(qid, cacheKey, classifyMcpFailure(slotLabel, new Error("timed out")));
    }
    const remainingCalls = Math.max(1, maxPageCalls - callsMade);
    callsMade++;
    const maxRows = expectedRowCount(call);

    let rawResult: McpCallResult;
    try {
      rawResult = await raceWithDeadline(
        callAppMcpTool(
          {
            target: { kind: "app", doc, slotBindings, slot: q.connection },
            tool: call.tool,
            args: call.args,
            mode: "read",
            tools,
            meta: makeMeta(maxRows, remainingMs, remainingCalls),
            timeoutMs: Math.max(1, Math.floor(remainingMs)),
            ...(opts.signal ? { signal: opts.signal } : {}),
          },
          { core: deps.core, mcp: deps.mcp, mcpOAuth: deps.mcpOAuth },
        ),
        deadline,
        slotLabel,
        opts.signal,
      );
    } catch (e) {
      if (e instanceof AppMcpDoorError) {
        const mapped = mapDoorErrorCode(e.code);
        return {
          queryId: qid,
          status: "error",
          errorKind: mapped.errorKind,
          errorMessage: e.message,
          canRetry: mapped.canRetry,
          canFixWithHelm: mapped.canFixWithHelm,
          canTellOwner,
        };
      }
      const err = classifyMcpFailure(slotLabel, e);
      if (err.kind === "server_away") offlineSources++;
      return fallbackWithCache(qid, cacheKey, err);
    }

    const responseMeta = parseResponseMeta(rawResult._meta ?? rawResult.meta);
    if (responseMeta.nPlusOne) {
      warnings.push(`${slotLabel} (${call.tool}): ${responseMeta.nPlusOne.message}`);
    }
    for (const w of responseMeta.warnings ?? []) warnings.push(`${slotLabel}: ${w}`);

    if (rawResult.isError) {
      const decodedErr = decodeMcpResult(rawResult);
      const structured = extractStructuredError(decodedErr);
      const err = classifyMcpFailure(slotLabel, structured.message ?? "Tool error", { structured });
      return fallbackWithCache(qid, cacheKey, err);
    }

    const validated = decodeAndValidateMcpResult(rawResult, slotLabel);
    if (!validated.ok) {
      return fallbackWithCache(qid, cacheKey, validated.error);
    }
    const decoded = validated.value;

    // Unwrap `{ item: {...} }` for `records_get` when server returns an envelope
    let normalizeInput = decoded;
    if (q.kind === "get" && decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
      const rec = decoded as Record<string, unknown>;
      if (rec.item && typeof rec.item === "object" && !Array.isArray(rec.item)) {
        normalizeInput = rec.item;
      }
    }
    if (native && q.kind === "list") {
      normalizeInput = stripeListResult(native, decoded, maxRows, q.fields);
    }

    const normalized = normalizeQueryResult(q, normalizeInput);
    if (normalized.status !== "ok") {
      const err = classifyMcpFailure(
        slotLabel,
        new Error(normalized.status === "error" ? normalized.message : "Unexpected shape in records response"),
      );
      return fallbackWithCache(qid, cacheKey, err);
    }

    const rows = normalized.rows.length > maxRows ? normalized.rows.slice(0, maxRows) : normalized.rows;
    const hasMore = normalized.rows.length > maxRows ? true : normalized.hasMore;
    const total = extractTotal(decoded) ?? (normalized.rows.length > maxRows ? normalized.rows.length : undefined);

    const drift = opts.skipOutputDriftCheck ? null : detectOutputFieldDrift(doc, input.pageId, qid, rows, slotLabel);
    if (drift) {
      return fallbackWithCache(qid, cacheKey, {
        kind: "changed",
        message: drift.message,
        schemaDiff: drift.schemaDiff,
        details: drift.schemaDiff,
        canRetry: false,
        canFixWithHelm: true,
      });
    }

    const fetchedAt = deps.clock().toISOString();
    const answerCurrency =
      (decoded && typeof decoded === "object" && !Array.isArray(decoded)
        ? readCurrencyFromRecord(decoded as Record<string, unknown>)
        : undefined) ??
      extractCurrencyFromText(tools.find((t) => t.name === planned.call.tool)?.description);

    const state: AppSourceState = {
      queryId: qid,
      status: "ok",
      ...(q.kind === "get" ? { data: rows[0] } : {}),
      rows,
      ...(total !== undefined ? { total } : {}),
      ...(hasMore !== undefined ? { hasMore } : {}),
      ...(normalized.page !== undefined ? { page: normalized.page } : {}),
      ...(normalized.pageSize !== undefined ? { pageSize: normalized.pageSize } : {}),
      ...(answerCurrency ? { currency: answerCurrency } : {}),
      fetchedAt,
      cached: false,
      stale: false,
    };
    deps.answerCache.set(cacheKey, state);
    return state;
  };

  const runToolSource = async (
    qid: QueryId,
    q: AppToolSource,
    connId: string,
    slotLabel: string,
    tools: McpToolInfo[],
    cacheKey: { userId: string; appId: string; pageId: string; queryId: string; argsHash: string },
  ): Promise<AppSourceState> => {
    let toolDef = tools.find((t) => t.name === q.tool);
    if (!toolDef) {
      // Refresh once within the page deadline to distinguish removed/changed tool vs permission.
      const rem = deadline - Date.now();
      if (rem > 0) {
        try {
          const fresh = await raceWithDeadline(
            deps.mcp.discoverTools(connId, {
              refresh: true,
              timeoutMs: Math.max(1, rem),
              ...(opts.signal ? { signal: opts.signal } : {}),
            }),
            deadline,
            slotLabel,
            opts.signal,
          );
          deps.schemaWatch.observeTools(connId, fresh);
          toolDef = fresh.find((t) => t.name === q.tool);
        } catch {
          // ignore
        }
      }
    }
    if (!toolDef) {
      const changed = deps.schemaWatch.getToolChange(connId, q.tool);
      if (changed) {
        return {
          queryId: qid,
          status: "error",
          errorKind: "changed",
          errorMessage: `${slotLabel} changed and no longer offers "${q.tool}".`,
          schemaDiff: changed.summary,
          canRetry: false,
          canFixWithHelm: true,
          canTellOwner,
        };
      }
      return {
        queryId: qid,
        status: "error",
        errorKind: "not_allowed",
        errorMessage: `You don't have permission to use "${q.tool}" in ${slotLabel}. Ask your admin if you need access.`,
        canRetry: false,
        canFixWithHelm: false,
        canTellOwner,
      };
    }

    // Security rule: `tool` sources on page load may ONLY run tools marked read-only!
    if (toolDef.annotations?.readOnlyHint !== true) {
      return {
        queryId: qid,
        status: "error",
        errorKind: "broken",
        errorMessage: `"${q.tool}" is not marked read-only, so Helm will not run it automatically when opening a page.`,
        canRetry: false,
        canFixWithHelm: true,
        canTellOwner,
      };
    }

    const planned = buildQueryCall(doc, qid, { params, state: pageState });
    if (planned.kind === "skip") {
      return { queryId: qid, status: "ok", rows: [], fetchedAt: deps.clock().toISOString() };
    }

    const args: Record<string, unknown> = { ...planned.call.args };
    const reqPaging = input.paging?.[qid];
    const pageNum = reqPaging?.page ?? 1;
    const pageSize = Math.max(1, Math.min(STUDIO_LIMITS.maxPageSize, q.paging?.pageSize ?? STUDIO_DEFAULT_PAGE_SIZE));

    if (q.paging?.mode === "page") {
      if (q.paging.pageArg) args[q.paging.pageArg] = pageNum;
      if (q.paging.pageSizeArg) args[q.paging.pageSizeArg] = pageSize;
    } else if (q.paging?.mode === "cursor" && q.paging.cursorArg) {
      const cursorVal = input.filters?.[`cursor:${qid}`];
      if (typeof cursorVal === "string" && cursorVal) args[q.paging.cursorArg] = cursorVal;
      if (q.paging.pageSizeArg) args[q.paging.pageSizeArg] = pageSize;
    }

    const flatSearch = typeof input.filters?.search === "string" && input.filters.search.trim() ? input.filters.search.trim() : undefined;
    if (q.search?.arg && flatSearch) {
      args[q.search.arg] = flatSearch;
    }

    if (q.sort && reqPaging?.sort) {
      args[q.sort.fieldArg] = reqPaging.sort.field;
      if (q.sort.dirArg) args[q.sort.dirArg] = reqPaging.sort.dir;
    }

    // Deterministic changed-tool detection on open (keep last good rows visible!).
    const preDiff = checkToolArgsAgainstSchema(toolDef, args);
    if (preDiff) {
      return fallbackWithCache(qid, cacheKey, {
        kind: "changed",
        message: `${slotLabel} changed what "${q.tool}" expects. Ask Helm to fix it.`,
        schemaDiff: preDiff,
        details: preDiff,
        canRetry: false,
        canFixWithHelm: true,
      });
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return fallbackWithCache(qid, cacheKey, classifyMcpFailure(slotLabel, new Error("timed out")));
    }
    const remainingCalls = Math.max(1, maxPageCalls - callsMade);
    callsMade++;

    let rawResult: McpCallResult;
    try {
      rawResult = await raceWithDeadline(
        callAppMcpTool(
          {
            target: { kind: "app", doc, slotBindings, slot: q.connection },
            tool: q.tool,
            args,
            mode: "read",
            tools: [toolDef],
            meta: makeMeta(pageSize, remainingMs, remainingCalls),
            timeoutMs: Math.max(1, Math.floor(remainingMs)),
            ...(opts.signal ? { signal: opts.signal } : {}),
          },
          { core: deps.core, mcp: deps.mcp, mcpOAuth: deps.mcpOAuth },
        ),
        deadline,
        slotLabel,
        opts.signal,
      );
    } catch (e) {
      if (e instanceof AppMcpDoorError) {
        const mapped = mapDoorErrorCode(e.code);
        return {
          queryId: qid,
          status: "error",
          errorKind: mapped.errorKind,
          errorMessage: e.message,
          canRetry: mapped.canRetry,
          canFixWithHelm: mapped.canFixWithHelm,
          canTellOwner,
        };
      }
      const err = classifyMcpFailure(slotLabel, e);
      if (err.kind === "server_away") offlineSources++;
      return fallbackWithCache(qid, cacheKey, err);
    }

    const responseMeta = parseResponseMeta(rawResult._meta ?? rawResult.meta);
    if (responseMeta.nPlusOne) warnings.push(`${slotLabel} (${q.tool}): ${responseMeta.nPlusOne.message}`);
    for (const w of responseMeta.warnings ?? []) warnings.push(`${slotLabel}: ${w}`);

    if (rawResult.isError) {
      const decodedErr = decodeMcpResult(rawResult);
      const structured = extractStructuredError(decodedErr);
      // On tool failure, refresh `tools/list` once within the remaining page deadline to detect schema drift.
      let schemaDiff: string | undefined;
      const remAfterErr = deadline - Date.now();
      if (
        remAfterErr > 0 &&
        (structured.code === "invalid_input" || structured.code === "validation_failed" || /required|unknown|schema/i.test(structured.message ?? ""))
      ) {
        try {
          const freshTools = await raceWithDeadline(
            deps.mcp.discoverTools(connId, {
              refresh: true,
              timeoutMs: Math.max(1, remAfterErr),
              ...(opts.signal ? { signal: opts.signal } : {}),
            }),
            deadline,
            slotLabel,
            opts.signal,
          );
          const changes = deps.schemaWatch.observeTools(connId, freshTools);
          const freshTool = freshTools.find((t) => t.name === q.tool);
          schemaDiff =
            changes.find((c) => c.tool === q.tool)?.summary ??
            (freshTool ? checkToolArgsAgainstSchema(freshTool, args) ?? undefined : `Tool "${q.tool}" was removed.`);
        } catch {
          // ignore
        }
      }
      const err = classifyMcpFailure(slotLabel, structured.message ?? "Tool error", { structured, schemaDiff });
      return fallbackWithCache(qid, cacheKey, err);
    }

    const validated = decodeAndValidateMcpResult(rawResult, slotLabel);
    if (!validated.ok) {
      return fallbackWithCache(qid, cacheKey, validated.error);
    }
    const decoded = validated.value;

    // Validate expected response shape BEFORE replacing any cached good answer.
    if (q.resultPath && (decoded === null || typeof decoded !== "object")) {
      return fallbackWithCache(
        qid,
        cacheKey,
        classifyMcpFailure(slotLabel, new Error(`Unexpected shape: expected object containing "${q.resultPath}"`)),
      );
    }
    const picked = q.resultPath ? readField(decoded, q.resultPath) : decoded;
    if (q.resultPath && picked === undefined) {
      return fallbackWithCache(
        qid,
        cacheKey,
        classifyMcpFailure(slotLabel, new Error(`Unexpected shape: missing "${q.resultPath}" in response`)),
      );
    }
    if (!q.resultPath && queryExpectsRows(doc, qid) && (picked === null || typeof picked !== "object")) {
      return fallbackWithCache(
        qid,
        cacheKey,
        classifyMcpFailure(slotLabel, new Error("Unexpected shape: expected structured rows")),
      );
    }

    let total = extractTotal(decoded, q.paging?.totalPath) ?? extractTotal(picked);
    const serverPaged = q.paging?.mode === "page" || q.paging?.mode === "cursor";
    const fetchedAt = deps.clock().toISOString();

    let rows: StudioRow[] | undefined;
    let scanned: number | undefined;
    let hasMore: boolean | undefined;
    let isListPayload = false;

    const querySearch =
      typeof input.filters?.[`search:${qid}`] === "string" && String(input.filters[`search:${qid}`]).trim()
        ? String(input.filters[`search:${qid}`]).trim()
        : undefined;
    const anyServerSearchOnPage = Object.values(doc.queries).some(
      (other) => other.pageId === input.pageId && other.kind === "tool" && Boolean(other.search),
    );
    const inMemorySearch = querySearch ?? (!q.search && !anyServerSearchOnPage ? flatSearch : undefined);

    if (Array.isArray(picked)) {
      isListPayload = true;
      const checked = extractValidatedRowList(picked, slotLabel);
      if (!checked.ok) return fallbackWithCache(qid, cacheKey, checked.error);
      const rawRows = checked.rows;
      if (!serverPaged) {
        const sliced = applyInMemorySearchSortPage(rawRows, {
          search: inMemorySearch,
          sort: !q.sort ? reqPaging?.sort : undefined,
          page: pageNum,
          pageSize,
        });
        rows = sliced.rows;
        scanned = sliced.scanned;
        hasMore = sliced.hasMore;
        if (total === undefined) total = sliced.total;
      } else if (rawRows.length > pageSize) {
        // Misbehaving server ignored page_size: always cut to one page on the computer.
        rows = rawRows.slice(0, pageSize);
        hasMore = true;
        if (total === undefined) total = rawRows.length;
      } else {
        rows = rawRows;
      }
    } else if (picked && typeof picked === "object") {
      const obj = picked as Record<string, unknown>;
      const list = Array.isArray(obj.items) ? obj.items : Array.isArray(obj.rows) ? obj.rows : null;
      if (list) {
        isListPayload = true;
        const checked = extractValidatedRowList(list, slotLabel);
        if (!checked.ok) return fallbackWithCache(qid, cacheKey, checked.error);
        const rawRows = checked.rows;
        if (!serverPaged && typeof obj.hasMore !== "boolean" && typeof obj.total !== "number") {
          const sliced = applyInMemorySearchSortPage(rawRows, {
            search: inMemorySearch,
            sort: !q.sort ? reqPaging?.sort : undefined,
            page: pageNum,
            pageSize,
          });
          rows = sliced.rows;
          scanned = sliced.scanned;
          hasMore = sliced.hasMore;
          if (total === undefined) total = sliced.total;
        } else if (rawRows.length > pageSize) {
          rows = rawRows.slice(0, pageSize);
          hasMore = true;
          if (total === undefined) total = rawRows.length;
        } else {
          rows = rawRows;
          if (typeof obj.hasMore === "boolean") hasMore = obj.hasMore;
        }
      } else {
        rows = [obj];
      }
    }

    if (!opts.skipOutputDriftCheck && rows && rows.length > 0) {
      const drift = detectOutputFieldDrift(doc, input.pageId, qid, rows, slotLabel);
      if (drift) {
        return fallbackWithCache(qid, cacheKey, {
          kind: "changed",
          message: drift.message,
          schemaDiff: drift.schemaDiff,
          details: drift.schemaDiff,
          canRetry: false,
          canFixWithHelm: true,
        });
      }
    }

    const toolCurrency =
      (picked && typeof picked === "object" && !Array.isArray(picked)
        ? readCurrencyFromRecord(picked as Record<string, unknown>)
        : undefined) ??
      extractCurrencyFromText(tools.find((t) => t.name === q.tool)?.description);

    const state: AppSourceState = {
      queryId: qid,
      status: "ok",
      ...(!isListPayload ? { data: picked } : {}),
      ...(rows ? { rows } : {}),
      ...(total !== undefined ? { total } : {}),
      ...(scanned !== undefined ? { scanned } : {}),
      ...(hasMore !== undefined ? { hasMore } : {}),
      page: pageNum,
      pageSize,
      ...(toolCurrency ? { currency: toolCurrency } : {}),
      fetchedAt,
      cached: false,
      stale: false,
    };
    deps.answerCache.set(cacheKey, state);
    return state;
  };

  const computeInlineScriptApproval = (qid: QueryId): { scope: "personal" | "shared"; approved: boolean } => {
    const appRecord = deps.core.apps.get(doc.id);
    const headVersion = appRecord?.headVersionId
      ? deps.core.apps.listVersions(doc.id).find((v) => v.id === appRecord.headVersionId)
      : undefined;
    const isShared = Boolean(opts.isCompanyApp || appRecord?.origin || headVersion?.by === "company");
    if (!isShared) {
      return { scope: "personal", approved: true };
    }
    const origin = appRecord?.origin;
    if (!origin || !origin.hubAppId || !Number.isInteger(origin.release) || origin.release < 1) {
      return { scope: "shared", approved: false };
    }
    if (getWholeAppRecall(deps.core, origin.hubAppId)) {
      return { scope: "shared", approved: false };
    }
    const partRecalls = getActivePartRecalls(deps.core, origin.hubAppId);
    if (partRecalls.some((r) => r.targetId === qid || (r.kind === "page" && r.targetId === input.pageId))) {
      return { scope: "shared", approved: false };
    }
    return { scope: "shared", approved: true };
  };

  const runScriptSource = async (
    qid: QueryId,
    q: AppScriptSource,
    cacheKey: { userId: string; appId: string; pageId: string; queryId: string; argsHash: string },
  ): Promise<AppSourceState> => {
    totalAttempted++;
    const isBlocksQuery = isQueryBoundToBlocks(doc, input.pageId, qid);

    const loaded =
      typeof q.code === "string" && q.code.trim().length > 0
        ? (() => {
            const approval = computeInlineScriptApproval(qid);
            return {
              code: q.code,
              entryFile: q.entryFile ?? "index.ts",
              scope: approval.scope,
              approved: approval.approved,
              budget: undefined,
            };
          })()
        : (deps.loadScript?.(q.automationId) ??
          (() => {
            const src = deps.automationStore?.get(q.automationId);
            if (!src) return null;
            const isShared = src.manifest.scope === "shared";
            // A shared script runs only if it is the person's own (`scope !== "shared"`)
            // or came approved from the Hub (tracked in company setup_items with state === "on").
            const approved = isShared
              ? deps.core.setupItems.get("automation", q.automationId)?.state === "on"
              : true;
            return {
              code: src.code,
              entryFile: src.manifest.entryFile,
              scope: src.manifest.scope,
              approved,
              budget: src.manifest.budget,
            };
          })());

    if (!loaded) {
      return {
        queryId: qid,
        status: "error",
        errorKind: "broken",
        errorMessage: `Script "${q.automationId}" was not found on this computer.`,
        canRetry: false,
        canFixWithHelm: true,
        canTellOwner,
      };
    }

    if (loaded.scope === "shared" && loaded.approved !== true) {
      return {
        queryId: qid,
        status: "error",
        errorKind: "not_allowed",
        errorMessage: `Shared script "${q.automationId}" needs admin approval from your company Hub before it can run.`,
        canRetry: false,
        canFixWithHelm: false,
        canTellOwner,
      };
    }

    // Never serve cached rows if any declared connection has lost access/consent/sign-in.
    const allDeclaredMatched = [...connBySlot.values()].every((m) => m.state === "matched");
    if (!input.fresh && allDeclaredMatched) {
      const kept = deps.answerCache.get(cacheKey);
      if (kept && !kept.stale) {
        return { ...kept.entry.state, queryId: qid, status: "cached", cached: true, stale: false, fetchedAt: kept.entry.fetchedAt };
      }
    }

    const planned = buildQueryCall(doc, qid, { params, state: pageState });
    const flatFilters: Record<string, unknown> = {};
    if (input.filters) {
      for (const [k, v] of Object.entries(input.filters)) {
        if (k.startsWith("cursor:") || k.startsWith("search:")) continue;
        if (k.startsWith("cmp_")) {
          const comp = doc.components[k as keyof typeof doc.components];
          if (comp?.type === "blocks" && v && typeof v === "object" && !Array.isArray(v)) {
            Object.assign(flatFilters, v as Record<string, unknown>);
          }
          continue;
        }
        flatFilters[k] = v;
      }
    }
    const scriptInput: Record<string, unknown> = {
      ...params,
      ...flatFilters,
      ...(planned.kind === "call" ? planned.call.args : {}),
    };
    const remainingMs = Math.max(100, deadline - Date.now());
    let scriptAccessRefused: { kind: AppSourceErrorKind; canRetry: boolean; canFixWithHelm: boolean } | null = null;
    const kvNs = appScriptKvNamespace(doc.id);

    const result = await runIsolatedScriptSource({
      code: loaded.code,
      entryFile: loaded.entryFile,
      mode: isBlocksQuery ? "render" : "run",
      input: scriptInput,
      automation: {
        id: doc.id,
        name: doc.name,
        version: doc.revision,
        scope: loaded.scope,
      },
      user: { ...(userId !== "local" ? { id: userId } : {}), ...(deviceId ? { deviceId } : {}) },
      nowIso,
      timeoutMs: Math.min(remainingMs, loaded.budget?.maxDurationMs ?? DEFAULT_SCRIPT_TIMEOUT_MS),
      maxMcpCalls: loaded.budget?.maxMcpCalls ?? DEFAULT_SCRIPT_MAX_CALLS,
      maxCallsPerTool: loaded.budget?.maxCallsPerTool ?? DEFAULT_SCRIPT_MAX_CALLS_PER_TOOL,
      maxRowsReturned: loaded.budget?.maxRowsReturned ?? DEFAULT_SCRIPT_MAX_ROWS,
      signal: opts.signal,
      kv: {
        get: (key) => {
          const val = deps.core.automationKv.get(kvNs, key);
          return val === undefined ? { found: false, value: undefined } : { found: true, value: val };
        },
        list: (prefix) => deps.core.automationKv.list(kvNs, prefix),
      },
      callReadOnlyMcp: async (slotOrId, toolName, args, budget) => {
        // Scripts may ONLY reach connections declared by the app that are matched and consented.
        const match = resolveDeclaredSlotMatch(connections, slotOrId);
        if (!match) {
          const mapped = mapDoorErrorCode("not_declared");
          scriptAccessRefused = { kind: mapped.errorKind, canRetry: mapped.canRetry, canFixWithHelm: mapped.canFixWithHelm };
          throw new Error(`Connection "${slotOrId}" is not declared by this app.`);
        }
        const slotProblem = slotProblemForMatch(match, slotOrId, "load");
        if (slotProblem) {
          scriptAccessRefused = {
            kind: slotProblem.errorKind,
            canRetry: slotProblem.canRetry,
            canFixWithHelm: slotProblem.canFixWithHelm,
          };
          throw new Error(slotProblem.message);
        }
        const connId = match.boundConnectionId!;
        const cfg = deps.mcp.get(connId);
        if (!cfg || !cfg.enabled) {
          const mapped = mapDoorErrorCode("missing");
          scriptAccessRefused = { kind: mapped.errorKind, canRetry: mapped.canRetry, canFixWithHelm: mapped.canFixWithHelm };
          throw new Error(`Connect "${match.name}" to load this.`);
        }
        // Discover tools within the page deadline and strictly enforce read-only!
        let cachedAccess = toolsByConn.get(connId);
        if (!cachedAccess) {
          const discovered = await raceWithDeadline(
            deps.mcp.discoverTools(connId, {
              timeoutMs: Math.max(1, budget.timeoutMs),
              ...(opts.signal ? { signal: opts.signal } : {}),
            }),
            deadline,
            match.name,
            opts.signal,
          );
          cachedAccess = { ok: true, tools: discovered };
          toolsByConn.set(connId, cachedAccess);
        }
        if (!cachedAccess.ok) throw new Error(cachedAccess.error.message);
        const toolDef = cachedAccess.tools.find((t) => t.name === toolName);
        if (!toolDef) throw new Error(`Tool "${toolName}" is not available on "${match.name}".`);
        if (toolDef.annotations?.readOnlyHint !== true) {
          scriptAccessRefused = { kind: "not_allowed", canRetry: false, canFixWithHelm: false };
          throw new Error(`Refused: script sources may only call read-only tools ("${toolName}" can change data).`);
        }

        let raw: McpCallResult;
        try {
          raw = await callAppMcpTool(
            {
              target: { kind: "app", doc, slotBindings, slot: match.slot },
              tool: toolName,
              args,
              mode: "read",
              tools: cachedAccess.tools,
              meta: makeMeta(budget.remainingRows, budget.timeoutMs, budget.remainingCalls),
              timeoutMs: budget.timeoutMs,
              ...(opts.signal ? { signal: opts.signal } : {}),
            },
            { core: deps.core, mcp: deps.mcp, mcpOAuth: deps.mcpOAuth },
          );
        } catch (e) {
          if (e instanceof AppMcpDoorError) {
            const mapped = mapDoorErrorCode(e.code);
            scriptAccessRefused = { kind: mapped.errorKind, canRetry: mapped.canRetry, canFixWithHelm: mapped.canFixWithHelm };
          }
          throw e;
        }
        const decoded = decodeMcpResult(raw);
        if (raw.isError) {
          const structured = extractStructuredError(decoded);
          const msg = structured.message ?? `Tool "${toolName}" failed.`;
          const classified = classifyMcpFailure(match.name, new Error(msg));
          if (classified.kind === "not_allowed" || classified.kind === "not_signed_in") {
            scriptAccessRefused = {
              kind: classified.kind,
              canRetry: classified.canRetry,
              canFixWithHelm: classified.canFixWithHelm,
            };
          }
          throw new Error(msg);
        }
        const rmeta = parseResponseMeta(raw._meta ?? raw.meta);
        const rows = rmeta.rowsReturned ?? inferRows(decoded);
        return {
          value: budget.raw
            ? { value: decoded, content: raw.content, isError: !!raw.isError, meta: raw._meta ?? raw.meta ?? null }
            : decoded,
          rows,
          ...(rmeta.nPlusOne ? { nPlusOne: `${match.slot} (${toolName}): ${rmeta.nPlusOne.message}` } : {}),
        };
      },
    });

    for (const w of result.warnings) warnings.push(w);

    if (!result.ok) {
      const refused = scriptAccessRefused as { kind: AppSourceErrorKind; canRetry: boolean; canFixWithHelm: boolean } | null;
      const err: ClassifiedError = refused
        ? {
            kind: refused.kind,
            message: result.error,
            canRetry: refused.canRetry,
            canFixWithHelm: refused.canFixWithHelm,
          }
        : {
            kind: result.timedOut ? "too_slow" : "broken",
            message: result.error,
            canRetry: !result.budgetExceeded,
            canFixWithHelm: true,
          };
      return fallbackWithCache(qid, cacheKey, err);
    }

    const picked = q.resultPath ? readField(result.value, q.resultPath) : result.value;
    if (q.resultPath && picked === undefined) {
      return fallbackWithCache(
        qid,
        cacheKey,
        classifyMcpFailure("this script", new Error(`Unexpected shape: missing "${q.resultPath}" in script result`)),
      );
    }

    if (isBlocksQuery) {
      const parsedSpec = AutomationUiSpecSchema.safeParse(picked);
      if (!parsedSpec.success) {
        const issue = parsedSpec.error.issues[0];
        return fallbackWithCache(qid, cacheKey, {
          kind: "broken",
          message: `This scripted page returned invalid blocks (${issue?.message ?? "expected version: 1 and blocks array"}). Ask Helm to fix it.`,
          canRetry: false,
          canFixWithHelm: true,
        });
      }
      const state: AppSourceState = {
        queryId: qid,
        status: "ok",
        data: parsedSpec.data,
        fetchedAt: deps.clock().toISOString(),
        cached: false,
        stale: false,
      };
      deps.answerCache.set(cacheKey, state);
      return state;
    }

    const reqPaging = input.paging?.[qid];
    const pageNum = reqPaging?.page ?? 1;
    const pageSize = STUDIO_DEFAULT_PAGE_SIZE;
    let rows: StudioRow[] | undefined;
    let scanned: number | undefined;
    let hasMore: boolean | undefined;
    let total: number | undefined;
    let isListPayload = false;

    const rawList = Array.isArray(picked)
      ? picked
      : picked && typeof picked === "object" && Array.isArray((picked as Record<string, unknown>).items)
        ? ((picked as Record<string, unknown>).items as unknown[])
        : picked && typeof picked === "object" && Array.isArray((picked as Record<string, unknown>).rows)
          ? ((picked as Record<string, unknown>).rows as unknown[])
          : null;

    if (rawList) {
      isListPayload = true;
      const checked = extractValidatedRowList(rawList, "this script");
      if (!checked.ok) return fallbackWithCache(qid, cacheKey, checked.error);
      const sliced = applyInMemorySearchSortPage(checked.rows, {
        sort: reqPaging?.sort,
        page: pageNum,
        pageSize: Math.min(STUDIO_LIMITS.maxPageSize, pageSize),
      });
      rows = sliced.rows;
      scanned = sliced.scanned;
      total = sliced.total;
      hasMore = sliced.hasMore;
    } else if (picked && typeof picked === "object") {
      rows = [picked as StudioRow];
    }

    if (!opts.skipOutputDriftCheck && rows && rows.length > 0 && (isListPayload || Boolean(deps.answerCache.get(cacheKey)))) {
      const drift = detectOutputFieldDrift(doc, input.pageId, qid, rows, "this script");
      if (drift) {
        return fallbackWithCache(qid, cacheKey, {
          kind: "changed",
          message: drift.message,
          schemaDiff: drift.schemaDiff,
          details: drift.schemaDiff,
          canRetry: false,
          canFixWithHelm: true,
        });
      }
    }

    const state: AppSourceState = {
      queryId: qid,
      status: "ok",
      ...(!isListPayload ? { data: picked } : {}),
      ...(rows ? { rows } : {}),
      ...(total !== undefined ? { total } : {}),
      ...(scanned !== undefined ? { scanned } : {}),
      ...(hasMore !== undefined ? { hasMore } : {}),
      page: pageNum,
      pageSize,
      fetchedAt: deps.clock().toISOString(),
      cached: false,
      stale: false,
    };
    deps.answerCache.set(cacheKey, state);
    return state;
  };

  // Run each stage in parallel; notify caller as EACH source settles!
  for (const stage of plan.stages) {
    await Promise.all(
      stage.map(async (qid) => {
        const state = await runSingleQuery(qid);
        emitReady(qid, state);
      }),
    );
    if (opts.signal?.aborted) break;
  }

  return {
    appId: doc.id,
    pageId: input.pageId,
    docHash,
    fetchedAt: nowIso,
    offline: totalAttempted > 0 && offlineSources === totalAttempted,
    sources,
    connections,
    warnings,
  };
}
