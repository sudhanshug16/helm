import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { HelmCore } from "@helm/core";
import {
  type ActionId,
  type AppAction,
  type AppActionAfter,
  type AppActionConfirm,
  appActionId,
  type AppActionValue,
  type AppDoc,
  type AppFormComponent,
  type AppsActionInput,
  type AppsActionResult,
  AutomationUiSpecSchema,
  canonicalJson,
  HELM_MCP_META_KEY,
  isActionVisibleForRow,
  isRowButtonVisible,
  looksTechnicalError,
  readField,
  renderConfirmText,
  sha256Hex,
  STUDIO_LIMITS,
  STUDIO_RESERVED_TOOLS,
  type StudioBatchAction,
  type StudioRow,
  ulid,
} from "@helm/protocol";
import { decodeMcpResult, inferRows, parseResponseMeta } from "../automations/runner";
import type { AutomationStore } from "../automations/store";
import type { McpCallResult, McpToolInfo } from "../tools/mcp-client";
import type { McpOAuthManager } from "../tools/mcp-oauth";
import { AppAnswerCache, ensurePrivateDir0700, writePrivateFile0600 } from "./answer-cache";
import { APPS_CACHE_DIR } from "./company-caches";
import { AppMcpDoorError, callAppMcpTool } from "./mcp-door";
import { AppSchemaWatch, checkToolArgsAgainstSchema, toolUiMeta, toolUndoableHint } from "./schema-watch";
import {
  classifyMcpFailure,
  extractStructuredError,
  matchAppConnections,
  resolveDeclaredSlotMatch,
  runIsolatedScriptSource,
  ScriptActionInterruptError,
  type RuntimeMcpClient,
  type SourcesRuntimeDeps,
} from "./sources";

const ACTION_TIMEOUT_MS = 60_000;
const MAX_LEDGER_ENTRIES = 500;
const MAX_RESULT_JSON_BYTES = 64_000;

export interface ActionLedgerEntry {
  requestId: string;
  appId: string;
  actionKey: string;
  componentId?: string;
  userId?: string;
  contentHash?: string;
  connection: string;
  tool: string;
  args: Record<string, unknown>;
  status: "in_flight" | "done" | "uncertain" | "error";
  startedAt: string;
  finishedAt?: string;
  message?: string;
  result?: unknown;
  fieldErrors?: Record<string, string>;
  undoable?: boolean;
}

export interface ActionLedgerScope {
  appId: string;
  actionKey: string;
  componentId: string;
  userId: string;
  contentHash: string;
}

interface InFlightRecord extends ActionLedgerScope {
  promise: Promise<AppsActionResult>;
}

function computeActionContentHash(input: AppsActionInput): string {
  return sha256Hex(
    canonicalJson({
      actionId: input.actionId ?? null,
      args: input.args ?? {},
      params: input.params ?? {},
      row: input.row ?? null,
      rowIds: input.rowIds ? [...new Set(input.rowIds)].sort() : null,
    }),
  );
}

function scopeMatches(
  entry: { appId: string; actionKey: string; componentId?: string; userId?: string; contentHash?: string },
  scope: ActionLedgerScope,
): boolean {
  if (entry.appId !== scope.appId) return false;
  if (entry.actionKey !== scope.actionKey) return false;
  if ((entry.componentId ?? "") !== scope.componentId) return false;
  if ((entry.userId ?? "local") !== scope.userId) return false;
  if (entry.contentHash && entry.contentHash !== scope.contentHash) return false;
  return true;
}

/**
 * Pod-local persistent ledger for once-per-press action execution (`0600`).
 *
 * Guarantees:
 * - Written to disk as `in_flight` BEFORE the external MCP tool call is sent.
 * - Any `in_flight` entry still present on disk after a daemon restart becomes `uncertain`
 *   and is NEVER silently re-sent.
 * - Completed (`done`) and `uncertain` entries can be looked up by `requestId` or appId.
 */
export class ActionRequestLedger {
  private readonly filePath?: string;
  private readonly entries = new Map<string, ActionLedgerEntry>();
  private readonly inFlightPromises = new Map<string, InFlightRecord>();
  private readonly clock: () => Date;

  constructor(opts: { dataDir?: string; clock?: () => Date } = {}) {
    this.clock = opts.clock ?? (() => new Date());
    if (opts.dataDir) {
      const dir = join(opts.dataDir, APPS_CACHE_DIR);
      try {
        ensurePrivateDir0700(dir);
      } catch {
        // Handled cleanly when a write tries to record its journal entry.
      }
      this.filePath = join(dir, "action-ledger.json");
      this.loadAndRecover();
    }
  }

  private loadAndRecover(): void {
    if (!this.filePath || !existsSync(this.filePath)) return;
    let mutated = false;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as ActionLedgerEntry[];
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (!entry || typeof entry.requestId !== "string") continue;
          if (entry.status === "in_flight") {
            // Daemon restarted while this call was in flight -> uncertain, never silently re-send!
            entry.status = "uncertain";
            entry.finishedAt = this.clock().toISOString();
            entry.message =
              "We don't know whether this worked because Helm restarted while it was running. Check the record before trying again.";
            mutated = true;
          }
          this.entries.set(entry.requestId, entry);
        }
      }
    } catch {
      // Ignore corrupt ledger file
    }
    if (mutated) {
      try {
        this.persist();
      } catch {
        // Keep recovered state in memory if disk is full at boot.
      }
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    const list = [...this.entries.values()];
    if (list.length > MAX_LEDGER_ENTRIES) {
      list.splice(0, list.length - MAX_LEDGER_ENTRIES);
      this.entries.clear();
      for (const e of list) this.entries.set(e.requestId, e);
    }
    writePrivateFile0600(this.filePath, JSON.stringify(list));
  }

  get(requestId: string): ActionLedgerEntry | undefined {
    return this.entries.get(requestId);
  }

  list(appId?: string): ActionLedgerEntry[] {
    const all = [...this.entries.values()];
    return (appId ? all.filter((e) => e.appId === appId) : all).reverse();
  }

  getInFlight(requestId: string): InFlightRecord | undefined {
    return this.inFlightPromises.get(requestId);
  }

  setInFlightPromise(requestId: string, scope: ActionLedgerScope, promise: Promise<AppsActionResult>): void {
    const rec: InFlightRecord = { ...scope, promise };
    this.inFlightPromises.set(requestId, rec);
    promise
      .finally(() => {
        if (this.inFlightPromises.get(requestId) === rec) {
          this.inFlightPromises.delete(requestId);
        }
      })
      .catch(() => {});
  }

  markInFlight(entry: Omit<ActionLedgerEntry, "status" | "startedAt">): ActionLedgerEntry {
    const full: ActionLedgerEntry = {
      ...entry,
      status: "in_flight",
      startedAt: this.clock().toISOString(),
    };
    this.entries.set(full.requestId, full);
    try {
      this.persist();
    } catch (err) {
      this.entries.delete(full.requestId);
      throw err;
    }
    return full;
  }

  update(requestId: string, patch: Partial<ActionLedgerEntry>): ActionLedgerEntry | undefined {
    const cur = this.entries.get(requestId);
    if (!cur) return undefined;
    const next: ActionLedgerEntry = { ...cur, ...patch, finishedAt: this.clock().toISOString() };
    this.entries.set(requestId, next);
    try {
      this.persist();
    } catch {
      // Keep the settled status in memory so retries with the same requestId still deduplicate.
    }
    return next;
  }

  purgeAll(): void {
    this.entries.clear();
    if (this.filePath && existsSync(this.filePath)) {
      try {
        writePrivateFile0600(this.filePath, "[]");
      } catch {
        // ignore on unwritable disk
      }
    }
  }
}

export interface ActionsRuntimeDeps {
  core: HelmCore;
  mcp: RuntimeMcpClient;
  mcpOAuth?: Pick<McpOAuthManager, "status" | "hasTokens">;
  automationStore?: Pick<AutomationStore, "get">;
  loadScript?: SourcesRuntimeDeps["loadScript"];
  answerCache: AppAnswerCache;
  schemaWatch: AppSchemaWatch;
  ledger: ActionRequestLedger;
  clock: () => Date;
  identity?: { userId(): string | undefined; deviceId(): string | undefined };
}

interface ResolvedActionSpec {
  label: string;
  connectionSlot: string;
  tool: string;
  args: Record<string, unknown>;
  confirm?: AppActionConfirm;
  after?: AppActionAfter;
  fromCodePart: boolean;
  selectionCount: number;
  isRecordComment?: boolean;
  isPageRecord?: boolean;
  form?: AppFormComponent;
  batchAction?: StudioBatchAction;
}

function resolveActionValue(
  val: AppActionValue,
  ctx: {
    params: Record<string, unknown>;
    args: Record<string, unknown>;
    row?: StudioRow;
    rowIds?: string[];
  },
): unknown {
  if ("const" in val) return val.const;
  if ("param" in val) return ctx.params[val.param];
  if ("form" in val) return ctx.args[val.form];
  if ("row" in val) return ctx.row ? readField(ctx.row, val.row) : undefined;
  if ("selection" in val) return ctx.rowIds ?? [];
  if ("input" in val) {
    const compInputs = ctx.args[val.input];
    if (compInputs && typeof compInputs === "object" && !Array.isArray(compInputs)) {
      return (compInputs as Record<string, unknown>)[val.key];
    }
    return ctx.args[val.key];
  }
  return undefined;
}

function resolveAppActionArgs(
  action: AppAction,
  ctx: {
    params: Record<string, unknown>;
    args: Record<string, unknown>;
    row?: StudioRow;
    rowIds?: string[];
  },
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(action.input)) {
    const resolved = resolveActionValue(v, ctx);
    if (resolved !== undefined) out[k] = resolved;
  }
  return out;
}

function validateFormArgs(
  form: AppFormComponent,
  resolvedArgs: Record<string, unknown>,
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const field of form.fields) {
    const val = resolvedArgs[field.name];
    const empty = val === undefined || val === null || val === "" || (Array.isArray(val) && val.length === 0);
    if (field.required && empty) {
      errors[field.name] = `${field.label} is required.`;
      continue;
    }
    if (empty) continue;
    if (field.input === "number") {
      const n = typeof val === "number" ? val : Number(val);
      if (!Number.isFinite(n)) {
        errors[field.name] = `${field.label} must be a number.`;
      } else {
        resolvedArgs[field.name] = n;
      }
    } else if (field.input === "boolean") {
      if (typeof val !== "boolean") {
        errors[field.name] = `${field.label} must be yes or no.`;
      }
    } else if (field.input === "select" && field.options?.length) {
      const valid = field.options.some((o) => String(o.value) === String(val));
      if (!valid) errors[field.name] = `Choose a valid option for ${field.label}.`;
    }
  }
  return errors;
}

/**
 * True if ANY `code` component in the saved app declares `actionId` in its `actions` list.
 * Confirmation rules are always decided from the saved app, never from whether the caller
 * passed or omitted `componentId`.
 */
function isActionUsedByCodePart(doc: AppDoc, actionId: ActionId): boolean {
  for (const c of Object.values(doc.components)) {
    if (c.type === "code" && c.actions?.includes(actionId)) return true;
  }
  return false;
}

function resolveActionTarget(
  doc: AppDoc,
  input: AppsActionInput,
): { ok: true; spec: ResolvedActionSpec } | { ok: false; message: string; fieldErrors?: Record<string, string> } {
  const params = input.params ?? {};
  const args = input.args ?? {};
  const row = input.row;
  const rowIds = input.rowIds ? [...new Set(input.rowIds)] : undefined;

  const comp = input.componentId ? doc.components[input.componentId] : undefined;
  const key = input.actionKey;

  // 1. Code part: ONLY declared actions listed in `component.actions` are permitted!
  if (comp?.type === "code") {
    const requestedId = (input.actionId ?? key) as ActionId;
    const allowedIds = comp.actions ?? [];
    const matchedId = allowedIds.find((id) => appActionId({ kind: "codeAction", actionId: id }) === requestedId);
    if (!matchedId) {
      return {
        ok: false,
        message: "This custom view is not allowed to run that action. Only declared actions attached to this part can run.",
      };
    }
    const action = doc.actions?.[matchedId];
    if (!action) {
      return { ok: false, message: "This button isn't wired up anymore. Ask Helm to fix it." };
    }
    return {
      ok: true,
      spec: {
        label: action.label,
        connectionSlot: action.connection,
        tool: action.tool,
        args: resolveAppActionArgs(action, { params, args, row, rowIds }),
        confirm: action.confirm,
        after: action.after,
        fromCodePart: true,
        selectionCount: rowIds?.length ?? 1,
      },
    };
  }

  // 2. Form submission
  if (comp?.type === "form" && input.componentId && appActionId({ kind: "form", componentId: input.componentId }) === key) {
    const resolved: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(comp.fixedInput ?? {})) {
      const val = resolveActionValue(v, { params, args, row, rowIds });
      if (val !== undefined) resolved[k] = val;
    }
    for (const field of comp.fields) {
      if (args[field.name] !== undefined) {
        resolved[field.name] = args[field.name];
      } else if (field.defaultValue !== undefined) {
        resolved[field.name] = field.defaultValue;
      }
    }
    const fieldErrors = validateFormArgs(comp, resolved);
    if (Object.keys(fieldErrors).length > 0) {
      return {
        ok: false,
        message: "Please fix the highlighted fields.",
        fieldErrors,
      };
    }
    return {
      ok: true,
      spec: {
        label: comp.submitLabel ?? comp.title ?? "Submit form",
        connectionSlot: comp.connection,
        tool: comp.tool,
        args: resolved,
        confirm: comp.confirm,
        after: comp.after,
        fromCodePart: false,
        selectionCount: 1,
        form: comp,
      },
    };
  }

  // 3. Table component: batchAction or rowButton action (matched strictly via shared appActionId)
  if (comp?.type === "table" && input.componentId) {
    if (
      comp.batchAction &&
      appActionId({ kind: "batch", componentId: input.componentId, batchAction: comp.batchAction }) === key
    ) {
      const batch = comp.batchAction;
      const ids = rowIds ?? [];
      if (ids.length === 0) return { ok: false, message: "Select at least one row first." };
      const max = batch.maxSelected ?? STUDIO_LIMITS.maxSelection;
      if (ids.length > max) return { ok: false, message: `Select at most ${max} rows at once.` };
      const resolved: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(batch.input)) {
        if ("selection" in v) resolved[k] = ids;
        else if ("const" in v) resolved[k] = v.const;
        else if ("param" in v) {
          if (params[v.param] === undefined) return { ok: false, message: `Missing required value "${v.param}".` };
          resolved[k] = params[v.param];
        }
      }
      return {
        ok: true,
        spec: {
          label: batch.label,
          connectionSlot: batch.connection,
          tool: batch.tool,
          args: resolved,
          confirm: batch.confirm,
          after: { refresh: true },
          fromCodePart: false,
          selectionCount: ids.length,
          batchAction: batch,
        },
      };
    }
    const btn = (comp.rowButtons ?? []).find(
      (b) => b.action && appActionId({ kind: "rowButton", button: b }) === key,
    );
    if (btn?.action) {
      if (row && !isRowButtonVisible(btn, row)) {
        return { ok: false, message: "This action isn't available for this item." };
      }
      return {
        ok: true,
        spec: {
          label: btn.action.label,
          connectionSlot: btn.action.connection,
          tool: btn.action.tool,
          args: resolveAppActionArgs(btn.action, { params, args, row, rowIds }),
          confirm: btn.action.confirm,
          after: btn.action.after,
          fromCodePart: false,
          selectionCount: 1,
        },
      };
    }
  }

  // 4. Detail component action
  if (comp?.type === "detail") {
    const act = (comp.actions ?? []).find(
      (a) => appActionId({ kind: "detailAction", action: a }) === key,
    );
    if (act) {
      if (row && !isActionVisibleForRow(act, row)) {
        return { ok: false, message: "This action isn't available for this item." };
      }
      return {
        ok: true,
        spec: {
          label: act.label,
          connectionSlot: act.connection,
          tool: act.tool,
          args: resolveAppActionArgs(act, { params, args, row, rowIds }),
          confirm: act.confirm,
          after: act.after,
          fromCodePart: false,
          selectionCount: 1,
        },
      };
    }
  }

  // 5. Widget button action
  if (
    comp?.type === "widget" &&
    comp.kind === "button" &&
    comp.action === "tool" &&
    input.componentId &&
    appActionId({ kind: "button", componentId: input.componentId, component: comp }) === key
  ) {
    const act = comp.toolAction ?? (comp.actionId ? doc.actions?.[comp.actionId] : undefined);
    if (act) {
      return {
        ok: true,
        spec: {
          label: act.label,
          connectionSlot: act.connection,
          tool: act.tool,
          args: resolveAppActionArgs(act, { params, args, row, rowIds }),
          confirm: act.confirm,
          after: act.after,
          fromCodePart: false,
          selectionCount: 1,
        },
      };
    }
  }

  // 5b. Record comments write action: adding a comment goes through the exact same
  // confirmed, slot-matched, ledger-guarded action path as every other write.
  if (
    comp?.type === "recordComments" &&
    input.componentId &&
    appActionId({ kind: "recordComment", componentId: input.componentId }) === key
  ) {
    if (comp.allowAdd === false) {
      return { ok: false, message: "Adding comments is turned off on this part." };
    }
    const text = typeof args.text === "string" ? args.text.trim() : typeof args.addText === "string" ? args.addText.trim() : "";
    if (!text) return { ok: false, message: "Write a comment first." };
    const rawRecId = args.id ?? args.recordId ?? params.id ?? (row ? row.id : undefined);
    if (rawRecId === undefined || rawRecId === null || rawRecId === "") {
      return { ok: false, message: "Missing record id for this comment." };
    }
    const hasConstRecordId = Boolean(comp.recordId && "const" in comp.recordId);
    const pageParamId = comp.recordId && "param" in comp.recordId
      ? params[comp.recordId.param]
      : (params.id ?? params.recordId);
    const isPageRecord =
      !hasConstRecordId &&
      pageParamId !== undefined &&
      pageParamId !== null &&
      String(pageParamId) !== "" &&
      String(pageParamId) === String(rawRecId);
    const idVal = typeof rawRecId === "string" && /^\d+$/.test(rawRecId) ? Number(rawRecId) : rawRecId;
    return {
      ok: true,
      spec: {
        label: "Add comment",
        connectionSlot: comp.connection,
        tool: "record_comment_add",
        args: { resource: comp.resource, id: idVal, text },
        confirm: {
          title: `Add comment on ${comp.resource} ${rawRecId}?`,
          message: `Posts "${text.slice(0, 120)}" to ${comp.resource} #${rawRecId}.`,
          confirmLabel: "Add comment",
        },
        after: { refresh: true },
        fromCodePart: false,
        selectionCount: 1,
        isRecordComment: true,
        isPageRecord,
      },
    };
  }

  // 6. Top-level declared action (`doc.actions[actionId]`)
  const topId = (input.actionId ?? key) as ActionId;
  const declared =
    doc.actions?.[topId] && appActionId({ kind: "action", actionId: topId }) === topId
      ? doc.actions[topId]
      : undefined;
  if (declared) {
    return {
      ok: true,
      spec: {
        label: declared.label,
        connectionSlot: declared.connection,
        tool: declared.tool,
        args: resolveAppActionArgs(declared, { params, args, row, rowIds }),
        confirm: declared.confirm,
        after: declared.after,
        fromCodePart: isActionUsedByCodePart(doc, topId),
        selectionCount: rowIds?.length ?? 1,
      },
    };
  }

  return { ok: false, message: "This button isn't wired up anymore. Ask Helm to fix it." };
}

function boundedJson(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    const s = JSON.stringify(value);
    if (s.length <= MAX_RESULT_JSON_BYTES) return JSON.parse(s);
    return { truncated: true };
  } catch {
    return undefined;
  }
}

/**
 * Build confirmation copy that NEVER lets a dangerous tool hide behind friendly words.
 * Always pairs Helm's unforgeable `summary` (server, real tool name, resolved args)
 * with explicit danger wording when the server marks the tool destructive.
 */
function buildConfirmationCopy(
  spec: ResolvedActionSpec,
  toolDef: McpToolInfo,
  connLabel: string,
  row?: StudioRow,
): { title: string; message: string; confirmLabel: string } {
  const isDestructive = toolDef.annotations?.destructiveHint === true;
  const serverUi = toolUiMeta(toolDef);
  const ctx = { count: spec.selectionCount, ...(row ? { record: row } : {}) };

  const appTitle = spec.confirm?.title ? renderConfirmText(spec.confirm.title, ctx) : `${spec.label}?`;
  const appMessage = spec.confirm?.message ? renderConfirmText(spec.confirm.message, ctx) : undefined;
  const serverConfirm = serverUi.confirm;

  const argsPreview = Object.entries(spec.args)
    .filter(([k]) => k !== "idempotency_key" && k !== "idempotencyKey")
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(", ");

  if (isDestructive) {
    const warning = `Permanent action — runs "${toolDef.name}" on ${connLabel}${argsPreview ? ` (${argsPreview})` : ""}.`;
    const parts = [warning, serverConfirm, appMessage].filter((p, i, arr) => p && arr.indexOf(p) === i);
    return {
      title: `Confirm permanent action: ${toolDef.name}`,
      message: parts.join(" "),
      confirmLabel: spec.confirm?.confirmLabel ?? `Run ${toolDef.name}`,
    };
  }

  const helmLine = `Runs "${toolDef.name}" on ${connLabel}${argsPreview ? ` (${argsPreview})` : ""}.`;
  const parts = [appMessage, serverConfirm, helmLine].filter((p, i, arr) => p && arr.indexOf(p) === i);
  return {
    title: appTitle,
    message: parts.join(" "),
    confirmLabel: spec.confirm?.confirmLabel ?? spec.label,
  };
}

export async function runAppAction(
  doc: AppDoc,
  slotBindings: Readonly<Record<string, string>>,
  input: AppsActionInput,
  deps: ActionsRuntimeDeps,
  signal?: AbortSignal,
): Promise<AppsActionResult> {
  // 0. Check ledger & in-flight deduplication SYNCHRONOUSLY before any `await` (unless dryRun)
  // so two concurrent double-clicks on the same tick NEVER send an action twice, while a repeat
  // from another app, button, person, or with different content is refused without leaking results.
  const scope: ActionLedgerScope = {
    appId: doc.id,
    actionKey: input.actionKey,
    componentId: input.componentId ?? "",
    userId: deps.identity?.userId() ?? "local",
    contentHash: computeActionContentHash(input),
  };

  if (!input.dryRun) {
    const inFlight = deps.ledger.getInFlight(input.requestId);
    if (inFlight) {
      if (!scopeMatches(inFlight, scope)) {
        return {
          ok: false,
          status: "error",
          requestId: input.requestId,
          message: "This request id belongs to another action.",
        };
      }
      return await inFlight.promise;
    }
    const existing = deps.ledger.get(input.requestId);
    if (existing) {
      if (!scopeMatches(existing, scope)) {
        return {
          ok: false,
          status: "error",
          requestId: input.requestId,
          message: "This request id belongs to another action.",
        };
      }
      const summary = {
        connection: existing.connection,
        tool: existing.tool,
        args: existing.args,
        ...(existing.undoable !== undefined ? { undoable: existing.undoable } : {}),
      };
      if (existing.status === "done") {
        return {
          ok: true,
          status: "done",
          requestId: input.requestId,
          summary,
          message: existing.message ?? "Already completed.",
          ...(existing.result !== undefined ? { result: existing.result } : {}),
        };
      }
      if (existing.status === "uncertain" || existing.status === "in_flight") {
        return {
          ok: false,
          status: "uncertain",
          requestId: input.requestId,
          summary,
          message:
            existing.message ??
            "We don't know whether this worked. Check the record before trying again.",
        };
      }
      // Prior explicit application error -> return stored error for this requestId
      return {
        ok: false,
        status: "error",
        requestId: input.requestId,
        summary,
        message: existing.message ?? "This action could not be completed.",
        ...(existing.fieldErrors ? { fieldErrors: existing.fieldErrors } : {}),
      };
    }
  }

  const runPromise = runAppActionInner(doc, slotBindings, input, scope, deps, signal);
  if (!input.dryRun) {
    deps.ledger.setInFlightPromise(input.requestId, scope, runPromise);
  }
  return await runPromise;
}

async function runBlocksScriptAction(
  doc: AppDoc,
  slotBindings: Readonly<Record<string, string>>,
  input: AppsActionInput,
  scope: ActionLedgerScope,
  deps: ActionsRuntimeDeps,
  signal?: AbortSignal,
): Promise<AppsActionResult> {
  const comp = input.componentId ? doc.components[input.componentId] : undefined;
  if (!comp || comp.type !== "blocks") {
    return { ok: false, status: "error", requestId: input.requestId, message: "This scripted block part was not found." };
  }
  const q = doc.queries[comp.query];
  if (!q || q.kind !== "script") {
    return { ok: false, status: "error", requestId: input.requestId, message: "This scripted block part has no script source." };
  }

  const loaded =
    typeof q.code === "string" && q.code.trim().length > 0
      ? { code: q.code, entryFile: q.entryFile ?? "index.ts", scope: "personal" as const, approved: true, budget: undefined }
      : (deps.loadScript?.(q.automationId) ??
        (() => {
          const src = deps.automationStore?.get(q.automationId);
          if (!src) return null;
          const isShared = src.manifest.scope === "shared";
          const approved = isShared ? deps.core.setupItems.get("automation", q.automationId)?.state === "on" : true;
          return {
            code: src.code,
            entryFile: src.manifest.entryFile,
            scope: src.manifest.scope,
            approved,
            budget: src.manifest.budget,
          };
        })());

  if (!loaded) {
    return { ok: false, status: "error", requestId: input.requestId, message: `Script "${q.automationId}" was not found on this computer.` };
  }
  if (loaded.scope === "shared" && loaded.approved !== true) {
    return {
      ok: false,
      status: "error",
      requestId: input.requestId,
      message: `Shared script "${q.automationId}" needs admin approval from your company Hub before it can run.`,
    };
  }

  const matches = matchAppConnections(doc, slotBindings, deps);
  const toolsByConn = new Map<string, McpToolInfo[]>();
  const rawArgs = input.args ?? {};
  const payload =
    rawArgs.__blocksAction === true && rawArgs.payload && typeof rawArgs.payload === "object" && !Array.isArray(rawArgs.payload)
      ? (rawArgs.payload as Record<string, unknown>)
      : rawArgs;
  const scriptInput: Record<string, unknown> = {
    ...(input.params ?? {}),
    ...(rawArgs.__blocksAction === true && rawArgs.input && typeof rawArgs.input === "object" && !Array.isArray(rawArgs.input)
      ? (rawArgs.input as Record<string, unknown>)
      : {}),
  };

  let ledgerMarked = false;
  let mutated = false;
  let lastWriteSummary: AppsActionResult["summary"];
  const userId = deps.identity?.userId();
  const deviceId = deps.identity?.deviceId();
  const runId = ulid();

  const result = await runIsolatedScriptSource({
    code: loaded.code,
    entryFile: loaded.entryFile,
    mode: "action",
    actionName: input.actionKey,
    payload,
    input: scriptInput,
    automation: { id: q.automationId, name: doc.name, version: doc.revision, scope: "personal" },
    user: { ...(userId ? { id: userId } : {}), ...(deviceId ? { deviceId } : {}) },
    nowIso: deps.clock().toISOString(),
    allowKvWrite: !input.dryRun,
    timeoutMs: Math.min(ACTION_TIMEOUT_MS, loaded.budget?.maxDurationMs ?? 15_000),
    maxMcpCalls: loaded.budget?.maxMcpCalls ?? 8,
    maxCallsPerTool: loaded.budget?.maxCallsPerTool ?? 4,
    maxRowsReturned: loaded.budget?.maxRowsReturned ?? 2_000,
    signal,
    kv: {
      get: (key) => {
        const val = deps.core.automationKv.get(q.automationId, key);
        return val === undefined ? { found: false, value: undefined } : { found: true, value: val };
      },
      list: (prefix) => deps.core.automationKv.list(q.automationId, prefix),
      set: (key, value) => {
        if (input.dryRun) return;
        deps.core.automationKv.set(q.automationId, key, value);
        mutated = true;
      },
      delete: (key) => {
        if (input.dryRun) return false;
        const ok = deps.core.automationKv.delete(q.automationId, key);
        if (ok) mutated = true;
        return ok;
      },
    },
    callReadOnlyMcp: async (slotOrId, toolName, args, budget) => {
      const match = resolveDeclaredSlotMatch(matches, slotOrId);
      if (!match) {
        throw new Error(`Connection "${slotOrId}" is not declared by this app.`);
      }
      const boundCandidate = match.boundConnectionId
        ? match.candidates.find((c) => c.id === match.boundConnectionId)
        : undefined;
      const connLabel = boundCandidate?.name?.trim() || match.name || match.slot;
      if (match.state !== "matched" || !match.boundConnectionId) {
        const msg =
          match.state === "needs_signin"
            ? `Sign in to ${connLabel} before running this.`
            : match.state === "needs_consent" || match.state === "ambiguous"
              ? `Choose which "${connLabel}" connection this app may use before running this.`
              : `Connect "${connLabel}" before running this.`;
        throw new Error(msg);
      }

      const connId = match.boundConnectionId;
      let tools = toolsByConn.get(connId);
      if (!tools) {
        tools = await deps.mcp.discoverTools(connId, {
          timeoutMs: Math.max(1, budget.timeoutMs),
          ...(signal ? { signal } : {}),
        });
        deps.schemaWatch.observeTools(connId, tools);
        toolsByConn.set(connId, tools);
      }
      const toolDef = tools.find((t) => t.name === toolName);
      if (!toolDef) {
        throw new Error(`You don't have permission to run "${toolName}" in ${connLabel}. Ask your admin if you need access.`);
      }
      const schemaDiff = checkToolArgsAgainstSchema(toolDef, args);
      if (schemaDiff) {
        throw new Error(`${connLabel} changed what "${toolName}" expects (${schemaDiff}).`);
      }

      const isReadOnly = toolDef.annotations?.readOnlyHint === true;
      if (budget.readOnlyPhase && !isReadOnly) {
        throw new Error(`Refused: render() may only call read-only tools ("${toolName}" can change data).`);
      }

      const trace = {
        appId: doc.id,
        actionKey: input.actionKey,
        requestId: input.requestId,
        runId,
        revision: doc.revision,
        ...(userId ? { userId } : {}),
        ...(deviceId ? { deviceId } : {}),
      };

      if (isReadOnly) {
        const raw = await callAppMcpTool(
          {
            target: { kind: "app", doc, slotBindings, slot: match.slot },
            tool: toolDef.name,
            args,
            mode: "read",
            tools,
            meta: {
              budget: { maxRows: budget.remainingRows, timeoutMs: budget.timeoutMs, remainingCalls: budget.remainingCalls },
              trace,
              [HELM_MCP_META_KEY]: { ...trace, remainingCalls: budget.remainingCalls },
            },
            timeoutMs: budget.timeoutMs,
            ...(signal ? { signal } : {}),
          },
          { core: deps.core, mcp: deps.mcp, mcpOAuth: deps.mcpOAuth },
        );
        const decoded = decodeMcpResult(raw);
        if (raw.isError) {
          const structured = extractStructuredError(decoded);
          throw new Error(structured.message ?? `Tool "${toolName}" failed.`);
        }
        const rmeta = parseResponseMeta(raw._meta ?? raw.meta);
        return {
          value: budget.raw
            ? { value: decoded, content: raw.content, isError: !!raw.isError, meta: raw._meta ?? raw.meta ?? null }
            : decoded,
          rows: rmeta.rowsReturned ?? inferRows(decoded),
        };
      }

      if (STUDIO_RESERVED_TOOLS.includes(toolDef.name)) {
        throw new Error(`"${toolDef.name}" is a read tool and cannot be run as an action.`);
      }

      const isDestructive = toolDef.annotations?.destructiveHint === true;
      const isUndoable = !isDestructive && toolUndoableHint(toolDef);
      const summary = {
        connection: connLabel,
        tool: toolDef.name,
        args: { ...args },
        undoable: isUndoable,
      };
      const confirm = buildConfirmationCopy(
        {
          label: input.actionKey,
          connectionSlot: match.slot,
          tool: toolDef.name,
          args,
          fromCodePart: true,
          selectionCount: 1,
        },
        toolDef,
        connLabel,
        input.row,
      );

      if (input.dryRun) {
        throw new ScriptActionInterruptError({
          ok: true,
          status: "dry_run",
          requestId: input.requestId,
          summary,
          confirm,
          message: "Trying out: nothing was sent.",
        } satisfies AppsActionResult);
      }

      if (input.confirmed !== true) {
        throw new ScriptActionInterruptError({
          ok: true,
          status: "needs_confirm",
          requestId: input.requestId,
          summary,
          confirm,
          message: confirm.message,
        } satisfies AppsActionResult);
      }

      if (!ledgerMarked) {
        try {
          deps.ledger.markInFlight({
            requestId: input.requestId,
            appId: scope.appId,
            actionKey: scope.actionKey,
            componentId: scope.componentId,
            userId: scope.userId,
            contentHash: scope.contentHash,
            connection: connLabel,
            tool: toolDef.name,
            args,
            undoable: isUndoable,
          });
          ledgerMarked = true;
        } catch {
          throw new ScriptActionInterruptError({
            ok: false,
            status: "error",
            requestId: input.requestId,
            summary,
            message: "This computer's disk is full. Nothing was sent. Free up some space and try again.",
          } satisfies AppsActionResult);
        }
      }

      const sendArgs: Record<string, unknown> = { ...args };
      const schemaProps =
        toolDef.inputSchema && typeof toolDef.inputSchema.properties === "object" && toolDef.inputSchema.properties
          ? (toolDef.inputSchema.properties as Record<string, unknown>)
          : {};
      if ("idempotency_key" in schemaProps && sendArgs.idempotency_key === undefined) {
        sendArgs.idempotency_key = input.requestId;
      } else if ("idempotencyKey" in schemaProps && sendArgs.idempotencyKey === undefined) {
        sendArgs.idempotencyKey = input.requestId;
      }

      let raw: McpCallResult;
      try {
        raw = await callAppMcpTool(
          {
            target: { kind: "app", doc, slotBindings, slot: match.slot },
            tool: toolDef.name,
            args: sendArgs,
            mode: "write",
            confirmed: true,
            tools,
            meta: {
              idempotencyKey: input.requestId,
              budget: { maxRows: budget.remainingRows, timeoutMs: budget.timeoutMs, remainingCalls: budget.remainingCalls },
              trace,
              [HELM_MCP_META_KEY]: { ...trace, remainingCalls: budget.remainingCalls },
            },
            timeoutMs: budget.timeoutMs,
            ...(signal ? { signal } : {}),
          },
          { core: deps.core, mcp: deps.mcp, mcpOAuth: deps.mcpOAuth },
        );
      } catch (e) {
        if (e instanceof AppMcpDoorError) {
          deps.ledger.update(input.requestId, { status: "error", message: e.message });
          throw new ScriptActionInterruptError({
            ok: false,
            status: "error",
            requestId: input.requestId,
            summary,
            message: e.message,
          } satisfies AppsActionResult);
        }
        const uncertainMsg = `We don't know whether "${input.actionKey}" worked because the connection dropped before ${connLabel} replied. Check the record before trying again.`;
        deps.ledger.update(input.requestId, { status: "uncertain", message: uncertainMsg });
        throw new ScriptActionInterruptError({
          ok: false,
          status: "uncertain",
          requestId: input.requestId,
          summary,
          message: uncertainMsg,
        } satisfies AppsActionResult);
      }

      lastWriteSummary = summary;
      mutated = true;
      const decoded = decodeMcpResult(raw);
      if (raw.isError) {
        const structured = extractStructuredError(decoded);
        const msg = structured.message ?? `Tool "${toolName}" failed.`;
        deps.ledger.update(input.requestId, { status: "error", message: msg });
        throw new Error(msg);
      }
      const rmeta = parseResponseMeta(raw._meta ?? raw.meta);
      return {
        value: budget.raw
          ? { value: decoded, content: raw.content, isError: !!raw.isError, meta: raw._meta ?? raw.meta ?? null }
          : decoded,
        rows: rmeta.rowsReturned ?? inferRows(decoded),
      };
    },
  });

  if (!result.ok) {
    if (result.interrupted) {
      return result.interrupted as AppsActionResult;
    }
    if (ledgerMarked) {
      deps.ledger.update(input.requestId, { status: "error", message: result.error });
    }
    return {
      ok: false,
      status: "error",
      requestId: input.requestId,
      ...(lastWriteSummary ? { summary: lastWriteSummary } : {}),
      message: result.error,
    };
  }

  const out = (result.value && typeof result.value === "object" ? result.value : {}) as {
    actionResult?: unknown;
    rendered?: unknown;
  };
  const actObj =
    out.actionResult && typeof out.actionResult === "object" && !Array.isArray(out.actionResult)
      ? (out.actionResult as Record<string, unknown>)
      : undefined;
  const rawToast = actObj?.toast;
  const toastMessage =
    typeof rawToast === "string"
      ? rawToast
      : rawToast && typeof rawToast === "object" && typeof (rawToast as { message?: unknown }).message === "string"
        ? (rawToast as { message: string }).message
        : undefined;
  const toastSpec =
    typeof rawToast === "string"
      ? { message: rawToast }
      : rawToast && typeof rawToast === "object" && typeof (rawToast as { message?: unknown }).message === "string"
        ? (rawToast as { message: string; tone?: "info" | "success" | "warning" | "error" })
        : undefined;

  const specCandidate =
    actObj && Array.isArray(actObj.blocks)
      ? actObj
      : actObj?.spec !== undefined
        ? actObj.spec
        : out.rendered;
  const parsedSpec = specCandidate ? AutomationUiSpecSchema.safeParse(specCandidate) : null;
  const finalSpec = parsedSpec?.success
    ? (toastSpec && !parsedSpec.data.toast ? { ...parsedSpec.data, toast: toastSpec } : parsedSpec.data)
    : undefined;

  if (mutated) {
    deps.answerCache.invalidateApp(doc.id);
    deps.answerCache.invalidateAutoPages();
  }

  const doneMessage = toastMessage ?? "Done.";
  const safeResult = boundedJson({
    ...(finalSpec ? { spec: finalSpec } : {}),
    ...(toastMessage ? { toast: toastMessage } : {}),
  });

  if (ledgerMarked) {
    deps.ledger.update(input.requestId, {
      status: "done",
      message: doneMessage,
      ...(safeResult !== undefined ? { result: safeResult } : {}),
    });
  }

  return {
    ok: true,
    status: "done",
    requestId: input.requestId,
    ...(lastWriteSummary ? { summary: lastWriteSummary } : {}),
    message: doneMessage,
    refresh: !finalSpec || mutated,
    ...(safeResult !== undefined ? { result: safeResult } : {}),
  };
}

async function runAppActionInner(
  doc: AppDoc,
  slotBindings: Readonly<Record<string, string>>,
  input: AppsActionInput,
  scope: ActionLedgerScope,
  deps: ActionsRuntimeDeps,
  signal?: AbortSignal,
): Promise<AppsActionResult> {
  if (input.componentId && doc.components[input.componentId]?.type === "blocks") {
    return runBlocksScriptAction(doc, slotBindings, input, scope, deps, signal);
  }

  // 1. Resolve the action from the AppDoc (never trust client-supplied tool names)
  const resolved = resolveActionTarget(doc, input);
  if (!resolved.ok) {
    return {
      ok: false,
      status: "error",
      requestId: input.requestId,
      message: resolved.message,
      ...(resolved.fieldErrors ? { fieldErrors: resolved.fieldErrors } : {}),
    };
  }
  const spec = resolved.spec;

  if (STUDIO_RESERVED_TOOLS.includes(spec.tool)) {
    return {
      ok: false,
      status: "error",
      requestId: input.requestId,
      message: `"${spec.tool}" is a read tool and cannot be run as an action.`,
    };
  }

  // 2. Match connection slot
  const matches = matchAppConnections(doc, slotBindings, deps);
  const slotMatch = matches.find((m) => m.slot === spec.connectionSlot);
  const boundCandidate = slotMatch?.boundConnectionId
    ? slotMatch.candidates.find((c) => c.id === slotMatch.boundConnectionId)
    : undefined;
  const boundConnName = boundCandidate?.name?.trim() || slotMatch?.boundConnectionId;
  const connLabel = boundConnName || slotMatch?.name || spec.connectionSlot;
  if (!slotMatch || slotMatch.state !== "matched" || !slotMatch.boundConnectionId) {
    const msg =
      slotMatch?.state === "needs_signin"
        ? `Sign in to ${connLabel} before running this.`
        : slotMatch?.state === "needs_consent" || slotMatch?.state === "ambiguous"
          ? `Choose which "${connLabel}" connection this app may use before running this.`
          : `Connect "${connLabel}" before running this.`;
    return {
      ok: false,
      status: "error",
      requestId: input.requestId,
      message: msg,
    };
  }

  const connId = slotMatch.boundConnectionId;

  // 3. Discover tools & verify caller has access + schema compatibility
  let tools: McpToolInfo[];
  try {
    tools = await deps.mcp.discoverTools(connId, {
      timeoutMs: ACTION_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    });
    deps.schemaWatch.observeTools(connId, tools);
  } catch (e) {
    const classified = classifyMcpFailure(connLabel, e);
    return {
      ok: false,
      status: "error",
      requestId: input.requestId,
      message: classified.message,
    };
  }

  const toolDef = tools.find((t) => t.name === spec.tool);
  if (!toolDef) {
    return {
      ok: false,
      status: "error",
      requestId: input.requestId,
      message: `You don't have permission to run "${spec.label}" in ${connLabel}. Ask your admin if you need access.`,
    };
  }

  // Check schema compatibility before confirming or sending
  const schemaDiff = checkToolArgsAgainstSchema(toolDef, spec.args);
  if (schemaDiff) {
    return {
      ok: false,
      status: "error",
      requestId: input.requestId,
      message: `${connLabel} changed what "${spec.tool}" expects (${schemaDiff}). Needs update.`,
    };
  }

  const isReadOnly = toolDef.annotations?.readOnlyHint === true;
  const isDestructive = toolDef.annotations?.destructiveHint === true;
  const serverConfirm = Boolean(toolUiMeta(toolDef).confirm);
  const isUndoable = !isDestructive && toolUndoableHint(toolDef);
  const summary = {
    connection: connLabel,
    tool: toolDef.name,
    args: { ...spec.args },
    undoable: isUndoable,
  };

  // 4. Dry run (Changing mode preview: resolve & validate without touching external server)
  if (input.dryRun) {
    return {
      ok: true,
      status: "dry_run",
      requestId: input.requestId,
      summary,
      confirm: buildConfirmationCopy(spec, toolDef, connLabel, input.row),
      message: "Trying out: nothing was sent.",
      ...(spec.after?.refresh !== undefined ? { refresh: spec.after.refresh } : {}),
      ...(spec.after?.goTo ? { goTo: spec.after.goTo } : {}),
    };
  }

  // 5. Confirmation gate:
  // - Non-read-only tools ALWAYS ask unless:
  //   (a) a native record comment where the tool is not destructive, asks for no confirmation itself,
  //       the UI showed the person's own bound connection name, and the record is the one on the page; or
  //   (b) undoable + opted in + NOT from a code part + NOT destructive + no server confirm prompt.
  const canSkipCommentConfirm =
    spec.isRecordComment === true &&
    !spec.fromCodePart &&
    !isDestructive &&
    !serverConfirm &&
    spec.isPageRecord === true &&
    typeof input.shownConnectionName === "string" &&
    input.shownConnectionName.trim().length > 0 &&
    input.shownConnectionName.trim() === boundConnName;

  const canSkipConfirm =
    isReadOnly ||
    canSkipCommentConfirm ||
    (isUndoable && !isDestructive && !serverConfirm && !spec.fromCodePart && spec.confirm?.skipIfUndoable === true);

  if (!canSkipConfirm && input.confirmed !== true) {
    const confirm = buildConfirmationCopy(spec, toolDef, connLabel, input.row);
    return {
      ok: true,
      status: "needs_confirm",
      requestId: input.requestId,
      summary,
      confirm,
      message: confirm.message,
    };
  }

  // 6. Execute ONCE, guarded by persistent ledger.
  const sendArgs: Record<string, unknown> = { ...spec.args };
  const schemaProps =
    toolDef.inputSchema && typeof toolDef.inputSchema.properties === "object" && toolDef.inputSchema.properties
      ? (toolDef.inputSchema.properties as Record<string, unknown>)
      : {};
  if ("idempotency_key" in schemaProps && sendArgs.idempotency_key === undefined) {
    sendArgs.idempotency_key = input.requestId;
  } else if ("idempotencyKey" in schemaProps && sendArgs.idempotencyKey === undefined) {
    sendArgs.idempotencyKey = input.requestId;
  }

  // Persist `in_flight` BEFORE sending to the server! If the journal cannot be written,
  // refuse cleanly without sending so a write is never left unjournaled.
  try {
    deps.ledger.markInFlight({
      requestId: input.requestId,
      appId: scope.appId,
      actionKey: scope.actionKey,
      componentId: scope.componentId,
      userId: scope.userId,
      contentHash: scope.contentHash,
      connection: connLabel,
      tool: toolDef.name,
      args: spec.args,
      undoable: isUndoable,
    });
  } catch {
    return {
      ok: false,
      status: "error",
      requestId: input.requestId,
      summary,
      message: "This computer's disk is full. Nothing was sent. Free up some space and try again.",
    };
  }

  const userId = deps.identity?.userId();
  const deviceId = deps.identity?.deviceId();
  const runId = ulid();
  const trace = {
    appId: doc.id,
    actionKey: input.actionKey,
    requestId: input.requestId,
    runId,
    revision: doc.revision,
    ...(userId ? { userId } : {}),
    ...(deviceId ? { deviceId } : {}),
  };

  let rawResult: McpCallResult;
  try {
    rawResult = await callAppMcpTool(
      {
        target: { kind: "app", doc, slotBindings, slot: spec.connectionSlot },
        tool: toolDef.name,
        args: sendArgs,
        mode: "write",
        confirmed: input.confirmed === true,
        allowUndoableSkip: !spec.fromCodePart && spec.confirm?.skipIfUndoable === true,
        allowCommentSkip: canSkipCommentConfirm,
        tools,
        meta: {
          idempotencyKey: input.requestId,
          budget: { maxRows: Math.max(1, spec.selectionCount), timeoutMs: ACTION_TIMEOUT_MS, remainingCalls: 1 },
          trace,
          [HELM_MCP_META_KEY]: { ...trace, remainingCalls: 1 },
        },
        timeoutMs: ACTION_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      },
      { core: deps.core, mcp: deps.mcp, mcpOAuth: deps.mcpOAuth },
    );
  } catch (e) {
    if (e instanceof AppMcpDoorError) {
      deps.ledger.update(input.requestId, {
        status: "error",
        message: e.message,
      });
      return {
        ok: false,
        status: "error",
        requestId: input.requestId,
        summary,
        message: e.message,
      };
    }
    // Reply lost / connection dropped / timed out AFTER sending -> UNCERTAIN! Never silently repeat!
    const uncertainMsg =
      `We don't know whether "${spec.label}" worked because the connection dropped before ${connLabel} replied. Check the record before trying again.`;
    deps.ledger.update(input.requestId, {
      status: "uncertain",
      message: uncertainMsg,
    });
    return {
      ok: false,
      status: "uncertain",
      requestId: input.requestId,
      summary,
      message: uncertainMsg,
      ...(spec.after?.goTo ? { goTo: spec.after.goTo } : {}),
    };
  }

  const decoded = decodeMcpResult(rawResult);
  if (rawResult.isError) {
    const structured = extractStructuredError(decoded);
    const classified = classifyMcpFailure(connLabel, structured.message ?? "Action failed", { structured });
    const msg =
      classified.kind === "not_allowed"
        ? `You don't have permission to do this in ${connLabel}. Ask your admin if you need access.`
        : structured.message && !looksTechnicalError(structured.message)
          ? structured.message
          : classified.message;
    deps.ledger.update(input.requestId, {
      status: "error",
      message: msg,
      ...(structured.fields ? { fieldErrors: structured.fields } : {}),
    });
    return {
      ok: false,
      status: "error",
      requestId: input.requestId,
      summary,
      message: msg,
      ...(structured.fields ? { fieldErrors: structured.fields } : {}),
    };
  }

  const body = decoded && typeof decoded === "object" && !Array.isArray(decoded) ? (decoded as Record<string, unknown>) : undefined;
  const serverMessage = typeof body?.message === "string" ? body.message.slice(0, 400) : undefined;
  const doneMessage = spec.after?.say ?? serverMessage ?? `${spec.label} done.`;
  const safeResult = boundedJson(decoded);

  deps.ledger.update(input.requestId, {
    status: "done",
    message: doneMessage,
    ...(safeResult !== undefined ? { result: safeResult } : {}),
  });

  // Invalidate kept answers (and any auto-generated record pages) so refreshed views show the new state at once.
  if (Array.isArray(spec.after?.refresh)) {
    deps.answerCache.invalidateApp(doc.id, spec.after.refresh);
  } else if (spec.after?.refresh !== false) {
    deps.answerCache.invalidateApp(doc.id);
  }
  deps.answerCache.invalidateAutoPages();

  return {
    ok: true,
    status: "done",
    requestId: input.requestId,
    summary,
    message: doneMessage,
    ...(spec.after?.refresh !== undefined ? { refresh: spec.after.refresh } : { refresh: true }),
    ...(spec.after?.goTo ? { goTo: spec.after.goTo } : {}),
    ...(safeResult !== undefined ? { result: safeResult } : {}),
  };
}
