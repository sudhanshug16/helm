import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { newId, type ChatUi, type ChatUiId, type ThreadId } from "@helm/protocol";
import { AppUiRenderer } from "../components/AppUiRenderer";
import { UiActionConfirmModal, UiPart } from "../components/chat/UiPart";

const noop = () => {};

function baseUi(partial: Partial<ChatUi> & Pick<ChatUi, "kind" | "payload">): ChatUi {
  return {
    id: newId("chatUi") as ChatUiId,
    threadId: newId("thread") as ThreadId,
    title: "Test view",
    fallback: "Fallback summary with **key numbers**.",
    createdAt: "2026-01-02T10:00:00.000Z",
    ...partial,
  };
}

describe("UiPart (desktop)", () => {
  test("renders blocks, html sandbox, app snapshot + Refresh, mcp_app with refused network notice, and Expand/Keep as app controls", () => {
    const blocksUi = baseUi({
      title: "Metrics & Orders",
      kind: "blocks",
      payload: {
        blocks: [
          { type: "metrics", items: [{ label: "Net margin", value: -14.5, delta: "-3.2%" }] },
          { type: "table", rowIdKey: "id", columns: [{ key: "id", label: "Order" }], rows: [{ id: "ORD-1" }] },
        ],
      },
    });
    const bHtml = renderToStaticMarkup(<UiPart ui={blocksUi} />);
    expect(bHtml).toContain("Metrics &amp; Orders");
    expect(bHtml).toContain("Keep as app");
    expect(bHtml).toContain("Expand");
    expect(bHtml).toContain("ORD-1");
    expect(bHtml).toContain("-14.5");

    const htmlUi = baseUi({
      title: "Interactive Calculator",
      kind: "html",
      payload: { html: "<div>Calc</div>", height: 220 },
    });
    const hHtml = renderToStaticMarkup(<UiPart ui={htmlUi} />);
    expect(hHtml).toContain('sandbox="allow-scripts"');
    expect(hHtml).toContain('src="./app-sandbox.html"');
    expect(hHtml).not.toContain("allow-same-origin");

    const mcpUi = baseUi({
      title: "Forecast",
      kind: "mcp_app",
      payload: {
        html: "<div>22C</div>",
        resourceUri: "ui://weather/card",
        mcpServer: "weather",
        csp: { connectDomains: ["https://api.weather.example"], resourceDomains: ["https://cdn.weather.example"] },
      },
    });
    const mHtml = renderToStaticMarkup(<UiPart ui={mcpUi} />);
    expect(mHtml).toContain("From weather");
    expect(mHtml).toContain("data-mcp-network-refused");
    expect(mHtml).toContain("https://api.weather.example");
    expect(mHtml).toContain("https://cdn.weather.example");
    expect(mHtml).toContain("blocked in this version");

    const appUi = baseUi({
      title: "Orders board",
      kind: "app",
      payload: {
        app: { appId: "app_orders" as `app_${string}` },
        snapshotAt: "2026-01-02T10:00:00.000Z",
        snapshot: { data: { orders: [{ id: "o1", customer: "Maya", total: 84 }] } },
      },
    });
    const aHtml = renderToStaticMarkup(<UiPart ui={appUi} />);
    expect(aHtml).toContain("Showing what it was on 2 January");
    expect(aHtml).toContain("Refresh");
    expect(aHtml).toContain("Maya");
  });

  test("renders fallback cleanly when payload is missing or broken", () => {
    const broken = baseUi({ title: "Broken HTML", kind: "html", payload: {} });
    const html = renderToStaticMarkup(<UiPart ui={broken} />);
    expect(html).toContain("Something in this view broke");
    expect(html).toContain("key numbers");
  });

  test("UiActionConfirmModal renders Helm's own summary with action, server/tool, and exact values", () => {
    const html = renderToStaticMarkup(
      <UiActionConfirmModal
        summary={{
          action: "refund_order",
          server: "stripe",
          tool: "create_refund",
          description: "Issue a customer refund",
          arguments: { orderId: "ord_99", amountCents: 2500, reason: "requested_by_customer" },
          readOnly: false,
        }}
        onConfirm={noop}
        onCancel={noop}
      />,
    );
    expect(html).toContain("Confirm action");
    expect(html).toContain("refund_order");
    expect(html).toContain("stripe / create_refund");
    expect(html).toContain("ord_99");
    expect(html).toContain("2500");
    expect(html).toContain("requested_by_customer");
    expect(html).toContain('data-helm-confirm-action="confirm"');
  });
});

describe("AppUiRenderer difficult data cases", () => {
  test("handles empty, 1 row, 500 rows (paginated + filter), long words, dates, negative values, 1-point chart, and 30 categories", () => {
    const rows500 = Array.from({ length: 500 }, (_, i) => ({
      id: `row_${i + 1}`,
      name: i === 0 ? "supercalifragilisticexpialidocious_unbroken_identifier_token_1234567890" : `Account ${i + 1}`,
      balance: i % 2 === 0 ? (i + 1) * 12.5 : -(i + 1) * 7.25,
      date: "2026-01-15",
      status: i % 3 === 0 ? "active" : "overdue",
    }));
    const cats30 = Array.from({ length: 30 }, (_, i) => ({
      category: `Department ${i + 1} Operations`,
      delta: i % 3 === 0 ? -(i + 1) * 4 : (i + 1) * 6,
    }));

    const html = renderToStaticMarkup(
      <AppUiRenderer
        spec={{
          title: "Stress suite",
          blocks: [
            { type: "metrics", items: [] },
            { type: "table", rowIdKey: "id", title: "Empty table", columns: [{ key: "a", label: "A" }], rows: [] },
            { type: "table", rowIdKey: "id", title: "Single row", columns: [{ key: "a", label: "A" }], rows: [{ id: "1", a: "Only item" }] },
            {
              type: "table",
              rowIdKey: "id",
              title: "500 rows",
              columns: [
                { key: "name", label: "Name" },
                { key: "balance", label: "Balance", kind: "number" },
                { key: "date", label: "Date", kind: "date" },
                { key: "status", label: "Status", kind: "badge" },
              ],
              rows: rows500,
            },
            { type: "chart", title: "Single point", chartType: "line", data: [{ x: "Jan", y: -42 }], xKey: "x", yKey: "y", valueSuffix: "%" },
            { type: "chart", title: "30 categories", chartType: "bar", data: cats30, xKey: "category", yKey: "delta", valueSuffix: "%" },
          ],
        }}
        onAction={noop}
        onParamsChange={noop}
      />,
    );

    // Empty & single row
    expect(html).toContain("No metrics");
    expect(html).toContain("No rows");
    expect(html).toContain("Only item");
    expect(html).toContain("1 row");
    // 500 rows paginated client-side (only 20 rendered initially, not 500!)
    expect(html).toContain("500 rows");
    expect(html).toContain("1–20 of 500");
    expect(html).toContain("Page 1 of 25");
    expect(html).toContain('placeholder="Filter rows…"');
    expect(html).not.toContain("Account 250");
    // Date-only ISO formatted without bogus 12:00 AM
    expect(html).toContain("Jan 15, 2026");
    expect(html).not.toContain("12:00 AM");
    // 1-point chart rendered with circle + direct label
    expect(html).toContain("-42%");
    // 30 categories switched to horizontal bar chart with colorblind-safe positive + negative colors
    expect(html).toContain("30 categories");
    expect(html).toContain("Department 30 Operations");
    expect(html).toContain("var(--c-info)");
    expect(html).toContain("var(--c-warn)");
  });
});
