/**
 * Comprehensive mobile tests for Step A7:
 * - Unified Apps tab (Yours, From your company, More from the company, search, "What should it do?", offline)
 * - App in use with every catalogue part on difficult laundry data (300 orders, slow/failing/changed/forbidden tools,
 *   row cards with primary mono+name, status badges, disclosure chevron, detail actions pinned at foot,
 *   confirm sheet with unforgeable summary + uncertain reply handling, filters in a sheet, forms with camera photos
 *   and server field errors, maps with route & pins, charts, recordHistory & recordComments, code part slot)
 * - Changing an app via canonical chat thread, news banner, questions (conflicts), history preview & go back, share
 * - Offline snapshot with timestamp and strictly disabled writes (nothing queued silently)
 * - Settings › Company (first steps, items, questions, what's new, go back, approvals, offline)
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { openScreen } from "./helpers/screen";
import { resetNative, routeParams } from "./helpers/native-mocks";
import { createElement, useState } from "react";
import {
  type AppDoc, type AppId, type AppSummary, type AppVersionId, type AppVersionSummaryDto, type AppsPageResult,
  type CompanySetupStatus, type ComponentId, type Conflict, type HubCatalogueApp, newId,
  type PageId, type QueryId,
} from "@helm/protocol";
import { FakeSocket, healthFixture, installRpc } from "./helpers/fixtures";

setDefaultTimeout(30_000);

const { default: AppsScreen } = await import("../../app/(tabs)/apps");
const { default: AppInUseScreen } = await import("../../app/app/[id]");
const { default: CompanySettingsScreen } = await import("../../app/company");
const { default: DeviceScreen } = await import("../../app/(tabs)/device");
const { UiPart } = await import("../components/chat/UiPart");
const { HistorySheet } = await import("../components/apps/HistorySheet");
const { ShareAppSheet } = await import("../components/apps/ShareAppSheet");
const { AppPageRenderer } = await import("../components/apps/AppPageRenderer");
import type { MobileAppHost } from "../components/apps/types";
const { primaryRowLabel, humanizeValue, displayValue, searchPlaceholder, searchA11yLabel, isRealUpdateWords } = await import("../components/apps/types");
const { saveAppDocCache, saveAppPageCache, saveAppsListCache, saveCompanyStatusCache } = await import("../components/apps/offline-cache");
const { pod } = await import("../lib/helm");

const originalSocket = globalThis.WebSocket;
let screen: Awaited<ReturnType<typeof openScreen>> | undefined;
let rpc: ReturnType<typeof installRpc> | undefined;

const APP_ID = "app_freshfold01" as AppId;
const PERSONAL_ID = "app_personal01" as AppId;
const NOW = "2026-12-20T09:41:00.000Z";

function makeLaundryDoc(): AppDoc {
  return {
    schemaVersion: 1,
    id: APP_ID,
    name: "FreshFold Orders Desk",
    icon: "🧺",
    description: "Orders, drivers, maps, and intake forms for daily dispatch.",
    revision: 4,
    connections: {
      laundry: { name: "FreshFold Laundry", template: "laundry", why: "Loads orders, drivers, and delivery stops." },
    },
    homePageId: "pg_orders01",
    pages: {
      pg_orders01: {
        name: "Orders",
        components: [
          "cmp_filters01",
          "cmp_tabs01",
          "cmp_code01",
          "cmp_broken01",
        ],
      },
      pg_detail01: {
        name: "Order Details",
        params: { id: { type: "id", required: true } },
        components: [
          "cmp_detail01",
          "cmp_media01",
          "cmp_history01",
          "cmp_comments01",
        ],
      },
      pg_intake01: {
        name: "Bag Check-In",
        components: ["cmp_form01"],
      },
    },
    queries: {
      qry_orders01: {
        kind: "list",
        pageId: "pg_orders01",
        connection: "laundry",
        resource: "orders",
        pageSize: 25,
      },
      qry_detail01: {
        kind: "get",
        pageId: "pg_detail01",
        connection: "laundry",
        resource: "orders",
        id: { param: "id" },
      },
      qry_zones01: {
        kind: "tool",
        pageId: "pg_orders01",
        connection: "laundry",
        tool: "orders_by_zone",
      },
      qry_stops01: {
        kind: "tool",
        pageId: "pg_orders01",
        connection: "laundry",
        tool: "driver_route_stops",
      },
      qry_broken01: {
        kind: "tool",
        pageId: "pg_orders01",
        connection: "laundry",
        tool: "payouts_summary",
      },
    },
    actions: {
      act_rush01: {
        label: "Flag rush batch",
        connection: "laundry",
        tool: "orders_flag_rush",
        input: { batch: { const: "morning" } },
        confirm: { title: "Flag morning batch as rush?" },
      },
    },
    components: {
      cmp_filters01: {
        type: "filters",
        fields: [
          { id: "flt_search01", key: "q", label: "Order or customer", input: "text" },
          {
            id: "flt_status01",
            key: "status",
            label: "Status",
            input: "select",
            options: [
              { label: "Late", value: "LATE" },
              { label: "Out for delivery", value: "OUT_FOR_DELIVERY" },
              { label: "Delivered", value: "DELIVERED" },
            ],
          },
          { id: "flt_bags01", key: "min_bags", label: "Min bags", input: "number" },
        ],
      },
      cmp_tabs01: {
        type: "tabs",
        tabs: [
          { id: "tab_list01", label: "Orders", children: ["cmp_table01"] },
          { id: "tab_map01", label: "Route Map", children: ["cmp_map01"] },
          { id: "tab_stats01", label: "Stats", children: ["cmp_chart01"] },
        ],
      },
      cmp_table01: {
        type: "table",
        title: "Today's Orders",
        query: "qry_orders01",
        rowIdField: "id",
        rowLink: { kind: "page", pageId: "pg_detail01", params: { id: { row: "id" } } },
        selection: {},
        batchAction: {
          label: "Mark Out for Delivery",
          connection: "laundry",
          tool: "orders_mark_out",
          input: { order_ids: { selection: true } },
          confirm: { title: "Mark {{count}} order(s) out for delivery?", confirmLabel: "Send update" },
        },
        columns: [
          { id: "col_num01", label: "Order", field: "order_number", format: "mono", sortable: true },
          { id: "col_cust01", label: "Customer", field: "customer_name" },
          { id: "col_stat01", label: "Status", field: "status", format: "badge" },
          { id: "col_notes01", label: "Delivery notes", field: "notes" },
        ],
        rowButtons: [
          {
            id: "btn_msg01",
            label: "Message driver",
            tone: "accent",
            action: {
              label: "Message driver",
              connection: "laundry",
              tool: "driver_message",
              input: { order_id: { row: "id" } },
              confirm: { title: "Message driver about this order?" },
            },
          },
        ],
      },
      cmp_map01: {
        type: "widget",
        kind: "map",
        label: "Driver Route",
        query: "qry_stops01",
        latField: "lat",
        lngField: "lng",
        labelField: "stop_name",
        categoryField: "kind",
        route: "directions",
        travelMode: "driving",
      },
      cmp_chart01: {
        type: "widget",
        kind: "barChart",
        label: "Orders by Zone",
        query: "qry_zones01",
        labelField: "zone",
        valueField: "count",
        tone: "accent",
      },
      cmp_code01: {
        type: "code",
        title: "Dispatch Countdown",
        html: "<div>Countdown</div>",
        actions: ["act_rush01"],
        fallback: "Next cutoff in **18 minutes** — 4 late bags remaining.",
      },
      cmp_broken01: {
        type: "widget",
        kind: "stat",
        label: "Driver Payouts",
        query: "qry_broken01",
        valueField: "total_cents",
      },
      cmp_detail01: {
        type: "detail",
        query: "qry_detail01",
        titleField: "order_number",
        fields: [
          { id: "fld_cust01", label: "Customer", field: "customer_name" },
          { id: "fld_stat01", label: "Status", field: "status", format: "badge" },
          { id: "fld_notes01", label: "Notes", field: "notes" },
        ],
        actions: [
          {
            id: "btn_deliv01",
            label: "Mark Delivered",
            tone: "accent",
            connection: "laundry",
            tool: "orders_update_status",
            input: { id: { row: "id" }, status: { const: "DELIVERED" } },
            confirm: { title: "Mark this order delivered?" },
          },
          {
            id: "btn_call01",
            label: "Message Maya",
            connection: "laundry",
            tool: "driver_message",
            input: { id: { row: "id" } },
          },
        ],
      },
      cmp_media01: {
        type: "media",
        kind: "photo",
        label: "Bag Photo",
        query: "qry_detail01",
        valueField: "photo_url",
      },
      cmp_history01: {
        type: "recordHistory",
        label: "Order History",
        connection: "laundry",
        resource: "orders",
        query: "qry_detail01",
      },
      cmp_comments01: {
        type: "recordComments",
        label: "Dispatch Notes",
        connection: "laundry",
        resource: "orders",
        query: "qry_detail01",
        allowAdd: true,
      },
      cmp_form01: {
        type: "form",
        title: "Check In Laundry Bag",
        description: "Scan the bag tag and snap a quick photo.",
        connection: "laundry",
        tool: "orders_bag_checkin",
        submitLabel: "Save check-in",
        fields: [
          { id: "fld_tag01", name: "bag_tag", label: "Bag tag", input: "text", required: true, placeholder: "BAG-402" },
          { id: "fld_weight01", name: "weight_lb", label: "Weight (lb)", input: "number", required: true },
          { id: "fld_photo01", name: "bag_photo", label: "Bag photo", input: "photo" },
        ],
      },
    },
  };
}

function makeLaundrySummary(overrides: Partial<AppSummary> = {}): AppSummary {
  return {
    id: APP_ID,
    name: "FreshFold Orders Desk",
    icon: "🧺",
    about: "Orders, drivers, maps, and intake forms for daily dispatch.",
    headVersionId: "ver_0004",
    origin: { hubAppId: "freshfold-orders", release: 3, baseHash: "abc123" },
    conflicts: [],
    slotBindings: { laundry: "laundry" },
    news: {
      release: 3,
      words: "Added a priority filter and route map. Your Delivery notes column stayed.",
      at: NOW,
    },
    createdAt: NOW,
    updatedAt: NOW,
    hasNews: true,
    conflictCount: 0,
    pageCount: 3,
    ...overrides,
  };
}

function makeOrdersPageResult(): AppsPageResult {
  return {
    appId: APP_ID,
    pageId: "pg_orders01",
    docHash: "hash1",
    fetchedAt: NOW,
    offline: false,
    connections: [
      {
        slot: "laundry",
        name: "FreshFold Laundry",
        why: "Loads orders, drivers, and delivery stops.",
        state: "matched",
        boundConnectionId: "laundry",
        candidates: [{ id: "laundry", name: "FreshFold Laundry", fromCompany: true }],
      },
    ],
    warnings: [],
    sources: {
      qry_orders01: {
        queryId: "qry_orders01",
        status: "ok",
        page: 1,
        pageSize: 25,
        total: 300,
        hasMore: true,
        fetchedAt: NOW,
        rows: [
          {
            id: "ord_1004",
            order_number: "ORD-1004",
            customer_name: "Grace Okafor-Alvarez",
            status: "OUT_FOR_DELIVERY",
            notes: "Gate code #4482* then ring the second bell by the courtyard stairs and leave bags on the covered bench.",
          },
          {
            id: "ord_1005",
            order_number: "ORD-1005",
            customer_name: "Mateo Silva",
            status: "LATE",
            notes: "Delicate wool sweater — cold wash only, hang dry.",
          },
        ],
      },
      qry_stops01: {
        queryId: "qry_stops01",
        status: "ok",
        fetchedAt: NOW,
        rows: [
          { stop_name: "FreshFold Hub", lat: 37.7749, lng: -122.4194, kind: "Hub" },
          { stop_name: "ORD-1004 · Grace Okafor", lat: 37.7812, lng: -122.411, kind: "Delivery" },
        ],
      },
      qry_zones01: {
        queryId: "qry_zones01",
        status: "ok",
        fetchedAt: NOW,
        rows: [
          { zone: "North Mission", count: 124 },
          { zone: "SoMa", count: 96 },
          { zone: "Sunset", count: 80 },
        ],
      },
      qry_broken01: {
        queryId: "qry_broken01",
        status: "error",
        errorKind: "changed",
        errorMessage: "The server renamed due_at to promised_at.",
        schemaDiff: "due_at -> promised_at",
        canRetry: true,
        canFixWithHelm: true,
        canTellOwner: true,
      },
    },
  };
}

function makeDetailPageResult(): AppsPageResult {
  return {
    appId: APP_ID,
    pageId: "pg_detail01",
    docHash: "hash1",
    fetchedAt: NOW,
    offline: false,
    connections: [],
    warnings: [],
    sources: {
      qry_detail01: {
        queryId: "qry_detail01",
        status: "ok",
        fetchedAt: NOW,
        rows: [
          {
            id: "ord_1004",
            order_number: "ORD-1004",
            customer_name: "Grace Okafor-Alvarez",
            status: "OUT_FOR_DELIVERY",
            notes: "Leave on covered bench.",
            photo_url: "https://cdn.example.com/bags/ord_1004.jpg",
          },
        ],
      },
    },
  };
}

beforeEach(async () => {
  resetNative();
  FakeSocket.instances = [];
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
});

afterEach(async () => {
  await screen?.close();
  screen = undefined;
  await pod.forget();
  pod.stop();
  rpc?.restore();
  rpc = undefined;
  globalThis.WebSocket = originalSocket;
});

async function until(check: () => boolean) {
  const end = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > end) throw new Error("Timed out waiting for UI condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("formatting helpers humanize enums and include mono primary IDs in row labels (UX #16)", () => {
  expect(humanizeValue("OUT_FOR_DELIVERY")).toBe("Out for delivery");
  expect(humanizeValue("ORD-1004")).toBe("ORD-1004");
  expect(displayValue("OUT_FOR_DELIVERY")).toBe("Out for delivery");

  const doc = makeLaundryDoc();
  const table = doc.components.cmp_table01;
  if (table?.type !== "table") throw new Error("expected table");
  const label = primaryRowLabel(
    doc,
    table,
    { id: "ord_1004", order_number: "ORD-1004", customer_name: "Grace Okafor", status: "OUT_FOR_DELIVERY" },
    {},
  );
  expect(label).toBe("ORD-1004 · Grace Okafor");
});

test("Apps tab shows Yours, From your company, More from the company, search, and installs with one tap (zero jargon)", async () => {
  const companyApp = makeLaundrySummary();
  const personalApp = makeLaundrySummary({
    id: PERSONAL_ID,
    name: "My Late Orders",
    icon: "⚡",
    about: "Quick list of overdue pickups.",
    origin: null,
    news: null,
    hasNews: false,
  });
  const catalogueItem: HubCatalogueApp = {
    hubAppId: "driver-orientations",
    name: "Driver Orientations",
    about: "Check in new drivers and mark attendance.",
    icon: "📋",
    ownerName: "Dana Ops",
    state: "live",
    release: 2,
    audience: "opt_in",
    updatedAt: NOW,
  };
  const installedIds: string[] = [];

  rpc = installRpc({
    "system.health": () => healthFixture(),
    "apps.list": () => ({ items: [companyApp, personalApp] }),
    "apps.catalogue": () => ({ items: [catalogueItem], role: "person" }),
    "apps.install": (params) => {
      const { hubAppId } = params as { hubAppId: string };
      installedIds.push(hubAppId);
      const summary = makeLaundrySummary({ id: "app_orient01", name: "Driver Orientations", origin: { hubAppId, release: 2, baseHash: "x" }, hasNews: false, news: null });
      return {
        summary,
        doc: { ...makeLaundryDoc(), id: "app_orient01", name: "Driver Orientations" },
        version: { id: "ver_1", appId: "app_orient01", parentId: null, parent2Id: null, at: NOW, by: "company", words: "Installed", origin: summary.origin, docHash: "x", isBase: true },
      };
    },
  });

  await pod.addPod("https://helm.example", "token");
  pod.start();
  await until(() => pod.getSnapshot().state === "online");

  screen = await openScreen(createElement(AppsScreen));
  await until(() => screen!.text().includes("FreshFold Orders Desk"));

  const text = screen.text();
  expect(text).toContain("From your company");
  expect(text).toContain("FreshFold Orders Desk");
  expect(text).toContain("What's new");
  expect(text).toContain("Yours");
  expect(text).toContain("My Late Orders");
  expect(text).toContain("More from the company");
  expect(text).toContain("Driver Orientations");
  // Zero forbidden jargon anywhere on Apps Home
  expect(text.toLowerCase()).not.toContain("studio");
  expect(text.toLowerCase()).not.toContain("draft");
  expect(text.toLowerCase()).not.toContain("publish");

  // Search filters across sections
  const searchInput = screen.labelled("Search apps")[0]!;
  searchInput.type!("Orientations");
  await until(() => !screen!.text().includes("My Late Orders"));
  expect(screen.text()).toContain("Driver Orientations");

  // Tap Get installs the company app
  screen.labelled("Get")[0]!.press!();
  await until(() => installedIds.length === 1);
  expect(installedIds).toEqual(["driver-orientations"]);
});

test("App in use renders cards, totals, filters in a sheet, maps, charts, code slot, broken-part recovery, detail foot actions, and confirm sheet", async () => {
  routeParams.id = APP_ID;
  const doc = makeLaundryDoc();
  const summary = makeLaundrySummary();
  const actionCalls: unknown[] = [];
  const flagged: unknown[] = [];

  rpc = installRpc({
    "system.health": () => healthFixture(),
    "apps.get": () => ({ summary, doc, version: null }),
    "apps.page": (params) => {
      const p = params as { pageId: string };
      if (p.pageId === "pg_detail01") return makeDetailPageResult();
      return makeOrdersPageResult();
    },
    "apps.recordHistory": () => ({
      items: [{ id: "h1", at: NOW, by: "Dana Ops", summary: "Assigned driver Maya" }],
    }),
    "apps.recordComments": () => ({
      items: [{ id: "c1", at: NOW, by: "Maya", text: "Arriving in 5 minutes" }],
    }),
    "apps.flagIssue": (params) => {
      flagged.push(params);
      return { issueId: "iss_1", queuedForHub: true };
    },
    "apps.action": (params) => {
      const input = params as { confirmed?: boolean; requestId: string; componentId?: string };
      actionCalls.push(input);
      if (!input.confirmed) {
        return {
          ok: true,
          status: "needs_confirm",
          requestId: input.requestId,
          confirm: { title: "Message driver about ORD-1004?", confirmLabel: "Send message" },
          summary: { connection: "laundry", tool: "driver_message", args: { order_id: "ord_1004" } },
        };
      }
      return { ok: true, status: "done", requestId: input.requestId, message: "Messaged driver.", refresh: true };
    },
  });

  await pod.addPod("https://helm.example", "token");
  pod.start();
  await until(() => pod.getSnapshot().state === "online");

  screen = await openScreen(createElement(AppInUseScreen));
  await until(() => screen!.text().includes("ORD-1004"));

  const ordersText = screen.text();
  expect(ordersText).toContain("FreshFold Orders Desk");
  expect(ordersText).toContain("1–2 of 300");
  expect(ordersText).toContain("Grace Okafor-Alvarez");
  expect(ordersText).toContain("Out for delivery");
  expect(ordersText).not.toContain("OUT_FOR_DELIVERY");
  // News banner
  expect(ordersText).toContain("New: Added a priority filter");
  // Code part fallback slot
  expect(ordersText).toContain("Dispatch Countdown");
  expect(ordersText).toContain("18 minutes");
  // Changed-tool recovery card (UX #8)
  expect(ordersText).toContain("Driver Payouts needs an update");
  expect(ordersText).toContain("Ask Helm to fix it");
  expect(ordersText).toContain("Tell the owner");

  // Report broken part to owner
  screen.labelled("Tell the owner")[0]!.press!();
  await until(() => flagged.length === 1);

  // Open Filters sheet
  screen.labelled("Open filters")[0]!.press!();
  await until(() => screen!.text().includes("Show results"));
  expect(screen.text()).toContain("Min bags");
  screen.labelled("Show results")[0]!.press!();

  // Switch to Route Map tab and verify pins + route button
  screen.labelled("Route Map")[0]!.press!();
  await until(() => screen!.text().includes("FreshFold Hub"));
  expect(screen.text()).toContain("Open route ↗");

  // Switch to Stats tab and verify chart
  screen.labelled("Stats")[0]!.press!();
  await until(() => screen!.text().includes("North Mission"));
  expect(screen.text()).toContain("124");

  // Switch back to Orders tab (index 0 is the page chip, last is the inner tab chip) and tap Message driver
  screen.labelled("Orders").at(-1)!.press!();
  await until(() => screen!.labelled("Message driver").length > 0);
  screen.labelled("Message driver")[0]!.press!();
  await until(() => screen!.text().includes("What Helm will send"));
  expect(screen.text()).toContain("driver_message");
  expect(screen.text()).toContain("ORD-1004 · Grace Okafor-Alvarez");
  screen.labelled("Send message")[0]!.press!();
  await until(() => actionCalls.length === 2);
  expect((actionCalls[0] as { requestId: string }).requestId).toBe((actionCalls[1] as { requestId: string }).requestId);
  expect((actionCalls[1] as { confirmed: boolean }).confirmed).toBe(true);

  // Open Order Details card -> shows detail fields, foot actions, history, comments
  screen.labelled("Open ORD-1004 · Grace Okafor-Alvarez")[0]!.press!();
  await until(() => screen!.text().includes("Mark Delivered"));
  expect(screen.text()).toContain("Message Maya");
  expect(screen.text()).toContain("Assigned driver Maya");
  expect(screen.text()).toContain("Arriving in 5 minutes");
});

test("Form shows server field errors beside fields and offers camera photo button", async () => {
  routeParams.id = APP_ID;
  const doc = makeLaundryDoc();
  doc.homePageId = "pg_intake01";
  const summary = makeLaundrySummary({ news: null, hasNews: false });

  rpc = installRpc({
    "system.health": () => healthFixture(),
    "apps.get": () => ({ summary, doc, version: null }),
    "apps.page": () => ({
      appId: APP_ID, pageId: "pg_intake01", docHash: "h", fetchedAt: NOW, offline: false,
      sources: {}, connections: [], warnings: [],
    }),
    "apps.action": (params) => ({
      ok: false,
      status: "error",
      requestId: (params as { requestId: string }).requestId,
      fieldErrors: { bag_tag: "Tag BAG-999 was not found in today's manifest." },
      message: "Check fields.",
    }),
  });

  await pod.addPod("https://helm.example", "token");
  pod.start();
  await until(() => pod.getSnapshot().state === "online");

  screen = await openScreen(createElement(AppInUseScreen));
  await until(() => screen!.text().includes("Check In Laundry Bag"));
  expect(screen.text()).toContain("Take photo");
  expect(screen.text()).toContain("Choose photo");

  const tagInput = screen.labelled("Bag tag")[0]!;
  const weightInput = screen.labelled("Weight (lb)")[0]!;
  tagInput.type!("BAG-999");
  weightInput.type!("14.5");
  await until(() => tagInput.dataset.value === "BAG-999" && weightInput.dataset.value === "14.5");
  screen.labelled("Save check-in")[0]!.press!();

  await until(() => screen!.text().includes("Tag BAG-999 was not found in today's manifest."));
});

test("Questions (conflicts), History preview & Go back, and Changing chat work end-to-end", async () => {
  routeParams.id = APP_ID;
  const doc = makeLaundryDoc();
  const conflict: Conflict = {
    id: "cnf_1234",
    itemKind: "app",
    itemId: APP_ID,
    kind: "same_field",
    field: "components.cmp_table01.title",
    label: "Orders list title",
    question: "Both you and the update renamed the orders list. Which name should stay?",
    options: [
      { id: "mine", label: "Keep mine" },
      { id: "theirs", label: "Use the new version" },
    ],
    mine: "My Dispatch Queue",
    theirs: "Today's Orders",
    theirsHash: "th1",
  };
  const summary = makeLaundrySummary({ conflicts: [conflict], conflictCount: 1, news: null, hasNews: false });
  const versions: AppVersionSummaryDto[] = [
    { id: "ver_0004", appId: APP_ID, parentId: "ver_0003", parent2Id: null, at: NOW, by: "company", words: "Added route map tab", origin: summary.origin, docHash: "h4", isBase: true },
    { id: "ver_0003", appId: APP_ID, parentId: null, parent2Id: null, at: "2026-12-19T14:00:00.000Z", by: "me", words: "Added Delivery notes column", origin: summary.origin, docHash: "h3", isBase: false },
  ];

  const resolvedAnswers: unknown[] = [];
  const wentBackTo: string[] = [];
  const createdThreads: unknown[] = [];

  rpc = installRpc({
    "system.health": () => healthFixture(),
    "apps.get": () => ({ summary, doc, version: versions[0]! }),
    "apps.page": () => makeOrdersPageResult(),
    "apps.resolveConflict": (params) => {
      resolvedAnswers.push(params);
      return {
        summary: { ...summary, conflicts: [], conflictCount: 0 },
        doc,
        version: versions[0]!,
        remainingConflicts: [],
      };
    },
    "apps.history": () => ({ items: versions }),
    "apps.version": () => ({ version: versions[1]!, doc }),
    "apps.goBack": (params) => {
      wentBackTo.push((params as { versionId: string }).versionId);
      return { summary: { ...summary, headVersionId: "ver_0005" }, doc, version: versions[1]! };
    },
    "threads.create": (params) => {
      createdThreads.push(params);
      return {
        thread: {
          id: newId("thread"),
          roleId: newId("agent"),
          title: (params as { title: string }).title,
          kind: "side_chat",
          status: "active",
          unreadCount: 0,
          createdAt: NOW,
          updatedAt: NOW,
        },
      };
    },
    "threads.messages": () => ({ items: [] }),
    "runs.list": () => ({ items: [] }),
  });

  await pod.addPod("https://helm.example", "token");
  pod.start();
  await until(() => pod.getSnapshot().state === "online");

  screen = await openScreen(createElement(AppInUseScreen));
  // Compact 1-line prompt keeps orders above the fold until tapped
  await until(() => screen!.text().includes("1 question about the update"));
  screen.labelled("1 question about the update")[0]!.press!();
  await until(() => screen!.text().includes("Both you and the update renamed the orders list."));
  // Never uses technical jargon "conflict"
  expect(screen.text().toLowerCase()).not.toContain("conflict");

  // Answer question
  screen.labelled("Use the new version")[0]!.press!();
  await until(() => resolvedAnswers.length === 1);

  // Open More -> History & go back -> preview earlier version -> Go back to this
  screen.labelled("More options")[0]!.press!();
  await until(() => screen!.text().includes("History & go back"));
  screen.labelled("History & go back")[0]!.press!();
  await until(() => screen!.text().includes("Added Delivery notes column"));
  screen.labelled("Added Delivery notes column")[0]!.press!();
  await until(() => screen!.text().includes("Go back to this"));
  screen.labelled("Go back to this")[0]!.press!();
  await until(() => wentBackTo.length === 1);
  expect(wentBackTo).toEqual(["ver_0003"]);

  // Open Changing sheet -> creates canonical thread
  screen.labelled("Change")[0]!.press!();
  await until(() => createdThreads.length === 1);
  expect(screen.text()).toContain("Point at a part on Orders");
});

test("Offline shows what was there last with its time and blocks actions without queuing anything silently", async () => {
  routeParams.id = APP_ID;
  const doc = makeLaundryDoc();
  const summary = makeLaundrySummary({ news: null, hasNews: false });
  const pageRes = makeOrdersPageResult();
  let actionCalls = 0;

  // Pre-seed the phone's offline cache (as if the person had viewed the app earlier)
  await saveAppsListCache("https://helm.example", { items: [summary], catalogue: [] });
  await saveAppDocCache("https://helm.example", APP_ID, { summary, doc });
  await saveAppPageCache("https://helm.example", APP_ID, "pg_orders01", "{}", pageRes);

  rpc = installRpc({
    "system.health": () => { throw new Error("Pod is away"); },
    "apps.action": () => { actionCalls++; return { ok: true, status: "done", requestId: "x" }; },
  });

  await pod.addPod("https://helm.example", "token");
  pod.start();
  await until(() => pod.getSnapshot().state === "offline");

  screen = await openScreen(createElement(AppInUseScreen));
  await until(() => screen!.text().includes("ORD-1004"));

  const text = screen.text();
  expect(text).toContain("You're offline");
  expect(text).toContain("nothing is sent silently later");
  expect(text).toContain("Grace Okafor-Alvarez");

  // Pressing a row action offline must NOT send or queue anything
  const msgBtn = screen.labelled("Message driver")[0];
  expect(msgBtn).toBeDefined();
  msgBtn!.press?.();
  await new Promise((r) => setTimeout(r, 30));
  expect(actionCalls).toBe(0);
});

test("Company settings screen renders first steps, items, what's new, approvals, go back, and Device tab links to it", async () => {
  const status: CompanySetupStatus = {
    connected: true,
    role: "admin",
    release: 5,
    latestRelease: 5,
    syncedAt: NOW,
    firstSteps: [
      { id: "fs1", label: "Sign in to FreshFold Laundry", done: false, kind: "signin" },
      { id: "fs2", label: "Connect company Slack", done: true, kind: "connection" },
    ],
    items: [
      { id: "si1", kind: "app", itemId: "freshfold-orders", label: "FreshFold Orders Desk", state: "on", release: 5, must: true, conflicts: [] },
      { id: "si2", kind: "skill", itemId: "dispatch-rules", label: "Dispatch rules", state: "removed_here", release: 4, must: false, conflicts: [] },
    ],
    news: [{ release: 5, at: NOW, words: "Added Driver Orientations app and updated dispatch hours." }],
  };
  const wentBack: unknown[] = [];
  const decided: unknown[] = [];

  await saveCompanyStatusCache("https://helm.example", status);

  rpc = installRpc({
    "system.health": () => healthFixture(),
    "company.setup.status": () => status,
    "company.setup.releases": () => ({
      releases: [{ number: 5, at: NOW, author: "Dana Ops", words: "Added Driver Orientations", itemCount: 2 }],
    }),
    "company.approvals.list": () => ({
      items: [{
        id: "apr_1",
        hubAppId: "late-orders",
        name: "Today's Late Orders",
        about: "Late pickup tracker",
        authorId: "usr_2",
        authorName: "Sam Dispatcher",
        release: 1,
        words: "First version",
        reads: ["orders"],
        writes: ["driver_message"],
        changes: ["New app"],
        screenshots: [],
        submittedAt: NOW,
      }],
    }),
    "company.setup.goBack": (params) => {
      wentBack.push(params);
      return { ok: true, status };
    },
    "company.approvals.decide": (params) => {
      decided.push(params);
      return { ok: true, state: "live" };
    },
  });

  await pod.addPod("https://helm.example", "token");
  pod.start();
  await until(() => pod.getSnapshot().state === "online");

  // Device (Settings) tab shows the Company card
  screen = await openScreen(createElement(DeviceScreen));
  await until(() => screen!.text().includes("Company"));
  expect(screen.text()).toContain("Shared apps, what you changed, updates & go back");
  await screen.close();

  // Company screen renders everything
  screen = await openScreen(createElement(CompanySettingsScreen));
  await until(() => screen!.text().includes("Sign in to FreshFold Laundry"));

  const text = screen.text();
  expect(text).toContain("First steps");
  expect(text).toContain("What's new");
  expect(text).toContain("Added Driver Orientations app");
  expect(text).toContain("Waiting for approval");
  expect(text).toContain("Today's Late Orders");
  expect(text).toContain("Sam Dispatcher");
  expect(text).toContain("What you have from the company");
  expect(text).toContain("Dispatch rules");

  // Go back on a company item
  screen.labelled("Go back")[0]!.press!();
  await until(() => wentBack.length === 1);

  // Approve waiting shared app
  screen.labelled("Approve & make live")[0]!.press!();
  await until(() => decided.length === 1);
  expect(decided[0]).toMatchObject({ id: "apr_1", approve: true });
});

test("Mobile mixed kept app shows per-part 'From …' stamp on frozen stats and omits duplicates when whole app is snapshot", async () => {
  const snapIso = new Date(2027, 0, 2, 3, 10, 0).toISOString();
  const mixedDoc: AppDoc = {
    schemaVersion: 1,
    id: APP_ID,
    name: "Rush Dispatch Desk",
    revision: 1,
    homePageId: "pg_home01",
    connections: { laundry: { name: "FreshFold", template: "freshfold", why: "Orders" } },
    pages: {
      pg_home01: {
        name: "Home",
        components: ["cmp_live01", "cmp_froz01"],
      },
    },
    queries: {
      qry_cnt01: { kind: "aggregate", pageId: "pg_home01", connection: "laundry", resource: "orders", metrics: ["count"] },
    },
    components: {
      cmp_live01: { type: "widget", kind: "stat", label: "Rush orders", query: "qry_cnt01", valueField: "count", value: 4 },
      cmp_froz01: { type: "widget", kind: "stat", label: "Late rush orders", value: 5, snapshotAt: snapIso },
    },
  };

  const baseHost: MobileAppHost = {
    appId: APP_ID,
    doc: mixedDoc,
    isCompanyApp: false,
    loading: false,
    offline: false,
    pageData: {
      appId: APP_ID,
      pageId: "pg_home01",
      docHash: "h1",
      fetchedAt: NOW,
      offline: false,
      connections: [],
      warnings: [],
      sources: {
        qry_cnt01: { queryId: "qry_cnt01", status: "ok", rows: [{ count: 4 }] },
      },
    },
    entry: { pageId: "pg_home01", params: {}, state: {} },
    params: {},
    inputs: () => undefined,
    setInputs: () => undefined,
    setPage: () => undefined,
    setSort: () => undefined,
    resolve: () => ({ kind: "disabled", reason: "none" }),
    follow: () => undefined,
    selected: () => [],
    toggleSelected: () => undefined,
    clearSelected: () => undefined,
    runAction: () => undefined,
    refresh: () => undefined,
    reset: () => undefined,
    retrySource: () => undefined,
    fixWithHelm: () => undefined,
    tellOwner: () => undefined,
    bindSlot: async () => undefined,
    loadRecordHistory: async () => [],
    loadRecordComments: async () => [],
    lookupRecords: async () => [],
  };

  // Mixed app (shellShowsSnapshotBanner = false): frozen stat shows its own "From 2 January, 03:10"
  screen = await openScreen(createElement(AppPageRenderer, { host: { ...baseHost, shellShowsSnapshotBanner: false } }));
  await until(() => screen!.text().includes("Rush orders"));
  expect(screen.text()).toContain("Late rush orders");
  expect(screen.text()).toContain("From 2 January, 03:10");
  await screen.close();

  // Whole-app snapshot (shellShowsSnapshotBanner = true): part does NOT duplicate "From 2 January, 03:10"
  screen = await openScreen(createElement(AppPageRenderer, { host: { ...baseHost, shellShowsSnapshotBanner: true } }));
  await until(() => screen!.text().includes("Rush orders"));
  expect(screen.text()).not.toContain("From 2 January, 03:10");
  await screen.close();
  screen = undefined;
});

test("Finding 19: phone Orders page never stutters search placeholder, renders one search box, hides false saved bar on fresh cache, and shows compact stat strip", async () => {
  expect(searchPlaceholder("Search orders")).toBe("Search orders…");
  expect(searchPlaceholder("Orders")).toBe("Search orders…");
  expect(searchA11yLabel("Search orders")).toBe("Search orders");
  expect(isRealUpdateWords("Everything is up to date.")).toBe(false);
  expect(isRealUpdateWords("Added a priority filter")).toBe(true);

  routeParams.id = APP_ID;
  const doc = makeLaundryDoc();
  // Match FreshFold Orders Desk structure: 3-column stat row + "Search orders" filter + table with >6 rows
  doc.components.cmp_filters01 = {
    type: "filters",
    fields: [
      { id: "flt_search01", key: "q", label: "Search orders", input: "text" },
      { id: "flt_status01", key: "status", label: "Status", input: "select", options: [{ label: "Washing", value: "washing" }] },
    ],
  };
  doc.components.cmp_stat01 = { type: "widget", kind: "stat", label: "Total orders", value: 300 };
  doc.components.cmp_stat02 = { type: "widget", kind: "stat", label: "Rush orders", value: 75, tone: "warning" };
  doc.components.cmp_stat03 = { type: "widget", kind: "stat", label: "Available drivers", value: 5, tone: "success" };
  doc.components.cmp_kpis01 = {
    type: "columns",
    columns: [
      { id: "itm_col01", children: ["cmp_stat01"] },
      { id: "itm_col02", children: ["cmp_stat02"] },
      { id: "itm_col03", children: ["cmp_stat03"] },
    ],
  };
  doc.pages.pg_orders01!.components = ["cmp_kpis01", "cmp_filters01", "cmp_table01"];

  const summary = makeLaundrySummary({
    news: { release: 2, words: "Everything is up to date.", at: NOW },
    hasNews: true,
  });

  const manyRows = Array.from({ length: 10 }, (_, i) => ({
    id: `ord_${i + 1}`,
    order_number: `LD-10000${i + 1}`,
    customer_name: `Customer ${i + 1}`,
    status: i % 2 === 0 ? "picked_up" : "washing",
    notes: "Standard",
  }));

  let staleError = false;
  rpc = installRpc({
    "system.health": () => healthFixture(),
    "apps.get": () => ({ summary, doc, version: null }),
    "apps.page": () => ({
      ...makeOrdersPageResult(),
      sources: {
        qry_orders01: staleError
          ? {
            queryId: "qry_orders01",
            status: "cached",
            cached: true,
            stale: true,
            errorKind: "server_away",
            errorMessage: "FreshFold Laundry isn't answering.",
            canRetry: true,
            page: 1,
            pageSize: 15,
            total: 300,
            hasMore: true,
            fetchedAt: NOW,
            rows: manyRows,
          }
          : {
            queryId: "qry_orders01",
            status: "cached",
            cached: true,
            stale: false,
            page: 1,
            pageSize: 15,
            total: 300,
            hasMore: true,
            fetchedAt: NOW,
            rows: manyRows,
          },
      },
    }),
  });

  await pod.addPod("https://helm.example", "token");
  pod.start();
  await until(() => pod.getSnapshot().state === "online");

  screen = await openScreen(createElement(AppInUseScreen));
  await until(() => screen!.text().includes("LD-100001"));

  const text = screen.text();
  expect(text).toContain("Total orders");
  expect(text).toContain("300");
  expect(text).toContain("Rush orders");
  expect(text).toContain("Available drivers");
  // No false "Showing saved" bar on fresh online cache hit, and no bogus "Everything is up to date." banner
  expect(text).not.toContain("Showing saved");
  expect(text).not.toContain("Everything is up to date.");
  // Only ONE search input on the page, and no stuttering "Search search orders…"
  expect(screen.labelled("Search orders").length).toBe(1);
  expect(screen.labelled("Search Today's Orders").length).toBe(0);
  expect(screen.labelled("Search Search orders").length).toBe(0);

  // When a live refresh actually fails and falls back to stale cache, show the error bar with Try again
  staleError = true;
  await until(() => screen!.labelled("Refresh")[0]?.dataset.busy !== "true");
  screen.labelled("Refresh")[0]!.press!();
  await until(() => screen!.text().includes("Showing what was there"));
  expect(screen.text()).toContain("Try again");
});

test("Finding 27: Company screen uses Person role, dates and names in What's new (no 'Update 2'), and hides Go back when unchanged", async () => {
  const status: CompanySetupStatus = {
    connected: true,
    role: "person",
    release: 2,
    latestRelease: 2,
    syncedAt: NOW,
    firstSteps: [],
    items: [
      { id: "si1", kind: "app", itemId: "freshfold-orders", label: "FreshFold Orders Desk", state: "on", release: 2, must: true, canGoBack: false, conflicts: [] },
      { id: "si2", kind: "connection", itemId: "laundry", label: "FreshFold Laundry", state: "on", release: 2, must: true, canGoBack: false, conflicts: [] },
      { id: "si3", kind: "skill", itemId: "dispatch-rules", label: "Dispatch rules", state: "on", release: 2, must: false, canGoBack: true, conflicts: [] },
    ],
    news: [
      { release: 2, at: NOW, words: "Everything is up to date." },
      { release: 3, at: NOW, words: "Everything is up to date. Updated Dispatch rules." },
      { release: 1, at: NOW, words: "FreshFold Orders Desk: Added rush priority badge." },
      { release: 2, at: NOW, words: "Added FreshFold Laundry connection." },
    ],
  };

  rpc = installRpc({
    "system.health": () => healthFixture(),
    "company.setup.status": () => status,
    "company.setup.releases": () => ({
      releases: [{ number: 2, at: NOW, author: "Dana Ops", words: "Added FreshFold Laundry", itemCount: 3 }],
    }),
  });

  await pod.addPod("https://helm.example", "token");
  pod.start();
  await until(() => pod.getSnapshot().state === "online");

  screen = await openScreen(createElement(CompanySettingsScreen));
  await until(() => screen!.text().includes("FreshFold Orders Desk"));

  const text = screen.text();
  // Role is Person, not Member; no raw "Update 2" / "Update 1" badges or "release 2"
  expect(text).toContain("Person");
  expect(text).not.toContain("Member");
  expect(text).not.toContain("Update 2");
  expect(text).not.toContain("Update 1");
  expect(text).not.toContain("release 2");
  // No-op "Everything is up to date." filtered out; real items show names & formatted date
  expect(text).not.toContain("Everything is up to date.");
  expect(text).toContain("Company setup");
  expect(text).toContain("Added rush priority badge.");
  expect(text).toContain("20 Dec");
  // Go back appears ONLY for the 1 item with canGoBack: true (not the 2 freshly installed unchanged items)
  expect(screen.labelled("Go back").length).toBe(1);
});

test("Chat UiPart turns Keep as app into Open app after keeping", async () => {
  screen = await openScreen(
    createElement(UiPart, {
      ui: {
        id: "ui_rush01" as any,
        threadId: "thr_rush01" as any,
        title: "Today's Late Rush Orders",
        fallback: "Late rush orders summary",
        kind: "blocks",
        payload: {
          blocks: [
            {
              type: "table",
              rowIdKey: "id",
              title: "Rush queue",
              columns: [
                { key: "id", label: "Order" },
                { key: "status", label: "Status", kind: "badge" },
              ],
              rows: [{ id: "LD-100001", status: "OUT_FOR_DELIVERY" }],
            },
          ],
        },
        createdAt: NOW,
      },
      onKeepAsApp: async () => ({
        summary: { id: "app_kept01", name: "Today's Late Rush Orders" } as any,
        doc: { id: "app_kept01", name: "Today's Late Rush Orders" } as any,
        version: {} as any,
      }),
    }),
  );

  await until(() => screen!.text().includes("Out for delivery"));
  expect(screen.text()).toContain("Out for delivery");
  screen.labelled("Keep as app")[0]!.press!();
  await until(() => screen!.labelled("Open app").length === 1);
  expect(screen.labelled("Keep as app").length).toBe(0);
});

test("What a person has open in History and Share stays when the page behind draws again, and nothing is loaded twice", async () => {
  const doc = makeLaundryDoc();
  const origin = makeLaundrySummary({}).origin;
  const earlier: AppVersionSummaryDto = { id: "ver_0003", appId: APP_ID, parentId: null, parent2Id: null, at: NOW, by: "me", words: "Added Delivery notes column", origin, docHash: "h3", isBase: false };
  let drawAgain: () => void = () => undefined;
  let loads = 0;
  const behind = (sheet: () => ReturnType<typeof createElement>) => function Behind() {
    const [, draw] = useState(0);
    drawAgain = () => draw((n) => n + 1);
    return sheet();
  };
  const settle = () => new Promise((r) => setTimeout(r, 40));

  screen = await openScreen(createElement(behind(() => createElement(HistorySheet, {
    visible: true, appId: APP_ID, currentVersionId: "ver_0004" as AppVersionId, offline: false,
    loadHistory: async () => { loads++; return [earlier]; },
    loadVersion: async () => ({ version: earlier, doc }),
    onGoBack: async () => undefined, onUndo: async () => undefined, onClose: () => undefined,
  }))));
  await until(() => screen!.text().includes("Added Delivery notes column"));
  screen.labelled("Added Delivery notes column")[0]!.press!();
  await until(() => screen!.text().includes("Go back to this"));
  drawAgain();
  await settle();
  expect(screen.text()).toContain("Go back to this");
  expect(loads).toBe(1);
  await screen.close();

  loads = 0;
  screen = await openScreen(createElement(behind(() => createElement(ShareAppSheet, {
    visible: true, doc, origin, offline: false,
    loadPreview: async () => { loads++; return null; },
    onShare: async () => ({ state: "waiting" as const, message: "Dana will look at it.", release: 1 }),
    onClose: () => undefined,
  }))));
  await until(() => loads === 1);
  const shareButton = () => screen!.labelled("Share the new version")[0] ?? screen!.labelled("Share")[0];
  await until(() => Boolean(shareButton()));
  shareButton()!.press!();
  await until(() => screen!.text().includes("Dana will look at it."));
  drawAgain();
  await settle();
  expect(screen.text()).toContain("Dana will look at it.");
  expect(loads).toBe(1);
});

test("ShareAppSheet warns about frozen parts with exact wording and 3 choices (Leave them out, Make them live first, Share them as they are)", async () => {
  const snapAt = new Date(2027, 0, 2, 3, 10, 0).toISOString();
  const baseDoc = makeLaundryDoc();
  const frozenDoc: AppDoc = {
    ...baseDoc,
    components: {
      ...baseDoc.components,
      cmp_froz1: { type: "widget", kind: "stat", label: "Total value", text: "$1,240", snapshotAt: snapAt },
      cmp_froz2: { type: "widget", kind: "stat", label: "Late rush orders", value: 5, snapshotAt: snapAt },
    },
  };
  const sharedInputs: { frozenParts?: string }[] = [];
  let makeLiveCount = 0;

  screen = await openScreen(
    createElement(ShareAppSheet, {
      visible: true,
      doc: frozenDoc,
      origin: null,
      offline: false,
      onShare: async (input) => {
        sharedInputs.push({ frozenParts: input.frozenParts });
        return { state: "live" as const, release: 1, message: "Shared" };
      },
      onMakeLiveFirst: () => {
        makeLiveCount++;
      },
      onClose: () => {},
    }),
  );

  await until(() => screen!.text().includes("Leave them out"));
  const text = screen.text();
  expect(text).toContain(
    "These parts hold numbers and rows saved on 2 January and everybody will see them: Total value, Late rush orders.",
  );
  expect(screen.labelled("Leave them out").length).toBe(1);
  expect(screen.labelled("Make them live first").length).toBe(1);
  expect(screen.labelled("Share them as they are").length).toBe(1);

  screen.labelled("Make them live first")[0]!.press!();
  expect(makeLiveCount).toBe(1);

  screen.labelled("Leave them out")[0]!.press!();
  await until(() => sharedInputs.length === 1);
  expect(sharedInputs[0]?.frozenParts).toBe("omit");

  screen.labelled("Share them as they are")[0]!.press!();
  await until(() => sharedInputs.length === 2);
  expect(sharedInputs[1]?.frozenParts).toBe("include");

  await screen.close();

  // Clean live app without frozen parts must NOT show the frozen warning!
  screen = await openScreen(
    createElement(ShareAppSheet, {
      visible: true,
      doc: baseDoc,
      origin: null,
      offline: false,
      onShare: async () => ({ state: "live" as const, release: 1, message: "Shared" }),
      onClose: () => {},
    }),
  );
  await until(() => screen!.text().includes("Share with the company"));
  expect(screen.text()).not.toContain("everybody will see them");
  expect(screen.labelled("Leave them out").length).toBe(0);
});

test("Phone custom detail page with non-id param (order_id) hands opened record to History and Comments", async () => {
  routeParams.id = APP_ID;
  const doc = makeLaundryDoc();
  // Rename detail page param to `order_id` while History/Comments still reference `{ param: "id" }`
  const detailPage = doc.pages.pg_detail01!;
  detailPage.params = { order_id: { type: "id", required: true } };
  const detailQ = doc.queries.qry_detail01;
  if (detailQ && detailQ.kind === "get") {
    detailQ.id = { param: "order_id" };
  }
  doc.components.cmp_history01 = {
    type: "recordHistory",
    label: "History",
    connection: "laundry",
    resource: "orders",
    recordId: { param: "id" },
  };
  doc.components.cmp_comments01 = {
    type: "recordComments",
    label: "Comments",
    connection: "laundry",
    resource: "orders",
    recordId: { param: "id" },
    allowAdd: true,
  };
  detailPage.components = ["cmp_detail01" as ComponentId, "cmp_history01" as ComponentId, "cmp_comments01" as ComponentId];
  const tbl = doc.components.cmp_table01;
  if (tbl && tbl.type === "table") {
    tbl.rowLink = { kind: "record", connection: "laundry", resource: "orders", id: { row: "id" } };
  }

  const summary = makeLaundrySummary({ news: null, hasNews: false });
  const historyCalls: unknown[] = [];
  const commentCalls: unknown[] = [];
  const pageCalls: unknown[] = [];
  rpc = installRpc({
    "system.health": () => healthFixture(),
    "apps.get": () => ({ summary, doc, version: null }),
    "apps.page": (p) => {
      pageCalls.push(p);
      if ((p as { pageId: string }).pageId === "pg_detail01") {
        return {
          appId: APP_ID,
          pageId: "pg_detail01" as PageId,
          docHash: "det",
          fetchedAt: NOW,
          offline: false,
          sources: {
            qry_detail01: {
              queryId: "qry_detail01" as QueryId,
              status: "ok",
              rows: [{ id: "ord_1004", order_number: "ORD-1004", customer_name: "Grace Okafor-Alvarez", status: "washing" }],
              fetchedAt: NOW,
            },
          },
          connections: [{ slot: "laundry", name: "FreshFold Laundry", why: "Orders", state: "matched", candidates: [] }],
          warnings: [],
        };
      }
      return makeOrdersPageResult();
    },
    "apps.recordHistory": (p) => {
      historyCalls.push(p);
      return { items: [{ id: "h1", at: NOW, by: "System", summary: "orders #ord_1004 created" }] };
    },
    "apps.recordComments": (p) => {
      commentCalls.push(p);
      return { items: [{ id: "c1", at: NOW, by: "Dana", text: "Leave at side porch." }] };
    },
  });

  await pod.addPod("https://helm.example", "token");
  pod.start();
  await until(() => pod.getSnapshot().state === "online");

  screen = await openScreen(createElement(AppInUseScreen));
  await until(() => screen!.text().includes("ORD-1004"));
  screen.labelled("Open ORD-1004 · Grace Okafor-Alvarez")[0]!.press!();

  await until(() => screen!.text().includes("orders #ord_1004 created") && screen!.text().includes("Leave at side porch."));
  expect(pageCalls.some((c) => (c as { pageId?: string; params?: Record<string, unknown> }).pageId === "pg_detail01" && (c as { params?: Record<string, unknown> }).params?.order_id === "ord_1004")).toBe(true);
  expect(historyCalls.length).toBeGreaterThan(0);
  expect(commentCalls.length).toBeGreaterThan(0);
  expect(screen.text()).not.toContain("Open a record to see its history.");
  expect(screen.text()).not.toContain("Open a record to see comments.");
});

test("Phone automatic record page hands opened record to History and Comments", async () => {
  routeParams.id = APP_ID;
  const doc = makeLaundryDoc();
  // Remove custom detail page so tapping a row opens the automatic (`auto:`) record detail page.
  delete doc.pages.pg_detail01;
  delete doc.queries.qry_detail01;
  const tbl = doc.components.cmp_table01;
  if (tbl && tbl.type === "table") {
    tbl.rowLink = { kind: "record", connection: "laundry", resource: "orders", id: { row: "id" } };
  }

  const autoDoc = makeLaundryDoc();
  const autoDetailPageId = "pg_autodet1" as PageId;
  autoDoc.pages = {
    [autoDetailPageId]: {
      name: "Order",
      params: { id: { type: "id", required: true } },
      components: ["cmp_detail01" as ComponentId, "cmp_history01" as ComponentId, "cmp_comments01" as ComponentId],
    },
  };
  autoDoc.queries = {
    qry_detail01: { kind: "get", pageId: autoDetailPageId, connection: "laundry", resource: "orders", id: { param: "id" } },
  };
  autoDoc.components.cmp_history01 = {
    type: "recordHistory",
    label: "History",
    connection: "laundry",
    resource: "orders",
    recordId: { param: "id" },
  };
  autoDoc.components.cmp_comments01 = {
    type: "recordComments",
    label: "Comments",
    connection: "laundry",
    resource: "orders",
    recordId: { param: "id" },
    allowAdd: true,
  };

  const summary = makeLaundrySummary({ news: null, hasNews: false });
  const historyCalls: unknown[] = [];
  const commentCalls: unknown[] = [];
  rpc = installRpc({
    "system.health": () => healthFixture(),
    "apps.get": () => ({ summary, doc, version: null }),
    "apps.page": () => makeOrdersPageResult(),
    "apps.autoPage": () => ({
      pageId: autoDetailPageId,
      doc: autoDoc,
      sources: {
        qry_detail01: {
          queryId: "qry_detail01" as QueryId,
          status: "ok",
          rows: [{ id: "ord_1004", order_number: "ORD-1004", customer_name: "Grace Okafor-Alvarez", status: "washing" }],
          fetchedAt: NOW,
        },
      },
      connections: [{ slot: "laundry", name: "FreshFold Laundry", why: "Orders", state: "matched", candidates: [] }],
    }),
    "apps.recordHistory": (p) => {
      historyCalls.push(p);
      return { items: [{ id: "h1", at: NOW, by: "System", summary: "auto orders #ord_1004 created" }] };
    },
    "apps.recordComments": (p) => {
      commentCalls.push(p);
      return { items: [{ id: "c1", at: NOW, by: "Dana", text: "Auto page note." }] };
    },
  });

  await pod.addPod("https://helm.example", "token");
  pod.start();
  await until(() => pod.getSnapshot().state === "online");

  screen = await openScreen(createElement(AppInUseScreen));
  await until(() => screen!.text().includes("ORD-1004"));
  screen.labelled("Open ORD-1004 · Grace Okafor-Alvarez")[0]!.press!();

  await until(() => screen!.text().includes("auto orders #ord_1004 created") && screen!.text().includes("Auto page note."));
  expect(historyCalls.length).toBeGreaterThan(0);
  expect(commentCalls.length).toBeGreaterThan(0);
  expect(screen.text()).not.toContain("Open a record to see its history.");
  expect(screen.text()).not.toContain("Open a record to see comments.");
});
