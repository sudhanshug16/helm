/**
 * Shared real-stack test harness connecting real Desktop and Phone app UIs to a real
 * in-process Helm computer (`HelmCore` + `AppStoreService` + `AppRuntimeService` + `McpClientManager`)
 * backed by a real made-up laundry tool server (`LaundryMcpServer`).
 *
 * Zero mocks between UI and computer: every page load, filter, sort, paging click,
 * row click, row button, batch action, detail action, form submit, widget button,
 * comment write, and undo runs through the real daemon services and mutates the real
 * tool server state.
 *
 * Designed to be imported by desktop, mobile, and daemon tests alike and finish in < 5s.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelmCore } from "@helm/core";
import {
  APP_SCHEMA_VERSION,
  canonicalAppDoc,
  newStudioId,
  type AppDoc,
  type AppId,
  type AppSummary,
  type AppVersionId,
  type AppVersionSummaryDto,
  type AppsActionInput,
  type AppsAutoPageInput,
  type AppsCheckInput,
  type AppsCreateInput,
  type AppsEditInput,
  type AppsPageInput,
  type AppsSaveDocInput,
  type ComponentId,
  type PageId,
  type QueryId,
} from "@helm/protocol";
import { AppsService } from "../../apps";
import { SecretStore } from "../../secrets";
import { McpClientManager } from "../../tools/mcp-client";
import { createLaundryMcpServer, type LaundryMcpOptions, type LaundryMcpServer } from "./laundry-mcp";

export interface LiveAppComputerOptions extends LaundryMcpOptions {
  /** Register the laundry server in Company Setup so it auto-matches without consent (default true). */
  registerAsCompany?: boolean;
  /** Fixed starting ISO clock timestamp (default "2026-11-01T10:00:00.000Z"). */
  nowIso?: string;
}

export interface LiveAppsApi {
  list(includeDeleted?: boolean): Promise<{ items: AppSummary[] }>;
  get(appId: AppId): Promise<{ summary: AppSummary; doc: AppDoc; version: AppVersionSummaryDto | null }>;
  create(input: AppsCreateInput): Promise<{ summary: AppSummary; doc: AppDoc; version: AppVersionSummaryDto }>;
  edit(input: AppsEditInput): Promise<ReturnType<AppsService["store"]["edit"]>>;
  saveDoc(input: AppsSaveDocInput): Promise<ReturnType<AppsService["store"]["saveDoc"]>>;
  delete(appId: AppId): Promise<{ deleted: boolean }>;
  history(appId: AppId, limit?: number): Promise<{ items: AppVersionSummaryDto[] }>;
  version(appId: AppId, versionId: AppVersionId): Promise<{ version: AppVersionSummaryDto; doc: AppDoc }>;
  undo(appId: AppId): Promise<{ summary: AppSummary; doc: AppDoc; version: AppVersionSummaryDto }>;
  goBack(input: { appId: AppId; versionId: AppVersionId; words?: string }): Promise<{ summary: AppSummary; doc: AppDoc; version: AppVersionSummaryDto }>;
  bindSlot(input: { appId: AppId; slot: string; connectionId: string | null }): Promise<{ slotBindings: Record<string, string> }>;
  dismissNews(appId: AppId): Promise<{ summary: AppSummary }>;
  keep(input: { name?: string; doc?: AppDoc; chatUiId?: string; icon?: string; description?: string; words?: string }): Promise<{ summary: AppSummary; doc: AppDoc; version: AppVersionSummaryDto }>;
  page(input: AppsPageInput, signal?: AbortSignal): ReturnType<AppsService["runtime"]["page"]>;
  action(input: AppsActionInput, signal?: AbortSignal): ReturnType<AppsService["runtime"]["action"]>;
  autoPage(input: AppsAutoPageInput, signal?: AbortSignal): ReturnType<AppsService["runtime"]["autoPage"]>;
  promoteAutoPage(input: { appId: AppId; connection: string; resource: string; kind: "list" | "detail" | "form"; name?: string }): ReturnType<AppsService["runtime"]["promoteAutoPage"]>;
  check(input: AppsCheckInput, signal?: AbortSignal): ReturnType<AppsService["runtime"]["check"]>;
  connections(input?: { appId?: AppId; doc?: AppDoc }): ReturnType<AppsService["runtime"]["connections"]>;
  recordHistory(input: { appId: AppId; connection: string; resource: string; recordId: string; limit?: number }): ReturnType<AppsService["runtime"]["recordHistory"]>;
  recordComments(input: { appId: AppId; connection: string; resource: string; recordId: string; addText?: string }): ReturnType<AppsService["runtime"]["recordComments"]>;
  flagIssue(input: { appId: AppId; title: string; detail?: string; sourceId?: string; componentId?: ComponentId }): ReturnType<AppsService["runtime"]["flagIssue"]>;
  catalogue(): Promise<{ items: never[]; role: null }>;
  install(input: { hubAppId: string }): Promise<never>;
  share(input: { appId: AppId; name: string; about?: string; words?: string; audience?: "opt_in" | "everybody" }): Promise<never>;
  updateCheck(input?: { appId?: AppId }): Promise<{ updated: []; conflicts: []; withdrawn: []; recalled: [] }>;
  resolveConflict(input: { appId: AppId; answers: never[] }): Promise<never>;
}

export interface LiveAppComputer {
  readonly dataDir: string;
  readonly core: HelmCore;
  readonly laundry: LaundryMcpServer;
  readonly mcp: McpClientManager;
  readonly apps: AppsService;
  readonly appsApi: LiveAppsApi;
  readonly flaggedIssues: Array<{ appId: AppId; title: string; detail?: string; componentId?: ComponentId }>;
  nowMs(): number;
  advanceMs(ms: number): void;
  /** Save a canonical AppDoc in the real core store and return its stored summary + doc. */
  saveApp(doc: AppDoc, words?: string): { summary: AppSummary; doc: AppDoc; version: AppVersionSummaryDto };
  /** Dispatch any `apps.*` JSON-RPC call directly to the real in-process computer (used by Phone's RPC layer). */
  dispatchRpc(method: string, params: Record<string, unknown>): Promise<unknown>;
  close(): void;
}

/**
 * Boot a real in-process Helm computer (`HelmCore` + `AppsService` + `McpClientManager`)
 * connected to a real `LaundryMcpServer` over in-process fetch.
 */
export function createLiveAppComputer(opts: LiveAppComputerOptions = {}): LiveAppComputer {
  const dataDir = mkdtempSync(join(tmpdir(), "helm-live-app-harness-"));
  let currentMs = Date.parse(opts.nowIso ?? "2026-11-01T10:00:00.000Z");
  const clock = () => new Date(currentMs);
  const core = new HelmCore({ path: ":memory:", clock });
  const laundry = createLaundryMcpServer({
    orderCount: opts.orderCount ?? 36,
    customerCount: opts.customerCount ?? 12,
    driverCount: opts.driverCount ?? 6,
    orientationCount: opts.orientationCount ?? 4,
    slowDelayMs: opts.slowDelayMs ?? 5,
    ...opts,
  });

  const secrets = new SecretStore(join(dataDir, "secrets.json"));
  const mcp = new McpClientManager(secrets, undefined, laundry.fetch);
  mcp.register({
    id: "laundry",
    name: "Suds & Fold",
    transport: "http",
    url: laundry.baseUrl,
    enabled: true,
  });

  if (opts.registerAsCompany !== false) {
    core.setupItems.upsert({
      kind: "connection",
      itemId: "laundry",
      base: { id: "laundry", name: "Suds & Fold", url: laundry.baseUrl },
      release: 1,
      state: "on",
    });
  }

  const flaggedIssues: LiveAppComputer["flaggedIssues"] = [];

  const apps = new AppsService(core, {
    dataDir,
    runtime: {
      mcp,
      dataDir,
      clock,
      identity: { userId: () => "usr_harness1", deviceId: () => "dev_harness1" },
      reportIssueToHub: async (issue) => {
        flaggedIssues.push({
          appId: issue.appId,
          title: issue.title,
          ...(issue.detail ? { detail: issue.detail } : {}),
          ...(issue.componentId ? { componentId: issue.componentId } : {}),
        });
        return true;
      },
    },
  });

  const appsApi: LiveAppsApi = {
    list: async (includeDeleted) => ({ items: apps.store.list({ includeDeleted }) }),
    get: async (appId) => apps.store.get(appId),
    create: async (input) => apps.store.create(input),
    edit: async (input) => apps.store.edit(input),
    saveDoc: async (input) => apps.store.saveDoc(input),
    delete: async (appId) => apps.store.delete(appId),
    history: async (appId, limit) => ({ items: apps.store.history(appId, limit) }),
    version: async (appId, versionId) => apps.store.version(appId, versionId),
    undo: async (appId) => apps.store.undo(appId),
    goBack: async (input) => apps.store.goBack(input.appId, input.versionId, input.words),
    bindSlot: async (input) => apps.store.bindSlot(input.appId, input.slot, input.connectionId),
    dismissNews: async (appId) => apps.store.dismissNews(appId),
    keep: async (input) => {
      if (!input.doc || !input.name) throw new Error("apps.keep requires name and doc in harness");
      return apps.store.create({
        name: input.name,
        doc: input.doc,
        ...(input.icon ? { icon: input.icon } : {}),
        ...(input.description ? { description: input.description } : {}),
        ...(input.words ? { words: input.words } : {}),
      });
    },
    page: (input, signal) => apps.runtime.page(input, signal),
    action: (input, signal) => apps.runtime.action(input, signal),
    autoPage: (input, signal) => apps.runtime.autoPage(input, signal),
    promoteAutoPage: (input) => apps.runtime.promoteAutoPage(input),
    check: (input, signal) => apps.runtime.check(input, signal),
    connections: (input) => apps.runtime.connections(input ?? {}),
    recordHistory: (input) => apps.runtime.recordHistory(input),
    recordComments: (input) => apps.runtime.recordComments(input),
    flagIssue: (input) => apps.runtime.flagIssue(input),
    catalogue: async () => ({ items: [], role: null }),
    install: async () => {
      throw new Error("Hub install is not wired in local computer harness.");
    },
    share: async () => {
      throw new Error("Hub share is not wired in local computer harness.");
    },
    updateCheck: async () => ({ updated: [], conflicts: [], withdrawn: [], recalled: [] }),
    resolveConflict: async () => {
      throw new Error("Conflict resolution is not wired in local computer harness.");
    },
  };

  async function dispatchRpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "apps.list":
        return appsApi.list(Boolean(params.includeDeleted));
      case "apps.get":
        return appsApi.get(params.appId as AppId);
      case "apps.create":
        return appsApi.create(params as unknown as AppsCreateInput);
      case "apps.edit":
        return appsApi.edit(params as unknown as AppsEditInput);
      case "apps.saveDoc":
        return appsApi.saveDoc(params as unknown as AppsSaveDocInput);
      case "apps.delete":
        return appsApi.delete(params.appId as AppId);
      case "apps.history":
        return appsApi.history(params.appId as AppId, params.limit as number | undefined);
      case "apps.version":
        return appsApi.version(params.appId as AppId, params.versionId as AppVersionId);
      case "apps.undo":
        return appsApi.undo(params.appId as AppId);
      case "apps.goBack":
        return appsApi.goBack(params as unknown as { appId: AppId; versionId: AppVersionId; words?: string });
      case "apps.bindSlot":
        return appsApi.bindSlot(params as unknown as { appId: AppId; slot: string; connectionId: string | null });
      case "apps.dismissNews":
        return appsApi.dismissNews(params.appId as AppId);
      case "apps.page":
        return appsApi.page(params as unknown as AppsPageInput);
      case "apps.action":
        return appsApi.action(params as unknown as AppsActionInput);
      case "apps.autoPage":
        return appsApi.autoPage(params as unknown as AppsAutoPageInput);
      case "apps.promoteAutoPage":
        return appsApi.promoteAutoPage(
          params as unknown as { appId: AppId; connection: string; resource: string; kind: "list" | "detail" | "form"; name?: string },
        );
      case "apps.check":
        return appsApi.check(params as unknown as AppsCheckInput);
      case "apps.connections":
        return appsApi.connections(params as { appId?: AppId; doc?: AppDoc });
      case "apps.recordHistory":
        return appsApi.recordHistory(params as unknown as { appId: AppId; connection: string; resource: string; recordId: string; limit?: number });
      case "apps.recordComments":
        return appsApi.recordComments(params as unknown as { appId: AppId; connection: string; resource: string; recordId: string; addText?: string });
      case "apps.flagIssue":
        return appsApi.flagIssue(params as unknown as { appId: AppId; title: string; detail?: string; sourceId?: string; componentId?: ComponentId });
      case "apps.catalogue":
        return appsApi.catalogue();
      case "apps.updateCheck":
        return appsApi.updateCheck(params as { appId?: AppId });
      default:
        throw new Error(`Unhandled RPC method in live app harness: ${method}`);
    }
  }

  return {
    dataDir,
    core,
    laundry,
    mcp,
    apps,
    appsApi,
    flaggedIssues,
    nowMs: () => currentMs,
    advanceMs: (ms: number) => {
      currentMs += ms;
    },
    saveApp(doc: AppDoc, words?: string) {
      return apps.store.create({
        name: doc.name,
        icon: doc.icon,
        description: doc.description,
        doc,
        ...(words ? { words } : {}),
      });
    },
    dispatchRpc,
    close() {
      mcp.close();
      laundry.close();
      core.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/**
 * Build a complete canonical laundry app exercising EVERY part type:
 * filters, columns + stat widgets, tabs, table (sort, paging, row link, conditional row button,
 * selection + batch action), form, widget tool button, widget link button, code part,
 * detail page (detail actions with condition, recordHistory, recordComments, media),
 * and a second top-level Drivers page.
 */
export function buildAllPartsLaundryApp(laundryBaseUrl: string, id?: AppId): AppDoc {
  const appId = id ?? newStudioId("app");
  const pgOrders = "pg_orders01" as PageId;
  const pgDetail = "pg_detail01" as PageId;
  const pgDrivers = "pg_drivrs01" as PageId;

  const qOrders = "qry_orders01" as QueryId;
  const qSummary = "qry_summry01" as QueryId;
  const qDetail = "qry_detail01" as QueryId;
  const qDrivers = "qry_drivrs01" as QueryId;

  return canonicalAppDoc({
    schemaVersion: APP_SCHEMA_VERSION,
    id: appId,
    name: "FreshFold Orders Desk",
    icon: "🧺",
    description: "Track daily laundry orders, inspect customer details, and mark orders ready.",
    revision: 1,
    connections: {
      laundry: {
        name: "Suds & Fold",
        url: laundryBaseUrl,
        why: "Reads orders and drivers and marks orders ready.",
      },
    },
    homePageId: pgOrders,
    pages: {
      [pgOrders]: {
        name: "Orders",
        components: [
          "cmp_head0001" as ComponentId,
          "cmp_cols0001" as ComponentId,
          "cmp_fltr0001" as ComponentId,
          "cmp_tabs0001" as ComponentId,
        ],
      },
      [pgDetail]: {
        name: "Order Details",
        params: { recordId: { type: "id", required: true } },
        components: [
          "cmp_det00001" as ComponentId,
          "cmp_med00001" as ComponentId,
          "cmp_hist0001" as ComponentId,
          "cmp_cmts0001" as ComponentId,
        ],
      },
      [pgDrivers]: {
        name: "Drivers",
        components: ["cmp_drvtbl01" as ComponentId],
      },
    },
    queries: {
      [qOrders]: {
        kind: "list",
        pageId: pgOrders,
        connection: "laundry",
        resource: "orders",
        pageSize: 10,
        filters: [
          {
            id: "flt_search01",
            field: "order_number",
            op: "ilike",
            value: { input: "cmp_fltr0001", key: "q" },
          },
          {
            id: "flt_status01",
            field: "status",
            op: "eq",
            value: { input: "cmp_fltr0001", key: "status" },
          },
        ],
      },
      [qSummary]: {
        kind: "tool",
        pageId: pgOrders,
        connection: "laundry",
        tool: "daily_summary",
        args: {},
        resultPath: "metrics",
      },
      [qDetail]: {
        kind: "get",
        pageId: pgDetail,
        connection: "laundry",
        resource: "orders",
        id: { param: "recordId" },
      },
      [qDrivers]: {
        kind: "list",
        pageId: pgDrivers,
        connection: "laundry",
        resource: "drivers",
        pageSize: 10,
      },
    },
    actions: {
      act_codrdy01: {
        id: "btn_codrdy01",
        label: "Quick mark order 1 ready",
        connection: "laundry",
        tool: "orders_mark_ready",
        input: { order_id: { const: 1 } },
        confirm: { title: "Mark order #1 ready?", skipIfUndoable: true },
      },
    },
    components: {
      ["cmp_head0001" as ComponentId]: {
        type: "widget",
        kind: "heading",
        label: "Subtitle",
        text: "Daily intake, washing, and doorstep delivery queue.",
      },
      ["cmp_cols0001" as ComponentId]: {
        type: "columns",
        columns: [
          { id: "col_stat0001", span: 4, children: ["cmp_stat0001" as ComponentId] },
          { id: "col_stat0002", span: 4, children: ["cmp_stat0002" as ComponentId] },
          { id: "col_stat0003", span: 4, children: ["cmp_stat0003" as ComponentId] },
        ],
      },
      ["cmp_stat0001" as ComponentId]: {
        type: "widget",
        kind: "stat",
        label: "Total orders",
        query: qSummary,
        valueField: "totalOrders",
      },
      ["cmp_stat0002" as ComponentId]: {
        type: "widget",
        kind: "stat",
        label: "Rush orders",
        query: qSummary,
        valueField: "rushOrders",
        tone: "warning",
      },
      ["cmp_stat0003" as ComponentId]: {
        type: "widget",
        kind: "stat",
        label: "Available drivers",
        query: qSummary,
        valueField: "availableDrivers",
        tone: "success",
      },
      ["cmp_fltr0001" as ComponentId]: {
        type: "filters",
        fields: [
          { id: "flt_q0000001", key: "q", label: "Search orders", input: "text" },
          {
            id: "flt_st000001",
            key: "status",
            label: "Status",
            input: "select",
            options: [
              { label: "Scheduled", value: "scheduled" },
              { label: "Picked up", value: "picked_up" },
              { label: "Washing", value: "washing" },
              { label: "Ready", value: "ready" },
              { label: "Delivered", value: "delivered" },
              { label: "Cancelled", value: "cancelled" },
            ],
          },
        ],
      },
      ["cmp_tabs0001" as ComponentId]: {
        type: "tabs",
        label: "Workspace tabs",
        tabs: [
          { id: "tab_orders01", label: "Orders", children: ["cmp_tbl00001" as ComponentId] },
          { id: "tab_neword01", label: "New order", children: ["cmp_frm00001" as ComponentId] },
          {
            id: "tab_tools001",
            label: "Quick tools",
            children: [
              "cmp_btntol01" as ComponentId,
              "cmp_btnlnk01" as ComponentId,
              "cmp_code0001" as ComponentId,
            ],
          },
        ],
      },
      ["cmp_tbl00001" as ComponentId]: {
        type: "table",
        title: "Orders",
        query: qOrders,
        rowIdField: "id",
        rowLink: { kind: "page", pageId: pgDetail, params: { recordId: { row: "id" } } },
        columns: [
          { id: "col_ordnum01", label: "Order", field: "order_number", format: "mono", sortable: true },
          { id: "col_cust0001", label: "Customer", field: "customer_name" },
          { id: "col_stat0010", label: "Status", field: "status", format: "badge", sortable: true },
          { id: "col_prio0001", label: "Priority", field: "priority", format: "badge", sortable: true },
          { id: "col_bags0001", label: "Bags", field: "bags_count", format: "number", sortable: true },
          { id: "col_addr0001", label: "Address", field: "address" },
          { id: "col_pick0001", label: "Pickup", field: "pickup_at", format: "datetime", sortable: true },
        ],
        rowButtons: [
          {
            id: "btn_rdy00001",
            label: "Mark ready",
            tone: "accent",
            when: [{ field: "status", op: "not_in", value: ["ready", "delivered", "cancelled"] }],
            action: {
              id: "btn_rdyact01",
              label: "Mark ready",
              connection: "laundry",
              tool: "orders_mark_ready",
              input: { order_id: { row: "id" } },
              confirm: {
                title: "Mark {{record.order_number}} ready?",
                message: "Customer {{record.customer_name}} will see it as ready for delivery.",
                confirmLabel: "Mark ready",
              },
              after: { say: "Marked ready.", refresh: true },
            },
          },
        ],
        selection: {
          when: [{ field: "status", op: "not_in", value: ["delivered", "cancelled"] }],
        },
        batchAction: {
          id: "btn_bat00001",
          label: "Assign Driver #1",
          connection: "laundry",
          tool: "orders_batch_assign",
          input: { order_ids: { selection: true }, driver_id: { const: 1 } },
          confirm: {
            title: "Assign Driver #1 to {{count}} order(s)?",
            confirmLabel: "Assign driver",
          },
          tone: "accent",
        },
        emptyText: "No orders match right now.",
      },
      ["cmp_frm00001" as ComponentId]: {
        type: "form",
        title: "Create Laundry Order",
        description: "Add a new pickup order.",
        connection: "laundry",
        tool: "orders_create",
        fields: [
          { id: "fld_custid01", name: "customer_id", label: "Customer ID", input: "number", required: true, defaultValue: 1 },
          { id: "fld_addr0001", name: "address", label: "Pickup address", input: "text", required: true, placeholder: "450 Maple Ave" },
          { id: "fld_bags0001", name: "bags_count", label: "Bags", input: "number", defaultValue: 2 },
          {
            id: "fld_prio0001",
            name: "priority",
            label: "Priority",
            input: "select",
            defaultValue: "standard",
            options: [
              { label: "Standard", value: "standard" },
              { label: "Rush", value: "rush" },
            ],
          },
        ],
        submitLabel: "Create order",
        confirm: { title: "Create this laundry order?", confirmLabel: "Create order" },
        after: { say: "Order created.", refresh: true },
      },
      ["cmp_btntol01" as ComponentId]: {
        type: "widget",
        kind: "button",
        label: "Send test SMS",
        action: "tool",
        tone: "accent",
        toolAction: {
          id: "btn_sms00001",
          label: "Send test SMS",
          connection: "laundry",
          tool: "orders_send_sms",
          input: { order_id: { const: 1 }, message: { const: "Your laundry is on its way!" } },
          confirm: { title: "Send SMS for order #1?", confirmLabel: "Send SMS" },
          after: { say: "SMS sent." },
        },
      },
      ["cmp_btnlnk01" as ComponentId]: {
        type: "widget",
        kind: "button",
        label: "Open Drivers",
        action: "link",
        link: { kind: "page", pageId: pgDrivers },
      },
      ["cmp_code0001" as ComponentId]: {
        type: "code",
        title: "Shift summary",
        html: "<div>Quick shift board</div>",
        actions: ["act_codrdy01"],
        fallback: "Shift board summary",
      },
      ["cmp_det00001" as ComponentId]: {
        type: "detail",
        query: qDetail,
        titleField: "order_number",
        fields: [
          { id: "fld_detst001", label: "Status", field: "status", format: "badge" },
          { id: "fld_detpr001", label: "Priority", field: "priority", format: "badge" },
          { id: "fld_detcu001", label: "Customer", field: "customer_name" },
          { id: "fld_detbg001", label: "Bags", field: "bags_count", format: "number" },
          { id: "fld_detad001", label: "Address", field: "address" },
          { id: "fld_detdr001", label: "Driver", field: "driver_name" },
        ],
        actions: [
          {
            id: "btn_detrdy01",
            label: "Mark ready",
            connection: "laundry",
            tool: "orders_mark_ready",
            when: [{ field: "status", op: "not_in", value: ["ready", "delivered", "cancelled"] }],
            input: { order_id: { row: "id" } },
            confirm: { title: "Mark {{record.order_number}} ready?", confirmLabel: "Mark ready" },
            after: { say: "Order marked ready.", refresh: true },
            tone: "accent",
          },
          {
            id: "btn_detsms01",
            label: "Message customer",
            connection: "laundry",
            tool: "orders_send_sms",
            input: { order_id: { row: "id" }, message: { const: "Update on your laundry order." } },
            confirm: { title: "Message customer about {{record.order_number}}?", confirmLabel: "Send message" },
            after: { say: "Customer messaged." },
          },
        ],
      },
      ["cmp_med00001" as ComponentId]: {
        type: "media",
        kind: "photo",
        label: "Bag photo",
        query: qDetail,
        valueField: "bag_photo_url",
        emptyText: "No bag photo uploaded yet.",
      },
      ["cmp_hist0001" as ComponentId]: {
        type: "recordHistory",
        label: "Order timeline",
        connection: "laundry",
        resource: "orders",
        query: qDetail,
      },
      ["cmp_cmts0001" as ComponentId]: {
        type: "recordComments",
        label: "Team notes",
        connection: "laundry",
        resource: "orders",
        query: qDetail,
        allowAdd: true,
      },
      ["cmp_drvtbl01" as ComponentId]: {
        type: "table",
        title: "Drivers",
        query: qDrivers,
        rowIdField: "id",
        columns: [
          { id: "col_drvnm001", label: "Driver", field: "name", sortable: true },
          { id: "col_drvst001", label: "Status", field: "status", format: "badge" },
          { id: "col_drvzn001", label: "Zone", field: "zone" },
          { id: "col_drvvh001", label: "Vehicle", field: "vehicle" },
        ],
        emptyText: "No drivers right now.",
      },
    },
  });
}
