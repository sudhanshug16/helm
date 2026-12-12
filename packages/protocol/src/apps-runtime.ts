import { z } from "zod";
import {
  type AppDoc,
  type AppId,
  type ComponentId,
  ComponentIdSchema,
  type PageId,
  type QueryId,
  QueryIdSchema,
  type StudioBatchAction,
  type StudioColumn,
  type StudioConnectionMetadata,
  type StudioLink,
  type StudioLinkValue,
  type StudioQuery,
  type StudioQueryValue,
  type StudioRowCondition,
  type StudioScalar,
  type StudioTableComponent,
  type StudioTimeWindow,
  StudioNameSchema,
  StudioScalarSchema,
  StudioSortSchema,
  STUDIO_LIMITS,
  STUDIO_READ_TOOLS,
  studioQueryFilters,
} from "./apps";
import { componentLinks, planPageQueries, STUDIO_CONFIRM_TOKEN_REGEX } from "./apps-validate";

/**
 * Pure runtime semantics shared by helmd (Live) and desktop (Edit/Preview):
 * how a query becomes exactly one tool call, how joined rows attach to parent
 * rows, row eligibility, action windows, links and synthetic preview data.
 * Nothing here performs I/O.
 */

export const STUDIO_DEFAULT_PAGE_SIZE = 25;

export type StudioRow = Record<string, unknown>;
/** Values of the current page's params after `resolvePageParams`. */
export type StudioParamValues = Record<string, string | number>;

/** Component state that queries read: filter inputs, one-based page and sort per list query. */
export const StudioPageStateSchema = z.object({
  inputs: z.record(ComponentIdSchema, z.record(StudioNameSchema, StudioScalarSchema)).optional(),
  pages: z.record(QueryIdSchema, z.number().int().min(1).max(100_000)).optional(),
  sorts: z.record(QueryIdSchema, StudioSortSchema).optional(),
});
export type StudioPageState = z.infer<typeof StudioPageStateSchema>;

/** Outcome of one query in a page load (same shape for Live and synthetic Preview). */
export const StudioQueryResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    rows: z.array(z.record(z.string(), z.unknown())),
    /** List queries: one-based page, page size and whether a next page exists. Never a total. */
    page: z.number().int().min(1).optional(),
    pageSize: z.number().int().min(1).optional(),
    hasMore: z.boolean().optional(),
  }),
  z.object({ status: z.literal("skipped"), reason: z.enum(["no_parent_rows", "missing_id", "parent_unavailable"]) }),
  /** The viewer cannot run it: tool not in their `tools/list`, unknown connection, or sign-in needed. */
  z.object({ status: z.literal("unavailable"), reason: z.enum(["tool_missing", "connection_missing", "needs_sign_in"]), message: z.string() }),
  /** The server answered with an error (`isError`), e.g. a hidden field; `fields` names the fields it blamed when known. */
  z.object({ status: z.literal("error"), message: z.string(), fields: z.array(z.string()).optional() }),
]);
export type StudioQueryResult = z.infer<typeof StudioQueryResultSchema>;
export type StudioQueryResults = Partial<Record<QueryId, StudioQueryResult>>;

export type StudioToolCall = { connection: string; tool: string; args: Record<string, unknown> };

// ---------------------------------------------------------------------------
// Params and values
// ---------------------------------------------------------------------------

/** Coerce raw navigation params to the page's declared types. Unknown and missing required params fail. */
export function resolvePageParams(
  doc: AppDoc,
  pageId: PageId,
  raw: Readonly<Record<string, unknown>> = {},
): { ok: true; params: StudioParamValues } | { ok: false; message: string } {
  const page = doc.pages[pageId];
  if (!page) return { ok: false, message: `Page ${pageId} does not exist.` };
  const declared = page.params ?? {};
  for (const name of Object.keys(raw)) if (!declared[name] && raw[name] !== undefined) return { ok: false, message: `Unknown param "${name}".` };
  const params: StudioParamValues = {};
  for (const [name, param] of Object.entries(declared)) {
    const value = raw[name];
    if (value === undefined || value === null || value === "") {
      if (param.required !== false) return { ok: false, message: `Missing param "${name}".` };
      continue;
    }
    if (param.type === "number") {
      const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
      if (!Number.isFinite(n)) return { ok: false, message: `Param "${name}" must be a number.` };
      params[name] = n;
    } else if (param.type === "id") {
      if (typeof value === "number" && Number.isSafeInteger(value)) params[name] = value;
      else if (typeof value === "string" && value.length <= 200) params[name] = value;
      else return { ok: false, message: `Param "${name}" must be an id.` };
    } else {
      if (typeof value !== "string" || value.length > 500) return { ok: false, message: `Param "${name}" must be text.` };
      params[name] = value;
    }
  }
  return { ok: true, params };
}

const isEmptyValue = (v: unknown) => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);

function resolveQueryValue(value: StudioQueryValue, params: StudioParamValues, state: StudioPageState): unknown {
  if ("const" in value) return value.const;
  if ("param" in value) return params[value.param];
  return state.inputs?.[value.input]?.[value.key];
}

/** Read `path` from a row: an exact key first (aggregate group keys, metric keys), then nested segments. */
export function readField(row: unknown, path: string): unknown {
  if (row === null || typeof row !== "object") return undefined;
  const record = row as Record<string, unknown>;
  if (path in record) return record[path];
  let current: unknown = record;
  for (const segment of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** Distinct non-empty string/number values of `path` across rows, in first-seen order. */
export function distinctKeys(rows: readonly StudioRow[], path: string): (string | number)[] {
  const seen = new Set<string>();
  const keys: (string | number)[] = [];
  for (const row of rows) {
    const value = readField(row, path);
    if ((typeof value !== "string" && typeof value !== "number") || value === "") continue;
    const key = String(value);
    if (seen.has(key)) continue;
    seen.add(key);
    keys.push(value);
  }
  return keys;
}

// ---------------------------------------------------------------------------
// Query → one tool call
// ---------------------------------------------------------------------------

export type StudioQueryCallPlan =
  | { kind: "call"; call: StudioToolCall }
  | { kind: "skip"; reason: "no_parent_rows" | "missing_id" | "parent_unavailable" };

/**
 * Build the single tool call for a query. Filters whose param/input value is
 * empty are omitted; constants are always sent. A joined query needs its
 * parent's current rows and turns them into one `in` filter.
 */
export function buildQueryCall(
  doc: AppDoc,
  queryId: QueryId,
  ctx: { params: StudioParamValues; state?: StudioPageState; parentRows?: readonly StudioRow[] | null },
): StudioQueryCallPlan {
  const q = doc.queries[queryId];
  if (!q) throw new Error(`Query ${queryId} does not exist.`);
  const state = ctx.state ?? {};
  const tool = STUDIO_READ_TOOLS[q.kind];
  const call = (args: Record<string, unknown>): StudioQueryCallPlan => ({ kind: "call", call: { connection: q.connection, tool, args } });

  const filterArgs = studioQueryFilters(q).flatMap((filter) => {
    let value = resolveQueryValue(filter.value, ctx.params, state);
    if (!("const" in filter.value) && isEmptyValue(value)) return [];
    if (filter.op === "in" && !Array.isArray(value)) value = [value];
    return [{ field: filter.field, op: filter.op, value }];
  });
  const common = (extra: { field: string; op: "in"; value: unknown }[] = []) => {
    const filters = [...filterArgs, ...extra];
    return {
      resource: q.resource,
      ...(q.kind !== "get" && q.scopes?.length ? { scopes: q.scopes } : {}),
      ...(filters.length ? { filters } : {}),
    };
  };

  switch (q.kind) {
    case "get": {
      const id = "const" in q.id ? q.id.const : ctx.params[q.id.param];
      if (isEmptyValue(id) || (typeof id !== "string" && typeof id !== "number")) return { kind: "skip", reason: "missing_id" };
      return call({ resource: q.resource, id, ...(q.includes?.length ? { includes: q.includes } : {}) });
    }
    case "list": {
      const sort = effectiveSort(doc, queryId, state) ?? q.sort;
      return call({
        ...common(),
        ...(q.fields ? { fields: q.fields } : {}),
        ...(q.includes?.length ? { includes: q.includes } : {}),
        ...(sort ? { sort } : {}),
        page: state.pages?.[queryId] ?? 1,
        page_size: q.pageSize ?? STUDIO_DEFAULT_PAGE_SIZE,
      });
    }
    case "lookup":
    case "aggregate": {
      if (ctx.parentRows === null) return { kind: "skip", reason: "parent_unavailable" };
      const keys = distinctKeys(ctx.parentRows ?? [], q.via.parentField);
      if (keys.length === 0) return { kind: "skip", reason: "no_parent_rows" };
      if (keys.length > STUDIO_LIMITS.maxPageSize) throw new Error(`Joined query ${queryId} got ${keys.length} keys; at most ${STUDIO_LIMITS.maxPageSize}.`);
      const join = [{ field: q.via.field, op: "in" as const, value: keys }];
      if (q.kind === "aggregate") return call({ ...common(join), group_by: [q.via.field], metrics: q.metrics, limit: keys.length });
      const joinColumn = q.via.field.split(".")[0] ?? q.via.field;
      const fields = q.fields && !q.fields.includes(joinColumn) ? [...q.fields, joinColumn] : q.fields;
      return call({
        ...common(join),
        ...(fields ? { fields } : {}),
        ...(q.includes?.length ? { includes: q.includes } : {}),
        page: 1,
        page_size: keys.length,
      });
    }
  }
}

/** The viewer's sort for a list query, honoured only for a sortable column of its table. */
function effectiveSort(doc: AppDoc, queryId: QueryId, state: StudioPageState) {
  const sort = state.sorts?.[queryId];
  if (!sort) return undefined;
  const table = Object.values(doc.components).find((c): c is StudioTableComponent => c.type === "table" && c.query === queryId);
  return table?.columns.some((c) => !c.from && c.sortable && c.field === sort.field) ? sort : undefined;
}

/**
 * Normalize a read tool's `structuredContent` into a result: list replies carry
 * `items` (or `rows`) with `page`/`pageSize`/`hasMore`, aggregates carry
 * `rows`, `records_get` returns the record itself.
 */
export function normalizeQueryResult(query: StudioQuery, content: unknown): StudioQueryResult {
  if (content === null || typeof content !== "object" || Array.isArray(content)) return { status: "error", message: "Tool returned no structured content." };
  const body = content as Record<string, unknown>;
  if (query.kind === "get") return { status: "ok", rows: [body] };
  const rows = Array.isArray(body.items) ? body.items : Array.isArray(body.rows) ? body.rows : null;
  if (!rows || !rows.every((r) => r !== null && typeof r === "object" && !Array.isArray(r))) {
    return { status: "error", message: "Tool reply has no rows." };
  }
  if (query.kind !== "list") return { status: "ok", rows: rows as StudioRow[] };
  return {
    status: "ok",
    rows: rows as StudioRow[],
    page: typeof body.page === "number" && body.page >= 1 ? body.page : 1,
    pageSize: typeof body.pageSize === "number" && body.pageSize >= 1 ? body.pageSize : (query.pageSize ?? STUDIO_DEFAULT_PAGE_SIZE),
    hasMore: body.hasMore === true,
  };
}

// ---------------------------------------------------------------------------
// Rows, cells, selection, actions
// ---------------------------------------------------------------------------

const joinIndexCache = new WeakMap<readonly StudioRow[], Map<string, Map<string, StudioRow>>>();

/** Row of a joined query (lookup/aggregate) that belongs to `parentRow`. */
export function joinedRow(doc: AppDoc, queryId: QueryId, results: StudioQueryResults, parentRow: StudioRow): StudioRow | undefined {
  const q = doc.queries[queryId];
  const result = results[queryId];
  if (!q || (q.kind !== "lookup" && q.kind !== "aggregate") || result?.status !== "ok") return undefined;
  let byField = joinIndexCache.get(result.rows);
  if (!byField) joinIndexCache.set(result.rows, (byField = new Map()));
  let index = byField.get(q.via.field);
  if (!index) {
    index = new Map();
    for (const row of result.rows) {
      const key = readField(row, q.via.field);
      if ((typeof key === "string" || typeof key === "number") && !index.has(String(key))) index.set(String(key), row);
    }
    byField.set(q.via.field, index);
  }
  const key = readField(parentRow, q.via.parentField);
  return typeof key === "string" || typeof key === "number" ? index.get(String(key)) : undefined;
}

/**
 * Value of a table cell. Joined `count` metrics read 0 when the group is absent;
 * other joined values are undefined when missing (render a dash).
 */
export function cellValue(doc: AppDoc, column: StudioColumn, row: StudioRow, results: StudioQueryResults): unknown {
  if (!column.from) return readField(row, column.field);
  const joined = joinedRow(doc, column.from, results, row);
  if (joined) return readField(joined, column.field);
  const q = doc.queries[column.from];
  return q?.kind === "aggregate" && column.field === "count" && results[column.from]?.status === "ok" ? 0 : undefined;
}

export function rowIdOf(table: StudioTableComponent, row: StudioRow): string | number | undefined {
  const id = readField(row, table.rowIdField ?? "id");
  return typeof id === "string" || typeof id === "number" ? id : undefined;
}

function conditionHolds(condition: StudioRowCondition, row: StudioRow): boolean {
  const value = readField(row, condition.field);
  const same = (a: unknown, b: unknown) => a === b || (a !== null && b !== null && a !== undefined && String(a) === String(b));
  const list = Array.isArray(condition.value) ? condition.value : [condition.value];
  switch (condition.op) {
    case "eq":
      return same(value, condition.value);
    case "neq":
      return !same(value, condition.value);
    case "in":
      return list.some((v) => same(value, v));
    case "not_in":
      return !list.some((v) => same(value, v));
    case "is_null":
      return value === null || value === undefined;
    case "not_null":
      return value !== null && value !== undefined;
  }
}

/** Whether a row may be selected (the table is selectable and every condition holds). */
export function isRowSelectable(table: StudioTableComponent, row: StudioRow): boolean {
  if (!table.selection || rowIdOf(table, row) === undefined) return false;
  return (table.selection.when ?? []).every((c) => conditionHolds(c, row));
}

/** Whether `now` falls inside the window relative to `record[window.field]`. Unparseable times are closed. */
export function isWindowOpen(window: StudioTimeWindow, record: StudioRow | undefined, now: Date | number): boolean {
  const raw = record ? readField(record, window.field) : undefined;
  const t = typeof raw === "string" || typeof raw === "number" ? new Date(raw).getTime() : Number.NaN;
  if (!Number.isFinite(t)) return false;
  const at = typeof now === "number" ? now : now.getTime();
  if (window.fromMinutes !== undefined && at < t + window.fromMinutes * 60_000) return false;
  if (window.toMinutes !== undefined && at > t + window.toMinutes * 60_000) return false;
  return true;
}

export const StudioActionAvailabilitySchema = z.discriminatedUnion("available", [
  z.object({ available: z.literal(true), maxSelected: z.number().int().min(1).max(STUDIO_LIMITS.maxSelection) }),
  z.object({ available: z.literal(false), reason: z.enum(["tool_missing", "record_missing", "window_closed"]), message: z.string() }),
]);
export type StudioActionAvailability = z.infer<typeof StudioActionAvailabilitySchema>;

/**
 * Whether a table's batch action is offered. `tools` is the viewer's
 * `tools/list` for the action's connection; a missing tool hides the action.
 * Selection count is checked separately by `buildBatchActionCall`.
 */
export function actionAvailability(
  action: StudioBatchAction,
  ctx: { tools: readonly string[]; record?: StudioRow; now: Date | number },
): StudioActionAvailability {
  if (!ctx.tools.includes(action.tool)) return { available: false, reason: "tool_missing", message: `${action.tool} is not available to you.` };
  if (action.window) {
    if (!ctx.record) return { available: false, reason: "record_missing", message: "The record this action needs did not load." };
    if (!isWindowOpen(action.window, ctx.record, ctx.now)) return { available: false, reason: "window_closed", message: "Not available at this time." };
  }
  return { available: true, maxSelected: action.maxSelected ?? STUDIO_LIMITS.maxSelection };
}

/** Fill `{count}` and `{record.<field>}` in confirm text. */
export function renderConfirmText(text: string, ctx: { count: number; record?: StudioRow }): string {
  return text.replace(STUDIO_CONFIRM_TOKEN_REGEX, (_, token: string) => {
    if (token === "count") return String(ctx.count);
    const value = ctx.record ? readField(ctx.record, token.slice("record.".length)) : undefined;
    return value === undefined || value === null ? "" : String(value);
  });
}

export type StudioActionCallPlan =
  | { ok: true; call: StudioToolCall; count: number }
  | { ok: false; reason: "not_found" | "no_selection" | "too_many" | "missing_param"; message: string };

/**
 * The single tool call for a table's batch action. Arguments come only from the
 * document (constants, page params, the selection); selected ids are deduped and
 * never chunked.
 */
export function buildBatchActionCall(
  doc: AppDoc,
  componentId: ComponentId,
  ctx: { params: StudioParamValues; selectedIds: readonly (string | number)[] },
): StudioActionCallPlan {
  const table = doc.components[componentId];
  const action = table?.type === "table" ? table.batchAction : undefined;
  if (!action) return { ok: false, reason: "not_found", message: `Component ${componentId} has no batch action.` };
  const ids = [...new Map(ctx.selectedIds.map((id) => [String(id), id])).values()];
  if (ids.length === 0) return { ok: false, reason: "no_selection", message: "Select at least one row." };
  const max = action.maxSelected ?? STUDIO_LIMITS.maxSelection;
  if (ids.length > max) return { ok: false, reason: "too_many", message: `Select at most ${max} rows.` };
  const args: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(action.input)) {
    if ("selection" in value) args[name] = ids;
    else if ("const" in value) args[name] = value.const;
    else {
      const param = ctx.params[value.param];
      if (param === undefined) return { ok: false, reason: "missing_param", message: `Missing param "${value.param}".` };
      args[name] = param;
    }
  }
  return { ok: true, call: { connection: action.connection, tool: action.tool, args }, count: ids.length };
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

export type StudioResolvedLink =
  | { kind: "page"; appId: AppId; pageId?: PageId; params: Record<string, StudioScalar> }
  | { kind: "site"; siteId: string }
  | { kind: "url"; url: string }
  | { kind: "disabled"; reason: string };

const EMAIL = /^[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>()]+$/;
const PHONE = /^\+?[0-9 ().-]{3,40}$/;

/**
 * Resolve a link in context. `row` is the table row or detail record the link
 * sits on; `value` the cell value (mailto/tel). Local targets are checked here;
 * cross-app targets are checked by the caller against installed Apps.
 */
export function resolveLink(
  doc: AppDoc,
  link: StudioLink,
  ctx: { params: StudioParamValues; row?: StudioRow; value?: unknown },
): StudioResolvedLink {
  if (link.kind === "site") return { kind: "site", siteId: link.siteId };
  if (link.kind === "mailto" || link.kind === "tel") {
    const value = typeof ctx.value === "string" ? ctx.value.trim() : typeof ctx.value === "number" ? String(ctx.value) : "";
    if (link.kind === "mailto") return EMAIL.test(value) ? { kind: "url", url: `mailto:${value}` } : { kind: "disabled", reason: "No email address." };
    return PHONE.test(value) ? { kind: "url", url: `tel:${value.replace(/[^0-9+]/g, "")}` } : { kind: "disabled", reason: "No phone number." };
  }
  const local = link.kind === "page" || link.appId === doc.id;
  const pageId = link.kind === "page" ? link.pageId : (link.pageId ?? (local ? doc.homePageId : undefined));
  if (local && (!pageId || !doc.pages[pageId])) return { kind: "disabled", reason: "This page was removed." };
  const params: Record<string, StudioScalar> = {};
  for (const [name, value] of Object.entries(link.params ?? {})) {
    const resolved = resolveLinkValue(value, ctx);
    if (resolved === undefined) return { kind: "disabled", reason: `Missing ${name}.` };
    params[name] = resolved;
  }
  if (local && pageId) {
    for (const [name, param] of Object.entries(doc.pages[pageId]?.params ?? {})) {
      if (param.required !== false && isEmptyValue(params[name])) return { kind: "disabled", reason: `Missing ${name}.` };
    }
  }
  return { kind: "page", appId: link.kind === "app" ? link.appId : doc.id, ...(pageId ? { pageId } : {}), params };
}

function resolveLinkValue(value: StudioLinkValue, ctx: { params: StudioParamValues; row?: StudioRow }): StudioScalar | undefined {
  if ("const" in value) return Array.isArray(value.const) ? undefined : value.const;
  const raw = "param" in value ? ctx.params[value.param] : ctx.row ? readField(ctx.row, value.row) : undefined;
  return typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean" ? raw : undefined;
}

// ---------------------------------------------------------------------------
// Synthetic preview data (never stored in the App, never from a server)
// ---------------------------------------------------------------------------

/**
 * Deterministic synthetic results for every query on a page, shaped like Live
 * results so Edit and Preview render through the same path. Values follow
 * field names and the connection's column types/enums when metadata is given.
 */
export function sampleQueryResults(
  doc: AppDoc,
  pageId: PageId,
  opts: { metadata?: readonly StudioConnectionMetadata[]; params?: StudioParamValues; rows?: number; seed?: number; now?: Date | number } = {},
): Record<QueryId, StudioQueryResult> {
  const now = typeof opts.now === "number" ? opts.now : (opts.now ?? new Date(Date.UTC(2026, 0, 1, 9))).getTime();
  const random = mulberry32(opts.seed ?? 1);
  const reads = pathsReadOnPage(doc, pageId);
  const results: Record<QueryId, StudioQueryResult> = {};
  const metaOf = (q: StudioQuery) => opts.metadata?.find((m) => m.connection === q.connection);

  const value = (q: StudioQuery, path: string, i: number): unknown => {
    const [first = "", second] = path.split(".");
    const meta = metaOf(q);
    let resource = meta?.resources.find((r) => r.resource === q.resource);
    let column = first;
    if (second !== undefined) {
      const include = resource?.includes.find((inc) => inc.name === first);
      resource = include ? meta?.resources.find((r) => r.resource === include.resource) : undefined;
      column = second;
    }
    const type = resource?.columns.find((c) => c.name === column)?.type.toLowerCase() ?? "";
    const enumValues = resource?.enums?.[column];
    const forced = reads.conditionValues.get(`${q.pageId}:${path}`);
    if (forced !== undefined && i % 2 === 0) return forced;
    if (enumValues?.length) return enumValues[i % enumValues.length];
    if (column === "id") return i + 1;
    if (column.endsWith("_id")) return 100 + i;
    if (/int|numeric|decimal|float|double|real/.test(type) || /count|total|amount|number/.test(column)) return Math.floor(random() * 50);
    if (/bool/.test(type) || column.startsWith("is_") || column.startsWith("has_")) return i % 2 === 0;
    if (/date|time/.test(type) || column.endsWith("_at") || column.endsWith("_on") || column.includes("date")) {
      return new Date(now + (i + 1) * 86_400_000).toISOString();
    }
    if (column.includes("email")) return `person${i + 1}@example.com`;
    if (column.includes("phone")) return `+1 555 01${String(i).padStart(2, "0")}`;
    if (column.includes("name")) return `Sample ${column.replace(/_/g, " ")} ${i + 1}`;
    return `${column.replace(/_/g, " ")} ${i + 1}`;
  };
  const makeRow = (queryId: QueryId, q: StudioQuery, i: number, fixed: StudioRow = {}): StudioRow => {
    const row: StudioRow = {};
    const paths = new Set<string>(reads.byQuery.get(queryId) ?? []);
    if ((q.kind === "list" || q.kind === "lookup") && q.fields) for (const f of q.fields) paths.add(f);
    paths.add("id");
    for (const path of paths) setPath(row, path, value(q, path, i));
    for (const [path, v] of Object.entries(fixed)) setPath(row, path, v);
    return row;
  };

  for (const stage of planPageQueries(doc, pageId).stages) {
    for (const queryId of stage) {
      const q = doc.queries[queryId] as StudioQuery;
      if (q.kind === "list") {
        const pageSize = q.pageSize ?? STUDIO_DEFAULT_PAGE_SIZE;
        const count = Math.min(opts.rows ?? 5, pageSize);
        results[queryId] = { status: "ok", rows: Array.from({ length: count }, (_, i) => makeRow(queryId, q, i)), page: 1, pageSize, hasMore: false };
      } else if (q.kind === "get") {
        const id = "const" in q.id ? q.id.const : opts.params?.[q.id.param];
        results[queryId] = { status: "ok", rows: [makeRow(queryId, q, 0, typeof id === "string" || typeof id === "number" ? { id } : {})] };
      } else {
        const parent = results[q.via.parent];
        if (parent?.status !== "ok") {
          results[queryId] = { status: "skipped", reason: "parent_unavailable" };
          continue;
        }
        const keys = distinctKeys(parent.rows, q.via.parentField);
        if (keys.length === 0) {
          results[queryId] = { status: "skipped", reason: "no_parent_rows" };
          continue;
        }
        results[queryId] = {
          status: "ok",
          rows: keys.map((key, i) => {
            if (q.kind === "lookup") return makeRow(queryId, q, i, { [q.via.field]: key });
            const row: StudioRow = { [q.via.field]: key };
            for (const metric of q.metrics) row[metric] = Math.floor(random() * 20);
            return row;
          }),
        };
      }
    }
  }
  return results;
}

/** Paths each query's rows are read at on a page, plus condition values to seed eligible sample rows. */
function pathsReadOnPage(doc: AppDoc, pageId: PageId) {
  const byQuery = new Map<QueryId, Set<string>>();
  const conditionValues = new Map<string, unknown>();
  const read = (queryId: QueryId | undefined, path: string | undefined) => {
    if (!queryId || !path) return;
    let set = byQuery.get(queryId);
    if (!set) byQuery.set(queryId, (set = new Set()));
    set.add(path);
  };
  for (const q of Object.values(doc.queries)) if (q.pageId === pageId && q.kind !== "list" && q.kind !== "get") read(q.via.parent, q.via.parentField);
  for (const componentId of doc.pages[pageId]?.components ?? []) {
    const c = doc.components[componentId];
    if (!c) continue;
    const rowSource = c.type === "table" || c.type === "detail" ? c.query : undefined;
    for (const site of componentLinks(c)) {
      for (const value of Object.values(site.link.kind === "page" || site.link.kind === "app" ? (site.link.params ?? {}) : {})) {
        if ("row" in value) read(site.rowSource ?? undefined, value.row);
      }
    }
    if (c.type === "detail") {
      read(rowSource, c.titleField);
      for (const f of c.fields) read(rowSource, f.field);
    }
    if (c.type === "table") {
      for (const column of c.columns) if (!column.from) read(rowSource, column.field);
      else if (doc.queries[column.from]?.kind === "lookup") read(column.from, column.field);
      read(rowSource, c.rowIdField);
      for (const condition of c.selection?.when ?? []) {
        read(rowSource, condition.field);
        const v = condition.op === "eq" ? condition.value : condition.op === "in" && Array.isArray(condition.value) ? condition.value[0] : undefined;
        if (v !== undefined) conditionValues.set(`${pageId}:${condition.field}`, v);
      }
      if (c.batchAction?.record && c.batchAction.window) read(c.batchAction.record, c.batchAction.window.field);
    }
  }
  return { byQuery, conditionValues };
}

function setPath(row: StudioRow, path: string, value: unknown): void {
  const segments = path.split(".");
  let current: Record<string, unknown> = row;
  segments.forEach((segment, i) => {
    if (i === segments.length - 1) current[segment] = value;
    else {
      const next = current[segment];
      current = next !== null && typeof next === "object" ? (next as Record<string, unknown>) : (current[segment] = {});
    }
  });
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
