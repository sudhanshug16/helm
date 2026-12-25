import {
  type AppDoc,
  type AppId,
  type ComponentId,
  componentLinks,
  type PageId,
  type QueryId,
  analyzeAppLinks,
  actionAvailability,
  describeStudioOp,
  localLinkTarget,
  newStudioId,
  planPageQueries,
  readField,
  resolvePageParams,
  resolveStudioFilter,
  STUDIO_DEFAULT_PAGE_SIZE,
  STUDIO_LIMITS,
  type StudioActionAvailability,
  type StudioComponent,
  type StudioConnectionMetadata,
  type StudioFilterOp,
  type StudioFormat,
  type StudioListQuery,
  type StudioOp,
  type StudioPageState,
  type StudioParamValues,
  type StudioQuery,
  type StudioQueryResult,
  type StudioSort,
  type StudioTableComponent,
  studioQueryFilters,
} from "@helm/protocol";
import {
  STUDIO_SAMPLE_CONNECTION,
  studioSampleMetadata,
  studioSampleParams,
  studioSampleRows,
} from "./starters";
import { parseDate } from "../../lib/presentation";

/**
 * Pure Studio helpers for the desktop editor: display formatting, offline sample page data, typed op
 * builders for manual configuration, and reachability. Nothing here performs I/O or branches on a
 * particular backend's resource names; everything reads the App document and discovered metadata.
 */

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const EMPTY = "—";

/** `ORIENTATION_SCHEDULED` → "Orientation scheduled"; already-cased words stay as they are. */
export function humanize(value: string): string {
  const raw = value.trim();
  if (!raw) return raw;
  const shouty = raw === raw.toUpperCase() && /[A-Z]/.test(raw);
  if (!shouty && !raw.includes("_")) return raw;
  const words = raw.replace(/_+/g, " ").replace(/\s+/g, " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Field path → short label: `region.name` → "Region", `location_address_city` → "Location address city". */
export function fieldLabel(path: string): string {
  const segments = path.split(".");
  const last = segments.at(-1) ?? path;
  const base = segments.length > 1 && (last === "name" || last === "title") ? (segments.at(-2) ?? last) : segments.length > 1 ? `${segments.at(-2)} ${last}` : last;
  const words = humanize(base.replace(/_id$/, " id").replace(/_/g, " "));
  const label = words.charAt(0).toUpperCase() + words.slice(1);
  return (label.length > 80 ? label.slice(0, 80) : label) || path;
}

function parseTime(value: unknown): Date | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const date = parseDate(value);
  return Number.isFinite(date.getTime()) ? date : undefined;
}

/** Display text for a cell or detail value. */
export function formatValue(value: unknown, format: StudioFormat | undefined, now: number = Date.now()): string {
  if (value === undefined || value === null || value === "") return EMPTY;
  if (Array.isArray(value)) return value.length ? value.map((v) => formatValue(v, format, now)).join(", ") : EMPTY;
  if (typeof value === "object") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "Yes" : "No";
  switch (format) {
    case "datetime":
    case "date": {
      const date = parseTime(value);
      if (!date) return String(value);
      const sameYear = date.getFullYear() === new Date(now).getFullYear();
      const day = date.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
      if (format === "date") return day;
      return `${day} · ${date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZoneName: "short" })}`;
    }
    case "number": {
      const n = typeof value === "number" ? value : Number(value);
      return Number.isFinite(n) ? n.toLocaleString("en-US", { maximumFractionDigits: 2 }) : String(value);
    }
    case "badge":
      return humanize(String(value));
    default:
      return String(value);
  }
}

/** Two-part datetime for dense table cells: `{ primary: "Dec 15", secondary: "Tue · 9:00 AM CST" }`. */
export function splitDateTime(value: unknown, now: number = Date.now()): { primary: string; secondary: string } | undefined {
  const date = parseTime(value);
  if (!date) return undefined;
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return {
    primary: date.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) }),
    secondary: `${date.toLocaleDateString("en-US", { weekday: "short" })} · ${date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZoneName: "short" })}`,
  };
}

/** Initials for an avatar from a display name. */
export function initials(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase() ?? "").join("");
}

/** Text component content → blocks. `# ` and `## ` lines are headings; blank lines split paragraphs. No links, no HTML. */
export function textBlocks(text: string): { kind: "h1" | "h2" | "p"; text: string }[] {
  const blocks: { kind: "h1" | "h2" | "p"; text: string }[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) blocks.push({ kind: "p", text: paragraph.join(" ") });
    paragraph = [];
  };
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) flush();
    else if (trimmed.startsWith("## ")) {
      flush();
      blocks.push({ kind: "h2", text: trimmed.slice(3).trim() });
    } else if (trimmed.startsWith("# ")) {
      flush();
      blocks.push({ kind: "h1", text: trimmed.slice(2).trim() });
    } else paragraph.push(trimmed);
  }
  flush();
  return blocks;
}

/** Short, human name for a component in tags, menus and history. */
export function componentTitle(doc: AppDoc, componentId: ComponentId): string {
  const c = doc.components[componentId];
  if (!c) return "Component";
  switch (c.type) {
    case "table": {
      if (c.title) return c.title;
      const q = c.query ? doc.queries[c.query] : undefined;
      return q ? fieldLabel(q.resource) : "Table";
    }
    case "text": {
      const first = textBlocks(c.text)[0]?.text ?? "";
      return first ? (first.length > 32 ? `${first.slice(0, 31)}…` : first) : "Text";
    }
    case "link":
      return c.label;
    case "filters":
      return "Filters";
    case "detail": {
      const q = c.query ? doc.queries[c.query] : undefined;
      return q ? `${fieldLabel(q.resource)} detail` : "Detail";
    }
    case "widget":
      return c.label;
    case "custom":
      return doc.definitions?.[c.definitionId]?.name ?? "Custom component";
  }
}

/** One line for history and undo: the first op's description, plus a count. */
export function describeOps(doc: AppDoc, ops: readonly StudioOp[]): string {
  if (ops.length === 0) return "No change";
  const first = describeStudioOp(doc, ops[0] as StudioOp);
  return ops.length === 1 ? first : `${first} (+${ops.length - 1} more)`;
}

// ---------------------------------------------------------------------------
// Offline sample data (Edit and Preview)
// ---------------------------------------------------------------------------

const isEmpty = (v: unknown) => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
const same = (a: unknown, b: unknown) => a === b || (a !== null && a !== undefined && b !== null && b !== undefined && String(a) === String(b));

function compare(a: unknown, b: unknown): number {
  const missing = (v: unknown) => v === null || v === undefined || v === "";
  if (missing(a) || missing(b)) return missing(a) === missing(b) ? 0 : missing(a) ? 1 : -1;
  const na = typeof a === "number" ? a : typeof a === "string" && a.trim() !== "" ? Number(a) : Number.NaN;
  const nb = typeof b === "number" ? b : typeof b === "string" && b.trim() !== "" ? Number(b) : Number.NaN;
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/** Local mirror of server filter semantics, used only on sample rows. */
export function filterHolds(op: StudioFilterOp, actual: unknown, expected: unknown): boolean {
  switch (op) {
    case "eq":
      return same(actual, expected);
    case "neq":
      return !same(actual, expected);
    case "in":
      return (Array.isArray(expected) ? expected : [expected]).some((v) => same(actual, v));
    case "gt":
      return actual != null && compare(actual, expected) > 0;
    case "gte":
      return actual != null && compare(actual, expected) >= 0;
    case "lt":
      return actual != null && compare(actual, expected) < 0;
    case "lte":
      return actual != null && compare(actual, expected) <= 0;
    case "ilike":
      return actual != null && String(actual).toLowerCase().includes(String(expected ?? "").toLowerCase());
    case "is_null":
      return expected === false ? actual != null : actual == null;
  }
}

/** The table a list query feeds, if any. */
export function tableOfQuery(doc: AppDoc, queryId: QueryId): { id: ComponentId; table: StudioTableComponent } | undefined {
  for (const [id, c] of Object.entries(doc.components) as [ComponentId, StudioComponent][]) {
    if (c.type === "table" && c.query === queryId) return { id, table: c };
  }
  return undefined;
}

/** A viewer sort is honoured only on a sortable own column of the query's table (same rule as Live). */
export function effectiveSort(doc: AppDoc, queryId: QueryId, state: StudioPageState): StudioSort | undefined {
  const sort = state.sorts?.[queryId];
  if (!sort) return undefined;
  const table = tableOfQuery(doc, queryId)?.table;
  return table?.columns.some((c) => !c.from && c.sortable && c.field === sort.field) ? sort : undefined;
}

export type PageRun = {
  /** Published revision (Live) or draft revision (sample). */
  revision: number;
  now: number;
  params: StudioParamValues;
  results: Partial<Record<QueryId, StudioQueryResult>>;
  actions: Partial<Record<ComponentId, StudioActionAvailability>>;
  /** Problem with the page itself (unknown page, bad params). */
  pageError?: string;
};

/**
 * One page of sample data: rows from `studioSampleRows` (constant and param filters and scopes already
 * applied), then the viewer's filter inputs, sort and one-based paging applied locally, so Edit and
 * Preview behave like Live without any server. Joined queries see only the visible parent rows.
 */
export function samplePageRun(
  doc: AppDoc,
  pageId: PageId,
  opts: { params?: Record<string, unknown>; state?: StudioPageState; now: number; metadata?: readonly StudioConnectionMetadata[] },
): PageRun {
  const state = opts.state ?? {};
  const page = doc.pages[pageId];
  const run: PageRun = { revision: doc.revision, now: opts.now, params: {}, results: {}, actions: {} };
  if (!page) return { ...run, pageError: "This page was removed." };
  const sample = studioSampleParams(doc, pageId, opts.now, opts.metadata);
  const given = Object.fromEntries(Object.entries(opts.params ?? {}).filter(([name]) => page.params?.[name]));
  const merged = { ...sample, ...given };
  const resolved = resolvePageParams(doc, pageId, merged);
  run.params = resolved.ok
    ? resolved.params
    : (Object.fromEntries(Object.entries(merged).filter(([, v]) => typeof v === "string" || typeof v === "number")) as StudioParamValues);
  if (!resolved.ok) run.pageError = resolved.message;

  for (const stage of planPageQueries(doc, pageId).stages) {
    for (const queryId of stage) {
      const q = doc.queries[queryId] as StudioQuery;
      try {
        run.results[queryId] = sampleQueryResult(doc, queryId, q, run, state, opts.metadata);
      } catch (error) {
        run.results[queryId] = { status: "error", message: error instanceof Error ? error.message : String(error) };
      }
    }
  }
  for (const componentId of page.components) {
    const c = doc.components[componentId];
    if (c?.type !== "table" || !c.batchAction) continue;
    run.actions[componentId] = sampleActionAvailability(c, run, opts.metadata ?? []);
  }
  return run;
}

function sampleQueryResult(
  doc: AppDoc,
  queryId: QueryId,
  q: StudioQuery,
  run: PageRun,
  state: StudioPageState,
  metadata?: readonly StudioConnectionMetadata[],
): StudioQueryResult {
  if (q.kind === "get") {
    const id = "const" in q.id ? q.id.const : run.params[q.id.param];
    if (isEmpty(id)) return { status: "skipped", reason: "missing_id" };
    return { status: "ok", rows: studioSampleRows(doc, queryId, run.params, run.now, metadata) };
  }
  if (q.kind === "list") {
    let rows = studioSampleRows(doc, queryId, run.params, run.now, metadata);
    for (const filter of studioQueryFilters(q)) {
      if (!("input" in filter.value)) continue;
      const resolved = resolveStudioFilter(doc, filter, run.params, state);
      if (resolved) rows = rows.filter((row) => filterHolds(resolved.op, readField(row, resolved.field), resolved.value));
    }
    const sort = effectiveSort(doc, queryId, state);
    if (sort) rows = [...rows].sort((a, b) => compare(readField(a, sort.field), readField(b, sort.field)) * (sort.dir === "desc" ? -1 : 1));
    const pageSize = q.pageSize ?? STUDIO_DEFAULT_PAGE_SIZE;
    const pageNo = Math.max(1, state.pages?.[queryId] ?? 1);
    const start = (pageNo - 1) * pageSize;
    return { status: "ok", rows: rows.slice(start, start + pageSize), page: pageNo, pageSize, hasMore: rows.length > start + pageSize };
  }
  const parent = run.results[q.via.parent];
  if (parent?.status !== "ok") return { status: "skipped", reason: "parent_unavailable" };
  const keys = new Set(parent.rows.map((row) => readField(row, q.via.parentField)).filter((v) => typeof v === "string" || typeof v === "number").map(String));
  if (keys.size === 0) return { status: "skipped", reason: "no_parent_rows" };
  const rows = studioSampleRows(doc, queryId, run.params, run.now, metadata).filter((row) => keys.has(String(readField(row, q.via.field))));
  return { status: "ok", rows };
}

function sampleActionAvailability(table: StudioTableComponent, run: PageRun, metadata: readonly StudioConnectionMetadata[]): StudioActionAvailability {
  const action = table.batchAction as NonNullable<StudioTableComponent["batchAction"]>;
  const meta = metadata.find((m) => m.connection === action.connection)
    ?? (action.connection === STUDIO_SAMPLE_CONNECTION ? studioSampleMetadata(STUDIO_SAMPLE_CONNECTION, run.now) : undefined);
  // Without discovered tools the dry run still shows; Publish checks the tool against fresh metadata.
  const tools = meta ? meta.tools.map((t) => t.name) : [action.tool];
  const recordResult = action.record ? run.results[action.record] : undefined;
  const record = recordResult?.status === "ok" ? recordResult.rows[0] : undefined;
  return actionAvailability(action, { tools, ...(record ? { record } : {}), now: run.now });
}

// ---------------------------------------------------------------------------
// Op builders (manual configuration). Each returns ops for one `studio.save`.
// ---------------------------------------------------------------------------

export const newQueryId = () => newStudioId("query") as QueryId;
export const newComponentId = () => newStudioId("component") as ComponentId;
export const newPageId = () => newStudioId("page") as PageId;

export function requiredParams(doc: AppDoc, pageId: PageId): string[] {
  return Object.entries(doc.pages[pageId]?.params ?? {}).filter(([, p]) => p.required !== false).map(([name]) => name);
}

/** Replace the template's App id and Home page id so its pages and links land on an existing blank draft. */
export function retargetTemplate(template: AppDoc, appId: AppId, homePageId: PageId): AppDoc {
  const swap = new Map<string, string>([[template.id, appId], [template.homePageId, homePageId]]);
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return swap.get(value) ?? value;
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [swap.get(k) ?? k, walk(v)]));
    return value;
  };
  return walk(template) as AppDoc;
}

/**
 * Ops that turn a blank draft (one empty Home) into `target`, which must share its App id and Home page
 * id (see `retargetTemplate`). Used to build a starter through the same typed `studio.save` path.
 */
export function opsToBuild(target: AppDoc): StudioOp[] {
  const ops: StudioOp[] = [{ op: "setApp", name: target.name, description: target.description ?? null }];
  const pageIds = orderedPages(target);
  for (const pageId of pageIds) {
    const page = target.pages[pageId];
    if (!page) continue;
    if (pageId === target.homePageId) ops.push({ op: "updatePage", pageId, name: page.name, ...(page.params ? { params: page.params } : {}) });
    else ops.push({ op: "addPage", pageId, name: page.name, ...(page.params ? { params: page.params } : {}) });
  }
  for (const pageId of pageIds) {
    const returnTo = target.pages[pageId]?.returnTo;
    if (returnTo) ops.push({ op: "updatePage", pageId, returnTo });
  }
  for (const [queryId, query] of Object.entries(target.queries) as [QueryId, StudioQuery][]) ops.push({ op: "upsertQuery", queryId, query });
  for (const pageId of pageIds) {
    (target.pages[pageId]?.components ?? []).forEach((componentId, index) => {
      const component = target.components[componentId];
      if (component) ops.push({ op: "addComponent", pageId, componentId, component, index });
    });
  }
  return ops;
}

/** Paths a list query must load for its table: columns, row id, selection rules, link params and join keys. */
function pathsNeeded(doc: AppDoc, queryId: QueryId, table: StudioTableComponent): string[] {
  const paths = new Set<string>();
  for (const column of table.columns) if (!column.from) paths.add(column.field);
  paths.add(table.rowIdField ?? "id");
  for (const condition of table.selection?.when ?? []) paths.add(condition.field);
  for (const site of componentLinks(table)) {
    if (site.link.kind !== "page" && site.link.kind !== "app") continue;
    for (const value of Object.values(site.link.params ?? {})) if ("row" in value) paths.add(value.row);
  }
  for (const q of Object.values(doc.queries)) if ((q.kind === "lookup" || q.kind === "aggregate") && q.via.parent === queryId) paths.add(q.via.parentField);
  return [...paths];
}

/** Fields and includes a list query needs so every path its table reads is loaded. */
function fieldsAndIncludes(paths: readonly string[], knownIncludes: readonly string[]): { fields: string[]; includes: string[] } {
  const fields: string[] = [];
  const includes: string[] = [];
  for (const path of paths) {
    const [first = path, second] = path.split(".");
    if (second !== undefined && knownIncludes.includes(first)) {
      if (!includes.includes(first)) includes.push(first);
    } else if (!fields.includes(first)) fields.push(first);
  }
  return { fields, includes };
}

/** Replace a list query's fields/includes so they cover what `table` reads. */
function syncListQuery(doc: AppDoc, queryId: QueryId, table: StudioTableComponent): StudioListQuery | undefined {
  const q = doc.queries[queryId];
  if (q?.kind !== "list") return undefined;
  const { fields, includes } = fieldsAndIncludes(pathsNeeded(doc, queryId, table), q.includes ?? []);
  const next: StudioListQuery = { ...q };
  if (fields.length) next.fields = fields.slice(0, STUDIO_LIMITS.maxFields);
  else delete next.fields;
  if (includes.length) next.includes = includes;
  else delete next.includes;
  if (next.sort && (next.sort.field.includes(".") || (next.fields && !next.fields.includes(next.sort.field)))) delete next.sort;
  return next;
}

/**
 * Replace a table component (columns, links, title, …) and keep its list query loading every path the
 * table reads, in one edit.
 */
export function updateTableOps(doc: AppDoc, tableId: ComponentId, next: StudioTableComponent): StudioOp[] {
  if (doc.components[tableId]?.type !== "table") return [];
  const ops: StudioOp[] = [];
  if (next.query) {
    const q = doc.queries[next.query];
    const query = syncListQuery(doc, next.query, next);
    if (query && JSON.stringify(query) !== JSON.stringify(q)) ops.push({ op: "upsertQuery", queryId: next.query, query });
  }
  ops.push({ op: "updateComponent", componentId: tableId, component: next });
  return ops;
}

// ---------------------------------------------------------------------------
// Pages and reachability
// ---------------------------------------------------------------------------

export function pageOf(doc: AppDoc, componentId: ComponentId): PageId | undefined {
  for (const [pageId, page] of Object.entries(doc.pages) as [PageId, AppDoc["pages"][PageId]][]) if (page.components.includes(componentId)) return pageId;
  return undefined;
}

/** Pages in picker order: Home first, then document order. */
export function orderedPages(doc: AppDoc): PageId[] {
  return [doc.homePageId, ...(Object.keys(doc.pages) as PageId[]).filter((id) => id !== doc.homePageId)].filter((id) => doc.pages[id]);
}

export type IncomingLink = { pageId: PageId; componentId: ComponentId; where: string };

/** For every page, the components on other pages that link to it. */
export function incomingLinks(doc: AppDoc): Map<PageId, IncomingLink[]> {
  const out = new Map<PageId, IncomingLink[]>();
  for (const [pageId, page] of Object.entries(doc.pages) as [PageId, AppDoc["pages"][PageId]][]) {
    for (const componentId of page.components) {
      const c = doc.components[componentId];
      if (!c) continue;
      for (const site of componentLinks(c)) {
        const target = localLinkTarget(doc, site.link);
        if (!target || target === pageId) continue;
        const where = site.path === "rowLink" ? "row click"
          : site.path.startsWith("rowButtons.") && c.type === "table" ? `${c.rowButtons?.[Number(site.path.split(".")[1])]?.label ?? "Row"} button`
          : c.type === "link" ? "link" : "cell link";
        const list = out.get(target) ?? [];
        list.push({ pageId, componentId, where });
        out.set(target, list);
      }
    }
  }
  return out;
}

export function disconnectedPages(doc: AppDoc): PageId[] {
  return analyzeAppLinks(doc).disconnectedPageIds;
}

export type ReconnectOption = { label: string; detail: string; ops: StudioOp[] };

/**
 * Ways to make an unreachable page reachable again: a row button on a reachable table (pages with at
 * most one required param take the row's id) or a plain link on Home (pages without required params).
 */
export function reconnectOptions(doc: AppDoc, pageId: PageId): ReconnectOption[] {
  const page = doc.pages[pageId];
  if (!page) return [];
  const { reachablePageIds } = analyzeAppLinks(doc);
  const required = requiredParams(doc, pageId);
  const options: ReconnectOption[] = [];
  for (const sourceId of reachablePageIds) {
    for (const componentId of doc.pages[sourceId]?.components ?? []) {
      const c = doc.components[componentId];
      if (c?.type !== "table" || !c.query || (c.rowButtons?.length ?? 0) >= STUDIO_LIMITS.maxRowButtons) continue;
      if (required.length > 1) continue;
      const params = required.length === 1 ? { [required[0] as string]: { row: c.rowIdField ?? "id" } } : undefined;
      const next: StudioTableComponent = {
        ...c,
        rowButtons: [...(c.rowButtons ?? []), { label: page.name.slice(0, 40), link: { kind: "page", pageId, ...(params ? { params } : {}) } }],
      };
      options.push({
        label: `Add a “${page.name}” button to ${componentTitle(doc, componentId)}`,
        detail: `Each row on ${doc.pages[sourceId]?.name} opens ${page.name}${required.length ? ` with its ${c.rowIdField ?? "id"}` : ""}.`,
        ops: updateTableOps(doc, componentId, next),
      });
    }
  }
  if (required.length === 0) {
    options.push({
      label: `Add a link on ${doc.pages[doc.homePageId]?.name ?? "Home"}`,
      detail: `A “${page.name}” link at the end of the page.`,
      ops: [{ op: "addComponent", pageId: doc.homePageId, componentId: newComponentId(), component: { type: "link", label: `Open ${page.name}`.slice(0, 80), link: { kind: "page", pageId } } }],
    });
  }
  return options;
}

/** Row id → stable string key for selection sets. */
export const rowKey = (id: string | number) => `${typeof id}:${id}`;
