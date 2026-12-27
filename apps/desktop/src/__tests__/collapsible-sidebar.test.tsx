import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  helmAgentTemplate,
  newId,
  nowIso,
  PodBrowserTab,
  type AgentId,
  type AgentRole,
  type WebApp,
} from "@helm/protocol";
import {
  AppShell,
  askHelmShortcutLabel,
  handleSectionNumberShortcut,
  toastPlacement,
  toggleSidebarFromShell,
} from "../components/AppShell";
import { deriveActivityView } from "../lib/activity-tracker";
import { isShellShortcut } from "../lib/browser";
import type { DesktopBrowserApi, DesktopTabBounds, HelmDesktopBridge } from "../lib/desktop-bridge";
import { navLocationLabel } from "../lib/nav-history";
import { activateNavShortcutTarget, navShortcutKeyForSection } from "../lib/nav-shortcuts";
import { emptyPinnedPlacesState } from "../lib/places";
import { defaultPointAskConfig } from "../lib/point-context";
import {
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
let previousHelmDesktop: HelmDesktopBridge | undefined;

const storageEvent = (key: string | null, newValue: string | null = null): Event =>
  Object.assign(new window.Event("storage"), { key, newValue });

const cleanShellState = {
  mode: "live" as const,
  section: "board" as const,
  taskId: undefined,
  threadId: undefined,
  activeAppId: undefined,
  activeBrowserTabId: undefined,
  roles: [role],
  defaultRoleId: role.id,
  webApps: [slackApp],
  browserTabs: [],
  threads: [],
  tasks: [],
  projects: [],
  secretRequests: [],
  runs: [],
  pinnedPlaces: emptyPinnedPlacesState(),
  attachedChats: {},
  allPlacesOpen: false,
  sidebarDrawerOpen: false,
  sidebarAutoHiddenForAsk: false,
  chatHistoryOpen: false,
  overlayModalCount: 0,
  floatingOverlayCount: 0,
  sidebarOverlayCovering: false,
  sidebarOverlaySnapshot: null,
  popoutTarget: undefined,
  poppedOutTargets: [],
  poppedOutApps: [],
  chatListNonce: 0,
};

beforeAll(async () => {
  dom = await installDom();
  previousResizeObserver = globalThis.ResizeObserver;
  previousHelmDesktop = (window as unknown as { helmDesktop?: HelmDesktopBridge }).helmDesktop;
});

afterEach(async () => {
  await dom.cleanup();
  try { localStorage.removeItem(SIDEBAR_COLLAPSED_KEY); } catch { /* ignore */ }
  useSidebarPrefs.setState({ collapsed: false });
  globalThis.ResizeObserver = previousResizeObserver as typeof globalThis.ResizeObserver;
  if (previousHelmDesktop === undefined) delete (window as unknown as { helmDesktop?: HelmDesktopBridge }).helmDesktop;
  else (window as unknown as { helmDesktop?: HelmDesktopBridge }).helmDesktop = previousHelmDesktop;
  Object.assign(serverState, initial);
  useHelmStore.setState({ ...initial, pinnedPlaces: emptyPinnedPlacesState(), attachedChats: {} }, true);
});

afterAll(() => dom.restore());

describe("sidebar-prefs persistence and default open state", () => {
  test("defaults to visible (collapsed: false) when unset, persists on/off, and syncs across windows via storage event", () => {
    localStorage.removeItem(SIDEBAR_COLLAPSED_KEY);
    expect(readSidebarCollapsed()).toBe(false);

    useSidebarPrefs.getState().setSidebarCollapsed(true);
    expect(localStorage.getItem(SIDEBAR_COLLAPSED_KEY)).toBe("on");
    expect(useSidebarPrefs.getState().collapsed).toBe(true);

    useSidebarPrefs.getState().toggleSidebarCollapsed();
    expect(localStorage.getItem(SIDEBAR_COLLAPSED_KEY)).toBe("off");
    expect(useSidebarPrefs.getState().collapsed).toBe(false);
  });

  test("askHelmShortcutLabel formats configured shortcut cleanly and toastPlacement handles hidden sidebar", () => {
    expect(askHelmShortcutLabel({ enabled: true, shortcut: defaultPointAskConfig().shortcut }, true)).toBe("⌘J");
    expect(askHelmShortcutLabel({ enabled: false, shortcut: "CommandOrControl+J" }, true)).toBeUndefined();
    expect(toastPlacement({ native: true, dialogOpen: false, sidebarVisible: false })).toBe("top");
    expect(toastPlacement({ native: true, dialogOpen: false, sidebarVisible: true })).toBe("sidebar");
  });
});

describe("Top Places bar, full-width hidden sidebar, Tabs & chats drawer, and freeze-frame backdrop", () => {
  test("visible sidebar renders 240px docked Tabs & Chats with Hide sidebar; hiding gives 0px sidebar + Tabs & chats toolbar button", async () => {
    useSidebarPrefs.setState({ collapsed: false });
    useHelmStore.setState({ ...cleanShellState, start: async () => {}, stop: () => {} });
    const { container } = await dom.mount(<AppShell />);

    expect(container.querySelector("[data-top-places-bar]")).toBeTruthy();
    expect(container.querySelector("[data-app-sidebar]")).toBeTruthy();
    expect(container.querySelector("[data-tabs-chats-trigger]")).toBeNull();

    // Hide sidebar via Hide sidebar button → Top Places bar stays visible, sidebar goes to 0px, Tabs & chats trigger appears!
    await click(container.querySelector<HTMLButtonElement>('[data-sidebar-toggle="collapse"]')!);
    expect(useSidebarPrefs.getState().collapsed).toBe(true);
    expect(container.querySelector("[data-top-places-bar]")).toBeTruthy();
    expect(container.querySelector("[data-app-sidebar]")).toBeNull();
    const drawerTrigger = container.querySelector<HTMLButtonElement>("[data-tabs-chats-trigger]")!;
    expect(drawerTrigger).toBeTruthy();

    // Clicking Tabs & chats opens the floating overlay drawer; Keep open restores persistent sidebar!
    await click(drawerTrigger);
    expect(container.querySelector("[data-tabs-chats-drawer]")).toBeTruthy();
    await click(container.querySelector<HTMLButtonElement>("[data-sidebar-keep-open]")!);
    expect(useSidebarPrefs.getState().collapsed).toBe(false);
    expect(container.querySelector("[data-app-sidebar]")).toBeTruthy();
    expect(container.querySelector("[data-tabs-chats-drawer]")).toBeNull();

    // Bottom-left footer renders the Settings icon right beside History and opens Settings on click.
    const historyBtn = container.querySelector<HTMLButtonElement>("[data-chat-history-trigger]")!;
    const settingsBtn = container.querySelector<HTMLButtonElement>("[data-sidebar-settings-trigger]")!;
    expect(historyBtn).toBeTruthy();
    expect(settingsBtn).toBeTruthy();
    expect(historyBtn.parentElement).toBe(settingsBtn.parentElement);
    await click(settingsBtn);
    expect(useHelmStore.getState().section).toBe("settings");
    expect(settingsBtn.getAttribute("aria-current")).toBe("page");
  });

  test("⌘\\ toggles persistent sidebar cleanly and cross-window storage events sync collapsed state", async () => {
    useSidebarPrefs.setState({ collapsed: false });
    useHelmStore.setState({ ...cleanShellState, start: async () => {}, stop: () => {} });
    await dom.mount(<AppShell />);

    await act(async () => { toggleSidebarFromShell(); });
    expect(useSidebarPrefs.getState().collapsed).toBe(true);
    await act(async () => { toggleSidebarFromShell(); });
    expect(useSidebarPrefs.getState().collapsed).toBe(false);

    await act(async () => {
      window.dispatchEvent(storageEvent(SIDEBAR_COLLAPSED_KEY, "on"));
    });
    expect(useSidebarPrefs.getState().collapsed).toBe(true);
  });

  test("NativeBrowserViewport uses freeze-frame snapshot while All places or Tabs & chats drawer floats above it", async () => {
    const fakeDataUrl = "data:image/jpeg;base64,ZmFrZQ==";
    const nativeTab = tab({ tabId: 7, url: "https://github.com/noscrubs/pull/842", title: "PR #842" });
    const calls: DesktopTabBounds[] = [];
    const fakeNative = {
      listTabs: async () => [nativeTab],
      openTab: async () => ({ tab: nativeTab, tabs: [nativeTab] }),
      closeTab: async () => ({ tabs: [] }),
      updateTab: async () => ({ tab: nativeTab, tabs: [nativeTab] }),
      navigateTab: async () => ({ tab: nativeTab }),
      setBounds: (b: DesktopTabBounds) => { calls.push(b); },
      captureSnapshot: async () => fakeDataUrl,
      onTabsChanged: () => () => {},
      connectPodBridge: async () => {},
      disconnectPodBridge: async () => {},
    } as unknown as DesktopBrowserApi;

    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof globalThis.ResizeObserver;

    useSidebarPrefs.setState({ collapsed: true });
    useHelmStore.setState({
      ...cleanShellState,
      section: "browser",
      activeBrowserTabId: 7,
      browserTabs: [nativeTab],
      nativeBrowser: fakeNative,
      start: async () => {},
      stop: () => {},
    });

    const { container } = await dom.mount(<AppShell />);
    await act(async () => { await new Promise((r) => setTimeout(r, 15)); });
    expect(container.querySelector('[data-native-tab="7"]')).toBeTruthy();

    // Open All places popover over the live native tab → captures freeze-frame and covers native view!
    await click(container.querySelector<HTMLButtonElement>("[data-all-places-trigger]")!);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(useHelmStore.getState().sidebarOverlayCovering).toBe(true);
    expect(container.querySelector('[data-native-tab-snapshot="7"]')?.getAttribute("src")).toBe(fakeDataUrl);

    // Close All places → restores live WebContentsView immediately.
    await click(container.querySelector<HTMLButtonElement>("[data-all-places-trigger]")!);
    expect(useHelmStore.getState().sidebarOverlayCovering).toBe(false);
    expect(container.querySelector('[data-native-tab-snapshot="7"]')).toBeNull();
    expect(calls.length).toBeGreaterThan(0);

    // Right-clicking a Top Place tile over a live native tab engages freeze-frame backdrop so the webview never covers the menu!
    const slackTile = container.querySelector<HTMLButtonElement>('[data-place-tile="app:app_slack"]')!;
    await act(async () => {
      slackTile.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 20 }));
    });
    expect(container.querySelector("[data-place-context-menu]")).toBeTruthy();
    expect(useHelmStore.getState().floatingOverlayCount).toBe(1);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(useHelmStore.getState().sidebarOverlayCovering).toBe(true);
    expect(container.querySelector('[data-native-tab-snapshot="7"]')?.getAttribute("src")).toBe(fakeDataUrl);

    // Pressing Escape closes the context menu and restores the live WebContentsView.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(container.querySelector("[data-place-context-menu]")).toBeNull();
    expect(useHelmStore.getState().floatingOverlayCount).toBe(0);
    expect(useHelmStore.getState().sidebarOverlayCovering).toBe(false);

    // ⌘1 works cleanly from anywhere to jump to Slack.
    expect(handleSectionNumberShortcut("1", useHelmStore.getState())).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "app", activeAppId: "app_slack" });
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

describe("Electron shortcut forwarding (⌘\\, ⌃1–9, ⌥⌘↑↓, ⌘N, ⇧⌘U) & captureTabSnapshot", () => {
  installMockElectron();

  test("BrowserManager forwards navigation chords and captures tab snapshots cleanly", async () => {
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

      const sendKey = (input: Record<string, unknown>) => {
        let prevented = false;
        proto.handleInput!.call(self, page, { preventDefault: () => { prevented = true; } }, {
          type: "keyDown", meta: false, control: false, alt: false, shift: false, isAutoRepeat: false, ...input,
        });
        return prevented;
      };

      expect(sendKey({ key: "\\", meta: true })).toBe(true);
      expect(sendKey({ key: "2", control: true })).toBe(true); // ⌃2 sidebar jump
      expect(sendKey({ key: "ArrowDown", meta: true, alt: true })).toBe(true); // ⌥⌘↓ step
      expect(sendKey({ key: "]", meta: true, shift: true })).toBe(true); // ⇧⌘] step
      expect(sendKey({ key: "n", meta: true })).toBe(true); // ⌘N new chat
      expect(sendKey({ key: "u", meta: true, shift: true })).toBe(true); // ⇧⌘U next waiting
      expect(sent.map((m) => (m.payload as { key: string }).key)).toEqual(["\\", "2", "ArrowDown", "]", "n", "u"]);
      expect(shellFocused).toBeGreaterThanOrEqual(2);

      // captureTabSnapshot captures a visible tab as a JPEG data URL and returns null when hidden or unknown.
      let visible = true;
      const fakeTab = {
        info: { tabId: 9, url: "https://app.slack.com/" },
        view: {
          getVisible: () => visible,
          webContents: {
            isDestroyed: () => false,
            capturePage: async () => ({ isEmpty: () => false, toJPEG: () => Buffer.from("fake-jpeg") }),
          },
        },
      };
      const captureHost = Object.assign(Object.create(proto), {
        disposed: false,
        tabs: new Map([[9, fakeTab]]),
        popouts: new Map(),
        win: { isDestroyed: () => false, webContents: {} },
      });
      captureHost.hostForSender = () => captureHost;
      captureHost.hostForTab = () => captureHost;
      const snap = await (proto.captureTabSnapshot!.call(captureHost, 9, undefined) as Promise<string | null>);
      expect(snap).toBe(`data:image/jpeg;base64,${Buffer.from("fake-jpeg").toString("base64")}`);
      visible = false;
      expect(await (proto.captureTabSnapshot!.call(captureHost, 9, undefined) as Promise<string | null>)).toBeNull();
      expect(await (proto.captureTabSnapshot!.call(captureHost, 999, undefined) as Promise<string | null>)).toBeNull();
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform });
    }
  });
});

// Keep BrowserView smoke check in this file too.
describe("BrowserView toolbar Ask Helm presence", () => {
  test("BrowserView renders Ask Helm button in page chrome", () => {
    renderState({ mode: "live", section: "browser", activeBrowserTabId: 1, browserTabs: [tab({ tabId: 1, title: "Docs" })] });
    const html = renderToStaticMarkup(<BrowserView />);
    expect(html).toContain('data-toolbar-ask-helm="true"');
  });
});
