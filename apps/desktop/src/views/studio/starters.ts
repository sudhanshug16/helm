import {
  type AppDoc,
  AppDocSchema,
  componentLinks,
  distinctKeys,
  localLinkTarget,
  newStudioId,
  type PageId,
  type QueryId,
  readField,
  sampleQueryResults,
  type StudioComponent,
  StudioConnectionIdSchema,
  type StudioConnectionMetadata,
  type StudioFilterOp,
  type StudioParamValues,
  type StudioQuery,
  type StudioRow,
  type StudioScalar,
  studioQueryFilters,
} from "@helm/protocol";
import orientationsFixtureJson from "./templates/orientations.fixtures.json";
import orientationsTemplateJson from "./templates/orientations.app.json";

/**
 * Studio starters and offline sample data.
 *
 * A starter is an inert App document (`templates/*.app.json`) plus optional
 * declarative sample fixtures (`templates/*.fixtures.json`). Everything a
 * particular backend needs (resource names, fields, statuses, tool names) lives
 * in those JSON files. The logic here is generic: it copies a template with
 * fresh ids, binds it to one MCP connection and answers sample rows for any
 * query from fixtures (when a fixture set knows the resource) or from the
 * query's own fields. Sample rows are computed on demand, never stored in the
 * App and never read from a server.
 */

/** Connection id a starter carries until the author picks a registered MCP server. Edit and Preview run on sample data only. */
export const STUDIO_SAMPLE_CONNECTION = "sample-data";

/** Rows a list gets when no fixture set knows its resource. */
const GENERIC_LIST_ROWS = 6;

// ---------------------------------------------------------------------------
// Fixture format (declarative JSON)
// ---------------------------------------------------------------------------

/** Time relative to the sample clock: `now + days + hours + minutes`, floored to `roundMinutes`. Materializes to an ISO string. */
type FixtureTime = { $fromNow: { days?: number; hours?: number; minutes?: number; roundMinutes?: number } };
type FixtureValue = StudioScalar | FixtureTime;
type FixtureFilter = { field: string; op: StudioFilterOp; value?: FixtureValue | FixtureValue[] };
/** A singular association: the target row whose `to` equals this row's `from`. */
type FixtureRelation = { resource: string; from: string; to: string };
type FixtureResource = {
  rows: Record<string, FixtureValue>[];
  includes?: Record<string, FixtureRelation>;
  /** Named scopes as filters (approximations of the server's scopes). Unknown scopes are ignored in sample mode. */
  scopes?: Record<string, FixtureFilter[]>;
  enums?: Record<string, string[]>;
  extraFields?: string[];
};
type FixtureSet = {
  tools: { name: string; arrayMaxItems?: Record<string, number> }[];
  resources: Record<string, FixtureResource>;
};

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isTime = (v: unknown): v is FixtureTime => isRecord(v) && isRecord(v.$fromNow);

function assertFixtureSet(raw: unknown, name: string): FixtureSet {
  const fail = (why: string): never => {
    throw new Error(`Studio fixture set "${name}" is malformed: ${why}`);
  };
  if (!isRecord(raw) || !Array.isArray(raw.tools) || !isRecord(raw.resources)) fail("expected { tools, resources }");
  const set = raw as Record<string, unknown> & { resources: Record<string, unknown> };
  for (const [resource, value] of Object.entries(set.resources)) {
    if (!isRecord(value) || !Array.isArray(value.rows)) fail(`${resource}.rows must be an array`);
    const res = value as Record<string, unknown> & { rows: unknown[] };
    for (const row of res.rows) {
      if (!isRecord(row)) fail(`${resource} has a non-object row`);
      for (const [field, cell] of Object.entries(row as Record<string, unknown>)) {
        const scalar = cell === null || ["string", "number", "boolean"].includes(typeof cell);
        if (!scalar && !isTime(cell)) fail(`${resource}.${field} must be a scalar or { $fromNow }`);
      }
    }
    for (const [include, rel] of Object.entries(isRecord(res.includes) ? res.includes : {})) {
      if (!isRecord(rel) || typeof rel.resource !== "string" || typeof rel.from !== "string" || typeof rel.to !== "string") {
        fail(`${resource}.includes.${include} must be { resource, from, to }`);
      }
    }
  }
  return raw as FixtureSet;
}

/** Fixture sets, consulted in order by resource name. */
const FIXTURE_SETS: readonly FixtureSet[] = [assertFixtureSet(orientationsFixtureJson, "orientations")];

function fixtureFor(resource: string): { set: FixtureSet; res: FixtureResource } | undefined {
  for (const set of FIXTURE_SETS) {
    const res = set.resources[resource];
    if (res) return { set, res };
  }
  return undefined;
}

function materialize(value: FixtureValue, now: number): StudioScalar {
  if (!isTime(value)) return value;
  const { days = 0, hours = 0, minutes = 0, roundMinutes } = value.$fromNow;
  let t = now + days * 86_400_000 + hours * 3_600_000 + minutes * 60_000;
  if (roundMinutes && roundMinutes > 0) t = Math.floor(t / (roundMinutes * 60_000)) * roundMinutes * 60_000;
  return new Date(t).toISOString();
}

const materializeRow = (row: Record<string, FixtureValue>, now: number): StudioRow =>
  Object.fromEntries(Object.entries(row).map(([k, v]) => [k, materialize(v, now)]));

// ---------------------------------------------------------------------------
// Starters
// ---------------------------------------------------------------------------

const ORIENTATIONS_TEMPLATE: AppDoc = AppDocSchema.parse(orientationsTemplateJson);

export type StudioStarter = {
  key: string;
  name: string;
  description: string;
  /** A fresh App (new ids, revision 0) on `connection`, or on the sample connection when omitted. */
  create(connection?: string): AppDoc;
};

/**
 * Copy a template App with fresh random ids for the App and every page,
 * component and query (references follow), at revision 0. When `connection`
 * is given the copy is bound to it (single-connection templates only).
 */
export function instantiateStudioTemplate(template: AppDoc, opts: { connection?: string; now?: number } = {}): AppDoc {
  const ids = new Map<string, string>([[template.id, newStudioId("app", opts.now)]]);
  for (const id of Object.keys(template.pages)) ids.set(id, newStudioId("page", opts.now));
  for (const id of Object.keys(template.components)) ids.set(id, newStudioId("component", opts.now));
  for (const id of Object.keys(template.queries)) ids.set(id, newStudioId("query", opts.now));
  const swap = (value: unknown): unknown => {
    if (typeof value === "string") return ids.get(value) ?? value;
    if (Array.isArray(value)) return value.map(swap);
    if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [ids.get(k) ?? k, swap(v)]));
    return value;
  };
  const doc = AppDocSchema.parse({ ...(swap(template) as AppDoc), revision: 0 });
  return opts.connection === undefined ? doc : rebindStudioConnection(doc, opts.connection);
}

/** The Orientations starter: sessions Home with scheduled counts, and a Roll call page with one confirmed attendance action. */
export function createOrientationsApp(connection?: string): AppDoc {
  return instantiateStudioTemplate(ORIENTATIONS_TEMPLATE, connection === undefined ? {} : { connection });
}

export const STUDIO_STARTERS: readonly StudioStarter[] = [
  {
    key: "orientations",
    name: ORIENTATIONS_TEMPLATE.name,
    description: ORIENTATIONS_TEMPLATE.description ?? "",
    create: createOrientationsApp,
  },
];

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

/** Distinct MCP connections an App reads or writes, in document order. */
export function studioConnections(doc: AppDoc): string[] {
  const out = new Set<string>();
  for (const q of Object.values(doc.queries)) out.add(q.connection);
  for (const c of Object.values(doc.components)) if (c.type === "table" && c.batchAction) out.add(c.batchAction.connection);
  return [...out];
}

/** Whether the App still runs on the sample connection (no real MCP server chosen yet). */
export function usesSampleConnection(doc: AppDoc): boolean {
  return studioConnections(doc).includes(STUDIO_SAMPLE_CONNECTION);
}

/**
 * Point every query and batch action of a single-connection App at
 * `connection` (e.g. when the author picks a real server for a starter).
 * Returns a new document; ids and revision are unchanged. Throws on an invalid
 * connection id or when the App already uses more than one connection.
 */
export function rebindStudioConnection(doc: AppDoc, connection: string): AppDoc {
  if (!StudioConnectionIdSchema.safeParse(connection).success) throw new Error(`"${connection}" is not a valid connection id.`);
  const used = studioConnections(doc);
  if (used.length > 1) throw new Error(`This App uses ${used.length} connections (${used.join(", ")}); rebind works on single-connection Apps.`);
  const queries = Object.fromEntries(Object.entries(doc.queries).map(([id, q]) => [id, { ...q, connection }]));
  const components = Object.fromEntries(
    Object.entries(doc.components).map(([id, c]): [string, StudioComponent] => [
      id,
      c.type === "table" && c.batchAction ? { ...c, batchAction: { ...c.batchAction, connection } } : c,
    ]),
  );
  return { ...doc, queries, components } as AppDoc;
}

/**
 * Connection metadata (tools, resources, columns, includes, scopes, enums)
 * derived from the fixture sets, so field pickers and validation work offline
 * in sample mode. Never contains rows.
 */
export function studioSampleMetadata(connection: string = STUDIO_SAMPLE_CONNECTION, now: number = Date.now()): StudioConnectionMetadata {
  const tools = new Map<string, StudioConnectionMetadata["tools"][number]>();
  const resources: StudioConnectionMetadata["resources"] = [];
  for (const set of FIXTURE_SETS) {
    for (const tool of set.tools) if (!tools.has(tool.name)) tools.set(tool.name, { ...tool });
    for (const [resource, res] of Object.entries(set.resources)) {
      if (resources.some((r) => r.resource === resource)) continue;
      const types = new Map<string, string>();
      for (const row of res.rows) {
        for (const [name, value] of Object.entries(row)) {
          const type = columnType(value);
          if (type || !types.has(name)) types.set(name, type || types.get(name) || "");
        }
      }
      resources.push({
        resource,
        columns: [...types].map(([name, type]) => ({ name, type })),
        ...(res.enums ? { enums: res.enums } : {}),
        includes: Object.entries(res.includes ?? {}).map(([name, rel]) => ({ name, resource: rel.resource })),
        scopes: Object.keys(res.scopes ?? {}),
        extraFields: res.extraFields ?? [],
      });
    }
  }
  return { connection, fetchedAt: new Date(now).toISOString(), tools: [...tools.values()], resources };
}

function columnType(value: FixtureValue): string {
  if (isTime(value)) return "timestamp";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "numeric";
  if (typeof value === "string") return "character varying";
  return "";
}

// ---------------------------------------------------------------------------
// Sample rows
// ---------------------------------------------------------------------------

type SampleCtx = { doc: AppDoc; now: number; pagesInProgress: Set<PageId>; metadata?: readonly StudioConnectionMetadata[] | undefined };

/**
 * Sample values for a page's params when the caller has none (e.g. editing
 * Roll call directly): each param takes the value the first sample row would
 * pass through a local link to this page, so a detail page previews a record
 * that exists in the sample data. Params no link supplies are left out.
 */
export function studioSampleParams(doc: AppDoc, pageId: PageId, now: number = Date.now(), metadata?: readonly StudioConnectionMetadata[]): StudioParamValues {
  return sampleParams({ doc, now, pagesInProgress: new Set(), metadata }, pageId);
}

function sampleParams(ctx: SampleCtx, pageId: PageId): StudioParamValues {
  const declared = Object.keys(ctx.doc.pages[pageId]?.params ?? {});
  const out: StudioParamValues = {};
  if (declared.length === 0 || ctx.pagesInProgress.has(pageId)) return out;
  ctx.pagesInProgress.add(pageId);
  try {
    for (const [sourcePageId, page] of Object.entries(ctx.doc.pages) as [PageId, AppDoc["pages"][PageId]][]) {
      for (const componentId of page.components) {
        const component = ctx.doc.components[componentId];
        if (!component) continue;
        for (const site of componentLinks(component)) {
          if (localLinkTarget(ctx.doc, site.link) !== pageId || (site.link.kind !== "page" && site.link.kind !== "app")) continue;
          for (const [name, value] of Object.entries(site.link.params ?? {})) {
            if (!declared.includes(name) || out[name] !== undefined) continue;
            let resolved: unknown;
            if ("const" in value) resolved = value.const;
            else if ("param" in value) resolved = sampleParams(ctx, sourcePageId)[value.param];
            else if (site.rowSource) resolved = readField(rowsFor(ctx, site.rowSource, sampleParams(ctx, sourcePageId))[0], value.row);
            if ((typeof resolved === "string" && resolved !== "") || typeof resolved === "number") out[name] = resolved;
          }
        }
      }
    }
  } finally {
    ctx.pagesInProgress.delete(pageId);
  }
  return out;
}

/**
 * Deterministic synthetic rows for one query, shaped like its Live reply rows:
 * a list returns every matching row in its default sort, a get returns one
 * row, a lookup or aggregate returns rows that join to the parent's sample rows
 * on `via`. Constant and page-param filters and scopes apply; filter inputs,
 * the viewer's sort and paging are the caller's job. Missing page params take
 * `studioSampleParams` values. Rows for resources no fixture knows follow the
 * connection's discovered `metadata` (column types, enums) and are seeded so
 * they satisfy the query's constant and param filters (a `status in
 * [delivered, undelivered]` list previews only those statuses). The same
 * (doc, query, params, now, metadata) always gives the same rows. Nothing is
 * stored and nothing is fetched.
 */
export function studioSampleRows(
  doc: AppDoc,
  queryId: QueryId,
  params: Record<string, unknown> = {},
  now: number = Date.now(),
  metadata?: readonly StudioConnectionMetadata[],
): StudioRow[] {
  const q = doc.queries[queryId];
  if (!q) return [];
  const ctx: SampleCtx = { doc, now, pagesInProgress: new Set(), metadata };
  return rowsFor(ctx, queryId, withSampleParams(ctx, q.pageId, params));
}

function withSampleParams(ctx: SampleCtx, pageId: PageId, given: Record<string, unknown>): StudioParamValues {
  const out: StudioParamValues = {};
  const declared = Object.keys(ctx.doc.pages[pageId]?.params ?? {});
  const defaults = declared.some((name) => !isPresent(given[name])) ? sampleParams(ctx, pageId) : {};
  for (const name of declared) {
    const value = given[name];
    if (isPresent(value)) out[name] = value as string | number;
    else if (defaults[name] !== undefined) out[name] = defaults[name];
  }
  return out;
}

const isPresent = (v: unknown) => (typeof v === "string" && v !== "") || (typeof v === "number" && Number.isFinite(v));

function rowsFor(ctx: SampleCtx, queryId: QueryId, params: StudioParamValues): StudioRow[] {
  const q = ctx.doc.queries[queryId];
  if (!q) return [];
  const parentRows = q.kind === "lookup" || q.kind === "aggregate" ? rowsFor(ctx, q.via.parent, params) : undefined;
  const generic = genericRows(ctx, queryId, q, params, parentRows);
  const fixture = fixtureFor(q.resource);
  if (!fixture) return generic;
  const rows = fixtureRows(ctx, fixture, q, params, parentRows);
  if (q.kind === "aggregate") return rows;
  if (q.kind === "get" && rows.length === 0) return generic;
  // Fixture values win; the generic row fills any field the fixtures do not have.
  return rows.map((row, i) => overlay(generic.length ? (generic[i % generic.length] as StudioRow) : {}, row));
}

/** Rows from the query's own fields when no fixture knows the resource (protocol's synthetic generator), re-keyed onto the real parent rows. */
function genericRows(ctx: SampleCtx, queryId: QueryId, q: StudioQuery, params: StudioParamValues, parentRows?: StudioRow[]): StudioRow[] {
  const result = sampleQueryResults(ctx.doc, q.pageId, { params, now: ctx.now, rows: GENERIC_LIST_ROWS, ...(ctx.metadata ? { metadata: ctx.metadata } : {}) })[queryId];
  const rows = result?.status === "ok" ? result.rows.map((row) => realisticRow(row, q.resource)) : [];
  if (q.kind !== "lookup" && q.kind !== "aggregate") return satisfyFilters(rows, q, params, ctx.now);
  const keys = distinctKeys(parentRows ?? [], q.via.parentField);
  return keys.map((key, i) => {
    const base = structuredClone(rows.length ? (rows[i % rows.length] as StudioRow) : {});
    if (q.kind === "aggregate") {
      const row: StudioRow = { [q.via.field]: key };
      for (const metric of q.metrics) row[metric] = typeof base[metric] === "number" ? base[metric] : (i * 7 + 3) % 20;
      return row;
    }
    setPath(base, q.via.field, key);
    return base;
  });
}

/**
 * Make generic rows honour a query's constant and page-param filters: `eq`, `in` and `is_null` values
 * are written into the rows (an `in` list cycles across them), ranges and `ilike` nudge values that
 * miss, then every filter is applied as the server would. Fixture rows are filtered, not seeded.
 */
function satisfyFilters(rows: StudioRow[], q: StudioQuery, params: StudioParamValues, now: number): StudioRow[] {
  const filters = studioQueryFilters(q).flatMap((f) => {
    const value = "const" in f.value ? f.value.const : "param" in f.value ? params[f.value.param] : undefined;
    if ("input" in f.value || (!("const" in f.value) && !isPresent(value))) return [];
    return [{ field: f.field, op: f.op, value: materialize(value as StudioScalar, now) as unknown }];
  });
  if (filters.length === 0) return rows;
  const seeded = rows.map((source, i) => {
    const row = structuredClone(source);
    for (const { field, op, value } of filters) {
      const actual = readField(row, field);
      if (op === "eq" && !Array.isArray(value)) setPath(row, field, value);
      else if (op === "in") {
        const list = Array.isArray(value) ? value : [value];
        if (list.length) setPath(row, field, list[i % list.length]);
      } else if (op === "is_null") setPath(row, field, value === false ? (actual ?? `${field.split(".").at(-1)} ${i + 1}`) : null);
      else if (op === "ilike" && typeof value === "string" && !holds(op, actual, value)) setPath(row, field, actual == null ? value : `${String(actual)} ${value}`);
      else if (op !== "neq" && !holds(op, actual, value)) {
        const nudged = nudge(op, value, i);
        if (nudged !== undefined) setPath(row, field, nudged);
      }
    }
    return row;
  });
  return seeded.filter((row) => filters.every(({ field, op, value }) => holds(op, readField(row, field), value)));
}

/** A value on the right side of a range bound: numbers step by row, ISO dates by days. */
function nudge(op: StudioFilterOp, bound: unknown, i: number): StudioScalar | undefined {
  const up = op === "gt" || op === "gte";
  const step = (i + (op === "gt" || op === "lt" ? 1 : 0)) * (up ? 1 : -1);
  if (typeof bound === "number") return bound + step * (Number.isInteger(bound) ? 1 : 0.5);
  if (typeof bound === "string" && /^\d{4}-\d{2}-\d{2}/.test(bound)) {
    const t = new Date(bound).getTime();
    if (Number.isFinite(t)) return new Date(t + step * 86_400_000).toISOString();
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Realistic generic values
// ---------------------------------------------------------------------------

const VOCAB: readonly [RegExp, readonly string[]][] = [
  [/^(status|state)$/, ["Open", "In progress", "Blocked", "Done"]],
  [/stage|phase|pipeline/, ["Lead", "Qualified", "Proposal", "Won"]],
  [/priority|severity|urgency/, ["High", "Medium", "Low"]],
  [/region|territory|zone/, ["West", "Central", "East", "South"]],
  [/city|town/, ["San Francisco", "Austin", "Chicago", "New York", "Seattle", "Denver"]],
  [/country|nation/, ["United States", "Canada", "Mexico", "United Kingdom"]],
  [/team|department|division/, ["Operations", "Sales", "Support", "Engineering"]],
  [/category|type|kind|group|segment|tag|channel/, ["Hardware", "Software", "Services", "Support"]],
  [/compan|account|organi[sz]ation|vendor|client|customer|supplier|brand/, ["Northwind Traders", "Acme Corp", "Globex", "Initech", "Umbrella Labs", "Stark Supply"]],
  [/product|item|sku|model/, ["Standing desk", "Monitor arm", "Ergo chair", "Desk lamp", "USB-C dock", "Cable kit"]],
  [/project|campaign|initiative/, ["Website refresh", "Q3 launch", "Warehouse move", "Partner portal", "Mobile app", "Pricing study"]],
  [/title|subject|task|summary|label|headline/, ["Quarterly review", "Onboard new hire", "Update pricing page", "Ship release 2.4", "Audit vendor contracts", "Plan team offsite"]],
  [/description|notes?$|body|comment|details|message|bio/, [
    "Follow up after the kickoff call.", "Waiting on the signed contract.", "Ready for a final review.",
    "Needs a budget estimate first.", "Shared with the whole team.", "Moved to next week by request.",
  ]],
  [/address|street|location|site|store|warehouse/, ["120 Market St", "48 Pine Ave", "9 Harbor Rd", "301 Elm St", "77 Lake Dr", "15 Oak Ct"]],
  [/name|owner|assignee|contact|person|manager|rep|author|agent|user|member|employee|driver/, ["Maya Chen", "Jordan Patel", "Alex Rivera", "Sam Okafor", "Priya Nair", "Leo Martins"]],
];

/** The vocabulary for a field path, keyed by the last segment (`owner.name` reads as "owner"). */
function vocabFor(path: string, resource: string): readonly string[] | undefined {
  const segments = path.split(".");
  const last = segments.at(-1) ?? path;
  const key = (last === "name" || last === "title") && segments.length > 1 ? (segments.at(-2) ?? last) : last;
  // A bare `name` follows the resource: products, companies, projects and places get their own nouns.
  const subject = key === "name" && /compan|account|organi|vendor|client|customer|product|item|project|campaign|location|store|site|warehouse/.test(resource.toLowerCase())
    ? resource.toLowerCase() : key.toLowerCase();
  return VOCAB.find(([re]) => re.test(subject))?.[1];
}

/**
 * Replace the protocol generator's placeholder text (`status 3`, `Sample name 2`) with realistic words
 * from a small fixed vocabulary, so cards, Kanban columns, charts and choices look like real data.
 * Deterministic; ids, numbers, dates, emails and phones are untouched, and the same column name gets the
 * same words across resources (a status choice filters a status list).
 */
function realisticRow(row: StudioRow, resource: string, prefix = ""): StudioRow {
  const out: StudioRow = {};
  for (const [key, value] of Object.entries(row)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (isRecord(value)) {
      out[key] = realisticRow(value, resource, path);
      continue;
    }
    const spaced = key.replace(/_/g, " ");
    const match = typeof value === "string" ? new RegExp(`^(?:Sample )?${spaced.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} (\\d+)$`).exec(value) : null;
    const vocab = match ? vocabFor(path, resource) : undefined;
    out[key] = match && vocab ? (vocab[(Number(match[1]) - 1) % vocab.length] as string) : value;
  }
  return out;
}

function fixtureRows(
  ctx: SampleCtx,
  fixture: { set: FixtureSet; res: FixtureResource },
  q: StudioQuery,
  params: StudioParamValues,
  parentRows: StudioRow[] | undefined,
): StudioRow[] {
  const { set, res } = fixture;
  const resource = q.resource;
  const tableCache = new Map<string, StudioRow[]>();
  const table = (name: string): StudioRow[] => {
    let rows = tableCache.get(name);
    if (!rows) tableCache.set(name, (rows = (set.resources[name]?.rows ?? []).map((r) => materializeRow(r, ctx.now))));
    return rows;
  };
  /** Read a path through declared includes (`include.col`), JSON keys or exact keys. */
  const read = (name: string, row: StudioRow | undefined, path: string): unknown => {
    if (!row) return undefined;
    const [first = "", ...rest] = path.split(".");
    const rel = set.resources[name]?.includes?.[first];
    if (rel && rest.length > 0 && !(first in row)) {
      return read(rel.resource, related(rel, row), rest.join("."));
    }
    return readField(row, path);
  };
  const related = (rel: FixtureRelation, row: StudioRow): StudioRow | undefined => {
    const key = row[rel.from];
    if (key === null || key === undefined) return undefined;
    return table(rel.resource).find((r) => same(r[rel.to], key));
  };
  const matches = (row: StudioRow, field: string, op: StudioFilterOp, value: unknown) => holds(op, read(resource, row, field), value);
  const hydrate = (row: StudioRow, fields: readonly string[] | undefined, includes: readonly string[] | undefined): StudioRow => {
    // Columns the fixtures do not have are left out here and filled by the generic row.
    const out: StudioRow = fields ? Object.fromEntries(fields.filter((f) => f in row).map((f) => [f, row[f]])) : { ...row };
    for (const name of includes ?? []) {
      const rel = res.includes?.[name];
      out[name] = rel ? (related(rel, row) ?? null) : null;
    }
    return out;
  };

  let rows = table(resource);

  if (q.kind === "get") {
    const id = "const" in q.id ? q.id.const : params[q.id.param];
    const row = rows.find((r) => same(r.id, id));
    return row ? [hydrate(row, undefined, q.includes)] : [];
  }

  for (const scope of q.scopes ?? []) {
    for (const f of res.scopes?.[scope] ?? []) {
      const value = Array.isArray(f.value) ? f.value.map((v) => materialize(v, ctx.now)) : f.value === undefined ? undefined : materialize(f.value, ctx.now);
      rows = rows.filter((r) => matches(r, f.field, f.op, value));
    }
  }
  for (const filter of studioQueryFilters(q)) {
    let value: unknown;
    if ("const" in filter.value) value = filter.value.const;
    else if ("param" in filter.value) value = params[filter.value.param];
    else continue; // filter inputs: the caller applies UI filters
    if (!("const" in filter.value) && !isPresent(value)) continue; // empty param: the runtime omits the filter
    rows = rows.filter((r) => matches(r, filter.field, filter.op, value));
  }

  if (q.kind === "lookup" || q.kind === "aggregate") {
    const keys = distinctKeys(parentRows ?? [], q.via.parentField);
    rows = rows.filter((r) => keys.some((k) => same(read(resource, r, q.via.field), k)));
    if (q.kind === "aggregate") {
      return keys.flatMap((key) => {
        const group = rows.filter((r) => same(read(resource, r, q.via.field), key));
        if (group.length === 0) return [];
        const out: StudioRow = { [q.via.field]: key };
        for (const metric of q.metrics) out[metric] = aggregate(metric, group.map((r) => (metric === "count" ? 1 : read(resource, r, metric.split(":")[1] ?? ""))));
        return [out];
      });
    }
    const joinColumn = q.via.field.split(".")[0] ?? q.via.field;
    const fields = q.fields && !q.fields.includes(joinColumn) ? [...q.fields, joinColumn] : q.fields;
    return rows.map((r) => hydrate(r, fields, q.includes));
  }

  if (q.sort) {
    const { field, dir } = q.sort;
    rows = [...rows].sort((a, b) => compare(read(resource, a, field), read(resource, b, field)) * (dir === "desc" ? -1 : 1) || compare(a.id, b.id));
  }
  return rows.map((r) => hydrate(r, q.fields, q.includes));
}

function aggregate(metric: string, values: unknown[]): number | null {
  if (metric === "count") return values.length;
  const nums = values.map((v) => (typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN)).filter(Number.isFinite);
  if (nums.length === 0) return null;
  const fn = metric.split(":")[0];
  if (fn === "sum") return nums.reduce((a, b) => a + b, 0);
  if (fn === "avg") return nums.reduce((a, b) => a + b, 0) / nums.length;
  if (fn === "min") return Math.min(...nums);
  return Math.max(...nums);
}

const same = (a: unknown, b: unknown) => a === b || (a !== null && a !== undefined && b !== null && b !== undefined && String(a) === String(b));

function compare(a: unknown, b: unknown): number {
  const missing = (v: unknown) => v === null || v === undefined;
  if (missing(a) || missing(b)) return missing(a) === missing(b) ? 0 : missing(a) ? 1 : -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function holds(op: StudioFilterOp, actual: unknown, expected: unknown): boolean {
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

/** Deep copy of `top` with keys only `base` has added after it (objects merge, `top` wins). */
function overlay(base: StudioRow, top: StudioRow): StudioRow {
  const out: StudioRow = {};
  for (const [key, value] of Object.entries(top)) {
    const under = base[key];
    out[key] = isRecord(under) && isRecord(value) ? overlay(under, value) : structuredClone(value);
  }
  for (const [key, value] of Object.entries(base)) if (!(key in out)) out[key] = structuredClone(value);
  return out;
}

function setPath(row: StudioRow, path: string, value: unknown): void {
  const segments = path.split(".");
  let current: Record<string, unknown> = row;
  segments.forEach((segment, i) => {
    if (i === segments.length - 1) current[segment] = value;
    else {
      const next = current[segment];
      current = isRecord(next) ? next : (current[segment] = {});
    }
  });
}
