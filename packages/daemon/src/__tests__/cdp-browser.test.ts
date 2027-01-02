import { afterEach, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import { BrowserAction, newId, WEB_APPS_SETTING_KEY, type WebApp, helmAgentTemplate } from "@helm/protocol";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { CdpBrowserPod, MAX_TABS, chromiumArgs, detectChromiumBinary, type CdpEvent, type CdpTransport } from "../browser/cdp-browser";
import { BrowserError } from "../browser/ardia-hub";
import { launchChromium } from "../browser/cdp-transport";
import { CLICK_POINT_BODY } from "../../../../apps/desktop/ardia-plugin/src/shared/action-scripts";
import { SNAPSHOT_SCRIPT } from "../../../../apps/desktop/ardia-plugin/src/shared/aria-snapshot";
import { WebAppsStore } from "../browser/web-apps";
import { cleanupDirs, OWNER_TOKEN, startDaemon, until, type TestDaemon } from "./helpers";

const HELM_ROLE = helmAgentTemplate();

class MockCdp implements CdpTransport {
  readonly calls: { method: string; params: Record<string, unknown>; sessionId?: string }[] = [];
  readonly targets = new Map<string, { currentIndex: number; entries: { id: number; url: string }[] }>();
  private nextTarget = 0;
  private listener?: (event: CdpEvent) => void;
  private closed?: () => void;

  async send<T>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    this.calls.push({ method, params, sessionId });
    const history = sessionId ? this.targets.get(sessionId.replace("session-", "")) : undefined;
    const reply = (value: unknown) => value as T;
    switch (method) {
      case "Browser.getVersion":
        return reply({ userAgent: "Mozilla/5.0 HeadlessChrome/152.0" });
      case "Target.getTargets":
        return reply({ targetInfos: [...this.targets.keys()].map((targetId) => ({ targetId })) });
      case "Target.createTarget": {
        const targetId = String(++this.nextTarget);
        this.targets.set(targetId, { currentIndex: 0, entries: [{ id: 0, url: "about:blank" }] });
        return reply({ targetId });
      }
      case "Target.attachToTarget":
        return reply({ sessionId: `session-${params.targetId}` });
      case "Target.closeTarget":
        return reply({ success: this.targets.delete(String(params.targetId)) });
      case "Page.navigate": {
        const id = history!.currentIndex + 1;
        history!.entries.splice(id, Infinity, { id, url: String(params.url) });
        history!.currentIndex = id;
        break;
      }
      case "Page.getNavigationHistory":
        return reply(structuredClone(history));
      case "Page.navigateToHistoryEntry":
        history!.currentIndex = history!.entries.findIndex(({ id }) => id === params.entryId);
        break;
      case "Runtime.evaluate": {
        const expression = String(params.expression);
        const value = expression.includes("const interactive") ? '- button "Continue" [ref=e1]'
          : expression.includes("const rect") ? { x: 20, y: 40 }
          : expression.includes("innerText.includes") ? expression.includes("Continue")
          : expression.includes("document.title") ? { title: "Example", icon: "https://example.com/icon.png" }
          : undefined;
        return reply({ result: { value } });
      }
      case "Page.getLayoutMetrics":
        return reply({
          contentSize: { width: 800, height: 1200 }, cssContentSize: { width: 800, height: 1200 },
          cssVisualViewport: { pageX: 0, pageY: 300, clientWidth: 800, clientHeight: 600, scale: 1, zoom: 1 },
        });
      case "Page.captureScreenshot":
        return reply({ data: "/9j/2Q==" });
    }
    return reply({});
  }

  onEvent(listener: (event: CdpEvent) => void) { this.listener = listener; }
  onClose(listener: () => void) { this.closed = listener; }
  async close() { this.closed?.(); }
  emit(method: string, params: Record<string, unknown> = {}, sessionId = "session-1") {
    this.listener?.({ method, params, sessionId: method.startsWith("Target.") ? undefined : sessionId });
  }
  commands(method: string) { return this.calls.filter((call) => call.method === method); }
}

const daemons: TestDaemon[] = [];
const browsers: CdpBrowserPod[] = [];

async function start(opts?: Parameters<typeof startDaemon>[0]) {
  const daemon = await startDaemon(opts);
  daemons.push(daemon);
  return daemon;
}

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const browser of browsers.splice(0)) await browser.stop();
  cleanupDirs();
});

function fixture() {
  const transport = new MockCdp();
  const browser = new CdpBrowserPod({
    profileDir: "/unused", headless: true, transport,
    webApps: { listApps: () => [{ id: "slack", name: "Slack", url: "https://example.com/slack", order: 0, createdAt: new Date().toISOString() }] },
  });
  browsers.push(browser);
  return { browser, transport };
}

test("Web Apps validate, sort, persist, and converge through synced settings", () => {
  let now = new Date("2026-12-01T00:00:00Z");
  const core = new HelmCore({ path: ":memory:", clock: () => now });
  const peer = new HelmCore({ path: ":memory:" });
  try {
    const store = new WebAppsStore(core);
    const { app } = store.upsertApp({ name: "Café Slack!", url: "https://example.com", icon: "☕", order: 2 });
    expect(app.id).toBe("cafe-slack");
    now = new Date("2026-12-02T00:00:00Z");
    expect(store.upsertApp({ name: "!!!", url: "http://localhost", order: 1 }).app.id).toMatch(/^app_/);
    store.upsertApp({ id: "other", name: "Other", url: "https://example.com", order: 2 });
    const updated = store.upsertApp({ id: app.id, name: "Slack", url: "https://example.com/new", icon: null, urlPatterns: ["^https://ops\\.example\\.com/"] }).app;
    expect(updated).toMatchObject({ order: 2, createdAt: app.createdAt, urlPatterns: ["^https://ops\\.example\\.com/"] });
    expect(updated.icon).toBeUndefined();
    expect(() => store.upsertApp({ name: "BadRegex", url: "https://example.com", urlPatterns: ["[unclosed"] })).toThrow("Invalid URL pattern regex");
    expect(store.upsertApp({ id: app.id, name: "Slack", url: "https://example.com/new", urlPatterns: null }).app.urlPatterns).toBeUndefined();
    expect(store.listApps().map(({ name }) => name)).toEqual(["!!!", "Slack", "Other"]);
    expect(() => store.upsertApp({ name: "Bad", url: "file:///tmp/no" })).toThrow("HTTP or HTTPS");
    expect(core.settings.get<WebApp[]>(WEB_APPS_SETTING_KEY, [])).toEqual(store.listApps());
    expect(peer.pullFrom(core).rejected).toEqual([]);
    expect(new WebAppsStore(peer).listApps()).toEqual(store.listApps());
    expect(store.deleteApp(app.id).ok).toBe(true);
    expect(store.deleteApp(app.id).ok).toBe(false);
  } finally {
    core.close();
    peer.close();
  }
});

test("Web Apps persist silentNotifications on create, preserve it when omitted, and update it when provided", () => {
  const core = new HelmCore({ path: ":memory:" });
  try {
    const store = new WebAppsStore(core);
    const plain = store.upsertApp({ name: "Gmail", url: "https://mail.google.com" }).app;
    expect(plain.silentNotifications).toBeUndefined();
    const slack = store.upsertApp({ name: "Slack", url: "https://app.slack.com", silentNotifications: true }).app;
    expect(slack.silentNotifications).toBe(true);
    // Updates that omit the field (e.g. toggling the status bar) keep the saved value.
    expect(store.upsertApp({ id: slack.id, name: "Slack", url: "https://app.slack.com", showInTray: true }).app)
      .toMatchObject({ silentNotifications: true, showInDock: true });
    expect(store.upsertApp({ id: slack.id, name: "Slack", url: "https://app.slack.com", silentNotifications: false }).app.silentNotifications).toBe(false);
    expect(store.upsertApp({ id: plain.id, name: "Gmail", url: "https://mail.google.com", silentNotifications: true }).app.silentNotifications).toBe(true);
    expect(store.listApps().find((app) => app.id === slack.id)?.silentNotifications).toBe(false);
    expect(core.settings.get<WebApp[]>(WEB_APPS_SETTING_KEY, []).find((app) => app.id === plain.id)?.silentNotifications).toBe(true);
  } finally {
    core.close();
  }
});

test("discovers executable overrides, builds persistent launch arguments, and applies a scrubbed UA", async () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-cdp-bin-"));
  try {
    const path = join(dir, "custom-chrome");
    writeFileSync(path, "#!/bin/sh\nexit 0\n");
    chmodSync(path, 0o700);
    expect(detectChromiumBinary({ HELM_CHROMIUM_PATH: path })).toBe(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const args = chromiumArgs("/persistent", true);
  expect(args).toContain("--user-data-dir=/persistent");
  expect(args).toContain("--remote-debugging-port=0");
  expect(args).toContain("--headless=new");
  expect(args).toContain("--disable-blink-features=AutomationControlled");
  expect(args).not.toContain("--enable-automation");
  expect(chromiumArgs("/persistent", false)).not.toContain("--headless=new");
  const { browser, transport } = fixture();
  expect(await browser.detect()).toMatchObject({ available: true, engine: "chromium" });
  await browser.openTab();
  for (const method of ["Network.setUserAgentOverride", "Emulation.setUserAgentOverride"]) {
    expect(transport.commands(method)[0]?.params).toEqual({ userAgent: "Mozilla/5.0 Chrome/152.0" });
  }
  expect(transport.commands("Page.addScriptToEvaluateOnNewDocument")[0]?.params.source).toContain("navigator, 'webdriver'");
});

test("Chromium is started without helmd's credentials", async () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-chromium-"));
  const binary = join(dir, "chromium");
  writeFileSync(binary, `#!/bin/sh\nenv > "${dir}/env"\n`);
  chmodSync(binary, 0o755);
  process.env.HELM_TEST_TOKEN = "secret-of-helmd";
  try {
    await expect(launchChromium(binary, join(dir, "profile"), true)).rejects.toThrow("exited before opening DevTools");
  } finally {
    delete process.env.HELM_TEST_TOKEN;
  }
  const env = readFileSync(join(dir, "env"), "utf8");
  expect(env).toContain("PATH=");
  expect(env).not.toContain("secret-of-helmd");
  rmSync(dir, { recursive: true, force: true });
});

test("agents' headless browser keeps the real keychain (no --use-mock-keychain), while mockKeychain adds it for pictures and tests", async () => {
  expect(chromiumArgs("/persistent", true)).not.toContain("--use-mock-keychain");
  expect(chromiumArgs("/persistent", true)).not.toContain("--password-store=basic");
  expect(chromiumArgs("/persistent", true, { mockKeychain: true })).toContain("--use-mock-keychain");
  expect(chromiumArgs("/persistent", true, { mockKeychain: true })).toContain("--password-store=basic");

  const dir = mkdtempSync(join(tmpdir(), "helm-agent-browser-args-"));
  try {
    const binary = join(dir, "chromium");
    const argsFile = join(dir, "argv.txt");
    writeFileSync(binary, `#!/bin/sh\nprintf '%s\n' "$@" > "${argsFile}"\n`);
    chmodSync(binary, 0o755);
    const pod = new CdpBrowserPod({
      profileDir: join(dir, "profile"),
      headless: true,
      env: { HELM_CHROMIUM_PATH: binary },
      webApps: { listApps: () => [] },
    });
    await expect(pod.openTab()).rejects.toThrow("exited before opening DevTools");
    const argv = readFileSync(argsFile, "utf8").split("\n");
    expect(argv).toContain("--headless=new");
    expect(argv).not.toContain("--use-mock-keychain");
    expect(argv).not.toContain("--password-store=basic");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("app tabs deduplicate concurrently, pin, navigate, and prune closed targets", async () => {
  const { browser, transport } = fixture();
  const [first, second] = await Promise.all([
    browser.openTab({ appId: "slack", activate: false }), browser.openTab({ appId: "slack" }),
  ]);
  const tabId = first.tab.tabId;
  expect(first.tab).toMatchObject({ appId: "slack", active: false, url: "https://example.com/slack" });
  expect(second.tab).toMatchObject({ tabId, active: true });
  expect(transport.commands("Target.createTarget")).toHaveLength(1);
  const other = await browser.openTab({ url: "example.net", pinned: true });
  expect(other.tabs.map((tab) => tab.tabId)).toEqual([other.tab.tabId, tabId]);
  expect((await browser.updateTab({ tabId: other.tab.tabId, pinned: false })).tabs[0]?.tabId).toBe(tabId);
  const go = async (action: BrowserAction) => {
    expect(await browser.action({ requestId: newId("browserAction"), tabId, action })).toMatchObject({ ok: true });
    return (await browser.listTabs()).find((tab) => tab.tabId === tabId);
  };
  expect(await go({ kind: "navigate", url: "https://example.org" })).toMatchObject({ url: "https://example.org/", canGoBack: true });
  expect(await go({ kind: "go_back" })).toMatchObject({ url: "https://example.com/slack", canGoForward: true });
  expect(await go({ kind: "go_forward" })).toMatchObject({ url: "https://example.org/", canGoForward: false });
  await go({ kind: "reload" });
  expect(transport.commands("Page.reload")).toHaveLength(1);
  for (const url of ["file:///tmp/no", "javascript:alert(1)", "data:text/plain,hi"]) {
    await expect(browser.openTab({ url })).rejects.toThrow("HTTP or HTTPS");
  }
  transport.targets.delete("2");
  expect(await browser.listTabs()).toHaveLength(1);
  expect(await browser.closeTab(tabId)).toEqual({ ok: true, tabs: [] });
  expect((await browser.openTab({ appId: "slack" })).tab.tabId).not.toBe(tabId);
});

test("CDP actions use refs, dispatch input, honor deadlines and Stop all, and report activity", async () => {
  const { browser, transport } = fixture();
  const { tab: { tabId } } = await browser.openTab({ url: "example.com" });
  const action = (input: Parameters<typeof BrowserAction.parse>[0], timeoutMs?: number) => browser.action({
    requestId: newId("browserAction"), tabId, action: BrowserAction.parse(input), timeoutMs,
  });
  expect(await action({ kind: "snapshot_aria" })).toMatchObject({
    ok: true, ariaSnapshot: '- button "Continue" [ref=e1]', url: "https://example.com/", title: "Example",
  });
  expect(await browser.listTabs()).toMatchObject([{ agentActive: false }]);
  for (const input of [
    { kind: "click", ref: "e1" }, { kind: "type", ref: "e1", text: "hello", submit: true },
    { kind: "press", key: "Control+a" }, { kind: "press", key: "Shift+A" }, { kind: "press", key: "Meta+c" },
    { kind: "scroll", direction: "up", amount: 100 }, { kind: "wait", text: "Continue" },
    { kind: "wait", ms: 50 }, { kind: "navigate", url: "https://example.net" },
    { kind: "go_back" }, { kind: "go_forward" }, { kind: "reload" },
  ]) {
    expect(await action(input)).toMatchObject({ ok: true });
  }
  expect(transport.commands("Input.dispatchMouseEvent").map(({ params }) => params.type)).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
  expect(transport.commands("Input.dispatchMouseEvent")[0]?.params).toMatchObject({ x: 20, y: 40, button: "none" });
  expect(transport.commands("Input.insertText")[0]?.params).toEqual({ text: "hello" });
  const keys = transport.commands("Input.dispatchKeyEvent").map(({ params }) => params);
  expect(keys).toContainEqual(expect.objectContaining({ type: "rawKeyDown", key: "a", modifiers: 2, windowsVirtualKeyCode: 65 }));
  expect(keys).toContainEqual(expect.objectContaining({ type: "keyDown", key: "A", code: "KeyA", text: "A", modifiers: 8 }));
  expect(keys).toContainEqual(expect.objectContaining({ type: "keyUp", key: "c", modifiers: 4 }));
  expect(await action({ kind: "screenshot", fullPage: true })).toMatchObject({
    ok: true, screenshot: { mimeType: "image/jpeg", base64: "/9j/2Q==" },
  });
  expect(transport.commands("Page.captureScreenshot")[0]?.params).toMatchObject({
    format: "jpeg", quality: 80, captureBeyondViewport: true, clip: { x: 0, y: 0, width: 800, height: 1200, scale: 1 },
  });
  const pending = action({ kind: "wait", ms: 50 });
  expect(await browser.listTabs()).toMatchObject([{ agentActive: true }]);
  expect(await action({ kind: "click", ref: "e1" })).toMatchObject({ ok: false, error: "Another agent action is active on this tab" });
  expect(await pending).toMatchObject({ ok: true });
  expect(await action({ kind: "wait", text: "Absent" }, 25)).toMatchObject({ ok: false, error: "Browser action timed out. It may have worked all the same: look at the page before you do it again." });
  const running = action({ kind: "wait", ms: 10_000 });
  await browser.stopAll("Emergency stop from Helm");
  expect(await running).toMatchObject({ ok: false, error: "Emergency stop from Helm" });
  expect(await browser.listTabs()).toEqual([]);
  expect(transport.targets.size).toBe(0);
  await expect(action({ kind: "click", ref: "e1" })).rejects.toMatchObject({ code: "no_tab" });
});

/** Holds back the first answer to `method` until `release`. */
function hold(transport: MockCdp, method: string) {
  const send = transport.send.bind(transport);
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  transport.send = async <T>(name: string, params?: Record<string, unknown>, sessionId?: string) => {
    const answer = await send<T>(name, params, sessionId);
    if (name === method) {
      reached.resolve();
      await gate.promise;
    }
    return answer;
  };
  return { reached: reached.promise, release: () => gate.resolve() };
}

for (const method of ["Browser.getVersion", "Target.createTarget", "Target.attachToTarget", "Page.enable"]) {
  test(`Stop all also ends a step whose tab is still opening (at ${method})`, async () => {
    const { browser, transport } = fixture();
    const gate = hold(transport, method);
    const step = browser.action({ requestId: newId("browserAction"), action: BrowserAction.parse({ kind: "navigate", url: "https://example.com" }) });
    const queued = browser.openTab({ url: "https://example.org" });
    const ended = Promise.allSettled([step, queued]);
    await gate.reached;
    await browser.stopAll("Emergency stop");
    gate.release();
    for (const result of await ended) expect(result).toMatchObject({ status: "rejected", reason: { code: "stopped", message: "Emergency stop" } });
    expect(await browser.listTabs()).toEqual([]);
    expect(transport.targets.size).toBe(0);
    expect(transport.commands("Page.navigate")).toEqual([]);
    // A step taken after the stop works again.
    expect((await browser.openTab({ url: "https://example.net" })).tab).toMatchObject({ url: "https://example.net/" });
  });
}

test("Stop all succeeds when a tab is already gone, and reports one that stays open", async () => {
  const { browser, transport } = fixture();
  await browser.openTab();
  await browser.openTab();
  const send = transport.send.bind(transport);
  transport.send = async <T>(method: string, params?: Record<string, unknown>, sessionId?: string) => {
    if (method === "Target.closeTarget" && !transport.targets.has(String(params?.targetId))) throw new Error("No target with given id found");
    return send<T>(method, params, sessionId);
  };
  transport.targets.delete("1");
  await browser.stopAll();
  expect(await browser.listTabs()).toEqual([]);
  expect(transport.targets.size).toBe(0);

  const { tab: { tabId } } = await browser.openTab();
  transport.send = async <T>(method: string, params?: Record<string, unknown>, sessionId?: string) =>
    method === "Target.closeTarget" ? { success: false } as T : send<T>(method, params, sessionId);
  await expect(browser.stopAll()).rejects.toThrow("1 browser tab did not close");
  await expect(browser.action({ requestId: newId("browserAction"), tabId, action: BrowserAction.parse({ kind: "reload" }) })).rejects.toMatchObject({ code: "no_tab" });
});

test("a step stopped while Chromium starts ends", async () => {
  const transport = new MockCdp();
  const gate = hold(transport, "Browser.getVersion");
  const t = await start({ cdpTransport: transport });
  const step = t.rpc("tools.call", { name: "helm_browser_action", arguments: { mode: "managed-pod", action: { kind: "snapshot_aria" } } });
  await gate.reached;
  await t.rpc("browser.stop_all", { reason: "Emergency stop" });
  gate.release();
  expect(await step).toMatchObject({ status: "error", error: expect.stringContaining("Emergency stop") });
});

test("a tab's address, title and loading state follow the page", async () => {
  const { browser, transport } = fixture();
  const { tab: { tabId } } = await browser.openTab({ url: "example.com" });
  const now = async () => (await browser.listTabs())[0];
  transport.emit("Page.frameNavigated", { frame: { id: "main", url: "https://example.com/" } });
  transport.emit("Page.frameStartedLoading", { frameId: "main" });
  expect(await now()).toMatchObject({ tabId, loading: true });
  transport.emit("Page.frameStoppedLoading", { frameId: "an iframe" });
  expect(await now()).toMatchObject({ loading: true });
  transport.emit("Page.frameStoppedLoading", { frameId: "main" });
  expect(await now()).toMatchObject({ loading: false });
  transport.emit("Target.targetInfoChanged", { targetInfo: { targetId: "1", title: "Renamed", url: "https://example.com/new" } });
  expect(await now()).toMatchObject({ title: "Renamed", url: "https://example.com/new" });
  transport.emit("Target.targetDestroyed", { targetId: "1" });
  expect(await now()).toBeUndefined();
});

test("daemon RPCs carry browser state to the owner only, and Stop all closes the pod's tabs", async () => {
  const transport = new MockCdp();
  const t = await start({ cdpTransport: transport, config: { host: "0.0.0.0", allowLoopbackNoAuth: false } });
  const auth = { authorization: `Bearer ${OWNER_TOKEN}` };
  const { app } = await t.rpc("browser.apps.upsert", { app: { name: "Admin", url: "https://example.org" } }, auth);
  expect(await t.rpc("browser.apps.list", {}, auth)).toEqual({ apps: [app] });
  expect(await t.rpc("browser.tabs.list", {}, auth)).toMatchObject({ available: true, running: false, tabs: [] });
  const { tab } = await t.daemon.cdpBrowser.openTab({ appId: app.id, pinned: true });
  expect(await t.rpc("browser.tabs.list", {}, auth)).toMatchObject({ running: true, tabs: [{ tabId: tab.tabId, appId: app.id, url: "https://example.org/", pinned: true }] });
  expect(await t.rpc("browser.status", {}, auth)).toMatchObject({ managed: { available: true, running: true } });

  const path = "/ws/events";
  const nonLoopback = Object.values(networkInterfaces()).flat().find((address) => address?.family === "IPv4" && !address.internal)?.address;
  const url = nonLoopback ? new URL(t.url) : undefined;
  if (url && nonLoopback) url.hostname = nonLoopback;
  expect((await fetch(`${url?.origin ?? t.url}${path}`)).status).toBe(401);
  expect((await fetch(`${t.url}${path}?token=wrong`)).status).toBe(401);
  expect((await fetch(`${t.url}${path}?token=${OWNER_TOKEN}`, { headers: { origin: "https://untrusted.example" } })).status).toBe(403);
  expect(await t.rpc("browser.stop_all", {}, auth)).toEqual({ ok: true });
  expect(await t.rpc("browser.tabs.list", {}, auth)).toMatchObject({ tabs: [] });
  expect(await t.rpc("browser.apps.delete", { id: app.id }, auth)).toEqual({ ok: true, apps: [] });
});

test("agent browser tools work for an Orchestrator and runtime supplies structured-tool guidance", async () => {
  let prompt = "";
  let offered: string[] = [];
  const t = await start({
    cdpTransport: new MockCdp(),
    script: (request) => {
      prompt = request.system ?? "";
      offered = request.tools.map(({ name }) => name);
      return { text: "Done" };
    },
  });
  const { role } = t.daemon.core.upsertRole({ role: HELM_ROLE });
  const { app } = await t.rpc("browser.apps.upsert", { app: { name: "Slack", url: "https://example.org" } });
  const call = (name: string, args: Record<string, unknown> = {}) => t.rpc("tools.call", { name, arguments: args, asRole: role.slug });
  const opened = await call("helm_browser_open", { appId: app.id });
  expect(opened).toMatchObject({ status: "ok", output: { tab: { appId: app.id } } });
  const { tabId } = opened.output.tab;
  expect(await call("helm_browser_tabs")).toMatchObject({ status: "ok", output: { apps: [app], tabs: [{ tabId }], ardiaTabs: [] } });
  expect(await call("helm_browser_action", { tabId, mode: "auto", action: { kind: "snapshot_aria" } })).toMatchObject({
    status: "ok", output: { via: "managed_playwright", ok: true, tabId },
  });
  // Nobody sees this browser, so nobody could take over or hand back: refused, and the tab stays usable.
  expect(await call("helm_browser_takeover", { tabId, reason: "Sign in" })).toMatchObject({ status: "error", error: expect.stringContaining("user-chrome") });
  expect(await call("helm_browser_action", { tabId, action: { kind: "click", ref: "e1" } })).toMatchObject({ status: "ok", output: { ok: true, tabId } });
  expect(await call("helm_browser_close", { tabId })).toMatchObject({ status: "ok", output: { ok: true, tabs: [] } });
  expect(t.daemon.tools.list().filter(({ name }) => /^helm_browser_.*(?:cookie|storage)/.test(name))).toEqual([]);
  const { runId } = await t.rpc("run.dispatch", { agent: role.slug, message: "Check Slack" });
  expect((await t.daemon.runtime.waitForRun(runId)).status).toBe("completed");
  expect(prompt).toContain("Prefer structured tools (registered MCP servers");
  expect(prompt).toContain("Never attempt to read cookies or credentials");
  expect(offered).toContain("helm_browser_action");
});

test("a step without a tab opens one in the pod's Chromium, found again by its id and not open to a takeover", async () => {
  const t = await start({ cdpTransport: new MockCdp() });
  const act = (step: Record<string, unknown>) => t.rpc("tools.call", { name: "helm_browser_action", arguments: { ...step, action: { kind: "snapshot_aria" } } });
  const { output: first } = await act({ mode: "managed-pod" });
  expect(first).toMatchObject({ via: "managed_playwright", engine: "chromium", ok: true });
  expect(await act({ mode: "auto", tabId: first.tabId })).toMatchObject({ status: "ok", output: { tabId: first.tabId, ok: true } });
  expect(await t.rpc("tools.call", { name: "helm_browser_takeover", arguments: { tabId: first.tabId, reason: "Sign in" } })).toMatchObject({ status: "error", error: expect.stringContaining("user-chrome") });
  await t.rpc("browser.stop_all", {});
  expect((await act({ mode: "auto", tabId: first.tabId })).status).toBe("error");
});

test("an unused browser closes after its idle time, but not under an action, and starts again when needed", async () => {
  const transport = new MockCdp();
  let closed = 0;
  transport.close = async () => { closed++; };
  const browser = new CdpBrowserPod({ profileDir: "/unused", headless: true, transport, idleMs: 40, webApps: { listApps: () => [] } });
  browsers.push(browser);
  const { tab: { tabId } } = await browser.openTab();
  await browser.action({ requestId: newId("browserAction"), tabId, action: BrowserAction.parse({ kind: "wait", ms: 120 }) });
  expect(closed).toBe(0);
  await until(() => closed === 1);
  expect(browser.running).toBe(false);
  expect(browser.hasTab(tabId)).toBe(false);
  await browser.openTab();
  expect(browser.running).toBe(true);
});

/** A Chromium that ran out of processes: it lists its tabs and makes new ones, but no page answers, until it is started again. */
function outOfProcesses(transport: MockCdp) {
  const state = { broken: true, restarts: 0 };
  const send = transport.send.bind(transport);
  transport.send = async <T>(method: string, params?: Record<string, unknown>, sessionId?: string) => {
    if (state.broken && sessionId) throw new BrowserError(`Browser command timed out: ${method}`, "timeout");
    return send<T>(method, params, sessionId);
  };
  transport.close = async () => {
    state.restarts++;
    state.broken = false;
    transport.targets.clear();
  };
  return state;
}

test("a Chromium in which even an empty page doesn't answer is started again, and the page opens in the new one", async () => {
  const { browser, transport } = fixture();
  const { tab: old } = await browser.openTab({ url: "https://example.com" });
  const chromium = outOfProcesses(transport);
  const { tab, tabs } = await browser.openTab({ url: "https://example.org" });
  expect([tab.url, tabs.length, chromium.restarts]).toEqual(["https://example.org/", 1, 1]);
  await expect(browser.action({ requestId: newId("browserAction"), tabId: old.tabId, action: BrowserAction.parse({ kind: "snapshot_aria" }) })).rejects.toMatchObject({ code: "no_tab" });
  // It is tried once again, not for ever.
  const again = outOfProcesses(transport);
  transport.close = async () => { again.restarts++; };
  await expect(browser.openTab({ url: "https://example.net" })).rejects.toThrow("timed out");
  expect(again.restarts).toBe(2);
});

test("after a step that took too long only a broken Chromium is started again, not one with a busy page", async () => {
  const { browser, transport } = fixture();
  const { tab: { tabId } } = await browser.openTab({ url: "https://example.com" });
  const step = () => browser.action({ requestId: newId("browserAction"), tabId, action: BrowserAction.parse({ kind: "snapshot_aria" }) });
  const send = transport.send.bind(transport);
  transport.send = async <T>(method: string, params?: Record<string, unknown>, sessionId?: string) => {
    if (sessionId === "session-1") throw new BrowserError(`Browser command timed out: ${method}`, "timeout");
    return send<T>(method, params, sessionId);
  };
  expect(await step()).toMatchObject({ ok: false, error: expect.stringContaining("timed out") });
  await until(() => transport.commands("Target.closeTarget").length === 1); // the empty page it tried
  expect([browser.hasTab(tabId), transport.targets.size]).toEqual([true, 1]);

  const chromium = outOfProcesses(transport);
  expect((await step()).ok).toBe(false);
  await until(() => chromium.restarts === 1);
  expect([browser.hasTab(tabId), browser.running]).toEqual([false, false]);
  expect((await browser.openTab()).tabs).toHaveLength(1);
});

test("a page that crashed is closed and says so", async () => {
  const { browser, transport } = fixture();
  const { tab: { tabId } } = await browser.openTab({ url: "https://example.com" });
  const step = browser.action({ requestId: newId("browserAction"), tabId, action: BrowserAction.parse({ kind: "wait", ms: 10_000 }) });
  transport.emit("Target.targetCrashed", { targetId: "1", status: "crashed", errorCode: 1 });
  expect(await step).toMatchObject({ ok: false, error: expect.stringContaining("The page crashed") });
  expect([browser.hasTab(tabId), transport.targets.size]).toEqual([false, 0]);
});

test("the tab that nobody used for longest closes when there are too many, but no pinned one and none at work", async () => {
  const { browser, transport } = fixture();
  const open = async (input = {}) => (await browser.openTab(input)).tab.tabId;
  const act = (tabId: number, kind: object) => browser.action({ requestId: newId("browserAction"), tabId, action: BrowserAction.parse(kind) });
  const pinned = await open({ pinned: true });
  const working = await open();
  const used = await open();
  const unused = await open();
  while (transport.targets.size < MAX_TABS) await open();
  await act(used, { kind: "snapshot_aria" });
  const step = act(working, { kind: "wait", ms: 200 });
  const opened = await open({ url: "https://example.com" });
  expect(transport.targets.size).toBe(MAX_TABS);
  expect([pinned, working, used, unused, opened].map((id) => browser.hasTab(id))).toEqual([true, true, true, false, true]);
  expect((await step).ok).toBe(true);
});

test("press with a ref focuses that element before dispatching the key", async () => {
  const { browser, transport } = fixture();
  const { tab: { tabId } } = await browser.openTab({ url: "example.com" });
  const result = await browser.action({ requestId: newId("browserAction"), tabId, action: BrowserAction.parse({ kind: "press", key: "Enter", ref: "e7" }) });
  expect(result).toMatchObject({ ok: true });
  const focusAt = transport.calls.findIndex(({ method, params }) => method === "Runtime.evaluate" && String(params.expression).includes("e7"));
  const keyAt = transport.calls.findIndex(({ method }) => method === "Input.dispatchKeyEvent");
  expect(focusAt).toBeGreaterThanOrEqual(0);
  expect(String(transport.calls[focusAt]!.params.expression)).toContain("el.focus()");
  expect(keyAt).toBeGreaterThan(focusAt);
  expect(transport.calls[keyAt]!.params).toMatchObject({ key: "Enter" });
});

test("select resolves the ref and sets the option in-page, without CDP mouse or key input", async () => {
  const { browser, transport } = fixture();
  const { tab: { tabId } } = await browser.openTab({ url: "example.com" });
  const result = await browser.action({ requestId: newId("browserAction"), tabId, action: BrowserAction.parse({ kind: "select", ref: "e3", value: "Canceled" }) });
  expect(result).toMatchObject({ ok: true });
  const evaluation = transport.calls.find(({ method, params }) => method === "Runtime.evaluate" && String(params.expression).includes("HTMLSelectElement"));
  expect(String(evaluation?.params.expression)).toContain('"e3"');
  expect(String(evaluation?.params.expression)).toContain('"Canceled"');
  expect(transport.commands("Input.dispatchMouseEvent")).toEqual([]);
  expect(transport.commands("Input.dispatchKeyEvent")).toEqual([]);
});

test("hover moves the mouse to the ref without pressing; dialog answers via Page.handleJavaScriptDialog", async () => {
  const { browser, transport } = fixture();
  const { tab: { tabId } } = await browser.openTab({ url: "example.com" });
  expect(await browser.action({ requestId: newId("browserAction"), tabId, action: BrowserAction.parse({ kind: "hover", ref: "e2" }) })).toMatchObject({ ok: true });
  const mouse = transport.commands("Input.dispatchMouseEvent");
  expect(mouse).toHaveLength(1);
  expect(mouse[0]!.params).toMatchObject({ type: "mouseMoved" });
  expect(await browser.action({ requestId: newId("browserAction"), tabId, action: BrowserAction.parse({ kind: "dialog", accept: false, promptText: "x" }) })).toMatchObject({ ok: true });
  expect(transport.commands("Page.handleJavaScriptDialog").map((call) => call.params)).toEqual([{ accept: false, promptText: "x" }]);
});

test("answering a dialog when none is open says so", async () => {
  const { browser, transport } = fixture();
  const { tab: { tabId } } = await browser.openTab({ url: "example.com" });
  const send = transport.send.bind(transport);
  transport.send = async <T>(method: string, params?: Record<string, unknown>, sessionId?: string) => {
    if (method === "Page.handleJavaScriptDialog") throw new Error("No dialog is showing");
    return send<T>(method, params, sessionId);
  };
  expect(await browser.action({ requestId: newId("browserAction"), tabId, action: BrowserAction.parse({ kind: "dialog", accept: true }) }))
    .toMatchObject({ ok: false, error: "No JavaScript dialog is open on this tab (No dialog is showing)" });
});

/* In-page scripts, run against a tiny fake DOM. */

type FakeRect = { left: number; top: number; width: number; height: number };
const domRect = ({ left, top, width, height }: FakeRect) => ({ left, top, width, height, right: left + width, bottom: top + height });

test("click point is clamped inside the viewport and off-screen elements are refused", () => {
  const point = (rect: FakeRect, vw = 1000, vh = 800) => {
    const el = { scrollIntoView() {}, getBoundingClientRect: () => domRect(rect) };
    return new Function("el", "innerWidth", "innerHeight", CLICK_POINT_BODY)(el, vw, vh) as { x: number; y: number };
  };
  expect(point({ left: 100, top: 100, width: 40, height: 20 })).toEqual({ x: 120, y: 110 });
  // Wider than the viewport on both sides: centre of the visible part.
  expect(point({ left: -500, top: 10, width: 2000, height: 20 })).toEqual({ x: 500, y: 20 });
  // Hanging off the bottom-right edge: still strictly inside.
  const edge = point({ left: 990, top: 795, width: 400, height: 400 });
  expect(edge.x).toBeLessThan(1000);
  expect(edge.y).toBeLessThan(800);
  expect(() => point({ left: 1200, top: 10, width: 50, height: 20 })).toThrow("outside the viewport");
  expect(() => point({ left: -300, top: 10, width: 100, height: 20 })).toThrow("outside the viewport");
  expect(() => point({ left: 10, top: 10, width: 0, height: 20 })).toThrow("not visible");
});

interface FakeNode {
  tagName: string;
  attrs?: Record<string, string>;
  rect?: FakeRect;
  style?: Record<string, string>;
  text?: string;
  children?: FakeNode[];
  options?: { value: string; text: string; selected?: boolean; disabled?: boolean }[];
}

function runSnapshot(tree: FakeNode[], origin = "https://shop.example") {
  const root = { tagName: "HTML" };
  const all: any[] = [];
  const build = (node: FakeNode, parent: any) => {
    const attrs = { ...node.attrs };
    const el: any = {
      tagName: node.tagName, parentElement: parent, innerText: node.text ?? "", labels: null,
      style: { position: "static", visibility: "visible", display: "block", opacity: "1", ...node.style },
      getBoundingClientRect: () => domRect(node.rect ?? { left: 10, top: 10, width: 100, height: 20 }),
      getAttribute: (name: string) => attrs[name] ?? null,
      hasAttribute: (name: string) => name in attrs,
      setAttribute: (name: string, value: string) => { attrs[name] = value; },
      removeAttribute: (name: string) => { delete attrs[name]; },
      matches: () => (node.tagName === "A" && "href" in attrs) || node.tagName === "BUTTON" || node.tagName === "SELECT",
      options: node.options?.map((o) => ({ value: o.value, label: o.text, textContent: o.text, selected: !!o.selected, disabled: !!o.disabled })),
      closest: (selector: string) => {
        expect(selector).toBe('[inert], [aria-hidden="true"], dialog:not([open])');
        for (let n = el; n && n !== root; n = n.parentElement) {
          if ("inert" in n.attrs || n.attrs["aria-hidden"] === "true" || (n.tagName === "DIALOG" && !("open" in n.attrs))) return n;
        }
        return null;
      },
      attrs,
    };
    if ("href" in attrs) el.href = new URL(attrs.href!, `${origin}/current`).href;
    all.push(el);
    for (const child of node.children ?? []) build(child, el);
  };
  for (const node of tree) build(node, root);
  const document = {
    documentElement: root,
    querySelectorAll: (selector: string) => (selector === "[data-helm-ref]" ? [] : all.filter((el) => el.matches() || el.innerText)),
  };
  const run = new Function("document", "getComputedStyle", "innerWidth", "innerHeight", "location", `return ${SNAPSHOT_SCRIPT};`);
  return run(document, (el: any) => el.style, 1000, 800, { origin }) as string;
}

test("ARIA snapshot drops inert, hidden, closed and off-screen fixed UI, and emits compact hrefs", () => {
  const snapshot = runSnapshot([
    { tagName: "A", attrs: { href: "/admin/orders/123?tab=items" }, text: "Order 123" },
    { tagName: "A", attrs: { href: "https://docs.other.example/guide" }, text: "Docs" },
    { tagName: "A", attrs: { href: "#" }, text: "Top" },
    { tagName: "A", attrs: { href: "javascript:void(0)" }, text: "Menu" },
    { tagName: "DIV", attrs: { inert: "" }, children: [{ tagName: "BUTTON", text: "Inert button" }] },
    { tagName: "DIV", attrs: { "aria-hidden": "true" }, children: [{ tagName: "BUTTON", text: "Hidden button" }] },
    { tagName: "DIALOG", children: [{ tagName: "BUTTON", text: "Closed dialog button" }] },
    { tagName: "DIALOG", attrs: { open: "" }, children: [{ tagName: "BUTTON", text: "Open dialog button" }] },
    {
      tagName: "NAV", style: { position: "fixed" }, rect: { left: -300, top: 0, width: 280, height: 800 },
      children: [{ tagName: "BUTTON", text: "Drawer button", rect: { left: -290, top: 10, width: 100, height: 20 } }],
    },
    { tagName: "BUTTON", text: "Transparent", style: { opacity: "0" } },
    { tagName: "BUTTON", text: "Below the fold", rect: { left: 10, top: 2400, width: 100, height: 20 } },
    { tagName: "BUTTON", text: "Wide table cell", rect: { left: 1600, top: 100, width: 100, height: 20 } },
  ]);
  const lines = snapshot.split("\n");
  expect(lines).toContain('- link "Order 123" [ref=e1] [href="/admin/orders/123?tab=items"]');
  expect(lines).toContain('- link "Docs" [ref=e2] [href="https://docs.other.example/guide"]');
  expect(lines).toContain('- link "Top" [ref=e3]');
  expect(lines).toContain('- link "Menu" [ref=e4]');
  expect(snapshot).toContain("Open dialog button");
  expect(snapshot).toContain("Below the fold");
  expect(snapshot).toContain("Wide table cell");
  for (const hidden of ["Inert button", "Hidden button", "Closed dialog button", "Drawer button", "Transparent"]) expect(snapshot).not.toContain(hidden);
});

test("ARIA snapshot lists a <select>'s current value and its enabled options, capped for long lists", () => {
  const statuses = ["Open", "Pickup Bag Scan", "In   Progress", "Delivered", "Canceled"];
  const snapshot = runSnapshot([
    {
      tagName: "SELECT", attrs: { "aria-label": "Status" }, text: "Choose… Open Pickup Bag Scan In Progress Delivered Canceled Archived",
      options: [
        { value: "", text: "Choose…", disabled: true },
        ...statuses.map((text) => ({ value: text.toLowerCase(), text, selected: text === "Pickup Bag Scan" })),
        { value: "archived", text: "Archived", disabled: true },
      ],
    },
    {
      tagName: "SELECT", attrs: { "aria-label": "Time zone" },
      options: Array.from({ length: 30 }, (_, i) => ({ value: `tz${i}`, text: `UTC+${i}`, selected: i === 0 })),
    },
    { tagName: "SELECT", attrs: { "aria-label": "Empty" }, options: [] },
  ]);
  const lines = snapshot.split("\n");
  expect(lines[0]).toBe('- combobox "Status" [ref=e1] [value="Pickup Bag Scan"] [options="Open, Pickup Bag Scan, In Progress, Delivered, Canceled"]');
  const shown = Array.from({ length: 20 }, (_, i) => `UTC+${i}`).join(", ");
  expect(lines[1]).toBe(`- combobox "Time zone" [ref=e2] [value="UTC+0"] [options=${JSON.stringify(`${shown}, … (+10 more)`)}]`);
  expect(lines[2]).toBe('- combobox "Empty" [ref=e3]');
  expect(snapshot).not.toContain("Archived");
});

test("the snapshot leaves out what was chosen in a card's or a code's dropdown", () => {
  const month = { tagName: "SELECT", attrs: { "aria-label": "Month", autocomplete: "billing cc-exp-month" }, options: [{ value: "1", text: "01" }, { value: "7", text: "07", selected: true }] };
  expect(runSnapshot([month])).toBe('- combobox "Month" [ref=e1] [options="01, 07"]');
});

test("ARIA snapshot caps a <select>'s options list at about 280 characters", () => {
  const long = Array.from({ length: 12 }, (_, i) => ({ value: `${i}`, text: `${"Very long option label ".repeat(2).trim()} ${i}` }));
  const line = runSnapshot([{ tagName: "SELECT", attrs: { "aria-label": "Long" }, options: long }]);
  const options = JSON.parse(line.match(/\[options=(".*")\]$/)![1]!) as string;
  expect(options.length).toBeLessThanOrEqual(300);
  expect(options).toMatch(/, … \(\+\d+ more\)$/);
  expect(options.startsWith("Very long option label Very long option label 0, ")).toBe(true);
});
