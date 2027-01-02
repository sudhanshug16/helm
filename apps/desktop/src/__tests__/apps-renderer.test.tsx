import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AppDocSchema,
  createBlankApp,
  type ActionId,
  type AppDoc,
  type AppId,
  type AppsActionInput,
  type AppsActionResult,
  type AppsAutoPageResult,
  type AppsPageInput,
  type AppsPageResult,
  type ComponentId,
  type ItemId,
  type PageId,
  type QueryId,
  type StudioColumn,
  type StudioComponent,
  type StudioRow,
} from "@helm/protocol";
import { AppPageView, createAppPageCache, type AppPageApi } from "../views/apps/AppPageView";
import { appMenuPages, findCustomRecordPage } from "../views/apps/auto-nav";
import { cleanPlainError, humanizeState, rowDisplayLabel } from "../views/apps/parts/format";
import { installDom, type as typeInto, type TestDom } from "./helpers/dom";

const NOW = Date.UTC(2026, 11, 15, 15, 30, 0); // Tue Dec 15, 2026 15:30 UTC
const APP_ID = "app_laundry01" as AppId;
const PG_ORDERS = "pg_orders01" as PageId;
const PG_DETAIL = "pg_detail01" as PageId;
const PG_NEW = "pg_neword01" as PageId;
const PG_OPS = "pg_opsbrd01" as PageId;
const PG_UNLINKED = "pg_audit001" as PageId;

const Q_ORDERS = "qry_orders01" as QueryId;
const Q_ORDER_ONE = "qry_order001" as QueryId;
const Q_DRIVERS = "qry_driver01" as QueryId;
const Q_REVENUE = "qry_revenu01" as QueryId;
const Q_ORIENT = "qry_orient01" as QueryId;
const Q_METRICS = "qry_metric01" as QueryId;

const cmp = (s: string) => `cmp_${s}` as ComponentId;
const itm = (s: string) => `itm_${s}` as ItemId;
const actId = (s: string) => `act_${s}` as ActionId;

// ---------------------------------------------------------------------------
// Synthetic FreshFold Laundry fixture (300 orders, drivers, orientations)
// ---------------------------------------------------------------------------

const STATUSES = ["PENDING", "WASHING", "OUT_FOR_DELIVERY", "DELIVERED", "LATE"] as const;
const CUSTOMERS = [
  "Grace Okafor",
  "Mateo Alvarez",
  "Priya Nair",
  "Hannah Lindholm",
  "Devon Brooks",
  "Keiko Takahashi",
  "Omar Farooq",
  "Elena Rossi",
];
const DRIVERS = [
  { id: "drv_01", name: "Samir Patel", zone: "North", lat: 37.7897, lng: -122.4014, active_stops: 6 },
  { id: "drv_02", name: "Rosa Delgado", zone: "Mission", lat: 37.7599, lng: -122.4148, active_stops: 4 },
  { id: "drv_03", name: "Toby Chen", zone: "Marina", lat: 37.8015, lng: -122.4368, active_stops: 5 },
];

function makeLaundryOrders(count = 300): StudioRow[] {
  return Array.from({ length: count }, (_, i) => {
    const num = 1001 + i;
    const status = STATUSES[i % STATUSES.length]!;
    const dueMs = NOW + ((i % 10) - 3) * 3_600_000;
    const row: StudioRow = {
      id: `ord_${num}`,
      order_number: `ORD-${num}`,
      customer_name: CUSTOMERS[i % CUSTOMERS.length]!,
      customer_email: `customer${num}@example.com`,
      status,
      bags: (i % 5) + 1,
      total_usd: Number((18.5 + (i % 12) * 4.25).toFixed(2)),
      due_at: new Date(dueMs).toISOString(),
      driver_name: DRIVERS[i % DRIVERS.length]!.name,
      zone: DRIVERS[i % DRIVERS.length]!.zone,
      notes:
        i % 3 === 0
          ? "Gate code #4482* then ring the second buzzer twice and leave folded bags inside the covered porch."
          : "Standard doorstep drop-off.",
    };
    return row;
  });
}

function makeWideRow(index: number, colCount = 40): StudioRow {
  const row: StudioRow = {
    id: `ord_${1001 + index}`,
    order_number: `ORD-${1001 + index}`,
    customer_name: CUSTOMERS[index % CUSTOMERS.length]!,
    status: STATUSES[index % STATUSES.length]!,
    total_usd: Number((24.5 + index * 1.5).toFixed(2)),
    due_at: new Date(NOW + index * 1_800_000).toISOString(),
  };
  for (let c = 5; c < colCount; c++) {
    row[`metric_${c}`] = c % 2 === 0 ? (index + 1) * (c + 1) : `Zone ${(index + c) % 9}`;
  }
  return row;
}

function makeLaundryDoc(opts: { extraColumns?: number } = {}): AppDoc {
  const base = createBlankApp({ name: "FreshFold Orders", id: APP_ID, homePageId: PG_ORDERS });
  const baseCols: StudioColumn[] = [
    { id: itm("col01"), label: "Order", field: "order_number", format: "mono", sortable: true },
    { id: itm("col02"), label: "Customer", field: "customer_name", format: "text", sortable: true },
    { id: itm("col03"), label: "Status", field: "status", format: "badge", sortable: true },
    { id: itm("col04"), label: "Bags", field: "bags", format: "number", sortable: true },
    { id: itm("col05"), label: "Total", field: "total_usd", format: "number", sortable: true },
    { id: itm("col06"), label: "Due", field: "due_at", format: "datetime", sortable: true },
    { id: itm("col07"), label: "Notes", field: "notes", format: "text" },
  ];

  // Note: protocol schema caps columns at 30 on parse, while TablePart also handles 40 columns at runtime.
  const extraCount = opts.extraColumns ?? 0;
  for (let c = 5; c < 5 + extraCount; c++) {
    baseCols.push({
      id: itm(`xcol${c}`),
      label: `Col ${c}`,
      field: `metric_${c}`,
      format: c % 2 === 0 ? "number" : "text",
    });
  }

  const components: Record<ComponentId, StudioComponent> = {
    [cmp("filters")]: {
      type: "filters",
      fields: [
        { id: itm("flt01"), key: "search", label: "Search orders", input: "text" },
        {
          id: itm("flt02"),
          key: "status",
          label: "Status",
          input: "select",
          options: [
            { label: "Pending", value: "PENDING" },
            { label: "Out for delivery", value: "OUT_FOR_DELIVERY" },
            { label: "Late", value: "LATE" },
          ],
        },
      ],
    },
    [cmp("stat01")]: {
      type: "widget",
      kind: "stat",
      label: "Open orders",
      query: Q_METRICS,
      valueField: "open_orders",
      tone: "accent",
    },
    [cmp("stat02")]: {
      type: "widget",
      kind: "stat",
      label: "Late today",
      query: Q_METRICS,
      valueField: "late_orders",
      tone: "danger",
    },
    [cmp("stat03")]: {
      type: "widget",
      kind: "stat",
      label: "On-time rate",
      query: Q_METRICS,
      valueField: "on_time_pct",
      unit: "%",
      tone: "success",
    },
    [cmp("kpicls")]: {
      type: "columns",
      columns: [
        { id: itm("c001"), span: 4, children: [cmp("stat01")] },
        { id: itm("c002"), span: 4, children: [cmp("stat02")] },
        { id: itm("c003"), span: 4, children: [cmp("stat03")] },
      ],
    },
    [cmp("orders")]: {
      type: "table",
      title: "Orders",
      query: Q_ORDERS,
      columns: baseCols.slice(0, 30),
      rowIdField: "id",
      rowLink: { kind: "page", pageId: PG_DETAIL, params: { recordId: { row: "id" } } },
      rowButtons: [
        {
          id: itm("rbtn1"),
          label: "Message driver",
          tone: "neutral",
          action: {
            id: itm("ract1"),
            label: "Message driver",
            connection: "laundry",
            tool: "orders_message_driver",
            input: { order_id: { row: "id" }, driver: { row: "driver_name" } },
            confirm: {
              title: "Message driver about {{record.order_number}}?",
              message: "Send an alert to {{record.driver_name}}.",
              confirmLabel: "Send message",
            },
          },
        },
      ],
      selection: {},
      batchAction: {
        label: "Mark Out for Delivery",
        connection: "laundry",
        tool: "orders_mark_out_for_delivery",
        input: { order_ids: { selection: true } },
        confirm: {
          title: "Mark {{count}} order(s) Out for Delivery?",
          message: "Drivers will be notified immediately.",
          confirmLabel: "Mark Out for Delivery",
        },
        tone: "accent",
      },
      emptyText: "No orders match these filters.",
    },
    [cmp("chart1")]: {
      type: "widget",
      kind: "barChart",
      label: "Orders by day",
      query: Q_REVENUE,
      labelField: "day",
      valueField: "orders",
      tone: "accent",
    },
    [cmp("map001")]: {
      type: "widget",
      kind: "map",
      label: "Active drivers",
      query: Q_DRIVERS,
      latField: "lat",
      lngField: "lng",
      labelField: "name",
      categoryField: "zone",
      route: "line",
      height: 260,
    },
    // Detail page parts
    [cmp("detail")]: {
      type: "detail",
      query: Q_ORDER_ONE,
      titleField: "order_number",
      fields: [
        { id: itm("df01"), label: "Customer", field: "customer_name" },
        { id: itm("df02"), label: "Status", field: "status", format: "badge" },
        { id: itm("df03"), label: "Email", field: "customer_email", link: { kind: "mailto" } },
        { id: itm("df04"), label: "Bags", field: "bags", format: "number" },
        { id: itm("df05"), label: "Total", field: "total_usd", format: "number" },
        { id: itm("df06"), label: "Due", field: "due_at", format: "datetime" },
        { id: itm("df07"), label: "Driver", field: "driver_name", link: { kind: "record", connection: "laundry", resource: "drivers", id: { row: "driver_name" } } },
        { id: itm("df08"), label: "Delivery notes", field: "notes" },
      ],
      actions: [
        {
          id: itm("da01"),
          label: "Mark Delivered",
          connection: "laundry",
          tool: "orders_update_status",
          input: { order_id: { row: "id" }, status: { const: "DELIVERED" } },
          tone: "accent",
          confirm: { title: "Mark {{record.order_number}} as Delivered?", confirmLabel: "Mark Delivered" },
        },
        {
          id: itm("da02"),
          label: "Message driver",
          connection: "laundry",
          tool: "orders_message_driver",
          input: { order_id: { row: "id" } },
        },
      ],
    },
    [cmp("hist01")]: {
      type: "recordHistory",
      label: "Order history",
      connection: "laundry",
      resource: "orders",
      query: Q_ORDER_ONE,
    },
    [cmp("comm01")]: {
      type: "recordComments",
      label: "Team notes",
      connection: "laundry",
      resource: "orders",
      query: Q_ORDER_ONE,
      allowAdd: true,
    },
    [cmp("dtabs1")]: {
      type: "tabs",
      label: "Record sections",
      tabs: [
        { id: itm("tb01"), label: "Activity", children: [cmp("hist01"), cmp("comm01")] },
        { id: itm("tb02"), label: "Custom widget", children: [cmp("code01")] },
      ],
    },
    [cmp("code01")]: {
      type: "code",
      title: "Bag tag summary",
      html: "<div id='root'>Bag tags</div>",
      js: "window.helmApp.callAction('act_print01', { copies: 2 });",
      sources: { order: Q_ORDER_ONE },
      actions: [actId("print01")],
      height: 180,
      fallback: "Bag tag preview isn’t available offline.",
    },
    // Form page parts
    [cmp("form01")]: {
      type: "form",
      title: "Create order",
      description: "Book a new pickup and assign a driver.",
      connection: "laundry",
      tool: "orders_create",
      submitLabel: "Create order",
      fields: [
        {
          id: itm("ff01"),
          name: "customer_name",
          label: "Customer name",
          input: "text",
          required: true,
          help: "Full name printed on the bag tag.",
          placeholder: "Maya Chen",
        },
        {
          id: itm("ff02"),
          name: "driver_id",
          label: "Driver",
          input: "record",
          help: "Search active drivers by name.",
          lookup: { connection: "laundry", resource: "drivers", labelField: "name", valueField: "id" },
        },
        {
          id: itm("ff03"),
          name: "bags",
          label: "Bag count",
          input: "number",
          required: true,
          defaultValue: 2,
        },
        {
          id: itm("ff04"),
          name: "bag_photo",
          label: "Bag photo",
          input: "photo",
          help: "Optional pickup photo.",
        },
      ],
    },
    // Ops board + calendar page
    [cmp("board1")]: {
      type: "widget",
      kind: "kanban",
      label: "Dispatch board",
      query: Q_ORDERS,
      labelField: "order_number",
      valueField: "customer_name",
      categoryField: "status",
      link: { kind: "page", pageId: PG_DETAIL, params: { recordId: { row: "id" } } },
    },
    [cmp("cal001")]: {
      type: "widget",
      kind: "calendar",
      label: "Orientations",
      query: Q_ORIENT,
      labelField: "title",
      valueField: "starts_at",
      categoryField: "status",
    },
    [cmp("unlnk1")]: {
      type: "widget",
      kind: "heading",
      label: "Audit heading",
      text: "Daily audit summary",
    },
  };

  return AppDocSchema.parse({
    ...base,
    connections: {
      laundry: { name: "FreshFold Laundry", url: "https://laundry.example/mcp", why: "Reads and updates laundry orders and drivers." },
    },
    pages: {
      [PG_ORDERS]: {
        name: "Orders",
        components: [cmp("kpicls"), cmp("filters"), cmp("orders"), cmp("chart1"), cmp("map001")],
      },
      [PG_DETAIL]: {
        name: "Order detail",
        params: { recordId: { type: "id", required: true } },
        components: [cmp("detail"), cmp("dtabs1")],
        returnTo: PG_ORDERS,
      },
      [PG_NEW]: {
        name: "New order",
        components: [cmp("form01")],
      },
      [PG_OPS]: {
        name: "Board & Calendar",
        components: [cmp("board1"), cmp("cal001")],
      },
      [PG_UNLINKED]: {
        name: "Audit",
        components: [cmp("unlnk1")],
      },
    },
    components,
    queries: {
      [Q_ORDERS]: { kind: "list", pageId: PG_ORDERS, connection: "laundry", resource: "orders", pageSize: 25 },
      [Q_METRICS]: { kind: "tool", pageId: PG_ORDERS, connection: "laundry", tool: "orders_metrics" },
      [Q_REVENUE]: { kind: "tool", pageId: PG_ORDERS, connection: "laundry", tool: "orders_daily_counts" },
      [Q_DRIVERS]: { kind: "list", pageId: PG_ORDERS, connection: "laundry", resource: "drivers" },
      [Q_ORDER_ONE]: { kind: "get", pageId: PG_DETAIL, connection: "laundry", resource: "orders", id: { param: "recordId" } },
      [Q_ORIENT]: { kind: "list", pageId: PG_OPS, connection: "laundry", resource: "orientations" },
    },
    actions: {
      [actId("print01")]: {
        label: "Print bag tags",
        connection: "laundry",
        tool: "orders_print_tags",
        input: { copies: { const: 1 } },
        confirm: { title: "Print bag tags?", confirmLabel: "Print" },
      },
    },
  });
}

function makeKeptOrdersPageData(rows: StudioRow[], opts: { total?: number; offline?: boolean } = {}): AppsPageResult {
  return {
    appId: APP_ID,
    pageId: PG_ORDERS,
    docHash: "hash_orders_1",
    fetchedAt: new Date(NOW - 120_000).toISOString(),
    offline: opts.offline ?? false,
    connections: [{ slot: "laundry", name: "FreshFold Laundry", why: "Orders", state: "matched", candidates: [] }],
    warnings: [],
    sources: {
      [Q_METRICS]: {
        queryId: Q_METRICS,
        status: "ok",
        rows: [{ open_orders: 42, late_orders: 5, on_time_pct: 94.2 }],
        fetchedAt: new Date(NOW - 120_000).toISOString(),
      },
      [Q_ORDERS]: {
        queryId: Q_ORDERS,
        status: "ok",
        rows,
        total: opts.total ?? 300,
        page: 1,
        pageSize: rows.length,
        hasMore: (opts.total ?? 300) > rows.length,
        fetchedAt: new Date(NOW - 120_000).toISOString(),
      },
      [Q_REVENUE]: {
        queryId: Q_REVENUE,
        status: "ok",
        rows: [
          { day: "Mon", orders: 48 },
          { day: "Tue", orders: 62 },
          { day: "Wed", orders: 55 },
          { day: "Thu", orders: 71 },
          { day: "Fri", orders: 84 },
        ],
      },
      [Q_DRIVERS]: {
        queryId: Q_DRIVERS,
        status: "ok",
        rows: DRIVERS,
      },
    },
  };
}

function makeStubApi(overrides: Partial<AppPageApi> = {}): AppPageApi {
  return {
    page: async (input: AppsPageInput): Promise<AppsPageResult> => ({
      appId: input.appId,
      pageId: input.pageId,
      docHash: "hash",
      fetchedAt: new Date(NOW).toISOString(),
      offline: false,
      sources: {},
      connections: [],
      warnings: [],
    }),
    action: async (input: AppsActionInput): Promise<AppsActionResult> => ({
      ok: true,
      status: input.dryRun ? "dry_run" : "done",
      requestId: input.requestId,
      message: "Done.",
    }),
    autoPage: async (): Promise<AppsAutoPageResult> => {
      const autoDoc = createBlankApp({ name: "Driver", id: "app_autodrv1" as AppId, homePageId: "pg_autodrv1" as PageId });
      return { doc: autoDoc, pageId: autoDoc.homePageId, sources: {}, connections: [] };
    },
    promoteAutoPage: async () => {
      throw new Error("not used");
    },
    recordHistory: async () => ({
      items: [
        {
          id: "h1",
          at: new Date(NOW - 300_000).toISOString(),
          by: "Dana Ops",
          summary: "Marked Out for Delivery",
          details: { status: "WASHING → OUT_FOR_DELIVERY" },
        },
      ],
    }),
    recordComments: async (input) => ({
      items: [
        { id: "c1", at: new Date(NOW - 600_000).toISOString(), by: "Samir Patel", text: "Customer asked for afternoon drop-off." },
        ...(input.addText ? [{ id: "c2", at: new Date(NOW).toISOString(), by: "Me", text: input.addText }] : []),
      ],
    }),
    flagIssue: async () => ({ issueId: "iss_01", queuedForHub: true }),
    bindSlot: async () => ({ slotBindings: {} }),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("AppPageView pure navigation & formatting", () => {
  test("appMenuPages includes Home, top-level pages, and any unlinked page so every page is reachable", () => {
    const doc = makeLaundryDoc();
    const menu = appMenuPages(doc);
    const ids = menu.map((m) => m.pageId);
    expect(ids).toContain(PG_ORDERS);
    expect(ids).toContain(PG_NEW);
    expect(ids).toContain(PG_OPS);
    expect(ids).toContain(PG_UNLINKED);
    expect(ids).not.toContain(PG_DETAIL); // requires recordId param and is linked from table
    expect(menu.find((m) => m.pageId === PG_UNLINKED)?.unlinked).toBe(true);
  });

  test("findCustomRecordPage resolves custom detail page and falls back to undefined for auto: pages", () => {
    const doc = makeLaundryDoc();
    expect(findCustomRecordPage(doc, "laundry", "orders", "detail")).toEqual({
      pageId: PG_DETAIL,
      idParamName: "recordId",
    });
    expect(findCustomRecordPage(doc, "laundry", "drivers", "detail")).toBeUndefined();
  });

  test("rowDisplayLabel preserves mono order IDs alongside customer names (fixes UX fault #16)", () => {
    const doc = makeLaundryDoc();
    const table = doc.components[cmp("orders")] as Extract<StudioComponent, { type: "table" }>;
    const row = makeLaundryOrders(1)[0]!;
    const label = rowDisplayLabel(doc, table, row, {}, NOW);
    expect(label).toBe("ORD-1001 · Grace Okafor");
  });

  test("humanizeState and cleanPlainError produce plain English without garbled field prose (fixes UX fault #8)", () => {
    expect(humanizeState("OUT_FOR_DELIVERY")).toBe("Out for delivery");
    expect(
      cleanPlainError("Unknown field: due_at was renamed to promised_at (fields: due_at, to, promised_at, in, API)"),
    ).toBe("Unknown field: due_at was renamed to promised_at");
  });
});

describe("AppPageView SSR & interactive DOM behavior", () => {
  let dom: TestDom;

  beforeEach(async () => {
    dom = await installDom();
  });

  afterEach(async () => {
    await dom.cleanup();
    await dom.restore();
  });

  test("first paint of a six-part page from kept answers has everything and zero skeletons", async () => {
    const doc = makeLaundryDoc();
    const rows = makeLaundryOrders(25);
    const kept = makeKeptOrdersPageData(rows, { total: 300 });
    const cache = createAppPageCache();

    // Warm up React DOM reconciler once (measures steady-state mount latency, not cold module JIT).
    const warmup = await dom.mount(<AppPageView doc={doc} initialData={kept} cache={cache} now={NOW} />);
    await warmup.unmount();

    const t0 = performance.now();
    const view = await dom.mount(
      <AppPageView doc={doc} initialData={kept} cache={cache} now={NOW} />,
    );
    const elapsedMs = performance.now() - t0;

    // A slow shared machine needs half a second.
    expect(elapsedMs).toBeLessThan(2_000);
    // Zero skeletons on mount from kept answers!
    expect(view.container.querySelector("[data-table-skeleton]")).toBeNull();
    // All six parts rendered (3 stats inside columns + filters + table + chart + map).
    expect(view.container.querySelectorAll('[data-app-part="stat"]').length).toBe(3);
    expect(view.container.querySelector('[data-app-part="filters"]')).not.toBeNull();
    expect(view.container.querySelector('[data-app-part="table"]')).not.toBeNull();
    expect(view.container.querySelector('[data-app-part="chart"]')).not.toBeNull();
    expect(view.container.querySelector('[data-app-part="map"]')).not.toBeNull();
    // Shows total count & humanized status badge (never raw OUT_FOR_DELIVERY).
    expect(view.container.textContent).toContain("1–25 of 300");
    expect(view.container.textContent).toContain("Out for delivery");
    expect(view.container.textContent).not.toContain("OUT_FOR_DELIVERY");
  });

  test("handles 300 rows and 40 columns smoothly with virtualization, sticky header, right-aligned numbers, and arrow keys", async () => {
    const doc = makeLaundryDoc();
    // Inject 40 columns into the table component directly to verify 40-column rendering.
    const tableComp = doc.components[cmp("orders")] as Extract<StudioComponent, { type: "table" }>;
    const fortyCols: StudioColumn[] = [
      { id: itm("w001"), label: "Order", field: "order_number", format: "mono", sortable: true },
      { id: itm("w002"), label: "Customer", field: "customer_name", format: "text", sortable: true },
      { id: itm("w003"), label: "Status", field: "status", format: "badge", sortable: true },
      { id: itm("w004"), label: "Total", field: "total_usd", format: "number", sortable: true },
      { id: itm("w005"), label: "Due", field: "due_at", format: "datetime" },
      ...Array.from({ length: 35 }, (_, i): StudioColumn => ({
        id: itm(`w0${i + 10}`),
        label: `Field ${i + 6}`,
        field: `metric_${i + 5}`,
        format: i % 2 === 0 ? "number" : "text",
      })),
    ];
    const wideDoc: AppDoc = {
      ...doc,
      components: {
        ...doc.components,
        [cmp("orders")]: { ...tableComp, columns: fortyCols },
      },
    };
    const rows300 = Array.from({ length: 300 }, (_, i) => makeWideRow(i, 40));
    const kept = makeKeptOrdersPageData(rows300, { total: 300 });
    const cache = createAppPageCache();

    const t0 = performance.now();
    const view = await dom.mount(<AppPageView doc={wideDoc} initialData={kept} cache={cache} now={NOW} />);
    const elapsedMs = performance.now() - t0;
    // All 12,000 cells would take many seconds; a busy computer needs up to one for the visible ones.
    expect(elapsedMs).toBeLessThan(2_500);

    // 40 data headers + selection + actions sticky columns
    const ths = view.container.querySelectorAll("thead th");
    expect(ths.length).toBe(42);
    // Sticky thead
    expect(view.container.querySelector("thead")?.className).toContain("sticky top-0");
    // Virtualized: renders a window of rows + bottom spacer instead of all 300 DOM rows at once
    const renderedRows = view.container.querySelectorAll("tbody tr[data-row-index]");
    expect(renderedRows.length).toBeLessThan(60);
    expect(view.container.querySelector('tr[data-virtual-spacer="bottom"]')).not.toBeNull();
    // Numbers right-aligned
    const totalHeader = [...ths].find((th) => th.textContent?.includes("Total"));
    expect(totalHeader?.className).toContain("text-right");

    // Keyboard ArrowDown moves to row 1, Enter opens detail page, Escape goes back!
    const row0 = view.container.querySelector<HTMLElement>('tr[data-row-index="0"]')!;
    expect(row0).not.toBeNull();
    await act(async () => {
      row0.focus();
      row0.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    const row1 = view.container.querySelector<HTMLElement>('tr[data-row-index="1"]')!;
    await act(async () => {
      row1.focus();
      row1.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(view.container.querySelector("[data-app-page-id]")?.getAttribute("data-app-page-id")).toBe(PG_DETAIL);

    // Escape goes back to Orders page
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(view.container.querySelector("[data-app-page-id]")?.getAttribute("data-app-page-id")).toBe(PG_ORDERS);
  });

  test("typing in a filter never drops a letter even while server responses arrive mid-typing", async () => {
    const doc = makeLaundryDoc();
    const allRows = makeLaundryOrders(30);
    const kept = makeKeptOrdersPageData(allRows.slice(0, 25), { total: 30 });
    const cache = createAppPageCache();

    const pendingResolvers: Array<() => void> = [];
    const api = makeStubApi({
      page: (input) =>
        new Promise<AppsPageResult>((resolve) => {
          pendingResolvers.push(() => {
            const search = String((input.filters?.[cmp("filters")] as Record<string, unknown> | undefined)?.search ?? "").toLowerCase();
            const matched = search
              ? allRows.filter((r) => String(r.order_number).toLowerCase().includes(search) || String(r.customer_name).toLowerCase().includes(search))
              : allRows.slice(0, 25);
            resolve(makeKeptOrdersPageData(matched, { total: matched.length }));
          });
        }),
    });

    const view = await dom.mount(<AppPageView doc={doc} initialData={kept} cache={cache} api={api} now={NOW} />);
    const searchInput = view.container.querySelector<HTMLInputElement>('input[aria-label="Search orders"]')!;
    expect(searchInput).not.toBeNull();

    await act(async () => {
      searchInput.focus();
    });

    const targetText = "ORD-1012";
    let typed = "";
    for (const ch of targetText) {
      typed += ch;
      await typeInto(searchInput, typed);
      // Resolve an earlier server response mid-typing if queued.
      if (pendingResolvers.length > 0) {
        await act(async () => {
          pendingResolvers.shift()?.();
        });
      }
    }

    expect(searchInput.value).toBe("ORD-1012");
  });

  test("refreshing keeps old rows slightly dimmed with top hairline bar and never flashes skeletons", async () => {
    const doc = makeLaundryDoc();
    const rows = makeLaundryOrders(10);
    const kept = makeKeptOrdersPageData(rows, { total: 10 });
    const cache = createAppPageCache();

    let resolveRefresh: ((res: AppsPageResult) => void) | null = null;
    const api = makeStubApi({
      page: () =>
        new Promise<AppsPageResult>((resolve) => {
          resolveRefresh = resolve;
        }),
    });

    const view = await dom.mount(<AppPageView doc={doc} initialData={kept} cache={cache} api={api} now={NOW} />);
    const refreshBtn = view.container.querySelector<HTMLButtonElement>('button[aria-label="Refresh page"]')!;

    await act(async () => {
      refreshBtn.click();
    });

    // Old rows remain mounted and dimmed, hairline visible, zero skeleton!
    expect(view.container.querySelector("[data-table-skeleton]")).toBeNull();
    expect(view.container.querySelector("[data-refresh-hairline]")).not.toBeNull();
    expect(view.container.querySelector("table")?.className).toContain("opacity-60");
    expect(view.container.textContent).toContain("ORD-1001");

    await act(async () => {
      resolveRefresh?.(makeKeptOrdersPageData(rows, { total: 10 }));
    });
    expect(view.container.querySelector("[data-refresh-hairline]")).toBeNull();
  });

  test("selection shows bottom bar and action confirmation displays Helm's unforgeable summary", async () => {
    const doc = makeLaundryDoc();
    const rows = makeLaundryOrders(5);
    const kept = makeKeptOrdersPageData(rows, { total: 5 });
    const cache = createAppPageCache();
    const actionCalls: AppsActionInput[] = [];

    const api = makeStubApi({
      action: async (input) => {
        actionCalls.push(input);
        if (!input.confirmed) {
          return {
            ok: true,
            status: "needs_confirm",
            requestId: input.requestId,
            summary: {
              connection: "FreshFold Laundry",
              tool: "orders_mark_out_for_delivery",
              args: { order_ids: input.rowIds ?? [] },
            },
            confirm: {
              title: `Mark ${input.rowIds?.length ?? 0} order(s) Out for Delivery?`,
              message: "Drivers will be notified.",
              confirmLabel: "Mark Out for Delivery",
            },
          };
        }
        return {
          ok: true,
          status: "done",
          requestId: input.requestId,
          message: "Updated 2 orders.",
        };
      },
    });

    const view = await dom.mount(<AppPageView doc={doc} initialData={kept} cache={cache} api={api} now={NOW} />);
    const checkboxes = view.container.querySelectorAll<HTMLInputElement>('tbody input[type="checkbox"]');
    await act(async () => {
      checkboxes[0]!.click();
      checkboxes[1]!.click();
    });

    // Floating selection bar appears at foot
    const bar = view.container.querySelector("[data-selection-bar]");
    expect(bar).not.toBeNull();
    expect(bar?.textContent).toContain("2 selected");

    const batchBtn = view.container.querySelector<HTMLButtonElement>("[data-batch-action-btn]")!;
    await act(async () => {
      batchBtn.click();
    });

    // Confirm sheet shows both app words and Helm's own unforgeable summary
    const sheet = view.container.querySelector("[data-confirm-sheet]");
    expect(sheet).not.toBeNull();
    const summary = view.container.querySelector("[data-helm-action-summary]");
    expect(summary?.textContent).toContain("FreshFold Laundry");
    expect(summary?.textContent).toContain("orders_mark_out_for_delivery");
    expect(summary?.textContent).toContain("ord_1001");

    // Confirm sends the SAME requestId with confirmed: true (once-per-press protection!)
    const submitBtn = view.container.querySelector<HTMLButtonElement>("[data-confirm-submit]")!;
    await act(async () => {
      submitBtn.click();
    });
    expect(actionCalls.length).toBe(2);
    expect(actionCalls[0]!.requestId).toBe(actionCalls[1]!.requestId);
    expect(actionCalls[1]!.confirmed).toBe(true);
    expect(view.container.querySelector("[data-confirm-sheet]")).toBeNull();
  });

  test("uncertain write reply shows 'We don't know whether it worked' and never silently retries", async () => {
    const doc = makeLaundryDoc();
    const rows = makeLaundryOrders(2);
    const kept = makeKeptOrdersPageData(rows, { total: 2 });
    let calls = 0;

    const api = makeStubApi({
      action: async (input) => {
        calls++;
        if (!input.confirmed) {
          return {
            ok: true,
            status: "needs_confirm",
            requestId: input.requestId,
            summary: { connection: "FreshFold Laundry", tool: "orders_message_driver", args: input.args ?? {} },
          };
        }
        return {
          ok: false,
          status: "uncertain",
          requestId: input.requestId,
          message: "Timed out waiting for reply.",
        };
      },
    });

    const view = await dom.mount(<AppPageView doc={doc} initialData={kept} cache={createAppPageCache()} api={api} now={NOW} />);
    const rowBtn = [...view.container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Message driver")!;
    await act(async () => rowBtn.click());
    const confirmBtn = view.container.querySelector<HTMLButtonElement>("[data-confirm-submit]")!;
    await act(async () => confirmBtn.click());

    expect(calls).toBe(2); // never silently retried a 3rd time
    expect(view.container.querySelector("[data-uncertain-alert]")?.textContent).toContain("We don’t know whether it worked");
  });

  test("record detail page renders title, actions, grouped fields, history, and comments (preserving draft on error)", async () => {
    const doc = makeLaundryDoc();
    const order = makeLaundryOrders(1)[0]!;
    const detailData: AppsPageResult = {
      appId: APP_ID,
      pageId: PG_DETAIL,
      docHash: "hash_det",
      fetchedAt: new Date(NOW).toISOString(),
      offline: false,
      connections: [
        {
          slot: "laundry",
          name: "Laundry",
          why: "Orders",
          state: "matched",
          boundConnectionId: "laundry",
          candidates: [{ id: "laundry", name: "Laundry" }],
        },
      ],
      warnings: [],
      sources: {
        [Q_ORDER_ONE]: { queryId: Q_ORDER_ONE, status: "ok", rows: [order] },
      },
    };

    let failComment = true;
    const commentsList = [{ id: "c1", at: new Date(NOW - 600_000).toISOString(), by: "Samir Patel", text: "On my way." }];
    const api = makeStubApi({
      recordComments: async () => ({ items: [...commentsList] }),
      action: async (input) => {
        if (failComment) {
          return { ok: false, status: "error", requestId: input.requestId, message: "Network hiccup" };
        }
        const text = String(input.args?.text ?? "");
        commentsList.push({ id: `c${commentsList.length + 1}`, at: new Date(NOW).toISOString(), by: "Me", text });
        return { ok: true, status: "done", requestId: input.requestId, message: "Comment posted." };
      },
    });

    const view = await dom.mount(
      <AppPageView
        doc={doc}
        pageId={PG_DETAIL}
        params={{ recordId: "ord_1001" }}
        initialData={detailData}
        cache={createAppPageCache()}
        api={api}
        now={NOW}
      />,
    );

    expect(view.container.textContent).toContain("ORD-1001");
    expect(view.container.querySelector('[data-detail-actions="top"]')?.textContent).toContain("Mark Delivered");
    expect(view.container.textContent).toContain("Dana Ops");
    expect(view.container.textContent).toContain("On my way.");

    // Try posting a comment when it fails -> draft text stays intact!
    const textarea = view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Add a comment"]')!;
    await typeInto(textarea, "Call on arrival");
    const postBtn = [...view.container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Send comment to"),
    )!;
    expect(postBtn).toBeTruthy();
    await act(async () => postBtn.click());

    expect(textarea.value).toBe("Call on arrival");
    expect(view.container.textContent).toContain("Network hiccup");

    // Now succeed
    failComment = false;
    await act(async () => postBtn.click());
    expect(textarea.value).toBe("");
    expect(view.container.textContent).toContain("Call on arrival");
  });

  test("forms render help text, field-level server errors beside fields, and searchable record pickers", async () => {
    const doc = makeLaundryDoc();
    const api = makeStubApi({
      autoPage: async () => {
        const autoDoc = createBlankApp({ name: "Drivers", id: "app_d00001" as AppId, homePageId: "pg_d000001" as PageId });
        return {
          doc: autoDoc,
          pageId: autoDoc.homePageId,
          connections: [],
          sources: { qry_auto01: { queryId: "qry_auto01", status: "ok", rows: DRIVERS } },
        };
      },
      action: async (input) => ({
        ok: false,
        status: "error",
        requestId: input.requestId,
        fieldErrors: { bags: "Bag count must be between 1 and 20." },
      }),
    });

    const view = await dom.mount(
      <AppPageView doc={doc} pageId={PG_NEW} cache={createAppPageCache()} api={api} now={NOW} />,
    );

    expect(view.container.textContent).toContain("Full name printed on the bag tag.");

    // Open searchable record picker and pick a driver
    const pickerBtn = view.container.querySelector<HTMLButtonElement>('[data-record-picker="driver_id"] button')!;
    await act(async () => {
      pickerBtn.click();
      await new Promise((r) => setTimeout(r, 15));
    });
    const driverOption = [...view.container.querySelectorAll('[role="option"]')].find((el) =>
      el.textContent?.includes("Samir Patel"),
    ) as HTMLButtonElement | undefined;
    expect(driverOption).toBeDefined();
    await act(async () => driverOption!.click());
    expect(pickerBtn.textContent).toContain("Samir Patel");

    // Fill customer name & submit -> server field error attaches right at the `bags` field!
    const nameInput = view.container.querySelector<HTMLInputElement>('input[data-form-field="customer_name"]')!;
    await typeInto(nameInput, "Maya Chen");
    const submitBtn = view.container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => submitBtn.click());

    const bagsErr = view.container.querySelector('[data-field-error="bags"]');
    expect(bagsErr?.textContent).toContain("Bag count must be between 1 and 20.");
    // Customer name is NOT wiped out on error!
    expect(nameInput.value).toBe("Maya Chen");
  });

  test("errors, changed tools, offline banner, and company Tell-the-owner stay in plain English", async () => {
    const doc = makeLaundryDoc();
    let flagged = false;
    let fixedWithHelm = false;

    const brokenData: AppsPageResult = {
      appId: APP_ID,
      pageId: PG_ORDERS,
      docHash: "hash_err",
      fetchedAt: new Date(NOW - 300_000).toISOString(),
      offline: true,
      connections: [
        { slot: "laundry", name: "FreshFold Laundry", why: "Reads orders", state: "needs_signin", candidates: [] },
      ],
      warnings: [],
      sources: {
        [Q_ORDERS]: {
          queryId: Q_ORDERS,
          status: "error",
          errorKind: "changed",
          errorMessage: "Field due_at was renamed to promised_at (fields: due_at, to, promised_at)",
          schemaDiff: "due_at → promised_at",
          canRetry: true,
          canFixWithHelm: true,
          canTellOwner: true,
        },
        [Q_REVENUE]: {
          queryId: Q_REVENUE,
          status: "error",
          errorKind: "not_allowed",
          errorMessage: "Managers only.",
          canRetry: false,
        },
        [Q_DRIVERS]: { queryId: Q_DRIVERS, status: "ok", rows: DRIVERS },
        [Q_METRICS]: { queryId: Q_METRICS, status: "ok", rows: [{ open_orders: 12, late_orders: 2, on_time_pct: 91 }] },
      },
    };

    const api = makeStubApi({
      flagIssue: async () => {
        flagged = true;
        return { issueId: "iss_99", queuedForHub: true };
      },
    });

    const view = await dom.mount(
      <AppPageView
        doc={doc}
        initialData={brokenData}
        cache={createAppPageCache()}
        origin={{ hubAppId: "freshfold-orders", release: 2, baseHash: "abc" }}
        api={api}
        now={NOW}
        onAskHelmToFix={() => {
          fixedWithHelm = true;
        }}
        onOpenConnections={() => {}}
      />,
    );

    // Sticky offline banner present
    expect(view.container.querySelector("[data-offline-banner]")?.textContent).toContain("You’re offline.");
    // Missing connection sign-in banner present
    expect(view.container.querySelector('[data-connection-banner="laundry"]')?.textContent).toContain("Sign in to FreshFold Laundry");
    // Changed part shows Needs update + Fix with Helm + Tell the owner (without garbled fields prose)
    const errCard = view.container.querySelector('[data-part-error="changed"]');
    expect(errCard?.textContent).toContain("Needs update");
    expect(errCard?.textContent).not.toContain("(fields:");
    // Rest of page still works (KPIs & map rendered!)
    expect(view.container.querySelector('[data-app-part="map"]')).not.toBeNull();
    // Plain words check: no forbidden jargon
    const pageText = view.container.textContent ?? "";
    for (const bad of ["studio", "MCP", "repository", "schema", "pod"]) {
      expect(pageText).not.toContain(bad);
    }

    const fixBtn = [...errCard!.querySelectorAll("button")].find((b) => b.textContent?.includes("Ask Helm to fix it"))!;
    await act(async () => fixBtn.click());
    expect(fixedWithHelm).toBe(true);

    const tellBtn = [...errCard!.querySelectorAll("button")].find((b) => b.textContent?.includes("Tell the owner"))!;
    await act(async () => tellBtn.click());
    expect(flagged).toBe(true);
  });

  test("narrow (420 px) layout switches table to cards with right-aligned chevron and keeps header title", async () => {
    const doc = makeLaundryDoc();
    const rows = makeLaundryOrders(4);
    const kept = makeKeptOrdersPageData(rows, { total: 4 });

    // Set window.innerWidth to 420 so AppPageView initializes at mobile width.
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 420 });
    const view = await dom.mount(<AppPageView doc={doc} initialData={kept} cache={createAppPageCache()} now={NOW} />);

    expect(view.container.querySelector("[data-table-cards]")).not.toBeNull();
    expect(view.container.querySelector("table")).toBeNull();
    expect(view.container.querySelector("[data-app-header] h1")?.textContent).toBe("FreshFold Orders");
  });

  test("board (Kanban) and calendar render real laundry data cleanly", () => {
    const doc = makeLaundryDoc();
    const opsData: AppsPageResult = {
      appId: APP_ID,
      pageId: PG_OPS,
      docHash: "hash_ops",
      fetchedAt: new Date(NOW).toISOString(),
      offline: false,
      connections: [
        {
          slot: "laundry",
          name: "Laundry",
          why: "Orders",
          state: "matched",
          boundConnectionId: "laundry",
          candidates: [{ id: "laundry", name: "Laundry" }],
        },
      ],
      warnings: [],
      sources: {
        [Q_ORDERS]: { queryId: Q_ORDERS, status: "ok", rows: makeLaundryOrders(8) },
        [Q_ORIENT]: {
          queryId: Q_ORIENT,
          status: "ok",
          rows: [
            { id: "o1", title: "North Zone Orientation", starts_at: new Date(NOW).toISOString(), status: "SCHEDULED" },
            { id: "o2", title: "Mission Refresher", starts_at: new Date(NOW + 86_400_000).toISOString(), status: "ACTIVE" },
          ],
        },
      },
    };

    const html = renderToStaticMarkup(
      <AppPageView doc={doc} pageId={PG_OPS} initialData={opsData} cache={createAppPageCache()} now={NOW} />,
    );
    expect(html).toContain("data-kanban-board");
    expect(html).toContain("Out for delivery");
    expect(html).toContain("data-calendar-grid");
    expect(html).toContain("North Zone Orientation");
  });

  test("Changing mode shows trying-out notice and sends dryRun: true on actions", async () => {
    const doc = makeLaundryDoc();
    const kept = makeKeptOrdersPageData(makeLaundryOrders(3), { total: 3 });
    const received: AppsActionInput[] = [];
    const api = makeStubApi({
      action: async (input) => {
        received.push(input);
        return { ok: true, status: "dry_run", requestId: input.requestId };
      },
    });

    const view = await dom.mount(
      <AppPageView doc={doc} mode="changing" initialData={kept} cache={createAppPageCache()} api={api} now={NOW} />,
    );
    expect(view.container.querySelector("[data-changing-banner]")?.textContent).toContain("Trying out");
    const rowBtn = [...view.container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Message driver")!;
    await act(async () => rowBtn.click());
    expect(received.length).toBe(1);
    expect(received[0]!.dryRun).toBe(true);
  });

  test("record link without custom page opens auto: page and offers 'Change this page'", async () => {
    const doc = makeLaundryDoc();
    const order = makeLaundryOrders(1)[0]!;
    const detailData: AppsPageResult = {
      appId: APP_ID,
      pageId: PG_DETAIL,
      docHash: "hash_det",
      fetchedAt: new Date(NOW).toISOString(),
      offline: false,
      connections: [
        {
          slot: "laundry",
          name: "Laundry",
          why: "Orders",
          state: "matched",
          boundConnectionId: "laundry",
          candidates: [{ id: "laundry", name: "Laundry" }],
        },
      ],
      warnings: [],
      sources: { [Q_ORDER_ONE]: { queryId: Q_ORDER_ONE, status: "ok", rows: [order] } },
    };

    let autoCalled = false;
    let promoted = false;
    const api = makeStubApi({
      autoPage: async (input) => {
        autoCalled = true;
        const autoDoc = createBlankApp({ name: `Driver ${input.recordId}`, id: "app_auto99" as AppId, homePageId: "pg_auto99" as PageId });
        return { doc: autoDoc, pageId: autoDoc.homePageId, sources: {}, connections: [] };
      },
      promoteAutoPage: async () => {
        promoted = true;
        return {
          doc,
          pageId: PG_ORDERS,
          summary: {
            id: APP_ID,
            name: doc.name,
            icon: "",
            about: "",
            headVersionId: null,
            origin: null,
            conflicts: [],
            slotBindings: {},
            news: null,
            createdAt: new Date(NOW).toISOString(),
            updatedAt: new Date(NOW).toISOString(),
            hasNews: false,
            conflictCount: 0,
            pageCount: 5,
          },
        };
      },
    });

    const view = await dom.mount(
      <AppPageView
        doc={doc}
        pageId={PG_DETAIL}
        params={{ recordId: "ord_1001" }}
        initialData={detailData}
        cache={createAppPageCache()}
        api={api}
        now={NOW}
      />,
    );

    const driverLink = [...view.container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Samir Patel")!;
    await act(async () => {
      driverLink.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(autoCalled).toBe(true);
    const promoteBtn = [...view.container.querySelectorAll("button")].find((b) => b.textContent?.includes("Change this page"))!;
    expect(promoteBtn).toBeDefined();
    await act(async () => promoteBtn.click());
    expect(promoted).toBe(true);
  });

  test("code part renders sandboxed iframe and shows plain fallback when offline without cached data", async () => {
    const doc = makeLaundryDoc();
    const detailOffline: AppsPageResult = {
      appId: APP_ID,
      pageId: PG_DETAIL,
      docHash: "hash_off",
      fetchedAt: new Date(NOW).toISOString(),
      offline: true,
      connections: [],
      warnings: [],
      sources: { [Q_ORDER_ONE]: { queryId: Q_ORDER_ONE, status: "ok", rows: [] } },
    };

    const view = await dom.mount(
      <AppPageView
        doc={doc}
        pageId={PG_DETAIL}
        params={{ recordId: "ord_1001" }}
        initialData={detailOffline}
        cache={createAppPageCache()}
        now={NOW}
      />,
    );

    // Switch to the "Custom widget" tab where the `code` part lives
    const codeTab = [...view.container.querySelectorAll('[role="tab"]')].find((t) => t.textContent?.includes("Custom widget")) as HTMLButtonElement;
    await act(async () => codeTab.click());
    expect(view.container.querySelector(`[data-code-fallback="${cmp("code01")}"]`)?.textContent).toContain(
      "Bag tag preview isn’t available offline.",
    );
    // Detail, History, and Comments also distinguish offline-without-cache from genuinely missing/empty
    expect(view.container.querySelector('[data-app-part="detail"]')?.textContent).toContain(
      "You’re offline — reconnect to load this record.",
    );
    expect(view.container.querySelector('[data-app-part="detail"]')?.textContent).not.toContain("couldn’t find that record");
  });

  test("empty states distinguish nothing-chosen, offline without cache, and pending access from truly empty", async () => {
    const doc = makeLaundryDoc();

    // 1. Detail page opened without a record param -> "Open a record..." (never "We couldn't find that record" or "No history yet")
    const noRecordData: AppsPageResult = {
      appId: APP_ID,
      pageId: PG_DETAIL,
      docHash: "hash_norec",
      fetchedAt: new Date(NOW).toISOString(),
      offline: false,
      connections: [],
      warnings: [],
      sources: { [Q_ORDER_ONE]: { queryId: Q_ORDER_ONE, status: "ok", rows: [] } },
    };
    const v1 = await dom.mount(
      <AppPageView doc={doc} pageId={PG_DETAIL} params={{}} initialData={noRecordData} cache={createAppPageCache()} now={NOW} />,
    );
    expect(v1.container.querySelector('[data-app-part="detail"]')?.textContent).toContain("Open a record to see its details.");
    expect(v1.container.querySelector('[data-app-part="detail"]')?.textContent).not.toContain("couldn’t find that record");
    expect(v1.container.querySelector('[data-app-part="recordHistory"]')?.textContent).toContain("Open a record to see its history.");
    expect(v1.container.querySelector('[data-app-part="recordHistory"]')?.textContent).not.toContain("No history yet");
    await dom.cleanup();

    // 2. Orders table offline without cached rows -> offline copy (never "Nothing matches" or "No orders")
    const offlineOrders: AppsPageResult = {
      appId: APP_ID,
      pageId: PG_ORDERS,
      docHash: "hash_off_tbl",
      fetchedAt: new Date(NOW).toISOString(),
      offline: true,
      connections: [],
      warnings: [],
      sources: { [Q_ORDERS]: { queryId: Q_ORDERS, status: "ok", rows: [] } },
    };
    const v2 = await dom.mount(
      <AppPageView doc={doc} pageId={PG_ORDERS} initialData={offlineOrders} cache={createAppPageCache()} now={NOW} />,
    );
    expect(v2.container.querySelector('[data-app-part="table"]')?.textContent).toContain("You’re offline — reconnect to load this list.");
    await dom.cleanup();

    // 3. Detail page with connection waiting for consent -> calm "Waiting for …" on History (never "No history yet")
    const consentDetail: AppsPageResult = {
      appId: APP_ID,
      pageId: PG_DETAIL,
      docHash: "hash_consent",
      fetchedAt: new Date(NOW).toISOString(),
      offline: false,
      connections: [
        {
          slot: "laundry",
          name: "FreshFold Laundry",
          why: "Read orders",
          state: "needs_consent",
          candidates: [{ id: "laundry", name: "FreshFold Laundry" }],
        },
      ],
      warnings: [],
      sources: { [Q_ORDER_ONE]: { queryId: Q_ORDER_ONE, status: "ok", rows: [] } },
    };
    const v3 = await dom.mount(
      <AppPageView
        doc={doc}
        pageId={PG_DETAIL}
        params={{ recordId: "ord_1001" }}
        initialData={consentDetail}
        cache={createAppPageCache()}
        now={NOW}
      />,
    );
    expect(v3.container.querySelector('[data-app-part="recordHistory"]')?.textContent).toContain("Waiting for FreshFold Laundry.");
    expect(v3.container.querySelector('[data-app-part="recordHistory"]')?.textContent).not.toContain("No history yet");
  });
});
