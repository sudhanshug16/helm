import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import {
  canonicalAppDoc,
  createBlankApp,
  type ActionId,
  type AppId,
  type AppsActionInput,
  type AppsActionResult,
  type AppsPageInput,
  type AppsPageResult,
  type AutomationUiSpec,
  type ComponentId,
  type PageId,
  type QueryId,
} from "@helm/protocol";
import { AppPageView, createAppPageCache, type AppPageApi } from "../views/apps/AppPageView";
import { installDom, type as typeInto, type TestDom } from "./helpers/dom";

let dom: TestDom;

beforeAll(async () => {
  dom = await installDom();
});

afterEach(async () => {
  await dom.cleanup();
});

afterAll(async () => {
  await dom.restore();
});

describe("BlocksPart (migrated structured scripted page) on desktop AppPageView", () => {
  test("renders live blocks via AppUiRenderer, re-queries on filter apply, replaces undeclared legacy buttons once with Ask Helm notice, and runs declared doc.actions through confirmation", async () => {
    const appId = "app_scrblocks01" as AppId;
    const pageId = "pg_scrblocks01" as PageId;
    const qid = "qry_scrblocks01" as QueryId;
    const cid = "cmp_scrblocks01" as ComponentId;
    const assignActionId = "act_assignnorth1" as ActionId;

    const doc = createBlankApp({ id: appId, homePageId: pageId, name: "Facilities Dispatch Board" });
    doc.connections = { ops_hub: { name: "Ops Hub", template: "ops_hub", why: "Used by Facilities Dispatch Board." } };
    doc.queries[qid] = {
      kind: "script",
      pageId,
      automationId: "facilities-board",
      code: "export async function render() { return { title: 'x', blocks: [] }; }",
      entryFile: "index.ts",
    };
    doc.actions = {
      [assignActionId]: {
        label: "Assign North",
        connection: "ops_hub",
        tool: "assign_work_order",
        input: { id: { row: "id" }, crew: { const: "North Team" } },
        confirm: { title: "Assign crew?", message: "Assigns to North Team.", confirmLabel: "Assign" },
      },
    };
    doc.components[cid] = { type: "blocks", title: "Facilities Dispatch Board", query: qid };
    doc.pages[pageId]!.components.push(cid);
    const canon = canonicalAppDoc(doc);

    const makeSpec = (q = "", days = "30"): AutomationUiSpec => {
      const allRows = [
        { id: "WO-101", title: "Boiler valve inspection", site: "North Plant", crew: "East Team", hours: 16, due: "2026-04-12", status: "blocked" },
        { id: "WO-102", title: "Air handler belt swap", site: "South Depot", crew: "South Team", hours: 6, due: "2026-04-15", status: "open" },
      ];
      const rows = allRows.filter((r) => !q || r.title.toLowerCase().includes(q.toLowerCase()));
      return {
        title: "Facilities Dispatch Board",
        blocks: [
          { type: "header", title: "Facilities Dispatch Board", subtitle: `Last ${days} days`, badges: [{ label: "2 crews ready", tone: "ok" }] },
          {
            type: "filters",
            fields: [
              { name: "q", label: "Search", type: "text", placeholder: "Order or site…" },
              {
                name: "days",
                label: "Window",
                type: "select",
                defaultValue: "30",
                options: [
                  { label: "Last 7 days", value: "7" },
                  { label: "Last 30 days", value: "30" },
                ],
              },
            ],
            values: { q, days },
          },
          {
            type: "metrics",
            items: [
              { label: "Open orders", value: rows.length, tone: "accent" },
              { label: "Available crews", value: 2, tone: "ok" },
            ],
          },
          {
            type: "table",
            title: "Work Orders",
            columns: [
              { key: "id", label: "Order", kind: "mono" },
              { key: "title", label: "Task", kind: "text" },
              { key: "site", label: "Site", kind: "text" },
              { key: "crew", label: "Crew", kind: "text" },
              { key: "hours", label: "Hours", kind: "number" },
              { key: "due", label: "Due", kind: "date" },
              { key: "status", label: "Status", kind: "badge" },
            ],
            rows,
            rowIdKey: "id",
            detailAction: "legacy_open_order",
            rowActions: [
              { id: "assign", label: "Assign North", action: assignActionId, tone: "accent" },
              { id: "legacy_btn", label: "Old Script Button", action: "legacy_on_action" },
            ],
          },
        ],
      };
    };

    const pageCalls: AppsPageInput[] = [];
    const actionCalls: AppsActionInput[] = [];
    const fixCalls: { message: string }[] = [];

    const api: AppPageApi = {
      page: async (input: AppsPageInput): Promise<AppsPageResult> => {
        pageCalls.push(input);
        const f = (input.filters?.[cid] as Record<string, unknown> | undefined) ?? {};
        const q = typeof f.q === "string" ? f.q : "";
        const days = typeof f.days === "string" ? f.days : "30";
        return {
          appId,
          pageId,
          docHash: "hash1",
          fetchedAt: "2026-04-10T10:00:00.000Z",
          offline: false,
          sources: {
            [qid]: { queryId: qid, status: "ok", data: makeSpec(q, days), fetchedAt: "2026-04-10T10:00:00.000Z" },
          },
          connections: [{ slot: "ops_hub", name: "Ops Hub", why: "Used", state: "matched", boundConnectionId: "ops_hub", candidates: [] }],
          warnings: [],
        };
      },
      action: async (input: AppsActionInput): Promise<AppsActionResult> => {
        actionCalls.push(input);
        if (input.actionId === assignActionId && !input.confirmed) {
          return {
            ok: true,
            status: "needs_confirm",
            requestId: input.requestId,
            summary: { connection: "Ops Hub", tool: "assign_work_order", args: { id: "WO-101", crew: "North Team" } },
            confirm: { title: "Assign crew?", message: "Assigns WO-101 to North Team.", confirmLabel: "Assign" },
          };
        }
        return { ok: true, status: "done", requestId: input.requestId, message: "Assigned WO-101.", refresh: true };
      },
      autoPage: async () => { throw new Error("unused"); },
      promoteAutoPage: async () => { throw new Error("unused"); },
      recordHistory: async () => ({ items: [] }),
      recordComments: async () => ({ items: [] }),
      flagIssue: async () => ({ ok: true, issueId: "iss_1", queuedForHub: false }),
      bindSlot: async () => ({ slotBindings: {} }),
    };

    const cache = createAppPageCache();
    const { container } = await dom.mount(
      <AppPageView doc={canon} api={api} cache={cache} onAskHelmToFix={(c) => fixCalls.push(c)} />,
    );
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const text = () => container.textContent ?? "";
    expect(text()).toContain("Facilities Dispatch Board");
    expect(text()).toContain("Boiler valve inspection");
    expect(text()).toContain("Air handler belt swap");
    expect(text()).toContain("2 crews ready");

    // Undeclared legacy button is stripped; notice appears ONCE with "Ask Helm to do it"
    expect(text()).not.toContain("Old Script Button");
    const notices = container.querySelectorAll('[data-legacy-blocks-buttons-notice="true"]');
    expect(notices).toHaveLength(1);
    expect(notices[0]!.textContent).toContain("The buttons of this page need to be set up again");
    const askBtn = [...notices[0]!.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Ask Helm to do it");
    expect(askBtn).toBeDefined();
    await act(async () => { askBtn!.click(); });
    expect(fixCalls).toHaveLength(1);
    expect(fixCalls[0]!.message).toContain("onAction");

    // 1. Apply filter (`q: "boiler"`, `days: "7"`) -> calls apps.page with updated filters and hides WO-102
    const searchInput = container.querySelector<HTMLInputElement>('input[name="q"]');
    const daysSelect = container.querySelector<HTMLSelectElement>('select[name="days"]');
    expect(searchInput).not.toBeNull();
    expect(daysSelect).not.toBeNull();
    await typeInto(searchInput!, "boiler");
    await act(async () => {
      daysSelect!.value = "7";
      daysSelect!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const filterForm = container.querySelector<HTMLFormElement>('form[role="search"]');
    expect(filterForm).not.toBeNull();
    await act(async () => {
      filterForm!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(pageCalls.some((c) => (c.filters?.[cid] as Record<string, unknown> | undefined)?.q === "boiler" && (c.filters?.[cid] as Record<string, unknown> | undefined)?.days === "7")).toBe(true);
    expect(text()).toContain("Boiler valve inspection");
    expect(text()).not.toContain("Air handler belt swap");

    // 2. Click declared row action ("Assign North") -> triggers `needs_confirm` and opens ConfirmActionSheet; confirming sends `confirmed: true`
    const assignBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Assign North"));
    expect(assignBtn).toBeDefined();
    await act(async () => {
      assignBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(actionCalls.some((a) => a.actionId === assignActionId && !a.confirmed)).toBe(true);
    expect(document.body.textContent ?? "").toContain("assign_work_order");

    const confirmBtn = [...document.body.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Assign");
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(actionCalls.some((a) => a.actionId === assignActionId && a.confirmed === true)).toBe(true);
  });

  test("shows the normal Connect / Sign in question when a scripted page's tool is not connected", async () => {
    const appId = "app_scrconn001" as AppId;
    const pageId = "pg_scrconn001" as PageId;
    const qid = "qry_scrconn001" as QueryId;
    const cid = "cmp_scrconn001" as ComponentId;

    const doc = createBlankApp({ id: appId, homePageId: pageId, name: "Needs Connection Page" });
    doc.connections = { ops_hub: { name: "Ops Hub", template: "ops_hub", why: "Used by this page." } };
    doc.queries[qid] = { kind: "script", pageId, automationId: "needs-conn", code: "export async function render() { return { title: 'x', blocks: [] }; }" };
    doc.components[cid] = { type: "blocks", title: "Needs Connection Page", query: qid };
    doc.pages[pageId]!.components.push(cid);

    let openedSlot: string | undefined;
    const api: AppPageApi = {
      page: async (): Promise<AppsPageResult> => ({
        appId,
        pageId,
        docHash: "hash_missing",
        fetchedAt: "2026-04-10T10:00:00.000Z",
        offline: false,
        sources: {
          [qid]: {
            queryId: qid,
            status: "error",
            errorKind: "not_signed_in",
            errorMessage: 'Connect "Ops Hub" to load this.',
            canRetry: true,
            canFixWithHelm: false,
          },
        },
        connections: [{ slot: "ops_hub", name: "Ops Hub", why: "Used by this page.", state: "missing", candidates: [] }],
        warnings: [],
      }),
      action: async () => { throw new Error("unused"); },
      autoPage: async () => { throw new Error("unused"); },
      promoteAutoPage: async () => { throw new Error("unused"); },
      recordHistory: async () => ({ items: [] }),
      recordComments: async () => ({ items: [] }),
      flagIssue: async () => ({ ok: true, issueId: "iss_1", queuedForHub: false }),
      bindSlot: async () => ({ slotBindings: {} }),
    };

    const { container } = await dom.mount(
      <AppPageView
        doc={canonicalAppDoc(doc)}
        api={api}
        cache={createAppPageCache()}
        onOpenConnections={(slot) => { openedSlot = slot; }}
      />,
    );
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const txt = container.textContent ?? "";
    expect(txt).toContain("Ops Hub");
    const connectBtn = [...container.querySelectorAll("button")].find((b) => /Connect|Sign in/i.test(b.textContent ?? ""));
    expect(connectBtn).toBeDefined();
    await act(async () => { connectBtn!.click(); });
    expect(openedSlot).toBe("ops_hub");
  });
});
