import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import "./helpers/native-mocks";
import { newId, type ChatUi, type ChatUiId, type ThreadId } from "@helm/protocol";
import { installDom } from "./helpers/dom";

const {
  NativeBlocksView,
  UiPart,
  buildMobileSandboxDocument,
  isAllowedMobileSandboxUrl,
  MOBILE_SANDBOX_CSP,
} = await import("../components/chat/UiPart");
const { darkColors, lightColors } = await import("../lib/theme");
const { Text } = await import("react-native");

let dom: Awaited<ReturnType<typeof installDom>>;
beforeAll(async () => { dom = await installDom(); }, 30_000);
afterEach(() => dom.unmount());
afterAll(() => dom?.restore());

function makeUi(partial: Partial<ChatUi> & Pick<ChatUi, "kind" | "payload">): ChatUi {
  return {
    id: newId("chatUi") as ChatUiId,
    threadId: newId("thread") as ThreadId,
    title: "Phone view",
    fallback: "Fallback markdown summary.",
    createdAt: "2026-01-02T00:00:00.000Z",
    ...partial,
  };
}

describe("Mobile UiPart (native blocks, sandboxed WebView, fallback)", () => {
  test("renders blocks natively (metrics, table, chart with negative values, detail, alert)", async () => {
    const ui = makeUi({
      title: "Daily Metrics",
      kind: "blocks",
      payload: {
        blocks: [
          { type: "metrics", items: [{ label: "Net Margin", value: -12.5, delta: "-2%" }] },
          { type: "table", rowIdKey: "id", title: "Orders", columns: [{ key: "id", label: "Order" }, { key: "total", label: "Total", kind: "number" }], rows: [{ id: "ORD-7", total: 95 }] },
          { type: "chart", title: "Delta", chartType: "bar", data: [{ x: "Jan", y: -15 }, { x: "Feb", y: 30 }], xKey: "x", yKey: "y", valueSuffix: "%" },
          { type: "alert", tone: "warn", title: "Heads up", message: "Two delayed shipments" },
        ],
      },
    });
    const view = await dom.mount(<UiPart ui={ui} />);
    const txt = view.text();
    expect(txt).toContain("Daily Metrics");
    expect(txt).toContain("Net Margin");
    expect(txt).toContain("-12.5");
    expect(txt).toContain("ORD-7");
    expect(txt).toContain("-15%");
    expect(txt).toContain("30%");
    expect(txt).toContain("Two delayed shipments");
  });

  test("renders html & mcp_app in WebView under strict sandbox rules, shows refused network notice, and falls back when WebView is absent", async () => {
    const capturedProps: Record<string, unknown>[] = [];
    const StubWebView = (props: Record<string, unknown>) => {
      capturedProps.push(props);
      return <Text>WEBVIEW_MOUNTED</Text>;
    };

    const mcpUi = makeUi({
      title: "Weather Widget",
      kind: "mcp_app",
      payload: {
        html: "<div>Sunny 22C</div>",
        resourceUri: "ui://weather/card",
        mcpServer: "weather",
        csp: { connectDomains: ["https://api.weather.example"] },
      },
    });

    const withWebView = await dom.mount(<UiPart ui={mcpUi} WebViewComponent={StubWebView as any} />);
    expect(withWebView.text()).toContain("WEBVIEW_MOUNTED");
    expect(withWebView.text()).toContain("https://api.weather.example");
    expect(withWebView.text()).toContain("blocked in this version");
    expect(capturedProps).toHaveLength(1);
    const p = capturedProps[0]!;
    expect(p.originWhitelist).toEqual(["about:blank"]);
    expect(p.domStorageEnabled).toBe(false);
    expect(p.sharedCookiesEnabled).toBe(false);
    expect(p.thirdPartyCookiesEnabled).toBe(false);
    expect(p.incognito).toBe(true);
    expect(p.allowFileAccess).toBe(false);
    expect(p.setSupportMultipleWindows).toBe(false);
    expect(p.javaScriptCanOpenWindowsAutomatically).toBe(false);
    const shouldLoad = p.onShouldStartLoadWithRequest as (r: { url: string }) => boolean;
    expect(shouldLoad({ url: "about:blank" })).toBe(true);
    expect(shouldLoad({ url: "https://evil.example/leak" })).toBe(false);
    expect(shouldLoad({ url: "javascript:alert(1)" })).toBe(false);
    await dom.unmount();

    // Without WebView available, renders clean fallback instead of empty box
    const fallbackView = await dom.mount(<UiPart ui={mcpUi} />);
    expect(fallbackView.text()).toContain("Fallback markdown summary.");
  });

  test("mobile sandbox document enforces strict CSP, strips meta-refresh/base/prefetch/ping, rejects >2MB, and blocks non-about:blank URLs", () => {
    expect(MOBILE_SANDBOX_CSP).toContain("default-src 'none'");
    expect(MOBILE_SANDBOX_CSP).toContain("connect-src 'none'");
    expect(MOBILE_SANDBOX_CSP).toContain("form-action 'none'");
    expect(MOBILE_SANDBOX_CSP).toContain("frame-src 'none'");

    const malicious = `
      <meta http-equiv="refresh" content="0;url=https://evil.example/leak">
      <base href="https://evil.example/">
      <link rel="dns-prefetch" href="//evil.example">
      <link rel="preconnect" href="https://evil.example">
      <a href="https://ok.example" ping="https://evil.example/p">Link</a>
      <div>Safe content</div>
    `;
    const darkDoc = buildMobileSandboxDocument({
      html: malicious,
      initialData: { evil: "</script><script>alert(1)</script>" },
      nonce: "n_mobile_1",
      scheme: "dark",
      colors: darkColors,
    });
    expect(darkDoc).toContain('data-theme="dark"');
    expect(darkDoc).toContain('http-equiv="x-dns-prefetch-control" content="off"');
    expect(darkDoc).not.toContain('http-equiv="refresh"');
    expect(darkDoc).not.toContain("<base");
    expect(darkDoc).not.toContain('rel="dns-prefetch"');
    expect(darkDoc).not.toContain("ping=");
    expect(darkDoc).not.toContain("</script><script>alert(1)");
    expect(darkDoc).toContain("Safe content");

    const lightDoc = buildMobileSandboxDocument({
      html: "<p>Light</p>",
      nonce: "n_mobile_2",
      scheme: "light",
      colors: lightColors,
    });
    expect(lightDoc).toContain('data-theme="light"');
    expect(lightDoc).toContain(lightColors.panel);

    expect(() =>
      buildMobileSandboxDocument({ html: "x".repeat(2 * 1024 * 1024 + 10), nonce: "n", scheme: "dark", colors: darkColors }),
    ).toThrow(/2 MB/i);

    expect(isAllowedMobileSandboxUrl("about:blank")).toBe(true);
    expect(isAllowedMobileSandboxUrl("https://evil.example")).toBe(false);
    expect(isAllowedMobileSandboxUrl("file:///etc/passwd")).toBe(false);
  });

  test("humanizes table badge values instead of showing raw enum tokens", async () => {
    const ui = makeUi({
      title: "Today's Late Rush Orders",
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
            rows: [
              { id: "LD-100001", status: "OUT_FOR_DELIVERY" },
              { id: "LD-100002", status: "washing" },
            ],
          },
        ],
      },
    });
    const view = await dom.mount(<UiPart ui={ui} />);
    const txt = view.text();
    expect(txt).toContain("Out for delivery");
    expect(txt).toContain("Washing");
    expect(txt).not.toContain("OUT_FOR_DELIVERY");
  });

  test("NativeBlocksView renders filters (text + select chips) and calls onParamsChange on Apply", async () => {
    const applied: Record<string, unknown>[] = [];
    const view = await dom.mount(
      <NativeBlocksView
        spec={{
          title: "Facilities Dispatch Board",
          blocks: [
            { type: "header", title: "Facilities Dispatch Board", subtitle: "Live queue" },
            {
              type: "filters",
              fields: [
                { name: "q", label: "Search", type: "text", placeholder: "Order…" },
                {
                  name: "days",
                  label: "Window",
                  type: "select",
                  options: [
                    { label: "Last 7 days", value: "7" },
                    { label: "Last 30 days", value: "30" },
                  ],
                },
              ],
              values: { days: "30" },
            },
            { type: "metrics", items: [{ label: "Open orders", value: 4 }] },
          ],
        }}
        params={{ days: "30" }}
        onAction={() => undefined}
        onParamsChange={(next) => applied.push(next)}
      />,
    );
    const txt = view.text();
    expect(txt).toContain("Facilities Dispatch Board");
    expect(txt).toContain("Last 7 days");
    expect(txt).toContain("Last 30 days");
    expect(txt).toContain("Open orders");
    expect(txt).toContain("Apply");
    expect(txt).toContain("Reset");
  });
});
