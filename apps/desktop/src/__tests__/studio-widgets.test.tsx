import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  type AppDoc,
  AppDocSchema,
  type ComponentId,
  createBlankApp,
  createStudioComponent,
  createStudioDefinition,
  type DefinitionId,
  type PageId,
  type QueryId,
  readField,
  STUDIO_COMPONENT_CATALOG,
  type StudioComponent,
  type StudioConnectionMetadata,
  type StudioLivePageResult,
  type StudioQuery,
  type StudioQueryResult,
  validateApp,
} from "@helm/protocol";
import type { StudioApi } from "../views/studio/api";
import { COMPONENT_LABEL, componentTitle, newComponentFor, samplePageRun } from "../views/studio/model";
import { componentIcon, PageView, type ViewMode } from "../views/studio/PageView";
import { PageRunner } from "../views/studio/runner";
import { studioSampleRows } from "../views/studio/starters";
import { chartPoints, kanbanColumns, placeholderRows } from "../views/studio/widget-data";

const NOW = Date.UTC(2026, 11, 12, 15, 0, 0);
const HOME = "pg_home0001" as PageId;
const DETAILS = "pg_details01" as PageId;
const APP = "app_widgets01";
const DEF = "def_summary01" as DefinitionId;
const LIST = "qry_orders01" as QueryId;
const CONN = "ops-db";

const cmp = (name: string) => `cmp_${name}` as ComponentId;

function makeDoc(components: Record<string, StudioComponent>, opts: { queries?: Record<string, StudioQuery>; order?: string[]; extra?: Partial<AppDoc> } = {}): AppDoc {
  const base = createBlankApp({ name: "Widgets", id: APP, homePageId: HOME });
  return AppDocSchema.parse({
    ...base,
    pages: {
      [HOME]: { name: "Home", components: opts.order ?? Object.keys(components) },
      [DETAILS]: { name: "Order details", params: { recordId: { type: "id" } }, components: [], returnTo: HOME },
    },
    components,
    queries: opts.queries ?? {},
    definitions: { [DEF]: createStudioDefinition("Weekly summary") },
    ...opts.extra,
  });
}

const orders = (extra: Partial<Extract<StudioQuery, { kind: "list" }>> = {}): StudioQuery =>
  ({ kind: "list", pageId: HOME, connection: CONN, resource: "orders", fields: ["id", "name", "status", "total_amount"], pageSize: 25, ...extra });

const noApi = {} as StudioApi;

function sampleRunner(doc: AppDoc, metadata: StudioConnectionMetadata[] = []) {
  return new PageRunner({ api: noApi, mode: "sample", docFor: (id) => (id === doc.id ? doc : undefined), now: () => NOW, metadata: () => metadata }, { appId: doc.id, pageId: HOME });
}

async function liveRunner(doc: AppDoc, results: Record<string, StudioQueryResult>) {
  const calls: unknown[] = [];
  const api = {
    livePage: async (input: unknown): Promise<StudioLivePageResult> => {
      calls.push(input);
      return { appId: doc.id, pageId: HOME, revision: doc.revision, now: new Date(NOW).toISOString(), params: {}, calls: Object.keys(results).length, results: results as StudioLivePageResult["results"], actions: {} };
    },
  } as unknown as StudioApi;
  const runner = new PageRunner({ api, mode: "live", docFor: (id) => (id === doc.id ? doc : undefined), now: () => NOW }, { appId: doc.id, pageId: HOME });
  await runner.load();
  return { runner, calls };
}

function render(runner: PageRunner, mode: ViewMode, extra: { onAsk?: (id: ComponentId) => void } = {}) {
  return renderToStaticMarkup(<PageView runner={runner} state={runner.getSnapshot()} mode={mode} {...extra} />);
}

const rowsOf = (runner: PageRunner, queryId: QueryId) => {
  const result = runner.current.run?.results[queryId];
  if (result?.status !== "ok") throw new Error(`query ${queryId} is ${result?.status}`);
  return result.rows;
};

// ---------------------------------------------------------------------------

describe("Studio registry renders in every mode", () => {
  for (const entry of STUDIO_COMPONENT_CATALOG) {
    test(`${entry.type} (${entry.label}) renders unbound in Edit, Preview and Live`, () => {
      const component = createStudioComponent(entry.type, HOME, DEF);
      const doc = makeDoc({ [cmp("subject01")]: component });
      expect(validateApp(doc).issues.filter((i) => i.severity === "error")).toEqual([]);
      for (const mode of ["edit", "preview", "live"] as const) {
        const html = render(sampleRunner(doc), mode, mode === "edit" ? { onAsk: () => {} } : {});
        expect(html).toContain(`data-studio-page="${HOME}"`);
        expect(html).not.toMatch(/configure/i);
        expect(html).not.toContain("<script");
        if (entry.group === "Inputs" || entry.group === "Choices") expect(html).toContain(component.type === "widget" ? component.label : "");
        if (entry.group === "Charts") expect(html).toContain(mode === "live" ? "isn’t connected to data yet" : "data-studio-chart");
      }
    });
  }

  test("component icons, labels and titles cover every component type", () => {
    const doc = makeDoc({ [cmp("chart0001")]: createStudioComponent("barChart", HOME), [cmp("custom001")]: createStudioComponent("custom", HOME, DEF) });
    for (const type of Object.keys(COMPONENT_LABEL) as (keyof typeof COMPONENT_LABEL)[]) expect(componentIcon(type)).toBeDefined();
    expect(componentTitle(doc, cmp("chart0001"))).toBe("Bar chart");
    expect(componentTitle(doc, cmp("custom001"))).toBe("Weekly summary");
    expect(newComponentFor("kanban", doc, HOME)).toMatchObject({ type: "widget", kind: "kanban" });
    expect(newComponentFor("custom", doc, HOME)).toMatchObject({ type: "custom", definitionId: DEF });
    expect(newComponentFor("table", doc, HOME)).toEqual({ type: "table", columns: [] });
  });

  test("unbound collections show realistic sample rows in Edit and Preview but never in Live", () => {
    const doc = makeDoc({ [cmp("board0001")]: createStudioComponent("kanban", HOME), [cmp("chart0001")]: createStudioComponent("lineChart", HOME) });
    const preview = render(sampleRunner(doc), "preview");
    expect(preview).toContain("Renew vendor contract");
    expect(preview).toContain("In progress");
    expect(preview).toContain("Jun");
    const live = render(sampleRunner(doc), "live");
    expect(live).not.toContain("Renew vendor contract");
    expect(live).toContain("isn’t connected to data yet");
  });

  test("Edit offers Ask (never Configure) on unbound tables, details and collections", () => {
    const doc = makeDoc({ [cmp("table0001")]: { type: "table", columns: [] }, [cmp("detail001")]: { type: "detail", fields: [] }, [cmp("list00001")]: createStudioComponent("list", HOME) });
    const html = render(sampleRunner(doc), "edit", { onAsk: () => {} });
    expect(html.match(/Ask to connect it/g)?.length).toBe(3);
    expect(html).not.toMatch(/configure|Describe it/i);
    expect(render(sampleRunner(doc), "preview")).not.toContain("Ask to connect it");
  });
});

describe("Studio controls feed query filters", () => {
  const multiselect = cmp("statuses1");
  const range = cmp("dates0001");
  const search = cmp("search001");
  const doc = makeDoc({
    [multiselect]: { type: "widget", kind: "multiselect", label: "Status", options: [{ label: "Open", value: "Open" }, { label: "Done", value: "Done" }, { label: "Blocked", value: "Blocked" }] },
    [range]: { type: "widget", kind: "dateRange", label: "Created" },
    [search]: { type: "widget", kind: "search", label: "Find orders", placeholder: "Search orders" },
    [cmp("reset0001")]: { type: "widget", kind: "button", label: "Reset filters", action: "reset" },
    [cmp("list00001")]: { type: "widget", kind: "list", label: "Orders", query: LIST, labelField: "name", categoryField: "status", valueField: "total_amount" },
  }, {
    queries: {
      [LIST]: orders({
        fields: ["id", "name", "status", "total_amount", "created_at"],
        filters: [
          { field: "status", op: "in", value: { input: multiselect, key: "value" } },
          { field: "created_at", op: "gte", value: { input: range, key: "start" } },
          { field: "created_at", op: "lte", value: { input: range, key: "end" } },
          { field: "name", op: "ilike", value: { input: search, key: "value" } },
        ],
      }),
    },
  });

  test("a multiselect stores a typed list, filters with in, and Reset clears every control", () => {
    const runner = sampleRunner(doc);
    const all = rowsOf(runner, LIST);
    expect(new Set(all.map((r) => r.status)).size).toBeGreaterThan(2);
    expect(render(runner, "preview")).toMatch(/<button type="button" class="[^"]*" disabled="" title="No filters to reset">/);
    runner.setInput(multiselect, "value", ["Open", "Done"]);
    expect(runner.current.state.inputs?.[multiselect]).toEqual({ value: ["Open", "Done"] });
    const filtered = rowsOf(runner, LIST);
    expect(filtered.length).toBeGreaterThan(0);
    expect(filtered.length).toBeLessThan(all.length);
    for (const row of filtered) expect(["Open", "Done"]).toContain(row.status as string);
    const html = render(runner, "preview");
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain("2 selected");
    expect(html).not.toContain("No filters to reset");

    runner.setInput(multiselect, "value", []);
    expect(runner.current.state.inputs?.[multiselect]).toBeUndefined();
    runner.setInput(multiselect, "value", ["Blocked"]);
    runner.setInput(search, "value", "a");
    runner.resetInputs();
    expect(runner.current.state.inputs).toEqual({});
    expect(rowsOf(runner, LIST)).toEqual(all);
  });

  test("a date range writes start and end keys and bounds the list", () => {
    const runner = sampleRunner(doc);
    const all = rowsOf(runner, LIST);
    const dates = all.map((r) => String(r.created_at)).sort();
    runner.setInput(range, "start", dates[1]!.slice(0, 10));
    runner.setInput(range, "end", dates[3]!);
    expect(runner.current.state.inputs?.[range]).toEqual({ start: dates[1]!.slice(0, 10), end: dates[3]! });
    const bounded = rowsOf(runner, LIST);
    expect(bounded.length).toBeGreaterThan(0);
    expect(bounded.length).toBeLessThan(all.length);
    runner.clearInputs(range);
    expect(rowsOf(runner, LIST)).toEqual(all);
  });

  test("a same-day range includes timestamps on that date, with the original date still shown in both inputs", () => {
    const runner = sampleRunner(doc);
    const all = rowsOf(runner, LIST);
    const day = String(all[1]!.created_at).slice(0, 10);
    const expected = all.filter((r) => String(r.created_at).startsWith(day + "T"));
    expect(expected.length).toBeGreaterThan(0);
    expect(expected.length).toBeLessThan(all.length);
    runner.setInput(range, "start", day);
    runner.setInput(range, "end", day);
    expect(rowsOf(runner, LIST)).toEqual(expected);
    expect(runner.current.state.inputs?.[range]).toEqual({ start: day, end: day });
  });

  test("a list value from a non-multiselect control fails like Live instead of filtering", () => {
    const select = cmp("select001");
    const bad = makeDoc({ [select]: { type: "widget", kind: "select", label: "Status", options: [{ label: "Open", value: "Open" }] } }, {
      queries: { [LIST]: orders({ filters: [{ field: "status", op: "in", value: { input: select, key: "value" } }] }) },
    });
    const run = samplePageRun(bad, HOME, { now: NOW, state: { inputs: { [select]: { value: ["Open"] } } } });
    expect(run.results[LIST]).toMatchObject({ status: "error" });
  });

  test("Refresh re-runs the page in Live with its current inputs, and Live never shows sample rows", async () => {
    const live = makeDoc({
      [cmp("refresh01")]: { type: "widget", kind: "button", label: "Refresh", action: "refresh", tone: "accent" },
      [cmp("list00001")]: { type: "widget", kind: "list", label: "Orders", query: LIST, labelField: "name" },
      [cmp("chart0001")]: { type: "widget", kind: "barChart", label: "Revenue" },
    }, { queries: { [LIST]: orders() } });
    const { runner, calls } = await liveRunner(live, { [LIST]: { status: "ok", rows: [{ id: 7, name: "Acme rollout" }], page: 1, pageSize: 25, hasMore: false } });
    const html = render(runner, "live");
    expect(html).toContain("Acme rollout");
    expect(html).not.toContain("Jun");
    expect(html).toContain("isn’t connected to data yet");
    await runner.refresh();
    expect(calls.length).toBe(2);
  });

  test("a failed query shows its error on the widget", async () => {
    const live = makeDoc({ [cmp("list00001")]: { type: "widget", kind: "cards", label: "Orders", query: LIST, labelField: "name" } }, { queries: { [LIST]: orders() } });
    const { runner } = await liveRunner(live, { [LIST]: { status: "error", message: "field secret is hidden" } });
    const html = render(runner, "live");
    expect(html).toContain("The server couldn’t load this.");
    expect(html).toContain("field secret is hidden");
  });
});

describe("Studio bindings, displays and custom compositions", () => {
  test("charts, Kanban, stats and choices read their bound fields", () => {
    const choices = "qry_regions1" as QueryId;
    const doc = makeDoc({
      [cmp("chart0001")]: { type: "widget", kind: "barChart", label: "Revenue by order", query: LIST, labelField: "name", valueField: "total_amount" },
      [cmp("board0001")]: { type: "widget", kind: "kanban", label: "Pipeline", query: LIST, labelField: "name", categoryField: "status" },
      [cmp("stat00001")]: { type: "widget", kind: "stat", label: "Top order", query: LIST, valueField: "total_amount", unit: "USD" },
      [cmp("region001")]: { type: "widget", kind: "segmented", label: "Region", query: choices, labelField: "region", valueField: "region" },
    }, { queries: { [LIST]: orders(), [choices]: { kind: "list", pageId: HOME, connection: CONN, resource: "regions", fields: ["id", "region"] } } });
    const runner = sampleRunner(doc);
    const rows = rowsOf(runner, LIST);
    const points = chartPoints(rows, "name", "total_amount");
    expect(points.length).toBe(rows.length);
    expect(points.every((p) => Number.isFinite(p.value))).toBe(true);
    const columns = kanbanColumns(rows, "status");
    expect(columns.length).toBeGreaterThan(1);
    const html = render(runner, "preview");
    for (const column of columns) expect(html).toContain(column.label);
    expect(html).toContain(String(rows[0]!.name));
    expect(html).toContain("USD");
    expect(html).toContain('role="radiogroup" aria-label="Region"');
    expect(html).toContain("West");
  });

  test("custom components resolve typed props from overrides and bound rows", () => {
    const doc = makeDoc({
      [cmp("custom001")]: { type: "custom", definitionId: DEF, query: LIST, props: { title: "This week" }, fields: { amount: "total_amount" } },
      [cmp("custom002")]: { type: "custom", definitionId: DEF, props: { title: "Static", amount: 1234 } },
    }, { queries: { [LIST]: orders() } });
    const runner = sampleRunner(doc);
    const first = rowsOf(runner, LIST)[0]!;
    const html = render(runner, "preview");
    expect(html).toContain("This week");
    expect(html).toContain(`>${(first.total_amount as number).toLocaleString("en-US")}<`);
    expect(html).toContain("Static");
    expect(html).toContain("1,234");
    expect(html).toContain('data-studio-custom="def_summary01"');
    const missing = makeDoc({ [cmp("custom001")]: { type: "custom", definitionId: DEF } }, { extra: { definitions: {} } });
    expect(render(sampleRunner(missing), "edit", { onAsk: () => {} })).toContain("definition was removed");
  });

  test("markdown renders formatting without links, images or HTML; images load only in Live", async () => {
    const doc = makeDoc({
      [cmp("notes0001")]: { type: "widget", kind: "markdown", label: "Notes", text: "**Bold** [site](https://evil.example) ![x](https://img.example/a.png) <script>alert(1)</script>" },
      [cmp("image0001")]: { type: "widget", kind: "image", label: "Store front", src: "https://images.example.com/store.png", height: 120 },
    });
    const preview = render(sampleRunner(doc), "preview");
    expect(preview).toContain("<strong>Bold</strong>");
    expect(preview).not.toContain("href=");
    expect(preview).not.toContain("<img");
    expect(preview).not.toContain("<script");
    expect(preview).toContain("images.example.com · loads in Live");
    const { runner } = await liveRunner(doc, {});
    expect(render(runner, "live")).toContain('<img src="https://images.example.com/store.png"');
  });

  test("list rows and link buttons follow links with row params in Preview, stay inert in Edit", async () => {
    const link = { kind: "page" as const, pageId: DETAILS, params: { recordId: { row: "id" } } };
    const doc = makeDoc({
      [cmp("list00001")]: { type: "widget", kind: "list", label: "Orders", query: LIST, labelField: "name", link },
      [cmp("button001")]: { type: "widget", kind: "button", label: "Back home", action: "link", link: { kind: "page", pageId: HOME } },
    }, { queries: { [LIST]: orders() } });
    const runner = sampleRunner(doc);
    const edit = render(runner, "edit");
    expect(edit).toContain('aria-disabled="true"');
    expect(edit).toContain("Opens Order details in Preview and Live");
    const preview = render(runner, "preview");
    expect(preview).toContain("Opens Order details");
    expect(preview).not.toContain('aria-disabled="true"');
    const row = rowsOf(runner, LIST)[1]!;
    expect(await runner.follow(link, { row })).toBe(true);
    expect(runner.current).toMatchObject({ pageId: DETAILS, params: { recordId: row.id } });
    expect(runner.back()).toBe(true);
    expect(runner.current.pageId).toBe(HOME);
  });

  test("controls render accessible SSR markup across inputs and choices", () => {
    const doc = makeDoc({
      [cmp("switch001")]: { type: "widget", kind: "switch", label: "Only mine" },
      [cmp("rating001")]: { type: "widget", kind: "rating", label: "Score", max: 5 },
      [cmp("slider001")]: { type: "widget", kind: "slider", label: "Budget", min: 0, max: 500, step: 10 },
      [cmp("radio0001")]: { type: "widget", kind: "radio", label: "Size", options: [{ label: "Small", value: 1 }, { label: "Large", value: 2 }] },
      [cmp("color0001")]: { type: "widget", kind: "color", label: "Accent" },
    });
    const runner = sampleRunner(doc);
    runner.setInput(cmp("rating001"), "value", 4);
    runner.setInput(cmp("radio0001"), "value", 2);
    runner.setInput(cmp("switch001"), "value", true);
    const html = render(runner, "preview");
    expect(html).toContain('role="switch" aria-checked="true"');
    expect(html).toContain("4 of 5");
    expect(html).toContain('type="range"');
    expect(html).toMatch(/<input type="radio"[^>]*checked=""[^>]*\/><span[^>]*>Large/);
    expect(html).toContain('type="color"');
    expect(runner.current.state.inputs?.[cmp("radio0001")]).toEqual({ value: 2 });
  });
});

describe("Studio sample data accuracy", () => {
  test("generic rows honour constant in/eq filters (only the statuses asked for)", () => {
    const doc = makeDoc({ [cmp("table0001")]: { type: "table", query: LIST, columns: [{ label: "Status", field: "status" }] } }, {
      queries: { [LIST]: orders({ filters: [{ field: "status", op: "in", value: { const: ["delivered", "undelivered"] } }, { field: "region", op: "eq", value: { const: "West" } }], fields: ["id", "name", "status", "region"] }) },
    });
    const rows = studioSampleRows(doc, LIST, {}, NOW);
    expect(rows.length).toBeGreaterThan(3);
    expect(new Set(rows.map((r) => r.status))).toEqual(new Set(["delivered", "undelivered"]));
    expect(rows.every((r) => r.region === "West")).toBe(true);
    const run = samplePageRun(doc, HOME, { now: NOW });
    const ok = run.results[LIST] as Extract<StudioQueryResult, { status: "ok" }>;
    expect(new Set(ok.rows.map((r) => r.status))).toEqual(new Set(["delivered", "undelivered"]));
  });

  test("generic rows follow discovered metadata enums and ranges", () => {
    const doc = makeDoc({}, {
      queries: { [LIST]: orders({ fields: ["id", "priority", "total_amount"], filters: [{ field: "total_amount", op: "gt", value: { const: 500 } }] }) },
    });
    const metadata: StudioConnectionMetadata[] = [{
      connection: CONN, fetchedAt: new Date(NOW).toISOString(), tools: [],
      resources: [{ resource: "orders", columns: [{ name: "id", type: "integer" }, { name: "priority", type: "text" }, { name: "total_amount", type: "numeric" }], enums: { priority: ["P1", "P2", "P3"] }, includes: [], scopes: [], extraFields: [] }],
    }];
    const rows = studioSampleRows(doc, LIST, {}, NOW, metadata);
    expect(rows.length).toBeGreaterThan(3);
    for (const row of rows) {
      expect(["P1", "P2", "P3"]).toContain(row.priority as string);
      expect(row.total_amount as number).toBeGreaterThan(500);
    }
    const run = samplePageRun(doc, HOME, { now: NOW, metadata });
    expect((run.results[LIST] as Extract<StudioQueryResult, { status: "ok" }>).rows.map((r) => readField(r, "priority"))).toEqual(rows.map((r) => r.priority));
  });

  test("sample rows are deterministic and placeholder rows stay realistic", () => {
    const doc = makeDoc({}, { queries: { [LIST]: orders() } });
    expect(studioSampleRows(doc, LIST, {}, NOW)).toEqual(studioSampleRows(doc, LIST, {}, NOW));
    const names = studioSampleRows(doc, LIST, {}, NOW).map((r) => String(r.name));
    expect(names.some((n) => /^Sample|name \d/.test(n))).toBe(false);
    expect(placeholderRows("kanban").length).toBeGreaterThan(3);
    expect(placeholderRows("textInput")).toEqual([]);
  });
});
