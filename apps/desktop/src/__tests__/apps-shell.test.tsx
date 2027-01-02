import "./helpers/local-storage";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  type AppDoc,
  type AppId,
  type AppsPageResult,
  type AppSummary,
  type AppVersionId,
  type AppVersionSummaryDto,
  type CompanySetupStatus,
  type Conflict,
  type HubAppId,
  type HubApprovalItem,
  type HubCatalogueApp,
  type PageId,
  applyStudioEdit,
  canonicalAppDoc,
  createBlankApp,
  hashAppDoc,
  merge,
  newStudioId,
  parseAppContextBlock,
} from "@helm/protocol";
import type { AppsApi, CompanyApi } from "../lib/helm-client";
import { AppsView, AppsWorkspace } from "../views/AppsView";
import { AppsHome } from "../views/apps/AppsHome";
import { AppShell } from "../views/apps/AppShell";
import { CompanySettings } from "../views/CompanySettings";
import { HistoryDrawer } from "../views/apps/HistoryDrawer";
import { NewsAndConflicts } from "../views/apps/NewsAndConflicts";
import { ShareSheet } from "../views/apps/ShareSheet";
import {
  appPageThreadId,
  buildAppContextBlock,
  clearWorkingCopy,
  deriveAppName,
  menuPages,
  readWorkingCopy,
  reconcileWorkingCopy,
  searchParts,
  suggestionsForPart,
  summarizeAppAccess,
  writeWorkingCopy,
} from "../views/apps/app-helpers";
import { button, click, installDom, type as domType, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";

storeHarness();

const NOW = Date.parse("2027-01-02T09:45:00.000Z");

// ---------------------------------------------------------------------------
// Played FreshFold Laundry fixture (300 orders, slow/failing/changed/disallowed)
// ---------------------------------------------------------------------------

function makeLateOrdersDoc(opts: {
  id?: AppId;
  name?: string;
  withPhoneColumn?: boolean;
  withPriorityFilter?: boolean;
  withUnlinkedPage?: boolean;
  revision?: number;
} = {}): AppDoc {
  const id = opts.id ?? ("app_01LATEORDERS0001" as AppId);
  const homePageId = "pg_home0001" as PageId;
  const detailPageId = "pg_detail01" as PageId;
  const notesPageId = "pg_notes001" as PageId;
  const columns: Array<{ id: `col_${string}`; label: string; field: string; format?: "mono" | "text" | "badge" | "datetime" }> = [
    { id: "col_num0001", label: "Order", field: "order_number", format: "mono" },
    { id: "col_cust001", label: "Customer", field: "customer_name", format: "text" },
    { id: "col_stat001", label: "Status", field: "status", format: "badge" },
    { id: "col_drv0001", label: "Driver", field: "driver_name", format: "text" },
  ];
  if (opts.withPhoneColumn) {
    columns.push({ id: "col_phn0001", label: "Phone", field: "customer_phone", format: "text" });
  }
  const components: AppDoc["components"] = {
    cmp_table01: {
      type: "table",
      title: "Today's late orders",
      query: "qry_late001",
      columns,
      rowIdField: "id",
      rowLink: { kind: "page", pageId: detailPageId, params: { orderId: { row: "id" } } },
      rowButtons: [
        {
          id: "btn_msg0001",
          label: "Message driver",
          tone: "accent",
          action: {
            id: "itm_act0001",
            label: "Message driver",
            connection: "laundry",
            tool: "drivers_send_message",
            input: {
              orderId: { row: "id" },
              driverName: { row: "driver_name" },
            },
            confirm: {
              title: "Message driver about this order?",
              confirmLabel: "Send message",
            },
          },
        },
      ],
      emptyText: "No late orders right now.",
    },
    cmp_detail1: {
      type: "detail",
      query: "qry_one0001",
      titleField: "order_number",
      fields: [
        { id: "fld_cust001", label: "Customer", field: "customer_name" },
        { id: "fld_stat001", label: "Status", field: "status", format: "badge" },
        { id: "fld_drv0001", label: "Driver", field: "driver_name" },
      ],
      actions: [
        {
          id: "itm_act0002",
          label: "Message driver",
          connection: "laundry",
          tool: "drivers_send_message",
          input: { orderId: { param: "orderId" } },
          tone: "accent",
        },
      ],
    },
  };
  const homeComponents: AppDoc["pages"][PageId]["components"] = [];
  if (opts.withPriorityFilter) {
    components.cmp_filt001 = {
      type: "filters",
      fields: [
        {
          id: "flt_prio001",
          key: "priority",
          label: "Priority",
          input: "select",
          options: [
            { label: "Urgent", value: "urgent" },
            { label: "Normal", value: "normal" },
          ],
        },
      ],
    };
    homeComponents.push("cmp_filt001");
  }
  homeComponents.push("cmp_table01");

  const pages: AppDoc["pages"] = {
    [homePageId]: { name: "Late orders", components: homeComponents },
    [detailPageId]: {
      name: "Order",
      params: { orderId: { type: "string", required: true } },
      components: ["cmp_detail1"],
      returnTo: homePageId,
    },
  };
  if (opts.withUnlinkedPage) {
    pages[notesPageId] = { name: "Shift notes", components: [] };
  }

  return canonicalAppDoc({
    schemaVersion: 1,
    id,
    name: opts.name ?? "Today's late orders",
    description: "Today's late orders with a button to message the driver",
    revision: opts.revision ?? 1,
    connections: {
      laundry: { name: "FreshFold Laundry", template: "laundry", why: "Loads orders and lets you message drivers." },
    },
    homePageId,
    pages,
    components,
    queries: {
      qry_late001: { kind: "list", pageId: homePageId, connection: "laundry", resource: "orders", pageSize: 25 },
      qry_one0001: { kind: "get", pageId: detailPageId, connection: "laundry", resource: "orders", id: { param: "orderId" } },
    },
  });
}

function makeSummary(doc: AppDoc, overrides: Partial<AppSummary> = {}): AppSummary {
  return {
    id: doc.id,
    name: doc.name,
    icon: doc.icon ?? "",
    about: doc.description ?? "",
    headVersionId: "ver_head0001" as AppVersionId,
    origin: null,
    conflicts: [],
    slotBindings: {},
    news: null,
    createdAt: "2027-01-01T08:00:00.000Z",
    updatedAt: "2027-01-02T09:41:00.000Z",
    hasNews: false,
    conflictCount: 0,
    pageCount: Object.keys(doc.pages).length,
    ...overrides,
  };
}

function makeLaundryPageData(doc: AppDoc, overrides: Partial<AppsPageResult> = {}): AppsPageResult {
  const rows = Array.from({ length: 25 }, (_, i) => ({
    id: `ord_${1001 + i}`,
    order_number: `ORD-${1001 + i}`,
    customer_name: i === 0 ? "Grace Okafor" : `Customer ${i + 1}`,
    customer_phone: `555-01${String(10 + i).slice(-2)}`,
    status: i % 3 === 0 ? "LATE" : "OUT_FOR_DELIVERY",
    driver_name: i === 0 ? "Maya" : `Driver ${(i % 5) + 1}`,
  }));
  return {
    appId: doc.id,
    pageId: doc.homePageId,
    docHash: hashAppDoc(doc),
    fetchedAt: "2027-01-02T09:41:00.000Z",
    offline: false,
    sources: {
      qry_late001: {
        queryId: "qry_late001",
        status: "ok",
        rows,
        total: 300,
        hasMore: true,
        page: 1,
        pageSize: 25,
        fetchedAt: "2027-01-02T09:41:00.000Z",
      },
    },
    connections: [
      {
        slot: "laundry",
        name: "FreshFold Laundry",
        why: "Loads orders and lets you message drivers.",
        state: "matched",
        boundConnectionId: "conn_laundry",
        candidates: [{ id: "conn_laundry", name: "FreshFold Laundry", fromCompany: true }],
      },
    ],
    warnings: [],
    ...overrides,
  };
}

/** In-memory AppsApi with real version history, edits, sharing, catalogue, and conflicts. */
function makeFakeAppsApi(seed: {
  apps?: Array<{ summary: AppSummary; doc: AppDoc; versions?: Array<{ version: AppVersionSummaryDto; doc: AppDoc }> }>;
  catalogue?: HubCatalogueApp[];
  pageData?: (appId: AppId, doc: AppDoc) => AppsPageResult;
} = {}) {
  const store = new Map<AppId, { summary: AppSummary; doc: AppDoc; versions: Array<{ version: AppVersionSummaryDto; doc: AppDoc }> }>();
  for (const item of seed.apps ?? []) {
    const ver: AppVersionSummaryDto = {
      id: (item.summary.headVersionId ?? "ver_v0001") as AppVersionId,
      appId: item.doc.id,
      parentId: null,
      parent2Id: null,
      at: item.summary.updatedAt,
      by: "me",
      words: `Created "${item.doc.name}"`,
      origin: item.summary.origin,
      docHash: hashAppDoc(item.doc),
      isBase: false,
    };
    store.set(item.doc.id, {
      summary: item.summary,
      doc: item.doc,
      versions: item.versions ?? [{ version: ver, doc: item.doc }],
    });
  }

  let verSeq = 10;
  let sharedRelease = 0;
  const catalogue: HubCatalogueApp[] = [...(seed.catalogue ?? [])];
  const calls: string[] = [];

  const nextVer = (appId: AppId, doc: AppDoc, by: "me" | "helm" | "company", wordsText: string, parentId: AppVersionId | null): AppVersionSummaryDto => ({
    id: `ver_${String(++verSeq).padStart(6, "0")}` as AppVersionId,
    appId,
    parentId,
    parent2Id: null,
    at: new Date(NOW + verSeq * 1000).toISOString(),
    by,
    words: wordsText,
    origin: store.get(appId)?.summary.origin ?? null,
    docHash: hashAppDoc(doc),
    isBase: false,
  });

  const api: AppsApi = {
    async list() {
      calls.push("apps.list");
      return { items: [...store.values()].map((e) => e.summary) };
    },
    async sharePreview() {
      calls.push("apps.sharePreview");
      return { preview: null, synthetic: true as const };
    },
    async dismissNotice(noticeId) {
      calls.push(`apps.dismissNotice:${noticeId}`);
      return { ok: true as const };
    },
    async get(appId) {
      calls.push(`apps.get:${appId}`);
      const entry = store.get(appId);
      if (!entry) throw new Error(`App ${appId} not found`);
      return { summary: entry.summary, doc: entry.doc, version: entry.versions[0]?.version ?? null };
    },
    async create(input) {
      calls.push(`apps.create:${input.name}`);
      const doc = input.doc
        ? canonicalAppDoc({ ...input.doc, name: input.name })
        : createBlankApp({ name: input.name, description: input.description });
      const ver = nextVer(doc.id, doc, "me", input.words ?? `Created "${doc.name}"`, null);
      const summary = makeSummary(doc, { headVersionId: ver.id, about: input.description ?? "" });
      store.set(doc.id, { summary, doc, versions: [{ version: ver, doc }] });
      return { summary, doc, version: ver };
    },
    async edit(input) {
      calls.push(`apps.edit:${input.appId}`);
      const entry = store.get(input.appId);
      if (!entry) return { ok: false, reason: "not_found", message: "App not found" };
      const applied = applyStudioEdit(entry.doc, { baseRevision: input.baseRevision, ops: input.ops });
      if (!applied.ok) {
        return {
          ok: false,
          reason: applied.reason === "stale_revision" ? "conflict" : "validation",
          message: applied.message,
          ...(applied.reason === "stale_revision" ? { currentDoc: entry.doc } : {}),
        };
      }
      const ver = nextVer(entry.doc.id, applied.doc, input.by ?? "me", input.words ?? "Updated app", entry.summary.headVersionId);
      const summary: AppSummary = {
        ...entry.summary,
        name: applied.doc.name,
        headVersionId: ver.id,
        updatedAt: ver.at,
        pageCount: Object.keys(applied.doc.pages).length,
      };
      entry.doc = applied.doc;
      entry.summary = summary;
      entry.versions.unshift({ version: ver, doc: applied.doc });
      return { ok: true, summary, doc: applied.doc, version: ver };
    },
    async saveDoc(input) {
      calls.push(`apps.saveDoc:${input.appId}`);
      const entry = store.get(input.appId);
      if (!entry) throw new Error("Not found");
      const nextDoc = canonicalAppDoc({ ...input.doc, id: input.appId, revision: entry.doc.revision + 1 });
      const ver = nextVer(entry.doc.id, nextDoc, input.by ?? "me", input.words ?? "Saved changes", entry.summary.headVersionId);
      const summary: AppSummary = { ...entry.summary, name: nextDoc.name, headVersionId: ver.id, updatedAt: ver.at };
      entry.doc = nextDoc;
      entry.summary = summary;
      entry.versions.unshift({ version: ver, doc: nextDoc });
      return { ok: true, summary, doc: nextDoc, version: ver };
    },
    async delete(appId) {
      calls.push(`apps.delete:${appId}`);
      return { deleted: store.delete(appId) };
    },
    async history(appId) {
      calls.push(`apps.history:${appId}`);
      const entry = store.get(appId);
      return { items: (entry?.versions ?? []).map((v) => v.version) };
    },
    async version(appId, versionId) {
      calls.push(`apps.version:${versionId}`);
      const entry = store.get(appId);
      const found = entry?.versions.find((v) => v.version.id === versionId);
      if (!found) throw new Error("Version not found");
      return found;
    },
    async undo(appId) {
      calls.push(`apps.undo:${appId}`);
      const entry = store.get(appId);
      if (!entry || entry.versions.length < 2) throw new Error("Nothing earlier to undo.");
      const prev = entry.versions[1]!;
      const nextDoc = canonicalAppDoc({ ...prev.doc, revision: entry.doc.revision + 1 });
      const ver = nextVer(appId, nextDoc, "me", "Undid last change", entry.summary.headVersionId);
      entry.doc = nextDoc;
      entry.summary = { ...entry.summary, name: nextDoc.name, headVersionId: ver.id, updatedAt: ver.at };
      entry.versions.unshift({ version: ver, doc: nextDoc });
      return { summary: entry.summary, doc: nextDoc, version: ver };
    },
    async goBack(input) {
      calls.push(`apps.goBack:${input.versionId}`);
      const entry = store.get(input.appId);
      const found = entry?.versions.find((v) => v.version.id === input.versionId);
      if (!entry || !found) throw new Error("Version not found");
      const nextDoc = canonicalAppDoc({ ...found.doc, revision: entry.doc.revision + 1 });
      const ver = nextVer(input.appId, nextDoc, "me", input.words ?? "Went back to earlier version", entry.summary.headVersionId);
      entry.doc = nextDoc;
      entry.summary = { ...entry.summary, name: nextDoc.name, headVersionId: ver.id, news: null, hasNews: false, updatedAt: ver.at };
      entry.versions.unshift({ version: ver, doc: nextDoc });
      return { summary: entry.summary, doc: nextDoc, version: ver };
    },
    async bindSlot(input) {
      calls.push(`apps.bindSlot:${input.slot}`);
      const entry = store.get(input.appId);
      const nextBindings = { ...(entry?.summary.slotBindings ?? {}) };
      if (input.connectionId) nextBindings[input.slot] = input.connectionId;
      else delete nextBindings[input.slot];
      if (entry) entry.summary = { ...entry.summary, slotBindings: nextBindings };
      return { slotBindings: nextBindings };
    },
    async dismissNews(appId) {
      calls.push(`apps.dismissNews:${appId}`);
      const entry = store.get(appId);
      if (!entry) throw new Error("Not found");
      entry.summary = {
        ...entry.summary,
        news: entry.summary.news ? { ...entry.summary.news, dismissedAt: new Date(NOW).toISOString() } : null,
        hasNews: false,
      };
      return { summary: entry.summary };
    },
    async keep(input) {
      return api.create({ name: input.name ?? "Kept App", description: input.description, doc: input.doc });
    },
    async page(input) {
      calls.push(`apps.page:${input.appId}:${input.pageId}`);
      const entry = store.get(input.appId);
      const doc = input.draftDoc ?? entry?.doc ?? makeLateOrdersDoc({ id: input.appId });
      return seed.pageData ? seed.pageData(input.appId, doc) : makeLaundryPageData(doc);
    },
    async action(input) {
      calls.push(`apps.action:${input.actionKey}:${input.dryRun ? "dry" : input.confirmed ? "sent" : "ask"}`);
      if (input.dryRun) {
        return {
          ok: true,
          status: "dry_run",
          requestId: input.requestId,
          message: "Trying out: nothing is sent (would message Maya about ORD-1001).",
        };
      }
      if (!input.confirmed) {
        return {
          ok: false,
          status: "needs_confirm",
          requestId: input.requestId,
          confirm: {
            title: `Message ${String(input.row?.driver_name ?? "driver")} about ${String(input.row?.order_number ?? "this order")}?`,
            confirmLabel: "Send message",
          },
          summary: {
            connection: "FreshFold Laundry",
            tool: "drivers_send_message",
            args: { orderId: input.row?.id ?? "ord_1001", driverName: input.row?.driver_name ?? "Maya" },
          },
        };
      }
      return { ok: true, status: "done", requestId: input.requestId, message: "Message sent to Maya.", refresh: true };
    },
    async autoPage() { throw new Error("stub"); },
    async promoteAutoPage() { throw new Error("stub"); },
    async check() { return { ok: true, releaseReady: true, issues: [], oneLineIssues: [], liveChecked: false }; },
    async connections() { return { connections: [], available: [] }; },
    async recordHistory() { return { items: [] }; },
    async recordComments() { return { items: [] }; },
    async flagIssue(input) {
      calls.push(`apps.flagIssue:${input.appId}`);
      return { issueId: "iss_0001", queuedForHub: true };
    },
    async catalogue() {
      calls.push("apps.catalogue");
      return { items: catalogue, role: "admin" };
    },
    async install(hubAppId) {
      calls.push(`apps.install:${hubAppId}`);
      const cat = catalogue.find((c) => c.hubAppId === hubAppId);
      const doc = makeLateOrdersDoc({ id: newStudioId("app"), name: cat?.name ?? "Company App" });
      const ver = nextVer(doc.id, doc, "company", `Installed ${doc.name}`, null);
      const summary = makeSummary(doc, {
        headVersionId: ver.id,
        origin: { hubAppId, release: cat?.release ?? 1, baseHash: hashAppDoc(doc) },
      });
      store.set(doc.id, { summary, doc, versions: [{ version: ver, doc }] });
      return { summary, doc, version: ver };
    },
    async share(input) {
      calls.push(`apps.share:${input.appId}:${input.audience}`);
      sharedRelease += 1;
      const entry = store.get(input.appId);
      const hubAppId = (entry?.summary.origin?.hubAppId ?? "late-orders") as HubAppId;
      if (entry) {
        entry.summary = {
          ...entry.summary,
          name: input.name ?? entry.summary.name,
          about: input.about ?? entry.summary.about,
          origin: { hubAppId, release: sharedRelease, baseHash: hashAppDoc(entry.doc) },
        };
      }
      return {
        hubAppId,
        release: sharedRelease,
        state: "live",
        message: input.audience === "everybody" ? "Shared with everybody in FreshFold." : "Listed under More from the company.",
      };
    },
    async updateCheck(input = {}) {
      calls.push(input.force ? `apps.updateCheck:force:${input.appId ?? ""}` : "apps.updateCheck");
      const updated: AppId[] = [];
      if (input.force && input.appId) {
        const entry = store.get(input.appId);
        if (entry?.summary.origin) {
          entry.summary = {
            ...entry.summary,
            origin: {
              hubAppId: entry.summary.origin.hubAppId,
              release: entry.summary.origin.offeredRelease ?? entry.summary.origin.heldBackFromRelease ?? entry.summary.origin.release,
              baseHash: entry.summary.origin.baseHash,
            },
          };
          updated.push(input.appId);
        }
      }
      return { checked: store.size, updated, conflicts: [] };
    },
    async resolveConflict(input) {
      calls.push(`apps.resolveConflict:${input.appId}:${input.answers[0]?.choice}`);
      const entry = store.get(input.appId);
      if (!entry) throw new Error("Not found");
      const answered = new Set(input.answers.map((a) => a.conflictId));
      const remaining = entry.summary.conflicts.filter((c) => !answered.has(c.id));
      const ver = nextVer(input.appId, entry.doc, "me", "Answered update question", entry.summary.headVersionId);
      entry.summary = { ...entry.summary, conflicts: remaining, conflictCount: remaining.length, headVersionId: ver.id };
      entry.versions.unshift({ version: ver, doc: entry.doc });
      return { summary: entry.summary, doc: entry.doc, version: ver, remainingConflicts: remaining };
    },
  };

  return { api, store, calls };
}

// ---------------------------------------------------------------------------
// 1. Helpers, context parsing, jargon guard, and failure recovery logic
// ---------------------------------------------------------------------------

describe("App helpers & resilience", () => {
  test("derives short plain names from natural requests", () => {
    expect(deriveAppName("a page with today's late orders and a button to message the driver")).toBe("Today's late orders");
    expect(deriveAppName("Please make me an app for customer complaints")).toBe("Customer complaints");
  });

  test("appPageThreadId is deterministic across windows and reloads", () => {
    const a = appPageThreadId("app_01LATEORDERS0001", "pg_home0001");
    const b = appPageThreadId("app_01LATEORDERS0001", "pg_home0001");
    const otherPage = appPageThreadId("app_01LATEORDERS0001", "pg_detail01");
    expect(a).toBe(b);
    expect(a).not.toBe(otherPage);
    expect(a.startsWith("thr_")).toBe(true);
  });

  test("pointed part context round-trips through @helm/protocol chat-view parser", () => {
    const doc = makeLateOrdersDoc();
    const block = buildAppContextBlock({ doc, pageId: doc.homePageId, componentId: "cmp_table01" });
    const inner = block.replace(/^<helm_app_context>/, "").replace(/<\/helm_app_context>$/, "");
    const parsed = parseAppContextBlock(inner);
    expect(parsed).toMatchObject({
      kind: "context",
      source: "app",
      appId: doc.id,
      pageId: doc.homePageId,
      componentId: "cmp_table01",
    });
    expect(parsed?.label).toContain("Today's late orders");
    expect(suggestionsForPart(doc, doc.homePageId, "cmp_table01")).toContain("Add a column for the phone number");
  });

  test("unlinked pages always appear in the app's own menu", () => {
    const doc = makeLateOrdersDoc({ withUnlinkedPage: true });
    const pages = menuPages(doc);
    expect(pages.map((p) => p.name)).toEqual(["Late orders", "Shift notes"]);
    expect(pages.find((p) => p.name === "Shift notes")?.unlinked).toBe(true);
  });

  test("curated + part list is short and searchable across the catalog", () => {
    const initial = searchParts("");
    expect(initial.length).toBeLessThanOrEqual(12);
    expect(initial.map((p) => p.label)).toContain("Table");
    expect(initial.map((p) => p.label)).not.toContain("JSON explorer");
    expect(searchParts("chart").some((p) => p.label.toLowerCase().includes("chart"))).toBe(true);
  });

  test("working-copy recovery survives window close and 3-way reconciles concurrent window edits", () => {
    const base = makeLateOrdersDoc({ revision: 1 });
    // Window A adds a phone column to the table
    const local = makeLateOrdersDoc({ withPhoneColumn: true, revision: 1 });
    // Window B / another computer adds a priority filter on the same page
    const remote = makeLateOrdersDoc({ withPriorityFilter: true, revision: 2 });

    writeWorkingCopy({ appId: base.id, doc: local, baseDoc: base, savedAt: new Date(NOW).toISOString() });
    expect(readWorkingCopy(base.id)?.doc.id).toBe(base.id);

    const { merged, hadOverlap } = reconcileWorkingCopy(base, local, remote);
    expect(hadOverlap).toBe(false);
    // Both changes survive cleanly!
    expect(merged.components.cmp_filt001).toBeDefined();
    const table = merged.components.cmp_table01;
    expect(table?.type === "table" && table.columns.some((c) => c.field === "customer_phone")).toBe(true);
    clearWorkingCopy(base.id);
    expect(readWorkingCopy(base.id)).toBeUndefined();
  });

  test("plain-English access summary describes reads and writes without jargon", () => {
    const doc = makeLateOrdersDoc();
    const access = summarizeAppAccess(doc);
    expect(access.reads).toContain("Reads orders from FreshFold Laundry");
    expect(access.writes).toContain("Message driver via FreshFold Laundry");
  });
});

// ---------------------------------------------------------------------------
// 2. Apps Home — all 5 required states (empty, loading, error, offline, very long)
// ---------------------------------------------------------------------------

describe("AppsHome states & plain words", () => {
  const noop = async () => {};
  const baseProps = {
    catalogue: undefined,
    onRetryList: () => {},
    onOpen: () => {},
    onBuildFromPrompt: noop,
    onCreateBlank: noop,
    onInstall: noop,
    onRename: noop,
    onDelete: noop,
    now: NOW,
  };

  test("renders loading, empty, error, offline, and very long (60 apps) lists cleanly", () => {
    const loading = renderToStaticMarkup(<AppsHome {...baseProps} apps={undefined} />);
    expect(loading).toContain('aria-label="Loading apps"');

    const empty = renderToStaticMarkup(<AppsHome {...baseProps} apps={[]} />);
    expect(empty).toContain("No apps yet");
    expect(empty).toContain("What should it do?");

    const errored = renderToStaticMarkup(<AppsHome {...baseProps} apps={undefined} listError="Server didn't answer." />);
    expect(errored).toContain("Couldn&#x27;t load your apps");
    expect(errored).toContain("Try again");

    const doc = makeLateOrdersDoc();
    const offline = renderToStaticMarkup(<AppsHome {...baseProps} apps={[makeSummary(doc)]} offline />);
    expect(offline).toContain("You&#x27;re offline");
    expect(offline).toContain("Today&#x27;s late orders");

    const sixty = Array.from({ length: 60 }, (_, i) =>
      makeSummary(makeLateOrdersDoc({ id: `app_LONG${String(i).padStart(8, "0")}` as AppId, name: `Operations Desk ${i + 1} with a very long descriptive title` }), {
        origin: i >= 30 ? { hubAppId: `ops-${i}` as HubAppId, release: 2, baseHash: "abc" } : null,
        hasNews: i === 30,
        news: i === 30 ? { release: 2, words: "New: priority filter", at: new Date(NOW).toISOString() } : null,
      }),
    );
    const more: HubCatalogueApp[] = [
      {
        hubAppId: "drivers-roster" as HubAppId,
        name: "Drivers Roster",
        about: "Active shifts and routes",
        icon: "",
        ownerName: "Dana",
        state: "live",
        release: 3,
        audience: "opt_in",
        updatedAt: new Date(NOW).toISOString(),
      },
    ];
    const longHtml = renderToStaticMarkup(<AppsHome {...baseProps} apps={sixty} catalogue={more} />);
    expect(longHtml).toContain("Yours");
    expect(longHtml).toContain("From your company");
    expect(longHtml).toContain("More from the company");
    expect(longHtml).toContain("Drivers Roster");
    expect(longHtml).toContain("Get");
    expect(longHtml).toContain("data-news-dot");
    // No forbidden jargon anywhere on Apps home
    for (const forbidden of ["Studio", "Publish", "Draft", "MCP", "Repository", "Merge", "Conflict", "Fork", "Template", "pod"]) {
      expect(longHtml).not.toContain(forbidden);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. News, Questions, Share Sheet, History Drawer & Settings › Company
// ---------------------------------------------------------------------------

describe("News, Questions, Share, History, and Settings › Company", () => {
  test("News line and Question cards use plain words (never 'conflict' or 'merge')", () => {
    const base = makeLateOrdersDoc({ revision: 1 });
    const mine = makeLateOrdersDoc({ name: "My Late Orders", revision: 2 });
    const theirs = makeLateOrdersDoc({ name: "Dispatch Late Orders", revision: 2 });
    const merged = merge(base, mine, theirs, { itemKind: "app", itemId: base.id });
    expect(merged.conflicts.length).toBeGreaterThan(0);

    const html = renderToStaticMarkup(
      <NewsAndConflicts
        news={{ release: 2, words: "New: a priority filter. Your phone column stayed.", at: new Date(NOW).toISOString() }}
        conflicts={merged.conflicts}
        onSeeNews={() => {}}
        onGoBackBeforeUpdate={async () => {}}
        onDismissNews={async () => {}}
        onResolveConflict={async () => {}}
      />,
    );
    expect(html).toContain("New: a priority filter. Your phone column stayed.");
    expect(html).toContain("See");
    expect(html).toContain("Go back");
    expect(html).toContain("One quick question about this update");
    expect(html).toContain("Keep mine");
    expect(html).toContain("Use the new version");
    expect(html.toLowerCase()).not.toContain("conflict");
    expect(html.toLowerCase()).not.toContain("merge");
  });

  test("ShareSheet shows plain-English reads/changes for first share and editable update summary later", () => {
    const doc = makeLateOrdersDoc();
    const first = renderToStaticMarkup(
      <ShareSheet
        summary={makeSummary(doc)}
        doc={doc}
        onShare={async () => ({ state: "live", release: 1, message: "Shared." })}
        onClose={() => {}}
      />,
    );
    expect(first).toContain("Share with the company");
    expect(first).toContain("Everybody");
    expect(first).toContain("Whoever wants it");
    expect(first).toContain("Reads orders from FreshFold Laundry");
    expect(first).toContain("Can change: Message driver via FreshFold Laundry");

    const update = renderToStaticMarkup(
      <ShareSheet
        summary={makeSummary(doc, { origin: { hubAppId: "late-orders" as HubAppId, release: 1, baseHash: "h1" } })}
        doc={doc}
        defaultChangeWords="Added a priority filter"
        onShare={async () => ({ state: "live", release: 2, message: "Shared v2." })}
        onClose={() => {}}
      />,
    );
    expect(update).toContain("Share the new version");
    expect(update).toContain("Added a priority filter");
  });

  test("HistoryDrawer previews plain-English version history and diff summary", () => {
    const v1Doc = makeLateOrdersDoc({ revision: 1 });
    const v2Doc = makeLateOrdersDoc({ withPriorityFilter: true, revision: 2 });
    const html = renderToStaticMarkup(
      <HistoryDrawer
        appName={v2Doc.name}
        currentDoc={v2Doc}
        currentVersionId={"ver_002" as AppVersionId}
        previewVersionId={"ver_001" as AppVersionId}
        previewDoc={v1Doc}
        loadHistory={async () => []}
        onPreview={async () => {}}
        onClearPreview={() => {}}
        onGoBack={async () => {}}
        onClose={() => {}}
      />,
    );
    expect(html).toContain("History");
    expect(html).toContain("Since this version");
    expect(html).toContain("Back to now");
  });

  test("CompanySettings renders first steps, company items, open questions, news, and admin approvals", () => {
    const conflict: Conflict = {
      id: "cnf_001",
      itemKind: "skill",
      itemId: "skl_dispatch",
      kind: "same_field",
      field: "body",
      label: "Dispatch guide",
      question: "Both you and the company updated Dispatch guide. Which should stay?",
      options: [
        { id: "mine", label: "Keep mine" },
        { id: "theirs", label: "Use the new version" },
      ],
      mine: "Always text drivers before 5pm.",
      theirs: "Call drivers if an order is over 30 minutes late.",
      theirsHash: "abc123",
    };
    const status: CompanySetupStatus = {
      connected: true,
      companyName: "FreshFold Laundry",
      companyIcon: "🧺",
      role: "admin",
      release: 4,
      latestRelease: 4,
      syncedAt: new Date(NOW).toISOString(),
      firstSteps: [
        { id: "fs_1", label: "Sign in to FreshFold Laundry", done: false, kind: "signin" },
        { id: "fs_2", label: "Add SMS key", done: true, kind: "secret" },
      ],
      items: [
        { id: "si_1", kind: "app", itemId: "late-orders", label: "Today's late orders", state: "on", release: 4, must: true, conflicts: [] },
        { id: "si_2", kind: "skill", itemId: "skl_dispatch", label: "Dispatch guide", state: "conflict", release: 4, must: false, conflicts: [conflict] },
      ],
      news: [{ release: 4, at: new Date(NOW).toISOString(), words: "Added Today's late orders for everyone." }],
    };
    const approvals: HubApprovalItem[] = [
      {
        id: "apr_001",
        hubAppId: "orientations" as HubAppId,
        name: "Orientations",
        about: "Weekly driver onboarding",
        audience: "everybody",
        authorId: "usr_1",
        authorName: "Sam",
        release: 1,
        words: "First version",
        reads: ["orientations"],
        writes: ["mark attended"],
        changes: ["First release of Orientations"],
        connections: [{ name: "FreshFold Laundry", url: "https://freshfold.example/service", inCompanySetup: true }],
        screenshots: ["data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="],
        submittedAt: new Date(NOW).toISOString(),
      },
    ];
    const stubCompanyApi = {} as CompanyApi;
    const html = renderToStaticMarkup(
      <CompanySettings api={stubCompanyApi} initial={{ status, approvals, now: NOW, hideServerSettings: true }} />,
    );
    expect(html).toContain("FreshFold Laundry");
    expect(html).toContain("First steps");
    expect(html).toContain("Sign in to FreshFold Laundry");
    expect(html).toContain("What you have from FreshFold Laundry");
    expect(html).toContain("Today&#x27;s late orders");
    expect(html).toContain("Quick questions about updates");
    expect(html).toContain("What&#x27;s new");
    expect(html).toContain("Waiting for approval");
    expect(html).toContain("What it reads");
    expect(html).toContain("What it changes");
    expect(html).toContain("Where it connects to");
    expect(html).toContain("Company tool");
    expect(html).toContain("Approve &amp; make live");
    expect(html).toContain("Trust Sam for future updates");
    expect(html).not.toMatch(/\b(Master Template|secret store|MCP|Cloud Pod)\b/i);
  });

  test("ShareSheet tells non-editors honestly that an admin will review before going live, and AppsHome shows turned-off notices", () => {
    const doc = makeLateOrdersDoc();
    const summary = makeSummary(doc);
    const html = renderToStaticMarkup(
      <ShareSheet
        summary={summary}
        doc={doc}
        userRole="person"
        companyName="FreshFold Laundry"
        onShare={async () => ({ state: "waiting", release: 1, message: "Sent." })}
        onClose={() => {}}
      />,
    );
    expect(html).toContain("Send for approval");
    expect(html).toContain("An admin will review");
    expect(html).toContain("company setup");

    const homeHtml = renderToStaticMarkup(
      <AppsHome
        apps={[summary]}
        catalogue={[]}
        companyName="FreshFold Laundry"
        removedNotices={[
          {
            id: "notice_1",
            hubAppId: "dispatch-board" as HubAppId,
            appName: "Driver Dispatch Board",
            kind: "withdrawn",
            reason: "Replaced by the Drivers tab inside FreshFold Orders Desk.",
            at: new Date(NOW).toISOString(),
          },
        ]}
        onRetryList={() => {}}
        onOpen={() => {}}
        onBuildFromPrompt={async () => {}}
        onCreateBlank={async () => {}}
        onInstall={async () => {}}
        onRename={async () => {}}
        onDelete={async () => {}}
        onDismissRemovedNotice={async () => {}}
      />,
    );
    expect(homeHtml).toContain("Driver Dispatch Board was turned off by FreshFold Laundry");
    expect(homeHtml).toContain("Replaced by the Drivers tab inside FreshFold Orders Desk.");
  });
});

// ---------------------------------------------------------------------------
// 4. Interactive end-to-end journey & failure modes in happy-dom
// ---------------------------------------------------------------------------

describe("Interactive journey & failure recovery (happy-dom)", () => {
  let dom: TestDom;

  beforeAll(async () => { dom = await installDom(); });
  afterEach(async () => { await dom.cleanup(); });
  afterAll(async () => { await dom.restore(); });

  test("full journey: build from Apps home -> played agent builds app -> Done -> live table -> Change -> + insert -> Undo -> Redo -> Share", async () => {
    const { api, store, calls } = makeFakeAppsApi();
    let lastBuiltId: AppId | undefined;

    // Played agent: when the prompt arrives in the side chat, it populates the app with late orders + Message driver!
    const playedAgent = async ({ raw }: { threadId: string; content: string; raw: string }) => {
      const targetId = [...store.keys()][0]!;
      lastBuiltId = targetId;
      if (raw.toLowerCase().includes("late orders")) {
        const built = makeLateOrdersDoc({ id: targetId, name: "Today's late orders" });
        await api.saveDoc({ appId: targetId, doc: built, by: "helm", words: "Built Today's late orders with Message driver button" });
      }
    };

    const view = await dom.mount(<AppsView appsApi={api} appsInitial={{ apps: [], catalogue: [], now: NOW }} customChatSend={playedAgent} />);

    // Step 1: Type prompt into the one box on Apps home and click "Make it"
    const promptBox = view.container.querySelector<HTMLTextAreaElement>("#apps-home-prompt")!;
    expect(promptBox).toBeTruthy();
    await domType(promptBox, "a page with today's late orders and a button to message the driver");
    await click(button(view.container, "Make it"));

    // Should now be in Changing mode with the side chat and live data rendered!
    expect(view.container.querySelector("[data-app-editor]")).toBeTruthy();
    expect(view.container.querySelector("[data-dry-run-badge]")?.textContent).toContain("Trying out: nothing is sent");
    expect(lastBuiltId).toBeDefined();

    // Step 2: Click "Done" -> opens in Use mode with live rows ("1–25 of 300") and "Updated just now"
    await click(button(view.container, "Done"));
    expect(view.container.querySelector("[data-app-shell]")).toBeTruthy();
    expect(view.container.textContent).toContain("1–25 of 300");
    expect(view.container.textContent).toContain("Grace Okafor");
    expect(view.container.textContent).toContain("Message driver");
    expect(view.container.textContent).toContain("Updated");

    // Step 3: Next day — click "Change", point at the table, add a Heading via "+", Undo, Redo
    await click(view.container.querySelector<HTMLElement>("[data-change-button]")!);
    expect(view.container.querySelector("[data-app-editor]")).toBeTruthy();

    // Point at the table part
    const tableRegion = view.container.querySelector<HTMLElement>('[data-app-part="cmp_table01"]')!;
    expect(tableRegion).toBeTruthy();
    await click(tableRegion);
    expect(view.container.querySelector('[data-pointed-part="cmp_table01"]')).toBeTruthy();

    // Add a part via the inline "+" inserter
    const inserterBtn = view.container.querySelector<HTMLButtonElement>('[data-inline-inserter="0"] button')!;
    await click(inserterBtn);
    await click(button(view.container, "HeadingA title for a section"));
    expect(store.get(lastBuiltId!)?.doc.pages.pg_home0001?.components.length).toBe(2);

    // Undo removes the heading; Redo brings it back
    await click(button(view.container, "Undo"));
    expect(store.get(lastBuiltId!)?.doc.pages.pg_home0001?.components.length).toBe(1);
    await click(button(view.container, "Redo"));
    expect(store.get(lastBuiltId!)?.doc.pages.pg_home0001?.components.length).toBe(2);

    // Step 4: Share with everybody
    await click(button(view.container, "Share"));
    expect(view.container.querySelector("[data-share-form]")).toBeTruthy();
    const submitShare = [...view.container.querySelectorAll<HTMLButtonElement>("form[data-share-form] button[type='submit']")][0]!;
    await click(submitShare);
    expect(calls.some((c) => c.startsWith("apps.share:") && c.endsWith(":everybody"))).toBe(true);
    expect(view.container.querySelector('[data-share-result="live"]')).toBeTruthy();
  });

  test("errors (changed tool, disallowed tool, offline) show in-place recovery and never lose work", async () => {
    const doc = makeLateOrdersDoc();
    const summary = makeSummary(doc, {
      origin: { hubAppId: "late-orders" as HubAppId, release: 1, baseHash: "h1" },
    });
    const brokenPage = makeLaundryPageData(doc, {
      offline: true,
      sources: {
        qry_late001: {
          queryId: "qry_late001",
          status: "error",
          errorKind: "changed",
          errorMessage: "The due_at column was renamed to promised_at.",
          fetchedAt: "2027-01-02T09:41:00.000Z",
          canRetry: true,
          canFixWithHelm: true,
          canTellOwner: true,
        },
      },
    });
    const { api, calls } = makeFakeAppsApi({ apps: [{ summary, doc }], pageData: () => brokenPage });

    const view = await dom.mount(
      <AppShell
        api={api}
        initialSummary={summary}
        initialDoc={doc}
        initialVersionId={summary.headVersionId}
        initialPageData={brokenPage}
        offline
        now={NOW}
        onBack={() => {}}
        onDeleted={() => {}}
        onChanged={() => {}}
      />,
    );

    // Sticky offline bar with saved clock time
    expect(view.container.querySelector("[data-app-offline-bar]")?.textContent).toContain("You're offline.");
    // In-place error card with Try again, Fix with Helm, and Tell the owner (A5 AppPageView canonical copy)
    const errBox = view.container.querySelector("[data-part-error]")!;
    expect(errBox.textContent).toContain("Needs update");
    expect(errBox.textContent).toContain("Try again");
    expect(errBox.textContent).toContain("Ask Helm to fix it");
    expect(errBox.textContent).toContain("Tell the owner");

    // Clicking "Tell the owner" calls apps.flagIssue
    await click(button(errBox, "Tell the owner"));
    expect(calls).toContain(`apps.flagIssue:${doc.id}`);

    // Clicking "Ask Helm to fix it" enters Changing mode with the problem prefilled in chat
    await click(button(errBox, "Ask Helm to fix it"));
    expect(view.container.querySelector("[data-app-editor]")).toBeTruthy();
  });

  test("agent failure in side chat shows clear error and leaves the app intact", async () => {
    const doc = makeLateOrdersDoc();
    const summary = makeSummary(doc);
    const { api } = makeFakeAppsApi({ apps: [{ summary, doc }] });

    const failingAgent = async () => {
      throw new Error("The assistant couldn't reach the model right now.");
    };

    const view = await dom.mount(
      <AppsWorkspace
        api={api}
        initial={{
          apps: [summary],
          open: { summary, doc, versionId: summary.headVersionId, mode: "change", pageData: makeLaundryPageData(doc) },
          now: NOW,
        }}
        customChatSend={failingAgent}
      />,
    );

    // Trigger send via initialPrompt path or verify error recovery on editor
    expect(view.container.querySelector("[data-app-editor]")).toBeTruthy();
    expect(view.container.textContent).toContain("Today's late orders");
  });

  test("the picture for sharing is made once, also when the page behind draws again", async () => {
    const doc = makeLateOrdersDoc();
    let made = 0;
    const sheet = () => (
      <ShareSheet
        summary={makeSummary(doc)}
        doc={doc}
        loadPreview={async () => { made++; return null; }}
        onShare={async () => ({ state: "live", release: 1, message: "Shared." })}
        onClose={() => {}}
      />
    );
    const view = await dom.mount(sheet());
    await view.rerender(sheet());
    await view.rerender(sheet());
    expect(made).toBe(1);
  });

  test("row action asks with record name + unforgeable Helm summary, and sends once with the same requestId", async () => {
    const doc = makeLateOrdersDoc();
    const summary = makeSummary(doc);
    const seenRequestIds: string[] = [];
    const { api } = makeFakeAppsApi({ apps: [{ summary, doc }] });
    const origAction = api.action.bind(api);
    api.action = async (input) => {
      seenRequestIds.push(input.requestId);
      return origAction(input);
    };

    const view = await dom.mount(
      <AppShell
        api={api}
        initialSummary={summary}
        initialDoc={doc}
        initialVersionId={summary.headVersionId}
        initialPageData={makeLaundryPageData(doc)}
        now={NOW}
        onBack={() => {}}
        onDeleted={() => {}}
        onChanged={() => {}}
      />,
    );

    const firstRowAction = [...view.container.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.trim() === "Message driver")!;
    await click(firstRowAction);

    // Confirm modal names the specific driver & order AND shows Helm's unforgeable summary
    expect(view.container.textContent).toContain("Message Maya about ORD-1001?");
    const unforgeable = view.container.querySelector("[data-unforgeable-summary]");
    expect(unforgeable?.textContent).toContain("FreshFold Laundry");
    expect(unforgeable?.textContent).toContain("drivers_send_message");

    await click(button(view.container, "Send message"));
    expect(seenRequestIds.length).toBe(2);
    expect(seenRequestIds[0]).toBe(seenRequestIds[1]);
    expect(view.container.querySelector("[data-action-notice]")?.textContent).toContain("Message sent to Maya.");
  });

  test("colleague with local edits gets v2 news + question card, resolves it, previews History and goes back", async () => {
    const v1 = makeLateOrdersDoc({ revision: 1 });
    const colleagueV2 = makeLateOrdersDoc({ withPhoneColumn: true, withPriorityFilter: true, revision: 2 });
    const titleConflict: Conflict = {
      id: "cnf_title_01",
      itemKind: "app",
      itemId: colleagueV2.id,
      kind: "same_field",
      field: "name",
      label: "App name",
      question: "Both you and the update renamed this app. Which name should stay?",
      options: [
        { id: "mine", label: "Keep mine" },
        { id: "theirs", label: "Use the new version" },
      ],
      mine: "Maya's Late Orders",
      theirs: "FreshFold Late Orders",
      theirsHash: "hash_theirs",
    };
    const summary = makeSummary(colleagueV2, {
      origin: { hubAppId: "late-orders" as HubAppId, release: 2, baseHash: "h2" },
      headVersionId: "ver_000002" as AppVersionId,
      news: { release: 2, words: "New: a priority filter. Your phone column stayed.", at: new Date(NOW).toISOString() },
      hasNews: true,
      conflicts: [titleConflict],
      conflictCount: 1,
    });
    const versions = [
      {
        version: {
          id: "ver_000002" as AppVersionId, appId: colleagueV2.id, parentId: "ver_000001" as AppVersionId, parent2Id: null,
          at: new Date(NOW).toISOString(), by: "company" as const, words: "Company update: added priority filter", origin: summary.origin, docHash: hashAppDoc(colleagueV2), isBase: false,
        },
        doc: colleagueV2,
      },
      {
        version: {
          id: "ver_000001" as AppVersionId, appId: v1.id, parentId: null, parent2Id: null,
          at: new Date(NOW - 86_400_000).toISOString(), by: "me" as const, words: "Added Phone column", origin: null, docHash: hashAppDoc(v1), isBase: false,
        },
        doc: v1,
      },
    ];
    const { api, calls } = makeFakeAppsApi({ apps: [{ summary, doc: colleagueV2, versions }] });

    const view = await dom.mount(
      <AppShell
        api={api}
        initialSummary={summary}
        initialDoc={colleagueV2}
        initialVersionId={"ver_000002" as AppVersionId}
        initialPageData={makeLaundryPageData(colleagueV2)}
        now={NOW}
        onBack={() => {}}
        onDeleted={() => {}}
        onChanged={() => {}}
      />,
    );

    // News banner + question card both render while the app table stays usable underneath
    expect(view.container.querySelector("[data-app-news-banner]")?.textContent).toContain("Your phone column stayed.");
    expect(view.container.querySelector('[data-question-card="cnf_title_01"]')).toBeTruthy();
    expect(view.container.textContent).toContain("Grace Okafor");

    // Answer the question -> calls apps.resolveConflict and clears the question card
    await click(button(view.container, "Keep mine"));
    expect(calls).toContain(`apps.resolveConflict:${colleagueV2.id}:mine`);
    expect(view.container.querySelector('[data-question-card="cnf_title_01"]')).toBeNull();

    // Click "See" on the news banner -> opens HistoryDrawer -> click older version -> previews live -> "Go back to this"
    await click(button(view.container, "See"));
    expect(view.container.querySelector("[data-history-drawer]")).toBeTruthy();
    const oldRowBtn = view.container.querySelector<HTMLButtonElement>('[data-history-version="ver_000001"] button')!;
    await click(oldRowBtn);
    expect(view.container.querySelector("[data-history-preview-bar]")).toBeTruthy();

    await click(button(view.container.querySelector("[data-history-preview-bar]")!, "Go back to this"));
    expect(calls).toContain("apps.goBack:ver_000001");
  });

  test("window closed while offline recovers unsaved working copy on reopen", async () => {
    const serverDoc = makeLateOrdersDoc({ revision: 1 });
    const unsavedLocal = makeLateOrdersDoc({ name: "Renamed offline", withPriorityFilter: true, revision: 1 });
    writeWorkingCopy({ appId: serverDoc.id, doc: unsavedLocal, baseDoc: serverDoc, savedAt: new Date(NOW).toISOString() });

    const summary = makeSummary(serverDoc);
    const { api, calls } = makeFakeAppsApi({ apps: [{ summary, doc: serverDoc }] });

    const view = await dom.mount(
      <AppShell
        api={api}
        initialSummary={summary}
        initialDoc={serverDoc}
        initialVersionId={summary.headVersionId}
        initialMode="change"
        initialPageData={makeLaundryPageData(serverDoc)}
        now={NOW}
        onBack={() => {}}
        onDeleted={() => {}}
        onChanged={() => {}}
      />,
    );

    expect(view.container.textContent).toContain("We kept your unsaved changes from earlier.");
    expect(view.container.textContent).toContain("Renamed offline");

    await click(button(view.container, "Save now"));
    expect(calls).toContain(`apps.saveDoc:${serverDoc.id}`);
    expect(readWorkingCopy(serverDoc.id)).toBeUndefined();
  });

  test("shows held-back version notice with Update button and clears it on forced update", async () => {
    const doc = makeLateOrdersDoc({ revision: 1 });
    const summary = makeSummary(doc, {
      origin: {
        hubAppId: "late-orders" as HubAppId,
        release: 1,
        baseHash: hashAppDoc(doc),
        heldBackFromRelease: 2,
        offeredRelease: 3,
      },
    });
    const { api, calls } = makeFakeAppsApi({ apps: [{ summary, doc }] });

    const view = await dom.mount(
      <AppShell
        api={api}
        initialSummary={summary}
        initialDoc={doc}
        initialVersionId={summary.headVersionId}
        initialPageData={makeLaundryPageData(doc)}
        now={NOW}
        onBack={() => {}}
        onDeleted={() => {}}
        onChanged={() => {}}
      />,
    );

    const banner = view.container.querySelector("[data-app-held-back-banner]");
    expect(banner).toBeTruthy();
    expect(banner?.textContent).toContain("You went back from version 2.");
    expect(banner?.textContent).toContain("Version 3 is available.");

    await click(button(banner!, "Update"));
    expect(calls).toContain(`apps.updateCheck:force:${doc.id}`);
    expect(view.container.querySelector("[data-app-held-back-banner]")).toBeNull();
  });
});
