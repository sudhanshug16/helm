import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { nowIso, PodBrowserTab, type WebApp } from "@helm/protocol";
import { PrimaryNav, browserTabCountOf } from "../components/SidebarNav";
import { appTabsAfterOpen, webAppNeedsTab } from "../lib/browser";
import {
  FIND_CARD, OMNIBOX_LIST_PAD, OMNIBOX_ROW_HEIGHT, OMNIBOX_TOP_PAD, OVERLAY_SHADOW_PAD, STATUS_CARD,
  clampOverlayBounds, findCardRect, findOverlayBounds, omniboxCardRect, omniboxOverlayBounds, parseOverlayAction,
  statusCardRect, statusOverlayBounds, tabContextMenuItems, type DesktopOverlayInput, type OverlayRect, type OverlaySlot,
} from "../lib/browser-overlays";
import type { DesktopBrowserApi } from "../lib/desktop-bridge";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { BrowserView, OmniboxSuggestions } from "../views/BrowserView";
import { TabContextMenu } from "../components/BrowserTabMenu";
import { ChromeOverlays, type OverlayView } from "../../electron/chrome-overlay";
import { buildChromeOverlayHtml } from "../../electron/chrome-overlay-html";
import { FocusController } from "../../electron/focus-controller";
import { installMockElectron, mockMenuPopups } from "./mock-electron";

const serverState = useHelmStore.getInitialState();
const initial: HelmState = { ...serverState };
afterEach(() => {
  Object.assign(serverState, initial);
  useHelmStore.setState(initial, true);
});
function renderState(patch: Partial<HelmState>) {
  Object.assign(serverState, patch);
  useHelmStore.setState(patch);
}

const tab = (overrides: Partial<PodBrowserTab> & { tabId: number }): PodBrowserTab =>
  PodBrowserTab.parse({ url: "https://example.com/", title: "Example", ...overrides });
const slackApp: WebApp = { id: "app_slack", name: "Slack", url: "https://app.slack.com/", order: 0, createdAt: nowIso() };

/** A fake native browser: records calls; `openTab({ appId })` resolves to the app's existing main tab like main does. */
function fakeNative(tabs: PodBrowserTab[], extra: Partial<DesktopBrowserApi> = {}) {
  const calls: { method: string; input: unknown }[] = [];
  const listeners: Record<string, (payload: never) => void> = {};
  const api = {
    listTabs: async () => tabs,
    openTab: async (input: { appId?: string; url?: string; newTab?: boolean }) => {
      calls.push({ method: "openTab", input });
      const existing = input.appId && !input.newTab ? tabs.find((item) => item.appId === input.appId) : undefined;
      if (existing) return { tab: existing, tabs };
      const created = tab({ tabId: 100 + calls.length, url: input.url ?? "about:blank", ...(input.appId && { appId: input.appId }) });
      tabs = [...tabs, created];
      return { tab: created, tabs };
    },
    updateTab: async (input: { tabId: number }) => {
      calls.push({ method: "updateTab", input });
      return { tab: tabs.find((item) => item.tabId === input.tabId)!, tabs };
    },
    focusTab: (tabId: number) => { calls.push({ method: "focusTab", input: tabId }); },
    closeTab: async () => ({ tabs }),
    navigateTab: async (input: { tabId: number }) => ({ tab: tabs.find((item) => item.tabId === input.tabId)! }),
    setBounds: () => {},
    openDevTools: async () => {},
    connectPodBridge: async () => ({ state: "idle" }),
    disconnectPodBridge: async () => {},
    onTabsChanged: (listener: (payload: never) => void) => { listeners.tabs = listener; return () => {}; },
    onOpenSection: (listener: (payload: never) => void) => { listeners.openSection = listener; return () => {}; },
    ...extra,
  } as unknown as DesktopBrowserApi;
  return { api, calls, listeners };
}

/* ------------------------------------------------------------------------ */
/* 1. Sub-tab of an unfocused Web App                                       */
/* ------------------------------------------------------------------------ */

describe("Web App sub-tabs: clicking one from another section lands on that exact sub-tab", () => {
  const main = tab({ tabId: 1, url: "https://app.slack.com/client/T1/C1", appId: "app_slack" });
  const sub = tab({ tabId: 2, url: "https://app.slack.com/client/T1/C2", appId: "app_slack", title: "#ops" });

  test("a resolved main tab never overwrites an explicitly chosen live sub-tab", () => {
    const tabs = [main, sub];
    expect(appTabsAfterOpen({ app_slack: 2 }, { appId: "app_slack", activate: true }, main, tabs)).toEqual({ app_slack: 2 });
    // No choice yet, or a stale (closed) choice: the resolved tab is selected.
    expect(appTabsAfterOpen({}, { appId: "app_slack", activate: true }, main, tabs)).toEqual({ app_slack: 1 });
    expect(appTabsAfterOpen({ app_slack: 99 }, { appId: "app_slack" }, main, tabs)).toEqual({ app_slack: 1 });
    // A brand-new tab is always selected; a background open never changes the selection.
    expect(appTabsAfterOpen({ app_slack: 2 }, { appId: "app_slack", newTab: true }, tab({ tabId: 3, appId: "app_slack" }), [...tabs, tab({ tabId: 3, appId: "app_slack" })]))
      .toEqual({ app_slack: 3 });
    expect(appTabsAfterOpen({ app_slack: 2 }, { appId: "app_slack", activate: false }, main, tabs)).toEqual({ app_slack: 2 });
    // A tab of another app with that id doesn't count as the app's live choice.
    expect(appTabsAfterOpen({ app_slack: 5 }, { appId: "app_slack" }, main, [...tabs, tab({ tabId: 5, appId: "app_other" })])).toEqual({ app_slack: 1 });
  });

  test("WebAppMode only auto-opens a tab for an app that has none", () => {
    expect(webAppNeedsTab([main, sub], "app_slack")).toBe(false);
    expect(webAppNeedsTab([tab({ tabId: 9 })], "app_slack")).toBe(true);
    const view = readFileSync(join(import.meta.dir, "../views/BrowserView.tsx"), "utf8");
    const mode = view.slice(view.indexOf("function WebAppMode("), view.indexOf("export function BrowserView("));
    expect(mode).toContain("if (!appId || poppedOut || isPopout || !needsTab) return;");
    expect(mode).toContain("needsTab: !!app && webAppNeedsTab(state.browserTabs, app.id)");
  });

  test("from the Board: openWebApp(sub-tab) shows and activates the sub-tab, and a late app open can't bounce it to the main tab", async () => {
    const native = fakeNative([main, sub]);
    renderState({ mode: "live", section: "board", webApps: [slackApp], browserTabs: [main, sub], nativeBrowser: native.api, activeAppTabs: {} });
    useHelmStore.getState().openWebApp("app_slack", 2);
    let state = useHelmStore.getState();
    expect(state.section).toBe("app");
    expect(state.activeAppId).toBe("app_slack");
    expect(state.activeAppTabs.app_slack).toBe(2);
    expect(native.calls).toContainEqual({ method: "updateTab", input: { tabId: 2, active: true } });

    // The pre-fix WebAppMode effect (or any `openBrowserTab({ appId })`) resolves to the MAIN tab…
    const resolved = await useHelmStore.getState().openBrowserTab({ appId: "app_slack", activate: true });
    expect(resolved.tabId).toBe(1);
    state = useHelmStore.getState();
    // …but the explicit sub-tab selection survives.
    expect(state.activeAppTabs.app_slack).toBe(2);

    // And the Web App stage lays out the sub-tab's native view, not the main one.
    Object.assign(serverState, useHelmStore.getState());
    const html = renderToStaticMarkup(<BrowserView />);
    expect(html).toContain('data-native-tab="2"');
    expect(html).not.toContain('data-native-tab="1"');
  });

  test("the sub-tab's native view takes keyboard focus as soon as it is shown (main process)", async () => {
    installMockElectron();
    const proto = (await import("../../electron/browser-manager")).BrowserManager.prototype as unknown as {
      setBounds(this: unknown, bounds: unknown): void;
    };
    const h = boundsHarness(proto, [{ tabId: 1, appId: "app_slack" }, { tabId: 2, appId: "app_slack" }]);
    proto.setBounds.call(h.self, { tabId: 2, x: 228, y: 0, width: 900, height: 700, visible: true });
    expect(h.self.visibleId).toBe(2);
    expect(h.focus.focusTab).toBe(1);
    expect(h.activated).toEqual([2]);
  });
});

/* ------------------------------------------------------------------------ */
/* 2. External links → Browser (foreground) / stay put (background)          */
/* ------------------------------------------------------------------------ */

function linkHarness(proto: Record<string, (...args: never[]) => unknown>, opts: { routed?: boolean } = {}) {
  const sent: { channel: string; payload: unknown }[] = [];
  const opened: { url?: string; activate?: boolean }[] = [];
  const tabs = new Map<number, { info: PodBrowserTab }>();
  const self: Record<string, unknown> = Object.assign(Object.create(proto), {
    disposed: false,
    tabs,
    popouts: new Map(),
    win: { isDestroyed: () => false, isFocused: () => true, webContents: { send: (channel: string, payload: unknown) => sent.push({ channel, payload }) } },
    list: () => [...tabs.values()].map((item) => item.info),
    routeUrl: () => !!opts.routed,
    openTab: (input: { url?: string; activate?: boolean }) => {
      opened.push(input);
      const created = tab({ tabId: 40 + opened.length, url: input.url ?? "about:blank" });
      tabs.set(created.tabId, { info: created });
      return { tab: created, tabs: [...tabs.values()].map((item) => item.info) };
    },
  });
  const open = (url: string, disposition: string) =>
    (proto.handleWindowOpen as unknown as (this: unknown, details: unknown) => unknown).call(self, { url, disposition, features: "", frameName: "", referrer: {}, postBody: undefined });
  return { self, sent, opened, open };
}

function boundsHarness(proto: object, defs: { tabId: number; appId?: string; url?: string }[], extra: Record<string, unknown> = {}) {
  const focus = { focusTab: 0, releaseToShell: 0 };
  const activated: number[] = [];
  const tabs = new Map(defs.map((def) => {
    let visible = false;
    return [def.tabId, {
      info: tab({ tabId: def.tabId, url: def.url ?? "https://example.com/", ...(def.appId && { appId: def.appId }) }),
      view: {
        setBounds: () => {},
        getVisible: () => visible,
        setVisible: (next: boolean) => { visible = next; },
        webContents: { isDestroyed: () => false, isFocused: () => false },
      },
    }] as const;
  }));
  const self: Record<string, unknown> & { visibleId?: number; linkTabFocus?: { tabId: number; until: number } } = Object.assign(Object.create(proto), {
    disposed: false,
    tabs,
    popouts: new Map(),
    visibleId: undefined,
    focus: { focusTab: () => { focus.focusTab++; }, releaseToShell: () => { focus.releaseToShell++; } },
    activate: (tabId: number) => { activated.push(tabId); },
    sendTabOverlay: () => {},
    // Page focus-state sync (tab-focus-state.ts) is covered by tab-focus-state.test.ts.
    syncTabFocus: () => {},
    win: { isDestroyed: () => false, isFocused: () => true, webContents: { send: () => {}, isFocused: () => true } },
    ...extra,
  });
  return { self, focus, activated };
}

describe("External links open in the Browser and land focused (unless opened in the background)", () => {
  installMockElectron();
  let proto: Record<string, (...args: never[]) => unknown>;
  beforeAll(async () => {
    proto = (await import("../../electron/browser-manager")).BrowserManager.prototype as unknown as typeof proto;
  });

  test("a foreground link (target=_blank / window.open) switches Helm to the Browser on the new tab", () => {
    const h = linkHarness(proto);
    expect(h.open("https://github.com/helm/pull/1", "foreground-tab")).toEqual({ action: "deny" });
    expect(h.opened).toEqual([{ url: "https://github.com/helm/pull/1", activate: true }]);
    const channels = h.sent.map((item) => item.channel);
    // The tab list goes first, so the shell already knows the tab it is switching to.
    expect(channels).toEqual(["helm-browser-tabs-changed", "helm-browser-open-section"]);
    expect(h.sent[1]!.payload).toEqual({ section: "browser", tabId: 41 });
    expect((h.self.linkTabFocus as { tabId: number }).tabId).toBe(41);
  });

  test("⌘/Ctrl+click and middle-click (background-tab) stay on the current app and never steal focus", () => {
    const h = linkHarness(proto);
    h.open("https://github.com/helm/pull/2", "background-tab");
    expect(h.opened).toEqual([{ url: "https://github.com/helm/pull/2", activate: false }]);
    expect(h.sent.some((item) => item.channel === "helm-browser-open-section")).toBe(false);
    expect(h.self.linkTabFocus).toBeUndefined();
  });

  test("links owned by a Web App are routed there instead (no Browser tab)", () => {
    const h = linkHarness(proto, { routed: true });
    h.open("https://app.slack.com/client/T1/C9", "foreground-tab");
    expect(h.opened).toEqual([]);
    expect(h.sent).toEqual([]);
  });

  test("the link's page takes keyboard focus once shown; ⌘T-style blank tabs keep the address bar", () => {
    const h = boundsHarness(proto, [{ tabId: 41 }], { linkTabFocus: { tabId: 41, until: Date.now() + 2_000 } });
    (proto.setBounds as unknown as (this: unknown, b: unknown) => void).call(h.self, { tabId: 41, x: 228, y: 96, width: 900, height: 600, visible: true });
    expect(h.focus.focusTab).toBe(1);
    expect(h.focus.releaseToShell).toBe(0);
    expect(h.self.linkTabFocus).toBeUndefined();

    const blank = boundsHarness(proto, [{ tabId: 7, url: "about:blank" }]);
    (proto.setBounds as unknown as (this: unknown, b: unknown) => void).call(blank.self, { tabId: 7, x: 228, y: 96, width: 900, height: 600, visible: true });
    expect(blank.focus.focusTab).toBe(0);
    expect(blank.focus.releaseToShell).toBe(1);

    // A blank foreground tab never claims page focus in the first place.
    const link = linkHarness(proto);
    (proto.openLinkTab as unknown as (this: unknown, url: string, bg: boolean) => void).call(link.self, "about:blank", false);
    expect(link.self.linkTabFocus).toBeUndefined();
    expect(link.sent.at(-1)).toEqual({ channel: "helm-browser-open-section", payload: { section: "browser", tabId: 41 } });
  });

  test("every foreground link path reveals the Browser tab; background context-menu paths don't", () => {
    const manager = readFileSync(join(import.meta.dir, "../../electron/browser-manager.ts"), "utf8");
    const windowOpen = manager.slice(manager.indexOf("  private handleWindowOpen("), manager.indexOf("  private handleInput("));
    expect(windowOpen).toContain("this.openLinkTab(details.url, background);");
    expect(windowOpen).not.toContain("this.openTab(");
    const route = manager.slice(manager.indexOf("  routeUrl("), manager.indexOf("  private openLinkTab("));
    expect(route).toContain("this.openLinkTab(convertedSlack, !!options.background);");
    const menu = manager.slice(manager.indexOf("  private contextMenu("), manager.indexOf("  /** Coalesce bursts"));
    expect(menu).toContain("this.openLinkTab(link, true);");
    expect(menu).toContain("this.openLinkTab(imgUrl, true);");
    expect(menu).toContain("this.openLinkTab(buildSearchUrl(selected, prefs), false);");
  });

  test("the shell switches to the Browser on that tab and keeps the Board's open task for later", () => {
    const native = fakeNative([tab({ tabId: 41 })]);
    renderState({ mode: "live", section: "app", activeAppId: "app_slack", taskId: "task_x" as HelmState["taskId"], activeBrowserTabId: 3 });
    useHelmStore.getState().bindNativeBrowser(native.api);
    (native.listeners.openSection as (payload: unknown) => void)({ section: "browser", tabId: 41 });
    const state = useHelmStore.getState();
    expect(state.section).toBe("browser");
    expect(state.activeBrowserTabId).toBe(41);
    expect(state.taskId).toBe("task_x");
    useHelmStore.getState().bindNativeBrowser(undefined);
  });
});

/* ------------------------------------------------------------------------ */
/* 3. Browser tab counter                                                    */
/* ------------------------------------------------------------------------ */

describe("Browser sidebar item: muted open-tab counter", () => {
  test("counts regular Browser tabs only (Web App tabs excluded)", () => {
    expect(browserTabCountOf([tab({ tabId: 1 }), tab({ tabId: 2, appId: "app_slack" }), tab({ tabId: 3 })])).toBe(2);
    expect(browserTabCountOf([tab({ tabId: 2, appId: "app_slack" })])).toBe(0);
  });

  test("renders a subtle count beside Browser when tabs are open", () => {
    renderState({ webApps: [slackApp], browserTabs: [tab({ tabId: 1 }), tab({ tabId: 2 }), tab({ tabId: 3, appId: "app_slack" })] });
    const html = renderToStaticMarkup(<PrimaryNav boardWaiting={false} />);
    const browserRow = html.slice(html.indexOf('data-sidebar-key="section:browser"'));
    expect(browserRow).toContain('data-browser-tab-count="true" aria-label="2 open browser tabs" title="2 open browser tabs"');
    expect(browserRow).toMatch(/data-browser-tab-count="true"[^>]*class="tnum shrink-0 text-2xs text-fg-3 tabular-nums[^"]*">2</);
    // Muted: no alert pill / colored background like an attention badge.
    expect(browserRow.slice(0, browserRow.indexOf("</button>"))).not.toContain("bg-warn-soft");
  });

  test("hidden at zero (including when only Web App tabs are open)", () => {
    renderState({ webApps: [slackApp], browserTabs: [tab({ tabId: 3, appId: "app_slack" })] });
    expect(renderToStaticMarkup(<PrimaryNav boardWaiting={false} />)).not.toContain("data-browser-tab-count");
    renderState({ browserTabs: [] });
    expect(renderToStaticMarkup(<PrimaryNav boardWaiting={false} />)).not.toContain("data-browser-tab-count");
  });

  test("singular label for one tab", () => {
    renderState({ browserTabs: [tab({ tabId: 1 })] });
    expect(renderToStaticMarkup(<PrimaryNav boardWaiting={false} />)).toContain('aria-label="1 open browser tab"');
  });
});

/* ------------------------------------------------------------------------ */
/* 4. Floating overlays: geometry, zero layout shift, controller, IPC        */
/* ------------------------------------------------------------------------ */

describe("overlay geometry", () => {
  const address: OverlayRect = { x: 300, y: 60, width: 640, height: 28 };
  const stage: OverlayRect = { x: 228, y: 96, width: 1052, height: 704 };

  test("Omnibox: directly beneath the address field, same width, sized to its rows (+ shadow margin)", () => {
    const card = omniboxCardRect(address, 5);
    expect(card).toEqual({ x: 300, y: 92, width: 640, height: 5 * OMNIBOX_ROW_HEIGHT + 2 * OMNIBOX_LIST_PAD });
    const bounds = omniboxOverlayBounds(address, 5);
    expect(bounds).toEqual({
      x: 300 - OVERLAY_SHADOW_PAD, y: 92 - OMNIBOX_TOP_PAD, width: 640 + 2 * OVERLAY_SHADOW_PAD, height: card.height + OMNIBOX_TOP_PAD + OVERLAY_SHADOW_PAD,
    });
    // The view (incl. its transparent margin) starts below the address field, so it never eats clicks on it.
    expect(bounds.y).toBeGreaterThanOrEqual(address.y + address.height);
  });

  test("Find: a card at the top-right of the viewport; status: a pill at the top-center", () => {
    const find = findCardRect(stage);
    expect(find.x + find.width).toBe(stage.x + stage.width - FIND_CARD.inset);
    expect(find.y).toBe(stage.y + FIND_CARD.inset);
    expect(find.width).toBe(FIND_CARD.width);
    expect(findOverlayBounds(stage).width).toBe(FIND_CARD.width + 2 * OVERLAY_SHADOW_PAD);
    const status = statusCardRect(stage);
    expect(status.x - stage.x).toBe(stage.x + stage.width - (status.x + status.width));
    expect(status.y).toBe(stage.y + STATUS_CARD.inset);
    expect(statusOverlayBounds(stage).height).toBe(STATUS_CARD.height + 2 * OVERLAY_SHADOW_PAD);
    // Narrow viewports shrink the cards instead of overflowing them.
    expect(findCardRect({ x: 0, y: 0, width: 200, height: 400 }).width).toBe(200 - 2 * FIND_CARD.inset);
  });

  test("bounds are clamped inside the window", () => {
    expect(clampOverlayBounds({ x: -4.4, y: -2, width: 100.6, height: 50 }, { width: 800, height: 600 })).toEqual({ x: 0, y: 0, width: 101, height: 50 });
    expect(clampOverlayBounds({ x: 700, y: 560, width: 300, height: 300 }, { width: 800, height: 600 })).toEqual({ x: 700, y: 560, width: 100, height: 40 });
  });
});

describe("overlay actions and the tab menu model", () => {
  test("only well-formed actions for the overlay's own slot are accepted", () => {
    expect(parseOverlayAction("omnibox", { type: "pick", index: 2 })).toEqual({ type: "pick", index: 2 });
    expect(parseOverlayAction("omnibox", { type: "hover", index: 0 })).toEqual({ type: "hover", index: 0 });
    expect(parseOverlayAction("omnibox", { type: "pick", index: -1 })).toBeUndefined();
    expect(parseOverlayAction("omnibox", { type: "pick", index: 1.5 })).toBeUndefined();
    expect(parseOverlayAction("omnibox", { type: "close" })).toBeUndefined();
    expect(parseOverlayAction("find", { type: "query", value: "helm" })).toEqual({ type: "query", value: "helm" });
    expect(parseOverlayAction("find", { type: "query", value: 4 })).toBeUndefined();
    expect((parseOverlayAction("find", { type: "query", value: "x".repeat(5000) }) as { value: string }).value).toHaveLength(1000);
    for (const type of ["next", "prev", "match-case", "close"]) expect(parseOverlayAction("find", { type })).toEqual({ type } as never);
    expect(parseOverlayAction("find", { type: "toggle" })).toBeUndefined();
    expect(parseOverlayAction("status", { type: "toggle" })).toEqual({ type: "toggle" });
    expect(parseOverlayAction("status", { type: "pick", index: 0 })).toBeUndefined();
    expect(parseOverlayAction("status", null)).toBeUndefined();
  });

  test("tab menu: every action, state-aware labels, disabled when not applicable", () => {
    const items = tabContextMenuItems({ pinned: true, muted: true, url: "about:blank", hasOthers: false, hasRight: false, canReopen: false });
    const byAction = Object.fromEntries(items.flatMap((item) => (item.type === "item" ? [[item.action, item]] : [])));
    expect(Object.keys(byAction)).toEqual(["reload", "duplicate", "pin", "mute", "copy", "close", "close-others", "close-right", "reopen"]);
    expect(byAction.pin!.label).toBe("Unpin tab");
    expect(byAction.mute!.label).toBe("Unmute site");
    expect(byAction.copy!.enabled).toBe(false);
    expect(byAction["close-others"]!.enabled).toBe(false);
    expect(byAction["close-right"]!.enabled).toBe(false);
    expect(byAction.reopen!.enabled).toBe(false);
    const open = tabContextMenuItems({ pinned: false, muted: false, url: "https://x.dev/", hasOthers: true, hasRight: true, canReopen: true });
    expect(open.every((item) => item.type === "separator" || item.enabled)).toBe(true);
  });
});

/** Fake overlay views recording every call, in the order Electron would see them. */
function overlayHarness(window = { width: 1280, height: 800 }) {
  const log: string[] = [];
  const loaders = new Map<OverlaySlot, () => void>();
  const views = new Map<OverlaySlot, OverlayView & { focused: boolean; sent: unknown[]; visible: boolean; bounds?: OverlayRect }>();
  const ports = {
    stateChannel: "helm-overlay-state",
    createView: (slot: OverlaySlot, onLoaded: () => void) => {
      const view = {
        focused: false, sent: [] as unknown[], visible: false, bounds: undefined as OverlayRect | undefined,
        webContents: {
          send: (_channel: string, payload: unknown) => { view.sent.push(payload); },
          focus: () => { view.focused = true; log.push(`focus:${slot}`); },
          isFocused: () => view.focused,
          isDestroyed: () => false,
          close: () => { log.push(`close:${slot}`); },
        },
        setBounds: (rect: OverlayRect) => { view.bounds = rect; log.push(`bounds:${slot}`); },
        setVisible: (visible: boolean) => { view.visible = visible; log.push(`visible:${slot}:${visible}`); },
      };
      views.set(slot, view);
      loaders.set(slot, onLoaded);
      log.push(`create:${slot}`);
      return view;
    },
    attach: (view: OverlayView) => { log.push(`attach:${[...views.entries()].find(([, v]) => v === view)?.[0]}`); },
    detach: () => {},
    windowSize: () => window,
    focusRequested: [] as OverlaySlot[],
    focusedHides: [] as OverlaySlot[],
    onFocusRequested(slot: OverlaySlot) { ports.focusRequested.push(slot); },
    onFocusedHide(slot: OverlaySlot) { ports.focusedHides.push(slot); },
  };
  const overlays = new ChromeOverlays(ports);
  /** Show a slot and finish loading its document (the first show waits for the load). */
  const showLoaded = (input: DesktopOverlayInput) => { overlays.update(input); loaders.get(input.slot)?.(); };
  return { overlays, ports, views, loaders, log, showLoaded };
}

const omniboxInput = (selected = 0): DesktopOverlayInput => ({
  slot: "omnibox", visible: true, bounds: { x: 292, y: 84, width: 656, height: 170 },
  state: { kind: "omnibox", items: [{ kind: "search", title: "helm", url: "https://duckduckgo.com/?q=helm" }], selected },
});
const findInput = (focusToken: number, query = ""): DesktopOverlayInput => ({
  slot: "find", visible: true, bounds: { x: 860, y: 98, width: 408, height: 58 }, focusToken,
  state: { kind: "find", query, matchCase: false, count: "", noMatches: false, mod: "Ctrl+" },
});

describe("ChromeOverlays (overlay WebContentsView controller)", () => {
  test("Omnibox: attached only after its document loaded (an attached view that loads steals focus), then shown on top without focus", () => {
    const h = overlayHarness();
    h.overlays.update(omniboxInput());
    // Created detached and hidden; nothing is attached while the page loads.
    expect(h.log).toEqual(["create:omnibox", "visible:omnibox:false"]);
    const view = h.views.get("omnibox")!;
    expect(view.sent).toEqual([]);
    h.loaders.get("omnibox")!();
    expect(h.log).toEqual(["create:omnibox", "visible:omnibox:false", "bounds:omnibox", "attach:omnibox", "visible:omnibox:true"]);
    expect(view.focused).toBe(false);
    expect(view.sent).toHaveLength(1);
    // Updates while visible: new state, same bounds → no re-layout, no re-attach, still no focus.
    h.log.length = 0;
    h.overlays.update(omniboxInput(0));
    h.overlays.update({ ...omniboxInput(0), focusToken: 5 } as DesktopOverlayInput);
    expect(h.log).toEqual([]);
    expect(view.sent).toHaveLength(3);
    expect(view.focused).toBe(false);
    expect(h.ports.focusRequested).toEqual([]);
  });

  test("Find: focuses on open and on every new focus token, never on plain state updates", () => {
    const h = overlayHarness();
    h.showLoaded(findInput(1));
    expect(h.views.get("find")!.focused).toBe(true);
    expect(h.ports.focusRequested).toEqual(["find"]);
    h.views.get("find")!.focused = false;
    h.overlays.update(findInput(1, "hel"));
    expect(h.views.get("find")!.focused).toBe(false);
    h.overlays.update(findInput(2, "hel"));
    expect(h.views.get("find")!.focused).toBe(true);
    expect(h.ports.focusRequested).toEqual(["find", "find"]);
  });

  test("hiding a focused overlay hands focus back; re-opening with the same token focuses again", () => {
    const h = overlayHarness();
    h.showLoaded(findInput(3));
    h.overlays.update({ slot: "find", visible: false });
    expect(h.views.get("find")!.visible).toBe(false);
    expect(h.ports.focusedHides).toEqual(["find"]);
    h.views.get("find")!.focused = false;
    h.overlays.update(findInput(3));
    expect(h.views.get("find")!.focused).toBe(true);
    // An unfocused hide doesn't move focus.
    h.showLoaded(omniboxInput());
    h.overlays.update({ slot: "omnibox", visible: false });
    expect(h.ports.focusedHides).toEqual(["find"]);
  });

  test("hidden again before its document loaded: never attached; prewarm loads detached without showing", () => {
    const h = overlayHarness();
    h.overlays.update(omniboxInput());
    h.overlays.update({ slot: "omnibox", visible: false });
    h.loaders.get("omnibox")!();
    expect(h.log).toEqual(["create:omnibox", "visible:omnibox:false"]);
    h.overlays.prewarm(["find"]);
    h.loaders.get("find")!();
    expect(h.log).toEqual(["create:omnibox", "visible:omnibox:false", "create:find", "visible:find:false"]);
    // The first show of a prewarmed slot is immediate.
    h.overlays.update(findInput(1));
    expect(h.views.get("find")!.visible).toBe(true);
    expect(h.views.get("find")!.focused).toBe(true);
  });

  test("raise() re-stacks only visible overlays above a newly added tab view", () => {
    const h = overlayHarness();
    h.showLoaded(omniboxInput());
    h.showLoaded(findInput(1));
    h.overlays.update({ slot: "omnibox", visible: false });
    h.log.length = 0;
    h.overlays.raise();
    expect(h.log).toEqual(["attach:find"]);
  });

  test("rejects mismatched / unknown slots, clamps to the window, identifies its own senders", () => {
    const h = overlayHarness({ width: 900, height: 600 });
    h.overlays.update({ slot: "find", visible: true, bounds: { x: 0, y: 0, width: 10, height: 10 }, state: { kind: "status", paused: false, busy: false } });
    h.overlays.update({ slot: "nope" as OverlaySlot, visible: false });
    expect(h.views.size).toBe(0);
    h.showLoaded(findInput(1));
    expect(h.views.get("find")!.bounds).toEqual({ x: 860, y: 98, width: 40, height: 58 });
    expect(h.overlays.slotFor(h.views.get("find")!.webContents)).toBe("find");
    expect(h.overlays.slotFor({})).toBeUndefined();
    h.overlays.dispose();
    expect(h.log).toContain("close:find");
  });

  test("BrowserManager raises overlays whenever it stacks a tab view, and keeps overlay views non-focusing", () => {
    const manager = readFileSync(join(import.meta.dir, "../../electron/browser-manager.ts"), "utf8");
    const open = manager.slice(manager.indexOf("  openTab(input"), manager.indexOf("  closeTab("));
    // A tab opens in the window hosting its group (main or pop-out), below that window's overlays.
    expect(open.indexOf("host.window.contentView.addChildView(view);")).toBeGreaterThan(-1);
    expect(open.indexOf("host.window.contentView.addChildView(view);")).toBeLessThan(open.indexOf("host.overlays.raise();"));
    const create = manager.slice(manager.indexOf("  private createOverlays("), manager.indexOf("  private returnFocusFromOverlay("));
    expect(create).toContain('view.setBackgroundColor("#00000000");');
    expect(create).toContain("sandbox: true");
    expect(create).toContain('contents.on("will-navigate", (event) => event.preventDefault());');
    expect(create).toContain("FOCUSABLE_OVERLAY_SLOTS.has(slot)");
    const controller = readFileSync(join(import.meta.dir, "../../electron/chrome-overlay.ts"), "utf8");
    // The only `.focus()` in the controller is the token-gated one for focusable slots.
    expect(controller.match(/webContents\.focus\(\)/g)).toHaveLength(1);
  });
});

describe("overlay IPC (main process)", () => {
  installMockElectron();
  let proto: Record<string, (...args: never[]) => unknown>;
  beforeAll(async () => {
    proto = (await import("../../electron/browser-manager")).BrowserManager.prototype as unknown as typeof proto;
  });
  beforeEach(() => { mockMenuPopups.length = 0; });

  function ipcHarness() {
    const sent: { channel: string; payload: unknown }[] = [];
    let returned = 0;
    const omnibox = { isDestroyed: () => false, isFocused: () => true };
    const find = { isDestroyed: () => false, isFocused: () => true };
    const self: Record<string, unknown> = Object.assign(Object.create(proto), {
      disposed: false,
      popouts: new Map(),
      overlays: { slotFor: (sender: unknown) => (sender === omnibox ? "omnibox" : sender === find ? "find" : undefined) },
      win: { isDestroyed: () => false, webContents: { send: (channel: string, payload: unknown) => sent.push({ channel, payload }) } },
      returnFocusFromOverlay: () => { returned++; },
    });
    const act = (sender: unknown, raw: unknown) =>
      (proto.handleOverlayAction as unknown as (this: unknown, s: unknown, r: unknown) => void).call(self, sender, raw);
    return { sent, act, omnibox, find, returned: () => returned };
  }

  test("actions are relayed to the shell only from the overlay's own view, validated per slot", () => {
    const h = ipcHarness();
    h.act({ isDestroyed: () => false, isFocused: () => false }, { type: "pick", index: 0 }); // a tab / stranger
    h.act(h.omnibox, { type: "query", value: "x" }); // wrong slot
    expect(h.sent).toEqual([]);
    h.act(h.omnibox, { type: "pick", index: 1 });
    expect(h.sent).toEqual([{ channel: "helm-browser-overlay-action", payload: { slot: "omnibox", action: { type: "pick", index: 1 } } }]);
    // Clicking the Omnibox overlay focused it: focus goes straight back to the page.
    expect(h.returned()).toBe(1);
    // The Find card keeps its focus.
    h.act(h.find, { type: "next" });
    expect(h.sent.at(-1)).toEqual({ channel: "helm-browser-overlay-action", payload: { slot: "find", action: { type: "next" } } });
    expect(h.returned()).toBe(1);
  });

  test("tab right-click pops a native menu at the click point with every action; picks go back to the shell", () => {
    const sent: { channel: string; payload: unknown }[] = [];
    const mk = (tabId: number, patch: Partial<PodBrowserTab> = {}) => ({ info: tab({ tabId, ...patch }), meta: { zoomFactor: 1, audible: false, muted: tabId === 2 } });
    const tabs = new Map([[1, mk(1)], [2, mk(2)], [3, mk(3)], [4, mk(4, { appId: "app_slack" })]]);
    const self = Object.assign(Object.create(proto), {
      disposed: false, tabs, closedTabs: [], popouts: new Map(),
      win: { isDestroyed: () => false, webContents: { send: (channel: string, payload: unknown) => sent.push({ channel, payload }) } },
    });
    (proto.showTabContextMenu as unknown as (this: unknown, i: unknown) => void).call(self, { tabId: 2, x: 412.4, y: 30 });
    expect(mockMenuPopups).toHaveLength(1);
    const { template, options } = mockMenuPopups[0]!;
    expect(options).toEqual({ window: self.win, x: 412, y: 30 });
    const labels = template.filter((item) => item.type !== "separator").map((item) => `${item.label}${item.enabled === false ? " (off)" : ""}`);
    expect(labels).toEqual([
      "Reload", "Duplicate", "Pin tab", "Unmute site", "Put tab to sleep (off)", "Copy URL", "Close tab", "Close other tabs", "Close tabs to the right", "Reopen closed tab (off)",
    ]);
    (template.find((item) => item.label === "Close tabs to the right")!.click as () => void)();
    expect(sent).toEqual([{ channel: "helm-browser-tab-context-action", payload: { tabId: 2, action: "close-right" } }]);
    // Unknown tab: no menu.
    (proto.showTabContextMenu as unknown as (this: unknown, i: unknown) => void).call(self, { tabId: 99, x: 0, y: 0 });
    expect(mockMenuPopups).toHaveLength(1);
  });

  test("main.ts wires overlay + tab menu IPC; the overlay preload ships in the Electron build", () => {
    const main = readFileSync(join(import.meta.dir, "../../electron/main.ts"), "utf8");
    expect(main).toContain("ipcMain.on(IPC.browserOverlay, (event, input) => {\n    if (fromShell(event)");
    expect(main).toContain("ipcMain.on(IPC.browserTabContextMenu, (event, input) => {\n    if (fromShell(event)");
    expect(main).toContain("browserManager?.handleOverlayAction(event.sender, action);");
    expect(main).toContain('overlayPreloadPath: join(appRoot(), "dist-electron/overlay-preload.cjs")');
    const pkg = readFileSync(join(import.meta.dir, "../../package.json"), "utf8");
    expect(pkg).toContain("bun build electron/overlay-preload.ts --target=node --external=electron --outfile=dist-electron/overlay-preload.cjs");
  });
});

describe("FocusController: a focused Find overlay owns focus", () => {
  const owner = (h: { ctl: FocusController }): string => h.ctl.focusOwner;
  function harness() {
    let now = 1_000;
    const timers = new Map<number, { at: number; fn: () => void }>();
    let seq = 0;
    const world = { windowFocused: true, focused: "none" as "shell" | "tab" | "overlay" | "none" };
    const target = (name: "tab" | "overlay") => ({
      focus: () => { if (world.windowFocused) world.focused = name; },
      isFocused: () => world.focused === name,
      isDestroyed: () => false,
    });
    const tabWc = target("tab");
    const overlayWc = target("overlay");
    const ctl = new FocusController({
      isWindowFocused: () => world.windowFocused,
      isShellFocused: () => world.focused === "shell",
      visibleTab: () => tabWc,
      now: () => now,
      setTimer: (fn, ms) => { const id = ++seq; timers.set(id, { at: now + ms, fn }); return id; },
      clearTimer: (id) => { timers.delete(id as number); },
    });
    const advance = (ms: number) => {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    };
    return { ctl, world, overlayWc, advance };
  }

  test("window re-activation restores the Find input, not the tab or the shell", () => {
    const h = harness();
    h.ctl.focusTab();
    h.overlayWc.focus();
    h.ctl.overlayFocused(h.overlayWc);
    expect(owner(h)).toBe("overlay");
    expect(h.ctl.tabOwnsFocus).toBe(false);
    h.world.windowFocused = false;
    h.ctl.windowBlurred();
    h.world.windowFocused = true;
    h.world.focused = "shell"; // Electron's RestoreFocus lands on the shell
    h.ctl.windowFocused();
    const focused = (): string => h.world.focused;
    expect(focused()).toBe("overlay");
    h.world.focused = "shell";
    h.ctl.shellFocused();
    h.advance(100);
    expect(focused()).toBe("overlay");
  });

  test("clicking the page or closing Find ends overlay ownership", () => {
    const h = harness();
    h.ctl.overlayFocused(h.overlayWc);
    h.ctl.tabFocused(true);
    expect(owner(h)).toBe("tab");
    h.ctl.overlayFocused(h.overlayWc);
    h.ctl.overlayClosed({ focus() {}, isFocused: () => false, isDestroyed: () => false }); // another target: ignored
    expect(owner(h)).toBe("overlay");
    h.ctl.overlayClosed(h.overlayWc);
    expect(owner(h)).toBe("shell");
    // Real shell input (clicking the sidebar) also releases it.
    h.ctl.overlayFocused(h.overlayWc);
    h.ctl.shellInput({ type: "mouseDown" });
    expect(owner(h)).toBe("shell");
  });
});

describe("background tabs never keep keyboard focus (Electron focuses any attached view that loads a page)", () => {
  function harness(owner: "tab" | "shell") {
    const world = { focused: "hidden" as string, shellFocusCalls: 0, tabFocusCalls: 0 };
    const visible = { focus: () => { world.tabFocusCalls++; world.focused = "tab"; }, isFocused: () => world.focused === "tab", isDestroyed: () => false };
    const timers: (() => void)[] = [];
    const ctl = new FocusController({
      isWindowFocused: () => true,
      isShellFocused: () => world.focused === "shell",
      visibleTab: () => visible,
      focusShell: () => { world.shellFocusCalls++; world.focused = "shell"; },
      setTimer: (fn) => { timers.push(fn); return timers.length; },
      clearTimer: () => {},
    });
    if (owner === "tab") ctl.focusTab();
    world.focused = "hidden"; // a background tab finished loading and grabbed focus
    /** A focus event from the stealing view, then the next turn of the event loop. */
    const steal = () => { ctl.focusStolen(); for (const fn of timers.splice(0)) fn(); };
    return { ctl, world, timers, steal };
  }

  test("the visible page (Slack) gets focus back when a ⌘/Ctrl+clicked background tab loads", () => {
    const h = harness("tab");
    h.ctl.focusStolen();
    // Never re-entrantly inside the focus notification: one turn later.
    expect(h.world.focused).toBe("hidden");
    expect(h.timers).toHaveLength(1);
    h.ctl.focusStolen(); // repeated events coalesce
    expect(h.timers).toHaveLength(1);
    for (const fn of h.timers.splice(0)) fn();
    expect(h.world.focused).toBe("tab");
    expect(h.ctl.focusOwner).toBe("tab");
  });

  test("the shell (e.g. the Address Bar) gets focus back when a preloaded Web App loads", () => {
    const h = harness("shell");
    h.steal();
    expect(h.world.focused).toBe("shell");
    expect(h.world.shellFocusCalls).toBe(1);
    // Already focused: no extra shell focus round-trip.
    h.steal();
    expect(h.world.shellFocusCalls).toBe(1);
  });

  test("loop-guarded like every automatic restore", () => {
    const h = harness("shell");
    for (let i = 0; i < 10; i++) { h.world.focused = "hidden"; h.steal(); }
    expect(h.world.shellFocusCalls).toBe(4);
  });

  test("BrowserManager: a hidden tab's focus is handed back by the window hosting it; each window's visible tab keeps it", async () => {
    installMockElectron();
    const proto = (await import("../../electron/browser-manager")).BrowserManager.prototype as unknown as {
      onTabFocus(this: unknown, tab: unknown): void;
    };
    const calls: string[] = [];
    const popCalls: string[] = [];
    // App `app_x` is popped out: its window shows tab 3 (tab 4 is a hidden sub-tab there).
    const popHost = {
      key: "app:app_x", visibleId: 3,
      focus: { tabFocused: (visible: boolean) => popCalls.push(`tabFocused:${visible}`), focusStolen: () => popCalls.push("focusStolen") },
    };
    const self = Object.assign(Object.create(proto), {
      disposed: false, visibleId: 1, popouts: new Map([["app:app_x", popHost]]),
      focus: { tabFocused: (visible: boolean) => calls.push(`tabFocused:${visible}`), focusStolen: () => calls.push("focusStolen") },
      syncTabFocus: () => {},
    });
    const mk = (tabId: number, appId?: string) => ({ info: { tabId, ...(appId && { appId }) } });
    proto.onTabFocus.call(self, mk(1));
    proto.onTabFocus.call(self, mk(2));
    proto.onTabFocus.call(self, mk(3, "app_x"));
    proto.onTabFocus.call(self, mk(4, "app_x"));
    // The main window only hears about its own tabs; the pop-out handles its own the same way.
    expect(calls).toEqual(["tabFocused:true", "focusStolen"]);
    expect(popCalls).toEqual(["tabFocused:true", "focusStolen"]);
  });
});

describe("zero layout shift: nothing transient is laid out in-flow around the native viewport", () => {
  const active = tab({ tabId: 7, url: "https://example.com/docs", paused: true });
  const base = { mode: "live" as const, section: "browser" as const, browserTabs: [active], activeBrowserTabId: 7, browserFindOpen: true };

  test("Helm Desktop: Find card, status pill and Omnibox render into overlay views — the stage holds only the viewport", () => {
    const overlayNative = fakeNative([active], { setOverlay: () => {}, onOverlayAction: () => () => {}, showTabContextMenu: () => {} });
    renderState({ ...base, nativeBrowser: overlayNative.api });
    const html = renderToStaticMarkup(<BrowserView />);
    expect(html).not.toContain("data-find-bar");
    expect(html).not.toContain("data-tab-status");
    expect(html).not.toContain("data-omnibox-suggestions");
    expect(html).not.toContain("data-tab-context");
    const stage = html.slice(html.indexOf("data-browser-stage"));
    expect(stage.indexOf("<div", 1)).toBe(stage.indexOf('<div data-native-tab="7"'));
  });

  test("DOM fallback: Find and status float as absolute cards over the stage; the viewport is the stage's first child", () => {
    renderState({ ...base, nativeBrowser: fakeNative([active]).api });
    const html = renderToStaticMarkup(<BrowserView />);
    expect(html).toMatch(/data-find-bar="true" class="absolute top-2\.5 right-3 z-20 /);
    expect(html).toMatch(/data-tab-status="paused" class="absolute top-2 left-1\/2 z-20 /);
    const stage = html.slice(html.indexOf("data-browser-stage"));
    expect(stage.indexOf("<div", 1)).toBe(stage.indexOf('<div data-native-tab="7"'));
    expect(stage.indexOf('data-native-tab="7"')).toBeLessThan(stage.indexOf("data-find-bar"));
    expect(html).not.toMatch(/shrink-0[^"]*"[^>]*data-find-bar|data-find-bar[^>]*shrink-0/);
  });

  test("Omnibox DOM fallback is an absolute listbox anchored under the address field", () => {
    const html = renderToStaticMarkup(<OmniboxSuggestions anchorRef={{ current: null }} selected={1} onPick={() => {}} onHover={() => {}}
      items={[{ kind: "search", title: "helm", url: "https://duckduckgo.com/?q=helm" }, { kind: "tab", title: "Docs", url: "https://x.dev/", tabId: 3 }]} />);
    expect(html).toMatch(/^<div role="listbox" aria-label="Address suggestions" data-omnibox-suggestions="true" class="absolute top-\[calc\(100%\+4px\)\] right-0 left-0 z-30 /);
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain("Switch to tab");
    expect(renderToStaticMarkup(<OmniboxSuggestions anchorRef={{ current: null }} selected={0} onPick={() => {}} onHover={() => {}} items={[]} />)).toBe("");
    // The address field is the positioning context.
    const view = readFileSync(join(import.meta.dir, "../views/BrowserView.tsx"), "utf8");
    expect(view).toContain('className="field relative flex h-7 min-w-0 flex-1');
  });

  test("tab context menu DOM fallback is a fixed popover (never an in-flow strip)", () => {
    const html = renderToStaticMarkup(<TabContextMenu tab={active} anchor={{ x: 240, y: 48 }} onClose={() => {}} onAction={() => {}}
      entries={tabContextMenuItems({ pinned: false, muted: false, url: active.url, hasOthers: true, hasRight: false, canReopen: true })} />);
    expect(html).toMatch(/data-tab-context-menu="true" style="left:240px;top:48px" class="fixed z-50 /);
    for (const label of ["Reload", "Duplicate", "Pin tab", "Mute site", "Copy URL", "Close tab", "Close other tabs", "Close tabs to the right", "Reopen closed tab"]) {
      expect(html).toContain(`>${label}</button>`);
    }
    expect(html).toMatch(/disabled=""[^>]*>Close tabs to the right</);
  });

  test("sidebar app / sub-tab menus are fixed popovers, not rows inserted into the list", () => {
    const nav = readFileSync(join(import.meta.dir, "../components/SidebarNav.tsx"), "utf8");
    expect(nav).not.toContain("z-30 mt-1 mb-1 flex flex-col");
    expect(nav).toContain('className="fixed z-50 flex flex-col gap-0.5 rounded-lg');
    // App, sub-tab, Browser and Board / Apps menus share PrimaryNav's menu ref; Chat has its own.
    expect(nav.match(/<SidebarMenu ref=\{menuRef\}/g)).toHaveLength(4);
    expect(nav.match(/<SidebarMenu ref=\{chatMenuRef\}/g)).toHaveLength(1);
  });

  test("the overlay page renders untrusted text with textContent only and talks through the preload bridge", () => {
    const html = buildChromeOverlayHtml();
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("background: transparent");
    expect(html).toContain("if (bridge) bridge.onState(render);");
    // innerHTML is only ever assigned trusted icon SVG constants.
    for (const match of html.matchAll(/innerHTML = ([^;]+);/g)) expect(match[1]).toMatch(/^(ICONS\[kind\]|state\.paused \? ICONS\.\w+ : ICONS\.\w+)$/);
    expect(html).toContain('row.appendChild(el("span", "title", String(item.title || "")));');
    const preload = readFileSync(join(import.meta.dir, "../../electron/overlay-preload.ts"), "utf8");
    expect(preload).toContain('contextBridge.exposeInMainWorld("helmOverlay"');
  });
});
