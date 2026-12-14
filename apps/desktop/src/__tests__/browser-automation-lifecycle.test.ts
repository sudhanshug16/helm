/**
 * Agent automation hygiene in Helm Desktop's BrowserManager: a timed-out / taken-over / stopped action is
 * cut loose (stuck page load stopped, tab detached from Playwright + CDP) instead of wedging the user's tab,
 * and agents can open (and close only their own) background tabs over the pod bridge.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { newId, type BrowserAction, type BrowserActionRequest, type BrowserActionResult, type ChromeExtMessage, type PodBrowserTab, type WebApp } from "@helm/protocol";
import { ExtensionHub, type HubSocket } from "../../../../packages/daemon/src/browser/extension-hub";
import { createLogger } from "../../../../packages/daemon/src/util/log";
import { PodBridge, type BridgeHost, type BridgeOpenTabInput, type BridgeSocket } from "../../electron/browser-core";
import { installMockElectron } from "./mock-electron";

installMockElectron();

type Manager = {
  runAction(request: BrowserActionRequest): Promise<BrowserActionResult>;
  setPaused(tabId: number, paused: boolean): void;
  stopAll(): void;
  openAgentTab(input: BridgeOpenTabInput): PodBrowserTab;
  closeAgentTab(tabId: number): void;
  list(): PodBrowserTab[];
  agentOpenedTabs: Set<number>;
  tabs: Map<number, FakeTab>;
};

let proto: object;
beforeAll(async () => {
  proto = (await import("../../electron/browser-manager")).BrowserManager.prototype;
});

/* ------------------------------------------------------------------------ */
/* Fakes                                                                      */
/* ------------------------------------------------------------------------ */

function fakeContents() {
  const contents = {
    loading: false,
    stops: 0,
    destroyed: false,
    throttling: [] as boolean[],
    debugger: {
      attached: false,
      detaches: 0,
      isAttached() { return this.attached; },
      attach() { this.attached = true; },
      detach() { this.attached = false; this.detaches++; },
      async sendCommand() { return {}; },
      on() {}, removeListener() {},
    },
    isDestroyed: () => contents.destroyed,
    isLoading: () => contents.loading,
    stop: () => { contents.stops++; contents.loading = false; },
    setBackgroundThrottling: (value: boolean) => { contents.throttling.push(value); },
    getURL: () => "https://app.slack.com/client/T1/C1",
    getTitle: () => "Slack",
  };
  return contents;
}
type FakeContents = ReturnType<typeof fakeContents>;

interface FakeTab {
  info: PodBrowserTab;
  view: { webContents: FakeContents; getVisible(): boolean };
  generation: number;
  meta: Record<string, unknown>;
  orphan?: Promise<void>;
}

function fakeTab(tabId: number, patch: Partial<PodBrowserTab> = {}): FakeTab {
  return {
    info: {
      tabId, url: `https://app.slack.com/client/${tabId}`, title: "Slack", pinned: false, active: false, loading: false,
      canGoBack: false, canGoForward: false, paused: false, agentActive: false, ...patch,
    },
    view: { webContents: fakeContents(), getVisible: () => false },
    generation: 0,
    meta: { zoomFactor: 1, audible: false, muted: false },
  };
}

/** Stands in for PlaywrightDesktopDriver: `hang()` makes the next action never settle until the tab is detached. */
class FakeDriver {
  readonly calls: string[] = [];
  /** Whether detaching unwinds a hung action (real Playwright: the page closes and pending calls reject). */
  detachUnwinds = true;
  private hung?: (error: Error) => void;
  next: (action: BrowserAction) => Promise<Partial<BrowserActionResult>> = async () => ({});

  runAction(tabId: number, action: BrowserAction): Promise<Partial<BrowserActionResult>> {
    this.calls.push(`run:${tabId}:${action.kind}`);
    return this.next(action);
  }
  hang(onStart?: () => void): void {
    this.next = () => {
      onStart?.();
      return new Promise((_, reject) => { this.hung = reject; });
    };
  }
  detachTab(tabId: number): void {
    this.calls.push(`detachTab:${tabId}`);
    if (this.detachUnwinds) this.hung?.(new Error("Target page, context or browser has been closed"));
  }
  async detachAll(): Promise<void> {
    this.calls.push("detachAll");
    if (this.detachUnwinds) this.hung?.(new Error("Target page, context or browser has been closed"));
  }
}

const SLACK: WebApp = { id: "slack", name: "Slack", url: "https://app.slack.com/client", order: 0, createdAt: new Date().toISOString() };

function harness(tabs: FakeTab[] = [fakeTab(7, { appId: "slack", active: true })]) {
  const driver = new FakeDriver();
  const routes: string[] = [];
  let nextId = 100;
  const self = Object.create(proto) as Manager & Record<string, unknown>;
  Object.assign(self, {
    tabs: new Map(tabs.map((tab) => [tab.info.tabId, tab])),
    agentOpenedTabs: new Set<number>(),
    driver,
    playwrightUnavailable: false,
    warnedPlaywrightFallback: false,
    webApps: [SLACK],
    changed: () => {},
    emitAppRoute: (appId: string, tabId?: number) => routes.push(`app:${appId}:${tabId}`),
    revealBrowserTab: (tabId: number) => routes.push(`browser:${tabId}`),
    // Mirrors BrowserManager.openTab's reuse rule: an appId without newTab reuses the app's tab.
    openTab: (input: { url?: string; appId?: string; newTab?: boolean; activate?: boolean }) => {
      if (input.appId && !input.newTab) {
        const existing = [...self.tabs.values()].find((tab) => tab.info.appId === input.appId);
        if (existing) return { tab: { ...existing.info }, tabs: self.list() };
      }
      const tab = fakeTab(nextId++, { url: input.url ?? SLACK.url, ...(input.appId && { appId: input.appId }), active: input.activate !== false });
      self.tabs.set(tab.info.tabId, tab);
      routes.push(`open:${tab.info.tabId}:activate=${input.activate}`);
      return { tab: { ...tab.info }, tabs: self.list() };
    },
    closeTab: (tabId: number) => {
      self.tabs.delete(tabId);
      self.agentOpenedTabs.delete(tabId);
      routes.push(`close:${tabId}`);
      return { tabs: self.list() };
    },
  });
  const request = (action: BrowserAction, timeoutMs = 150, tabId = 7): BrowserActionRequest =>
    ({ id: newId("browserAction"), tabId, action, timeoutMs });
  const tab = (tabId = 7) => self.tabs.get(tabId)!;
  return { self, driver, routes, request, tab };
}

/* ------------------------------------------------------------------------ */
/* runAction recovery                                                         */
/* ------------------------------------------------------------------------ */

describe("BrowserManager.runAction recovery", () => {
  test("a timed-out reload stops the stuck page load and detaches the tab from Playwright and CDP", async () => {
    const h = harness();
    const contents = h.tab().view.webContents;
    h.driver.hang(() => { contents.loading = true; contents.debugger.attached = true; });
    const result = await h.self.runAction(h.request({ kind: "reload" }));
    expect(result).toMatchObject({ ok: false, error: "Browser action timed out" });
    expect(contents.stops).toBe(1);
    expect(contents.isLoading()).toBe(false);
    expect(h.driver.calls).toEqual(["run:7:reload", "detachTab:7"]);
    expect(contents.debugger.attached).toBe(false);
    expect(h.tab().info.agentActive).toBe(false);
    expect(contents.throttling).toEqual([false, true]);
  });

  test("a timed-out non-navigation action detaches but leaves page loading alone", async () => {
    const h = harness();
    const contents = h.tab().view.webContents;
    h.driver.hang(() => { contents.loading = true; });
    const result = await h.self.runAction(h.request({ kind: "click", ref: "e1" }));
    expect(result).toMatchObject({ ok: false, error: "Browser action timed out" });
    expect(contents.stops).toBe(0);
    expect(h.driver.calls).toContain("detachTab:7");
  });

  test("Playwright's own navigation timeout also stops the load", async () => {
    const h = harness();
    const contents = h.tab().view.webContents;
    h.driver.next = async () => { contents.loading = true; throw new Error("Timeout 140ms exceeded."); };
    const result = await h.self.runAction(h.request({ kind: "navigate", url: "https://app.slack.com/client/T1/C2" }));
    expect(result).toMatchObject({ ok: false, error: "Timeout 140ms exceeded." });
    expect(contents.stops).toBe(1);
    expect(h.driver.calls).toContain("detachTab:7");
  });

  test("ordinary failures (stale ref) neither stop loads nor detach", async () => {
    const h = harness();
    const contents = h.tab().view.webContents;
    contents.loading = true;
    h.driver.next = async () => { throw new Error("Unknown ref. Take a fresh ARIA snapshot."); };
    const result = await h.self.runAction(h.request({ kind: "click", ref: "e9" }));
    expect(result).toMatchObject({ ok: false, error: "Unknown ref. Take a fresh ARIA snapshot." });
    expect(contents.stops).toBe(0);
    expect(h.driver.calls).toEqual(["run:7:click"]);
  });

  test("a new action never overlaps an orphaned one: it waits for the cut-off work to unwind", async () => {
    const h = harness();
    h.driver.detachUnwinds = false;
    let release!: (error: Error) => void;
    h.driver.next = () => new Promise((_, reject) => { release = reject; });
    expect(await h.self.runAction(h.request({ kind: "reload" }))).toMatchObject({ ok: false, error: "Browser action timed out" });
    expect(h.tab().orphan).toBeDefined();
    expect(h.tab().info.agentActive).toBe(false);

    // The orphan unwinds shortly after: the next action runs.
    h.driver.next = async () => ({ ariaSnapshot: "- main" });
    setTimeout(() => release(new Error("closed")), 50);
    const ok = await h.self.runAction(h.request({ kind: "snapshot_aria", interestingOnly: true }, 5_000));
    expect(ok).toMatchObject({ ok: true, ariaSnapshot: "- main" });
    expect(h.tab().orphan).toBeUndefined();
  });

  test("a wedged orphan makes the next action fail fast instead of piling onto the tab", async () => {
    const h = harness();
    h.driver.detachUnwinds = false;
    h.driver.next = () => new Promise(() => {});
    await h.self.runAction(h.request({ kind: "reload" }));
    h.driver.next = async () => ({});
    const started = Date.now();
    const result = await h.self.runAction(h.request({ kind: "snapshot_aria", interestingOnly: true }, 10_000));
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("still unwinding") });
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(h.driver.calls.filter((call) => call.startsWith("run:"))).toEqual(["run:7:reload"]);
    expect(h.tab().info.agentActive).toBe(false);
  });

  test("concurrent actions on one tab are refused", async () => {
    const h = harness();
    let finish!: () => void;
    h.driver.next = () => new Promise((resolve) => { finish = () => resolve({}); });
    const first = h.self.runAction(h.request({ kind: "click", ref: "e1" }, 5_000));
    expect(await h.self.runAction(h.request({ kind: "click", ref: "e2" }, 5_000))).toMatchObject({ ok: false, error: "Another agent action is active on this tab" });
    finish();
    expect(await first).toMatchObject({ ok: true });
  });
});

/* ------------------------------------------------------------------------ */
/* Take Over / Stop all                                                        */
/* ------------------------------------------------------------------------ */

describe("BrowserManager Take Over and Stop all", () => {
  test("Take Over aborts the running action at once, stops its stuck load and detaches the tab", async () => {
    const h = harness();
    const contents = h.tab().view.webContents;
    h.driver.detachUnwinds = false;
    h.driver.hang(() => { contents.loading = true; contents.debugger.attached = true; });
    const started = Date.now();
    const running = h.self.runAction(h.request({ kind: "reload" }, 10_000));
    await new Promise((r) => setTimeout(r, 20));
    h.self.setPaused(7, true);
    const result = await running;
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(result).toMatchObject({ ok: false, error: "Human takeover is active on this tab" });
    expect(h.tab().info.paused).toBe(true);
    expect(contents.stops).toBe(1);
    expect(contents.debugger.attached).toBe(false);
    expect(h.driver.calls).toContain("detachTab:7");
    expect(h.tab().info.agentActive).toBe(false);
  });

  test("Take Over with nothing running still detaches the tab immediately", () => {
    const h = harness();
    h.tab().view.webContents.debugger.attached = true;
    const generation = h.tab().generation;
    h.self.setPaused(7, true);
    expect(h.tab().generation).toBe(generation + 1);
    expect(h.driver.calls).toEqual(["detachTab:7"]);
    expect(h.tab().view.webContents.debugger.attached).toBe(false);
    // Resuming does not re-attach anything.
    h.self.setPaused(7, false);
    expect(h.driver.calls).toEqual(["detachTab:7"]);
  });

  test("Stop all aborts every action, bumps every generation and detaches everything", async () => {
    const h = harness([fakeTab(7, { appId: "slack" }), fakeTab(8)]);
    h.tab(8).view.webContents.debugger.attached = true;
    h.driver.hang();
    const running = h.self.runAction(h.request({ kind: "click", ref: "e1" }, 10_000));
    await new Promise((r) => setTimeout(r, 20));
    h.self.stopAll();
    expect(await running).toMatchObject({ ok: false, error: "Emergency stop: agent actions were cancelled" });
    expect(h.tab(7).generation).toBe(1);
    expect(h.tab(8).generation).toBe(1);
    expect(h.driver.calls).toContain("detachAll");
    expect(h.tab(8).view.webContents.debugger.attached).toBe(false);
  });
});

/* ------------------------------------------------------------------------ */
/* Agent-opened tabs                                                           */
/* ------------------------------------------------------------------------ */

describe("BrowserManager agent-opened tabs", () => {
  test("opens a Web App sub-tab in the background by default and records it", () => {
    const h = harness();
    const tab = h.self.openAgentTab({ appId: "slack", newTab: true, activate: false });
    expect(tab).toMatchObject({ tabId: 100, appId: "slack", active: false });
    expect(h.routes).toEqual(["open:100:activate=false"]);
    expect([...h.self.agentOpenedTabs]).toEqual([100]);
    // The owner's Slack tab is untouched.
    expect(h.tab(7).info.active).toBe(true);
  });

  test("activate: true reveals it; reusing the owner's app tab never makes it agent-owned", () => {
    const h = harness();
    expect(h.self.openAgentTab({ url: "https://example.com/", activate: true }).tabId).toBe(100);
    expect(h.routes).toContain("browser:100");
    expect(h.self.openAgentTab({ appId: "slack", activate: false }).tabId).toBe(7);
    expect([...h.self.agentOpenedTabs]).toEqual([100]);
    expect(() => h.self.openAgentTab({ appId: "nope", newTab: true, activate: false })).toThrow("Unknown Web App: nope");
    expect(() => h.self.openAgentTab({ activate: false })).toThrow("Pass a url or an appId");
  });

  test("closes only agent-opened tabs", () => {
    const h = harness();
    const { tabId } = h.self.openAgentTab({ appId: "slack", newTab: true, activate: false });
    expect(() => h.self.closeAgentTab(7)).toThrow("Only agent-opened tabs can be closed via user-chrome");
    expect(h.self.tabs.has(7)).toBe(true);
    expect(() => h.self.closeAgentTab(999)).toThrow("Tab 999 is not open");
    h.self.closeAgentTab(tabId);
    expect(h.self.tabs.has(tabId)).toBe(false);
    expect(h.self.agentOpenedTabs.size).toBe(0);
  });
});

/* ------------------------------------------------------------------------ */
/* PodBridge open_tab / close_tab, end to end with helmd's ExtensionHub        */
/* ------------------------------------------------------------------------ */

class FakeSocket implements BridgeSocket {
  readyState = 0;
  sent: ChromeExtMessage[] = [];
  onopen: BridgeSocket["onopen"] = null;
  onmessage: BridgeSocket["onmessage"] = null;
  onclose: BridgeSocket["onclose"] = null;
  onerror: BridgeSocket["onerror"] = null;
  constructor(readonly url: string) {}
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.({}); }
  drop(code = 1006) { this.readyState = 3; this.onclose?.({ code }); }
}

function connectBridge(hub: ExtensionHub, host: BridgeHost) {
  let client: FakeSocket | undefined;
  const bridge = new PodBridge({
    host, version: "1.0.0", setTimer: () => 0, clearTimer: () => {},
    createSocket: (url) => {
      const socket = new (class extends FakeSocket {
        override send(data: string) { super.send(data); queueMicrotask(() => hub.message(side, data)); }
      })(url);
      const side: HubSocket = {
        send: (data) => { queueMicrotask(() => socket.onmessage?.({ data })); },
        close: () => { queueMicrotask(() => socket.drop(1000)); },
      };
      hub.open(side);
      client = socket;
      return socket;
    },
  });
  bridge.connect("http://127.0.0.1:4242", "owner-token");
  client!.open();
  return { bridge, client: client! };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("PodBridge open_tab / close_tab", () => {
  test("hub → desktop: background Web App sub-tab, delegated at once; owner tabs cannot be closed", async () => {
    const hub = new ExtensionHub({ podId: newId("pod"), tokens: () => ["owner-token"], logger: createLogger("silent"), keepaliveMs: 60_000 });
    const h = harness();
    const host: BridgeHost = {
      tabs: () => h.self.list(),
      runAction: (request) => h.self.runAction(request),
      setPaused: (tabId, paused) => h.self.setPaused(tabId, paused),
      stopAll: () => h.self.stopAll(),
      openTab: (input) => h.self.openAgentTab(input),
      closeTab: (tabId) => h.self.closeAgentTab(tabId),
    };
    const { bridge, client } = connectBridge(hub, host);
    await settle();
    expect(hub.desktopConnected).toBe(true);
    expect(hub.tabs().map((tab) => tab.tabId)).toEqual([7]);

    const opened = await hub.openTab({ appId: "slack", newTab: true });
    expect(opened).toMatchObject({ tabId: 100, delegated: true, active: false, paused: false });
    expect(h.routes).toEqual(["open:100:activate=false"]);
    expect(client.sent.find((m) => m.type === "open_tab_result")).toMatchObject({ ok: true, tab: { tabId: 100 } });
    expect(hub.tabs().map((tab) => tab.tabId).sort()).toEqual([100, 7]);
    // Agents can drive it right away.
    h.driver.next = async () => ({ ariaSnapshot: "- main" });
    expect(await hub.action({ tabId: 100, action: { kind: "snapshot_aria", interestingOnly: true }, timeoutMs: 1000 })).toMatchObject({ ok: true });

    await expect(hub.closeTab(7)).rejects.toThrow("Only agent-opened tabs can be closed via user-chrome");
    expect(h.self.tabs.has(7)).toBe(true);
    expect(await hub.closeTab(100)).toEqual({ ok: true, tabId: 100 });
    expect(h.self.tabs.has(100)).toBe(false);
    await settle();
    expect(hub.tabs().map((tab) => tab.tabId)).toEqual([7]);

    await expect(hub.openTab({ appId: "nope", newTab: true })).rejects.toThrow("Unknown Web App: nope");
    bridge.disconnect();
    hub.shutdown();
  });

  test("a host without openTab / closeTab refuses; tabs the owner withdrew stay withdrawn", async () => {
    const hub = new ExtensionHub({ podId: newId("pod"), tokens: () => ["owner-token"], logger: createLogger("silent"), keepaliveMs: 60_000 });
    const tabs: PodBrowserTab[] = [fakeTab(1, { appId: "slack" }).info];
    const legacy: BridgeHost = { tabs: () => tabs, runAction: async (r) => ({ requestId: r.id, ok: true }), setPaused() {}, stopAll() {} };
    const { bridge } = connectBridge(hub, legacy);
    await settle();
    await expect(hub.openTab({ url: "https://example.com" })).rejects.toThrow("cannot open tabs");
    await expect(hub.closeTab(1)).rejects.toThrow("cannot close tabs");
    bridge.disconnect();
    hub.shutdown();

    const hub2 = new ExtensionHub({ podId: newId("pod"), tokens: () => ["owner-token"], logger: createLogger("silent"), keepaliveMs: 60_000 });
    const reusing: BridgeHost = { ...legacy, openTab: () => tabs[0]! };
    const second = connectBridge(hub2, reusing);
    await settle();
    await second.bridge.handle(JSON.stringify({ type: "revoke_tab", tabId: 1 }));
    await expect(hub2.openTab({ appId: "slack" })).rejects.toThrow("tab 1 is not delegated to Helm");
    second.bridge.disconnect();
    hub2.shutdown();
  });

  test("the hub only asks Helm Desktop sessions to open tabs", async () => {
    const hub = new ExtensionHub({ podId: newId("pod"), tokens: () => ["owner-token"], logger: createLogger("silent"), keepaliveMs: 60_000 });
    await expect(hub.openTab({ url: "https://example.com" })).rejects.toMatchObject({ code: "no_session" });
    const sent: string[] = [];
    const chrome: HubSocket = { send: (data) => { sent.push(data); }, close: () => {} };
    hub.open(chrome);
    hub.message(chrome, JSON.stringify({ type: "hello", protocolVersion: 1, extensionVersion: "1", browser: "chrome", token: "owner-token" }));
    hub.message(chrome, JSON.stringify({ type: "delegate_tab", tab: { tabId: 3, windowId: 1, url: "https://a.example/", title: "A", active: true, delegated: true } }));
    expect(hub.connected).toBe(true);
    expect(hub.desktopConnected).toBe(false);
    await expect(hub.openTab({ url: "https://example.com" })).rejects.toMatchObject({ code: "no_session" });
    await expect(hub.closeTab(3)).rejects.toThrow("Only tabs agents opened in Helm Desktop");
    expect(sent.map((data) => JSON.parse(data).type)).toEqual(["auth_ok"]);
    hub.shutdown();
  });
});
