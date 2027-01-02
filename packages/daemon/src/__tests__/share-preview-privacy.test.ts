import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import {
  canonicalAppDoc,
  createBlankApp,
  type ComponentId,
  type PageId,
  type QueryId,
} from "@helm/protocol";
import { AppLookService, buildSharePreviewPageResult } from "../apps/look";

describe("share preview privacy (synthetic sample data)", () => {
  test("buildSharePreviewPageResult keeps real column structure with invented values only", () => {
    const doc = createBlankApp({
      homePageId: "pg_home0001" as PageId,
      name: "Orders Desk",
      description: "Daily laundry pickups",
    });
    const qOrders = "qry_orders01" as QueryId;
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
    doc.pages[doc.homePageId]!.components = ["cmp_tbl00001" as ComponentId];

    const { pageResult } = buildSharePreviewPageResult(canonicalAppDoc(doc), doc.homePageId);
    expect(pageResult.offline).toBe(false);

    const rows = pageResult.sources[qOrders]?.rows ?? [];
    expect(rows.length).toBe(5);
    expect(rows[0]!.order_number).toBeDefined();
    expect(typeof rows[0]!.customer_name).toBe("string");
    expect(typeof rows[0]!.status).toBe("string");
    expect(typeof rows[0]!.total_cents).toBe("number");
  });

  test("AppLookService.sharePreview never calls apps.runtime.page", async () => {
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
      dataDir: tmpdir(),
      chromiumPath: null, // tests pure synthetic path without needing Chrome in CI
    });
    const res = await svc.sharePreview({ doc });
    expect(res).toBeNull();
    expect(livePageCalled).toBe(false);
  });
});
