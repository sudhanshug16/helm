import {
  type AppDoc,
  type AppId,
  type ComponentId,
  componentLinks,
  type DefinitionId,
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
  STUDIO_READ_TOOLS,
  type StudioActionAvailability,
  type StudioColumn,
  type StudioComponent,
  type StudioComponentType,
  type StudioConnectionMetadata,
  type StudioDetailComponent,
  type StudioFilterInput,
  type StudioFilterOp,
  type StudioFiltersComponent,
  type StudioFormat,
  type StudioGetQuery,
  type StudioIssue,
  type StudioLink,
  type StudioListQuery,
  type StudioOp,
  type StudioPageState,
  type StudioParamValues,
  type StudioQuery,
  type StudioQueryFilter,
  type StudioQueryResult,
  type StudioResourceMeta,
  type StudioScalar,
  type StudioSort,
  type StudioTableComponent,
  type StudioCatalogType,
  createStudioComponent,
  STUDIO_COMPONENT_CATALOG,
  studioQueryFilters,
} from "@helm/protocol";
import {
  rebindStudioConnection,
  STUDIO_SAMPLE_CONNECTION,
  studioConnections,
  studioSampleMetadata,
  studioSampleParams,
  studioSampleRows,
} from "./starters";

/**
 * Pure Studio helpers for the desktop editor: display formatting, offline sample page data, typed op
 * builders for manual configuration, and reachability. Nothing here performs I/O or branches on a
 * particular backend's resource names; everything reads the App document and discovered metadata.
 */

export const COMPONENT_LABEL: Record<StudioComponentType, string> = {
  table: "Table",
  filters: "Filters",
  text: "Text",
  detail: "Detail",
  link: "Link",
  widget: "Component",
  custom: "Custom component",
};

/** Registry label for any component, e.g. "Bar chart" for a `barChart` widget. */
export function catalogLabelOf(c: StudioComponent): string {
  const type: StudioCatalogType = c.type === "widget" ? c.kind : c.type;
  return STUDIO_COMPONENT_CATALOG.find((entry) => entry.type === type)?.label ?? COMPONENT_LABEL[c.type];
}
/** Palette order. */
export const PALETTE: readonly StudioComponentType[] = ["table", "filters", "text", "detail", "link"];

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
  const date = new Date(value);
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
  /** MCP calls the load made (Live only; sample is always 0). */
  calls: number;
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
  const run: PageRun = { revision: doc.revision, now: opts.now, params: {}, results: {}, actions: {}, calls: 0 };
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
// Metadata and field options
// ---------------------------------------------------------------------------

export type FieldOption = {
  /** Field path as the App stores it: `col` or `include.col`. */
  path: string;
  label: string;
  type: string;
  enumValues?: string[];
  /** Include name when the path reads through an include. */
  include?: string;
};

/** Metadata for a connection: sample metadata for the sample connection, else what the author discovered. */
export function metadataFor(
  connection: string,
  discovered: Readonly<Record<string, StudioConnectionMetadata | null | undefined>>,
  now: number,
): StudioConnectionMetadata | undefined {
  if (connection === STUDIO_SAMPLE_CONNECTION) return studioSampleMetadata(STUDIO_SAMPLE_CONNECTION, now);
  return discovered[connection] ?? undefined;
}

export function resourceMeta(meta: StudioConnectionMetadata | undefined, resource: string): StudioResourceMeta | undefined {
  return meta?.resources.find((r) => r.resource === resource);
}

/** Fields a table or detail can show from `resource`: own columns, then one level of include columns. */
export function resourceFieldOptions(meta: StudioConnectionMetadata | undefined, resource: string): FieldOption[] {
  const rm = resourceMeta(meta, resource);
  if (!rm) return [];
  const own: FieldOption[] = rm.columns.map((c) => ({
    path: c.name,
    label: fieldLabel(c.name),
    type: c.type,
    ...(rm.enums?.[c.name]?.length ? { enumValues: rm.enums[c.name] } : {}),
  }));
  const joined: FieldOption[] = [];
  for (const include of rm.includes) {
    const target = resourceMeta(meta, include.resource);
    for (const c of target?.columns ?? []) {
      if (c.name.endsWith("_id") || c.name === "created_at" || c.name === "updated_at") continue;
      joined.push({
        path: `${include.name}.${c.name}`,
        label: fieldLabel(`${include.name}.${c.name}`),
        type: c.type,
        include: include.name,
        ...(target?.enums?.[c.name]?.length ? { enumValues: target.enums[c.name] } : {}),
      });
    }
  }
  return [...own, ...joined];
}

export function guessFormat(option: Pick<FieldOption, "path" | "type" | "enumValues">): StudioFormat | undefined {
  const type = option.type.toLowerCase();
  const column = option.path.split(".").at(-1) ?? option.path;
  if (option.enumValues?.length) return "badge";
  if (/timestamp|datetime/.test(type) || column.endsWith("_at")) return "datetime";
  if (/date/.test(type) || column.endsWith("_on")) return "date";
  if (column === "id" || column.endsWith("_id")) return "mono";
  if (/int|numeric|decimal|float|double|real/.test(type)) return "number";
  return undefined;
}

const sortableType = (option: FieldOption) => !option.include && !/json|array/.test(option.type.toLowerCase());

/** Columns a fresh table shows: up to six readable own fields (ids and housekeeping left out). */
export function defaultColumnOptions(options: readonly FieldOption[]): FieldOption[] {
  const own = options.filter((o) => !o.include);
  const readable = own.filter((o) => o.path !== "id" && !o.path.endsWith("_id") && o.path !== "created_at" && o.path !== "updated_at" && !/json/.test(o.type));
  return (readable.length ? readable : own).slice(0, 6);
}

export function columnFromOption(option: FieldOption): StudioColumn {
  const format = guessFormat(option);
  return {
    label: option.label,
    field: option.path,
    ...(format ? { format } : {}),
    ...(sortableType(option) ? { sortable: true } : {}),
  };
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

/**
 * A fresh component for the palette. Tables and details start unbound (a skeleton until configured).
 * Registry types (`barChart`, `map`, …) take the catalog defaults; a bare `widget` starts as a heading and
 * `custom` reuses the App's first definition.
 */
export function newComponentFor(type: StudioComponentType | StudioCatalogType, doc: AppDoc, pageId: PageId): StudioComponent {
  const page = doc.pages[pageId];
  switch (type) {
    case "widget":
      return createStudioComponent("heading", pageId);
    case "custom": {
      const definitionId = Object.keys(doc.definitions ?? {})[0] as DefinitionId | undefined;
      return createStudioComponent("custom", pageId, definitionId);
    }
    case "table":
      return { type: "table", columns: [] };
    case "detail":
      return { type: "detail", fields: [] };
    case "filters":
      return { type: "filters", fields: [] };
    case "text":
      return { type: "text", text: page && page.components.length === 0 ? `# ${page.name}` : "Add a short note for the people who use this page." };
    case "link": {
      const target = (Object.keys(doc.pages) as PageId[]).find((id) => id !== pageId && !requiredParams(doc, id).length) ?? doc.homePageId;
      return { type: "link", label: `Open ${doc.pages[target]?.name ?? "Home"}`.slice(0, 80), link: { kind: "page", pageId: target } };
    }
    default:
      return createStudioComponent(type, pageId);
  }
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

/**
 * Point the App at `to`. Single-connection Apps use `rebindStudioConnection`; otherwise only `from` is
 * replaced. Returns the minimal upsert/update ops (ids and layout unchanged).
 */
export function rebindOps(doc: AppDoc, to: string, from?: string): StudioOp[] {
  const used = studioConnections(doc);
  let next: AppDoc;
  if (used.length <= 1) next = rebindStudioConnection(doc, to);
  else {
    const source = from ?? used[0];
    next = structuredClone(doc);
    for (const q of Object.values(next.queries)) if (q.connection === source) q.connection = to;
    for (const c of Object.values(next.components)) {
      if (c.type === "table" && c.batchAction && c.batchAction.connection === source) c.batchAction.connection = to;
    }
  }
  const ops: StudioOp[] = [];
  for (const [queryId, q] of Object.entries(next.queries) as [QueryId, StudioQuery][]) {
    if (doc.queries[queryId]?.connection !== q.connection) ops.push({ op: "upsertQuery", queryId, query: q });
  }
  for (const [componentId, c] of Object.entries(next.components) as [ComponentId, StudioComponent][]) {
    const before = doc.components[componentId];
    if (c.type === "table" && before?.type === "table" && c.batchAction && c.batchAction.connection !== before.batchAction?.connection) {
      ops.push({ op: "updateComponent", componentId, component: c });
    }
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
export function fieldsAndIncludes(paths: readonly string[], knownIncludes: readonly string[], meta?: StudioResourceMeta): { fields: string[]; includes: string[] } {
  const includeNames = new Set([...knownIncludes, ...(meta?.includes.map((i) => i.name) ?? [])]);
  const fields: string[] = [];
  const includes: string[] = [];
  for (const path of paths) {
    const [first = path, second] = path.split(".");
    if (second !== undefined && includeNames.has(first)) {
      if (!includes.includes(first)) includes.push(first);
    } else if (!fields.includes(first)) fields.push(first);
  }
  if (meta && !fields.includes("id") && meta.columns.some((c) => c.name === "id")) fields.unshift("id");
  return { fields, includes };
}

/** Replace a list query's fields/includes so they cover what `table` reads. */
function syncListQuery(doc: AppDoc, queryId: QueryId, table: StudioTableComponent, meta?: StudioResourceMeta): StudioListQuery | undefined {
  const q = doc.queries[queryId];
  if (q?.kind !== "list") return undefined;
  const { fields, includes } = fieldsAndIncludes(pathsNeeded(doc, queryId, table), q.includes ?? [], meta);
  const next: StudioListQuery = { ...q };
  if (fields.length) next.fields = fields.slice(0, STUDIO_LIMITS.maxFields);
  else delete next.fields;
  if (includes.length) next.includes = includes;
  else delete next.includes;
  if (next.sort && (next.sort.field.includes(".") || (next.fields && !next.fields.includes(next.sort.field)))) delete next.sort;
  return next;
}

/** Bind a table to `resource` on `connection` with the chosen columns. Reuses the table's query id. */
export function bindTableOps(
  doc: AppDoc,
  tableId: ComponentId,
  input: { connection: string; resource: string; columns: readonly FieldOption[]; meta?: StudioConnectionMetadata },
): StudioOp[] {
  const table = doc.components[tableId];
  if (table?.type !== "table") return [];
  const pageId = pageOf(doc, tableId);
  if (!pageId) return [];
  const existing = table.query ? doc.queries[table.query] : undefined;
  const queryId = existing?.kind === "list" ? (table.query as QueryId) : newQueryId();
  const sameSource = existing?.kind === "list" && existing.resource === input.resource && existing.connection === input.connection;
  const rm = resourceMeta(input.meta, input.resource);
  const columns = input.columns.map(columnFromOption);
  const next: StudioTableComponent = {
    ...table,
    query: queryId,
    columns: sameSource ? mergeColumns(table.columns, columns) : columns,
    ...(table.title ? {} : { title: fieldLabel(input.resource) }),
  };
  if (!sameSource) {
    delete next.rowLink;
    delete next.rowButtons;
    delete next.selection;
    delete next.batchAction;
    delete next.rowIdField;
  }
  const base: StudioListQuery = sameSource
    ? { ...(existing as StudioListQuery) }
    : { kind: "list", pageId, connection: input.connection, resource: input.resource, pageSize: STUDIO_DEFAULT_PAGE_SIZE };
  const queries = { ...doc.queries, [queryId]: base } as Record<QueryId, StudioQuery>;
  if (!sameSource) {
    for (const [id, q] of Object.entries(queries) as [QueryId, StudioQuery][]) {
      if ((q.kind === "lookup" || q.kind === "aggregate") && q.via.parent === queryId) delete queries[id];
    }
  }
  const query = syncListQuery({ ...doc, queries }, queryId, next, rm) ?? base;
  if (!query.sort) {
    const time = input.columns.find((o) => !o.include && guessFormat(o) === "datetime" && query.fields?.includes(o.path));
    if (time) query.sort = { field: time.path, dir: "asc" };
  }
  return [{ op: "upsertQuery", queryId, query }, { op: "updateComponent", componentId: tableId, component: next }];
}

function mergeColumns(current: readonly StudioColumn[], chosen: readonly StudioColumn[]): StudioColumn[] {
  const keep = current.filter((c) => c.from || chosen.some((n) => n.field === c.field));
  const added = chosen.filter((n) => !current.some((c) => !c.from && c.field === n.field));
  return [...keep, ...added];
}

/**
 * Replace a table component (columns, links, title, …) and keep its list query loading every path the
 * table reads, in one edit.
 */
export function updateTableOps(doc: AppDoc, tableId: ComponentId, next: StudioTableComponent, meta?: StudioConnectionMetadata): StudioOp[] {
  if (doc.components[tableId]?.type !== "table") return [];
  const ops: StudioOp[] = [];
  if (next.query) {
    const q = doc.queries[next.query];
    const query = syncListQuery(doc, next.query, next, resourceMeta(meta, q?.resource ?? ""));
    if (query && JSON.stringify(query) !== JSON.stringify(q)) ops.push({ op: "upsertQuery", queryId: next.query, query });
  }
  ops.push({ op: "updateComponent", componentId: tableId, component: next });
  return ops;
}

export function setTableColumnsOps(doc: AppDoc, tableId: ComponentId, columns: StudioColumn[], meta?: StudioConnectionMetadata): StudioOp[] {
  const table = doc.components[tableId];
  if (table?.type !== "table") return [];
  return updateTableOps(doc, tableId, { ...table, columns }, meta);
}

/** Patch a list query (undefined removes a key). */
export function updateQueryOps(doc: AppDoc, queryId: QueryId, patch: Partial<StudioListQuery>): StudioOp[] {
  const q = doc.queries[queryId];
  if (q?.kind !== "list") return [];
  const next: Record<string, unknown> = { ...q, ...patch };
  for (const [key, value] of Object.entries(patch)) if (value === undefined) delete next[key];
  return [{ op: "upsertQuery", queryId, query: next as StudioListQuery }];
}

/** Filter input for a field: enums become a select, times a date (from), numbers equal, text contains. */
export function filterInputFor(option: FieldOption, key: string): { input: StudioFilterInput; op: StudioFilterOp } {
  const type = option.type.toLowerCase();
  const label = option.label.slice(0, 80) || key;
  if (option.enumValues?.length) {
    return { input: { key, label, input: "select", options: option.enumValues.slice(0, 100).map((value) => ({ label: humanize(value).slice(0, 80) || value, value })) }, op: "eq" };
  }
  if (/bool/.test(type)) return { input: { key, label, input: "select", options: [{ label: "Yes", value: "true" }, { label: "No", value: "false" }] }, op: "eq" };
  const format = guessFormat(option);
  if (format === "datetime" || format === "date") return { input: { key, label: `${label} from`.slice(0, 80), input: "date" }, op: "gte" };
  if (/int|numeric|decimal|float|double|real/.test(type) && !option.path.endsWith("_id")) return { input: { key, label, input: "number" }, op: "eq" };
  return { input: { key, label, input: "text" }, op: "ilike" };
}

const keyFor = (path: string, taken: ReadonlySet<string>) => {
  const base = path.replace(/[^A-Za-z0-9_]/g, "_").replace(/^[^A-Za-z_]/, "f_").slice(0, 60) || "field";
  let key = base;
  for (let i = 2; taken.has(key); i++) key = `${base}_${i}`;
  return key;
};

/** The filters component whose inputs feed `queryId`, if any. */
export function filtersFeeding(doc: AppDoc, queryId: QueryId): ComponentId | undefined {
  const q = doc.queries[queryId];
  for (const f of q ? studioQueryFilters(q) : []) if ("input" in f.value && doc.components[f.value.input]?.type === "filters") return f.value.input;
  return undefined;
}

/**
 * Let people filter a table by `chosen` fields. Reuses the filters component that already feeds the
 * table's query (or adds one just above the table), and wires one server-side filter per input.
 */
export function setTableFilterFieldsOps(doc: AppDoc, tableId: ComponentId, chosen: readonly FieldOption[], filtersId?: ComponentId): StudioOp[] {
  const table = doc.components[tableId];
  if (table?.type !== "table" || !table.query) return [];
  const queryId = table.query;
  const q = doc.queries[queryId];
  const pageId = pageOf(doc, tableId);
  if (q?.kind !== "list" || !pageId) return [];
  const forced = filtersId && doc.components[filtersId]?.type === "filters" ? filtersId : undefined;
  const existingId = forced ?? filtersFeeding(doc, queryId);
  const existing = existingId ? (doc.components[existingId] as StudioFiltersComponent) : undefined;
  const ownFilters = (q.filters ?? []).filter((f) => "input" in f.value && f.value.input === existingId);
  const ownKeys = new Set(ownFilters.map((f) => ("input" in f.value ? f.value.key : "")));
  const others = (existing?.fields ?? []).filter((field) => !ownKeys.has(field.key));
  const taken = new Set(others.map((f) => f.key));
  const targetId = existingId ?? newComponentId();
  const inputs: StudioFilterInput[] = [];
  const queryFilters: StudioQueryFilter[] = [];
  for (const option of chosen.slice(0, Math.max(0, STUDIO_LIMITS.maxFilterInputs - others.length))) {
    const previous = ownFilters.find((f) => f.field === option.path);
    const previousKey = previous && "input" in previous.value ? previous.value.key : undefined;
    const previousInput = previousKey ? existing?.fields.find((f) => f.key === previousKey) : undefined;
    const key = previousKey ?? keyFor(option.path, taken);
    taken.add(key);
    const made = filterInputFor(option, key);
    inputs.push(previousInput ?? made.input);
    queryFilters.push({ field: option.path, op: previous?.op ?? made.op, value: { input: targetId, key } });
  }
  const keptFilters = (q.filters ?? []).filter((f) => !("input" in f.value && f.value.input === existingId));
  const nextFilters = [...keptFilters, ...queryFilters].slice(0, STUDIO_LIMITS.maxFilters);
  const query: StudioListQuery = { ...q };
  if (nextFilters.length) query.filters = nextFilters;
  else delete query.filters;
  const fields = [...others, ...inputs];
  const ops: StudioOp[] = [];
  if (!existingId) {
    if (inputs.length === 0) return [];
    const index = doc.pages[pageId]?.components.indexOf(tableId) ?? 0;
    ops.push({ op: "addComponent", pageId, componentId: targetId, component: { type: "filters", fields }, index: Math.max(0, index) });
  } else if (fields.length === 0 && !forced) ops.push({ op: "removeComponent", componentId: targetId });
  else ops.push({ op: "updateComponent", componentId: targetId, component: { type: "filters", fields } });
  ops.push({ op: "upsertQuery", queryId, query });
  return ops;
}

/** Fields a table's filter bar currently offers (by query filter field). */
export function tableFilterPaths(doc: AppDoc, tableId: ComponentId): string[] {
  const table = doc.components[tableId];
  if (table?.type !== "table" || !table.query) return [];
  const q = doc.queries[table.query];
  const feeding = filtersFeeding(doc, table.query);
  return q ? studioQueryFilters(q).filter((f) => "input" in f.value && f.value.input === feeding).map((f) => f.field) : [];
}

/**
 * A new linked detail page for a table's rows: a `recordId` page param, a `get` query on the table's
 * resource, a detail component listing the table's own columns and a Back target. Returns the ops and
 * the link to put on the row (row click or a row button).
 */
export function newDetailPageOps(doc: AppDoc, tableId: ComponentId, name: string): { ops: StudioOp[]; link: StudioLink; pageId: PageId } | undefined {
  const table = doc.components[tableId];
  const sourcePage = pageOf(doc, tableId);
  const q = table?.type === "table" && table.query ? doc.queries[table.query] : undefined;
  if (table?.type !== "table" || q?.kind !== "list" || !sourcePage) return undefined;
  const pageId = newPageId();
  const queryId = newQueryId();
  const detailId = newComponentId();
  const own = table.columns.filter((c) => !c.from);
  const title = own.find((c) => !c.format || c.format === "text")?.field;
  const query: StudioGetQuery = {
    kind: "get",
    pageId,
    connection: q.connection,
    resource: q.resource,
    id: { param: "recordId" },
    ...(q.includes?.length ? { includes: q.includes } : {}),
  };
  const detail: StudioDetailComponent = {
    type: "detail",
    query: queryId,
    ...(title ? { titleField: title } : {}),
    fields: own.filter((c) => c.field !== title).slice(0, STUDIO_LIMITS.maxColumns).map((c) => ({ label: c.label, field: c.field, ...(c.format ? { format: c.format } : {}) })),
  };
  const ops: StudioOp[] = [
    { op: "addPage", pageId, name: name.trim().slice(0, 80) || "Details", params: { recordId: { type: "id" } }, returnTo: sourcePage },
    { op: "upsertQuery", queryId, query },
    { op: "addComponent", pageId, componentId: detailId, component: detail },
  ];
  return { ops, link: { kind: "page", pageId, params: { recordId: { row: table.rowIdField ?? "id" } } }, pageId };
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

// ---------------------------------------------------------------------------
// Issues and small parsers
// ---------------------------------------------------------------------------

export const SAMPLE_CONNECTION_ISSUE: StudioIssue = {
  severity: "blocker",
  code: "sample_connection",
  message: "This App still runs on sample data. Choose an MCP server before publishing.",
  path: "queries",
};

/** Errors and blockers first, then warnings. */
export function sortIssues(issues: readonly StudioIssue[]): StudioIssue[] {
  const rank = { error: 0, blocker: 1, warning: 2 } as const;
  return [...issues].sort((a, b) => rank[a.severity] - rank[b.severity]);
}

/** Read tools this App's queries call. */
export function readToolsUsed(doc: AppDoc): string[] {
  return [...new Set(Object.values(doc.queries).map((q) => STUDIO_READ_TOOLS[q.kind]))];
}

/** A constant filter value typed by the author. */
export function parseConstValue(raw: string, op: StudioFilterOp): StudioScalar | StudioScalar[] {
  const one = (text: string): StudioScalar => {
    const t = text.trim();
    if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
    if (t === "true" || t === "false") return t === "true";
    if (t === "null") return null;
    return t.slice(0, 500);
  };
  if (op === "is_null") return raw.trim() !== "false";
  if (op === "in") return raw.split(",").map(one).filter((v) => v !== "").slice(0, STUDIO_LIMITS.maxConstList);
  return one(raw);
}

export function constValueText(value: StudioScalar | StudioScalar[]): string {
  return Array.isArray(value) ? value.map((v) => String(v)).join(", ") : value === null ? "null" : String(value);
}

/** Row id → stable string key for selection sets. */
export const rowKey = (id: string | number) => `${typeof id}:${id}`;
