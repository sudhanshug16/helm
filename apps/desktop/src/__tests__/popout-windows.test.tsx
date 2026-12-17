import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PodBrowserTab } from "@helm/protocol";
import {
  POPOUT_SECTIONS, isBrowserPopoutTarget, isPopoutSection, isTargetPoppedOut, normalizePopoutKey, parsePopoutKey, popoutKeyForApp,
  popoutKeyForSection, popoutLabel, popoutSectionLabel, popoutTargetFromSearch, poppedOutAppIds, type PopoutKey,
} from "../lib/popout";
import { NavCommandDeduper } from "../lib/nav-history";
import { nativeViewportHidden } from "../components/NativeOverlay";
import type { DesktopAppRouteEvent, DesktopBrowserApi, DesktopOpenSectionTarget } from "../lib/desktop-bridge";
import { navTab, popoutView, useHelmStore, type HelmState } from "../store/useHelmStore";
import { installMockElectron, mockMenuPopups } from "./mock-electron";

const read = (rel: string) => readFileSync(join(import.meta.dir, "..", "..", rel), "utf8");

/* ------------------------------------------------------------------------ */
/* Shared model (src/lib/popout.ts)                                          */
/* ------------------------------------------------------------------------ */

describe("pop-out keys", () => {
  test("app and section keys round-trip; anything else is rejected", () => {
    expect(popoutKeyForApp("app_slack")).toBe("app:app_slack");
    expect(popoutKeyForSection("board")).toBe("section:board");
    expect(parsePopoutKey("app:app_slack")).toEqual({ kind: "app", appId: "app_slack", key: "app:app_slack" });
    expect(parsePopoutKey("section:browser")).toEqual({ kind: "section", section: "browser", key: "section:browser" });
    for (const bad of ["section:app", "section:", "app:", "app: ", "board", "", undefined, null]) expect(parsePopoutKey(bad)).toBeUndefined();
    for (const section of POPOUT_SECTIONS) expect(parsePopoutKey(popoutKeyForSection(section))?.key).toBe(`section:${section}`);
    expect(isPopoutSection("memory")).toBe(true);
    expect(isPopoutSection("app")).toBe(false);
  });

  test("normalize accepts canonical keys and bare legacy Web App ids, never a malformed prefixed key", () => {
    expect(normalizePopoutKey("section:memory")).toBe("section:memory");
    // The retired Inbox section is dropped from any saved pop-out list.
    expect(normalizePopoutKey("section:inbox")).toBeUndefined();
    expect(normalizePopoutKey("app:app_gmail")).toBe("app:app_gmail");
    expect(normalizePopoutKey("app_gmail")).toBe("app:app_gmail");
    expect(normalizePopoutKey("section:nope")).toBeUndefined();
    expect(normalizePopoutKey("app:")).toBeUndefined();
    expect(normalizePopoutKey("  ")).toBeUndefined();
    expect(normalizePopoutKey(undefined)).toBeUndefined();
  });

  test("the window's target comes from `?popout=`", () => {
    expect(popoutTargetFromSearch("?popout=app%3Aapp_slack")).toEqual({ kind: "app", appId: "app_slack", key: "app:app_slack" });
    expect(popoutTargetFromSearch("?x=1&popout=section:clips")?.key).toBe("section:clips");
    expect(popoutTargetFromSearch("")).toBeUndefined();
    expect(popoutTargetFromSearch("?popout=garbage")).toBeUndefined();
  });

  test("helpers: browser-bearing targets, app ids, membership and labels", () => {
    expect(isBrowserPopoutTarget(parsePopoutKey("app:a"))).toBe(true);
    expect(isBrowserPopoutTarget(parsePopoutKey("section:browser"))).toBe(true);
    expect(isBrowserPopoutTarget(parsePopoutKey("section:board"))).toBe(false);
    expect(isBrowserPopoutTarget(undefined)).toBe(false);
    const keys: PopoutKey[] = ["app:a", "section:board", "app:b", "section:browser"];
    expect(poppedOutAppIds(keys)).toEqual(["a", "b"]);
    expect(isTargetPoppedOut(keys, "section:board")).toBe(true);
    expect(isTargetPoppedOut(keys, "section:memory")).toBe(false);
    expect(popoutSectionLabel("agents")).toBe("Chat");
    expect(popoutLabel(parsePopoutKey("app:a")!, [{ id: "a", name: "Slack" }])).toBe("Slack");
    expect(popoutLabel(parsePopoutKey("app:zz")!, [])).toBe("zz");
    expect(popoutLabel(parsePopoutKey("section:memory")!, [])).toBe("Memory");
  });
});

/* ------------------------------------------------------------------------ */
/* BrowserManager: one manager, many shell windows (main process)            */
/* ------------------------------------------------------------------------ */

type Sent = { channel: string; payload: unknown };

let nextContentsId = 100;

/** A fake shell `BrowserWindow`: child views, events, sends and window state. */
function fakeWindow(name: string) {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const sent: Sent[] = [];
  const children: unknown[] = [];
  const state = { name, destroyed: false, focused: false, visible: true, minimized: false, shown: 0, focusCalls: 0, moveTopCalls: 0, closeCalls: 0 };
  const win = {
    state, sent, children,
    contentView: {
      addChildView: (view: unknown) => {
        const index = children.indexOf(view);
        if (index >= 0) children.splice(index, 1);
        children.push(view);
      },
      removeChildView: (view: unknown) => {
        const index = children.indexOf(view);
        if (index >= 0) children.splice(index, 1);
      },
    },
    webContents: {
      id: nextContentsId++,
      send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
      on: () => {}, removeListener: () => {}, isDestroyed: () => state.destroyed, isFocused: () => false, focus: () => {},
    },
    on: (event: string, fn: (...args: unknown[]) => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
    },
    removeListener: (event: string, fn: (...args: unknown[]) => void) => { listeners.get(event)?.delete(fn); },
    emit: (event: string, ...args: unknown[]) => { for (const fn of [...(listeners.get(event) ?? [])]) fn(...args); },
    isDestroyed: () => state.destroyed,
    isFocused: () => state.focused,
    isVisible: () => state.visible,
    isMinimized: () => state.minimized,
    restore: () => { state.minimized = false; },
    show: () => { state.shown++; },
    focus: () => { state.focusCalls++; },
    moveTop: () => { state.moveTopCalls++; },
    close: () => {
      state.closeCalls++;
      win.emit("close");
      state.destroyed = true;
      win.emit("closed");
    },
    destroy: () => { state.destroyed = true; win.emit("closed"); },
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 820 }),
    getContentSize: () => [1200, 820],
    setTitle: () => {},
  };
  return win;
}
type FakeWindow = ReturnType<typeof fakeWindow>;

function fakeTab(tabId: number, appId?: string) {
  let visible = false;
  let bounds: unknown;
  const moves: string[] = [];
  const sent: Sent[] = [];
  return {
    info: { tabId, url: `https://site${tabId}.example/`, title: "", active: false, ...(appId && { appId }) } as PodBrowserTab,
    meta: { zoomFactor: 1, audible: false, muted: false },
    moves,
    sent,
    view: {
      setVisible: (next: boolean) => { visible = next; },
      getVisible: () => visible,
      setBounds: (next: unknown) => { bounds = next; },
      getBounds: () => bounds,
      webContents: {
        isDestroyed: () => false, isFocused: () => false, focus: () => {}, close: () => {},
        send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
        navigationHistory: {
          canGoBack: () => true, canGoForward: () => false, goBack: () => moves.push("back"), goForward: () => moves.push("forward"),
        },
      },
    },
  };
}
type FakeTab = ReturnType<typeof fakeTab>;

type Manager = {
  popOutTarget(key: PopoutKey): { poppedOut: PopoutKey[] };
  dockTarget(key: PopoutKey): { poppedOut: PopoutKey[] };
  popOutApp(appId: string): { poppedOut: string[] };
  listPopouts(): PopoutKey[];
  popoutWindows(): unknown[];
  setBounds(bounds: Record<string, unknown>, sender?: unknown): void;
  handleHistoryCommand(direction: "back" | "forward", source: string, opts?: Record<string, unknown>): string;
  closeTab(tabId: number): unknown;
  pointSurfaces(): Array<{ tabId: number; poppedOut: boolean }>;
  visibleContents(): unknown;
  emitAppRoute(appId: string, tabId?: number, reveal?: boolean): void;
  revealBrowserTab(tabId: number): void;
  handleTabNotification(sender: unknown, raw: Record<string, unknown>): void;
  reassertPendingPopoutFocus(): boolean;
  hostWindowForWebContents(contents: unknown): unknown;
  focusSectionWindow(section: string): unknown;
  contextMenu(tab: unknown, params: Record<string, unknown>): void;
  visibleId?: number;
  popouts: Map<string, { visibleId?: number; window: FakeWindow; focus: { tabOwnsFocus: boolean } }>;
};

function managerHarness(proto: object, tabs: FakeTab[]) {
  const main = fakeWindow("main");
  const created: { key: string; title: string; win: FakeWindow }[] = [];
  const calls: string[] = [];
  const extensionMoves: [unknown, unknown][] = [];
  const overlaysFor = (label: string) => ({
    raise: () => calls.push(`${label}:raise`), hideAll: () => {}, dispose: () => calls.push(`${label}:overlays-dispose`),
    slotFor: () => undefined, prewarm: () => {}, update: () => {},
  });
  const tabMap = new Map(tabs.map((tab) => [tab.info.tabId, tab]));
  const self = Object.assign(Object.create(proto), {
    disposed: false,
    win: main,
    tabs: tabMap,
    popouts: new Map(),
    visibleId: undefined,
    webApps: [{ id: "app_slack", name: "Slack", url: "https://app.slack.com" }],
    opts: {
      createPopoutWindow: (request: { key: string; title: string }) => {
        const win = fakeWindow(request.key);
        created.push({ key: request.key, title: request.title, win });
        return win;
      },
    },
    focus: {
      releaseToShell: () => calls.push("main:releaseToShell"), focusTab: () => calls.push("main:focusTab"),
      focusShell: () => {}, claimForTab: () => calls.push("main:claimForTab"), tabFocused: () => {}, focusStolen: () => {},
    },
    overlays: overlaysFor("main"),
    createOverlays: () => overlaysFor("pop"),
    extensions: {
      moveTabToWindow: (contents: unknown, win: unknown) => extensionMoves.push([contents, win]),
      removeTab: () => {}, selectTab: () => {}, getContextMenuItems: () => [],
    },
    tray: { refreshAppMenu: (appId: string) => calls.push(`tray:${appId}`) },
    driver: { removeTab: () => {} },
    tabFocus: { forget: () => {} },
    agentOpenedTabs: new Set(),
    closedTabs: [],
    navDedupe: new NavCommandDeduper(),
    activate: (tabId: number) => calls.push(`activate:${tabId}`),
    syncTabFocus: () => {},
    syncTabFocusAfterActivation: () => {},
    sendTabOverlay: () => {},
    changed: () => {},
    emitTabMeta: () => {},
    list: () => [...tabMap.values()].map((tab) => tab.info),
  }) as Manager;
  const channels = (win: FakeWindow) => win.sent.map((item) => item.channel);
  return { self, main, created, calls, extensionMoves, tab: (id: number) => tabMap.get(id)!, channels };
}

describe("BrowserManager pop-out windows", () => {
  installMockElectron();
  let proto: object;
  beforeAll(async () => {
    proto = (await import("../../electron/browser-manager")).BrowserManager.prototype;
  });

  test("popping out a Web App moves ALL its tabs (hidden) into a new shell window and tells every window", () => {
    const h = managerHarness(proto, [fakeTab(1, "app_slack"), fakeTab(2, "app_slack"), fakeTab(3), fakeTab(4, "app_gmail")]);
    for (const id of [1, 2, 3, 4]) h.main.contentView.addChildView(h.tab(id).view);
    h.self.visibleId = 2; // Slack's sub-tab was on screen in the main window
    h.tab(2).view.setVisible(true);

    expect(h.self.popOutTarget("app:app_slack")).toEqual({ poppedOut: ["app:app_slack"] });
    expect(h.created.map((item) => [item.key, item.title])).toEqual([["app:app_slack", "Slack"]]);
    const pop = h.created[0]!.win;
    expect(pop.children).toEqual([h.tab(1).view, h.tab(2).view]);
    expect(h.main.children).toEqual([h.tab(3).view, h.tab(4).view]);
    // Hidden until the pop-out's own shell lays one out through `setBounds`.
    expect(h.tab(1).view.getVisible()).toBe(false);
    expect(h.tab(2).view.getVisible()).toBe(false);
    // The main window no longer shows a moved tab: its keyboard focus goes back to its shell.
    expect(h.self.visibleId).toBeUndefined();
    expect(h.calls).toContain("main:releaseToShell");
    expect(h.extensionMoves).toEqual([[h.tab(1).view.webContents, pop], [h.tab(2).view.webContents, pop]]);
    for (const win of [h.main, pop]) {
      expect(win.sent).toContainEqual({ channel: "helm-popouts-changed", payload: ["app:app_slack"] });
      expect(win.sent).toContainEqual({ channel: "helm-browser-app-popout", payload: ["app_slack"] });
    }
    expect(h.calls).toContain("tray:app_slack");

    // Already popped out: the same window comes to the front.
    expect(h.self.popOutApp("app_slack")).toEqual({ poppedOut: ["app_slack"] });
    expect(h.created).toHaveLength(1);
    expect(pop.state.shown).toBeGreaterThan(0);
    expect(h.self.popoutWindows()).toEqual([pop]);
  });

  test("each shell window lays out only the tabs it hosts", () => {
    const h = managerHarness(proto, [fakeTab(1, "app_slack"), fakeTab(2, "app_slack"), fakeTab(3)]);
    h.self.popOutTarget("app:app_slack");
    const pop = h.created[0]!.win;
    h.self.setBounds({ tabId: 3, x: 228, y: 0, width: 900, height: 700, visible: true });
    h.self.setBounds({ tabId: 2, x: 0, y: 40, width: 1200, height: 780, visible: true }, pop.webContents);
    expect(h.self.visibleId).toBe(3);
    expect(h.self.popouts.get("app:app_slack")!.visibleId).toBe(2);
    expect([1, 2, 3].map((id) => h.tab(id).view.getVisible())).toEqual([false, true, true]);
    // The main shell can neither show nor hide a popped-out tab...
    h.self.setBounds({ tabId: 1, x: 228, y: 0, width: 900, height: 700, visible: true });
    expect(h.tab(1).view.getVisible()).toBe(false);
    expect(h.tab(2).view.getVisible()).toBe(true);
    expect(h.self.visibleId).toBeUndefined();
    // ...and the pop-out hiding its stage leaves the main window alone.
    h.self.setBounds({ tabId: 3, x: 228, y: 0, width: 900, height: 700, visible: true });
    h.self.setBounds({ visible: false, x: 0, y: 0, width: 0, height: 0 }, pop.webContents);
    expect([2, 3].map((id) => h.tab(id).view.getVisible())).toEqual([false, true]);
    // Point & Ask sees each window's on-screen tab; dictation targets the focused window's.
    h.self.setBounds({ tabId: 1, x: 0, y: 40, width: 1200, height: 780, visible: true }, pop.webContents);
    expect(h.self.pointSurfaces().map((item) => [item.tabId, item.poppedOut])).toEqual([[1, true], [3, false]]);
    expect(h.self.visibleContents()).toBe(h.tab(3).view.webContents);
    pop.state.focused = true;
    expect(h.self.visibleContents()).toBe(h.tab(1).view.webContents);
  });

  test("routes, reveals and Back / Forward go to the window hosting the target", () => {
    const h = managerHarness(proto, [fakeTab(1, "app_slack"), fakeTab(5), fakeTab(6)]);
    h.self.popOutTarget("app:app_slack");
    h.self.popOutTarget("section:browser");
    const [slack, browser] = h.created.map((item) => item.win);
    expect(browser!.children).toEqual([h.tab(5).view, h.tab(6).view]);
    h.main.sent.length = 0;

    h.self.emitAppRoute("app_slack", 1);
    expect(slack!.sent.at(-1)).toEqual({ channel: "helm-browser-app-route", payload: { appId: "app_slack", tabId: 1 } });
    expect(slack!.state.shown).toBe(0); // a background route never raises the window
    h.self.emitAppRoute("app_slack", 1, true);
    expect(slack!.state.shown).toBe(1);

    h.self.revealBrowserTab(6);
    expect(browser!.sent.at(-1)).toEqual({ channel: "helm-browser-open-section", payload: { section: "browser", tabId: 6 } });
    expect(h.channels(h.main)).toEqual(["helm-browser-tabs-changed"]);

    // A pop-out's mouse Back steps its own on-screen page; it has no app stack.
    h.self.setBounds({ tabId: 6, x: 0, y: 80, width: 1200, height: 740, visible: true }, browser!.webContents);
    expect(h.self.handleHistoryCommand("back", "mouse", { scope: "auto", sender: browser!.webContents })).toBe("tab");
    expect(h.tab(6).moves).toEqual(["back"]);
    expect(h.self.handleHistoryCommand("forward", "keyboard", { scope: "app", sender: browser!.webContents })).toBe("none");
    expect(h.channels(h.main)).not.toContain("helm-nav-history");
  });

  test("closing a pop-out window moves its tabs back to the main window, hidden", () => {
    const h = managerHarness(proto, [fakeTab(1, "app_slack"), fakeTab(2, "app_slack"), fakeTab(3)]);
    h.self.popOutTarget("app:app_slack");
    const pop = h.created[0]!.win;
    h.self.setBounds({ tabId: 1, x: 0, y: 40, width: 1200, height: 780, visible: true }, pop.webContents);
    h.main.sent.length = 0;
    pop.close();
    expect(h.self.listPopouts()).toEqual([]);
    expect(pop.children).toEqual([]);
    expect(h.main.children).toEqual([h.tab(1).view, h.tab(2).view]);
    expect(h.tab(1).view.getVisible()).toBe(false);
    expect(h.calls).toContain("main:raise");
    expect(h.calls).toContain("pop:overlays-dispose");
    expect(h.main.sent).toContainEqual({ channel: "helm-popouts-changed", payload: [] });
    expect(h.main.sent).toContainEqual({ channel: "helm-browser-app-popout", payload: [] });
    expect(h.extensionMoves.at(-1)).toEqual([h.tab(2).view.webContents, h.main]);
  });

  test("docking closes the window and shows the target in the main window", () => {
    const h = managerHarness(proto, [fakeTab(1, "app_slack"), fakeTab(2, "app_slack")]);
    h.self.popOutTarget("app:app_slack");
    const pop = h.created[0]!.win;
    h.self.setBounds({ tabId: 2, x: 0, y: 40, width: 1200, height: 780, visible: true }, pop.webContents);
    h.main.sent.length = 0;
    expect(h.self.dockTarget("app:app_slack")).toEqual({ poppedOut: [] });
    expect(pop.state.closeCalls).toBe(1);
    expect(h.main.state.shown).toBe(1);
    expect(h.calls).toContain("activate:2");
    expect(h.main.sent.at(-1)).toEqual({ channel: "helm-browser-app-route", payload: { appId: "app_slack", tabId: 2 } });

    h.self.popOutTarget("section:board");
    const board = h.created[1]!.win;
    expect(board.children).toEqual([]);
    expect(h.self.listPopouts()).toEqual(["section:board"]);
    h.self.dockTarget("section:board");
    expect(board.state.destroyed).toBe(true);
    expect(h.main.sent.at(-1)).toEqual({ channel: "helm-browser-open-section", payload: { section: "board" } });
    expect(h.self.listPopouts()).toEqual([]);
  });

  test("a popped-out Web App closes with its last tab; a popped-out Browser keeps its window", () => {
    const h = managerHarness(proto, [fakeTab(1, "app_slack"), fakeTab(2, "app_slack"), fakeTab(5)]);
    h.self.popOutTarget("app:app_slack");
    h.self.popOutTarget("section:browser");
    const [slack, browser] = h.created.map((item) => item.win);
    h.self.closeTab(2);
    expect(slack!.state.closeCalls).toBe(0);
    expect(slack!.children).toEqual([h.tab(1).view]);
    h.self.closeTab(1);
    expect(slack!.state.closeCalls).toBe(1);
    h.self.closeTab(5);
    expect(browser!.state.closeCalls).toBe(0);
    expect(h.self.listPopouts()).toEqual(["section:browser"]);
  });

  test("routing a link to a docked Web App or Browser from a popped-out window brings the unfocused main window to the front", () => {
    const h = managerHarness(proto, [fakeTab(1, "app_slack"), fakeTab(2, "app_admin"), fakeTab(5)]);
    h.self.popOutTarget("app:app_slack");
    const slack = h.created[0]!.win;
    slack.state.focused = true;
    h.main.state.focused = false;
    h.main.state.shown = 0;

    // Clicking an Admin link in popped-out Slack routes to Admin in the main window and brings main to the front.
    h.self.emitAppRoute("app_admin", 2, true);
    expect(h.main.state.shown).toBe(1);
    expect(h.main.state.focusCalls).toBe(1);
    expect(h.calls).toContain("main:claimForTab");
    expect(h.main.sent.at(-1)).toEqual({ channel: "helm-browser-app-route", payload: { appId: "app_admin", tabId: 2 } });

    // Already focused: no redundant show / focus steal.
    h.main.state.focused = true;
    h.self.emitAppRoute("app_admin", 2, true);
    expect(h.main.state.shown).toBe(1);

    // Clicking a regular web link in popped-out Slack opens in the docked Browser and brings main to the front.
    h.main.state.focused = false;
    h.self.revealBrowserTab(5);
    expect(h.main.state.shown).toBe(2);
    expect(h.main.state.focusCalls).toBe(2);
    expect(h.main.sent.at(-1)).toEqual({ channel: "helm-browser-open-section", payload: { section: "browser", tabId: 5 } });
  });

  test("contextMenu appends MenuItem separators and Inspect without throwing Invalid item", () => {
    const h = managerHarness(proto, [fakeTab(1, "app_slack")]);
    const tab = h.tab(1);
    Object.assign(tab.view.webContents, { isLoading: () => false, inspectElement: () => {}, print: () => {} });
    mockMenuPopups.length = 0;
    expect(() => h.self.contextMenu(tab, { linkURL: "", mediaType: "none", srcURL: "", isEditable: false, selectionText: "", x: 10, y: 20 })).not.toThrow();
    expect(mockMenuPopups).toHaveLength(1);
    expect(mockMenuPopups[0]!.template.some((item) => item.label === "Inspect")).toBe(true);
    expect(mockMenuPopups[0]!.template.some((item) => item.type === "separator")).toBe(true);
  });

  test("clicking a Slack notification while Slack is popped out focuses the Slack pop-out (not Helm) and resists macOS main activation", () => {
    const h = managerHarness(proto, [fakeTab(1, "app_slack"), fakeTab(2, "app_slack")]);
    h.self.popOutTarget("app:app_slack");
    const slackWin = h.created[0]!.win;
    h.self.setBounds({ tabId: 2, x: 0, y: 40, width: 1200, height: 780, visible: true }, slackWin.webContents);
    let capturedClick: (() => void) | undefined;
    Object.assign(h.self, {
      apiBadgeApps: new Set<string>(),
      appBadges: new Map(),
      icons: { peek: () => ({ image: {}, dataUrl: "data:image/png;base64," }), resolve: async () => undefined },
      showDesktopNotification: (opts: { onClick?: () => void }) => { capturedClick = opts.onClick; },
      updateAppBadge: () => {},
    });
    h.main.state.shown = 0;
    h.main.state.focusCalls = 0;
    slackWin.state.shown = 0;
    slackWin.state.focusCalls = 0;
    slackWin.state.moveTopCalls = 0;

    h.self.handleTabNotification(h.tab(2).view.webContents, {
      id: "n_slack_1",
      title: "Alice in #ops",
      body: "Deploy done",
      pageUrl: "https://app.slack.com/client/T1/C1",
    });
    expect(capturedClick).toBeDefined();
    capturedClick!();

    // The Slack pop-out window (never Helm's main window) is promoted and focused, and tab focus is claimed.
    expect(h.main.state.shown).toBe(0);
    expect(h.main.state.focusCalls).toBe(0);
    expect(slackWin.state.shown).toBe(1);
    expect(slackWin.state.focusCalls).toBe(1);
    expect(slackWin.state.moveTopCalls).toBeGreaterThanOrEqual(2);
    expect(h.self.popouts.get("app:app_slack")!.focus.tabOwnsFocus).toBe(true);
    expect(h.tab(2).sent).toContainEqual({ channel: "helm-tab-notification-click", payload: "n_slack_1" });
    expect(slackWin.sent.at(-1)).toEqual({ channel: "helm-browser-app-route", payload: { appId: "app_slack", tabId: 2 } });

    // If macOS app activation immediately tries to raise mainWindow, the pending pop-out focus re-promotes Slack.
    expect(h.self.reassertPendingPopoutFocus()).toBe(true);
    expect(slackWin.state.focusCalls).toBe(2);

    // Permission sheets and section helpers resolve directly to the popped-out window.
    expect(h.self.hostWindowForWebContents(h.tab(2).view.webContents)).toBe(slackWin);
    h.self.popOutTarget("section:agents");
    const chatWin = h.created[1]!.win;
    expect(h.self.focusSectionWindow("agents")).toBe(chatWin);
    expect(chatWin.state.focusCalls).toBe(1);
  });

  test("clicking a notification for a regular Browser tab reveals Browser on its host window", () => {
    const h = managerHarness(proto, [fakeTab(5)]);
    let capturedClick: (() => void) | undefined;
    Object.assign(h.self, {
      apiBadgeApps: new Set<string>(),
      appBadges: new Map(),
      icons: { peek: () => ({ image: {}, dataUrl: "data:image/png;base64," }), resolve: async () => undefined },
      showDesktopNotification: (opts: { onClick?: () => void }) => { capturedClick = opts.onClick; },
      updateAppBadge: () => {},
    });
    h.self.handleTabNotification(h.tab(5).view.webContents, {
      id: "n_web_1",
      title: "Build passed",
      body: "CI is green",
      pageUrl: "https://ci.example.com/",
    });
    capturedClick!();
    expect(h.main.state.focusCalls).toBe(1);
    expect(h.main.sent).toContainEqual({ channel: "helm-browser-open-section", payload: { section: "browser", tabId: 5 } });
  });

  test("activate keeps active tab state per group so main Browser clicks do not clear popped-out Slack's active tab", () => {
    const h = managerHarness(proto, [fakeTab(1, "app_slack"), fakeTab(2, "app_slack"), fakeTab(5), fakeTab(6)]);
    const realActivate = (proto as unknown as { activate(this: unknown, tabId: number): void }).activate;
    realActivate.call(h.self, 2);
    realActivate.call(h.self, 6);
    expect(h.tab(1).info.active).toBe(false);
    expect(h.tab(2).info.active).toBe(true);
    expect(h.tab(5).info.active).toBe(false);
    expect(h.tab(6).info.active).toBe(true);
  });
});

/* ------------------------------------------------------------------------ */
/* Renderer: store + native viewport in a pop-out window                     */
/* ------------------------------------------------------------------------ */

describe("store in a pop-out window", () => {
  const initial: HelmState = { ...useHelmStore.getInitialState() };
  afterEach(() => {
    useHelmStore.getState().bindNativeBrowser(undefined);
    useHelmStore.setState(initial, true);
  });

  function fakeNative() {
    const handlers: { route?: (route: DesktopAppRouteEvent) => void; section?: (target: DesktopOpenSectionTarget) => void } = {};
    const calls: string[] = [];
    const api = {
      onTabsChanged: () => () => {},
      onAppRoute: (fn: (route: DesktopAppRouteEvent) => void) => { handlers.route = fn; return () => {}; },
      onOpenSection: (fn: (target: DesktopOpenSectionTarget) => void) => { handlers.section = fn; return () => {}; },
      setWebApps: () => calls.push("setWebApps"),
      listTabs: async () => [],
      updateTab: async () => { calls.push("updateTab"); return { tab: undefined, tabs: [] }; },
    } as unknown as DesktopBrowserApi;
    return { api, handlers, calls };
  }

  test("the main window follows routes and docked-back sections", () => {
    const native = fakeNative();
    useHelmStore.setState({ section: "board" });
    useHelmStore.getState().bindNativeBrowser(native.api);
    expect(native.calls).toContain("setWebApps");
    native.handlers.section!({ section: "memory" });
    expect(useHelmStore.getState().section).toBe("memory");
    native.handlers.section!({ section: "settings" });
    expect(useHelmStore.getState().section).toBe("settings");
    native.handlers.section!({ section: "browser", tabId: 9 });
    expect(useHelmStore.getState()).toMatchObject({ section: "browser", activeBrowserTabId: 9 });
    native.handlers.route!({ appId: "app_slack", tabId: 3 });
    expect(useHelmStore.getState()).toMatchObject({ section: "app", activeAppId: "app_slack" });
  });

  test("a Web App pop-out stays on its app, follows only its own routes, and never syncs Web Apps", () => {
    const target = parsePopoutKey("app:app_slack")!;
    useHelmStore.setState({ popoutTarget: target, ...popoutView(target), activeAppTabs: {} });
    const native = fakeNative();
    useHelmStore.getState().bindNativeBrowser(native.api);
    expect(native.calls).not.toContain("setWebApps");
    native.handlers.route!({ appId: "app_gmail", tabId: 4 });
    native.handlers.section!({ section: "board" });
    native.handlers.section!({ section: "browser", tabId: 9 });
    expect(useHelmStore.getState()).toMatchObject({ section: "app", activeAppId: "app_slack", activeAppTabs: {} });
    native.handlers.route!({ appId: "app_slack", tabId: 3 });
    expect(useHelmStore.getState().activeAppTabs).toEqual({ app_slack: 3 });
  });

  test("reopenClosedBrowserTab in a Web App pop-out never switches its section to browser, and popped-out notifications do not stick appUnread", async () => {
    const target = parsePopoutKey("app:app_slack")!;
    let onNotif: ((n: { id: string; tabId: number; appId?: string; source: "slack"; title: string; body: string; pageUrl: string; receivedAt: string }) => void) | undefined;
    const api = {
      onTabsChanged: () => () => {},
      onNotification: (fn: typeof onNotif) => { onNotif = fn; return () => {}; },
      setWebApps: () => {},
      listTabs: async () => [],
      reopenClosedTab: async () => ({ tab: { tabId: 9, url: "https://example.com", title: "Ex", pinned: false, active: true, loading: false, canGoBack: false, canGoForward: false, paused: false, agentActive: false }, tabs: [] }),
    } as unknown as DesktopBrowserApi;
    useHelmStore.setState({ popoutTarget: target, ...popoutView(target), poppedOutApps: ["app_slack"], poppedOutTargets: ["app:app_slack"] });
    useHelmStore.getState().bindNativeBrowser(api);
    await useHelmStore.getState().reopenClosedBrowserTab();
    expect(useHelmStore.getState().section).toBe("app");
    onNotif!({ id: "n1", tabId: 1, appId: "app_slack", source: "slack", title: "Hi", body: "Ping", pageUrl: "https://app.slack.com", receivedAt: new Date().toISOString() });
    expect(useHelmStore.getState().appUnread).toEqual({});
  });

  test("a Browser pop-out follows Browser tab reveals only", () => {
    const target = parsePopoutKey("section:browser")!;
    useHelmStore.setState({ popoutTarget: target, ...popoutView(target) });
    const native = fakeNative();
    useHelmStore.getState().bindNativeBrowser(native.api);
    native.handlers.section!({ section: "settings-permissions" });
    expect(useHelmStore.getState().section).toBe("browser");
    native.handlers.section!({ section: "browser", tabId: 12 });
    expect(useHelmStore.getState()).toMatchObject({ section: "browser", activeBrowserTabId: 12 });
  });

  test("popoutView pins a pop-out's section", () => {
    expect(popoutView(undefined)).toEqual({});
    expect(popoutView(parsePopoutKey("app:a"))).toEqual({ section: "app", activeAppId: "a" });
    expect(popoutView(parsePopoutKey("section:clips"))).toEqual({ section: "clips", activeAppId: undefined });
  });

  test("tab history: the main window's popped-out Browser has no page; the Browser pop-out does", () => {
    const tabs = [{ tabId: 5, url: "https://x.dev/", title: "X", pinned: false, active: true, loading: false, canGoBack: true, canGoForward: false, paused: false, agentActive: false }];
    const base = { ...useHelmStore.getState(), section: "browser" as const, browserTabs: tabs, activeBrowserTabId: 5, poppedOutTargets: ["section:browser" as const] };
    expect(navTab(base)).toBeUndefined();
    expect(navTab({ ...base, poppedOutTargets: [] })?.tabId).toBe(5);
    expect(navTab({ ...base, popoutTarget: parsePopoutKey("section:browser") })?.tabId).toBe(5);
    // A Web App pop-out shows its own page even though the app is in `poppedOutApps`.
    const app = { ...base, section: "app" as const, activeAppId: "a", poppedOutApps: ["a"], browserTabs: [{ ...tabs[0]!, appId: "a" }] };
    expect(navTab(app)).toBeUndefined();
    expect(navTab({ ...app, popoutTarget: parsePopoutKey("app:a") })?.tabId).toBe(5);
  });

  test("a Web App / Browser pop-out shows its native page before the pod is live", () => {
    const native = {} as DesktopBrowserApi;
    const base = { overlayModalCount: 0, section: "app" as const, mode: "connecting" as const };
    expect(nativeViewportHidden(base)).toBe(true);
    expect(nativeViewportHidden({ ...base, popoutTarget: parsePopoutKey("app:a"), nativeBrowser: native })).toBe(false);
    expect(nativeViewportHidden({ ...base, popoutTarget: parsePopoutKey("app:a") })).toBe(true);
    expect(nativeViewportHidden({ ...base, popoutTarget: parsePopoutKey("app:a"), nativeBrowser: native, overlayModalCount: 1 })).toBe(true);
    expect(nativeViewportHidden({ ...base, section: "board", popoutTarget: parsePopoutKey("section:board"), nativeBrowser: native })).toBe(true);
  });
});

/* ------------------------------------------------------------------------ */
/* Wiring                                                                    */
/* ------------------------------------------------------------------------ */

describe("pop-out wiring (main / preload / theme)", () => {
  test("main.ts trusts every shell window, keeps singletons main-only, and scopes browser IPC to the sender", () => {
    const main = read("electron/main.ts");
    expect(main).toContain("function isMainShell(event: ShellIpcEvent): boolean");
    expect(main).toContain("for (const win of shellWindows) {");
    expect(main).toContain("handleMain(IPC.browserConnect,");
    expect(main).toContain("handleMain(IPC.dictationConfigureShortcut,");
    expect(main).toContain("handleMain(IPC.pointAskConfigure,");
    expect(main).toContain("handleMain(IPC.deepLinkTake, () => deepLinks.take(), () => []);");
    expect(main).toContain("if (isMainShell(event) && Array.isArray(apps)) browserManager?.setWebApps(apps);");
    expect(main).toContain("browserManager?.setBounds(bounds, event.sender)");
    expect(main).toContain("browserManager?.setOverlay(input, event.sender)");
    expect(main).toContain("browserManager?.showTabContextMenu(input, event.sender)");
    expect(main).toContain('browserManager?.handleHistoryCommand(direction, source, { scope: "auto", sender: event.sender })');
    expect(main).toContain("handle(IPC.popoutOpen,");
    expect(main).toContain("handle(IPC.popoutDock,");
    expect(main).toContain("handle(IPC.popoutList,");
    expect(main).toContain("const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;");
    expect(main).toContain("shellWebContentsIds.has(details.webContentsId)");
    expect(main).toContain("if (shellWebContentsIds.has(contents.id)) {");
    expect(main).toContain('titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 16, y: 14 }');
    expect(main).toContain("createPopoutWindow,");
    expect(main).toContain("loadPopoutWindowState(userData, request.key)");
    expect(main).toContain("savePopoutWindowState(userData, request.key, next)");
    expect(main).toContain("popoutWindowStates.set(win, persistence)");
    expect(main).toContain("extraWindows: () => (browserManager?.popoutWindows() ?? []).filter((pop) => !popoutWindowStates.has(pop))");
  });

  test("preload exposes `popout` on the bridge and keeps the legacy Web App calls", () => {
    const preload = read("electron/preload.ts");
    expect(preload).toContain("open: (key) => invoke(IPC.popoutOpen, key)");
    expect(preload).toContain("onChanged: (listener) => subscribe(EVENTS.popoutsChanged, listener)");
    expect(preload).toContain("popOutApp: (appId) => invoke(IPC.browserPopOut, appId)");
    expect(preload).toContain("onPopoutChanged: (listener) => subscribe(EVENTS.appPopoutChanged, listener)");
  });

  test("theme changes in one window reach the others through `storage` events", () => {
    const theme = read("src/lib/theme.ts");
    expect(theme).toContain('window.addEventListener("storage", onStorage);');
    expect(theme).toContain("if (event.key !== THEME_KEY) return;");
  });
});
