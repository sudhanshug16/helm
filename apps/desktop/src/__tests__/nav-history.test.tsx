import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { nowIso, PodBrowserTab, type WebApp } from "@helm/protocol";
import {
  AppShell, handleBrowserShortcut, handleNavHistoryKey, handleNavMouseButton, navButtonTitle, NavHistoryButtons, runNavHistory,
} from "../components/AppShell";
import {
  deepActiveElement, EMPTY_NAV_HISTORY, isEditableElement, locationOf, NAV_DEDUPE_MS, NAV_HISTORY_LIMIT, navAppCommand, NavCommandDeduper,
  navHistoryKey, navKeyScope, navLocationLabel, navMouseButton, navShortcutLabel, navSwipe, peekNavHistory, recordNavLocation, resolveNavLocation,
  resolveNavScope, stepNavHistory, type NavCommandSource, type NavDirection, type NavHistory, type NavLocation, type NavWorld,
} from "../lib/nav-history";
import { navButtonState, navTab, startNavHistoryTracking, useHelmStore, type HelmState } from "../store/useHelmStore";
import { installMockElectron } from "./mock-electron";

const serverState = useHelmStore.getInitialState();
const initial: HelmState = { ...serverState };
let stopTracking: (() => void) | undefined;
/** Other test files share this process's store: start every test from a clean navigation state. */
const cleanNav: Partial<HelmState> = {
  section: "board", taskId: undefined, threadId: undefined, agentRoleId: undefined, activeAppId: undefined, activeAppTabs: {},
  activeBrowserTabId: undefined, settingsTab: "general", browserTabs: [], webApps: [], poppedOutApps: [], overlayModalCount: 0, navHistory: EMPTY_NAV_HISTORY,
};
beforeEach(() => {
  Object.assign(serverState, cleanNav);
  useHelmStore.setState(cleanNav);
});
afterEach(() => {
  stopTracking?.();
  stopTracking = undefined;
  Object.assign(serverState, initial);
  useHelmStore.setState(initial, true);
});

/** SSR renders read zustand's server snapshot (the initial state object), so patch that for render tests. */
function renderState(patch: Partial<HelmState>) {
  Object.assign(serverState, patch);
  useHelmStore.setState(patch);
}

const tab = (overrides: Partial<PodBrowserTab> & { tabId: number }): PodBrowserTab =>
  PodBrowserTab.parse({ url: "https://example.com/", title: "Example", ...overrides });
const webApp = (id: string, name: string): WebApp => ({ id, name, url: `https://${id}.example.com/`, order: 0, createdAt: nowIso() });

const world = (patch: Partial<NavWorld> = {}): NavWorld => ({
  webApps: [webApp("app_slack", "Slack")], browserTabs: [tab({ tabId: 1, appId: "app_slack" }), tab({ tabId: 7, title: "PR #1" })],
  tasks: [{ id: "task_1", title: "Ship it" }], roles: [{ id: "agent_1", name: "Builder" }], threads: [{ id: "thread_1" }], ...patch,
});

const at = (...entries: NavLocation[]): NavHistory => ({ entries, index: entries.length - 1 });
const board: NavLocation = { section: "board" };
const inbox: NavLocation = { section: "inbox" };
const browser7: NavLocation = { section: "browser", browserTabId: 7 };
const slack: NavLocation = { section: "app", appId: "app_slack", tabId: 1 };

/* ------------------------------------------------------------------------ */
/* 1. The history stack                                                     */
/* ------------------------------------------------------------------------ */

describe("nav history stack", () => {
  test("records navigations, collapses consecutive duplicates and fills in refinements in place", () => {
    let history = recordNavLocation(EMPTY_NAV_HISTORY, board);
    history = recordNavLocation(history, board);
    expect(history).toEqual({ entries: [board], index: 0 });
    history = recordNavLocation(history, { section: "browser" });
    // The Browser's tabs loaded: same place, now with its tab id — no extra Back step.
    history = recordNavLocation(history, browser7);
    expect(history).toEqual({ entries: [board, browser7], index: 1 });
    // An agent whose thread appears later.
    history = recordNavLocation(history, { section: "agents", roleId: "agent_1" });
    history = recordNavLocation(history, { section: "agents", roleId: "agent_1", threadId: "thread_1" });
    expect(history.entries).toHaveLength(3);
    expect(history.entries[2]).toEqual({ section: "agents", roleId: "agent_1", threadId: "thread_1" });
  });

  test("back / forward move through entries; a new navigation drops the forward branch", () => {
    const w = world();
    let history = at(board, browser7, inbox);
    let step = stepNavHistory(history, "back", w, inbox);
    expect(step.target).toEqual(browser7);
    history = step.history;
    step = stepNavHistory(history, "back", w, browser7);
    expect(step.target).toEqual(board);
    history = step.history;
    expect(history.index).toBe(0);
    step = stepNavHistory(history, "forward", w, board);
    expect(step.target).toEqual(browser7);
    history = recordNavLocation(step.history, { section: "memory" });
    expect(history).toEqual({ entries: [board, browser7, { section: "memory" }], index: 2 });
    expect(peekNavHistory(history, "forward", w, { section: "memory" })).toBeUndefined();
  });

  test("keeps at most NAV_HISTORY_LIMIT entries (oldest dropped)", () => {
    let history = EMPTY_NAV_HISTORY;
    for (let i = 0; i < NAV_HISTORY_LIMIT + 25; i++) history = recordNavLocation(history, { section: "board", taskId: `task_${i}` });
    expect(history.entries).toHaveLength(NAV_HISTORY_LIMIT);
    expect(history.index).toBe(NAV_HISTORY_LIMIT - 1);
    expect(history.entries[0]).toEqual({ section: "board", taskId: "task_25" });
  });

  test("skips and prunes closed Browser tabs, deleted Web Apps and removed agents — never lands on a broken screen", () => {
    const w = world({ webApps: [], browserTabs: [tab({ tabId: 8, title: "Docs" })], roles: [] });
    const history = at(inbox, slack, { section: "agents", roleId: "agent_1" }, browser7, { section: "browser", browserTabId: 8 });
    const step = stepNavHistory(history, "back", w, { section: "browser", browserTabId: 8 });
    expect(step.target).toEqual(inbox);
    expect(step.history).toEqual({ entries: [inbox, { section: "browser", browserTabId: 8 }], index: 0 });
    // Nothing left to go back to.
    expect(stepNavHistory(step.history, "back", w, inbox).target).toBeUndefined();
  });

  test("degrades a deleted task, a removed thread and a closed Web App sub-tab to their parent", () => {
    const w = world({ tasks: [], threads: [], browserTabs: [tab({ tabId: 2, appId: "app_slack" })], activeAppTabs: { app_slack: 2 } });
    expect(resolveNavLocation({ section: "board", taskId: "task_gone" }, w)).toEqual(board);
    expect(resolveNavLocation({ section: "agents", roleId: "agent_1", threadId: "thread_gone" }, w)).toEqual({ section: "agents", roleId: "agent_1" });
    expect(resolveNavLocation(slack, w)).toEqual({ section: "app", appId: "app_slack", tabId: 2 });
    // Shipped / archived tasks loaded for Board's history still count.
    expect(resolveNavLocation({ section: "board", taskId: "task_9" }, { ...w, history: { shipped: [{ id: "task_9", title: "Old" }] } }))
      .toEqual({ section: "board", taskId: "task_9" });
    // A degraded entry equal to where you are is skipped, not a no-op step.
    const history = at(inbox, { section: "board", taskId: "task_gone" }, board);
    expect(stepNavHistory(history, "back", w, board).target).toEqual(inbox);
  });

  test("labels name the destination", () => {
    const w = world();
    expect(navLocationLabel(slack, w)).toBe("Slack");
    expect(navLocationLabel(browser7, w)).toBe("PR #1");
    expect(navLocationLabel({ section: "board", taskId: "task_1" }, w)).toBe("Ship it");
    expect(navLocationLabel({ section: "agents", roleId: "agent_1" }, w)).toBe("Builder");
    expect(navLocationLabel({ section: "settings", settingsTab: "updates" }, w)).toBe("Settings → Updates");
    expect(navLocationLabel({ section: "macros" }, w)).toBe("Apps");
  });

  test("locationOf reads the store's navigation fields", () => {
    const tabs = [tab({ tabId: 1, appId: "app_slack" }), tab({ tabId: 3, appId: "app_slack" }), tab({ tabId: 7 })];
    expect(locationOf({ section: "app", activeAppId: "app_slack", activeAppTabs: { app_slack: 3 }, browserTabs: tabs })).toEqual({ section: "app", appId: "app_slack", tabId: 3 });
    expect(locationOf({ section: "browser", browserTabs: tabs })).toEqual(browser7);
    expect(locationOf({ section: "board", taskId: "task_1", browserTabs: [] })).toEqual({ section: "board", taskId: "task_1" });
    expect(locationOf({ section: "settings", settingsTab: "pods", browserTabs: [] })).toEqual({ section: "settings", settingsTab: "pods" });
  });
});

/* ------------------------------------------------------------------------ */
/* 2. Two scopes: the app stack vs. a tab's own page history                */
/* ------------------------------------------------------------------------ */

describe("app stack vs. tab history", () => {
  test("scope resolution: ⌘[ / ⌘] always the app stack; contextual inputs follow the page on screen", () => {
    expect(navKeyScope("bracket")).toBe("app");
    expect(navKeyScope("arrow")).toBe("auto");
    expect(navKeyScope("media")).toBe("auto");
    expect(resolveNavScope("app", true)).toBe("app");
    expect(resolveNavScope("tab", false)).toBe("tab");
    expect(resolveNavScope("auto", true)).toBe("tab");
    expect(resolveNavScope("auto", false)).toBe("app");
  });

  test("navTab: a Browser / Web App page on screen; none on native views, the Browser start page or a popped-out app", () => {
    const tabs = [tab({ tabId: 1, appId: "app_slack" }), tab({ tabId: 7 })];
    const state = (patch: Partial<HelmState>) => ({ ...useHelmStore.getState(), browserTabs: tabs, ...patch }) as HelmState;
    expect(navTab(state({ section: "browser" }))?.tabId).toBe(7);
    expect(navTab(state({ section: "app", activeAppId: "app_slack" }))?.tabId).toBe(1);
    expect(navTab(state({ section: "board" }))).toBeUndefined();
    expect(navTab(state({ section: "browser", browserTabs: [tabs[0]!] }))).toBeUndefined(); // start page
    expect(navTab(state({ section: "app", activeAppId: "app_slack", poppedOutApps: ["app_slack"] }))).toBeUndefined();
  });

  /** A Browser tab with a real page history the fake `navigateBrowserTab` walks. */
  function fakeBrowser(urls: string[]) {
    const page = { urls, index: 0 };
    const sync = () => {
      const pr = tab({ tabId: 7, url: page.urls[page.index]!, title: `PR #${page.index + 1}`, canGoBack: page.index > 0, canGoForward: page.index < page.urls.length - 1 });
      useHelmStore.setState((state) => ({ browserTabs: [...state.browserTabs.filter((item) => item.tabId !== 7), pr] }));
      return pr;
    };
    const pageMoves: string[] = [];
    useHelmStore.setState({
      mode: "live",
      navigateBrowserTab: async (input) => {
        if (input.action) pageMoves.push(input.action);
        if (input.action === "back" && page.index > 0) page.index--;
        else if (input.action === "forward" && page.index < page.urls.length - 1) page.index++;
        else if (input.url) { page.urls = [...page.urls.slice(0, page.index + 1), input.url]; page.index++; }
        return sync();
      },
      updateBrowserTab: async () => sync(),
    });
    sync();
    return { page, pageMoves, visit: (url: string) => void useHelmStore.getState().navigateBrowserTab({ tabId: 7, url }) };
  }

  test("sidebar Back never touches the page: Board → Browser tab (canGoBack) → Back lands straight on Board", () => {
    const { page, pageMoves, visit } = fakeBrowser(["https://github.com/pr/1"]);
    stopTracking = startNavHistoryTracking();
    const store = () => useHelmStore.getState();
    store().openBrowser(7);
    visit("https://github.com/pr/2");
    expect(store().browserTabs.find((item) => item.tabId === 7)?.canGoBack).toBe(true);
    // Page history inside the tab is not an app-stack step.
    expect(store().navHistory.entries).toEqual([board, browser7]);
    // The sidebar reflects only the app stack.
    expect(navButtonState(store())).toEqual({ canBack: true, canForward: false, backLabel: "Board" });

    expect(runNavHistory("back", store())).toBe(true);
    expect(store().section).toBe("board");
    expect(page.index).toBe(1);
    expect(pageMoves).toEqual([]);
    expect(navButtonState(store())).toEqual({ canBack: false, canForward: true, forwardLabel: "PR #2" });

    runNavHistory("forward", store());
    expect([store().section, store().activeBrowserTabId, page.index]).toEqual(["browser", 7, 1]);
    expect(pageMoves).toEqual([]);
    // Forward is not offered by the page's canGoForward either.
    expect(navButtonState(store()).canForward).toBe(false);
    // The restores were not recorded as new steps.
    expect(store().navHistory).toEqual({ entries: [board, browser7], index: 1 });
  });

  test("tab scope walks only the page and is a no-op at its ends (never falls out to the app stack)", () => {
    const { page, visit } = fakeBrowser(["https://github.com/pr/1"]);
    stopTracking = startNavHistoryTracking();
    const store = () => useHelmStore.getState();
    store().openBrowser(7);
    visit("https://github.com/pr/2");
    expect(runNavHistory("back", store(), "tab")).toBe(true);
    expect([store().section, page.index]).toEqual(["browser", 0]);
    // At its first page: Back again stays put — Board is never reached.
    expect(runNavHistory("back", store(), "tab")).toBe(true);
    expect([store().section, page.index]).toEqual(["browser", 0]);
    expect(store().goTabHistory("back")).toBe(false);
    expect(runNavHistory("forward", store(), "auto")).toBe(true);
    expect(page.index).toBe(1);
    expect(runNavHistory("forward", store(), "auto")).toBe(true);
    expect([store().section, page.index]).toEqual(["browser", 1]);
    expect(store().navHistory).toEqual({ entries: [board, browser7], index: 1 });
  });

  test("auto scope on a native view steps the app stack; on a Web App page it steps that page", () => {
    useHelmStore.setState({
      mode: "live", webApps: [webApp("app_slack", "Slack")], browserTabs: [tab({ tabId: 1, appId: "app_slack", canGoBack: true })],
      updateBrowserTab: async () => tab({ tabId: 1 }),
    });
    const pageMoves: string[] = [];
    useHelmStore.setState({ navigateBrowserTab: async (input) => { pageMoves.push(`${input.tabId}:${input.action}`); return tab({ tabId: 1 }); } });
    stopTracking = startNavHistoryTracking();
    const store = () => useHelmStore.getState();
    store().openWebApp("app_slack");
    store().navigate("inbox");
    runNavHistory("back", store(), "auto");
    expect([store().section, store().activeAppId]).toEqual(["app", "app_slack"]);
    expect(pageMoves).toEqual([]);
    runNavHistory("back", store(), "auto");
    expect(store().section).toBe("app");
    expect(pageMoves).toEqual(["1:back"]);
    // ⌘[ (app scope) from the same Web App page leaves it for Board.
    runNavHistory("back", store(), "app");
    expect(store().section).toBe("board");
    expect(pageMoves).toEqual(["1:back"]);
  });

  test("restores Web App sub-tabs, task detail, agents and Settings sub-pages", () => {
    useHelmStore.setState({
      mode: "live", webApps: [webApp("app_slack", "Slack")], browserTabs: [tab({ tabId: 1, appId: "app_slack" }), tab({ tabId: 2, appId: "app_slack" })],
      tasks: [{ id: "task_1", title: "Ship it" }] as unknown as HelmState["tasks"], roles: [{ id: "agent_1", name: "Builder" }] as unknown as HelmState["roles"],
      updateBrowserTab: async () => tab({ tabId: 1 }),
    });
    stopTracking = startNavHistoryTracking();
    const store = () => useHelmStore.getState();
    store().openWebApp("app_slack", 2);
    store().openTask("task_1" as never);
    store().openAgent("agent_1" as never);
    store().openSettings("updates");
    runNavHistory("back", store());
    expect(store().section).toBe("agents");
    expect(store().agentRoleId).toBe("agent_1" as never);
    runNavHistory("back", store());
    expect([store().section, store().taskId]).toEqual(["board", "task_1" as never]);
    runNavHistory("back", store());
    expect([store().section, store().activeAppId, store().activeAppTabs.app_slack]).toEqual(["app", "app_slack", 2]);
    runNavHistory("forward", store());
    runNavHistory("forward", store());
    runNavHistory("forward", store());
    expect([store().section, store().settingsTab]).toEqual(["settings", "updates"]);
  });

  test("a closed tab or deleted Web App in between is skipped; nothing moves while a modal is open or offline", () => {
    useHelmStore.setState({ mode: "live", webApps: [webApp("app_slack", "Slack")], browserTabs: [tab({ tabId: 1, appId: "app_slack" }), tab({ tabId: 7 })], updateBrowserTab: async () => tab({ tabId: 7 }) });
    stopTracking = startNavHistoryTracking();
    const store = () => useHelmStore.getState();
    store().openWebApp("app_slack");
    store().openBrowser(7);
    store().navigate("inbox");
    useHelmStore.setState({ browserTabs: [tab({ tabId: 1, appId: "app_slack" })], webApps: [] });
    expect(navButtonState(store())).toMatchObject({ canBack: true, backLabel: "Board" });
    useHelmStore.setState({ overlayModalCount: 1 });
    expect(runNavHistory("back", store())).toBe(false);
    useHelmStore.setState({ overlayModalCount: 0 });
    runNavHistory("back", store());
    expect(store().section).toBe("board");
    expect(store().navHistory.entries).toEqual([board, inbox]);
    useHelmStore.setState({ mode: "offline" });
    expect(runNavHistory("forward", store())).toBe(false);
  });
});

/* ------------------------------------------------------------------------ */
/* 3. Keyboard shortcuts                                                    */
/* ------------------------------------------------------------------------ */

const key = (k: string, mods: Partial<{ meta: boolean; ctrl: boolean; alt: boolean; shift: boolean }> = {}) => ({
  key: k, metaKey: !!mods.meta, ctrlKey: !!mods.ctrl, altKey: !!mods.alt, shiftKey: !!mods.shift,
});

describe("Back / Forward keys", () => {
  test("macOS: ⌘[ ⌘] (bracket) and ⌘← ⌘→ (arrow); nothing with Shift / Ctrl / Alt", () => {
    expect(navHistoryKey(key("[", { meta: true }), true)).toEqual({ direction: "back", kind: "bracket" });
    expect(navHistoryKey(key("]", { meta: true }), true)).toEqual({ direction: "forward", kind: "bracket" });
    expect(navHistoryKey(key("ArrowLeft", { meta: true }), true)).toEqual({ direction: "back", kind: "arrow" });
    expect(navHistoryKey(key("ArrowRight", { meta: true }), true)).toEqual({ direction: "forward", kind: "arrow" });
    expect(navHistoryKey(key("ArrowLeft", { meta: true, shift: true }), true)).toBeUndefined(); // select to line start
    expect(navHistoryKey(key("ArrowLeft", { alt: true }), true)).toBeUndefined(); // word left on macOS
    expect(navHistoryKey(key("[", { ctrl: true }), true)).toBeUndefined();
  });

  test("Linux / Windows: Alt+← Alt+→ (arrow), Ctrl+[ Ctrl+] (bracket), BrowserBack / BrowserForward (media)", () => {
    expect(navHistoryKey(key("ArrowLeft", { alt: true }), false)).toEqual({ direction: "back", kind: "arrow" });
    expect(navHistoryKey(key("ArrowRight", { alt: true }), false)).toEqual({ direction: "forward", kind: "arrow" });
    expect(navHistoryKey(key("[", { ctrl: true }), false)).toEqual({ direction: "back", kind: "bracket" });
    expect(navHistoryKey(key("BrowserBack"), false)).toEqual({ direction: "back", kind: "media" });
    expect(navHistoryKey(key("BrowserForward"), true)).toEqual({ direction: "forward", kind: "media" });
    expect(navHistoryKey(key("ArrowLeft", { ctrl: true }), false)).toBeUndefined(); // word left
    expect(navHistoryKey(key("ArrowLeft", { meta: true }), false)).toBeUndefined(); // Super / Win + ← snaps windows
    expect(navHistoryKey(key("ArrowLeft", { alt: true, ctrl: true }), false)).toBeUndefined();
  });

  test("shortcut labels: ⌘[ / Ctrl+[ for the app stack, ⌘← / Alt+← for tab history", () => {
    expect(navShortcutLabel("back", true)).toBe("⌘←");
    expect(navShortcutLabel("forward", false)).toBe("Alt+→");
    expect(navShortcutLabel("back", true, "tab")).toBe("⌘←");
    expect(navShortcutLabel("back", true, "app")).toBe("⌘[");
    expect(navShortcutLabel("forward", true, "app")).toBe("⌘]");
    expect(navShortcutLabel("back", false, "app")).toBe("Ctrl+[");
    expect(navShortcutLabel("forward", false, "app")).toBe("Ctrl+]");
  });

  describe("shell (AppShell keydown)", () => {
    const realHTMLElement = (globalThis as { HTMLElement?: unknown }).HTMLElement;
    /** Minimal DOM element stand-in: `isEditing` checks `instanceof HTMLElement` + `closest(...)`. */
    class FakeElement { constructor(readonly editable: boolean) {} closest() { return this.editable ? this : null; } }
    beforeAll(() => { (globalThis as { HTMLElement?: unknown }).HTMLElement = FakeElement; });
    afterAll(() => { (globalThis as { HTMLElement?: unknown }).HTMLElement = realHTMLElement; });

    /** App-stack steps are logged as "back" / "forward", tab-history steps as "tab:back" / "tab:forward". */
    const live = () => {
      const moves: string[] = [];
      useHelmStore.setState({
        mode: "live", goBack: () => { moves.push("back"); return true; }, goForward: () => { moves.push("forward"); return true; },
        goTabHistory: (direction) => { moves.push(`tab:${direction}`); return true; },
      });
      return moves;
    };
    const onBrowserPage = () => useHelmStore.setState({ section: "browser", browserTabs: [tab({ tabId: 7, canGoBack: true })], activeBrowserTabId: 7 });
    const onSlackPage = () => useHelmStore.setState({ section: "app", activeAppId: "app_slack", browserTabs: [tab({ tabId: 1, appId: "app_slack", canGoBack: true })] });
    const press = (k: ReturnType<typeof key>, opts: { editing?: boolean; mac?: boolean; defaultPrevented?: boolean } = {}) =>
      handleNavHistoryKey({ ...k, target: new FakeElement(!!opts.editing) as unknown as EventTarget, defaultPrevented: opts.defaultPrevented },
        useHelmStore.getState(), opts.mac ?? true, undefined);

    test("native views: ⌘← / ⌘→ step the app stack outside text fields, but move the caret in Search, Composer and the address bar", () => {
      const moves = live();
      expect(press(key("ArrowLeft", { meta: true }))).toBe(true);
      expect(press(key("ArrowRight", { meta: true }))).toBe(true);
      expect(press(key("ArrowLeft", { meta: true }), { editing: true })).toBe(false);
      expect(press(key("ArrowRight", { meta: true }), { editing: true })).toBe(false);
      expect(moves).toEqual(["back", "forward"]);
    });

    test("Browser / Web App page on screen: ⌘← / ⌘→ step only that page's history; ⌘[ / ⌘] still step the app stack", () => {
      const moves = live();
      onBrowserPage();
      expect(press(key("ArrowLeft", { meta: true }))).toBe(true);
      expect(press(key("ArrowRight", { meta: true }))).toBe(true);
      expect(press(key("[", { meta: true }))).toBe(true);
      onSlackPage();
      expect(press(key("ArrowLeft", { alt: true }), { mac: false })).toBe(true);
      expect(press(key("]", { ctrl: true }), { mac: false })).toBe(true);
      expect(moves).toEqual(["tab:back", "tab:forward", "back", "tab:back", "forward"]);
    });

    test("Browser start page (no tab) counts as a native view", () => {
      const moves = live();
      useHelmStore.setState({ section: "browser", browserTabs: [] });
      expect(press(key("ArrowLeft", { meta: true }))).toBe(true);
      expect(moves).toEqual(["back"]);
    });

    test("⌘[ / ⌘] work even while typing; a control that handled the key keeps it", () => {
      const moves = live();
      expect(press(key("[", { meta: true }), { editing: true })).toBe(true);
      expect(press(key("]", { meta: true }))).toBe(true);
      expect(press(key("[", { meta: true }), { defaultPrevented: true })).toBe(false);
      expect(moves).toEqual(["back", "forward"]);
    });

    test("Linux / Windows: Alt+← / Alt+→ outside text fields; BrowserBack goes through the main process in Helm Desktop", () => {
      const moves = live();
      expect(press(key("ArrowLeft", { alt: true }), { mac: false })).toBe(true);
      expect(press(key("ArrowRight", { alt: true }), { mac: false, editing: true })).toBe(false);
      expect(press(key("BrowserForward"), { mac: false })).toBe(true);
      expect(moves).toEqual(["back", "forward"]);
      onBrowserPage();
      expect(press(key("BrowserBack"), { mac: false })).toBe(true);
      expect(moves).toEqual(["back", "forward", "tab:back"]);
      moves.length = 0;
      const inputs: [NavDirection, NavCommandSource][] = [];
      const bridge = { navHistory: { input: (d: NavDirection, s: NavCommandSource) => { inputs.push([d, s]); }, onCommand: () => () => {} } };
      expect(handleNavHistoryKey({ ...key("BrowserBack"), target: null }, useHelmStore.getState(), false, bridge)).toBe(true);
      expect(inputs).toEqual([["back", "media-key"]]);
      expect(moves).toEqual([]);
    });

    test("ignored while a modal is open or before the shell is live", () => {
      const moves = live();
      useHelmStore.setState({ overlayModalCount: 1 });
      expect(press(key("[", { meta: true }))).toBe(false);
      useHelmStore.setState({ overlayModalCount: 0, mode: "connecting" });
      expect(press(key("[", { meta: true }))).toBe(false);
      expect(moves).toEqual([]);
    });

    test("the shell's ⌘[ / ⌘] browser shortcut steps the app stack, never the page", () => {
      const moves = live();
      onBrowserPage();
      expect(handleBrowserShortcut("[", useHelmStore.getState())).toBe(true);
      expect(handleBrowserShortcut("]", useHelmStore.getState())).toBe(true);
      expect(moves).toEqual(["back", "forward"]);
    });
  });

  test("tab preload: only non-editable focus takes ⌘← / Alt+← (inputs, textareas, contenteditable, ARIA textboxes, iframes, shadow DOM)", () => {
    const el = (tagName: string, extra: Record<string, unknown> = {}) => ({ tagName, getAttribute: (name: string) => (extra[name] as string) ?? null, ...extra });
    expect(isEditableElement(el("INPUT", { type: "text" }))).toBe(true);
    expect(isEditableElement(el("INPUT", { type: "search" }))).toBe(true);
    expect(isEditableElement(el("INPUT", { type: "range" }))).toBe(true);
    expect(isEditableElement(el("INPUT", { type: "checkbox" }))).toBe(false);
    expect(isEditableElement(el("TEXTAREA"))).toBe(true);
    expect(isEditableElement(el("SELECT"))).toBe(true);
    expect(isEditableElement(el("IFRAME"))).toBe(true);
    expect(isEditableElement(el("DIV", { isContentEditable: true }))).toBe(true); // Slack's composer
    expect(isEditableElement(el("DIV", { role: "textbox" }))).toBe(true);
    expect(isEditableElement(el("DIV", { role: "slider" }))).toBe(true);
    expect(isEditableElement(el("BODY"))).toBe(false);
    expect(isEditableElement(el("BUTTON"))).toBe(false);
    expect(isEditableElement(null)).toBe(false);
    const inner = el("TEXTAREA");
    const host = { ...el("MY-EDITOR"), shadowRoot: { activeElement: inner } };
    expect(deepActiveElement({ activeElement: host })).toBe(inner);
    expect(deepActiveElement({ activeElement: el("BODY") })).toMatchObject({ tagName: "BODY" });
  });

  test("tab preload wiring: arrow keys only outside editable focus and when the page did not handle them; mouse buttons on mouseup", () => {
    const preload = readFileSync(join(import.meta.dir, "..", "..", "electron/tab-preload.ts"), "utf8");
    expect(preload).toContain('nav.kind !== "arrow" || event.defaultPrevented || event.isComposing');
    expect(preload).toContain("isEditableElement(target) || isEditableElement(deepActiveElement(document))");
    expect(preload).toContain('window.addEventListener("mouseup"');
    expect(preload).toContain("IPC.tabNavHistory");
  });
});

/* ------------------------------------------------------------------------ */
/* 4. Mouse buttons, app-command, swipe and de-duplication                  */
/* ------------------------------------------------------------------------ */

describe("mouse Back / Forward buttons, app-command and swipe", () => {
  test("button / command / swipe mapping", () => {
    expect([navMouseButton(3), navMouseButton(4), navMouseButton(0), navMouseButton(1), navMouseButton(2)]).toEqual(["back", "forward", undefined, undefined, undefined]);
    expect([navAppCommand("browser-backward"), navAppCommand("browser-forward"), navAppCommand("media-play-pause")]).toEqual(["back", "forward", undefined]);
    expect([navSwipe("left"), navSwipe("right"), navSwipe("up")]).toEqual(["back", "forward", undefined]);
  });

  test("deduper: a page/shell mouseup and its app-command twin count once, in either order; repeated clicks all count", () => {
    const dedupe = new NavCommandDeduper();
    expect(dedupe.accept("back", "mouse", 1000)).toBe(true);
    expect(dedupe.accept("back", "app-command", 1010)).toBe(false);
    // Second click (app-command first this time).
    expect(dedupe.accept("back", "app-command", 1100)).toBe(true);
    expect(dedupe.accept("back", "mouse", 1120)).toBe(false);
    // Fast double-click reported by one source only (macOS: no app-command).
    expect(dedupe.accept("forward", "mouse", 2000)).toBe(true);
    expect(dedupe.accept("forward", "mouse", 2050)).toBe(true);
    // Different direction is never a twin; outside the window it is a new press.
    expect(dedupe.accept("back", "app-command", 2060)).toBe(true);
    expect(dedupe.accept("back", "mouse", 2060 + NAV_DEDUPE_MS + 1)).toBe(true);
    // Keyboard / buttons / swipes are never de-duplicated (key auto-repeat keeps stepping).
    expect(dedupe.accept("back", "keyboard", 3000)).toBe(true);
    expect(dedupe.accept("back", "keyboard", 3001)).toBe(true);
    // BrowserBack key + its app-command twin (Windows).
    expect(dedupe.accept("back", "media-key", 4000)).toBe(true);
    expect(dedupe.accept("back", "app-command", 4005)).toBe(false);
  });

  test("shell mouse buttons go through the main process in Helm Desktop, run directly (contextual) in a browser", () => {
    const moves: string[] = [];
    useHelmStore.setState({
      mode: "live", goBack: () => { moves.push("back"); return true; }, goForward: () => { moves.push("forward"); return true; },
      goTabHistory: (direction) => { moves.push(`tab:${direction}`); return true; },
    });
    const inputs: [NavDirection, NavCommandSource][] = [];
    const bridge = { navHistory: { input: (d: NavDirection, s: NavCommandSource) => { inputs.push([d, s]); }, onCommand: () => () => {} } };
    expect(handleNavMouseButton(3, useHelmStore.getState(), bridge)).toBe(true);
    expect(handleNavMouseButton(4, useHelmStore.getState(), bridge)).toBe(true);
    expect(handleNavMouseButton(0, useHelmStore.getState(), bridge)).toBe(false);
    expect(inputs).toEqual([["back", "mouse"], ["forward", "mouse"]]);
    expect(moves).toEqual([]);
    expect(handleNavMouseButton(3, useHelmStore.getState(), undefined)).toBe(true);
    expect(moves).toEqual(["back"]);
    useHelmStore.setState({ section: "browser", browserTabs: [tab({ tabId: 7 })] });
    expect(handleNavMouseButton(4, useHelmStore.getState(), undefined)).toBe(true);
    expect(moves).toEqual(["back", "tab:forward"]);
  });

  test("main.ts wires app-command (Windows / Linux) and swipe (macOS) on the main window, and both IPC channels", () => {
    const main = readFileSync(join(import.meta.dir, "..", "..", "electron/main.ts"), "utf8");
    expect(main).toContain('win.on("app-command"');
    expect(main).toContain('browserManager?.handleHistoryCommand(direction, "app-command", { scope: "auto" })');
    expect(main).toContain('browserManager?.handleHistoryCommand(direction, "swipe", { scope: "auto" })');
    expect(main).toContain('win.on("swipe"');
    expect(main).toContain("IPC.tabNavHistory");
    expect(main).toContain("IPC.navHistoryInput");
  });

  describe("BrowserManager (main process)", () => {
    installMockElectron();
    type Proto = {
      handleInput(this: unknown, tab: unknown, event: { preventDefault(): void }, input: Record<string, unknown>): void;
      handleHistoryCommand(this: unknown, direction: NavDirection, source: NavCommandSource, opts?: { scope?: string; tab?: unknown }): string;
      handleTabNavHistory(this: unknown, sender: unknown, raw: Record<string, unknown>): void;
    };
    let proto: Proto;
    const realPlatform = process.platform;
    beforeAll(async () => {
      proto = (await import("../../electron/browser-manager")).BrowserManager.prototype as unknown as Proto;
    });
    afterAll(() => { Object.defineProperty(process, "platform", { value: realPlatform }); });

    function harness(opts: { canGoBack?: boolean; canGoForward?: boolean; visible?: boolean; poppedOut?: boolean; platform?: NodeJS.Platform } = {}) {
      Object.defineProperty(process, "platform", { value: opts.platform ?? "linux" });
      const sent: { channel: string; payload: unknown }[] = [];
      const pageMoves: NavDirection[] = [];
      const contents = {
        isDestroyed: () => false, isLoading: () => false,
        navigationHistory: {
          canGoBack: () => !!opts.canGoBack, canGoForward: () => !!opts.canGoForward,
          goBack: () => { pageMoves.push("back"); }, goForward: () => { pageMoves.push("forward"); },
        },
      };
      const tab = { info: { tabId: 7, url: "https://github.com/pr/2", ...(opts.poppedOut && { appId: "app_slack" }) }, view: { webContents: contents } };
      // A popped-out Web App: its own shell window shows tab 7 (the main window shows nothing).
      const popWin = { isDestroyed: () => false, webContents: { send: (channel: string, payload: unknown) => sent.push({ channel, payload }) } };
      const self: Record<string, unknown> = Object.assign(Object.create(proto), {
        disposed: false,
        visibleId: opts.visible === false || opts.poppedOut ? undefined : 7,
        tabs: new Map([[7, tab]]),
        popouts: new Map(opts.poppedOut ? [["app:app_slack", { key: "app:app_slack", window: popWin, visibleId: 7 }]] : []),
        navDedupe: new NavCommandDeduper(),
        win: { isDestroyed: () => false, webContents: { send: (channel: string, payload: unknown) => sent.push({ channel, payload }) } },
        focusShell: () => {}, setZoom: () => {},
      });
      const press = (input: Partial<{ key: string; meta: boolean; control: boolean; alt: boolean; shift: boolean }>) => {
        let prevented = false;
        proto.handleInput.call(self, tab, { preventDefault: () => { prevented = true; } }, { type: "keyDown", meta: false, control: false, alt: false, shift: false, isAutoRepeat: false, ...input });
        return prevented;
      };
      const command = (direction: NavDirection, source: NavCommandSource, fromTab = false, scope: "app" | "tab" | "auto" = "auto") =>
        proto.handleHistoryCommand.call(self, direction, source, { scope, ...(fromTab && { tab }) });
      const shell = () => sent.filter((item) => item.channel === "helm-nav-history").map((item) => item.payload);
      return { press, command, sent, shell, pageMoves, tab, self };
    }

    test("⌘[ / ⌘] (Ctrl+[ / Ctrl+]) in a focused page always step the app stack, even when the page can go back", () => {
      const mac = harness({ platform: "darwin", canGoBack: true, canGoForward: true });
      expect(mac.press({ key: "[", meta: true })).toBe(true);
      expect(mac.press({ key: "]", meta: true })).toBe(true);
      expect(mac.pageMoves).toEqual([]);
      expect(mac.shell()).toEqual([{ direction: "back" }, { direction: "forward" }]);
      const linux = harness({ canGoBack: true });
      expect(linux.press({ key: "[", control: true })).toBe(true);
      expect(linux.pageMoves).toEqual([]);
      expect(linux.shell()).toEqual([{ direction: "back" }]);
    });

    test("BrowserBack / BrowserForward in a page: that page's history only, no-op at its end", () => {
      const h = harness({ canGoBack: true });
      expect(h.press({ key: "BrowserBack" })).toBe(true);
      expect(h.press({ key: "BrowserForward" })).toBe(true);
      expect(h.pageMoves).toEqual(["back"]);
      expect(h.shell()).toEqual([]);
    });

    test("⌘← / Alt+← are left to the page (its preload checks for text fields first)", () => {
      const mac = harness({ platform: "darwin", canGoBack: true });
      expect(mac.press({ key: "ArrowLeft", meta: true })).toBe(false);
      const linux = harness({ canGoBack: true });
      expect(linux.press({ key: "ArrowLeft", alt: true })).toBe(false);
      expect([...mac.pageMoves, ...linux.pageMoves, ...mac.sent, ...linux.sent]).toEqual([]);
    });

    test("page ⌘← / mouse Back (preload) step only that page; at its first page they are a no-op, not the app stack", () => {
      const inPage = harness({ canGoBack: true });
      proto.handleTabNavHistory.call(inPage.self, inPage.tab.view.webContents, { direction: "back", source: "keyboard" });
      expect(inPage.pageMoves).toEqual(["back"]);
      const atStart = harness({});
      proto.handleTabNavHistory.call(atStart.self, atStart.tab.view.webContents, { direction: "back", source: "keyboard" });
      proto.handleTabNavHistory.call(atStart.self, atStart.tab.view.webContents, { direction: "forward", source: "mouse" });
      expect(atStart.pageMoves).toEqual([]);
      expect(atStart.sent).toEqual([]);
      expect(atStart.command("back", "keyboard", true)).toBe("none");
    });

    test("one thumb-button press reported as page mouseup + window app-command navigates once (either order)", () => {
      const h = harness({ canGoBack: true });
      expect(h.command("back", "mouse", true)).toBe("tab");
      expect(h.command("back", "app-command")).toBe("duplicate");
      expect(h.command("back", "app-command")).toBe("tab");
      expect(h.command("back", "mouse", true)).toBe("duplicate");
      expect(h.pageMoves).toEqual(["back", "back"]);
    });

    test("app-command / swipe / shell mouse with a page on screen: that page only (no-op at its end, never the app stack)", () => {
      const h = harness({ canGoBack: true });
      expect(h.command("back", "app-command")).toBe("tab");
      expect(h.command("forward", "swipe")).toBe("none");
      expect(h.command("forward", "mouse")).toBe("none");
      expect(h.pageMoves).toEqual(["back"]);
      expect(h.shell()).toEqual([]);
    });

    test("app-command / swipe / shell mouse with no page on screen (native view, start page) step the app stack; a hidden tab never moves", () => {
      const h = harness({ visible: false, canGoBack: true });
      expect(h.command("back", "app-command")).toBe("app");
      expect(h.command("forward", "swipe")).toBe("app");
      expect(h.pageMoves).toEqual([]);
      expect(h.shell()).toEqual([{ direction: "back" }, { direction: "forward" }]);
    });

    test("popped-out Web App window: only its own page history, never the main window's", () => {
      const h = harness({ poppedOut: true, canGoForward: true });
      expect(h.command("forward", "app-command", true)).toBe("tab");
      expect(h.command("back", "keyboard", true)).toBe("none");
      // ⌘[ in a pop-out: it has no app stack of its own, and the hidden main window must not change behind it.
      expect(h.command("back", "keyboard", true, "app")).toBe("none");
      expect(h.pageMoves).toEqual(["forward"]);
      expect(h.sent).toEqual([]);
    });

    test("tab preload IPC is validated (known tab, direction, source)", () => {
      const h = harness({ canGoBack: true });
      proto.handleTabNavHistory.call(h.self, h.tab.view.webContents, { direction: "back", source: "keyboard" });
      proto.handleTabNavHistory.call(h.self, h.tab.view.webContents, { direction: "sideways", source: "keyboard" });
      proto.handleTabNavHistory.call(h.self, h.tab.view.webContents, { direction: "back", source: "app-command" });
      proto.handleTabNavHistory.call(h.self, {}, { direction: "back", source: "mouse" });
      expect(h.pageMoves).toEqual(["back"]);
    });
  });
});

/* ------------------------------------------------------------------------ */
/* 5. Sidebar header                                                        */
/* ------------------------------------------------------------------------ */

describe("sidebar header", () => {
  test("no Helm logo or title; Back / Forward buttons sit before the Live / Syncing pill", () => {
    renderState({ mode: "live", streamOnline: true });
    const html = renderToStaticMarkup(<AppShell />);
    const header = html.slice(0, html.indexOf("Search"));
    expect(header).not.toContain(">Helm<");
    expect(header).not.toContain("<img");
    expect(header).toContain("data-drag-region");
    const back = header.indexOf("data-nav-back");
    const forward = header.indexOf("data-nav-forward");
    const pill = header.indexOf(">Live<");
    expect(back).toBeGreaterThan(0);
    expect(forward).toBeGreaterThan(back);
    expect(pill).toBeGreaterThan(forward);
    // Nothing to go back / forward to on a fresh start.
    expect(header).toMatch(/data-nav-back="true" disabled=""/);
    expect(header).toMatch(/data-nav-forward="true" disabled=""/);
  });

  test("segmented ‹ › capsule (chevrons), distinct from the Browser address bar's bare ← → ↻", () => {
    renderState({ mode: "live" });
    const html = renderToStaticMarkup(<NavHistoryButtons />);
    expect(html).toContain("data-nav-capsule");
    expect(html).toMatch(/role="group" aria-label="App navigation"/);
    expect(html).toContain("rounded-md border border-line bg-field/60");
    expect(html).toContain("no-drag");
    expect(html).toContain("lucide-chevron-left");
    expect(html).toContain("lucide-chevron-right");
    expect(html).not.toContain("lucide-arrow-left");
    expect(html).toContain("hover:bg-hover hover:text-fg");
    expect(html).toContain("disabled:opacity-30");
    expect(html).toContain('aria-label="Previous view"');
    expect(html).toContain('aria-label="Next view"');
    // Disabled: scope + shortcut only.
    expect(html).toMatch(/title="Previous view \((⌘\[|Ctrl\+\[)\)"/);
    const browserView = readFileSync(join(import.meta.dir, "..", "views/BrowserView.tsx"), "utf8");
    expect(browserView).toContain("<ArrowLeft size={14} />");
    expect(browserView).toContain("<ArrowRight size={14} />");
    expect(browserView).toContain("<RotateCw size={13} />");
    expect(browserView).toContain('label={`Back in tab (${navShortcutLabel("back", isMac, "tab")})`}');
    expect(browserView).toContain('label={`Forward in tab (${navShortcutLabel("forward", isMac, "tab")})`}');
  });

  test("enabled with destination tooltips when there is app history — never from the tab's own canGoBack", () => {
    renderState({
      mode: "live", section: "inbox", webApps: [webApp("app_slack", "Slack")], browserTabs: [tab({ tabId: 1, appId: "app_slack" })],
      navHistory: { entries: [slack, inbox, board], index: 1 },
    });
    const html = renderToStaticMarkup(<NavHistoryButtons />);
    expect(html).not.toContain(`disabled=""`);
    expect(html).toMatch(/title="Previous view: Slack \((⌘\[|Ctrl\+\[)\)"/);
    expect(html).toMatch(/title="Next view: Board \((⌘\]|Ctrl\+\])\)"/);
    // A Browser page that can go back / forward does not enable the sidebar on a fresh stack.
    renderState({
      section: "browser", browserTabs: [tab({ tabId: 7, canGoBack: true, canGoForward: true })], activeBrowserTabId: 7,
      navHistory: { entries: [browser7], index: 0 },
    });
    const fresh = renderToStaticMarkup(<NavHistoryButtons />);
    expect(fresh).toMatch(/data-nav-back="true" disabled=""/);
    expect(fresh).toMatch(/data-nav-forward="true" disabled=""/);
  });

  test("tooltip wording: scope, destination and per-OS app-stack shortcut", () => {
    const base = { canBack: true, canForward: true };
    expect(navButtonTitle("back", { ...base, backLabel: "Board" }, true)).toBe("Previous view: Board (⌘[)");
    expect(navButtonTitle("forward", { ...base, forwardLabel: "Slack" }, true)).toBe("Next view: Slack (⌘])");
    expect(navButtonTitle("back", { ...base, canBack: false }, false)).toBe("Previous view (Ctrl+[)");
    expect(navButtonTitle("forward", { ...base, canForward: false }, false)).toBe("Next view (Ctrl+])");
  });
});
