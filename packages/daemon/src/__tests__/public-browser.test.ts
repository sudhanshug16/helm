import { afterEach, expect, test } from "bun:test";
import { BrowserAction, newId } from "@helm/protocol";
import { CdpBrowserPod } from "../browser/cdp-browser";
import { connectCdp } from "../browser/cdp-transport";
import { checkInBlood, whyNotBlood, type PageFacts } from "../browser/public-page";
import { cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  cleanupDirs();
});

const GOOD: PageFacts = { loaded: true, status: 200, title: "News", text: 900, picture: true, media: false, challenge: false };
const TOKEN = "blood-token";

/** A browser that speaks CDP over a WebSocket and wants a token, like Blood Browser. `pages` says what it makes of an address. */
function startBrowser(pages: Record<string, Partial<PageFacts>> = {}, over: { password?: boolean } = {}) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const contexts = new Map<string, string>();
  let next = 0;
  const server = Bun.serve<{ urls: Map<string, string> }>({
    port: 0, hostname: "127.0.0.1",
    fetch(req, srv) {
      if (req.headers.get("authorization") !== `Bearer ${TOKEN}`) return new Response("a token is needed", { status: 401 });
      return srv.upgrade(req, { data: { urls: new Map() } }) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      message(ws, raw) {
        const { id, method, params = {}, sessionId } = JSON.parse(String(raw));
        calls.push({ method, params });
        const url = ws.data.urls.get(sessionId) ?? "about:blank";
        const answer = () => {
          switch (method) {
            case "Browser.getVersion": return { userAgent: "Blood" };
            case "Target.createBrowserContext": return { browserContextId: `context-${++next}` };
            case "Target.createTarget": { const targetId = `target-${++next}`; contexts.set(targetId, params.browserContextId); return { targetId }; }
            case "Target.attachToTarget": return { sessionId: `session-${params.targetId}` };
            case "Target.closeTarget": return { success: true };
            case "Target.getTargets": return { targetInfos: [...contexts.keys()].map((targetId) => ({ targetId })) };
            case "Page.navigate": ws.data.urls.set(sessionId, params.url); return pages[params.url]?.status === 0 ? { errorText: "net::ERR_FAILED" } : {};
            case "Page.getNavigationHistory": return { currentIndex: 0, entries: [{ id: 0, url }] };
            case "Page.getLayoutMetrics": return { cssContentSize: { width: 800, height: 600 }, contentSize: { width: 800, height: 600 }, cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600, scale: 1, zoom: 1 } };
            case "Page.captureScreenshot": return { data: "/9j/2Q==" };
            case "Runtime.evaluate": {
              const { expression } = params;
              const value = expression.includes("document.readyState") ? { ...GOOD, ...pages[url] }
                : expression.includes("=== 'password'") ? !!over.password
                : expression.includes("document.title") ? { title: pages[url]?.title ?? GOOD.title }
                : expression.includes("const interactive") ? "- main" : undefined;
              return { result: { value } };
            }
          }
          return {};
        };
        ws.send(JSON.stringify({ id, sessionId, result: answer() }));
      },
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `ws://127.0.0.1:${server.port}`, calls, contexts, commands: (method: string) => calls.filter((call) => call.method === method) };
}

function podWith(url: string, token = TOKEN) {
  const browser = new CdpBrowserPod({ profileDir: "/unused", headless: true, webApps: { listApps: () => [] }, blood: { url, token } });
  cleanups.push(() => browser.stop());
  return browser;
}

/** helmd with a Blood Browser and a Chromium, both fake. */
async function startWithBoth(blood: ReturnType<typeof startBrowser>, chromium = startBrowser()) {
  const t: TestDaemon = await startDaemon({
    cdpTransport: await connectCdp({ url: chromium.url, token: TOKEN }),
    env: { HELM_PUBLIC_BROWSER_URL: blood.url, HELM_PUBLIC_BROWSER_TOKEN: TOKEN },
  });
  cleanups.push(() => t.stop());
  const call = (name: string, args: Record<string, unknown>) => t.rpc("tools.call", { name, arguments: args });
  return { t, call, chromium };
}

test("the rule for leaving Blood Browser", () => {
  const why = (facts: Partial<PageFacts>) => whyNotBlood({ ...GOOD, ...facts });
  expect(why({})).toBeUndefined();
  expect(why({ status: 404 })).toBeUndefined(); // That is the site's answer, in any browser.
  expect(why({ status: 0 })).toBeUndefined();
  for (const status of [403, 429, 503]) expect(why({ status })).toContain(`HTTP ${status}`);
  expect(why({ title: "Just a moment..." })).toContain("human");
  expect(why({ challenge: true, text: 80 })).toContain("human");
  expect(why({ challenge: true, text: 5000 })).toBeUndefined(); // A form with a captcha in it.
  expect(why({ text: 0, picture: false })).toContain("blank");
  expect(why({ text: 0 })).toBeUndefined();
  expect(why({ media: true })).toContain("audio or video");
});

test("a page that fills in late is waited for, and one that never does counts as blank", async () => {
  const empty = { ...GOOD, text: 0, picture: false };
  const reads = [{ ...empty, loaded: false }, empty, GOOD];
  expect(await checkInBlood(async () => reads.shift()!)).toBeUndefined();
  expect(reads).toEqual([]);
  expect(await checkInBlood(async () => empty, 250)).toContain("blank");
  let tries = 0;
  expect(await checkInBlood(async () => { if (!tries++) throw new Error("Execution context was destroyed"); return GOOD; })).toBeUndefined();
});

test("Blood Browser needs its token, and is left running", async () => {
  const blood = startBrowser();
  await expect(podWith(blood.url, "wrong").openTab()).rejects.toThrow();
  const browser = podWith(blood.url);
  await browser.openTab({ url: "https://news.example" });
  await browser.stop();
  expect(blood.commands("Browser.close")).toEqual([]);
});

test("every tab in Blood Browser is a session of its own, which ends with the tab", async () => {
  const blood = startBrowser();
  const browser = podWith(blood.url);
  const one = await browser.openTab({ url: "https://news.example" });
  await browser.openTab({ url: "https://news.example" });
  expect(new Set(blood.contexts.values()).size).toBe(2);
  expect(blood.commands("Target.createBrowserContext").every(({ params }) => params.disposeOnDetach === true)).toBe(true);
  await browser.closeTab(one.tab.tabId);
  await browser.listTabs();
  expect(blood.commands("Target.disposeBrowserContext").map(({ params }) => params.browserContextId)).toEqual([[...blood.contexts.values()][0]!]);
});

test("nothing is typed into a password field in Blood Browser", async () => {
  const blood = startBrowser({}, { password: true });
  const browser = podWith(blood.url);
  const { tab: { tabId } } = await browser.openTab({ url: "https://shop.example/login" });
  for (const action of [{ kind: "type", ref: "e1", text: "hunter2" }, { kind: "press", key: "h" }]) {
    expect(await browser.action({ requestId: newId("browserAction"), tabId, action: BrowserAction.parse(action) })).toMatchObject({ ok: false, error: expect.stringContaining("password field") });
  }
  expect(blood.calls.filter(({ method }) => method.startsWith("Input."))).toEqual([]);
  // Also when the field is inside a web component, whose host has the focus as far as the page can see.
  const script = blood.commands("Runtime.evaluate").map(({ params }) => String(params.expression)).find((text) => text.includes("activeElement"))!;
  const focusOn = (activeElement: unknown) => new Function("document", `return ${script}`)({ activeElement });
  expect(focusOn({ shadowRoot: { activeElement: { type: "password" } } })).toBe(true);
  expect(focusOn({ type: "text" })).toBe(false);
  expect(focusOn(null)).toBe(false);
});

test("without a tabId, an action is for the page that was opened last, in whichever browser it is", async () => {
  const { call } = await startWithBoth(startBrowser());
  const act = async () => (await call("helm_browser_action", { action: { kind: "snapshot_aria" } })).output;
  const { tab } = (await call("helm_browser_open", { url: "https://news.example/" })).output;
  expect(await act()).toMatchObject({ engine: "blood", tabId: tab.tabId, url: "https://news.example/" });
  await call("helm_browser_open", { url: "https://shop.example/", mode: "managed-pod" });
  expect(await act()).toMatchObject({ engine: "chromium", url: "https://shop.example/" });
  await call("helm_browser_open", { url: "https://news.example/" });
  await call("helm_browser_close", { tabId: tab.tabId });
  await call("helm_browser_close", { tabId: tab.tabId + 1 });
  expect(await act()).toMatchObject({ engine: "chromium", url: "https://shop.example/" });
});

test("an address opens in Blood Browser, is acted on there, and says so", async () => {
  const blood = startBrowser();
  const { call, chromium } = await startWithBoth(blood);
  for (const mode of ["auto", "public"]) {
    const { output } = await call("helm_browser_open", { url: "https://news.example/", mode });
    expect(output).toMatchObject({ engine: "blood", tab: { url: "https://news.example/", title: "News" }, note: expect.stringContaining("never type a password") });
    const { tabId } = output.tab;
    expect((await call("helm_browser_action", { tabId, action: { kind: "screenshot" } })).output).toMatchObject({ ok: true, engine: "blood", screenshot: { base64: "/9j/2Q==" } });
    expect((await call("helm_browser_tabs", {})).output).toMatchObject({ tabs: [], publicTabs: [{ tabId }] });
    expect((await call("helm_browser_close", { tabId })).output).toMatchObject({ ok: true });
  }
  expect(chromium.commands("Target.createTarget")).toEqual([]);
  expect((await call("helm_browser_open", { url: "https://news.example/", mode: "managed-pod" })).output).toMatchObject({ engine: "chromium" });
});

test("what Blood Browser can't show opens in Chromium, as a new tab, and the agent is told why", async () => {
  const blood = startBrowser({
    "https://blocked.example/": { status: 403 }, "https://film.example/": { media: true }, "https://down.example/": { status: 0 },
  });
  const { call } = await startWithBoth(blood);
  for (const [url, why] of [["https://blocked.example/", "HTTP 403"], ["https://film.example/", "audio or video"], ["https://down.example/", "net::ERR_FAILED"]] as const) {
    const { output } = await call("helm_browser_open", { url });
    expect(output).toMatchObject({ engine: "chromium", tab: { url }, note: expect.stringContaining(why) });
  }
  expect((await call("helm_browser_tabs", {})).output.publicTabs).toEqual([]);
});

test("an open tab never changes browsers: the agent is told to open the page again", async () => {
  const { call, chromium } = await startWithBoth(startBrowser({ "https://blocked.example/": { status: 403 } }));
  const { output: { tab: { tabId } } } = await call("helm_browser_open", { url: "https://news.example/" });
  const { output } = await call("helm_browser_action", { tabId, action: { kind: "navigate", url: "https://blocked.example/" } });
  expect(output).toMatchObject({ engine: "blood", tabId, note: expect.stringMatching(/HTTP 403.*managed-pod/) });
  expect(chromium.commands("Target.createTarget")).toEqual([]);
});

test("Stop all while Blood Browser is still judging a page doesn't open it in Chromium", async () => {
  const blood = startBrowser({ "https://slow.example/": { text: 0, picture: false } });
  const { t, call, chromium } = await startWithBoth(blood);
  const opening = call("helm_browser_open", { url: "https://slow.example/" });
  await until(() => blood.calls.some(({ params }) => String(params.expression).includes("document.readyState")));
  await t.rpc("browser.stop_all", { reason: "Emergency stop" });
  expect(await opening).toMatchObject({ status: "error", error: expect.stringContaining("Emergency stop") });
  expect(chromium.commands("Target.createTarget")).toEqual([]);
});

test("without a Blood Browser, or when it is down, pages open in Chromium", async () => {
  const chromium = startBrowser();
  const t = await startDaemon({ cdpTransport: await connectCdp({ url: chromium.url, token: TOKEN }) });
  cleanups.push(() => t.stop());
  const open = async (mode: string) => (await t.rpc("tools.call", { name: "helm_browser_open", arguments: { url: "https://news.example/", mode } })).output;
  expect(await open("public")).toMatchObject({ engine: "chromium", note: expect.stringContaining("doesn't have it") });
  expect((await open("auto")).note).toBeUndefined();

  const { call } = await startWithBoth({ ...startBrowser(), url: "ws://127.0.0.1:1" });
  expect((await call("helm_browser_open", { url: "https://news.example/" })).output).toMatchObject({ engine: "chromium", note: expect.stringContaining("not in Blood Browser") });
});

test("both browser tools say never to type secrets into Blood Browser", async () => {
  const t = await startDaemon();
  cleanups.push(() => t.stop());
  for (const name of ["helm_browser_open", "helm_browser_action"]) {
    expect(t.daemon.tools.list().find((tool) => tool.name === name)!.description).toMatch(/NEVER type (a )?passwords?/);
  }
});
