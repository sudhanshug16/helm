import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AppDoc,
  AppDocSchema,
  type PageId,
  type StudioLiveActionResult,
  type StudioLivePageResult,
  type StudioOp,
  type StudioPageState,
} from "@helm/protocol";
import { cleanupDirs, startDaemon, type TestDaemon } from "./helpers";

/**
 * Studio pilot, end to end: the real portable Orientations template
 * (apps/desktop/src/views/studio/templates/orientations.app.json) is imported
 * into helmd through public `studio.*` RPCs as typed ops, rebound from the
 * inert sample connection to a registered HTTP MCP server, published, and run
 * Live against a disposable loopback MCP server that answers like the No
 * Scrubs Rails server (records.rb, base_tool.rb, budget.rb, registry.rb,
 * mcp_controller.rb): JSON Schema argument checks, `_meta.budget` semantics,
 * Pundit denials as `isError` replies, exposed columns/includes/scopes, and
 * `structuredContent` replies. No accounts, OAuth providers, models or public
 * services are involved.
 */

const TEMPLATE_PATH = join(import.meta.dir, "../../../../apps/desktop/src/views/studio/templates/orientations.app.json");
const CONNECTION = "noscrubs";
const SAMPLE_CONNECTION = "sample-data";
const MARK = "scrubber_orientation_sessions_mark_applicant_attended";
const READ_TOOLS = new Set(["records_query", "records_get", "records_aggregate"]);

// ---------------------------------------------------------------------------
// A No Scrubs-shaped Streamable HTTP MCP server (stateless, loopback only)
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
type Schema = Record<string, any>;
type Viewer = { scopes: string[]; deny: string[] };
type Logged = { viewer: string; method: string; tool?: string; args?: Record<string, any>; meta?: Record<string, any> };

/** Viewer identities, chosen per registration through a plain header (stands in for the OAuth token's owner). */
const VIEWERS: Record<string, Viewer> = {
  admin: { scopes: ["mcp:read", "mcp:write"], deny: [] },
  "no-users": { scopes: ["mcp:read", "mcp:write"], deny: ["User#index?"] },
  "read-only": { scopes: ["mcp:read"], deny: [] },
  "region-denied": { scopes: ["mcp:read", "mcp:write"], deny: ["ScrubberOrientationSession#mark_applicant_attended?"] },
};

class ToolError extends Error {}

const NAMES = { type: "array", items: { type: "string" }, maxItems: 10 };
const FILTERS = {
  type: "array",
  maxItems: 20,
  items: {
    type: "object",
    additionalProperties: false,
    required: ["field", "op"],
    properties: { field: { type: "string" }, op: { type: "string", enum: ["eq", "neq", "in", "gt", "gte", "lt", "lte", "ilike", "is_null", "contains", "overlaps"] }, value: {} },
  },
};
const toolSchema = (properties: Schema, required: string[] = []): Schema => ({ type: "object", additionalProperties: false, properties, ...(required.length ? { required } : {}) });

/** BaseTool definitions as No Scrubs lists them (`definition`), with `max_rows` and read-only flags. */
const TOOLS: Record<string, { inputSchema: Schema; readOnly: boolean; maxRows: number }> = {
  schema_describe: { readOnly: true, maxRows: 100, inputSchema: toolSchema({ resource: { type: "string" } }) },
  records_query: {
    readOnly: true,
    maxRows: 100,
    inputSchema: toolSchema(
      {
        resource: { type: "string" },
        filters: FILTERS,
        scopes: NAMES,
        includes: NAMES,
        fields: { type: "array", items: { type: "string" }, maxItems: 100 },
        sort: { type: "object", additionalProperties: false, required: ["field"], properties: { field: { type: "string" }, dir: { type: "string", enum: ["asc", "desc"] } } },
        page: { type: "integer", minimum: 1, maximum: 100 },
        page_size: { type: "integer", minimum: 1, maximum: 100 },
      },
      ["resource"],
    ),
  },
  records_get: { readOnly: true, maxRows: 1, inputSchema: toolSchema({ resource: { type: "string" }, id: { type: ["integer", "string"] }, includes: NAMES }, ["resource", "id"]) },
  records_aggregate: {
    readOnly: true,
    maxRows: 500,
    inputSchema: toolSchema(
      {
        resource: { type: "string" },
        group_by: { type: "array", items: { type: "string" }, maxItems: 5 },
        metrics: { type: "array", minItems: 1, maxItems: 10, items: { type: "string", pattern: "^(count|(sum|avg|min|max):[a-z0-9_.]+)$" } },
        filters: FILTERS,
        scopes: NAMES,
        limit: { type: "integer", minimum: 1, maximum: 500 },
      },
      ["resource", "metrics"],
    ),
  },
  // A member action: TARGET_PARAMS adds `id`; max_rows is 1 for non-batch actions.
  [MARK]: {
    readOnly: false,
    maxRows: 1,
    inputSchema: toolSchema(
      { id: { type: ["integer", "string"] }, scrubber_ids: { type: "array", items: { type: "integer" }, minItems: 1, maxItems: 100 } },
      ["id", "scrubber_ids"],
    ),
  },
};

/** The JSON Schema subset these tool schemas use (json-schema gem `fully_validate` equivalent for them). */
function schemaErrors(schema: Schema, value: unknown, at = "#"): string[] {
  const types: string[] = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
  const typeOk = (t: string) =>
    t === "integer" ? Number.isInteger(value)
    : t === "array" ? Array.isArray(value)
    : t === "object" ? value !== null && typeof value === "object" && !Array.isArray(value)
    : typeof value === t;
  if (types.length && !types.some(typeOk)) return [`The property '${at}' did not match type ${types.join("/")}`];
  const errors: string[] = [];
  if (schema.enum && !schema.enum.includes(value)) errors.push(`The property '${at}' value ${JSON.stringify(value)} did not match one of ${schema.enum.join(", ")}`);
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`The property '${at}' did not have a minimum value of ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`The property '${at}' did not have a maximum value of ${schema.maximum}`);
  }
  if (typeof value === "string" && schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`The property '${at}' did not match pattern ${schema.pattern}`);
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`The property '${at}' did not contain a minimum number of items ${schema.minItems}`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`The property '${at}' had more items than the allowed ${schema.maxItems}`);
    if (schema.items) value.forEach((v, i) => errors.push(...schemaErrors(schema.items, v, `${at}/${i}`)));
  } else if (value && typeof value === "object") {
    const obj = value as Row;
    for (const r of schema.required ?? []) if (!(r in obj)) errors.push(`The property '${at}' did not contain a required property of '${r}'`);
    for (const [k, v] of Object.entries(obj)) {
      const prop = schema.properties?.[k];
      if (prop) errors.push(...schemaErrors(prop, v, `${at}/${k}`));
      else if (schema.additionalProperties === false) errors.push(`The property '${at}' contained undefined properties: '${k}'`);
    }
  }
  return errors;
}

type Include = { resource: string; fk: string; pk: string };
type Resource = {
  klass: string;
  columns: Record<string, string>;
  except: string[];
  includes: Record<string, Include>;
  scopes: Record<string, (row: Row, now: number) => boolean>;
  enums?: Record<string, string[]>;
  extraFields?: string[];
  actions?: string[];
};

function noScrubsData(now: number) {
  const at = (ms: number) => new Date(now + ms).toISOString();
  const DAY = 86_400_000;
  const languages = ["ENGLISH", "SPANISH", "MIXED"];
  const leads = ["Ana Ruiz", "Ben Okafor", "Cara Diaz", "Dana Holt"];
  const session = (id: number, startsAt: string, i: number): Row => ({
    id,
    orientation_name: `Orientation ${id}`,
    starts_at: startsAt,
    duration_hours: "2.0",
    language: languages[i % 3],
    online: false,
    location_name: `Office ${(i % 5) + 1}`,
    location_address_street1: `${100 + i} Main St`,
    location_address_city: i % 2 ? "Austin" : "Round Rock",
    lead_name: leads[i % 4],
    lead_email: `lead${i}@example.test`,
    google_calendar_event_id: `gcal-${id}`,
    max_attendee_count: 15,
    region_id: 1,
    location_address_id: 1,
  });
  const sessions: Row[] = [session(101, at(10 * 60_000), 0)];
  for (let i = 1; i <= 30; i++) sessions.push(session(i, at(i * DAY), i));
  sessions.push(session(201, at(-3 * DAY), 2));
  const roster: [number, number, number, string][] = [
    [9001, 501, 101, "ORIENTATION_SCHEDULED"],
    [9002, 502, 101, "ORIENTATION_SCHEDULED"],
    [9003, 503, 101, "ORIENTATION_ATTENDED"],
    [9004, 504, 101, "ORIENTATION_SCHEDULED"],
    [9005, 505, 1, "ORIENTATION_SCHEDULED"],
    [9006, 506, 2, "SHARE_ORIENTATIONS"],
    [9007, 507, 2, "ORIENTATION_ATTENDED"],
    [9008, 508, 201, "ORIENTATION_ATTENDED"],
  ];
  return {
    regions: [{ id: 1, name: "Austin", slug: "austin", manager_user_id: null }],
    addresses: [{ id: 1, line1: "100 Main St", city: "Austin" }],
    scrubber_orientation_sessions: sessions,
    scrubbers: roster.map(([id, user_id, sid]) => ({ id, user_id, region_id: 1, scrubber_orientation_session_id: sid, status: "inactive", stripe_account_id: `acct_${id}` })),
    scrubber_applicant_details: roster.map(([id, , , status]) => ({ id: id - 2000, scrubber_id: id, application_status: status, language: "ENGLISH", name: `Hidden ${id}`, email: `hidden${id}@example.test` })),
    users: roster.map(([id, user_id]) => ({ id: user_id, name: `Applicant ${id}`, email: `applicant${id}@example.test`, phone_number: `+1 512 555 ${String(user_id).padStart(4, "0")}`, role: "user", internal_notes: "hidden" })),
  } as Record<string, Row[]>;
}

const RESOURCES: Record<string, Resource> = {
  scrubber_orientation_sessions: {
    klass: "ScrubberOrientationSession",
    columns: {
      id: "bigint", orientation_name: "character varying", starts_at: "timestamp(6) without time zone", duration_hours: "numeric(8,2)",
      language: "character varying", online: "boolean", location_name: "character varying", location_address_street1: "character varying",
      location_address_city: "character varying", lead_name: "character varying", lead_email: "character varying",
      google_calendar_event_id: "character varying", max_attendee_count: "integer", region_id: "bigint", location_address_id: "bigint",
    },
    except: ["lead_email", "google_calendar_event_id"],
    includes: { region: { resource: "regions", fk: "region_id", pk: "id" }, location_address: { resource: "addresses", fk: "location_address_id", pk: "id" } },
    scopes: {
      upcoming: (r, now) => Date.parse(String(r.starts_at)) + Number(r.duration_hours) * 3_600_000 > now,
      past: (r, now) => Date.parse(String(r.starts_at)) + Number(r.duration_hours) * 3_600_000 <= now,
    },
    actions: ["create", "assign_applicant", "remove_applicant", "mark_applicant_attended"],
  },
  scrubbers: {
    klass: "Scrubber",
    columns: { id: "bigint", user_id: "bigint", region_id: "bigint", scrubber_orientation_session_id: "bigint", status: "character varying", stripe_account_id: "character varying" },
    except: ["stripe_account_id"],
    includes: {
      user: { resource: "users", fk: "user_id", pk: "id" },
      region: { resource: "regions", fk: "region_id", pk: "id" },
      scrubber_orientation_session: { resource: "scrubber_orientation_sessions", fk: "scrubber_orientation_session_id", pk: "id" },
      applicant_detail: { resource: "scrubber_applicant_details", fk: "id", pk: "scrubber_id" },
    },
    scopes: { active: (r) => r.status === "active", inactive: (r) => r.status === "inactive" },
    enums: { status: ["active", "inactive"] },
  },
  scrubber_applicant_details: {
    klass: "ScrubberApplicantDetail",
    columns: { id: "bigint", scrubber_id: "bigint", application_status: "character varying", language: "character varying", name: "character varying", email: "character varying" },
    except: ["name", "email"],
    includes: { scrubber: { resource: "scrubbers", fk: "scrubber_id", pk: "id" } },
    scopes: {},
  },
  users: {
    klass: "User",
    columns: { id: "bigint", name: "character varying", email: "character varying", phone_number: "character varying", role: "character varying", internal_notes: "text" },
    except: ["internal_notes"],
    includes: { scrubber: { resource: "scrubbers", fk: "id", pk: "user_id" } },
    scopes: {},
    extraFields: ["mcp_contacts"],
  },
  regions: { klass: "Region", columns: { id: "bigint", name: "character varying", slug: "character varying", manager_user_id: "bigint" }, except: [], includes: {}, scopes: {} },
  addresses: { klass: "Address", columns: { id: "bigint", line1: "character varying", city: "character varying" }, except: [], includes: {}, scopes: {} },
};

const exposed = (res: Resource) => Object.keys(res.columns).filter((c) => !res.except.includes(c));

async function startNoScrubs() {
  const log: Logged[] = [];
  let data = noScrubsData(Date.now());

  const authorize = (viewer: Viewer, klass: string, query: string) => {
    if (viewer.deny.includes(`${klass}#${query}`)) throw new ToolError(`not allowed to ${klass}Policy#${query} this ${klass}`);
  };
  const model = (viewer: Viewer, name: unknown) => {
    const res = typeof name === "string" ? RESOURCES[name] : undefined;
    if (!res) throw new ToolError(`Unknown resource: ${String(name)}`);
    authorize(viewer, res.klass, "index?");
    return { name: name as string, res };
  };
  const related = (inc: Include, row: Row) => data[inc.resource]!.find((r) => String(r[inc.pk]) === String(row[inc.fk])) ?? null;
  const pick = (res: Resource, row: Row, columns = exposed(res)) => Object.fromEntries(columns.filter((c) => c in res.columns).map((c) => [c, row[c] ?? null]));
  const serialize = (res: Resource, row: Row, includes: string[], columns?: string[]) => {
    const json = pick(res, row, columns);
    for (const name of includes) {
      const inc = res.includes[name]!;
      const target = related(inc, row);
      json[name] = target && pick(RESOURCES[inc.resource]!, target);
    }
    return json;
  };
  const checkIncludes = (viewer: Viewer, res: Resource, names: unknown) => {
    const list = (names as string[] | undefined) ?? [];
    const unexposed = list.filter((n) => !res.includes[n]);
    if (unexposed.length) throw new ToolError(`Includes not exposed: ${unexposed.join(", ")}`);
    for (const n of list) authorize(viewer, RESOURCES[res.includes[n]!.resource]!.klass, "index?");
    return list;
  };
  /** Records.field!: own exposed column, or (filters only) up to two hops through exposed includes. */
  const reader = (viewer: Viewer, res: Resource, field: string, joins: boolean, depth = 0): ((row: Row) => unknown) => {
    const [column = "", rest] = [field.split(".")[0], field.split(".").slice(1).join(".")];
    if (joins && rest && !exposed(res).includes(column) && res.includes[column]) {
      if (depth >= 2) throw new ToolError(`Filter paths go through at most 2 associations: ${field}`);
      const inc = res.includes[column]!;
      const target = RESOURCES[inc.resource]!;
      authorize(viewer, target.klass, "index?");
      const next = reader(viewer, target, rest, joins, depth + 1);
      return (row) => {
        const t = related(inc, row);
        return t ? next(t) : null;
      };
    }
    if (!exposed(res).includes(column) || rest) throw new ToolError(`Unknown or hidden field: ${field}`);
    return (row) => row[column];
  };
  const cmp = (a: unknown, b: unknown) => (typeof a === "number" && typeof b === "number" ? a - b : String(a ?? "") < String(b ?? "") ? -1 : String(a ?? "") > String(b ?? "") ? 1 : 0);
  const holds = (op: string, actual: unknown, value: unknown) => {
    const eq = (x: unknown, y: unknown) => x !== null && x !== undefined && String(x) === String(y);
    switch (op) {
      case "eq": return eq(actual, value);
      case "neq": return !eq(actual, value);
      case "in": return (Array.isArray(value) ? value : [value]).some((v) => eq(actual, v));
      case "gt": return actual != null && cmp(actual, value) > 0;
      case "gte": return actual != null && cmp(actual, value) >= 0;
      case "lt": return actual != null && cmp(actual, value) < 0;
      case "lte": return actual != null && cmp(actual, value) <= 0;
      case "ilike": return actual != null && String(actual).toLowerCase().includes(String(value ?? "").toLowerCase());
      case "is_null": return value === false ? actual != null : actual == null;
      default: throw new ToolError(`Unsupported op in this fake: ${op}`);
    }
  };
  const relation = (viewer: Viewer, name: string, res: Resource, args: Record<string, any>) => {
    let rows = data[name]!;
    for (const scope of (args.scopes as string[] | undefined) ?? []) {
      const fn = res.scopes[scope];
      if (!fn) throw new ToolError(`Scope not exposed: ${scope}`);
      rows = rows.filter((r) => fn(r, Date.now()));
    }
    for (const f of (args.filters as { field: string; op: string; value?: unknown }[] | undefined) ?? []) {
      const read = reader(viewer, res, f.field, true);
      rows = rows.filter((r) => holds(f.op, read(r), f.value));
    }
    return rows;
  };
  /** Mcp::Budget.from: remainingCalls counts this call; a value below 1 is refused. */
  const budget = (meta: Record<string, any> | undefined, toolMax: number) => {
    const b = (meta?.budget ?? {}) as Record<string, unknown>;
    const rows = Math.min(...[toolMax, b.maxRows, b.remainingRows].filter((v) => v !== undefined && v !== null).map((v) => Math.trunc(Number(v))));
    if (rows < 1) throw new ToolError("Row budget exhausted");
    if (b.remainingCalls !== undefined && b.remainingCalls !== null && Math.trunc(Number(b.remainingCalls)) < 1) throw new ToolError("Call budget exhausted");
    return { maxRows: rows };
  };

  const handlers: Record<string, (viewer: Viewer, args: Record<string, any>, maxRows: number) => Row> = {
    schema_describe(viewer, args) {
      if (args.resource === undefined) {
        const visible = Object.entries(RESOURCES).filter(([, r]) => !viewer.deny.includes(`${r.klass}#index?`));
        return { rows: visible.map(([resource, r]) => ({ resource, actions: r.actions ?? [] })) };
      }
      const { name, res } = model(viewer, args.resource);
      return {
        resource: name,
        columns: exposed(res).map((c) => ({ name: c, type: res.columns[c] })),
        enums: res.enums ?? {},
        includes: Object.entries(res.includes).map(([n, inc]) => ({ name: n, resource: inc.resource })),
        scopes: Object.keys(res.scopes),
        extraFields: res.extraFields ?? [],
        actions: (res.actions ?? []).map((a) => ({ name: `${name}_${a}`, description: `${a} (fake)`, inputSchema: TOOLS[`${name}_${a}`]?.inputSchema ?? toolSchema({}), on: "member" })),
      };
    },
    records_query(viewer, args, maxRows) {
      const { name, res } = model(viewer, args.resource);
      const includes = checkIncludes(viewer, res, args.includes);
      const columns: string[] = args.fields ?? exposed(res);
      const hidden = columns.filter((c) => !exposed(res).includes(c));
      if (hidden.length) throw new ToolError(`Unknown or hidden fields: ${hidden.join(", ")}`);
      const sort = (args.sort as { field: string; dir?: string } | undefined) ?? { field: "id", dir: "desc" };
      const sortRead = reader(viewer, res, sort.field, false);
      const page: number = args.page ?? 1;
      const pageSize: number = args.page_size ?? 25;
      const limit = Math.min(pageSize, maxRows);
      const sorted = [...relation(viewer, name, res, args)].sort((a, b) => cmp(sortRead(a), sortRead(b)) * (sort.dir === "asc" ? 1 : -1) || cmp(b.id, a.id));
      const records = sorted.slice((page - 1) * pageSize, (page - 1) * pageSize + limit + 1);
      return { items: records.slice(0, limit).map((r) => serialize(res, r, includes, columns)), page, pageSize, hasMore: records.length > limit };
    },
    records_get(viewer, args) {
      const { name, res } = model(viewer, args.resource);
      const includes = checkIncludes(viewer, res, args.includes);
      const id = args.id;
      if (!(Number.isInteger(id) || /^\d+$/.test(String(id)))) throw new ToolError(`Couldn't find ${res.klass} with id ${JSON.stringify(id)}`);
      const row = data[name]!.find((r) => String(r.id) === String(id));
      if (!row) throw new ToolError(`Couldn't find ${res.klass} with 'id'=${id}`);
      authorize(viewer, res.klass, "show?");
      const json = serialize(res, row, includes);
      for (const f of res.extraFields ?? []) json[f] = null;
      return json;
    },
    records_aggregate(viewer, args, maxRows) {
      const { name, res } = model(viewer, args.resource);
      const groups = ((args.group_by as string[] | undefined) ?? []).map((g) => [g, reader(viewer, res, g, false)] as const);
      for (const m of args.metrics as string[]) if (m !== "count") throw new ToolError(`Unsupported metric in this fake: ${m}`);
      const buckets = new Map<string, Row[]>();
      for (const row of relation(viewer, name, res, args)) {
        const key = JSON.stringify(groups.map(([, read]) => read(row)));
        buckets.set(key, [...(buckets.get(key) ?? []), row]);
      }
      // GROUP BY ... ORDER BY the group values.
      const grouped = [...buckets.entries()].map(([key, list]) => ({ values: JSON.parse(key) as unknown[], list }));
      grouped.sort((a, b) => a.values.reduce<number>((acc, v, i) => acc || cmp(v, b.values[i]), 0));
      const rows = grouped.map(({ values, list }) =>
        Object.fromEntries([...groups.map(([g], i) => [g, values[i]]), ...(args.metrics as string[]).map((m) => [m, list.length])]),
      );
      return { rows: rows.slice(0, Math.max(1, Math.min(args.limit ?? 100, maxRows))) };
    },
    [MARK](viewer, args) {
      const record = data.scrubber_orientation_sessions!.find((r) => String(r.id) === String(args.id));
      if (!record) throw new ToolError(`Couldn't find ScrubberOrientationSession with 'id'=${args.id}`);
      authorize(viewer, "ScrubberOrientationSession", "mark_applicant_attended?");
      const ids = [...new Set(args.scrubber_ids as number[])];
      const scrubbers = data.scrubbers!.filter((s) => s.scrubber_orientation_session_id === record.id && ids.includes(s.id as number));
      if (scrubbers.length !== ids.length) throw new ToolError("Select applicants from this orientation");
      const detail = (s: Row) => data.scrubber_applicant_details!.find((d) => d.scrubber_id === s.id)!;
      // record.transaction: all or nothing.
      for (const s of scrubbers) {
        const errors: string[] = [];
        if (!(Date.parse(String(record.starts_at)) <= Date.now() + 30 * 60_000)) errors.push("Attendance cannot be recorded more than 30 minutes before the orientation starts");
        if (detail(s).application_status !== "ORIENTATION_SCHEDULED") errors.push("Only scheduled applicants can be marked attended");
        if (errors.length) throw new ToolError(`Validation failed: ${errors.join(", ")}`);
      }
      for (const s of scrubbers) detail(s).application_status = "ORIENTATION_ATTENDED";
      return { record: pick(RESOURCES.scrubber_orientation_sessions!, record), count: scrubbers.length };
    },
  };

  const rpc = (id: unknown, body: Record<string, unknown>) => Response.json({ jsonrpc: "2.0", id, ...body });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const viewerName = req.headers.get("x-test-viewer") ?? "";
      const viewer = VIEWERS[viewerName];
      if (!viewer) return new Response(JSON.stringify({ error: "Valid OAuth access token required" }), { status: 401 });
      const msg = (await req.json()) as { id?: unknown; method: string; params?: Record<string, any> };
      if (!("id" in msg)) return new Response(null, { status: 202 });
      const write = viewer.scopes.includes("mcp:write");
      if (msg.method === "initialize") {
        return rpc(msg.id, { result: { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "noscrubs-rails", version: "0.2.0" } } });
      }
      if (msg.method === "tools/list") {
        log.push({ viewer: viewerName, method: "tools/list" });
        const tools = Object.entries(TOOLS)
          .filter(([name, t]) => (t.readOnly || write) && !(name === MARK && viewer.deny.includes("ScrubberOrientationSession#mark_applicant_attended_list?")))
          .map(([name, t]) => ({ name, description: `${name} (fake)`, inputSchema: t.inputSchema, annotations: { readOnlyHint: t.readOnly, destructiveHint: false } }));
        return rpc(msg.id, { result: { tools } });
      }
      if (msg.method !== "tools/call") return rpc(msg.id, { error: { code: -32601, message: `Method not found: ${msg.method}` } });
      const name = String(msg.params?.name);
      const args = (msg.params?.arguments ?? {}) as Record<string, any>;
      const meta = msg.params?._meta as Record<string, any> | undefined;
      log.push({ viewer: viewerName, method: "tools/call", tool: name, args, ...(meta ? { meta } : {}) });
      const tool = TOOLS[name];
      if (!tool) return rpc(msg.id, { error: { code: -32602, message: `Unknown tool: ${name}` } });
      const invalid = schemaErrors(tool.inputSchema, args);
      if (invalid.length) return rpc(msg.id, { error: { code: -32602, message: invalid.join("; ") } });
      let data_: Row;
      try {
        if (!tool.readOnly && !write) throw new ToolError("This token does not have the mcp:write scope");
        data_ = handlers[name]!(viewer, args, budget(meta, tool.maxRows).maxRows);
      } catch (e) {
        if (!(e instanceof ToolError)) throw e;
        data_ = { error: e.message };
      }
      const rows = data_.error ? 0 : Array.isArray(data_.items) ? data_.items.length : Array.isArray(data_.rows) ? data_.rows.length : 1;
      return rpc(msg.id, {
        result: { content: [{ type: "text", text: JSON.stringify(data_) }], structuredContent: data_, isError: "error" in data_, _meta: { sqlCount: 1, durationMs: 1, rowsReturned: rows } },
      });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    log,
    data: () => data,
    reset: () => {
      data = noScrubsData(Date.now());
      log.length = 0;
    },
    stop: () => server.stop(true),
  };
}

// ---------------------------------------------------------------------------
// Helpers over the public RPC surface
// ---------------------------------------------------------------------------

/** Typed ops that rebuild a template App on a fresh blank App (its Home page id replaces the template's). */
function importOps(template: AppDoc, home: PageId): StudioOp[] {
  const swap = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll(`"${template.homePageId}"`, `"${home}"`)) as T;
  const pageIdOf = (id: PageId) => (id === template.homePageId ? home : id);
  const ops: StudioOp[] = [{ op: "setApp", name: template.name, description: template.description ?? null }];
  for (const [id, page] of Object.entries(template.pages) as [PageId, AppDoc["pages"][PageId]][]) {
    if (id === template.homePageId) ops.push({ op: "updatePage", pageId: home, name: page.name });
    else ops.push({ op: "addPage", pageId: id, name: page.name, ...(page.params ? { params: page.params } : {}), ...(page.returnTo ? { returnTo: pageIdOf(page.returnTo) } : {}) });
  }
  for (const [queryId, query] of Object.entries(template.queries)) ops.push(swap({ op: "upsertQuery", queryId, query } as StudioOp));
  for (const [id, page] of Object.entries(template.pages) as [PageId, AppDoc["pages"][PageId]][]) {
    for (const componentId of page.components) ops.push(swap({ op: "addComponent", pageId: pageIdOf(id), componentId, component: template.components[componentId]! } as StudioOp));
  }
  return ops;
}

/** Point every query and batch action at `connection` with ordinary edit ops. */
function rebindOps(doc: AppDoc, connection: string): StudioOp[] {
  return [
    ...Object.entries(doc.queries).map(([queryId, query]) => ({ op: "upsertQuery", queryId, query: { ...query, connection } }) as StudioOp),
    ...Object.entries(doc.components).flatMap(([componentId, c]) =>
      c.type === "table" && c.batchAction ? [{ op: "updateComponent", componentId, component: { ...c, batchAction: { ...c.batchAction, connection } } } as StudioOp] : [],
    ),
  ];
}

const connectionsOf = (doc: AppDoc) =>
  new Set([...Object.values(doc.queries).map((q) => q.connection), ...Object.values(doc.components).flatMap((c) => (c.type === "table" && c.batchAction ? [c.batchAction.connection] : []))]);

// ---------------------------------------------------------------------------
// The pilot
// ---------------------------------------------------------------------------

describe("Studio pilot: Orientations template against a No Scrubs-shaped MCP server", () => {
  let t: TestDaemon;
  let ns: Awaited<ReturnType<typeof startNoScrubs>>;
  const template = AppDocSchema.parse(JSON.parse(readFileSync(TEMPLATE_PATH, "utf8")));
  const ROLL = "pg_rollcall" as PageId;
  const ROSTER = "cmp_roster";
  let appId = "";
  let home = "" as PageId;

  const asViewer = (viewer: keyof typeof VIEWERS) =>
    t.rpc("mcp.servers.register", { id: CONNECTION, name: "No Scrubs (fake)", transport: "http", url: ns.url, headers: { "x-test-viewer": viewer }, oauth: { enabled: false } });
  const page = (pageId: PageId, input: { params?: Record<string, unknown>; state?: StudioPageState } = {}) =>
    t.rpc<StudioLivePageResult>("studio.live.page", { appId, pageId, ...input });
  const action = (revision: number, selectedIds: (string | number)[], sessionId: number | string = 101) =>
    t.rpc<StudioLiveActionResult>("studio.live.action", { appId, pageId: ROLL, componentId: ROSTER, revision, params: { sessionId }, selectedIds, confirmed: true });
  const recordCalls = () => ns.log.filter((l) => l.tool && READ_TOOLS.has(l.tool));
  const writeCalls = () => ns.log.filter((l) => l.tool === MARK);
  const statusOf = (rows: Record<string, unknown>[], id: number) => (rows.find((r) => r.id === id)?.applicant_detail as Record<string, unknown> | null)?.application_status;

  beforeAll(async () => {
    ns = await startNoScrubs();
    t = await startDaemon();
    await asViewer("admin");
  });
  afterAll(async () => {
    await t?.stop();
    ns?.stop();
    cleanupDirs();
  });

  test("the inert template imports as ops, is rebound with ops, discovers fields without records and publishes", async () => {
    expect([...connectionsOf(template)]).toEqual([SAMPLE_CONNECTION]);

    const created = await t.rpc("studio.create", { name: "Scratch" });
    appId = created.draft.id;
    home = created.draft.homePageId;
    const imported = await t.rpc("studio.save", { appId, baseRevision: 0, ops: importOps(template, home) });
    expect(imported).toMatchObject({ ok: true, draft: { revision: 1, name: template.name, homePageId: home } });
    const swapHome = (v: unknown) => JSON.parse(JSON.stringify(v).replaceAll(`"${template.homePageId}"`, `"${home}"`));
    expect(imported.draft.components).toEqual(swapHome(template.components));
    expect(imported.draft.queries).toEqual(swapHome(template.queries));
    expect(imported.draft.pages[home]).toEqual(template.pages[template.homePageId]);
    expect(imported.draft.pages[ROLL]).toEqual(swapHome(template.pages[ROLL]));

    // Inert: the sample connection is not a registered server, so it cannot go Live.
    const inert = await t.rpc("studio.publish", { appId, revision: 1 });
    expect(inert).toMatchObject({ ok: false, reason: "blocked" });

    const rebound = await t.rpc("studio.save", { appId, baseRevision: 1, ops: rebindOps(imported.draft, CONNECTION) });
    expect(rebound).toMatchObject({ ok: true, draft: { revision: 2 } });
    expect([...connectionsOf(rebound.draft)]).toEqual([CONNECTION]);
    const stale = await t.rpc("studio.save", { appId, baseRevision: 1, ops: [{ op: "setApp", name: "Other window" }] });
    expect(stale).toMatchObject({ ok: false, reason: "stale_revision", draft: { revision: 2, name: template.name } });
    expect(ns.log).toEqual([]); // editing never reaches the server

    expect(await t.rpc("studio.metadata", { connection: CONNECTION })).toMatchObject({ metadata: null });
    expect(ns.log).toEqual([]);
    const discovered = await t.rpc("studio.metadata", { connection: CONNECTION, refresh: true });
    expect(discovered.error).toBeUndefined();
    expect(ns.log.every((l) => l.method === "tools/list" || l.tool === "schema_describe")).toBe(true);
    const described = ns.log.filter((l) => l.tool === "schema_describe").map((l) => l.args?.resource ?? "(list)");
    expect(described).toEqual(expect.arrayContaining(["(list)", "scrubber_orientation_sessions", "scrubbers", "users", "regions", "scrubber_applicant_details"]));
    const sessions = discovered.metadata.resources.find((r: { resource: string }) => r.resource === "scrubber_orientation_sessions");
    expect(sessions.columns.map((c: { name: string }) => c.name)).not.toContain("lead_email");
    expect(sessions.scopes).toContain("upcoming");
    expect(discovered.metadata.tools.find((tool: { name: string }) => tool.name === MARK)).toMatchObject({ arrayMaxItems: { scrubber_ids: 100 }, readOnlyHint: false });

    expect(await t.rpc("studio.publish", { appId, revision: 1 })).toMatchObject({ ok: false, reason: "stale_revision", currentRevision: 2 });
    ns.log.length = 0;
    const published = await t.rpc("studio.publish", { appId, revision: 2 });
    expect(published).toMatchObject({ ok: true, summary: { publishedRevision: 2, hasUnpublishedChanges: false }, disconnectedPageIds: [] });
    expect(published.issues.filter((i: { severity: string }) => i.severity !== "warning")).toEqual([]);
    expect(recordCalls()).toEqual([]); // publish reads metadata only
  });

  test("Live Home: a populated page makes two batched calls with server-side filter, sort and one-based paging; an empty page makes one", async () => {
    ns.reset();
    const first = await page(home);
    expect(first.calls).toBe(2);
    expect(recordCalls().map((l) => l.tool)).toEqual(["records_query", "records_aggregate"]);
    const [list, agg] = recordCalls();
    expect(list!.args).toEqual({
      resource: "scrubber_orientation_sessions",
      scopes: ["upcoming"],
      fields: ["id", "starts_at", "location_name", "location_address_city", "language", "lead_name", "max_attendee_count"],
      includes: ["region"],
      sort: { field: "starts_at", dir: "asc" },
      page: 1,
      page_size: 25,
    });
    const sessions = first.results.qry_sessions!;
    expect(sessions).toMatchObject({ status: "ok", page: 1, pageSize: 25, hasMore: true });
    const rows = sessions.status === "ok" ? sessions.rows : [];
    expect(rows).toHaveLength(25);
    expect(rows[0]).toMatchObject({ id: 101, region: { name: "Austin" } });
    expect(rows[0]).not.toHaveProperty("lead_email");
    const visibleIds = rows.map((r) => r.id);
    expect(agg!.args).toEqual({
      resource: "scrubbers",
      filters: [
        { field: "applicant_detail.application_status", op: "in", value: ["ORIENTATION_SCHEDULED", "ORIENTATION_ATTENDED"] },
        { field: "scrubber_orientation_session_id", op: "in", value: visibleIds },
      ],
      group_by: ["scrubber_orientation_session_id"],
      metrics: ["count"],
      limit: 25,
    });
    expect(first.results.qry_scheduled).toEqual({
      status: "ok",
      rows: [
        { scrubber_orientation_session_id: 1, count: 1 },
        { scrubber_orientation_session_id: 2, count: 1 },
        { scrubber_orientation_session_id: 101, count: 4 }, // 9001, 9002, 9004 scheduled + 9003 attended
      ],
    });

    ns.log.length = 0;
    const second = await page(home, { state: { pages: { qry_sessions: 2 } } });
    expect(second.calls).toBe(2);
    expect(recordCalls()[0]!.args).toMatchObject({ page: 2, page_size: 25 });
    expect(second.results.qry_sessions).toMatchObject({ status: "ok", page: 2, hasMore: false });
    expect(second.results.qry_sessions!.status === "ok" && second.results.qry_sessions!.rows.length).toBe(6);

    ns.log.length = 0;
    const filtered = await page(home, {
      state: { inputs: { cmp_sessionfilters: { language: "SPANISH", lead: "ana", city: "" } }, sorts: { qry_sessions: { field: "lead_name", dir: "desc" } } },
    });
    expect(recordCalls()[0]!.args).toMatchObject({
      filters: [{ field: "language", op: "eq", value: "SPANISH" }, { field: "lead_name", op: "ilike", value: "ana" }],
      sort: { field: "lead_name", dir: "desc" },
    });
    const filteredRows = filtered.results.qry_sessions!.status === "ok" ? filtered.results.qry_sessions!.rows : [];
    expect(filteredRows.length).toBeGreaterThan(0);
    expect(filteredRows.every((r) => r.language === "SPANISH" && String(r.lead_name).toLowerCase().includes("ana"))).toBe(true);

    ns.log.length = 0;
    const unsortable = await page(home, { state: { sorts: { qry_sessions: { field: "location_address_city", dir: "desc" } } } });
    expect(unsortable.calls).toBe(2);
    expect(recordCalls()[0]!.args!.sort).toEqual({ field: "starts_at", dir: "asc" });

    ns.log.length = 0;
    const empty = await page(home, { state: { inputs: { cmp_sessionfilters: { lead: "nobody matches this" } } } });
    expect(empty.calls).toBe(1);
    expect(recordCalls()).toHaveLength(1);
    expect(empty.results.qry_sessions).toEqual({ status: "ok", rows: [], page: 1, pageSize: 25, hasMore: false });
    expect(empty.results.qry_scheduled).toEqual({ status: "skipped", reason: "no_parent_rows" });
  });

  test("Live Roll call: session, roster and one bounded contacts lookup; the action opens only inside its window", async () => {
    ns.reset();
    const roll = await page(ROLL, { params: { sessionId: 101 } });
    expect(roll.calls).toBe(3);
    expect(recordCalls().map((l) => l.tool).sort()).toEqual(["records_get", "records_query", "records_query"]);
    expect(roll.results.qry_session).toMatchObject({ status: "ok", rows: [{ id: 101, orientation_name: "Orientation 101", region: { name: "Austin" } }] });
    const roster = roll.results.qry_roster!;
    expect(roster).toMatchObject({ status: "ok", hasMore: false });
    const rosterRows = roster.status === "ok" ? roster.rows : [];
    expect(rosterRows.map((r) => r.id)).toEqual([9001, 9002, 9003, 9004]);
    expect(statusOf(rosterRows, 9003)).toBe("ORIENTATION_ATTENDED");
    const contactsCall = recordCalls().find((l) => l.args?.resource === "users")!;
    expect(contactsCall.args).toEqual({
      resource: "users",
      filters: [{ field: "id", op: "in", value: [501, 502, 503, 504] }],
      fields: ["id", "name", "email", "phone_number"],
      page: 1,
      page_size: 4,
    });
    expect(roll.results.qry_contacts).toMatchObject({ status: "ok", rows: expect.arrayContaining([{ id: 501, name: "Applicant 9001", email: "applicant9001@example.test", phone_number: "+1 512 555 0501" }]) });
    expect(roll.actions[ROSTER]).toEqual({ available: true, maxSelected: 100 });

    const later = await page(ROLL, { params: { sessionId: 1 } });
    expect(later.actions[ROSTER]).toMatchObject({ available: false, reason: "window_closed" });
  });

  test("a denied users listing blanks contacts and keeps the roster", async () => {
    ns.reset();
    await asViewer("no-users");
    try {
      const roll = await page(ROLL, { params: { sessionId: 101 } });
      expect(roll.results.qry_session).toMatchObject({ status: "ok" });
      expect(roll.results.qry_roster).toMatchObject({ status: "ok", rows: expect.arrayContaining([expect.objectContaining({ id: 9001 })]) });
      expect(roll.results.qry_contacts).toMatchObject({ status: "error", message: expect.stringContaining("not allowed to UserPolicy#index?") });
      expect(recordCalls()).toHaveLength(3);
    } finally {
      await asViewer("admin");
    }
  });

  test("a confirmed action sends one batch call; a stale revision or missing confirmation sends none", async () => {
    ns.reset();
    const loaded = await page(ROLL, { params: { sessionId: 101 } });
    const seenRevision = loaded.revision;

    // Another window republishes: the action the viewer saw is now stale.
    const draft = (await t.rpc("studio.get", { appId })).draft;
    const saved = await t.rpc("studio.save", { appId, baseRevision: draft.revision, ops: [{ op: "setApp", description: "Republished" }] });
    const republished = await t.rpc("studio.publish", { appId, revision: saved.draft.revision });
    expect(republished).toMatchObject({ ok: true });
    ns.log.length = 0;
    expect(await action(seenRevision, [9001])).toMatchObject({ ok: false, reason: "stale_revision" });
    const unconfirmed = await t.rpcRaw("studio.live.action", { appId, pageId: ROLL, componentId: ROSTER, revision: republished.published.revision, params: { sessionId: 101 }, selectedIds: [9001], confirmed: false });
    expect(unconfirmed.body.ok).toBe(false);
    expect(writeCalls()).toEqual([]);

    ns.log.length = 0;
    const done = await action(republished.published.revision, [9001, 9002, 9001]);
    expect(done).toMatchObject({ ok: true, count: 2 });
    expect(writeCalls()).toHaveLength(1);
    expect(writeCalls()[0]!.args).toEqual({ id: 101, scrubber_ids: [9001, 9002] });
    expect(ns.log.at(-1)!.tool).toBe(MARK); // checks first, the write last
    const checks = ns.log.filter((l) => l.method === "tools/call" && l.tool !== MARK);
    expect(checks.length).toBeLessThanOrEqual(2);
    expect(checks.every((l) => READ_TOOLS.has(l.tool!))).toBe(true);

    const after = await page(ROLL, { params: { sessionId: 101 } });
    const rows = after.results.qry_roster!.status === "ok" ? after.results.qry_roster!.rows : [];
    expect([statusOf(rows, 9001), statusOf(rows, 9002), statusOf(rows, 9004)]).toEqual(["ORIENTATION_ATTENDED", "ORIENTATION_ATTENDED", "ORIENTATION_SCHEDULED"]);
  });

  test("denied actions: hidden without mcp:write; a server refusal keeps the roster as it was", async () => {
    ns.reset();
    const revision = (await t.rpc("studio.get", { appId })).summary.publishedRevision as number;
    try {
      await asViewer("read-only");
      const roll = await page(ROLL, { params: { sessionId: 101 } });
      expect(roll.results.qry_roster).toMatchObject({ status: "ok" });
      expect(roll.actions[ROSTER]).toMatchObject({ available: false, reason: "tool_missing" });
      expect(await action(revision, [9004])).toMatchObject({ ok: false, reason: "unavailable" });
      expect(writeCalls()).toEqual([]);

      await asViewer("region-denied");
      ns.log.length = 0;
      const refused = await action(revision, [9004]);
      expect(refused).toMatchObject({ ok: false, reason: "tool_error", message: expect.stringContaining("not allowed to ScrubberOrientationSessionPolicy#mark_applicant_attended?") });
      expect(writeCalls()).toHaveLength(1);
      const after = await page(ROLL, { params: { sessionId: 101 } });
      expect(statusOf(after.results.qry_roster!.status === "ok" ? after.results.qry_roster!.rows : [], 9004)).toBe("ORIENTATION_SCHEDULED");
    } finally {
      await asViewer("admin");
    }
  });
});
