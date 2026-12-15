import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StudioOp } from "@helm/protocol";
import { appConnections, blamedFields, normalizeResourceMeta, parseResourceList, toolMeta } from "../studio/service";
import { StudioStore } from "../studio/store";
import { startDaemon, type TestDaemon, until } from "./helpers";

// ---------------------------------------------------------------------------
// A fake generic MCP backend (Streamable HTTP, JSON replies) with in-memory
// records. Nothing here talks to a real server or touches real data.
// ---------------------------------------------------------------------------

type Row = Record<string, any>;
const T0 = Date.parse("2026-12-12T10:00:00.000Z");
const minutes = (n: number) => new Date(T0 + n * 60_000).toISOString();
const SENTINEL_EMAIL = "@contacts.example.test";

const SCHEMA: Record<string, Row> = {
  sessions: {
    resource: "sessions",
    columns: [{ name: "id", type: "bigint" }, { name: "starts_at", type: "timestamp" }, { name: "language", type: "varchar" }, { name: "lead_name", type: "varchar" }, { name: "region_id", type: "bigint" }],
    listColumns: ["id", "starts_at"],
    enums: {},
    includes: [{ name: "region", resource: "regions" }],
    scopes: ["upcoming"],
    extraFields: ["attendee_count"],
    actions: [{ name: "sessions_mark_attended", description: "secret-ish server detail", inputSchema: {} }],
  },
  regions: { resource: "regions", columns: [{ name: "id", type: "bigint" }, { name: "name", type: "varchar" }] },
  attendees: {
    resource: "attendees",
    columns: [{ name: "id", type: "bigint" }, { name: "user_id", type: "bigint" }, { name: "session_id", type: "bigint" }],
    includes: [{ name: "detail", resource: "attendee_details" }],
  },
  attendee_details: { resource: "attendee_details", columns: [{ name: "status", type: "varchar" }], enums: { status: ["SCHEDULED", "ATTENDED", "CANCELLED"] } },
  users: { resource: "users", columns: [{ name: "id", type: "bigint" }, { name: "name", type: "varchar" }, { name: "email", type: "varchar" }, { name: "phone_number", type: "varchar" }] },
};

const READ_TOOLS = [
  { name: "schema_describe", inputSchema: { type: "object", properties: { resource: { type: "string" } } }, annotations: { readOnlyHint: true } },
  { name: "records_query", inputSchema: { type: "object", properties: { resource: { type: "string" }, page_size: { type: "integer", maximum: 100 } }, required: ["resource"] }, annotations: { readOnlyHint: true } },
  { name: "records_get", inputSchema: { type: "object", properties: { resource: { type: "string" }, id: { type: ["integer", "string"] } } }, annotations: { readOnlyHint: true } },
  { name: "records_aggregate", inputSchema: { type: "object", properties: { resource: { type: "string" } } }, annotations: { readOnlyHint: true } },
];
const WRITE_TOOL = {
  name: "sessions_mark_attended",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: { id: { type: ["integer", "string"] }, attendee_ids: { type: "array", maxItems: 100, items: { type: ["integer", "string"] } } },
    required: ["id", "attendee_ids"],
  },
  annotations: { readOnlyHint: false, destructiveHint: false },
};

const read = (row: unknown, path: string): unknown => path.split(".").reduce<any>((v, k) => (v == null ? undefined : v[k]), row);

/**
 * Mirrors the backend's `Mcp::Budget.from`: `_meta.budget.remainingCalls` counts THIS call, so a
 * value below 1 is refused unconditionally, as are a row budget or timeout below 1.
 */
function budgetRefusal(meta: Row | undefined): string | null {
  const b = (meta?.budget ?? {}) as Row;
  const present = (v: unknown) => v !== undefined && v !== null;
  const rows = Math.min(...[b.maxRows, b.remainingRows].filter(present).map((v) => Math.trunc(Number(v))));
  if (rows < 1) return "Row budget exhausted";
  if (present(b.remainingCalls) && Math.trunc(Number(b.remainingCalls)) < 1) return "Call budget exhausted";
  if (present(b.timeoutMs) && Math.trunc(Number(b.timeoutMs)) < 1) return "Deadline passed";
  return null;
}

class FakeBackend {
  /** Every tools/call: server, tool, args, request `_meta`. */
  calls: { server: string; tool: string; args: Row; meta?: Row }[] = [];
  /** Every JSON-RPC method seen. */
  methods: { server: string; method: string }[] = [];
  writeTool = true;
  denyUsers = false;
  structured = true;
  markError: string | null = null;
  markThrows = false;
  unauthorized = new Set<string>();
  /** Servers answering every request with HTTP 503. */
  down = new Set<string>();
  /** Resources whose `schema_describe` fails, and whether the resource list fails. */
  failDescribe = new Set<string>();
  failResourceList = false;
  schema: Record<string, Row> = SCHEMA;
  extraTools: Row[] = [];
  /** tools/call refused by the budget check (any entry fails the test). */
  budgetRejections: { tool: string; budget: unknown; reason: string }[] = [];
  onCall?: (tool: string, args: Row) => void | Promise<void>;

  regions = [{ id: 1, name: "North" }, { id: 2, name: "South" }];
  sessions: Row[] = [
    { id: 1, starts_at: minutes(10), language: "en", lead_name: "Ana", region_id: 1 },
    { id: 2, starts_at: minutes(120), language: "hi", lead_name: "Ben", region_id: 2 },
    { id: 3, starts_at: minutes(24 * 60), language: "en", lead_name: "Cy", region_id: 1 },
    { id: 4, starts_at: minutes(-24 * 60), language: "en", lead_name: "Old", region_id: 1 },
  ];
  attendees: Row[] = [
    { id: 11, user_id: 101, session_id: 1, detail: { status: "SCHEDULED" } },
    { id: 12, user_id: 102, session_id: 1, detail: { status: "SCHEDULED" } },
    { id: 13, user_id: 103, session_id: 1, detail: { status: "ATTENDED" } },
    { id: 14, user_id: 104, session_id: 1, detail: { status: "CANCELLED" } },
    { id: 21, user_id: 105, session_id: 2, detail: { status: "SCHEDULED" } },
  ];
  users: Row[] = [101, 102, 103, 104, 105].map((id) => ({ id, name: `Person ${id}`, email: `p${id}${SENTINEL_EMAIL}`, phone_number: `+1555000${id}` }));

  toolCalls(name?: string) {
    return this.calls.filter((c) => !name || c.tool === name);
  }
  recordCalls() {
    return this.calls.filter((c) => c.tool.startsWith("records_"));
  }

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("https://mcp.test/")) return globalThis.fetch(input as string, init);
    const server = url.slice("https://mcp.test/".length);
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    if (this.unauthorized.has(server)) return new Response("unauthorized", { status: 401 });
    if (this.down.has(server)) return new Response("unavailable", { status: 503 });
    const msg = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: any };
    this.methods.push({ server, method: msg.method });
    if (msg.id === undefined) return new Response(null, { status: 202 });
    let result: unknown;
    if (msg.method === "initialize") result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } };
    else if (msg.method === "tools/list") result = { tools: [...READ_TOOLS, ...(this.writeTool ? [WRITE_TOOL] : []), ...this.extraTools] };
    else if (msg.method === "tools/call") {
      const { name, arguments: args = {}, _meta } = msg.params;
      this.calls.push({ server, tool: name, args, meta: _meta });
      await this.onCall?.(name, args);
      if (name === "sessions_mark_attended" && this.markThrows) throw new Error("socket hang up");
      const refused = budgetRefusal(_meta);
      if (refused) this.budgetRejections.push({ tool: name, budget: _meta?.budget, reason: refused });
      const data = refused ? { error: refused } : this.tool(name, args);
      result = {
        content: [{ type: "text", text: JSON.stringify(data) }],
        ...(this.structured ? { structuredContent: data } : {}),
        isError: "error" in data,
      };
    } else return Response.json({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown method" } });
    return Response.json({ jsonrpc: "2.0", id: msg.id, result });
  }) as typeof fetch;

  private tool(name: string, args: Row): Row {
    const error = (message: string) => ({ error: message });
    switch (name) {
      case "schema_describe":
        if (!args.resource) return this.failResourceList ? error("resource list unavailable") : { rows: Object.keys(this.schema).map((resource) => ({ resource, actions: [] })) };
        if (this.failDescribe.has(args.resource)) return error(`describe ${args.resource} timed out`);
        return this.schema[args.resource] ?? error(`Unknown resource ${args.resource}`);
      case "records_query": {
        if (args.resource === "users" && this.denyUsers) return error("Not authorized to list users");
        if ((args.fields ?? []).includes("lead_email")) return error("Unknown or hidden fields: lead_email");
        let rows = this.rows(args.resource).filter((r) => this.matches(r, args));
        const sort = args.sort ?? { field: "id", dir: "desc" };
        rows = [...rows].sort((a, b) => (String(read(a, sort.field)) < String(read(b, sort.field)) ? -1 : 1) * (sort.dir === "asc" ? 1 : -1));
        const page = args.page ?? 1;
        const pageSize = args.page_size ?? 25;
        const slice = rows.slice((page - 1) * pageSize, page * pageSize + 1);
        return { items: slice.slice(0, pageSize).map((r) => this.serialize(args.resource, r, args)), page, pageSize, hasMore: slice.length > pageSize };
      }
      case "records_get": {
        const row = this.rows(args.resource).find((r) => String(r.id) === String(args.id));
        return row ? { ...this.serialize(args.resource, row, args), attendee_count: 0 } : error("Record not found");
      }
      case "records_aggregate": {
        const field = args.group_by[0];
        const counts = new Map<string, { key: unknown; count: number }>();
        for (const r of this.rows(args.resource).filter((x) => this.matches(x, args))) {
          const key = read(r, field);
          const entry = counts.get(String(key)) ?? { key, count: 0 };
          entry.count++;
          counts.set(String(key), entry);
        }
        return { rows: [...counts.values()].map((e) => ({ [field]: e.key, count: e.count })) };
      }
      case "sessions_mark_attended": {
        if (this.markError) return error(this.markError);
        for (const id of args.attendee_ids) {
          const row = this.attendees.find((a) => String(a.id) === String(id));
          if (row) row.detail.status = "ATTENDED";
        }
        return { count: args.attendee_ids.length, message: "Marked attended" };
      }
      default:
        return error(`Unknown tool ${name}`);
    }
  }

  private rows(resource: string): Row[] {
    return ({ sessions: this.sessions, attendees: this.attendees, users: this.users } as Record<string, Row[]>)[resource] ?? [];
  }

  private matches(r: Row, args: Row): boolean {
    if ((args.scopes ?? []).includes("upcoming") && !(Date.parse(r.starts_at) > T0)) return false;
    return (args.filters ?? []).every((f: Row) => {
      const v = read(r, f.field);
      if (f.op === "eq") return String(v) === String(f.value);
      if (f.op === "in") return (f.value as unknown[]).map(String).includes(String(v));
      if (f.op === "ilike") return String(v).toLowerCase().includes(String(f.value).replace(/%/g, "").toLowerCase());
      return true;
    });
  }

  private serialize(resource: string, r: Row, args: Row): Row {
    const out: Row = {};
    const own = Object.keys(r).filter((k) => typeof r[k] !== "object");
    for (const k of args.fields ?? own) out[k] = r[k];
    for (const inc of args.includes ?? []) {
      if (resource === "sessions" && inc === "region") out.region = this.regions.find((x) => x.id === r.region_id);
      if (resource === "attendees" && inc === "detail") out.detail = r.detail;
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// The example App (Home: sessions + grouped attendee count; Roll call: record,
// roster, contacts lookup, confirmed batch "mark attended").
// ---------------------------------------------------------------------------

const ROLL = "pg_roll0001";
const C = { filters: "cmp_filters01", sessions: "cmp_sessions1", detail: "cmp_detail01", roster: "cmp_roster01", back: "cmp_back0001" } as const;
const Q = { sessions: "qry_sessions1", counts: "qry_counts01", session: "qry_session01", roster: "qry_roster01", users: "qry_users001" } as const;

const sessionsQuery = (home: string, pageSize = 25) => ({
  kind: "list" as const,
  pageId: home as `pg_${string}`,
  connection: "backend",
  resource: "sessions",
  scopes: ["upcoming"],
  filters: [
    { field: "region_id", op: "eq" as const, value: { input: C.filters as `cmp_${string}`, key: "region" } },
    { field: "lead_name", op: "ilike" as const, value: { input: C.filters as `cmp_${string}`, key: "lead" } },
  ],
  fields: ["id", "starts_at", "language", "lead_name"],
  includes: ["region"],
  sort: { field: "starts_at", dir: "asc" as const },
  pageSize,
});

function exampleOps(home: string): StudioOp[] {
  return [
    { op: "setApp", name: "Sessions" },
    { op: "addPage", pageId: ROLL, name: "Roll call", params: { sessionId: { type: "id" } }, returnTo: home as `pg_${string}` },
    {
      op: "addComponent",
      pageId: home as `pg_${string}`,
      componentId: C.filters,
      component: {
        type: "filters",
        fields: [
          { key: "region", label: "Region", input: "select", options: [{ label: "North", value: 1 }, { label: "South", value: 2 }] },
          { key: "lead", label: "Lead", input: "text" },
        ],
      },
    },
    { op: "upsertQuery", queryId: Q.sessions, query: sessionsQuery(home) },
    {
      op: "upsertQuery",
      queryId: Q.counts,
      query: {
        kind: "aggregate",
        pageId: home as `pg_${string}`,
        connection: "backend",
        resource: "attendees",
        via: { parent: Q.sessions, parentField: "id", field: "session_id" },
        filters: [{ field: "detail.status", op: "in", value: { const: ["SCHEDULED", "ATTENDED"] } }],
        metrics: ["count"],
      },
    },
    {
      op: "addComponent",
      pageId: home as `pg_${string}`,
      componentId: C.sessions,
      component: {
        type: "table",
        title: "Upcoming sessions",
        query: Q.sessions,
        columns: [
          { label: "Starts", field: "starts_at", format: "datetime", sortable: true },
          { label: "Region", field: "region.name" },
          { label: "Lead", field: "lead_name" },
          { label: "Attendees", field: "count", from: Q.counts, format: "number" },
        ],
        rowLink: { kind: "page", pageId: ROLL, params: { sessionId: { row: "id" } } },
      },
    },
    {
      op: "upsertQuery",
      queryId: Q.session,
      query: { kind: "get", pageId: ROLL, connection: "backend", resource: "sessions", id: { param: "sessionId" }, includes: ["region"] },
    },
    { op: "addComponent", pageId: ROLL, componentId: C.detail, component: { type: "detail", query: Q.session, titleField: "starts_at", fields: [{ label: "Region", field: "region.name" }] } },
    {
      op: "upsertQuery",
      queryId: Q.roster,
      query: {
        kind: "list",
        pageId: ROLL,
        connection: "backend",
        resource: "attendees",
        filters: [{ field: "session_id", op: "eq", value: { param: "sessionId" } }],
        fields: ["id", "user_id"],
        includes: ["detail"],
        sort: { field: "id", dir: "asc" },
        pageSize: 100,
      },
    },
    {
      op: "upsertQuery",
      queryId: Q.users,
      query: { kind: "lookup", pageId: ROLL, connection: "backend", resource: "users", via: { parent: Q.roster, parentField: "user_id", field: "id" }, fields: ["name", "email", "phone_number"] },
    },
    {
      op: "addComponent",
      pageId: ROLL,
      componentId: C.roster,
      component: {
        type: "table",
        query: Q.roster,
        columns: [
          { label: "Name", field: "name", from: Q.users },
          { label: "Email", field: "email", from: Q.users, link: { kind: "mailto" } },
          { label: "Status", field: "detail.status", format: "badge" },
        ],
        selection: { when: [{ field: "detail.status", op: "eq", value: "SCHEDULED" }] },
        batchAction: {
          label: "Mark attended",
          connection: "backend",
          tool: "sessions_mark_attended",
          input: { id: { param: "sessionId" }, attendee_ids: { selection: true } },
          record: Q.session,
          window: { field: "starts_at", fromMinutes: -30 },
          confirm: { title: "Mark {count} attended?", message: "Session starting {record.starts_at}." },
        },
      },
    },
    { op: "addComponent", pageId: ROLL, componentId: C.back, component: { type: "link", label: "All sessions", link: { kind: "page", pageId: home as `pg_${string}` } } },
  ];
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  let failure: unknown;
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch (e) {
      failure ??= e;
    }
  }
  if (failure) throw failure;
});

async function setup(opts: { dataDir?: string; register?: boolean } = {}) {
  const backend = new FakeBackend();
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), "helmd-studio-"));
  if (!opts.dataDir) cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const clock = { now: T0 };
  const t = await startDaemon({ fetch: backend.fetch, config: { dataDir }, coreOptions: { clock: () => new Date(clock.now) } });
  // Every call Helm sends must pass the backend's budget check (runs after stop).
  cleanups.push(() => expect(backend.budgetRejections).toEqual([]));
  cleanups.push(() => t.stop());
  if (opts.register !== false) await register(t, "backend");
  return { t, backend, dataDir, clock };
}

const register = (t: TestDaemon, id: string, extra: Record<string, unknown> = {}) =>
  t.rpc("mcp.servers.register", { id, transport: "http", url: `https://mcp.test/${id}`, oauth: { enabled: false }, ...extra });

async function rpcError(t: TestDaemon, method: string, params: unknown) {
  const { body } = await t.rpcRaw(method, params);
  expect(body.ok).toBe(false);
  return body.error as { code: string; message: string };
}

/** Create the example App and save it as draft revision 1. */
async function createExample(t: TestDaemon, name = "Sessions") {
  const created = await t.rpc("studio.create", { name });
  const home = created.draft.homePageId as string;
  const saved = await t.rpc("studio.save", { appId: created.draft.id, baseRevision: 0, ops: exampleOps(home) });
  expect(saved.ok).toBe(true);
  return { appId: created.draft.id as string, home, draft: saved.draft };
}

async function publishExample(t: TestDaemon) {
  const app = await createExample(t);
  const published = await t.rpc("studio.publish", { appId: app.appId, revision: 1 });
  expect(published).toMatchObject({ ok: true, published: { revision: 1 } });
  return app;
}

/** `_meta.budget.remainingCalls` per call, in call order; the `_meta.helm` alias must carry the same value. */
const remainingCalls = (calls: FakeBackend["calls"]): number[] => calls.map((c) => {
  expect(c.meta?.helm?.remainingCalls).toBe(c.meta?.budget?.remainingCalls);
  return c.meta?.budget?.remainingCalls;
});

const filesUnder = (dir: string): string[] =>
  !existsSync(dir) ? [] : readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("studio drafts, history and persistence", () => {
  test("several Apps persist across a daemon restart; editing makes zero MCP calls", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "helmd-studio-reopen-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const first = await setup({ dataDir });
    const a = await createExample(first.t, "Sessions");
    const b = await first.t.rpc("studio.create", { name: "Second", description: "Another one" });
    const renamed = await first.t.rpc("studio.save", { appId: a.appId, baseRevision: 1, ops: [{ op: "setApp", name: "Orientations" }] });
    expect(renamed).toMatchObject({ ok: true, summary: { draftRevision: 2, publishedRevision: null, hasUnpublishedChanges: true } });

    const list = await first.t.rpc("studio.list", {});
    expect(list.items.map((i: any) => i.name).sort()).toEqual(["Orientations", "Second"]);
    // A scripted edit session never reaches the backend.
    expect(first.backend.methods).toEqual([]);

    await first.t.stop();
    cleanups.pop();

    const second = await setup({ dataDir });
    const reopened = await second.t.rpc("studio.get", { appId: a.appId });
    expect(reopened.summary).toMatchObject({ name: "Orientations", draftRevision: 2, publishedRevision: null });
    expect(reopened.draft).toEqual({ ...renamed.draft });
    expect(reopened.published).toBeNull();
    expect((await second.t.rpc("studio.get", { appId: b.draft.id })).summary).toMatchObject({ name: "Second", description: "Another one", draftRevision: 0 });
    const history = await second.t.rpc("studio.history", { appId: a.appId });
    expect(history.items.map((h: any) => [h.kind, h.revision])).toEqual([["save", 2], ["save", 1], ["create", 0]]);
    expect(history.items[0].summary).toBe('Rename App to "Orientations"');

    // Pod-local layout, outside the Git automation workspace.
    expect(existsSync(join(dataDir, "studio", "apps", a.appId, "record.json"))).toBe(true);
    expect(existsSync(join(dataDir, "studio", "apps", a.appId, "revisions", "1.json"))).toBe(true);
    expect(filesUnder(join(dataDir, "workspace")).filter((f) => f.includes("app_"))).toEqual([]);
    expect(filesUnder(join(dataDir, "studio")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  test("stale saves are rejected with the current draft; op failures and invalid results are refused", async () => {
    const { t } = await setup();
    const { appId, home } = await createExample(t);
    const winA = await t.rpc("studio.save", { appId, baseRevision: 1, ops: [{ op: "setApp", name: "From window A" }] });
    expect(winA.ok).toBe(true);
    const winB = await t.rpc("studio.save", { appId, baseRevision: 1, ops: [{ op: "setApp", name: "From window B" }] });
    expect(winB).toMatchObject({ ok: false, reason: "stale_revision", draft: { revision: 2, name: "From window A" } });

    const opFailed = await t.rpc("studio.save", { appId, baseRevision: 2, ops: [{ op: "removePage", pageId: home }] });
    expect(opFailed).toMatchObject({ ok: false, reason: "op_failed", opIndex: 0 });
    const invalid = await t.rpc("studio.save", {
      appId,
      baseRevision: 2,
      ops: [{ op: "upsertQuery", queryId: "qry_bad00001", query: { kind: "get", pageId: home, connection: "backend", resource: "sessions", id: { param: "nope" } } }],
    });
    expect(invalid).toMatchObject({ ok: false, reason: "invalid" });
    expect(invalid.issues.some((i: any) => i.code === "dangling_param")).toBe(true);
    expect((await t.rpc("studio.get", { appId })).summary.draftRevision).toBe(2);

    // Unknown keys never reach the document.
    expect((await rpcError(t, "studio.save", { appId, baseRevision: 2, ops: [{ op: "setApp", name: "x", script: "alert(1)" }] })).code).toBe("bad_request");
    expect((await rpcError(t, "studio.get", { appId: "app_missing00" })).code).toBe("not_found");
    // studio.suggest resolves the saved draft first (the assistant itself is tested with its module).
    const suggest = await rpcError(t, "studio.suggest", { appId: "app_missing00", baseRevision: 0, anchor: { kind: "app" }, prompt: "add a table" });
    expect(suggest.code).toBe("not_found");
  });

  test("restore is undo: an earlier revision becomes a new draft revision; stale restores are rejected", async () => {
    const { t } = await setup();
    const { appId } = await createExample(t);
    await t.rpc("studio.save", { appId, baseRevision: 1, ops: [{ op: "removeComponent", componentId: C.roster }] });
    const removed = (await t.rpc("studio.get", { appId })).draft;
    expect(removed.components[C.roster]).toBeUndefined();
    expect(removed.queries[Q.users]).toBeUndefined();

    const stale = await t.rpc("studio.restore", { appId, revision: 1, baseRevision: 1 });
    expect(stale).toMatchObject({ ok: false, reason: "stale_revision", draft: { revision: 2 } });
    const restored = await t.rpc("studio.restore", { appId, revision: 1, baseRevision: 2 });
    expect(restored).toMatchObject({ ok: true, draft: { revision: 3 } });
    expect(restored.draft.components[C.roster]).toBeDefined();
    expect(restored.draft.queries[Q.users]).toBeDefined();
    const history = await t.rpc("studio.history", { appId, limit: 2 });
    expect(history.items).toHaveLength(2);
    expect(history.items[0]).toMatchObject({ kind: "restore", revision: 3, restoredFrom: 1 });
    expect((await rpcError(t, "studio.restore", { appId, revision: 99, baseRevision: 3 })).code).toBe("not_found");
  });

  test("delete removes the App, its snapshots and published copy", async () => {
    const { t, dataDir } = await setup();
    const { appId } = await publishExample(t);
    expect(await t.rpc("studio.delete", { appId })).toEqual({ deleted: true });
    expect(await t.rpc("studio.delete", { appId })).toEqual({ deleted: false });
    expect((await t.rpc("studio.list", {})).items).toEqual([]);
    expect(existsSync(join(dataDir, "studio", "apps", appId))).toBe(false);
    expect((await rpcError(t, "studio.live.page", { appId, pageId: ROLL, params: { sessionId: 1 } })).code).toBe("not_found");
  });
});

describe("studio.metadata", () => {
  test("refresh:false answers from cache only; refresh:true reads tools/list and schema_describe, never records", async () => {
    const { t, backend } = await setup();
    expect(await t.rpc("studio.metadata", { connection: "backend" })).toEqual({ metadata: null, resourceNames: [] });
    expect(backend.methods).toEqual([]);

    const fresh = await t.rpc("studio.metadata", { connection: "backend", resources: ["sessions", "attendees"], refresh: true });
    expect(fresh.error).toBeUndefined();
    expect(backend.methods.filter((m) => m.method === "tools/list")).toHaveLength(1);
    expect(backend.calls.every((c) => c.tool === "schema_describe")).toBe(true);
    expect(backend.calls.map((c) => c.args.resource ?? "*").sort()).toEqual(["*", "attendee_details", "attendees", "regions", "sessions"]);
    expect(fresh.resourceNames).toEqual(["attendee_details", "attendees", "regions", "sessions", "users"]);
    const sessions = fresh.metadata.resources.find((r: any) => r.resource === "sessions");
    expect(sessions).toEqual({
      resource: "sessions",
      columns: SCHEMA.sessions!.columns,
      includes: [{ name: "region", resource: "regions" }],
      scopes: ["upcoming"],
      extraFields: ["attendee_count"],
    });
    expect(JSON.stringify(fresh.metadata)).not.toContain("secret-ish");
    const mark = fresh.metadata.tools.find((tool: any) => tool.name === "sessions_mark_attended");
    expect(mark).toMatchObject({ arrayMaxItems: { attendee_ids: 100 }, readOnlyHint: false });
    expect(mark.inputSchemaHash).toMatch(/^[0-9a-f]{32}$/);

    const before = backend.methods.length;
    const cached = await t.rpc("studio.metadata", { connection: "backend", refresh: false });
    expect(cached.metadata).toEqual(fresh.metadata);
    expect(backend.methods.length).toBe(before);
  });

  test("tolerates text-only replies and reports connection problems without throwing", async () => {
    const { t, backend } = await setup();
    backend.structured = false;
    const fresh = await t.rpc("studio.metadata", { connection: "backend", resources: ["users"], refresh: true });
    expect(fresh.metadata.resources.map((r: any) => r.resource)).toEqual(["users"]);
    const unknown = await t.rpc("studio.metadata", { connection: "nowhere", refresh: true });
    expect(unknown).toMatchObject({ metadata: null, error: expect.stringContaining("nowhere") });
    const missingResource = await t.rpc("studio.metadata", { connection: "backend", resources: ["ghosts"], refresh: true });
    expect(missingResource.error).toBeUndefined(); // not listed → not described
    expect(missingResource.metadata.resources.map((r: any) => r.resource)).toEqual(["users"]);
  });
});

describe("studio.publish", () => {
  test("publishes with fresh metadata; editing the draft leaves Live on the published copy", async () => {
    const { t, backend } = await setup();
    const { appId } = await createExample(t);
    const published = await t.rpc("studio.publish", { appId, revision: 1 });
    expect(published).toMatchObject({ ok: true, summary: { publishedRevision: 1, hasUnpublishedChanges: false }, disconnectedPageIds: [] });
    expect(backend.methods.some((m) => m.method === "tools/list")).toBe(true);
    expect(backend.recordCalls()).toEqual([]);
    expect(backend.toolCalls("sessions_mark_attended")).toEqual([]);

    await t.rpc("studio.save", { appId, baseRevision: 1, ops: [{ op: "setApp", name: "Edited" }] });
    const got = await t.rpc("studio.get", { appId });
    expect(got.summary).toMatchObject({ draftRevision: 2, publishedRevision: 1, hasUnpublishedChanges: true });
    expect(got.published.name).toBe("Sessions");
    const live = await t.rpc("studio.live.page", { appId, pageId: got.draft.homePageId });
    expect(live.revision).toBe(1);

    const history = await t.rpc("studio.history", { appId });
    expect(history.items.map((h: any) => h.kind)).toEqual(["save", "publish", "save", "create"]);
  });

  test("a stale revision, a save during metadata refresh, missing permissions and bad action args all block", async () => {
    const { t, backend } = await setup();
    const { appId } = await createExample(t);
    expect(await t.rpc("studio.publish", { appId, revision: 0 })).toMatchObject({ ok: false, reason: "stale_revision", currentRevision: 1 });

    // Another window saves while publish is reading metadata.
    backend.onCall = (tool, args) => {
      if (tool === "schema_describe" && args.resource === "sessions") {
        backend.onCall = undefined;
        const saved = t.daemon.studio.save({ appId: appId as `app_${string}`, baseRevision: 1, ops: [{ op: "setApp", name: "Raced" }] });
        expect(saved.ok).toBe(true);
      }
    };
    expect(await t.rpc("studio.publish", { appId, revision: 1 })).toMatchObject({ ok: false, reason: "stale_revision", currentRevision: 2 });
    expect((await t.rpc("studio.get", { appId })).published).toBeNull();

    // A viewer without the write tool cannot publish an App that needs it.
    backend.writeTool = false;
    const blocked = await t.rpc("studio.publish", { appId, revision: 2 });
    expect(blocked).toMatchObject({ ok: false, reason: "blocked" });
    expect(blocked.issues.some((i: any) => i.code === "tool_unavailable" && i.componentId === C.roster)).toBe(true);

    // Action args the tool's schema does not accept.
    backend.writeTool = true;
    const draft = (await t.rpc("studio.get", { appId })).draft;
    const roster = draft.components[C.roster];
    const badArgs = { ...roster, batchAction: { ...roster.batchAction, input: { session: { param: "sessionId" }, attendee_ids: { selection: true } } } };
    await t.rpc("studio.save", { appId, baseRevision: 2, ops: [{ op: "updateComponent", componentId: C.roster, component: badArgs }] });
    const blockedArgs = await t.rpc("studio.publish", { appId, revision: 3 });
    expect(blockedArgs.ok).toBe(false);
    expect(blockedArgs.issues.map((i: any) => i.code)).toEqual(expect.arrayContaining(["unknown_argument", "missing_argument"]));

    // A field the connection does not list blocks publish (drafts may keep it).
    const hidden = await t.rpc("studio.save", {
      appId, baseRevision: 3, ops: [
        { op: "updateComponent", componentId: C.roster, component: roster },
        { op: "upsertQuery", queryId: Q.sessions, query: { ...sessionsQuery(draft.homePageId), fields: ["id", "starts_at", "language", "lead_name", "lead_email"] } },
      ],
    });
    expect(hidden.ok).toBe(true);
    const blockedField = await t.rpc("studio.publish", { appId, revision: 4 });
    expect(blockedField.issues.some((i: any) => i.code === "unknown_field" && i.message.includes("lead_email"))).toBe(true);
    expect((await t.rpc("studio.get", { appId })).published).toBeNull();
  });
});

describe("studio.publish needs fresh discovery", () => {
  const blockers = (result: any) => (result.issues ?? []).filter((i: any) => i.severity !== "warning");

  test("a removed, disabled or down connection blocks even with warm cached metadata; fixing it publishes", async () => {
    const { t, backend } = await setup();
    const { appId } = await publishExample(t); // the cache now holds every field the App needs
    await t.rpc("studio.save", { appId, baseRevision: 1, ops: [{ op: "setApp", name: "Next" }] });

    await t.rpc("mcp.servers.remove", { id: "backend" });
    const removed = await t.rpc("studio.publish", { appId, revision: 2 });
    expect(removed).toMatchObject({ ok: false, reason: "blocked" });
    expect(blockers(removed)).toEqual([
      expect.objectContaining({ severity: "blocker", code: "metadata_unavailable", message: expect.stringContaining('No MCP connection "backend" is registered'), queryId: Q.sessions }),
    ]);

    await register(t, "backend", { enabled: false });
    const disabled = await t.rpc("studio.publish", { appId, revision: 2 });
    expect(disabled).toMatchObject({ ok: false, reason: "blocked" });
    expect(blockers(disabled).map((i: any) => i.message)).toEqual([expect.stringContaining('"backend" is disabled')]);

    await register(t, "backend");
    backend.down.add("backend");
    const down = await t.rpc("studio.publish", { appId, revision: 2 });
    expect(down).toMatchObject({ ok: false, reason: "blocked" });
    expect(blockers(down)).toEqual([expect.objectContaining({ code: "metadata_unavailable", message: expect.stringContaining('Could not check "backend"') })]);
    expect((await t.rpc("studio.get", { appId })).summary.publishedRevision).toBe(1);

    backend.down.clear();
    const recovered = await t.rpc("studio.publish", { appId, revision: 2 });
    expect(recovered).toMatchObject({ ok: true, summary: { publishedRevision: 2 } });
    expect(recovered.issues).toEqual([]);
  });

  test("a failed describe of a queried resource or a required include target blocks; optional discovery only warns", async () => {
    const { t, backend } = await setup();
    const { appId } = await publishExample(t);
    let revision = 1;
    const next = async () => {
      revision = (await t.rpc("studio.save", { appId, baseRevision: revision, ops: [{ op: "setApp", name: `Rev ${revision + 1}` }] })).draft.revision;
      return t.rpc("studio.publish", { appId, revision });
    };

    backend.failDescribe.add("sessions");
    const queried = await next();
    expect(queried).toMatchObject({ ok: false, reason: "blocked" });
    expect(blockers(queried)).toEqual([
      expect.objectContaining({ code: "metadata_unavailable", message: 'Could not read the fields of sessions on "backend": describe sessions timed out', queryId: Q.sessions }),
    ]);

    // `detail.status` filters (counts) and the roster's `detail` include read through attendee_details.
    backend.failDescribe = new Set(["attendee_details"]);
    const target = await next();
    expect(target).toMatchObject({ ok: false, reason: "blocked" });
    expect(blockers(target)).toEqual([
      expect.objectContaining({ message: 'Could not read the fields of attendee_details (through attendees.detail) on "backend": describe attendee_details timed out', queryId: Q.counts }),
    ]);
    // The sessions query loads the `region` include, so regions is required too.
    backend.failDescribe = new Set(["regions"]);
    expect(blockers(await next()).map((i: any) => i.message)).toEqual([expect.stringContaining("regions (through sessions.region)")]);

    // Optional: the resource list, and an include target nothing in the App reads through.
    backend.failDescribe = new Set(["teams"]);
    backend.failResourceList = true;
    backend.schema = { ...SCHEMA, users: { ...SCHEMA.users, includes: [{ name: "team", resource: "teams" }] }, teams: { resource: "teams", columns: [{ name: "id" }] } };
    const optional = await next();
    expect(optional).toMatchObject({ ok: true, summary: { publishedRevision: revision } });
    expect(optional.issues).toEqual([expect.objectContaining({ severity: "warning", code: "metadata_unavailable", message: expect.stringMatching(/resource list.*teams: describe teams timed out/) })]);

    backend.failDescribe.clear();
    backend.failResourceList = false;
    const clean = await next();
    expect(clean).toMatchObject({ ok: true, issues: [] });
  });

  test("the Orientations starter binds only to a compatible server after checking fresh metadata", async () => {
    const { t, backend } = await setup();
    const templateText = readFileSync(join(import.meta.dir, "../../../../apps/desktop/src/views/studio/templates/orientations.app.json"), "utf8");
    const fixtures = JSON.parse(readFileSync(join(import.meta.dir, "../../../../apps/desktop/src/views/studio/templates/orientations.fixtures.json"), "utf8"));
    const template = JSON.parse(templateText);

    // A registered server that lacks the required resources is not a match.
    t.daemon.studio.store.create(template);
    const sample = await t.rpc("studio.publish", { appId: template.id, revision: 0 });
    expect(sample).toMatchObject({ ok: false, reason: "blocked" });
    expect(blockers(sample)).toEqual([expect.objectContaining({ code: "sample_connection", message: expect.stringContaining("No compatible MCP server") })]);
    expect(backend.recordCalls()).toEqual([]);

    // Bound to the real connection, with a schema shaped like the fixtures (columns, includes, scopes, enums).
    const bound = JSON.parse(templateText.replaceAll('"connection": "sample-data"', '"connection": "backend"').replaceAll(template.id, "app_orientlive"));
    t.daemon.studio.store.create(bound);
    const schema: Record<string, Row> = {};
    for (const [resource, res] of Object.entries<Row>(fixtures.resources)) {
      const columns = [...new Set((res.rows as Row[]).flatMap((r) => Object.keys(r)))].map((name) => ({ name, type: "" }));
      schema[resource] = {
        resource,
        columns,
        enums: res.enums ?? {},
        includes: Object.entries<Row>(res.includes ?? {}).map(([name, rel]) => ({ name, resource: rel.resource })),
        scopes: Object.keys(res.scopes ?? {}),
        extraFields: res.extraFields ?? [],
      };
    }
    const action = Object.values<Row>(bound.components).find((c) => c.batchAction)!.batchAction;
    backend.schema = schema;
    backend.extraTools = [{
      name: action.tool,
      inputSchema: { type: "object", properties: { id: { type: ["integer", "string"] }, scrubber_ids: { type: "array", maxItems: 100 } }, required: ["id", "scrubber_ids"] },
    }];

    // `applicant_detail.application_status` filters reach scrubber_applicant_details: its describe is required.
    backend.failDescribe.add("scrubber_applicant_details");
    const failed = await t.rpc("studio.publish", { appId: "app_orientlive", revision: 0 });
    expect(failed).toMatchObject({ ok: false, reason: "blocked" });
    expect(blockers(failed)).toEqual([
      expect.objectContaining({ message: expect.stringContaining("scrubber_applicant_details (through scrubbers.applicant_detail)"), queryId: "qry_scheduled" }),
    ]);

    // Fresh metadata that dropped the association's column blocks with a field-level issue.
    backend.failDescribe.clear();
    const details = schema.scrubber_applicant_details!;
    backend.schema = { ...schema, scrubber_applicant_details: { ...details, columns: details.columns.filter((c: Row) => c.name !== "application_status") } };
    const drifted = await t.rpc("studio.publish", { appId: "app_orientlive", revision: 0 });
    expect(drifted).toMatchObject({ ok: false, reason: "blocked" });
    expect(blockers(drifted).some((i: any) => i.code === "unknown_field" && i.message.includes("applicant_detail.application_status"))).toBe(true);

    backend.schema = schema;
    backend.calls = [];
    const ok = await t.rpc("studio.publish", { appId: "app_orientlive", revision: 0 });
    expect(ok).toMatchObject({ ok: true, summary: { publishedRevision: 0 } });
    expect(blockers(ok)).toEqual([]);
    const described = backend.calls.map((c) => c.args.resource).filter(Boolean).sort();
    expect(described).toEqual(expect.arrayContaining(["regions", "scrubber_applicant_details", "scrubber_orientation_sessions", "scrubbers", "users"]));

    const published = await t.rpc("studio.publish", { appId: template.id, revision: 0 });
    expect(published).toMatchObject({ ok: true, summary: { publishedRevision: 1, draftRevision: 1 } });
    expect(appConnections(published.published)).toEqual(["backend"]);
    expect(appConnections(t.daemon.studio.draft(template.id))).toEqual(["backend"]);

    const appId = "app_orientask";
    t.daemon.studio.store.create({ ...template, id: appId });
    await register(t, "other");
    const ambiguous = await t.rpc("studio.publish", { appId, revision: 0 });
    expect(ambiguous).toMatchObject({ ok: false, reason: "blocked", message: expect.stringContaining("Several MCP servers") });
    expect(appConnections(t.daemon.studio.draft(appId))).toEqual(["sample-data"]);
    const direct = "app_orientdirect";
    t.daemon.studio.store.create({ ...template, id: direct });
    await t.rpc("studio.ask", { appId: direct, baseRevision: 0, prompt: "Use backend", anchor: { kind: "app" } });
    await until(() => t.daemon.studio.jobs.chat({ appId: direct }).items[0]?.status === "applied");
    expect(appConnections(t.daemon.studio.draft(direct))).toEqual(["backend"]);
    expect(t.daemon.studio.draft(direct).revision).toBe(1);
    expect(t.daemon.studio.get(direct).published).toBeNull();
    expect(t.llm.requests).toHaveLength(0);
    const anchor = { kind: "page", pageId: template.homePageId };
    const ask = (prompt: string) => t.rpc("studio.ask", { appId, baseRevision: 0, anchor, prompt });
    await ask("Connect the data and rename this page Sessions");
    await until(() => t.daemon.studio.jobs.chat({ appId }).items[0]?.status === "failed");
    expect(t.llm.requests).toEqual([]);
    t.llm.setScript([{ text: JSON.stringify({ summary: "Renamed this page.", ops: [{ op: "updatePage", pageId: template.homePageId, name: "Sessions" }] }) }]);
    await ask("Use other");
    await until(() => t.daemon.studio.jobs.chat({ appId }).items[1]?.status === "applied");
    const edited = await t.rpc("studio.get", { appId });
    expect(appConnections(edited.draft)).toEqual(["other"]);
    expect(edited.draft.pages[template.homePageId].name).toBe("Sessions");
    expect(edited.published).toBeNull();
    // Design-only requests stay offline with two equally compatible servers.
    const offline = "app_offline";
    t.daemon.studio.store.create({ ...template, id: offline });
    const count = backend.methods.length;
    await t.rpc("studio.ask", { appId: offline, baseRevision: 0, anchor, prompt: "Rename this page Sessions" });
    await until(() => t.daemon.studio.jobs.chat({ appId: offline }).items[0]?.status === "applied");
    expect(appConnections(t.daemon.studio.draft(offline))).toEqual(["sample-data"]);
    expect(backend.methods.length).toBe(count);
    expect(backend.calls.every((c) => c.tool === "schema_describe")).toBe(true);
    expect(backend.recordCalls()).toEqual([]);
  });
});

describe("studio.live.page", () => {
  test("populated Home makes exactly two batched calls at page sizes 10, 25 and 100; empty Home makes one", async () => {
    const { t, backend } = await setup();
    const { appId, home } = await createExample(t);
    let revision = 1;
    for (const pageSize of [10, 25, 100]) {
      const saved = await t.rpc("studio.save", { appId, baseRevision: revision, ops: [{ op: "upsertQuery", queryId: Q.sessions, query: sessionsQuery(home, pageSize) }] });
      revision = saved.draft.revision;
      expect((await t.rpc("studio.publish", { appId, revision })).ok).toBe(true);
      backend.calls = [];
      const live = await t.rpc("studio.live.page", { appId, pageId: home });
      expect(live.calls).toBe(2);
      expect(backend.calls.map((c) => c.tool)).toEqual(["records_query", "records_aggregate"]);
      expect(backend.calls[0]!.args).toMatchObject({ resource: "sessions", scopes: ["upcoming"], page: 1, page_size: pageSize, sort: { field: "starts_at", dir: "asc" } });
      expect(backend.calls[1]!.args).toMatchObject({ group_by: ["session_id"], metrics: ["count"], filters: [{ field: "detail.status", op: "in" }, { field: "session_id", op: "in", value: [1, 2, 3] }] });
      expect(backend.calls[0]!.meta).toMatchObject({ budget: { maxRows: pageSize, remainingCalls: 2 }, trace: { appId, pageId: home, revision } });
      // remainingCalls counts the call it rides on: the 2-call page sends 2 then 1, never 0.
      expect(remainingCalls(backend.calls)).toEqual([2, 1]);
      expect(live.results[Q.sessions]).toMatchObject({ status: "ok", page: 1, pageSize, hasMore: false });
      expect(live.results[Q.sessions].rows.map((r: any) => r.id)).toEqual([1, 2, 3]);
      expect(live.results[Q.counts].rows).toEqual(expect.arrayContaining([{ session_id: 1, count: 3 }, { session_id: 2, count: 1 }]));
    }

    backend.calls = [];
    const empty = await t.rpc("studio.live.page", { appId, pageId: home, state: { inputs: { [C.filters]: { region: 999 } } } });
    expect(empty.calls).toBe(1);
    expect(backend.calls).toHaveLength(1);
    // Two planned calls; the skipped aggregate's slot is still unspent.
    expect(remainingCalls(backend.calls)).toEqual([2]);
    expect(backend.calls[0]!.args.filters).toEqual([{ field: "region_id", op: "eq", value: 999 }]);
    expect(empty.results[Q.counts]).toEqual({ status: "skipped", reason: "no_parent_rows" });
  });

  test("a 1-call page sends remainingCalls 1 (the backend refuses 0)", async () => {
    const { t, backend } = await setup();
    const created = await t.rpc("studio.create", { name: "One call" });
    const home = created.draft.homePageId as string;
    const saved = await t.rpc("studio.save", {
      appId: created.draft.id,
      baseRevision: 0,
      ops: [
        { op: "upsertQuery", queryId: Q.sessions, query: { ...sessionsQuery(home, 10), filters: [] } },
        { op: "addComponent", pageId: home, componentId: C.sessions, component: { type: "table", query: Q.sessions, columns: [{ label: "Lead", field: "lead_name" }] } },
      ],
    });
    expect(saved.ok).toBe(true);
    expect((await t.rpc("studio.publish", { appId: created.draft.id, revision: 1 })).ok).toBe(true);
    backend.calls = [];
    const live = await t.rpc("studio.live.page", { appId: created.draft.id, pageId: home });
    expect(live.calls).toBe(1);
    expect(live.results[Q.sessions]).toMatchObject({ status: "ok" });
    expect(remainingCalls(backend.calls)).toEqual([1]);
  });

  test("one-based paging follows hasMore; sorts apply only to sortable own columns", async () => {
    const { t, backend } = await setup();
    const { appId, home } = await createExample(t);
    await t.rpc("studio.save", { appId, baseRevision: 1, ops: [{ op: "upsertQuery", queryId: Q.sessions, query: sessionsQuery(home, 2) }] });
    await t.rpc("studio.publish", { appId, revision: 2 });
    const first = await t.rpc("studio.live.page", { appId, pageId: home });
    expect(first.results[Q.sessions]).toMatchObject({ page: 1, pageSize: 2, hasMore: true });
    const second = await t.rpc("studio.live.page", { appId, pageId: home, state: { pages: { [Q.sessions]: 2 } } });
    expect(second.results[Q.sessions]).toMatchObject({ page: 2, hasMore: false });
    expect(second.results[Q.sessions].rows.map((r: any) => r.id)).toEqual([3]);

    backend.calls = [];
    await t.rpc("studio.live.page", { appId, pageId: home, state: { sorts: { [Q.sessions]: { field: "starts_at", dir: "desc" } } } });
    expect(backend.calls[0]!.args.sort).toEqual({ field: "starts_at", dir: "desc" });
    backend.calls = [];
    await t.rpc("studio.live.page", { appId, pageId: home, state: { sorts: { [Q.sessions]: { field: "lead_name", dir: "desc" } } } });
    expect(backend.calls[0]!.args.sort).toEqual({ field: "starts_at", dir: "asc" });
  });

  test("Roll call: three calls, denied contacts degrade gracefully, action gated by tool and time window", async () => {
    const { t, backend, clock } = await setup();
    const { appId } = await publishExample(t);
    backend.calls = [];
    const live = await t.rpc("studio.live.page", { appId, pageId: ROLL, params: { sessionId: "1" } });
    expect(live.calls).toBe(3);
    expect(backend.calls.map((c) => c.tool).sort()).toEqual(["records_get", "records_query", "records_query"]);
    // Three planned calls: 3 and 2 for the parallel first stage, 1 for the joined lookup; nothing extra.
    expect(remainingCalls(backend.calls).sort()).toEqual([1, 2, 3]);
    const lookup = backend.calls.find((c) => c.args.resource === "users")!;
    expect(lookup.meta?.budget?.remainingCalls).toBe(1);
    expect(lookup.args).toMatchObject({ filters: [{ field: "id", op: "in", value: [101, 102, 103, 104] }], page: 1, page_size: 4 });
    expect(live.results[Q.users].rows).toHaveLength(4);
    expect(live.actions[C.roster]).toEqual({ available: true, maxSelected: 100 });
    expect(live.now).toBe(new Date(T0).toISOString());

    backend.denyUsers = true;
    const denied = await t.rpc("studio.live.page", { appId, pageId: ROLL, params: { sessionId: 1 } });
    expect(denied.results[Q.users]).toEqual({ status: "error", message: "Not authorized to list users" });
    expect(denied.results[Q.roster]).toMatchObject({ status: "ok" });
    expect(denied.results[Q.roster].rows).toHaveLength(4);

    // Session 2 starts in two hours: the 30-minute window is closed.
    const later = await t.rpc("studio.live.page", { appId, pageId: ROLL, params: { sessionId: 2 } });
    expect(later.actions[C.roster]).toMatchObject({ available: false, reason: "window_closed" });
    clock.now = T0 + 100 * 60_000;
    const opened = await t.rpc("studio.live.page", { appId, pageId: ROLL, params: { sessionId: 2 } });
    expect(opened.actions[C.roster]).toMatchObject({ available: true });

    // Without the write tool in the viewer's tools/list, the action is not offered.
    backend.writeTool = false;
    await register(t, "backend"); // drops the cached tools/list
    const readOnly = await t.rpc("studio.live.page", { appId, pageId: ROLL, params: { sessionId: 1 } });
    expect(readOnly.actions[C.roster]).toMatchObject({ available: false, reason: "tool_missing" });
    expect(readOnly.results[Q.roster]).toMatchObject({ status: "ok" });

    expect((await rpcError(t, "studio.live.page", { appId, pageId: ROLL })).code).toBe("bad_request");
    expect((await rpcError(t, "studio.live.page", { appId, pageId: ROLL, params: { sessionId: 1, extra: 2 } })).code).toBe("bad_request");
  });

  test("hidden fields, sign-in and missing connections are reported per query", async () => {
    const { t, backend } = await setup();
    const { appId, home } = await publishExample(t);

    backend.unauthorized.add("backend");
    await register(t, "backend");
    const signIn = await t.rpc("studio.live.page", { appId, pageId: home });
    expect(signIn.calls).toBe(0);
    expect(signIn.results[Q.sessions]).toMatchObject({ status: "unavailable", reason: "needs_sign_in" });

    backend.unauthorized.clear();
    await t.rpc("mcp.servers.remove", { id: "backend" });
    const missing = await t.rpc("studio.live.page", { appId, pageId: home });
    expect(missing.results[Q.sessions]).toMatchObject({ status: "unavailable", reason: "connection_missing" });
    expect(missing.results[Q.counts]).toMatchObject({ status: "unavailable", reason: "connection_missing" });
    expect(missing.actions).toEqual({});
    await register(t, "backend");

    // Server-side drift: a field the server now hides maps back to the field.
    const draft = (await t.rpc("studio.get", { appId })).draft;
    t.daemon.studio.store.commitDraft(appId as `app_${string}`, 1, {
      ...draft,
      revision: 2,
      queries: { ...draft.queries, [Q.sessions]: { ...draft.queries[Q.sessions], fields: ["id", "starts_at", "language", "lead_name", "lead_email"] } },
    }, { kind: "save" });
    t.daemon.studio.store.publish(appId as `app_${string}`, 2);
    const drift = await t.rpc("studio.live.page", { appId, pageId: home });
    expect(drift.results[Q.sessions]).toEqual({ status: "error", message: "Unknown or hidden fields: lead_email", fields: ["lead_email"] });
    expect(drift.results[Q.counts]).toEqual({ status: "skipped", reason: "parent_unavailable" });
    expect(drift.calls).toBe(1);
  });
});

describe("studio.live.action", () => {
  const act = (appId: string, extra: Record<string, unknown> = {}) => ({
    appId, pageId: ROLL, componentId: C.roster, revision: 1, params: { sessionId: 1 }, selectedIds: [11, 12], confirmed: true, ...extra,
  });

  test("a confirmed action sends exactly one call with arguments from the published App", async () => {
    const { t, backend } = await setup();
    const { appId } = await publishExample(t);
    backend.calls = [];
    const result = await t.rpc("studio.live.action", act(appId, { tool: "records_delete", args: { everything: true } }));
    expect(result).toEqual({ ok: true, count: 2, message: "Marked attended", result: { count: 2, message: "Marked attended" } });
    const writes = backend.toolCalls("sessions_mark_attended");
    expect(writes).toHaveLength(1);
    expect(writes[0]!.args).toEqual({ id: 1, attendee_ids: [11, 12] });
    // Budget: two gating reads (3 and 2, in parallel) then the confirmed write as the last call (1, never 0).
    expect(backend.calls).toHaveLength(3);
    expect(remainingCalls(backend.recordCalls()).sort()).toEqual([2, 3]);
    expect(remainingCalls(writes)).toEqual([1]);
    expect(writes[0]!.meta).toMatchObject({ budget: { maxRows: 2 }, trace: { appId, revision: 1 }, helm: { appId, budget: { maxRows: 2 } } });
    expect(backend.calls.filter((c) => c.tool === "records_delete")).toEqual([]);
    // Gating re-check: at most two batched reads, never one per selected row.
    expect(backend.recordCalls()).toHaveLength(2);
    const membership = backend.recordCalls().find((c) => c.args.resource === "attendees")!;
    expect(membership.args.filters).toEqual([{ field: "session_id", op: "eq", value: 1 }, { field: "id", op: "in", value: [11, 12] }]);
    expect(backend.attendees.filter((a) => a.detail.status === "ATTENDED").map((a) => a.id)).toEqual([11, 12, 13]);
  });

  test("confirmation, selection size, page/component and eligibility are enforced before any write", async () => {
    const { t, backend, clock } = await setup();
    const { appId, home } = await publishExample(t);
    backend.calls = [];
    expect((await rpcError(t, "studio.live.action", act(appId, { confirmed: false }))).code).toBe("bad_request");
    expect((await rpcError(t, "studio.live.action", act(appId, { selectedIds: [] }))).code).toBe("bad_request");
    const tooMany = Array.from({ length: 101 }, (_, i) => i + 1);
    expect((await rpcError(t, "studio.live.action", act(appId, { selectedIds: tooMany }))).code).toBe("bad_request");
    expect(await t.rpc("studio.live.action", act(appId, { pageId: home }))).toMatchObject({ ok: false, reason: "invalid" });
    expect(await t.rpc("studio.live.action", act(appId, { componentId: C.detail }))).toMatchObject({ ok: false, reason: "invalid" });
    expect(await t.rpc("studio.live.action", act(appId, { params: {} }))).toMatchObject({ ok: false, reason: "invalid" });
    expect(backend.calls).toEqual([]);

    // Ineligible (already attended) and foreign (other session) rows.
    expect(await t.rpc("studio.live.action", act(appId, { selectedIds: [11, 13] }))).toMatchObject({ ok: false, reason: "invalid", message: expect.stringContaining("1 selected row is") });
    expect(await t.rpc("studio.live.action", act(appId, { selectedIds: [21] }))).toMatchObject({ ok: false, reason: "invalid" });
    // Session 2's window is closed.
    expect(await t.rpc("studio.live.action", act(appId, { params: { sessionId: 2 }, selectedIds: [21] }))).toMatchObject({ ok: false, reason: "invalid", message: "Not available at this time." });
    clock.now = T0 + 100 * 60_000;
    expect(await t.rpc("studio.live.action", act(appId, { params: { sessionId: 2 }, selectedIds: [21] }))).toMatchObject({ ok: true, count: 1 });
    expect(backend.toolCalls("sessions_mark_attended")).toHaveLength(1);
  });

  test("stale revisions, missing permission, tool errors and transport failures never replay", async () => {
    const { t, backend } = await setup();
    const { appId } = await publishExample(t);

    // Republished while the gating reads ran.
    backend.onCall = (tool, args) => {
      if (tool === "records_query" && args.resource === "attendees") {
        backend.onCall = undefined;
        const draft = t.daemon.studio.draft(appId);
        t.daemon.studio.store.commitDraft(appId as `app_${string}`, 1, { ...draft, revision: 2 }, { kind: "save" });
        t.daemon.studio.store.publish(appId as `app_${string}`, 2);
      }
    };
    expect(await t.rpc("studio.live.action", act(appId))).toMatchObject({ ok: false, reason: "stale_revision" });
    expect(await t.rpc("studio.live.action", act(appId))).toMatchObject({ ok: false, reason: "stale_revision" });
    expect(backend.toolCalls("sessions_mark_attended")).toEqual([]);

    const current = act(appId, { revision: 2 });
    backend.markError = "Session has not started";
    backend.calls = [];
    expect(await t.rpc("studio.live.action", current)).toEqual({ ok: false, reason: "tool_error", message: "Session has not started" });
    expect(backend.toolCalls("sessions_mark_attended")).toHaveLength(1);
    expect(backend.attendees.find((a) => a.id === 11)!.detail.status).toBe("SCHEDULED");

    backend.markError = null;
    backend.markThrows = true;
    backend.calls = [];
    const failed = await t.rpc("studio.live.action", current);
    expect(failed).toMatchObject({ ok: false, reason: "tool_error", message: expect.stringContaining("may or may not have applied") });
    expect(backend.toolCalls("sessions_mark_attended")).toHaveLength(1);

    backend.markThrows = false;
    backend.writeTool = false;
    await register(t, "backend");
    backend.calls = [];
    expect(await t.rpc("studio.live.action", current)).toMatchObject({ ok: false, reason: "unavailable" });
    expect(backend.calls).toEqual([]);
  });

  test("no rows, results or contacts are written to disk", async () => {
    const { t, dataDir } = await setup();
    const { appId, home } = await publishExample(t);
    await t.rpc("studio.live.page", { appId, pageId: home });
    await t.rpc("studio.live.page", { appId, pageId: ROLL, params: { sessionId: 1 } });
    await t.rpc("studio.live.action", act(appId));
    for (const file of filesUnder(join(dataDir, "studio"))) {
      const text = readFileSync(file, "utf8");
      expect(text).not.toContain(SENTINEL_EMAIL);
      expect(text).not.toContain("Person 101");
    }
  });
});

describe("studio store and helpers", () => {
  test("a corrupt record is skipped without breaking other Apps; snapshots past the head are ignored", async () => {
    const dir = mkdtempSync(join(tmpdir(), "helmd-studio-store-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new StudioStore({ dataDir: dir, clock: () => new Date(T0) });
    const doc = { schemaVersion: 1 as const, id: "app_good0001" as const, name: "Good", revision: 0, homePageId: "pg_home0001" as const, pages: { pg_home0001: { name: "Home", components: [] } }, components: {}, queries: {} };
    store.create(doc);
    mkdirSync(join(dir, "studio", "apps", "app_bad00001"), { recursive: true });
    writeFileSync(join(dir, "studio", "apps", "app_bad00001", "record.json"), "{not json");
    writeFileSync(join(dir, "studio", "apps", "app_good0001", "revisions", "7.json"), JSON.stringify({ ...doc, revision: 7 }));

    const reopened = new StudioStore({ dataDir: dir, clock: () => new Date(T0) });
    expect(reopened.list().map((r) => r.id)).toEqual(["app_good0001"]);
    expect(reopened.revision("app_good0001", 7)).toBeUndefined();
    expect(reopened.revision("app_good0001", 0)?.name).toBe("Good");
    expect(reopened.get("../../etc")).toBeUndefined();
    expect(() => reopened.commitDraft("app_good0001", 3, { ...doc, revision: 4 }, { kind: "save" })).toThrow(/revision 0/);
  });

  test("metadata normalization keeps only safe schema facts", () => {
    expect(parseResourceList({ rows: [{ resource: "a" }, { name: "b" }, "c", { resource: "bad name" }] })).toEqual(["a", "b", "c"]);
    expect(() => parseResourceList({ nothing: true })).toThrow();
    expect(normalizeResourceMeta({ columns: ["id", { name: "x", sql_type: "int" }], enums: { s: { a: 0, b: 1 } }, includes: ["owner"], scopes: [{ name: "live" }], sample: [{ id: 1 }] }, "things")).toEqual({
      resource: "things",
      columns: [{ name: "id", type: "" }, { name: "x", type: "int" }],
      enums: { s: ["a", "b"] },
      includes: [{ name: "owner", resource: "owner" }],
      scopes: ["live"],
      extraFields: [],
    });
    expect(normalizeResourceMeta({ rows: [] }, "x")).toBeNull();
    expect(toolMeta({ name: "t", inputSchema: { properties: { ids: { type: "array", maxItems: 50 } } } })).toMatchObject({ arrayMaxItems: { ids: 50 } });
    expect(toolMeta({ name: "t", inputSchema: { b: 1, a: 2 } }).inputSchemaHash).toBe(toolMeta({ name: "t", inputSchema: { a: 2, b: 1 } }).inputSchemaHash);
    expect(blamedFields("Unknown or hidden fields: lead_email, region.secret")).toEqual(["lead_email", "region.secret"]);
    expect(blamedFields("Record not found")).toEqual([]);
    expect(appConnections({ schemaVersion: 1, id: "app_x0000001", name: "x", revision: 0, homePageId: "pg_h0000001", pages: {}, components: {}, queries: {} })).toEqual([]);
  });
});
