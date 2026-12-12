import { describe, expect, test } from "bun:test";
import {
  actionAvailability,
  type AppDoc,
  AppDocSchema,
  applyStudioEdit,
  applyStudioOps,
  buildBatchActionCall,
  buildQueryCall,
  cellValue,
  checkProposalScope,
  createBlankApp,
  DaemonSystemMethods,
  describeStudioOp,
  isRowSelectable,
  normalizeQueryResult,
  planPageQueries,
  renderConfirmText,
  resolveLink,
  resolvePageParams,
  sampleQueryResults,
  type StudioConnectionMetadata,
  StudioConnectionMetadataSchema,
  type StudioLookupQuery,
  type StudioOp,
  StudioOpSchema,
  type StudioTableComponent,
  validateApp,
} from "../index";

// A generic events/attendees App mirroring the first-slice worked example:
// Home lists upcoming sessions with a grouped attendee count; Roll call shows one
// session, its roster with contact lookups, and a confirmed batch "mark attended".
const APP = "app_example01";
const HOME = "pg_home0001";
const ROLL = "pg_roll0001";
const C = {
  filters: "cmp_filters01",
  sessions: "cmp_sessions1",
  detail: "cmp_detail01",
  roster: "cmp_roster01",
  back: "cmp_back0001",
} as const;
const Q = {
  sessions: "qry_sessions1",
  counts: "qry_counts01",
  session: "qry_session01",
  roster: "qry_roster01",
  users: "qry_users001",
} as const;

const exampleOps: StudioOp[] = [
  { op: "setApp", name: "Sessions" },
  { op: "addPage", pageId: ROLL, name: "Roll call", params: { sessionId: { type: "id" } }, returnTo: HOME },
  {
    op: "addComponent",
    pageId: HOME,
    componentId: C.filters,
    component: {
      type: "filters",
      fields: [
        { key: "region", label: "Region", input: "select", options: [{ label: "North", value: 1 }, { label: "South", value: 2 }] },
        { key: "lead", label: "Lead", input: "text" },
      ],
    },
  },
  {
    op: "upsertQuery",
    queryId: Q.sessions,
    query: {
      kind: "list",
      pageId: HOME,
      connection: "backend",
      resource: "sessions",
      scopes: ["upcoming"],
      filters: [
        { field: "region_id", op: "eq", value: { input: C.filters, key: "region" } },
        { field: "lead_name", op: "ilike", value: { input: C.filters, key: "lead" } },
      ],
      fields: ["id", "starts_at", "language", "lead_name"],
      includes: ["region"],
      sort: { field: "starts_at", dir: "asc" },
      pageSize: 25,
    },
  },
  {
    op: "upsertQuery",
    queryId: Q.counts,
    query: {
      kind: "aggregate",
      pageId: HOME,
      connection: "backend",
      resource: "attendees",
      via: { parent: Q.sessions, parentField: "id", field: "session_id" },
      filters: [{ field: "detail.status", op: "in", value: { const: ["SCHEDULED", "ATTENDED"] } }],
      metrics: ["count"],
    },
  },
  {
    op: "addComponent",
    pageId: HOME,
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
      rowButtons: [{ label: "Roll call", link: { kind: "page", pageId: ROLL, params: { sessionId: { row: "id" } } } }],
    },
  },
  {
    op: "upsertQuery",
    queryId: Q.session,
    query: { kind: "get", pageId: ROLL, connection: "backend", resource: "sessions", id: { param: "sessionId" }, includes: ["region"] },
  },
  {
    op: "addComponent",
    pageId: ROLL,
    componentId: C.detail,
    component: { type: "detail", query: Q.session, titleField: "starts_at", fields: [{ label: "Region", field: "region.name" }] },
  },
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
    query: {
      kind: "lookup",
      pageId: ROLL,
      connection: "backend",
      resource: "users",
      via: { parent: Q.roster, parentField: "user_id", field: "id" },
      fields: ["name", "email", "phone_number"],
    },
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
        { label: "Phone", field: "phone_number", from: Q.users, link: { kind: "tel" } },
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
  { op: "addComponent", pageId: ROLL, componentId: C.back, component: { type: "link", label: "All sessions", link: { kind: "page", pageId: HOME } } },
];

const metadata: StudioConnectionMetadata = StudioConnectionMetadataSchema.parse({
  connection: "backend",
  fetchedAt: "2026-12-12T00:00:00.000Z",
  tools: [
    { name: "records_query" },
    { name: "records_get" },
    { name: "records_aggregate" },
    { name: "sessions_mark_attended", arrayMaxItems: { attendee_ids: 100 } },
  ],
  resources: [
    {
      resource: "sessions",
      columns: [{ name: "id", type: "bigint" }, { name: "starts_at", type: "timestamp" }, { name: "language", type: "varchar" }, { name: "lead_name", type: "varchar" }, { name: "region_id", type: "bigint" }],
      includes: [{ name: "region", resource: "regions" }],
      scopes: ["upcoming"],
    },
    { resource: "regions", columns: [{ name: "id", type: "bigint" }, { name: "name", type: "varchar" }] },
    {
      resource: "attendees",
      columns: [{ name: "id", type: "bigint" }, { name: "user_id", type: "bigint" }, { name: "session_id", type: "bigint" }],
      includes: [{ name: "detail", resource: "attendee_details" }],
    },
    { resource: "attendee_details", columns: [{ name: "status", type: "varchar" }], enums: { status: ["SCHEDULED", "ATTENDED", "CANCELLED"] } },
    { resource: "users", columns: [{ name: "id", type: "bigint" }, { name: "name", type: "varchar" }, { name: "email", type: "varchar" }, { name: "phone_number", type: "varchar" }] },
  ],
});

const blank = () => createBlankApp({ name: "Untitled", id: APP, homePageId: HOME });
function buildExample(): AppDoc {
  const result = applyStudioEdit(blank(), { baseRevision: 0, ops: exampleOps.map((op) => StudioOpSchema.parse(op)) });
  if (!result.ok) throw new Error(`example failed: ${JSON.stringify(result)}`);
  return result.doc;
}
const codes = (doc: AppDoc, ctx = {}) => validateApp(doc, ctx).issues.map((i) => `${i.severity}:${i.code}`);
const table = (doc: AppDoc, id: string) => doc.components[id as keyof AppDoc["components"]] as StudioTableComponent;

describe("App document and ops", () => {
  test("a blank App is a valid, saveable draft", () => {
    const doc = blank();
    expect(AppDocSchema.parse(doc)).toEqual(doc);
    const v = validateApp(doc);
    expect(v.issues).toEqual([]);
    expect(v.reachablePageIds).toEqual([HOME]);
  });

  test("the worked example builds, validates against metadata and stays within budget", () => {
    const doc = buildExample();
    expect(doc.revision).toBe(1);
    const v = validateApp(doc, { metadata: [metadata], requireMetadata: true });
    expect(v.issues).toEqual([]);
    expect(v.publishable).toBe(true);
    expect(v.callsByPage).toEqual({ [HOME]: 2, [ROLL]: 3 });
    expect(v.disconnectedPageIds).toEqual([]);
    expect(planPageQueries(doc, ROLL).stages).toEqual([[Q.session, Q.roster], [Q.users]]);
  });

  test("replaying an op log twice yields byte-identical documents", () => {
    expect(JSON.stringify(buildExample())).toBe(JSON.stringify(buildExample()));
  });

  test("ops never alias the caller's objects", () => {
    const ops = exampleOps.map((op) => StudioOpSchema.parse(op));
    const snapshot = JSON.stringify(ops);
    const doc = buildExample();
    applyStudioOps(doc, [{ op: "removePage", pageId: ROLL }]);
    expect(JSON.stringify(ops)).toBe(snapshot);
  });

  test("a query arg that reads row.* is rejected by the schema", () => {
    const bad = {
      op: "upsertQuery",
      queryId: "qry_bad00001",
      query: { kind: "list", pageId: HOME, connection: "backend", resource: "users", filters: [{ field: "id", op: "eq", value: { row: "user_id" } }] },
    };
    expect(StudioOpSchema.safeParse(bad).success).toBe(false);
    // Unknown keys (e.g. smuggled rows or code) are rejected too.
    expect(AppDocSchema.safeParse({ ...blank(), rows: [{ id: 1 }] }).success).toBe(false);
  });

  test("an edit on a stale baseRevision is rejected", () => {
    const doc = buildExample();
    const result = applyStudioEdit(doc, { baseRevision: 0, ops: [{ op: "setApp", name: "Other" }] });
    expect(result).toMatchObject({ ok: false, reason: "stale_revision", currentRevision: 1 });
  });

  test("removing a component leaves no dangling refs or orphan queries", () => {
    const doc = buildExample();
    const removed = applyStudioEdit(doc, { baseRevision: 1, ops: [{ op: "removeComponent", componentId: C.roster }] });
    if (!removed.ok) throw new Error(removed.message);
    expect(Object.keys(removed.doc.queries).sort()).toEqual([Q.counts, Q.session, Q.sessions].sort());
    expect(removed.validation.issues).toEqual([]);

    const noFilters = applyStudioEdit(doc, { baseRevision: 1, ops: [{ op: "removeComponent", componentId: C.filters }] });
    if (!noFilters.ok) throw new Error(noFilters.message);
    const sessions = noFilters.doc.queries[Q.sessions];
    expect(sessions?.kind === "list" && sessions.filters).toBeUndefined();
  });

  test("removeQuery is refused while read; removePage strips links to it", () => {
    const doc = buildExample();
    const refused = applyStudioOps(doc, [{ op: "removeQuery", queryId: Q.users }]);
    expect(refused).toMatchObject({ ok: false, opIndex: 0 });

    const result = applyStudioEdit(doc, { baseRevision: 1, ops: [{ op: "removePage", pageId: ROLL }] });
    if (!result.ok) throw new Error(result.message);
    const sessions = table(result.doc, C.sessions);
    expect(sessions.rowLink).toBeUndefined();
    expect(sessions.rowButtons).toBeUndefined();
    expect(Object.keys(result.doc.queries).sort()).toEqual([Q.counts, Q.sessions].sort());
    expect(applyStudioOps(doc, [{ op: "removePage", pageId: HOME }]).ok).toBe(false);
  });

  test("a page no link from Home reaches is a warning, not a blocker", () => {
    const doc = buildExample();
    const result = applyStudioEdit(doc, { baseRevision: 1, ops: [{ op: "addPage", pageId: "pg_orphan01", name: "Past sessions" }] });
    if (!result.ok) throw new Error(result.message);
    expect(result.validation.disconnectedPageIds).toEqual(["pg_orphan01"]);
    expect(result.validation.publishable).toBe(true);
    expect(codes(result.doc)).toEqual(["warning:disconnected_page"]);
  });

  test("partially configured drafts save but cannot publish", () => {
    const result = applyStudioEdit(blank(), {
      baseRevision: 0,
      ops: [{ op: "addComponent", pageId: HOME, componentId: "cmp_new00001", component: { type: "table", columns: [] } }],
    });
    if (!result.ok) throw new Error(result.message);
    expect(result.validation.saveable).toBe(true);
    expect(result.validation.publishable).toBe(false);
    expect(codes(result.doc)).toEqual(["blocker:incomplete_component", "blocker:incomplete_component"]);
  });

  test("describeStudioOp is readable", () => {
    expect(describeStudioOp(buildExample(), { op: "removeComponent", componentId: C.roster })).toBe(`Remove table ${C.roster}`);
  });
});

describe("validator rejects unsafe or broken documents", () => {
  const withOps = (ops: StudioOp[]) => {
    const applied = applyStudioOps(buildExample(), ops);
    if (!applied.ok) throw new Error(applied.message);
    return applied.doc;
  };

  test("fields the query does not load, unsafe sort and dangling refs", () => {
    const roster = table(buildExample(), C.roster);
    const doc = withOps([
      {
        op: "updateComponent",
        componentId: C.roster,
        component: {
          ...roster,
          columns: [...roster.columns, { label: "Created", field: "created_at" }, { label: "Sort", field: "detail.status", sortable: true }],
          rowLink: { kind: "page", pageId: "pg_missing01" },
        },
      },
    ]);
    const found = codes(doc);
    expect(found).toContain("error:field_not_loaded");
    expect(found).toContain("error:unsafe_sort");
    expect(found).toContain("error:dangling_link");
    expect(validateApp(doc).saveable).toBe(false);
  });

  test("join cycles and over-budget pages", () => {
    const cyclic = withOps([
      { op: "upsertQuery", queryId: "qry_loop0001", query: { kind: "lookup", pageId: HOME, connection: "backend", resource: "users", via: { parent: "qry_loop0001", parentField: "id", field: "id" } } },
    ]);
    expect(codes(cyclic)).toEqual(expect.arrayContaining(["error:invalid_join", "error:query_cycle"]));

    const extra: StudioOp[] = Array.from({ length: 5 }, (_, i) => ({
      op: "upsertQuery",
      queryId: `qry_extra00${i}`,
      query: { kind: "get", pageId: HOME, connection: "backend", resource: "users", id: { const: i + 1 } },
    }));
    const over = validateApp(withOps(extra));
    expect(over.callsByPage[HOME]).toBe(7);
    expect(over.issues.map((i) => i.code)).toContain("over_budget");
  });

  test("actions cannot call read tools, need one selection arg, and links stay in context", () => {
    const roster = table(buildExample(), C.roster);
    const doc = withOps([
      {
        op: "updateComponent",
        componentId: C.roster,
        component: { ...roster, batchAction: { ...roster.batchAction!, tool: "records_query", input: { a: { selection: true }, b: { selection: true } } } },
      },
      { op: "updateComponent", componentId: C.back, component: { type: "link", label: "Mail", link: { kind: "mailto" } } },
      { op: "addComponent", pageId: ROLL, componentId: "cmp_rowlink1", component: { type: "link", label: "x", link: { kind: "page", pageId: ROLL, params: { sessionId: { row: "id" } } } } },
    ]);
    expect(codes(doc)).toEqual(
      expect.arrayContaining(["error:unsafe_action_tool", "error:invalid_action", "error:link_not_allowed", "error:row_outside_row_context"]),
    );
  });

  test("metadata mismatches block publish only", () => {
    const doc = buildExample();
    expect(codes(doc, { requireMetadata: true })).toEqual(["blocker:metadata_missing"]);
    const narrow = StudioConnectionMetadataSchema.parse({
      ...metadata,
      tools: metadata.tools.map((t) => (t.name === "sessions_mark_attended" ? { ...t, arrayMaxItems: { attendee_ids: 50 } } : t)),
      resources: metadata.resources.map((r) => (r.resource === "users" ? { ...r, columns: r.columns.filter((c) => c.name !== "phone_number") } : r)),
    });
    const v = validateApp(doc, { metadata: [narrow] });
    expect(v.saveable).toBe(true);
    expect(v.publishable).toBe(false);
    expect(v.issues.map((i) => i.code)).toEqual(expect.arrayContaining(["unknown_field", "selection_over_tool_limit"]));
  });

  test("cross-app and site links to unknown targets warn", () => {
    const doc = withOps([
      { op: "addComponent", pageId: HOME, componentId: "cmp_xapp0001", component: { type: "link", label: "Other", link: { kind: "app", appId: "app_other001" } } },
      { op: "addComponent", pageId: HOME, componentId: "cmp_site0001", component: { type: "link", label: "Docs", link: { kind: "site", siteId: "docs" } } },
    ]);
    expect(codes(doc, { apps: {}, sites: [] })).toEqual(["warning:link_target_unknown", "warning:link_target_unknown"]);
  });
});

describe("runtime semantics", () => {
  const doc = buildExample();

  test("Home list call: one-based paging, empty filter inputs omitted, sort only on sortable columns", () => {
    const first = buildQueryCall(doc, Q.sessions, { params: {} });
    expect(first).toEqual({
      kind: "call",
      call: {
        connection: "backend",
        tool: "records_query",
        args: {
          resource: "sessions",
          scopes: ["upcoming"],
          fields: ["id", "starts_at", "language", "lead_name"],
          includes: ["region"],
          sort: { field: "starts_at", dir: "asc" },
          page: 1,
          page_size: 25,
        },
      },
    });
    const next = buildQueryCall(doc, Q.sessions, {
      params: {},
      state: { inputs: { [C.filters]: { region: 2, lead: "" } }, pages: { [Q.sessions]: 3 }, sorts: { [Q.sessions]: { field: "starts_at", dir: "desc" } } },
    });
    expect(next.kind === "call" && next.call.args).toMatchObject({
      filters: [{ field: "region_id", op: "eq", value: 2 }],
      sort: { field: "starts_at", dir: "desc" },
      page: 3,
    });
    const ignored = buildQueryCall(doc, Q.sessions, { params: {}, state: { sorts: { [Q.sessions]: { field: "lead_name", dir: "asc" } } } });
    expect(ignored.kind === "call" && ignored.call.args.sort).toEqual({ field: "starts_at", dir: "asc" });
  });

  test("grouped count runs once for the visible ids and is skipped for an empty page", () => {
    const rows = [{ id: 1 }, { id: 2 }, { id: 2 }, { id: 3 }];
    expect(buildQueryCall(doc, Q.counts, { params: {}, parentRows: rows })).toEqual({
      kind: "call",
      call: {
        connection: "backend",
        tool: "records_aggregate",
        args: {
          resource: "attendees",
          filters: [
            { field: "detail.status", op: "in", value: ["SCHEDULED", "ATTENDED"] },
            { field: "session_id", op: "in", value: [1, 2, 3] },
          ],
          group_by: ["session_id"],
          metrics: ["count"],
          limit: 3,
        },
      },
    });
    expect(buildQueryCall(doc, Q.counts, { params: {}, parentRows: [] })).toEqual({ kind: "skip", reason: "no_parent_rows" });
    const results = { [Q.counts]: { status: "ok" as const, rows: [{ session_id: 1, count: 4 }] } };
    const attendees = table(doc, C.sessions).columns[3]!;
    expect(cellValue(doc, attendees, { id: 1 }, results)).toBe(4);
    expect(cellValue(doc, attendees, { id: 3 }, results)).toBe(0);
  });

  test("Roll call: get by param, roster, one contact lookup that also loads the join key", () => {
    const params = resolvePageParams(doc, ROLL, { sessionId: "42" });
    expect(params).toEqual({ ok: true, params: { sessionId: "42" } });
    expect(resolvePageParams(doc, ROLL, {})).toMatchObject({ ok: false });
    const p = { sessionId: 42 };
    expect(buildQueryCall(doc, Q.session, { params: p })).toMatchObject({ call: { tool: "records_get", args: { resource: "sessions", id: 42, includes: ["region"] } } });
    expect(buildQueryCall(doc, Q.roster, { params: p })).toMatchObject({
      call: { args: { filters: [{ field: "session_id", op: "eq", value: 42 }], page: 1, page_size: 100 } },
    });
    const lookup = buildQueryCall(doc, Q.users, { params: p, parentRows: [{ id: 7, user_id: 70 }, { id: 8, user_id: 80 }] });
    expect(lookup).toMatchObject({
      call: { tool: "records_query", args: { resource: "users", fields: ["name", "email", "phone_number", "id"], filters: [{ field: "id", op: "in", value: [70, 80] }], page: 1, page_size: 2 } },
    });
    expect(buildQueryCall(doc, Q.users, { params: p, parentRows: null })).toEqual({ kind: "skip", reason: "parent_unavailable" });
    const name = table(doc, C.roster).columns[0]!;
    expect(cellValue(doc, name, { user_id: 80 }, { [Q.users]: { status: "ok", rows: [{ id: 80, name: "Ada" }] } })).toBe("Ada");
    expect(cellValue(doc, name, { user_id: 80 }, { [Q.users]: { status: "error", message: "Not allowed" } })).toBeUndefined();
  });

  test("selection eligibility, time window and one confirmed batch call", () => {
    const roster = table(doc, C.roster);
    expect(isRowSelectable(roster, { id: 1, detail: { status: "SCHEDULED" } })).toBe(true);
    expect(isRowSelectable(roster, { id: 2, detail: { status: "ATTENDED" } })).toBe(false);

    const action = roster.batchAction!;
    const record = { id: 42, starts_at: "2026-12-12T10:00:00.000Z" };
    const tools = ["sessions_mark_attended"];
    expect(actionAvailability(action, { tools, record, now: Date.parse("2026-12-12T09:31:00.000Z") })).toEqual({ available: true, maxSelected: 100 });
    expect(actionAvailability(action, { tools, record, now: Date.parse("2026-12-12T09:29:00.000Z") })).toMatchObject({ available: false, reason: "window_closed" });
    expect(actionAvailability(action, { tools: [], record, now: Date.parse("2026-12-12T09:31:00.000Z") })).toMatchObject({ reason: "tool_missing" });

    expect(buildBatchActionCall(doc, C.roster, { params: { sessionId: 42 }, selectedIds: [7, 8, 7] })).toEqual({
      ok: true,
      count: 2,
      call: { connection: "backend", tool: "sessions_mark_attended", args: { id: 42, attendee_ids: [7, 8] } },
    });
    expect(buildBatchActionCall(doc, C.roster, { params: { sessionId: 42 }, selectedIds: Array.from({ length: 101 }, (_, i) => i) })).toMatchObject({ ok: false, reason: "too_many" });
    expect(buildBatchActionCall(doc, C.roster, { params: { sessionId: 42 }, selectedIds: [] })).toMatchObject({ ok: false, reason: "no_selection" });
    expect(renderConfirmText(action.confirm.title, { count: 2, record })).toBe("Mark 2 attended?");
  });

  test("links carry record ids; mailto/tel need a value; removed pages disable", () => {
    const sessions = table(doc, C.sessions);
    expect(resolveLink(doc, sessions.rowLink!, { params: {}, row: { id: 9 } })).toEqual({ kind: "page", appId: APP, pageId: ROLL, params: { sessionId: 9 } });
    expect(resolveLink(doc, sessions.rowLink!, { params: {}, row: {} })).toEqual({ kind: "disabled", reason: "Missing sessionId." });
    expect(resolveLink(doc, { kind: "mailto" }, { params: {}, value: "a@b.co" })).toEqual({ kind: "url", url: "mailto:a@b.co" });
    expect(resolveLink(doc, { kind: "tel" }, { params: {}, value: "" })).toMatchObject({ kind: "disabled" });
    expect(resolveLink(doc, { kind: "page", pageId: "pg_gone0001" }, { params: {} })).toEqual({ kind: "disabled", reason: "This page was removed." });
  });

  test("normalizeQueryResult maps list, get and aggregate replies", () => {
    expect(normalizeQueryResult(doc.queries[Q.sessions]!, { items: [{ id: 1 }], page: 2, pageSize: 25, hasMore: true })).toEqual({
      status: "ok",
      rows: [{ id: 1 }],
      page: 2,
      pageSize: 25,
      hasMore: true,
    });
    expect(normalizeQueryResult(doc.queries[Q.session]!, { id: 42 })).toEqual({ status: "ok", rows: [{ id: 42 }] });
    expect(normalizeQueryResult(doc.queries[Q.counts]!, { rows: [{ session_id: 1, count: 2 }] })).toMatchObject({ status: "ok" });
    expect(normalizeQueryResult(doc.queries[Q.counts]!, "nope")).toMatchObject({ status: "error" });
  });

  test("synthetic samples are deterministic, shaped like live results and exercise selection", () => {
    const a = sampleQueryResults(doc, ROLL, { metadata: [metadata], params: { sessionId: 42 }, seed: 7 });
    expect(sampleQueryResults(doc, ROLL, { metadata: [metadata], params: { sessionId: 42 }, seed: 7 })).toEqual(a);
    const roster = a[Q.roster];
    const users = a[Q.users];
    if (roster?.status !== "ok" || users?.status !== "ok") throw new Error("expected rows");
    expect(roster.rows.some((row) => isRowSelectable(table(doc, C.roster), row))).toBe(true);
    expect(users.rows.length).toBe(new Set(roster.rows.map((r) => r.user_id)).size);
    expect(a[Q.session]).toMatchObject({ status: "ok", rows: [{ id: 42 }] });
    const home = sampleQueryResults(doc, HOME);
    expect(home[Q.counts]?.status).toBe("ok");
  });
});

describe("assistant proposals", () => {
  const doc = buildExample();
  const roster = table(doc, C.roster);

  test("a component-anchored proposal may touch only that component and its queries", () => {
    const inScope: StudioOp[] = [
      { op: "upsertQuery", queryId: Q.users, query: { ...(doc.queries[Q.users] as StudioLookupQuery), fields: ["name", "email"] } },
      { op: "updateComponent", componentId: C.roster, component: { ...roster, columns: roster.columns.slice(0, 2) } },
    ];
    expect(checkProposalScope(doc, { kind: "component", componentId: C.roster }, inScope)).toEqual({ ok: true, outOfScope: [] });
    const outOfScope: StudioOp[] = [...inScope, { op: "removeComponent", componentId: C.detail }];
    expect(checkProposalScope(doc, { kind: "component", componentId: C.roster }, outOfScope)).toMatchObject({ ok: false, outOfScope: [{ opIndex: 2 }] });
    expect(checkProposalScope(doc, { kind: "page", pageId: ROLL }, outOfScope).ok).toBe(true);
    expect(checkProposalScope(doc, { kind: "page", pageId: HOME }, outOfScope).ok).toBe(false);
  });
});

describe("studio.* RPC contracts", () => {
  test("methods exist with descriptions", () => {
    const names = Object.keys(DaemonSystemMethods).filter((m) => m.startsWith("studio."));
    expect(names.sort()).toEqual(
      ["studio.ask", "studio.chat", "studio.create", "studio.delete", "studio.get", "studio.history", "studio.list", "studio.live.action", "studio.live.page", "studio.metadata", "studio.publish", "studio.restore", "studio.save", "studio.suggest"].sort(),
    );
  });

  test("save, live action and suggest inputs enforce their invariants", () => {
    expect(DaemonSystemMethods["studio.save"].input.parse({ appId: APP, baseRevision: 0, ops: [{ op: "setApp", name: "X" }] }).ops).toHaveLength(1);
    expect(DaemonSystemMethods["studio.save"].input.safeParse({ appId: APP, baseRevision: 0, ops: [] }).success).toBe(false);

    const action = { appId: APP, pageId: ROLL, componentId: C.roster, revision: 1, params: { sessionId: 42 }, selectedIds: [7], confirmed: true };
    expect(DaemonSystemMethods["studio.live.action"].input.safeParse(action).success).toBe(true);
    expect(DaemonSystemMethods["studio.live.action"].input.safeParse({ ...action, confirmed: false }).success).toBe(false);
    expect(DaemonSystemMethods["studio.live.action"].input.safeParse({ ...action, selectedIds: Array.from({ length: 101 }, (_, i) => i) }).success).toBe(false);
    expect(DaemonSystemMethods["studio.live.action"].input.safeParse({ ...action, tool: "anything" }).data).not.toHaveProperty("tool");

    const suggest = { appId: APP, baseRevision: 1, anchor: { kind: "component", componentId: C.roster }, prompt: "Add a region column" };
    expect(DaemonSystemMethods["studio.suggest"].input.safeParse(suggest).success).toBe(true);
    expect(DaemonSystemMethods["studio.suggest"].input.safeParse({ ...suggest, rows: [{ id: 1 }] }).success).toBe(false);

    expect(DaemonSystemMethods["studio.live.page"].input.parse({ appId: APP, pageId: HOME })).toEqual({ appId: APP, pageId: HOME, params: {}, state: {} });
    expect(DaemonSystemMethods["studio.metadata"].input.parse({ connection: "backend" }).refresh).toBe(false);
  });

  test("save results round-trip", () => {
    const doc = buildExample();
    const out = DaemonSystemMethods["studio.save"].output.parse({ ok: false, reason: "stale_revision", message: "stale", draft: doc });
    expect(out.ok).toBe(false);
  });
});
