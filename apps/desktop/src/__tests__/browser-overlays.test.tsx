import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { nowIso, PodBrowserTab, type WebApp } from "@helm/protocol";
import { PrimaryNav, browserTabCountOf } from "../components/SidebarNav";
import { appTabsAfterOpen, webAppNeedsTab } from "../lib/browser";
import {
  FIND_CARD, OMNIBOX_LIST_PAD, OMNIBOX_ROW_HEIGHT, OMNIBOX_TOP_PAD, OVERLAY_SHADOW_PAD, STATUS_CARD,
  clampOverlayBounds, findCardRect, findOverlayBounds, omniboxCardRect, omniboxOverlayBounds, parseOverlayAction,
  statusCardRect, statusOverlayBounds, tabContextMenuItems, type OverlayRect,
} from "../lib/browser-overlays";
import type { DesktopBrowserApi } from "../lib/desktop-bridge";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { BrowserView, OmniboxSuggestions } from "../views/BrowserView";
import { MenuPopover } from "../components/BrowserTabMenu";
import { storeHarness } from "./helpers/store";

const { serverState, renderState } = storeHarness();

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

  test("only an app with no tab needs one opened", () => {
    expect(webAppNeedsTab([main, sub], "app_slack")).toBe(false);
    expect(webAppNeedsTab([tab({ tabId: 9 })], "app_slack")).toBe(true);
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

    // Opening by app alone resolves to the MAIN tab…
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
});

/* ------------------------------------------------------------------------ */
/* 2. External links → Browser                                               */
/* ------------------------------------------------------------------------ */

describe("External links open in the Browser", () => {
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
    expect(browserRow).toMatch(/data-browser-tab-count="true"[^>]*>2</);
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
    expect(Object.keys(byAction)).toEqual(["split", "reload", "duplicate", "pin", "pin-top-bar", "mute", "copy", "close", "close-others", "close-right", "reopen"]);
    expect(byAction.pin!.label).toBe("Unpin tab");
    expect(byAction["pin-top-bar"]!.label).toBe("Pin to top bar");
    expect(byAction["pin-top-bar"]!.enabled).toBe(false);
    expect(byAction.mute!.label).toBe("Unmute site");
    expect(byAction.copy!.enabled).toBe(false);
    expect(byAction["close-others"]!.enabled).toBe(false);
    expect(byAction["close-right"]!.enabled).toBe(false);
    expect(byAction.reopen!.enabled).toBe(false);
    const open = tabContextMenuItems({ pinned: false, muted: false, url: "https://x.dev/", hasOthers: true, hasRight: true, canReopen: true });
    expect(open.every((item) => item.type === "separator" || item.enabled)).toBe(true);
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
    const stage = html.slice(html.indexOf("data-browser-stage"));
    expect(stage.indexOf("<div", 1)).toBe(stage.indexOf('<div data-native-tab="7"'));
  });

  test("DOM fallback: status floats as an absolute card over the stage; the viewport is the stage's first child", () => {
    renderState({ ...base, nativeBrowser: fakeNative([active]).api });
    const html = renderToStaticMarkup(<BrowserView />);
    expect(html).toMatch(/data-tab-status="paused" class="absolute top-2 left-1\/2 z-20 /);
    const stage = html.slice(html.indexOf("data-browser-stage"));
    expect(stage.indexOf("<div", 1)).toBe(stage.indexOf('<div data-native-tab="7"'));
  });

  test("Omnibox DOM fallback is an absolute listbox anchored under the address field", () => {
    const html = renderToStaticMarkup(<OmniboxSuggestions anchorRef={{ current: null }} selected={1} onPick={() => {}} onHover={() => {}}
      items={[{ kind: "search", title: "helm", url: "https://duckduckgo.com/?q=helm" }, { kind: "tab", title: "Docs", url: "https://x.dev/", tabId: 3 }]} />);
    expect(html).toMatch(/^<div role="listbox" aria-label="Address suggestions" data-omnibox-suggestions="true" class="absolute top-\[calc\(100%\+4px\)\] right-0 left-0 z-30 /);
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain("Switch to tab");
    expect(renderToStaticMarkup(<OmniboxSuggestions anchorRef={{ current: null }} selected={0} onPick={() => {}} onHover={() => {}} items={[]} />)).toBe("");
  });

  test("tab context menu DOM fallback is a fixed popover (never an in-flow strip)", () => {
    const html = renderToStaticMarkup(<MenuPopover kind="tab" label={active.title} anchor={{ x: 240, y: 48 }} onClose={() => {}} onAction={() => {}}
      entries={tabContextMenuItems({ pinned: false, muted: false, url: active.url, hasOthers: true, hasRight: false, canReopen: true })} />);
    expect(html).toMatch(/data-tab-context-menu="true" style="left:240px;top:48px" class="no-drag fixed z-\[70\] /);
    for (const label of ["Reload", "Duplicate", "Pin tab", "Mute site", "Copy URL", "Close tab", "Close other tabs", "Close tabs to the right", "Reopen closed tab"]) {
      expect(html).toContain(`>${label}</button>`);
    }
    expect(html).toMatch(/disabled=""[^>]*>Close tabs to the right</);
  });
});
