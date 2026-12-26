import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { helmAgentTemplate, newId, nowIso, PodBrowserTab, type AgentId, type AgentRole, type WebApp } from "@helm/protocol";
import {
  AppShell,
  askHelmShortcutLabel,
  getSidebarNavButtons,
  handleSectionNumberShortcut,
  macKeys,
  toastPlacement,
  toggleSidebarFromShell,
  trackNavModifier,
} from "../components/AppShell";
import { ChatTabBar } from "../components/ChatTabBar";
import { HorizontalTabBar } from "../components/HorizontalTabBar";
import { ViewHeader } from "../components/ui";
import { deriveActivityView } from "../lib/activity-tracker";
import { isShellShortcut } from "../lib/browser";
import type { DesktopBrowserApi } from "../lib/desktop-bridge";
import { navLocationLabel } from "../lib/nav-history";
import { effectiveNavScope, navDoubleTap } from "../lib/nav-scope";
import { activateNavShortcutTarget, navShortcutKeyForSection } from "../lib/nav-shortcuts";
import {
  defaultPointAskConfig,
  POINT_ASK_STORAGE_KEY,
  savePointAskConfig,
  usePointAskPref,
} from "../lib/point-context";
import {
  isSidebarVisible,
  readSidebarCollapsed,
  SIDEBAR_COLLAPSED_KEY,
  useSidebarPrefs,
} from "../lib/sidebar-prefs";
import { useHelmStore } from "../store/useHelmStore";
import { BrowserView } from "../views/BrowserView";
import { SettingsLayout, SETTINGS_TABS } from "../views/SettingsView";
import { ShortcutsSettings } from "../views/ShortcutsSettings";
import { click, installDom, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";
import { installMockElectron } from "./mock-electron";

const { serverState, initial, renderState } = storeHarness();
const role: AgentRole = { ...helmAgentTemplate(), id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };
const slackApp: WebApp = { id: "app_slack", name: "Slack", url: "https://app.slack.com/", order: 0, createdAt: nowIso() };
const tab = (overrides: Partial<PodBrowserTab> & { tabId: number }): PodBrowserTab =>
  PodBrowserTab.parse({ url: "https://example.com/", title: "Example", ...overrides });

let dom: TestDom;
let previousResizeObserver: typeof globalThis.ResizeObserver | undefined;

const storageEvent = (key: string | null, newValue: string | null = null): Event =>
  Object.assign(new window.Event("storage"), { key, newValue });

const cleanShellState = {
  mode: "live" as const,
  section: "board" as const,
  taskId: undefined,
  webAppModal: undefined,
  projectModal: undefined,
  navShortcutModal: undefined,
  overlayModalCount: 0,
  sidebarPeekOpen: false,
  sidebarFocused: false,
  navModHeld: false,
  roles: [role],
  defaultRoleId: role.id,
  start: async () => {},
  stop: () => {},
};

beforeAll(async () => {
  dom = await installDom();
  previousResizeObserver = globalThis.ResizeObserver;
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

afterEach(async () => {
  await dom.cleanup();
  navDoubleTap.useClock();
  localStorage.clear();
  useSidebarPrefs.setState({ collapsed: true });
  usePointAskPref.getState().setConfig(defaultPointAskConfig());
  Object.assign(serverState, initial);
  useHelmStore.setState(initial, true);
});

afterAll(async () => {
  if (previousResizeObserver) globalThis.ResizeObserver = previousResizeObserver;
  else delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
  await dom.restore();
});

describe("sidebar-prefs persistence and default collapsed state", () => {
  test("defaults to collapsed: true when unset, persists on/off, and syncs across windows via storage event", async () => {
    localStorage.removeItem(SIDEBAR_COLLAPSED_KEY);
    expect(readSidebarCollapsed()).toBe(true);
    expect(isSidebarVisible(true, false)).toBe(false);
    expect(isSidebarVisible(true, true)).toBe(true);
    expect(isSidebarVisible(false, false)).toBe(true);

    useSidebarPrefs.getState().setSidebarCollapsed(false);
    expect(useSidebarPrefs.getState().collapsed).toBe(false);
    expect(localStorage.getItem(SIDEBAR_COLLAPSED_KEY)).toBe("off");
    expect(readSidebarCollapsed()).toBe(false);

    useSidebarPrefs.getState().toggleSidebarCollapsed();
    expect(useSidebarPrefs.getState().collapsed).toBe(true);
    expect(localStorage.getItem(SIDEBAR_COLLAPSED_KEY)).toBe("on");
    expect(readSidebarCollapsed()).toBe(true);

    // Mount AppShell so useSidebarPrefsEffect listens to `storage` events from sibling windows.
    useHelmStore.setState({ ...cleanShellState });
    await dom.mount(<AppShell />);
    await act(async () => {
      window.dispatchEvent(storageEvent(SIDEBAR_COLLAPSED_KEY, "off"));
    });
    expect(useSidebarPrefs.getState().collapsed).toBe(false);

    await act(async () => {
      window.dispatchEvent(storageEvent(SIDEBAR_COLLAPSED_KEY, "on"));
    });
    expect(useSidebarPrefs.getState().collapsed).toBe(true);
  });
});

describe("collapsed layout, top-left cluster, chrome padding, toast placement & footer cleanup", () => {
  test("renders collapsed by default with top-left cluster, rich pod tooltip, and --left-chrome-pad on <main>", () => {
    renderState({
      ...cleanShellState,
      streamOnline: true,
      origin: "https://pod.tailnet.ts.net:4242",
      pods: [{ id: "pod_1", name: "Mac Studio", status: "online", baseUrl: "https://pod.tailnet.ts.net:4242", isAnchor: true, capabilities: { os: "darwin", arch: "arm64", browsers: [] } } as never],
      connectedPodId: "pod_1",
    });
    const html = renderToStaticMarkup(<AppShell />);
    expect(html).not.toContain("data-app-sidebar");
    expect(html).not.toContain('aria-label="Resize sidebar"');
    expect(html).toContain('data-sidebar-collapsed-controls="true"');
    expect(html).toContain('data-sidebar-toggle="expand"');
    expect(html).toContain('data-collapsed-search="true"');
    expect(html).toContain('data-collapsed-status="true"');
    expect(html).toContain("Mac Studio · Live · https://pod.tailnet.ts.net:4242");
    expect(html).toContain("--left-chrome-pad:84px");
  });

  test("headers honor var(--left-chrome-pad, 0px) across ViewHeader, HorizontalTabBar, ChatTabBar and BrowserView", () => {
    renderState({
      mode: "live",
      section: "browser",
      activeBrowserTabId: 1,
      browserTabs: [tab({ tabId: 1, title: "Docs" })],
      webApps: [slackApp],
    });
    expect(renderToStaticMarkup(<ViewHeader title="Board" />)).toContain("pl-[calc(1.25rem+var(--left-chrome-pad,0px))]");
    expect(renderToStaticMarkup(<HorizontalTabBar target={{ kind: "section", section: "browser", key: "section:browser" }} docked />))
      .toContain("pl-[calc(0.5rem+var(--left-chrome-pad,0px))]");
    expect(renderToStaticMarkup(
      <ChatTabBar
        tabs={[]} draft={false} totalChats={0} unreadCount={0} allChatsOpen={false}
        onToggleAllChats={() => {}} titleOf={() => ""} liveThreadIds={new Set()} t3LiveThreadIds={new Set()} waitingThreadIds={new Set()}
        onSelectTab={() => {}} onCloseTab={() => {}} onNewChat={() => {}} showSession={false} onToggleSession={() => {}} liveSessionCount={0}
      />,
    )).toContain("pl-[calc(0.5rem+var(--left-chrome-pad,0px))]");

    // Browser start page (no tabs) and single-tab Web App top chrome both honor --left-chrome-pad.
    renderState({ section: "browser", browserTabs: [] });
    expect(renderToStaticMarkup(<BrowserView />)).toContain("pl-[calc(0.75rem+var(--left-chrome-pad,0px))]");
    renderState({ section: "app", activeAppId: "app_slack", webApps: [slackApp], browserTabs: [tab({ tabId: 2, appId: "app_slack" })] });
    expect(renderToStaticMarkup(<BrowserView />)).toContain("pl-[calc(0.75rem+var(--left-chrome-pad,0px))]");
  });

  test("toastPlacement uses top placement when sidebar is hidden over a native tab", () => {
    expect(toastPlacement({ native: true, dialogOpen: false, sidebarVisible: false })).toBe("top");
    expect(toastPlacement({ native: true, dialogOpen: false, sidebarVisible: true })).toBe("sidebar");
    expect(toastPlacement({ native: false, dialogOpen: false, sidebarVisible: false })).toBe("center");
    expect(toastPlacement({ native: true, dialogOpen: true, sidebarVisible: false })).toBe("center");
  });

  test("expanded sidebar removes Memory nav item and pod footer, keeps Quiet Time / Clips / Settings and top Collapse button", () => {
    renderState({
      ...cleanShellState,
      streamOnline: true,
      origin: "https://my-pod.ts.net",
      pods: [{ id: "pod_1", name: "Studio Pod", status: "online", baseUrl: "https://my-pod.ts.net", isAnchor: true, capabilities: { os: "darwin", arch: "arm64", browsers: [] } } as never],
      connectedPodId: "pod_1",
    });
    useSidebarPrefs.setState({ collapsed: false });
    const html = renderToStaticMarkup(<AppShell />);
    expect(html).toContain('data-app-sidebar="true"');
    expect(html).toContain("--left-chrome-pad:0px");
    expect(html).toContain('data-sidebar-toggle="collapse"');
    expect(html).toContain("Studio Pod · Live · https://my-pod.ts.net");
    expect(html).toContain(">Ask Helm<");
    expect(html).toContain(">Quiet Time<");
    expect(html).toContain(">Clips<");
    expect(html).toContain(">Settings<");
    // Removed items:
    expect(html).not.toContain(">Memory<");
    expect(html).not.toContain("Open pod connection settings.");
    expect(html).not.toContain('aria-label="Toggle theme"');
  });

  test("peek expansion renders in-flow and disables width transition while native tab is visible", () => {
    const fakeNative = { setBounds() {}, openDevTools: async () => {} } as unknown as DesktopBrowserApi;
    renderState({
      mode: "live",
      section: "browser",
      activeBrowserTabId: 1,
      browserTabs: [tab({ tabId: 1 })],
      nativeBrowser: fakeNative,
      sidebarPeekOpen: true,
      sidebarFocused: true,
    });
    useSidebarPrefs.setState({ collapsed: true });
    const html = renderToStaticMarkup(<AppShell />);
    const asideTag = html.match(/<aside[^>]*>/)?.[0] ?? "";
    expect(asideTag).toContain('data-app-sidebar="true"');
    expect(asideTag).toContain('data-sidebar-peek="true"');
    expect(asideTag).toContain('data-sidebar-focused="true"');
    expect(asideTag).not.toContain("fixed");
    expect(asideTag).not.toContain("transition-[width]");
    expect(html).toContain('data-sidebar-toggle="pin"');
  });
});

describe("Ask Helm ⌘J hint & reactive usePointAskPref", () => {
  test("renders subtle muted Kbd hint at rest, bright data-ask-helm-badge when navModHeld, and updates reactively", async () => {
    expect(askHelmShortcutLabel({ enabled: true, shortcut: "CommandOrControl+J" }, true)).toBe("⌘J");
    expect(askHelmShortcutLabel({ enabled: true, shortcut: "CommandOrControl+J" }, false)).toBe("Ctrl+J");
    expect(askHelmShortcutLabel({ enabled: false, shortcut: "CommandOrControl+J" }, true)).toBeUndefined();
    expect(askHelmShortcutLabel({ enabled: true, shortcut: "" }, true)).toBeUndefined();

    useSidebarPrefs.setState({ collapsed: false });
    useHelmStore.setState({ ...cleanShellState });
    const { container } = await dom.mount(<AppShell />);
    const askBtn = () => container.querySelector<HTMLButtonElement>("[data-ask-agent-sidebar]")!;
    expect(askBtn().getAttribute("title")).toContain(macKeys ? "⌘J" : "Ctrl+J");
    expect(container.querySelector("[data-ask-helm-hint]")).not.toBeNull();
    expect(container.querySelector("[data-ask-helm-badge]")).toBeNull();

    // Holding modifier lights up the bright badge.
    await act(async () => { useHelmStore.setState({ navModHeld: true }); });
    expect(container.querySelector("[data-ask-helm-badge]")).not.toBeNull();
    expect(container.querySelector("[data-ask-helm-hint]")).toBeNull();

    // Updating the Point & Ask shortcut updates the sidebar badge reactively.
    await act(async () => {
      savePointAskConfig({ enabled: true, shortcut: "Alt+Shift+Space" });
    });
    expect(container.querySelector("[data-ask-helm-badge]")?.textContent).toBe(macKeys ? "⌥⇧Space" : "Alt+Shift+Space");

    // Cross-window storage event refreshes config too.
    localStorage.setItem(POINT_ASK_STORAGE_KEY, JSON.stringify({ enabled: false, shortcut: "CommandOrControl+J" }));
    await act(async () => {
      window.dispatchEvent(storageEvent(POINT_ASK_STORAGE_KEY));
    });
    expect(container.querySelector("[data-ask-helm-badge]")).toBeNull();
    expect(container.querySelector("[data-ask-helm-hint]")).toBeNull();
  });
});

describe("⌘\\ toggle, ⌘⌘ peek-expand + keyboard focus, Arrow/Enter/Esc, pointerdown, and Cmd+1..9", () => {
  const modEvent = (type: "keydown" | "keyup", extra: Partial<{ key: string; repeat: boolean }> = {}) => {
    const key = extra.key ?? (macKeys ? "Meta" : "Control");
    const held = type === "keydown" || key !== (macKeys ? "Meta" : "Control");
    return new KeyboardEvent(type, {
      key,
      metaKey: macKeys && held,
      ctrlKey: !macKeys && held,
      bubbles: true,
      cancelable: true,
      repeat: extra.repeat ?? false,
    });
  };

  test("⌘\\ toggles collapsed sidebar and pins open when currently peek-open", async () => {
    useHelmStore.setState({ ...cleanShellState });
    const { container } = await dom.mount(<AppShell />);
    expect(useSidebarPrefs.getState().collapsed).toBe(true);
    expect(container.querySelector("[data-app-sidebar]")).toBeNull();

    // ⌘\ expands
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "\\", metaKey: macKeys, ctrlKey: !macKeys, bubbles: true, cancelable: true }));
    });
    expect(useSidebarPrefs.getState().collapsed).toBe(false);
    expect(container.querySelector("[data-app-sidebar]")).not.toBeNull();

    // ⌘\ collapses again
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "\\", metaKey: macKeys, ctrlKey: !macKeys, bubbles: true, cancelable: true }));
    });
    expect(useSidebarPrefs.getState().collapsed).toBe(true);
    expect(container.querySelector("[data-app-sidebar]")).toBeNull();

    // While peek-open, clicking Pin (or ⌘\) pins the sidebar open permanently.
    await act(async () => { useHelmStore.getState().openSidebarFocus(); });
    expect(useHelmStore.getState()).toMatchObject({ sidebarPeekOpen: true, sidebarFocused: true });
    expect(container.querySelector('[data-sidebar-toggle="pin"]')).not.toBeNull();
    await click(container.querySelector<HTMLButtonElement>('[data-sidebar-toggle="pin"]')!);
    expect(useSidebarPrefs.getState().collapsed).toBe(false);
    expect(useHelmStore.getState()).toMatchObject({ sidebarPeekOpen: false, sidebarFocused: false });

    // Also verify toggleSidebarFromShell pins when peek-open.
    useSidebarPrefs.getState().setSidebarCollapsed(true);
    useHelmStore.getState().openSidebarFocus();
    toggleSidebarFromShell();
    expect(useSidebarPrefs.getState().collapsed).toBe(false);
    expect(useHelmStore.getState()).toMatchObject({ sidebarPeekOpen: false, sidebarFocused: false });
  });

  test("double-tap ⌘⌘ peeks open collapsed sidebar, calls focusShell, focuses active nav button, supports Arrow/Home/End/Enter, Esc, 2nd ⌘⌘, pointerdown, and ⌘1", async () => {
    let now = 1_000;
    navDoubleTap.useClock(() => now);
    const focusCalls: string[] = [];
    const fakeNative = {
      setBounds() {},
      openDevTools: async () => {},
      focusShell: () => focusCalls.push("focusShell"),
      focusTab: (id: number) => focusCalls.push(`focusTab:${id}`),
      updateTab: async (input: { tabId: number }) => ({ tab: tab({ tabId: input.tabId }), tabs: useHelmStore.getState().browserTabs }),
      listTabs: async () => [],
      onTabsChanged: () => () => {},
    } as unknown as DesktopBrowserApi;

    useHelmStore.setState({
      ...cleanShellState,
      section: "browser",
      activeBrowserTabId: 10,
      navScope: "item",
      webApps: [slackApp],
      sidebarOrder: [],
      browserTabs: [
        tab({ tabId: 10, title: "Tab A", url: "https://a.dev/" }),
        tab({ tabId: 11, title: "Tab B", url: "https://b.dev/" }),
        tab({ tabId: 20, title: "Slack", url: "https://app.slack.com/", appId: "app_slack" }),
      ],
      nativeBrowser: fakeNative,
      updateBrowserTab: async (input) => tab({ tabId: input.tabId }),
      refreshBrowserState: async () => {},
    });

    const { container } = await dom.mount(<AppShell />);

    // Content focus (!sidebarFocused): ⌘2 switches horizontal Browser tab (Tab B), does NOT leave Browser.
    expect(effectiveNavScope(useHelmStore.getState())).toBe("item");
    expect(handleSectionNumberShortcut("2", useHelmStore.getState())).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "browser", activeBrowserTabId: 11 });

    // Double-tap ⌘⌘: expands collapsed sidebar in peek mode, focuses shell & active nav button.
    const doubleTap = async () => {
      await act(async () => { window.dispatchEvent(modEvent("keydown")); });
      now += 40;
      await act(async () => { window.dispatchEvent(modEvent("keyup")); });
      now += 80;
      await act(async () => { window.dispatchEvent(modEvent("keydown")); });
    };

    await doubleTap();
    expect(useHelmStore.getState()).toMatchObject({ sidebarFocused: true, sidebarPeekOpen: true, navScope: "global" });
    expect(focusCalls).toContain("focusShell");
    const aside = container.querySelector("[data-app-sidebar]");
    expect(aside).not.toBeNull();
    const buttons = getSidebarNavButtons(aside);
    expect(buttons.length).toBeGreaterThan(3);
    const expectedActive = buttons.find((b) => b.getAttribute("aria-current") === "page") ?? buttons[0] ?? null;
    expect(document.activeElement === expectedActive).toBe(true);

    // Release 2nd ⌘ and rove focus with ArrowDown / ArrowUp / Home / End.
    now += 40;
    await act(async () => { window.dispatchEvent(modEvent("keyup")); });
    const startIdx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    expect(startIdx).toBeGreaterThanOrEqual(0);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })); });
    expect(document.activeElement === buttons[(startIdx + 1) % buttons.length]).toBe(true);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })); });
    expect(document.activeElement === buttons[startIdx]).toBe(true);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true })); });
    expect(document.activeElement === buttons.at(-1)).toBe(true);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true })); });
    expect(document.activeElement === buttons[0]).toBe(true);

    // Escape closes peek, exits sidebar focus, restores item scope, and refocuses active native tab.
    focusCalls.length = 0;
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(useHelmStore.getState()).toMatchObject({ sidebarFocused: false, sidebarPeekOpen: false, navScope: "item" });
    expect(container.querySelector("[data-app-sidebar]")).toBeNull();
    expect(focusCalls).toEqual(["focusTab:11"]);

    // ⌘⌘ again → then 2nd ⌘⌘ closes peek and refocuses native tab.
    focusCalls.length = 0;
    now += 500;
    await doubleTap();
    now += 40;
    await act(async () => { window.dispatchEvent(modEvent("keyup")); });
    expect(useHelmStore.getState().sidebarFocused).toBe(true);
    now += 500;
    await doubleTap();
    now += 40;
    await act(async () => { window.dispatchEvent(modEvent("keyup")); });
    expect(useHelmStore.getState()).toMatchObject({ sidebarFocused: false, sidebarPeekOpen: false, navScope: "item" });
    expect(focusCalls).toEqual(["focusShell", "focusTab:11"]);

    // ⌘⌘ → pointerdown inside <main> closes peek & restores scope WITHOUT stealing focus via focusTab.
    focusCalls.length = 0;
    now += 500;
    await doubleTap();
    now += 40;
    await act(async () => { window.dispatchEvent(modEvent("keyup")); });
    const main = container.querySelector("main")!;
    await act(async () => { main.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true })); });
    expect(useHelmStore.getState()).toMatchObject({ sidebarFocused: false, sidebarPeekOpen: false, navScope: "item" });
    expect(focusCalls).toEqual(["focusShell"]);

    // ⌘⌘ (still holding 2nd ⌘) + ⌘1 activates Workspace #1 (Slack), exits peek & refocuses Slack tab.
    focusCalls.length = 0;
    now += 500;
    await doubleTap();
    expect(useHelmStore.getState()).toMatchObject({ sidebarFocused: true, sidebarPeekOpen: true, navScope: "global" });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", metaKey: macKeys, ctrlKey: !macKeys, bubbles: true, cancelable: true }));
    });
    expect(useHelmStore.getState()).toMatchObject({ section: "app", activeAppId: "app_slack", sidebarFocused: false, sidebarPeekOpen: false });
    expect(focusCalls).toContain("focusTab:20");

    // ⌘⌘ → rove to Board button and press Enter → navigates to Board and closes peek.
    now += 40;
    await act(async () => { window.dispatchEvent(modEvent("keyup")); });
    now += 500;
    await doubleTap();
    now += 40;
    await act(async () => { window.dispatchEvent(modEvent("keyup")); });
    const boardBtn = getSidebarNavButtons(container.querySelector("[data-app-sidebar]")).find((b) => b.textContent?.includes("Board"))!;
    expect(boardBtn).toBeDefined();
    boardBtn.focus();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(useHelmStore.getState()).toMatchObject({ section: "board", sidebarFocused: false, sidebarPeekOpen: false });
    expect(container.querySelector("[data-app-sidebar]")).toBeNull();
  });

  test("single-tab Browser falls back to global Workspace items on Cmd+1..9 (MIN_SCOPED_TABS = 2)", () => {
    renderState({
      mode: "live",
      section: "browser",
      navScope: "item",
      activeBrowserTabId: 10,
      webApps: [slackApp],
      sidebarOrder: [],
      browserTabs: [tab({ tabId: 10, title: "Only tab" })],
    });
    expect(effectiveNavScope(useHelmStore.getState())).toBe("global");
    expect(handleSectionNumberShortcut("1", useHelmStore.getState())).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "app", activeAppId: "app_slack" });
  });

  test("trackNavModifier exits sidebarFocused on 2nd double-tap even on non-tab sections", () => {
    let now = 0;
    navDoubleTap.useClock(() => now);
    renderState({ mode: "live", section: "board", sidebarFocused: false, sidebarPeekOpen: false });
    const tap = (type: "keydown" | "keyup") => trackNavModifier({ type, key: "Meta", metaKey: type === "keydown", ctrlKey: false }, useHelmStore.getState(), true);
    tap("keydown"); now += 40; tap("keyup"); now += 80; tap("keydown");
    expect(useHelmStore.getState()).toMatchObject({ sidebarFocused: true, sidebarPeekOpen: true });
    now += 40; tap("keyup"); now += 400;
    tap("keydown"); now += 40; tap("keyup"); now += 80; tap("keydown");
    expect(useHelmStore.getState()).toMatchObject({ sidebarFocused: false, sidebarPeekOpen: false });
  });
});

describe("Memory moved into Settings", () => {
  test("Settings tabs place Memory right after Habits and render embedded MemoryView", () => {
    expect(SETTINGS_TABS.findIndex((t) => t.id === "memory")).toBe(SETTINGS_TABS.findIndex((t) => t.id === "habits") + 1);
    const html = renderToStaticMarkup(<SettingsLayout tab="memory" onSelect={() => {}} />);
    expect(html).toContain('data-memory-embedded="true"');
    expect(html).toContain("Search what Helm remembers");
  });

  test("all legacy Memory entry points redirect cleanly to Settings → Memory", () => {
    renderState({ mode: "live", section: "board", settingsTab: "general" });
    useHelmStore.getState().navigate("memory");
    expect(useHelmStore.getState()).toMatchObject({ section: "settings", settingsTab: "memory" });

    useHelmStore.getState().navigate("board");
    useHelmStore.getState().openMatter("mtr_99");
    expect(useHelmStore.getState()).toMatchObject({ section: "settings", settingsTab: "memory", memoryEntity: "mtr_99", entityLink: { kind: "matter", id: "mtr_99" } });

    useHelmStore.getState().navigate("board");
    useHelmStore.getState().openNavLocation({ section: "memory" });
    expect(useHelmStore.getState()).toMatchObject({ section: "settings", settingsTab: "memory" });

    useHelmStore.getState().navigate("board");
    expect(activateNavShortcutTarget(navShortcutKeyForSection("memory"), useHelmStore.getState())).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "settings", settingsTab: "memory" });

    expect(deriveActivityView({ section: "settings", settingsTab: "memory", browserTabs: [], webApps: [], tasks: [], projects: [], threads: [], roles: [] }))
      .toEqual({ kind: "settings", section: "settings", title: "Settings", subtitle: "Memory" });
    expect(navLocationLabel({ section: "settings", settingsTab: "memory" }, { webApps: [], browserTabs: [], tasks: [], threads: [] }))
      .toBe("Settings → Memory");

    const shortcutsHtml = renderToStaticMarkup(<ShortcutsSettings />);
    expect(shortcutsHtml).toContain("Settings → Memory");
    expect(shortcutsHtml).toContain("Toggle sidebar");
  });
});

describe("Electron shortcut forwarding (⌘\\) & focusShellForSender", () => {
  installMockElectron();

  test("isShellShortcut accepts ⌘\\ / Ctrl+\\ and BrowserManager forwards ⌘\\ + supports focusShellForSender", async () => {
    expect(isShellShortcut({ key: "\\", metaKey: true, ctrlKey: false, altKey: false })).toBe(true);
    expect(isShellShortcut({ key: "\\", metaKey: false, ctrlKey: true, altKey: false })).toBe(true);

    const { BrowserManager } = await import("../../electron/browser-manager");
    const proto = BrowserManager.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "darwin" });
    try {
      const sent: { channel: string; payload: unknown }[] = [];
      let shellFocused = 0;
      const page = {
        info: { tabId: 3, url: "https://example.com/" },
        view: { webContents: { isDestroyed: () => false, getURL: () => "https://example.com/", isLoading: () => false } },
      };
      const self = Object.assign(Object.create(proto), {
        disposed: false,
        visibleId: 3,
        popouts: new Map(),
        win: {
          isDestroyed: () => false,
          webContents: {
            isDestroyed: () => false,
            focus: () => { shellFocused++; },
            send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
          },
        },
        focus: { focusShell: () => { shellFocused++; } },
      });

      let prevented = false;
      proto.handleInput!.call(self, page, { preventDefault: () => { prevented = true; } }, {
        type: "keyDown", key: "\\", code: "Backslash", meta: true, control: false, alt: false, shift: false, isAutoRepeat: false,
      });
      expect(prevented).toBe(true);
      expect(sent).toEqual([{
        channel: "helm-shell-shortcut",
        payload: { key: "\\", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false },
      }]);

      // Overlay (Find bar) also forwards ⌘\.
      let overlayPrevented = false;
      proto.forwardOverlayShortcut!.call(self, { preventDefault: () => { overlayPrevented = true; } }, {
        type: "keyDown", key: "\\", code: "Backslash", meta: true, control: false, alt: false, shift: false, isAutoRepeat: false,
      });
      expect(overlayPrevented).toBe(true);
      expect(sent).toHaveLength(2);

      // focusShellForSender invokes host focusShell + focuses shell webContents.
      proto.focusShellForSender!.call(self, undefined);
      expect(shellFocused).toBeGreaterThanOrEqual(2);
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform });
    }
  });
});
