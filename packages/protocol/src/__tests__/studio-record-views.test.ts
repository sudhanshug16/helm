import { describe, expect, test } from "bun:test";
import {
  type AppDoc, AppDocSchema, createBlankApp, createStudioComponent, isStudioRecordWidget, sampleQueryResults,
  STUDIO_COMPONENT_CATALOG, STUDIO_RECORD_WIDGET_KINDS, type StudioComponent, StudioComponentSchema, StudioConnectionMetadataSchema,
  type StudioListQuery, type StudioRecordWidget, type StudioWidgetComponent, studioCatalogPrompt, studioFieldBindings, validateApp,
} from "../index";

const HOME = "pg_home";
const DETAIL = "pg_detail";
const Q = "qry_events";
const list: StudioListQuery = { kind: "list", pageId: HOME, connection: "crm", resource: "events", fields: ["id", "title", "starts_on", "kind", "payload", "body"] };

function build(components: AppDoc["components"], queries: AppDoc["queries"] = { [Q]: list }): AppDoc {
  const app = createBlankApp({ name: "Records", homePageId: HOME });
  return AppDocSchema.parse({
    ...app, components, queries,
    pages: { [HOME]: { name: "Home", components: Object.keys(components) }, [DETAIL]: { name: "Detail", params: { id: { type: "id" } }, components: [] } },
  });
}
const issues = (doc: AppDoc, ctx?: Parameters<typeof validateApp>[1]) => validateApp(doc, ctx).issues;
const view = (kind: StudioRecordWidget["kind"], extra: Partial<StudioRecordWidget> = {}): StudioRecordWidget =>
  ({ type: "widget", kind, label: "View", ...extra });
const bound: Record<StudioRecordWidget["kind"], Partial<StudioRecordWidget>> = {
  calendar: { labelField: "title", valueField: "starts_on", categoryField: "kind" },
  timeline: { labelField: "title", valueField: "starts_on", categoryField: "kind" },
  recordTabs: { labelField: "title", valueField: "kind" },
  accordion: { labelField: "title", valueField: "kind", categoryField: "kind" },
  tagList: { labelField: "kind" },
  jsonExplorer: { labelField: "title", valueField: "payload" },
  codeViewer: { labelField: "title", valueField: "body", categoryField: "kind" },
};

describe("Studio record views", () => {
  test("seven exact kinds, a canonical guard, and catalog entries with all three bindings", () => {
    expect([...STUDIO_RECORD_WIDGET_KINDS]).toEqual(["calendar", "timeline", "recordTabs", "accordion", "tagList", "jsonExplorer", "codeViewer"]);
    for (const kind of STUDIO_RECORD_WIDGET_KINDS) {
      const entry = STUDIO_COMPONENT_CATALOG.find((e) => e.type === kind);
      expect(entry?.bindings).toEqual(["labelField", "valueField", "categoryField"]);
      const c = createStudioComponent(kind, HOME) as StudioWidgetComponent;
      expect(isStudioRecordWidget(c)).toBe(true);
    }
    for (const other of ["list", "map", "barChart", "select"] as const) {
      expect(isStudioRecordWidget(createStudioComponent(other, HOME) as StudioWidgetComponent)).toBe(false);
    }
    const prompt = studioCatalogPrompt();
    expect(prompt).toContain("calendar: label=event title, value=event date");
    expect(prompt).toContain("jsonExplorer: value=one JSON object/array field");
  });

  test("schema is strict and keeps existing widget compatibility", () => {
    expect(StudioComponentSchema.safeParse({ ...view("calendar"), query: Q, ...bound.calendar, link: { kind: "page", pageId: DETAIL, params: { id: { row: "id" } } } }).success).toBe(true);
    expect(StudioComponentSchema.safeParse({ ...view("codeViewer"), script: "alert(1)" }).success).toBe(false);
    expect(StudioComponentSchema.safeParse({ ...view("jsonExplorer"), src: "https://example.com/x.json" }).success).toBe(false);
    expect(StudioComponentSchema.safeParse({ ...view("tagList"), valueField: "a..b" }).success).toBe(false);
    expect(StudioComponentSchema.safeParse({ type: "widget", kind: "calendarView", label: "x" }).success).toBe(false);
    // Existing kinds parse unchanged.
    expect(StudioComponentSchema.safeParse({ type: "widget", kind: "list", label: "L", query: Q, labelField: "title" }).success).toBe(true);
  });

  test("real bindings with a row link publish", () => {
    const components: AppDoc["components"] = {};
    STUDIO_RECORD_WIDGET_KINDS.forEach((kind, i) => {
      components[`cmp_view${i}x`] = view(kind, { query: Q, ...bound[kind], link: { kind: "page", pageId: DETAIL, params: { id: { row: "id" } } } });
    });
    const doc = build(components);
    const v = validateApp(doc);
    expect(v.issues.filter((x) => x.severity !== "warning")).toEqual([]);
    expect(v.publishable).toBe(true);
  });

  test("missing values block publish with kind-specific guidance", () => {
    const doc = build({
      cmp_cal1: view("calendar", { query: Q, labelField: "title" }),
      cmp_time: view("timeline", { query: Q, valueField: "starts_on" }),
      cmp_json: view("jsonExplorer", { query: Q, labelField: "title" }),
      cmp_code: view("codeViewer", { query: Q }),
      cmp_tags: view("tagList", { query: Q }),
    });
    const blockers = issues(doc).filter((x) => x.code === "incomplete_component");
    expect(blockers.map((x) => [x.componentId, x.path.split(".").pop(), x.message])).toEqual(expect.arrayContaining([
      ["cmp_cal1", "valueField", "Choose the event date field."],
      ["cmp_time", "labelField", "Choose a label field."],
      ["cmp_json", "valueField", "Choose the JSON field to explore."],
      ["cmp_code", "valueField", "Choose the text field to show."],
      ["cmp_tags", "labelField", "Choose a label field."],
    ]));
    expect(validateApp(doc)).toMatchObject({ saveable: true, publishable: false });
  });

  test("unbound inserts are saveable drafts that need a query before publish", () => {
    for (const kind of STUDIO_RECORD_WIDGET_KINDS) {
      const v = validateApp(build({ cmp_fresh: createStudioComponent(kind, HOME) }, {}));
      expect(v).toMatchObject({ saveable: true, publishable: false });
      expect(v.issues.some((x) => x.code === "incomplete_component" && x.path === "components.cmp_fresh.query")).toBe(true);
    }
  });

  test("bad fields, wrong query kinds, cross-page queries and dangling queries are reported generically", () => {
    const meta = StudioConnectionMetadataSchema.parse({
      connection: "crm", fetchedAt: "2026-01-01T00:00:00.000Z", tools: [{ name: "records_query" }, { name: "records_get" }],
      resources: [{ resource: "events", columns: ["id", "title", "starts_on", "kind", "payload", "body"].map((name) => ({ name, type: "text" })) }],
    });
    // A field the query does not load.
    const notLoaded = build({ cmp_cal1: view("calendar", { query: Q, labelField: "title", valueField: "due_at" }) });
    expect(issues(notLoaded).some((x) => x.path === "components.cmp_cal1.valueField" && x.severity !== "warning")).toBe(true);
    // A field the connection does not list.
    const unknown = build({ cmp_tags: view("tagList", { query: Q, labelField: "colour" }) }, { [Q]: { ...list, fields: undefined } });
    expect(issues(unknown, { metadata: [meta] }).some((x) => x.code === "unknown_field" && x.path === "components.cmp_tags.labelField")).toBe(true);
    // Aggregate queries are not row sources for record views.
    const agg = build({ cmp_tabs: view("recordTabs", { query: "qry_aggs", labelField: "title" }) }, {
      [Q]: list, qry_aggs: { kind: "aggregate", pageId: HOME, connection: "crm", resource: "events", via: { parent: Q, parentField: "id", field: "id" }, metrics: ["count"] },
    });
    expect(issues(agg).map((x) => x.code)).toContain("wrong_query_kind");
    expect(issues(build({ cmp_acc1: view("accordion", { query: "qry_other", labelField: "title" }) }, { [Q]: list, qry_other: { ...list, pageId: DETAIL } })).map((x) => x.code)).toContain("cross_page_ref");
    expect(issues(build({ cmp_acc1: view("accordion", { query: "qry_missing", labelField: "title" }) })).map((x) => x.code)).toContain("dangling_ref");
    // The JSON/code field must differ from the picker label.
    expect(issues(build({ cmp_code: view("codeViewer", { query: Q, labelField: "body", valueField: "body" }) })).map((x) => x.code)).toContain("invalid_widget");
    // Links are checked generically; mailto is not allowed on a record view.
    expect(issues(build({ cmp_time: view("timeline", { query: Q, ...bound.timeline, link: { kind: "mailto" } }) })).map((x) => x.code)).toContain("link_not_allowed");
  });

  test("bindings feed the shared field helpers", () => {
    const c: StudioComponent = view("calendar", { query: Q, ...bound.calendar });
    expect(studioFieldBindings(c)).toEqual([["labelField", "title"], ["valueField", "starts_on"], ["categoryField", "kind"]]);
  });

  test("preview sample data fits each record view and is deterministic", () => {
    const now = Date.UTC(2026, 2, 12, 10);
    const doc = build({
      cmp_cal1: view("calendar", { query: Q, labelField: "title", valueField: "starts_on" }),
      cmp_json: view("jsonExplorer", { query: "qry_json", labelField: "title", valueField: "payload" }),
      cmp_code: view("codeViewer", { query: "qry_code", labelField: "title", valueField: "body", categoryField: "lang" }),
      cmp_tags: view("tagList", { query: "qry_tags", labelField: "title", valueField: "uses" }),
      cmp_time: view("timeline", { query: "qry_time", labelField: "title", valueField: "seen" }),
    }, {
      [Q]: list,
      qry_json: { ...list, fields: undefined }, qry_code: { ...list, fields: undefined }, qry_tags: { ...list, fields: undefined }, qry_time: { ...list, fields: undefined },
    });
    const a = sampleQueryResults(doc, HOME, { now });
    expect(sampleQueryResults(doc, HOME, { now })).toEqual(a);
    const rows = (id: string) => { const r = a[id as keyof typeof a]; if (r?.status !== "ok") throw new Error("expected rows"); return r.rows; };
    for (const row of rows(Q)) expect(Number.isNaN(Date.parse(String(row.starts_on)))).toBe(false);
    const days = rows(Q).map((r) => Math.round((Date.parse(String(r.starts_on)) - now) / 86_400_000));
    expect(Math.min(...days)).toBeLessThan(0);
    expect(Math.max(...days)).toBeGreaterThan(0);
    for (const row of rows("qry_json")) expect(typeof row.payload).toBe("object");
    for (const row of rows("qry_code")) { expect(String(row.body)).toContain("\n"); expect(row.lang).toBe("SQL"); }
    for (const row of rows("qry_tags")) expect(typeof row.uses).toBe("number");
    const seen = rows("qry_time").map((r) => Date.parse(String(r.seen)));
    expect([...seen].sort((x, y) => y - x)).toEqual(seen);
  });
});
