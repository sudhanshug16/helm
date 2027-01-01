import "./helpers/local-storage";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  APP_SCHEMA_VERSION,
  canonicalAppDoc,
  type AppDoc,
  type AppId,
  type AppsPageResult,
  type ComponentId,
  type PageId,
  type QueryId,
} from "@helm/protocol";
import { act } from "react";
import { AppPageView } from "../views/apps/AppPageView";
import { formatFreshness } from "../views/apps/parts/format";
import { click, installDom, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";

storeHarness();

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

function makeOrdersDoc(): { doc: AppDoc; appId: AppId; pageId: PageId; queryId: QueryId } {
  const appId = "app_01ERRTEXTTEST001" as AppId;
  const pageId = "pg_err0001" as PageId;
  const queryId = "qry_err0001" as QueryId;
  const doc = canonicalAppDoc({
    schemaVersion: APP_SCHEMA_VERSION,
    id: appId,
    name: "Orders",
    revision: 1,
    homePageId: pageId,
    connections: { laundry: { name: "Suds & Fold", why: "Orders" } },
    pages: { [pageId]: { name: "Orders", components: ["cmp_tbl0001" as ComponentId] } },
    queries: {
      [queryId]: { pageId, kind: "tool", connection: "laundry", tool: "orders_list", args: {}, resultPath: "items" },
    },
    components: {
      ["cmp_tbl0001" as ComponentId]: {
        type: "table",
        title: "Active Orders",
        query: queryId,
        emptyText: "No orders",
        columns: [
          { id: "col_cust01", field: "customer", label: "Customer" },
          { id: "col_stat01", field: "status", label: "Status" },
        ],
      },
    },
  });
  return { doc, appId, pageId, queryId };
}

describe("Desktop app errors and stale-row display", () => {
  test("technical errors show plain English on screen and hide raw text behind Details", async () => {
    const { doc, appId, pageId, queryId } = makeOrdersDoc();

    for (const rawMsg of [
      "MCP HTTP 500 for tools/call",
      "SQLITE_BUSY: database is locked at /srv/laundry/db.ts:88",
      "Could not reach your company Hub right now (ECONNREFUSED: Unable to connect.)",
    ]) {
      await dom.cleanup();
      const pageData: AppsPageResult = {
        appId,
        pageId,
        docHash: "h1",
        fetchedAt: "2027-01-02T09:45:00.000Z",
        offline: false,
        sources: {
          [queryId]: {
            queryId,
            status: "error",
            errorKind: "broken",
            errorMessage: rawMsg,
            canRetry: true,
            canFixWithHelm: true,
            canTellOwner: true,
          },
        },
        connections: [{ slot: "laundry", name: "Suds & Fold", why: "Orders", state: "matched", boundConnectionId: "laundry", candidates: [] }],
        warnings: [],
      };
      const { container: el } = await dom.mount(<AppPageView doc={doc} pageId={pageId} initialData={pageData} />);
      const visible = el.textContent ?? "";
      expect(visible).not.toMatch(/MCP HTTP 500|tools\/call|SQLITE_BUSY|\/srv\/laundry|ECONNREFUSED/i);
      const detailsBtn = [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Details");
      expect(detailsBtn).toBeTruthy();

      // Clicking Details reveals the raw technical text
      await click(detailsBtn!);
      expect(el.querySelector("[data-error-details]")?.textContent).toContain(rawMsg);
    }
  });

  test("cached fallback with a broken or changed error keeps the old rows visible and shows the stale error strip with Details", async () => {
    const { doc, appId, pageId, queryId } = makeOrdersDoc();
    let fixCalled = false;
    const pageData: AppsPageResult = {
      appId,
      pageId,
      docHash: "h1",
      fetchedAt: "2027-01-02T09:45:00.000Z",
      offline: false,
      sources: {
        [queryId]: {
          queryId,
          status: "cached",
          cached: true,
          stale: true,
          fetchedAt: "2027-01-02T09:40:00.000Z",
          rows: [
            { id: "ord_1", customer: "Maya Lin", status: "washing" },
            { id: "ord_2", customer: "Samira Patel", status: "ready" },
          ],
          errorKind: "changed",
          errorMessage: 'The "Customer" field is no longer in the data from Suds & Fold.',
          errorDetails: "Missing fields: customer",
          canRetry: false,
          canFixWithHelm: true,
          canTellOwner: true,
        },
      },
      connections: [{ slot: "laundry", name: "Suds & Fold", why: "Orders", state: "matched", boundConnectionId: "laundry", candidates: [] }],
      warnings: [],
    };

    const { container: el } = await dom.mount(
      <AppPageView
        doc={doc}
        pageId={pageId}
        initialData={pageData}
        now={Date.parse("2027-01-02T09:45:00.000Z")}
        onAskHelmToFix={() => { fixCalled = true; }}
      />,
    );

    // Old rows stay visible
    expect(el.textContent).toContain("Maya Lin");
    expect(el.textContent).toContain("Samira Patel");

    // Stale strip is rendered above the table with the missing field name, saved time, and repair action
    const strip = el.querySelector("[data-stale-strip]");
    expect(strip).toBeTruthy();
    expect(strip?.textContent).toContain("Customer");
    const repairBtn = [...strip!.querySelectorAll("button")].find((b) =>
      /fix with helm|let the agent repair it/i.test(b.textContent ?? ""),
    );
    expect(repairBtn).toBeTruthy();
    await act(async () => repairBtn!.click());
    expect(fixCalled).toBe(true);
  });

  test("timestamps in the future do not claim 'just now'", () => {
    const now = Date.parse("2026-11-01T12:00:00.000Z");
    const future = "2026-11-01T15:00:00.000Z";
    expect(formatFreshness(future, now)).not.toBe("just now");
  });
});
