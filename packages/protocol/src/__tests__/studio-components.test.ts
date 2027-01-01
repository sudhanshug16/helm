import { describe, expect, test } from "bun:test";
import {
  type AppDoc, AppDocSchema, applyStudioEdit, applyStudioOps, buildQueryCall, checkProposalScope, componentQueryRefs,
  createBlankApp, createStudioComponent, createStudioDefinition, resolveLink, resolveStudioProps, sampleQueryResults,
  STUDIO_COMPONENT_CATALOG, STUDIO_LIMITS, type StudioComponent, StudioComponentSchema, StudioConnectionMetadataSchema,
  type StudioCustomComponent, type StudioListQuery, type StudioMapWidget, type StudioOp, StudioOpSchema, StudioPageStateSchema,
  studioCatalogPrompt, studioCatalogType, studioFieldBindings, studioImageSource, studioInputKeys, studioMapPins, studioWidgetOptions, validateApp,
} from "../index";

const HOME = "pg_home";
const DETAIL = "pg_detail";
const QUERY = "qry_orders";
const DEF = "def_summary";
const list: StudioListQuery = { kind: "list", pageId: HOME, connection: "shop", resource: "orders" };
const map: StudioMapWidget = {
  type: "widget", kind: "map", label: "Stops", query: QUERY,
  latField: "point.lat", lngField: "point.lng", labelField: "name", categoryField: "status",
  pins: [{ lat: 0, lng: 0, label: "Start", category: "depot", icon: "home" }],
  styles: [{ category: "depot", color: "#ff00ff", icon: "store" }, { category: "pickup", color: "#1255aa", icon: "truck" }],
  route: "directions", travelMode: "walking",
};
const definition = createStudioDefinition("Summary");
const instance: StudioCustomComponent = { type: "custom", definitionId: DEF, props: { title: "Sales" } };
const define: StudioOp = { op: "upsertDefinition", definitionId: DEF, definition };

function build(components: AppDoc["components"], queries: AppDoc["queries"] = {}, definitions?: AppDoc["definitions"]): AppDoc {
  const app = createBlankApp({ name: "Catalog", homePageId: HOME });
  return AppDocSchema.parse({
    ...app, components, queries, definitions,
    pages: { [HOME]: { name: "Home", components: Object.keys(components) }, [DETAIL]: { name: "Detail", components: [] } },
  });
}

const codes = (doc: AppDoc) => validateApp(doc).issues.map((issue) => issue.code);

describe("Studio component catalog", () => {
  test("each palette entry creates a fresh strict component and a saveable draft", () => {
    const prompt = studioCatalogPrompt();
    for (const entry of STUDIO_COMPONENT_CATALOG) {
      const component = createStudioComponent(entry.type, HOME, DEF);
      expect(studioCatalogType(component)).toBe(entry.type);
      expect(component).not.toBe(entry.defaults);
      expect(StudioComponentSchema.safeParse({ ...component, script: "run" }).success).toBe(false);
      expect(validateApp(build({ cmp_card: component }, {}, { [DEF]: definition })).saveable).toBe(true);
      if (component.type === "widget") expect(prompt).toContain(JSON.stringify(entry.defaults));
    }
    expect(StudioComponentSchema.safeParse({ type: "widget", kind: "switch", label: "Switch", options: [] }).success).toBe(false);
    expect(StudioComponentSchema.safeParse({ ...map, pins: [{ label: "Invalid", lat: -91, lng: 0 }] }).success).toBe(false);
    expect(studioImageSource("https://host.example/asset.png")).toBe("https://host.example/asset.png");
    for (const url of ["javascript:alert(1)", "file:///image", "https://name:pass@host.example/"]) expect(studioImageSource(url)).toBeUndefined();
  });

  test("incomplete bindings block publish, invalid ranges or duplicate choices fail save", () => {
    expect(validateApp(build({ cmp_map1: createStudioComponent("map", HOME) }))).toMatchObject({ saveable: true, publishable: false });
    for (const component of [
      { type: "widget", kind: "slider", label: "Size", min: 3, max: 1 },
      { type: "widget", kind: "rating", label: "Score", max: 1000 },
      { type: "widget", kind: "select", label: "Type", options: [{ label: "A", value: 1 }, { label: "B", value: 1 }] },
    ] satisfies StudioComponent[]) expect(codes(build({ cmp_card: component }))).toContain("invalid_widget");
  });
});

describe("Standalone controls", () => {
  const doc = build({
    cmp_toggle: createStudioComponent("switch", HOME), cmp_range: createStudioComponent("dateRange", HOME),
    cmp_choices: createStudioComponent("multiselect", HOME),
    cmp_table: { type: "table", query: QUERY, columns: [{ label: "Order", field: "id" }] },
  }, { [QUERY]: { ...list, filters: [
    { field: "active", op: "eq", value: { input: "cmp_toggle", key: "value" } },
    { field: "date", op: "gte", value: { input: "cmp_range", key: "start" } },
    { field: "date", op: "lte", value: { input: "cmp_range", key: "end" } },
    { field: "category", op: "in", value: { input: "cmp_choices", key: "value" } },
  ] } });

  test("false, partial ranges, and typed lists survive the live state boundary", () => {
    expect(validateApp(doc).publishable).toBe(true);
    expect(studioInputKeys(doc.components.cmp_range!)).toEqual(["start", "end"]);
    const state = StudioPageStateSchema.parse({ inputs: {
      cmp_toggle: { value: false }, cmp_range: { end: "2026-01-30" }, cmp_choices: { value: [1, "x"] },
    } });
    expect(buildQueryCall(doc, QUERY, { params: {}, state })).toMatchObject({ call: { args: { filters: [
      { field: "active", op: "eq", value: false },
      { field: "date", op: "lt", value: "2026-01-31" },
      { field: "category", op: "in", value: [1, "x"] },
    ] } } });
    expect(StudioPageStateSchema.safeParse({ inputs: { cmp_choices: { value: Array(101).fill("a") } } }).success).toBe(false);
  });

  test("inclusive date range ends advance by one calendar day only for valid date-only inputs", () => {
    const call = (end: string) => buildQueryCall(doc, QUERY, { params: {}, state: { inputs: { cmp_range: { end } } } });
    for (const [end, next] of [["2024-02-28", "2024-02-29"], ["2024-02-29", "2024-03-01"], ["2026-12-31", "2027-01-01"]] as const) {
      expect(call(end)).toMatchObject({ call: { args: { filters: [{ field: "date", op: "lt", value: next }] } } });
    }
    for (const end of ["2026-02-29", "2026-04-31", "2026-13-01", "2026-01-30T09:00:00Z", "invalid"]) {
      expect(call(end)).toMatchObject({ call: { args: { filters: [{ field: "date", op: "lte", value: end }] } } });
    }
  });

  test("exclusive ends, range starts, standalone date inputs and constants keep their declared comparisons", () => {
    const day = "2026-12-31";
    const other = build({ ...doc.components, cmp_date: createStudioComponent("date", HOME) }, { [QUERY]: { ...list, filters: [
      { field: "date", op: "lt", value: { input: "cmp_range", key: "end" } },
      { field: "date", op: "lte", value: { input: "cmp_range", key: "start" } },
      { field: "date", op: "lte", value: { input: "cmp_date", key: "value" } },
      { field: "date", op: "lte", value: { const: day } },
    ] } });
    const state = { inputs: { cmp_range: { start: day, end: day }, cmp_date: { value: day } } };
    expect(buildQueryCall(other, QUERY, { params: {}, state })).toMatchObject({ call: { args: {
      filters: ["lt", "lte", "lte", "lte"].map((op) => ({ field: "date", op, value: day })),
    } } });
  });

  test("query choices preserve values, deduplicate and cannot filter their source", () => {
    const choice = { type: "widget", kind: "multiselect", label: "Region", query: QUERY, labelField: "name", valueField: "id" } as const;
    expect(studioWidgetOptions(choice, [{ name: "East", id: 0 }, { name: "East", id: 0 }, { id: null }, { id: "W" }]))
      .toEqual([{ label: "East", value: 0 }, { label: "W", value: "W" }]);
    expect(codes(build({ ...doc.components, cmp_choices: choice }, doc.queries))).toContain("input_cycle");
    const bad = structuredClone(doc);
    const filters = (bad.queries[QUERY] as StudioListQuery).filters!;
    filters[3]!.op = "eq";
    filters[1]!.value = { input: "cmp_range", key: "value" };
    expect(codes(bad)).toEqual(expect.arrayContaining(["invalid_filter", "dangling_ref"]));
  });

  test("removing or replacing inputs removes only affected filters", () => {
    const replace = { op: "updateComponent", componentId: "cmp_range", component: createStudioComponent("date", HOME) } as const;
    expect(checkProposalScope(doc, { kind: "component", componentId: replace.componentId }, [replace]).ok).toBe(false);
    expect(checkProposalScope(doc, { kind: "page", pageId: HOME }, [replace]).ok).toBe(true);
    const result = applyStudioEdit(doc, { baseRevision: 0, ops: [
      { op: "removeComponent", componentId: "cmp_toggle" },
      replace,
    ] });
    expect(result).toMatchObject({ ok: true, doc: { queries: { [QUERY]: { filters: [{ field: "category" }] } } } });
  });
});

describe("Shared data, navigation and map pins", () => {
  const chart = { type: "widget", kind: "lineChart", label: "Cost", query: QUERY, labelField: "name", valueField: "cost" } as const;
  const doc = build({ cmp_map1: map, cmp_chart: chart }, { [QUERY]: list });

  test("one list can feed a chart and a map, including synthetic paths and values", () => {
    expect(validateApp(doc)).toMatchObject({ publishable: true });
    expect(componentQueryRefs(map)).toEqual([QUERY]);
    expect(studioFieldBindings(map).map(([, field]) => field)).toEqual(expect.arrayContaining(["point.lat", "point.lng", "name", "status"]));
    const result = sampleQueryResults(doc, HOME, { rows: 4 })[QUERY];
    if (result?.status !== "ok") throw new Error("Expected sample rows");
    expect(typeof result.rows[0]?.cost).toBe("number");
    expect(studioMapPins(map, result.rows)).toHaveLength(5);
    expect(applyStudioOps(doc, [{ op: "removeQuery", queryId: QUERY }])).toMatchObject({ ok: false });
    const removeMap: StudioOp = { op: "removeComponent", componentId: "cmp_map1" };
    expect(applyStudioOps(doc, [removeMap])).toMatchObject({ ok: true, doc: { queries: { [QUERY]: list } } });
    const last = applyStudioOps(doc, [removeMap, { op: "removeComponent", componentId: "cmp_chart" }]);
    expect(last.ok && last.doc.queries).toEqual({});
  });

  test("manual pins precede valid row pins, explicit styles win and links have row context", () => {
    const row = { id: 7, point: { lat: "45.4", lng: 0 }, status: "pickup", name: "Market" };
    const pins = studioMapPins(map, [row, { point: { lat: "", lng: 0 } }, { point: { lat: 1, lng: 181 } }]);
    expect(pins).toMatchObject([{ color: "#ff00ff", icon: "home" }, { lat: 45.4, lng: 0, icon: "truck", label: "Market", row }]);
    expect(studioMapPins(map, Array(200).fill(row))).toHaveLength(STUDIO_LIMITS.maxPins);
    const link = { kind: "page", pageId: DETAIL, params: { id: { row: "id" } } } as const;
    const app = build({ cmp_map1: { ...map, link } }, doc.queries);
    app.pages[DETAIL]!.params = { id: { type: "id" } };
    expect(validateApp(app)).toMatchObject({ publishable: true, disconnectedPageIds: [] });
    expect(resolveLink(app, link, { params: {}, row: pins[1]?.row })).toMatchObject({ params: { id: 7 } });
    const result = applyStudioOps(app, [{ op: "removePage", pageId: DETAIL }]);
    expect(result.ok && result.doc.components.cmp_map1).toEqual(map);
    expect(codes(build({ cmp_link: { type: "widget", kind: "button", action: "link", label: "Go", link } }))).toContain("row_outside_row_context");
  });

  test("unloaded, unknown, cross-page and wrong-kind bindings are caught", () => {
    expect(codes(build(doc.components, { [QUERY]: { ...list, fields: ["name"] } }))).toContain("field_not_loaded");
    expect(codes(build(doc.components, { [QUERY]: { ...list, pageId: DETAIL } }))).toContain("cross_page_ref");
    const metadata = StudioConnectionMetadataSchema.parse({
      connection: "shop", fetchedAt: "2026-01-01T12:00:00Z",
      resources: [{ resource: "orders", columns: [{ name: "name" }] }], tools: [{ name: "records_query" }],
    });
    const issues = validateApp(doc, { metadata: [metadata] }).issues;
    expect(issues.some((i) => i.code === "unknown_field" && i.path === "components.cmp_map1.latField")).toBe(true);
    expect(codes(build(doc.components, { [QUERY]: { ...list, kind: "lookup", via: { field: "id", parentField: "id", parent: "qry_other" } } }))).toContain("wrong_query_kind");
  });
});

describe("Reusable custom definitions", () => {
  const doc = build({ cmp_card: instance }, {}, { [DEF]: definition });
  const update: StudioOp = { ...define, definition: { ...definition, layout: "grid" } };
  const anchor = { kind: "component", componentId: "cmp_card" } as const;

  test("typed property defaults, instance overrides and record bindings compose without scripts", () => {
    const bound: StudioCustomComponent = { ...instance, query: QUERY, fields: { amount: "sales.total" } };
    const app = build({ cmp_card: bound }, { [QUERY]: {
      kind: "get", pageId: HOME, connection: "shop", resource: "orders", id: { const: 1 },
    } }, { [DEF]: definition });
    expect(validateApp(app).publishable).toBe(true);
    expect(resolveStudioProps(definition, bound, { sales: { total: 13 } })).toEqual({ title: "Sales", amount: 13 });
    expect(resolveStudioProps(definition, bound, { sales: { total: "no" } })).toEqual({ title: "Sales", amount: 0 });
    expect(codes(build({ cmp_card: instance }))).toContain("dangling_ref");
    expect(codes(build({ cmp_card: { ...instance, props: { amount: "invalid", missing: true } } }, {}, doc.definitions)))
      .toEqual(expect.arrayContaining(["wrong_prop_type", "unknown_prop"]));
    expect(StudioOpSchema.safeParse({ ...define, definition: { ...definition, parts: [{ kind: "text", script: "run" }] } }).success).toBe(false);
    expect(StudioOpSchema.safeParse({ ...define, definition: { ...definition, props: { title: { type: "number", default: "wrong" } } } }).success).toBe(false);
  });

  test("an anchored edit can create or update its own definition, shared edits need app scope", () => {
    expect(checkProposalScope(doc, anchor, [update]).ok).toBe(true);
    const blank = build({ cmp_card: { type: "widget", kind: "markdown", label: "Note", text: "" } });
    expect(checkProposalScope(blank, anchor, [define]).ok).toBe(false);
    expect(checkProposalScope(blank, anchor, [define, { op: "updateComponent", componentId: anchor.componentId, component: instance }]).ok).toBe(true);
    const shared = build({ cmp_card: instance, cmp_copy: instance }, {}, doc.definitions);
    expect(checkProposalScope(shared, anchor, [update]).ok).toBe(false);
    expect(checkProposalScope(shared, { kind: "page", pageId: HOME }, [update]).ok).toBe(false);
    expect(checkProposalScope(shared, { kind: "app" }, [update]).ok).toBe(true);
    const remove: StudioOp = { op: "removeDefinition", definitionId: DEF };
    expect(applyStudioOps(doc, [remove])).toMatchObject({ ok: false });
    const result = applyStudioEdit(doc, { baseRevision: 0, ops: [{ op: "removeComponent", componentId: anchor.componentId }, remove] });
    expect(result.ok && result.doc.definitions).toEqual({});
  });
});
