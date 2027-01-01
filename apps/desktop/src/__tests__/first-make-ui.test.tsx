import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { Window } from "happy-dom";
import {
  APP_SCHEMA_VERSION,
  canonicalAppDoc,
  type AppDoc,
  type AppId,
  type AppSummary,
  type ChatUi,
  type ChatUiId,
  type ComponentId,
  type ItemId,
  type PageId,
  type QueryId,
  type ThreadId,
} from "@helm/protocol";
import { AppsHome } from "../views/apps/AppsHome";
import { AppEditor } from "../views/apps/AppEditor";
import { AppShell } from "../views/apps/AppShell";
import { ShareSheet } from "../views/apps/ShareSheet";
import { AppPageView, type AppPageApi } from "../views/apps/AppPageView";
import { formatSnapshotStamp } from "../views/apps/parts/format";
import { UiPart } from "../components/chat/UiPart";
import { Composer } from "../components/ui";
import { AppUiRenderer } from "../components/AppUiRenderer";

function withDom<T>(fn: (win: Window) => Promise<T> | T): Promise<T> {
  const win = new Window({ url: "http://localhost:4242/" });
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    MouseEvent: globalThis.MouseEvent,
    KeyboardEvent: globalThis.KeyboardEvent,
    Event: globalThis.Event,
    localStorage: globalThis.localStorage,
    getComputedStyle: globalThis.getComputedStyle,
  };
  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: win,
    document: win.document,
    navigator: win.navigator,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    MouseEvent: win.MouseEvent,
    KeyboardEvent: win.KeyboardEvent,
    Event: win.Event,
    localStorage: win.localStorage,
    getComputedStyle: win.getComputedStyle.bind(win),
  });
  return Promise.resolve(fn(win)).finally(() => {
    Object.assign(globalThis, prev);
    win.close();
  });
}

function makeSnapshotDoc(snapshotAt: string): AppDoc {
  const appId = "app_snap0001" as AppId;
  const home = "pg_home0001" as PageId;
  const statId = "cmp_stat0001" as ComponentId;
  const codeId = "cmp_code0001" as ComponentId;
  return canonicalAppDoc({
    schemaVersion: APP_SCHEMA_VERSION,
    id: appId,
    name: "Today's Late Rush Orders",
    description: "Orders flagged rush or past pickup target",
    revision: 0,
    connections: {},
    homePageId: home,
    pages: {
      [home]: { name: "Home", components: [statId, codeId] },
    },
    components: {
      [statId]: {
        type: "widget",
        kind: "stat",
        label: "Total value",
        value: 218.5,
        prefix: "$",
        decimals: 2,
      },
      [codeId]: {
        type: "code",
        html: "<table><tr><td>ORD-1002</td></tr></table>",
        snapshotAt,
        fallback: "5 rush orders totaling $218.50.",
      },
    },
    queries: {},
  });
}

function makeSummary(doc: AppDoc, overrides: Partial<AppSummary> = {}): AppSummary {
  return {
    id: doc.id,
    name: doc.name,
    icon: "",
    about: doc.description ?? "",
    headVersionId: "ver_01" as any,
    origin: null,
    conflicts: [],
    slotBindings: {},
    news: null,
    createdAt: "2027-01-02T03:10:00.000Z",
    updatedAt: "2027-01-02T03:10:00.000Z",
    hasNews: false,
    conflictCount: 0,
    pageCount: 1,
    ...overrides,
  };
}

describe("xd/first-make UI regressions", () => {
  test("Finding #16: Stat formats $218.50 cleanly; non-live snapshot shows 'From <date>' and 'Make it live'; UiPart switches Keep as app -> Open app", async () => {
    const iso = new Date(2027, 0, 2, 3, 10, 0).toISOString();
    expect(formatSnapshotStamp(iso)).toBe("From 2 January, 03:10");

    const doc = makeSnapshotDoc(iso);
    const html = renderToStaticMarkup(
      createElement(AppPageView, {
        doc,
        pageId: doc.homePageId,
        mode: "use",
        onAskHelmToFix: () => {},
      }),
    );
    expect(html).toContain("$218.50");
    expect(html).toContain("From 2 January, 03:10");
    expect(html).toContain("Make it live");

    // UiPart switches "Keep as app" directly to "Open app" without a duplicate bar
    await withDom(async (win) => {
      const container = win.document.createElement("div") as unknown as HTMLElement;
      win.document.body.appendChild(container as any);
      const root = createRoot(container);
      const ui: ChatUi = {
        id: "ui_01TEST000000000000000001" as ChatUiId,
        threadId: "thr_01TEST000000000000000001" as ThreadId,
        title: "Today's Late Rush Orders",
        fallback: "5 rush orders ($218.50).",
        kind: "blocks",
        payload: {
          blocks: [{ type: "metrics", items: [{ label: "Total value", value: "$218.50" }] }],
        },
        createdAt: iso,
      };
      await act(async () => {
        root.render(
          createElement(UiPart, {
            ui,
            onKeepAsApp: async () => ({
              summary: makeSummary(doc),
              doc,
              version: {
                id: "ver_01" as any,
                appId: doc.id,
                parentId: null,
                parent2Id: null,
                at: iso,
                by: "me" as const,
                words: "Kept",
                origin: null,
                docHash: "abc",
                isBase: false,
              },
            }),
          }),
        );
      });
      const keepBtn = container.querySelector<HTMLButtonElement>("[data-ui-keep-as-app]");
      expect(keepBtn?.textContent).toContain("Keep as app");
      await act(async () => {
        keepBtn!.click();
      });
      expect(container.querySelector("[data-ui-keep-as-app]")).toBeNull();
      expect(container.querySelector("[data-ui-keep-status]")).toBeNull();
      expect(container.querySelector("[data-ui-open-app]")?.textContent).toContain("Open app");
      await act(async () => {
        root.unmount();
      });
    });
  });

  test("Finding #3: Tell the owner shows single honest state for waiting vs sent, and AppsHome surfaces reported issues to owner", async () => {
    const doc = makeSnapshotDoc("2027-01-02T03:10:00.000Z");
    const home = doc.homePageId;
    const qid = "qry_broken01" as any;
    const tblId = "cmp_tbl0001" as ComponentId;
    const brokenDoc = canonicalAppDoc({
      ...doc,
      connections: { laundry: { name: "FreshFold Laundry", url: "http://localhost:9999/mcp", why: "Orders" } },
      pages: { [home]: { name: "Orders", components: [tblId] } },
      components: {
        [tblId]: {
          type: "table",
          title: "Orders",
          query: qid,
          columns: [{ id: "itm_c1" as ItemId, field: "id", label: "Order" }],
        },
      },
      queries: { [qid]: { kind: "list", pageId: home, connection: "laundry", resource: "orders" } },
    });

    await withDom(async (win) => {
      const container = win.document.createElement("div") as unknown as HTMLElement;
      win.document.body.appendChild(container as any);
      const root = createRoot(container);
      const api: AppPageApi = {
        page: async () => ({
          appId: brokenDoc.id,
          pageId: home,
          docHash: "h1",
          fetchedAt: "2027-01-02T03:10:00.000Z",
          offline: false,
          connections: [],
          warnings: [],
          sources: {
            [qid]: {
              queryId: qid,
              status: "error",
              errorKind: "server_away",
              errorMessage: "Server down",
              canRetry: true,
              canFixWithHelm: false,
              canTellOwner: true,
            },
          },
        }),
        action: async () => ({ ok: true, status: "done", requestId: "req_1" }),
        autoPage: async () => { throw new Error("unused"); },
        promoteAutoPage: async () => { throw new Error("unused"); },
        recordHistory: async () => ({ items: [] }),
        recordComments: async () => ({ items: [] }),
        flagIssue: async () => ({ issueId: "iss_wait_1", queuedForHub: true, hubStatus: "waiting" }),
        bindSlot: async () => ({ slotBindings: {} }),
      };

      await act(async () => {
        root.render(
          createElement(AppPageView, {
            doc: brokenDoc,
            pageId: home,
            mode: "use",
            origin: { hubAppId: "freshfold-orders" as any, release: 1, baseHash: "h" },
            api,
          }),
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });
      const tellBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Tell the owner"));
      expect(tellBtn).toBeTruthy();
      await act(async () => {
        tellBtn!.click();
      });
      expect(container.textContent).toContain("Waiting for Hub");
      expect(container.textContent).not.toContain("Sent to owner");
      await act(async () => {
        root.unmount();
      });
    });

    // Owner sees reported issues on AppsHome AND app description is never overwritten by "Everything is up to date."
    const summary = makeSummary(brokenDoc, {
      about: "Daily intake and delivery queue.",
      origin: { hubAppId: "freshfold-orders" as any, release: 1, baseHash: "h" },
      hasNews: true,
      news: { release: 1, words: "Everything is up to date.", at: "2027-01-02T03:10:00.000Z" },
    });
    const homeHtml = renderToStaticMarkup(
      createElement(AppsHome, {
        apps: [summary],
        catalogue: [],
        reportedIssues: [
          {
            id: "iss_1",
            kind: "automation_bug",
            severity: "medium",
            title: "Orders: FreshFold Laundry isn't answering",
            description: "App: FreshFold Orders Desk\nColumn renamed",
            automationId: "freshfold-orders",
            userName: "Sam Rivera",
            attachments: [],
            status: "open",
            syncedToHub: true,
            createdAt: "2027-01-02T03:10:00.000Z",
            updatedAt: "2027-01-02T03:10:00.000Z",
          },
        ],
        onRetryList: () => {},
        onOpen: () => {},
        onBuildFromPrompt: async () => {},
        onCreateBlank: async () => {},
        onInstall: async () => {},
        onRename: async () => {},
        onDelete: async () => {},
        onResolveIssue: async () => {},
      }),
    );
    expect(homeHtml).toContain("Reported issues");
    expect(homeHtml).toContain("From Sam Rivera");
    expect(homeHtml).toContain("Daily intake and delivery queue.");
    expect(homeHtml).not.toContain("Everything is up to date.");
    expect(homeHtml).not.toContain(">New<");
  });

  test("ShareSheet keeps Name distinct from One line, shows upfront approval hint for person role", () => {
    const home = "pg_clean01" as PageId;
    const doc = canonicalAppDoc({
      schemaVersion: APP_SCHEMA_VERSION,
      id: "app_clean001" as AppId,
      name: "Today's Late Rush Orders",
      description: "Live rush orders",
      revision: 0,
      connections: {},
      homePageId: home,
      pages: { [home]: { name: "Home", components: ["cmp_hd01" as ComponentId] } },
      components: {
        ["cmp_hd01" as ComponentId]: { type: "widget", kind: "heading", label: "Heading", text: "Late Rush Orders" },
      },
      queries: {},
    });
    const html = renderToStaticMarkup(
      createElement(ShareSheet, {
        summary: makeSummary(doc),
        doc,
        userRole: "person",
        onShare: async () => ({ state: "waiting" as const, release: 1, message: "Sent" }),
        onClose: () => {},
      }),
    );
    expect(html).toContain('data-share-name');
    expect(html).toContain('data-share-about');
    expect(html).toContain("An admin will review what this app reads and changes before it goes live for the company.");
    expect(html).toContain("Send for approval");
  });

  test("ShareSheet warns about frozen parts with exact wording and 3 choices (Share them as they are is never default)", async () => {
    const snapAt = new Date(2027, 0, 2, 3, 10, 0).toISOString();
    const home = "pg_sharef1" as PageId;
    const qList = "qry_sharef1" as QueryId;
    const frozenDoc: AppDoc = canonicalAppDoc({
      schemaVersion: APP_SCHEMA_VERSION,
      id: "app_sharef01" as AppId,
      name: "Rush Orders Desk",
      description: "Live table with frozen stats",
      revision: 0,
      connections: { laundry: { name: "FreshFold", template: "freshfold", why: "Reads orders" } },
      homePageId: home,
      pages: { [home]: { name: "Home", components: ["cmp_sf01" as ComponentId, "cmp_sf02" as ComponentId, "cmp_stbl" as ComponentId] } },
      components: {
        ["cmp_sf01" as ComponentId]: { type: "widget", kind: "stat", label: "Total value", text: "$1,240", snapshotAt: snapAt },
        ["cmp_sf02" as ComponentId]: { type: "widget", kind: "stat", label: "Late rush orders", value: 5, snapshotAt: snapAt },
        ["cmp_stbl" as ComponentId]: {
          type: "table",
          title: "Orders",
          query: qList,
          columns: [{ id: "itm_o001" as ItemId, field: "order_number", label: "Order" }],
          emptyText: "No orders.",
          errorText: "Couldn't load.",
        },
      },
      queries: {
        [qList]: { kind: "list", pageId: home, connection: "laundry", resource: "orders" },
      },
    });

    const html = renderToStaticMarkup(
      createElement(ShareSheet, {
        summary: makeSummary(frozenDoc),
        doc: frozenDoc,
        onShare: async () => ({ state: "live" as const, release: 1, message: "Shared" }),
        onMakeLiveFirst: () => {},
        onClose: () => {},
      }),
    );

    expect(html).toContain("data-share-frozen-warning");
    expect(html).toContain(
      "These parts hold numbers and rows saved on 2 January and everybody will see them: Total value, Late rush orders.",
    );
    expect(html).toContain("Leave them out");
    expect(html).toContain("Make them live first");
    expect(html).toContain("Share them as they are");

    // Verify interactive buttons: Leave them out is primary+submit, Share them as they are is NOT primary/submit!
    const received: { frozenParts?: string }[] = [];
    let makeLiveCalled = 0;
    await withDom(async (win) => {
      const container = win.document.createElement("div") as unknown as HTMLElement;
      win.document.body.appendChild(container as any);
      const root = createRoot(container);
      await act(async () => {
        root.render(
          createElement(ShareSheet, {
            summary: makeSummary(frozenDoc),
            doc: frozenDoc,
            onShare: async (input) => {
              received.push({ frozenParts: input.frozenParts });
              return { state: "live" as const, release: 1, message: "Shared" };
            },
            onMakeLiveFirst: () => {
              makeLiveCalled++;
            },
            onClose: () => {},
          }),
        );
      });

      const leaveOut = container.querySelector<HTMLButtonElement>("[data-share-leave-out]")!;
      const makeLive = container.querySelector<HTMLButtonElement>("[data-share-make-live]")!;
      const asIs = container.querySelector<HTMLButtonElement>("[data-share-as-is]")!;
      expect(leaveOut).toBeTruthy();
      expect(makeLive).toBeTruthy();
      expect(asIs).toBeTruthy();

      expect(leaveOut.className).toContain("btn-primary");
      expect(leaveOut.type).toBe("submit");
      expect(asIs.className).not.toContain("btn-primary");
      expect(asIs.type).toBe("button");

      await act(async () => {
        makeLive.click();
      });
      expect(makeLiveCalled).toBe(1);

      await act(async () => {
        asIs.click();
      });
      expect(received[0]?.frozenParts).toBe("include");

      await act(async () => {
        root.unmount();
      });
    });

    // Clean live app (even with query filter constants) must NOT show frozen warning!
    const cleanDoc = canonicalAppDoc({
      schemaVersion: APP_SCHEMA_VERSION,
      id: "app_clean01" as AppId,
      name: "Clean Live App",
      description: "All live",
      revision: 0,
      connections: { laundry: { name: "FreshFold", template: "freshfold", why: "Reads orders" } },
      homePageId: home,
      pages: { [home]: { name: "Home", components: ["cmp_stbl" as ComponentId] } },
      components: {
        ["cmp_stbl" as ComponentId]: {
          type: "table",
          title: "Orders",
          query: qList,
          columns: [{ id: "itm_o001" as ItemId, field: "order_number", label: "Order" }],
          emptyText: "No orders.",
          errorText: "Couldn't load.",
        },
      },
      queries: {
        [qList]: {
          kind: "list",
          pageId: home,
          connection: "laundry",
          resource: "orders",
          filters: [{ id: "itm_f001" as ItemId, field: "customer_id", op: "eq", value: { const: "cust_12345" } }],
        },
      },
    });
    const cleanHtml = renderToStaticMarkup(
      createElement(ShareSheet, {
        summary: makeSummary(cleanDoc),
        doc: cleanDoc,
        onShare: async () => ({ state: "live" as const, release: 1, message: "Shared" }),
        onClose: () => {},
      }),
    );
    expect(cleanHtml).not.toContain("data-share-frozen-warning");
  });

  test("Finding #25: compact Composer hides keyboard send hint, and AppUiRenderer humanizes status badges", () => {
    const compactHtml = renderToStaticMarkup(
      createElement(Composer, {
        placeholder: "Say what should change…",
        compact: true,
        send: async () => {},
      }),
    );
    expect(compactHtml).not.toContain("newline");

    const tableHtml = renderToStaticMarkup(
      createElement(AppUiRenderer, {
        spec: {
          title: "Orders",
          blocks: [
            {
              type: "table",
              rowIdKey: "order",
              columns: [
                { key: "order", label: "Order" },
                { key: "status", label: "Status", kind: "badge" },
              ],
              rows: [
                { order: "ORD-1", status: "picked_up" },
                { order: "ORD-2", status: "washing" },
              ],
            },
          ],
        },
        onAction: () => {},
        onParamsChange: () => {},
      }),
    );
    expect(tableHtml).toContain("Picked up");
    expect(tableHtml).toContain("Washing");
  });

  test("Finding #4 & hand editing: + Add popover has opaque bg-raised styling and supports nested move, duplicate, delete, undo", async () => {
    const home = "pg_home0001" as PageId;
    const h1 = "cmp_h0001" as ComponentId;
    const h2 = "cmp_h0002" as ComponentId;
    let currentDoc = canonicalAppDoc({
      schemaVersion: APP_SCHEMA_VERSION,
      id: "app_edit0001" as AppId,
      name: "Hand Edit App",
      description: "",
      revision: 0,
      connections: {},
      homePageId: home,
      pages: { [home]: { name: "Home", components: [h1, h2] } },
      components: {
        [h1]: { type: "widget", kind: "heading", label: "First", text: "First heading" },
        [h2]: { type: "widget", kind: "heading", label: "Second", text: "Second heading" },
      },
      queries: {},
    });

    await withDom(async (win) => {
      const container = win.document.createElement("div") as unknown as HTMLElement;
      win.document.body.appendChild(container as any);
      const root = createRoot(container);
      const fakeApi: any = {
        edit: async ({ ops }: any) => {
          const { applyStudioEdit } = await import("@helm/protocol");
          const applied = applyStudioEdit(currentDoc, { baseRevision: currentDoc.revision, ops });
          if (!applied.ok) return applied;
          currentDoc = applied.doc;
          return { ok: true, summary: makeSummary(currentDoc), doc: currentDoc, version: { id: "ver_2" } };
        },
        saveDoc: async ({ doc }: any) => {
          currentDoc = { ...doc, revision: currentDoc.revision + 1 };
          return { ok: true, summary: makeSummary(currentDoc), doc: currentDoc, version: { id: "ver_3" } };
        },
        page: async () => ({
          appId: currentDoc.id,
          pageId: home,
          docHash: "h",
          fetchedAt: "2027-01-02T03:10:00.000Z",
          offline: false,
          connections: [],
          warnings: [],
          sources: {},
        }),
      };

      await act(async () => {
        root.render(
          createElement(AppEditor, {
            api: fakeApi,
            summary: makeSummary(currentDoc),
            doc: currentDoc,
            pageId: home,
            onSelectPage: () => {},
            onDocUpdated: () => {},
            onRefreshPage: () => {},
            onOpenShare: () => {},
            onOpenHistory: () => {},
            onDone: () => {},
            onBack: () => {},
          }),
        );
      });

      // Open + Add popover and verify opaque surface classes
      const addBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Add part at position 1"]');
      expect(addBtn).toBeTruthy();
      await act(async () => {
        addBtn!.click();
      });
      const dialog = container.querySelector<HTMLElement>('[role="dialog"][aria-label="Add a part"]');
      expect(dialog).toBeTruthy();
      expect(dialog!.className).toContain("bg-raised");
      expect(dialog!.className).toContain("border-line-2");
      expect(dialog!.className).toContain("shadow-pop");

      // Move first heading down
      const part1 = container.querySelector<HTMLElement>(`[data-app-part="${h1}"]`);
      const moveDown = part1?.querySelector<HTMLButtonElement>('button[aria-label="Move down"]');
      await act(async () => {
        moveDown!.click();
      });
      expect(currentDoc.pages[home]!.components).toEqual([h2, h1]);

      // Duplicate heading -> 3 parts
      const dupBtn = container.querySelector<HTMLElement>(`[data-app-part="${h1}"]`)?.querySelector<HTMLButtonElement>('button[aria-label="Duplicate part"]');
      await act(async () => {
        dupBtn!.click();
      });
      expect(currentDoc.pages[home]!.components).toHaveLength(3);

      // Undo -> back to 2 parts
      const undoBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Undo"]');
      await act(async () => {
        undoBtn!.click();
      });
      expect(currentDoc.pages[home]!.components).toHaveLength(2);

      // Delete a part -> 1 part
      const delBtn = container.querySelector<HTMLElement>(`[data-app-part="${h1}"]`)?.querySelector<HTMLButtonElement>('button[aria-label="Remove part"]');
      await act(async () => {
        delBtn!.click();
      });
      expect(currentDoc.pages[home]!.components).toHaveLength(1);

      await act(async () => {
        root.unmount();
      });
    });

    // AppShell header shows snapshot stamp + Make it live instead of "Updated just now"
    const snapAt = new Date(2027, 0, 2, 3, 10, 0).toISOString();
    const snapDoc = makeSnapshotDoc(snapAt);
    const shellHtml = renderToStaticMarkup(
      createElement(AppShell, {
        api: {} as any,
        initialSummary: makeSummary(snapDoc),
        initialDoc: snapDoc,
        initialVersionId: "ver_01" as any,
        onBack: () => {},
        onDeleted: () => {},
        onChanged: () => {},
      }),
    );
    expect(shellHtml).toContain("From 2 January, 03:10");
    expect(shellHtml).toContain("Make it live");
    expect(shellHtml).not.toContain("Updated just now");
    // Whole-app snapshot does NOT duplicate per-part snapshot stamp inside the code part
    expect(shellHtml.match(/From 2 January, 03:10/g)?.length).toBe(1);

    // Mixed app (live table + live stat + frozen stat): header shows Updated + Make it live,
    // while ONLY the frozen stat shows its own quiet "From 2 January, 03:10"!
    const mixedPage = "pg_mixed1" as PageId;
    const mixedListQ = "qry_mlist1" as QueryId;
    const mixedAggQ = "qry_magg1" as QueryId;
    const mixedDoc: AppDoc = canonicalAppDoc({
      schemaVersion: APP_SCHEMA_VERSION,
      id: "app_mixed001" as AppId,
      name: "Rush Dispatch Desk",
      description: "Live rush orders with frozen summary metrics",
      revision: 0,
      connections: { freshfold: { name: "FreshFold", template: "freshfold", why: "Orders" } },
      homePageId: mixedPage,
      pages: { [mixedPage]: { name: "Home", components: ["cmp_mcols1" as ComponentId, "cmp_mtbl1" as ComponentId] } },
      components: {
        ["cmp_mcols1" as ComponentId]: {
          type: "columns",
          columns: [
            { id: "col_m1" as ItemId, children: ["cmp_mlive1" as ComponentId] },
            { id: "col_m2" as ItemId, children: ["cmp_mfroz1" as ComponentId] },
          ],
        },
        ["cmp_mlive1" as ComponentId]: {
          type: "widget",
          kind: "stat",
          label: "Rush orders",
          query: mixedAggQ,
          valueField: "count",
          value: 4,
        },
        ["cmp_mfroz1" as ComponentId]: {
          type: "widget",
          kind: "stat",
          label: "Late rush orders",
          value: 5,
          snapshotAt: snapAt,
        },
        ["cmp_mtbl1" as ComponentId]: {
          type: "table",
          title: "Rush Orders",
          query: mixedListQ,
          columns: [{ id: "col_ord1" as ItemId, field: "order_number", label: "Order" }],
          emptyText: "No rush orders.",
          errorText: "Couldn't load.",
        },
      },
      queries: {
        [mixedListQ]: { kind: "list", pageId: mixedPage, connection: "freshfold", resource: "orders" },
        [mixedAggQ]: { kind: "aggregate", pageId: mixedPage, connection: "freshfold", resource: "orders", metrics: ["count"] },
      },
      keptFrom: {
        at: snapAt,
        sources: [{ server: "freshfold", tool: "records_query", arguments: { resource: "orders" }, summary: "returned 4 rows" }],
        unprovenParts: [{ componentId: "cmp_mfroz1" as ComponentId, label: "Late rush orders", kind: "stat", expectedValue: "5" }],
      },
    });
    const mixedPageData = {
      appId: mixedDoc.id,
      pageId: mixedPage,
      docHash: "hm1",
      fetchedAt: new Date(2027, 0, 2, 3, 12, 0).toISOString(),
      offline: false,
      connections: [],
      warnings: [],
      sources: {
        [mixedListQ]: { queryId: mixedListQ, status: "ok" as const, rows: [{ id: 1, order_number: "ORD-1001" }] },
        [mixedAggQ]: { queryId: mixedAggQ, status: "ok" as const, rows: [{ count: 4 }] },
      },
    };
    const mixedHtml = renderToStaticMarkup(
      createElement(AppShell, {
        api: {} as any,
        initialSummary: makeSummary(mixedDoc),
        initialDoc: mixedDoc,
        initialVersionId: "ver_m1" as any,
        initialPageData: mixedPageData,
        now: new Date(2027, 0, 2, 3, 12, 5).getTime(),
        onBack: () => {},
        onDeleted: () => {},
        onChanged: () => {},
      }),
    );
    expect(mixedHtml).toContain("Updated just now");
    expect(mixedHtml).toContain("Make it live");
    expect(mixedHtml).toContain('data-part-snapshot="cmp_mfroz1"');
    expect(mixedHtml).not.toContain('data-part-snapshot="cmp_mlive1"');
    expect(mixedHtml).toContain("From 2 January, 03:10");
  });
});
