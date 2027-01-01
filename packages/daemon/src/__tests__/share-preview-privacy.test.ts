import { describe, expect, test } from "bun:test";
import {
  canonicalAppDoc,
  createBlankApp,
  type ComponentId,
  type PageId,
  type QueryId,
} from "@helm/protocol";
import { buildSamplePageResult } from "../apps/sample-data";

describe("share preview privacy (synthetic sample data)", () => {
  test("buildSamplePageResult keeps real column structure with invented values only", () => {
    const doc = createBlankApp({
      homePageId: "pg_home0001" as PageId,
      name: "Orders Desk",
      description: "Daily laundry pickups",
    });
    const qOrders = "qry_orders01" as QueryId;
    const qCount = "qry_count01" as QueryId;
    doc.connections = {
      laundry: { name: "FreshFold Laundry", why: "Reads orders" },
    };
    doc.queries[qOrders] = {
      kind: "list",
      pageId: doc.homePageId,
      connection: "laundry",
      resource: "orders",
      pageSize: 20,
    };
    doc.queries[qCount] = {
      kind: "tool",
      pageId: doc.homePageId,
      connection: "laundry",
      tool: "records_aggregate",
      args: { resource: { const: "orders" }, metrics: { const: ["count"] } },
    };
    doc.components["cmp_stat0001" as ComponentId] = {
      type: "widget",
      kind: "stat",
      label: "Active orders",
      query: qCount,
      valueField: "count",
    };
    doc.components["cmp_flt00001" as ComponentId] = {
      type: "filters",
      fields: [
        {
          id: "itm_flt0001",
          key: "status",
          label: "Status",
          input: "select",
          options: [
            { label: "Washing", value: "washing" },
            { label: "Ready", value: "ready" },
          ],
        },
      ],
    };
    doc.components["cmp_tbl00001" as ComponentId] = {
      type: "table",
      title: "Today's orders",
      query: qOrders,
      rowIdField: "id",
      columns: [
        { id: "itm_c1", field: "order_number", label: "Order", format: "mono" },
        { id: "itm_c2", field: "customer_name", label: "Customer" },
        { id: "itm_c3", field: "status", label: "Status", format: "badge" },
        { id: "itm_c4", field: "total_cents", label: "Total", format: "number" },
      ],
    };
    doc.pages[doc.homePageId]!.components = [
      "cmp_stat0001" as ComponentId,
      "cmp_flt00001" as ComponentId,
      "cmp_tbl00001" as ComponentId,
    ];

    const sample = buildSamplePageResult(canonicalAppDoc(doc));
    expect(sample.offline).toBe(false);
    expect(sample.connections).toHaveLength(1);
    expect(sample.connections[0]!.state).toBe("matched");

    const rows = sample.sources[qOrders]?.rows ?? [];
    expect(rows.length).toBe(5);
    expect(rows[0]!.order_number).toBe("EX-1001");
    expect(rows[0]!.customer_name).toBe("Alex Rivera");
    expect(["washing", "ready"]).toContain(String(rows[0]!.status));
    expect(typeof rows[0]!.total_cents).toBe("number");

    const statRow = sample.sources[qCount]?.rows?.[0];
    expect(typeof statRow?.count).toBe("number");
  });

  test("AppLookService.sharePreview never calls apps.runtime.page", async () => {
    const { AppLookService } = await import("../apps/look");
    const doc = createBlankApp({
      homePageId: "pg_home0001" as PageId,
      name: "Private Orders",
    });
    let livePageCalled = false;
    const fakeApps = {
      store: { get: () => ({ doc }) },
      runtime: {
        page: async () => {
          livePageCalled = true;
          throw new Error("MUST NOT CALL LIVE RUNTIME PAGE FOR SHARE PREVIEW");
        },
      },
    } as never;

    const svc = new AppLookService({
      apps: fakeApps,
      dataDir: "/private/tmp",
      chromiumPath: null, // tests pure synthetic path without needing Chrome in CI
    });
    const res = await svc.sharePreview({ doc });
    expect(res).toBeNull();
    expect(livePageCalled).toBe(false);
  });
});
