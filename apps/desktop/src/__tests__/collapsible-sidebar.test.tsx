import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AgentRun,
  helmAgentTemplate,
  newId,
  nowIso,
  PodBrowserTab,
  projectThreadId,
  QuietTimeConfig,
  type AgentId,
  type AgentRole,
  type Project,
  type Thread,
  type WebApp,
} from "@helm/protocol";
import {
  AppShell,
  askHelmShortcutLabel,
  collapsedRailWidth,
  getSidebarNavButtons,
  handleSectionNumberShortcut,
  macKeys,
  SIDEBAR_HOVER_CLOSE_MS,
  SIDEBAR_HOVER_OPEN_MS,
  SIDEBAR_OVERLAY_CLOSE_MS,
  SIDEBAR_RAIL_WIDTH_DEFAULT,
  SIDEBAR_RAIL_WIDTH_MAC,
  toastPlacement,
  toggleSidebarFromShell,
  trackNavModifier,
} from "../components/AppShell";
import { ChatTabBar } from "../components/ChatTabBar";
import { HorizontalTabBar } from "../components/HorizontalTabBar";
import { ViewHeader } from "../components/ui";
import { deriveActivityView } from "../lib/activity-tracker";
import { isShellShortcut } from "../lib/browser";
import type { DesktopBrowserApi, DesktopTabBounds, HelmDesktopBridge } from "../lib/desktop-bridge";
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
import { BrowserView, NativeBrowserViewport } from "../views/BrowserView";
import { SettingsLayout, SETTINGS_TABS } from "../views/SettingsView";
import { ShortcutsSettings } from "../views/ShortcutsSettings";
import { click, installDom, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";
import { installMockElectron } from "./mock-electron";

const { serverState, initial, renderState } = storeHarness();
const role: AgentRole = { ...helmAgentTemplate(), id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };
const slackApp: WebApp = { id: "app_slack", name: "Slack", url: "https://app.slack.com/", order: 0, createdAt: nowIso() };
const projectAlpha: Project = {
  id: newId("project"),
  slug: "alpha-launch",
  name: "Alpha Launch",
  description: "Launch workstream",
  color: "#38bdf8",
  createdAt: nowIso(),
  updatedAt: nowIso(),
};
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
  webAppModal: undefined,
  projectModal: undefined,
  navShortcutModal: undefined,
  overlayModalCount: 0,
  sidebarPeekOpen: false,
  sidebarFocused: false,
  sidebarOverlayCovering: false,
  sidebarOverlaySnapshot: null,
  navModHeld: false,
  roles: [role],
  defaultRoleId: role.id,
  start: async () => {},
  stop: () => {},
};

const makeThread = (overrides: Partial<Thread> = {}): Thread => ({
  id: newId("thread"),
  kind: "side_chat",
  status: "active",
  title: "Side chat",
  roleId: role.id,
  unreadCount: 0,
  createdAt: nowIso(),
  updatedAt: nowIso(),
  ...overrides,
} as Thread);

beforeAll(async () => {
  dom = await installDom();
  previousResizeObserver = globalThis.ResizeObserver;
  previousHelmDesktop = window.helmDesktop;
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
  window.helmDesktop = previousHelmDesktop;
  useSidebarPrefs.setState({ collapsed: true });
  usePointAskPref.getState().setConfig(defaultPointAskConfig());
  Object.assign(serverState, initial);
  useHelmStore.setState(initial, true);
});

afterAll(async () => {
  window.helmDesktop = previousHelmDesktop;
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

describe("persistent collapsed icon rail, macOS geometry, smooth transitions & zero --left-chrome-pad", () => {
  test("renders persistent in-flow icon rail by default (56px on Linux/Windows/web) with workspace items, projects, utilities & no floating overlay", () => {
    const projectThread = makeThread({
      id: projectThreadId(projectAlpha.id),
      projectId: projectAlpha.id,
      title: projectAlpha.name,
      unreadCount: 2,
    });
    const unreadChat = makeThread({ title: "Release prep", unreadCount: 3 });
    renderState({
      ...cleanShellState,
      streamOnline: true,
      origin: "https://pod.tailnet.ts.net:4242",
      pods: [{ id: "pod_1", name: "Mac Studio", status: "online", baseUrl: "https://pod.tailnet.ts.net:4242", isAnchor: true, capabilities: { os: "darwin", arch: "arm64", browsers: [] } } as never],
      connectedPodId: "pod_1",
      webApps: [slackApp],
      appUnread: { app_slack: 4 },
      browserTabs: [tab({ tabId: 1, title: "Docs" }), tab({ tabId: 2, title: "Issues" })],
      projects: [projectAlpha],
      threads: [projectThread, unreadChat],
      quiet: QuietTimeConfig.parse({ enabled: true, startHour: 22, endHour: 8, timezone: "UTC" }),
    });

    expect(collapsedRailWidth("web")).toBe(SIDEBAR_RAIL_WIDTH_DEFAULT);
    expect(collapsedRailWidth("desktop")).toBe(SIDEBAR_RAIL_WIDTH_DEFAULT);
    expect(collapsedRailWidth("mac")).toBe(SIDEBAR_RAIL_WIDTH_MAC);
    expect(collapsedRailWidth("mac", true)).toBe(SIDEBAR_RAIL_WIDTH_DEFAULT);

    const html = renderToStaticMarkup(<AppShell />);
    const asideTag = html.match(/<aside[^>]*>/)?.[0] ?? "";
    expect(asideTag).toContain('data-app-sidebar="true"');
    expect(asideTag).toContain('data-sidebar-collapsed="true"');
    expect(asideTag).toContain('style="width:56px;--sidebar-row-pl:10px;--sidebar-sub-pl:11px"');
    expect(asideTag).toContain("w-[56px]");
    expect(asideTag).toContain("shrink-0");
    expect(asideTag).toContain("overflow-hidden");
    expect(asideTag).toContain("transition-[width,box-shadow]");
    expect(asideTag).toContain("duration-200");
    expect(asideTag).toContain("ease-[cubic-bezier(0.22,1,0.36,1)]");
    expect(asideTag).toContain("motion-reduce:transition-none");
    expect(asideTag).not.toContain("fixed");

    // No ResizeHandle when collapsed, no floating collapsed overlay cluster, no --left-chrome-pad hack.
    expect(html).not.toContain('aria-label="Resize sidebar"');
    expect(html).not.toContain("data-sidebar-collapsed-controls");
    expect(html).not.toContain("--left-chrome-pad");

    // Collapsed rail omits the redundant Expand & Live buttons (hovering opens the header with Live & Pin); keeps Search.
    expect(html).not.toContain('data-sidebar-toggle="expand"');
    expect(html).not.toContain('data-collapsed-status="true"');
    expect(html).toContain('data-collapsed-search="true"');

    // Middle rail: Workspace items (Slack, Browser with tab count, Board, Apps), Chat, divider + Projects.
    expect(html).toContain('data-rail-item="app:app_slack"');
    expect(html).toContain('data-rail-item="section:browser"');
    expect(html).toContain('data-browser-tab-count="true"');
    expect(html).toContain('data-rail-item="section:board"');
    expect(html).toContain('data-rail-item="section:apps"');
    expect(html).toContain('data-rail-item="section:agents"');
    expect(html).toContain('data-rail-projects-divider="true"');
    expect(html).toContain(`data-rail-project="${projectAlpha.id}"`);
    expect(html).toContain(`color:${projectAlpha.color}`);
    expect(html).toContain('data-rail-project-unread="true"');

    // Bottom utilities: Ask Helm, Quiet Time (with indicator dot), Clips, Settings — NO Memory, NO pod footer.
    expect(html).toContain('data-ask-agent-sidebar="true"');
    expect(html).toContain('data-rail-quiet-time="true"');
    expect(html).toContain("data-quiet-indicator=");
    expect(html).toContain('data-rail-clips="true"');
    expect(html).toContain('data-rail-settings="true"');
    expect(html).not.toContain(">Memory<");
    expect(html).not.toContain("Open pod connection settings.");
  });

  test("renders 84px symmetric collapsed icon rail with 52px macOS traffic-light drag header on macOS Electron", () => {
    window.helmDesktop = { platform: "darwin", onShortcut: () => () => {} } as unknown as HelmDesktopBridge;
    renderState({ ...cleanShellState, webApps: [slackApp], projects: [projectAlpha] });

    const html = renderToStaticMarkup(<AppShell />);
    const asideTag = html.match(/<aside[^>]*>/)?.[0] ?? "";
    expect(asideTag).toContain('data-app-sidebar="true"');
    expect(asideTag).toContain('data-sidebar-collapsed="true"');
    expect(asideTag).toContain('style="width:84px;--sidebar-row-pl:24px;--sidebar-sub-pl:25px"');
    expect(asideTag).toContain("w-[84px]");
    expect(html).toContain('data-drag-region="true" data-sidebar-drag-spacer="true" data-rail-drag-spacer="true" class="h-full w-[84px] shrink-0"');
    expect(html).not.toContain('data-sidebar-toggle="expand"');
    expect(html).not.toContain("data-sidebar-collapsed-controls");
    expect(html).not.toContain("--left-chrome-pad");
  });

  test("main headers sit flush next to the in-flow rail without --left-chrome-pad offsets", () => {
    renderState({
      mode: "live",
      section: "browser",
      activeBrowserTabId: 1,
      browserTabs: [tab({ tabId: 1, title: "Docs" })],
      webApps: [slackApp],
    });
    const viewHeader = renderToStaticMarkup(<ViewHeader title="Board" />);
    expect(viewHeader).toContain("pl-5");
    expect(viewHeader).not.toContain("--left-chrome-pad");

    const horizBar = renderToStaticMarkup(<HorizontalTabBar target={{ kind: "section", section: "browser", key: "section:browser" }} docked />);
    expect(horizBar).toContain("pl-2");
    expect(horizBar).not.toContain("--left-chrome-pad");

    const chatBar = renderToStaticMarkup(
      <ChatTabBar
        tabs={[]} draft={false} totalChats={0} unreadCount={0} allChatsOpen={false}
        onToggleAllChats={() => {}} titleOf={() => ""} liveThreadIds={new Set()} t3LiveThreadIds={new Set()} waitingThreadIds={new Set()}
        onSelectTab={() => {}} onCloseTab={() => {}} onNewChat={() => {}} showSession={false} onToggleSession={() => {}} liveSessionCount={0}
      />,
    );
    expect(chatBar).toContain("pl-2");
    expect(chatBar).not.toContain("--left-chrome-pad");

    renderState({ section: "browser", browserTabs: [] });
    const browserEmpty = renderToStaticMarkup(<BrowserView />);
    expect(browserEmpty).toContain("pl-3");
    expect(browserEmpty).not.toContain("--left-chrome-pad");

    renderState({ section: "app", activeAppId: "app_slack", webApps: [slackApp], browserTabs: [tab({ tabId: 2, appId: "app_slack" })] });
    const appChrome = renderToStaticMarkup(<BrowserView />);
    expect(appChrome).toContain("pl-3");
    expect(appChrome).not.toContain("--left-chrome-pad");
  });

  test("toastPlacement uses top placement when sidebar is collapsed over a native tab", () => {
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
    expect(html).toContain('data-sidebar-collapsed="false"');
    expect(html).not.toContain("--left-chrome-pad");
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

  test("smooth width transition stays active during peek & native browser views, and disables ONLY while actively dragging ResizeHandle", async () => {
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
    const peekHtml = renderToStaticMarkup(<AppShell />);
    const asideTag = peekHtml.match(/<aside[^>]*>/)?.[0] ?? "";
    expect(asideTag).toContain('data-app-sidebar="true"');
    expect(asideTag).toContain('data-sidebar-collapsed="false"');
    expect(asideTag).toContain('data-sidebar-peek="true"');
    expect(asideTag).toContain('data-sidebar-focused="true"');
    // Clean single focus indicator: no outer inset ring on <aside> or nested NavScopeFrame ring when sidebarFocused.
    expect(asideTag).not.toContain("ring-1");
    expect(peekHtml).not.toContain('bg-hover/30 ring-1 ring-inset');
    expect(asideTag).not.toContain("fixed");
    expect(asideTag).toContain("transition-[width,box-shadow]");
    expect(asideTag).toContain("overflow-hidden");
    expect(asideTag).toContain("motion-reduce:transition-none");
    expect(peekHtml).toContain('data-sidebar-toggle="pin"');

    // Mount expanded sidebar and drag ResizeHandle: transition-[width] disables during drag and returns on pointerup.
    useSidebarPrefs.setState({ collapsed: false });
    useHelmStore.setState({ ...cleanShellState });
    const { container } = await dom.mount(<AppShell />);
    const aside = () => container.querySelector<HTMLElement>("[data-app-sidebar]")!;
    const handle = container.querySelector<HTMLElement>('[aria-label="Resize sidebar"]')!;
    expect(aside().className).toContain("transition-[width,box-shadow]");
    expect(aside().className).toContain("motion-reduce:transition-none");

    await act(async () => {
      handle.dispatchEvent(new MouseEvent("mousedown", { button: 0, clientX: 228, bubbles: true, cancelable: true }));
    });
    expect(aside().getAttribute("data-sidebar-resizing")).toBe("true");
    expect(aside().className).not.toContain("transition-[width,box-shadow]");

    await act(async () => {
      window.dispatchEvent(new MouseEvent("mouseup", { button: 0, clientX: 260, bubbles: true }));
    });
    expect(aside().getAttribute("data-sidebar-resizing")).toBeNull();
    expect(aside().className).toContain("transition-[width,box-shadow]");
  });

  test("NativeBrowserViewport forwards ResizeObserver bounds immediately and skips redundant identical rounded rects", async () => {
    const calls: DesktopTabBounds[] = [];
    let roCallback: ResizeObserverCallback | undefined;
    const prevRo = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) { roCallback = cb; }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    try {
      const fakeNative = {
        setBounds: (b: DesktopTabBounds) => { calls.push(b); },
        openDevTools: async () => {},
      } as unknown as DesktopBrowserApi;
      useHelmStore.setState({
        ...cleanShellState,
        section: "browser",
        activeBrowserTabId: 7,
        browserTabs: [tab({ tabId: 7 })],
        nativeBrowser: fakeNative,
      });

      const { container } = await dom.mount(<NativeBrowserViewport tabId={7} />);
      const el = container.querySelector<HTMLDivElement>('[data-native-tab="7"]')!;
      let left = 56;
      let width = 944;
      el.getBoundingClientRect = () => ({ left, top: 44, width, height: 700, right: left + width, bottom: 744, x: left, y: 44, toJSON: () => ({}) } as DOMRect);

      calls.length = 0;
      roCallback?.([], {} as ResizeObserver);
      expect(calls).toEqual([{ tabId: 7, x: 56, y: 44, width: 944, height: 700, visible: true }]);

      // Same rounded bounds → deduplicated (no redundant IPC).
      left = 56.2;
      width = 943.8;
      roCallback?.([], {} as ResizeObserver);
      expect(calls).toHaveLength(1);

      // Next animation frame of width transition → sent immediately in ResizeObserver callback.
      left = 112;
      width = 888;
      roCallback?.([], {} as ResizeObserver);
      expect(calls).toHaveLength(2);
      expect(calls[1]).toEqual({ tabId: 7, x: 112, y: 44, width: 888, height: 700, visible: true });
    } finally {
      globalThis.ResizeObserver = prevRo;
    }
  });
});

describe("direct icon clicks & navModHeld keycaps in collapsed icon rail", () => {
  test("clicking workspace, project, search, status, and utility icons in the collapsed rail navigates directly without expanding", async () => {
    const openedProjects: string[] = [];
    const projectThread = makeThread({
      id: projectThreadId(projectAlpha.id),
      projectId: projectAlpha.id,
      title: projectAlpha.name,
    });
    const liveRun = AgentRun.parse({
      id: newId("run"),
      agentId: role.id,
      threadId: projectThread.id,
      podId: newId("pod"),
      status: "running",
      model: "claude-sonnet-4-6",
    });

    useHelmStore.setState({
      ...cleanShellState,
      section: "board",
      webApps: [slackApp],
      browserTabs: [
        tab({ tabId: 10, title: "Docs" }),
        tab({ tabId: 20, title: "Slack", url: "https://app.slack.com/", appId: "app_slack" }),
      ],
      projects: [projectAlpha],
      threads: [projectThread],
      runs: [liveRun],
      openProjectChat: async (projectId) => {
        openedProjects.push(projectId);
        useHelmStore.setState({ section: "agents", threadId: projectThread.id, chatDraft: false });
        return projectThread;
      },
      refreshBrowserState: async () => {},
    });

    const { container } = await dom.mount(<AppShell />);
    const aside = container.querySelector<HTMLElement>("[data-app-sidebar]")!;
    expect(aside.getAttribute("data-sidebar-collapsed")).toBe("true");
    expect(container.querySelector("[data-rail-project-live]")).not.toBeNull();

    // Workspace items
    await click(container.querySelector<HTMLButtonElement>('[data-rail-item="app:app_slack"]')!);
    expect(useHelmStore.getState()).toMatchObject({ section: "app", activeAppId: "app_slack" });
    expect(useSidebarPrefs.getState().collapsed).toBe(true);

    await click(container.querySelector<HTMLButtonElement>('[data-rail-item="section:browser"]')!);
    expect(useHelmStore.getState().section).toBe("browser");

    await click(container.querySelector<HTMLButtonElement>('[data-rail-item="section:apps"]')!);
    expect(useHelmStore.getState().section).toBe("apps");

    await click(container.querySelector<HTMLButtonElement>('[data-rail-item="section:agents"]')!);
    expect(useHelmStore.getState().section).toBe("agents");

    await click(container.querySelector<HTMLButtonElement>('[data-rail-item="section:board"]')!);
    expect(useHelmStore.getState().section).toBe("board");

    // Project icon calls openProjectChat(p.id) and highlights that project icon.
    await click(container.querySelector<HTMLButtonElement>(`[data-rail-project="${projectAlpha.id}"]`)!);
    expect(openedProjects).toEqual([projectAlpha.id]);
    expect(container.querySelector(`[data-rail-project="${projectAlpha.id}"]`)?.getAttribute("aria-current")).toBe("page");

    // Bottom utilities & top controls
    await click(container.querySelector<HTMLButtonElement>("[data-rail-clips]")!);
    expect(useHelmStore.getState().section).toBe("clips");

    await click(container.querySelector<HTMLButtonElement>("[data-rail-quiet-time]")!);
    expect(useHelmStore.getState()).toMatchObject({ section: "settings", settingsTab: "quiet" });

    await click(container.querySelector<HTMLButtonElement>("[data-rail-settings]")!);
    expect(useHelmStore.getState().section).toBe("settings");

    await click(container.querySelector<HTMLButtonElement>("[data-ask-agent-sidebar]")!);
    expect(useHelmStore.getState().section).toBe("agents");

    // Search opens Command Palette without expanding sidebar.
    await click(container.querySelector<HTMLButtonElement>("[data-collapsed-search]")!);
    expect(document.querySelector("dialog[open]")).not.toBeNull();
    expect(useSidebarPrefs.getState().collapsed).toBe(true);
  });

  test("holding ⌘ / Ctrl (navModHeld) in collapsed rail shows Ask Helm ⌘J, Search ⌘P, and workspace ScopeBadges in global scope", async () => {
    useHelmStore.setState({
      ...cleanShellState,
      section: "board",
      webApps: [slackApp],
      sidebarOrder: [],
      navModHeld: false,
    });
    const { container } = await dom.mount(<AppShell />);
    expect(container.querySelector("[data-ask-helm-badge]")).toBeNull();
    expect(container.querySelector("[data-search-badge]")).toBeNull();
    expect(container.querySelectorAll("[data-scope-badge]").length).toBe(0);

    await act(async () => { useHelmStore.setState({ navModHeld: true }); });
    const askBadge = container.querySelector("[data-ask-helm-badge]");
    expect(askBadge?.textContent).toBe(macKeys ? "⌘J" : "Ctrl+J");
    expect(container.querySelector("[data-search-badge]")?.textContent).toBe(macKeys ? "⌘P" : "Ctrl+P");
    // Workspace order: Slack (1), Browser (2), Board (3), Apps (4), Chat (5).
    const badges = [...container.querySelectorAll("[data-scope-badge]")].map((el) => el.getAttribute("data-scope-badge"));
    expect(badges).toEqual(["1", "2", "3", "4", "5"]);

    // When locked onto multi-tab Browser (item scope), workspace ScopeBadges hide while Ask Helm & Search stay visible.
    await act(async () => {
      useHelmStore.setState({
        section: "browser",
        navScope: "item",
        activeBrowserTabId: 10,
        browserTabs: [tab({ tabId: 10, title: "A" }), tab({ tabId: 11, title: "B" })],
      });
    });
    const railBadges = container.querySelectorAll("[data-sidebar-rail] [data-scope-badge]");
    expect(railBadges.length).toBe(0);
    expect(container.querySelector("[data-sidebar-rail] [data-ask-helm-badge]")).not.toBeNull();
    expect(container.querySelector("[data-sidebar-rail] [data-search-badge]")).not.toBeNull();
  });
});

describe("macOS drag-region clickability regression", () => {
  test("styles.css exempts interactive controls inside [data-drag-region] and standalone [data-no-drag]", () => {
    const css = readFileSync(resolve(import.meta.dir, "../styles.css"), "utf8");
    expect(css).toContain("[data-drag-region] { -webkit-app-region: drag; }");
    expect(css).toContain("[data-drag-region] button");
    expect(css).toContain("[data-drag-region] a");
    expect(css).toContain("[data-drag-region] input");
    expect(css).toContain('[data-drag-region] [role="button"]');
    expect(css).toContain("[data-no-drag]");
    expect(css).toContain("-webkit-app-region: no-drag");
    // Sidebar focus uses clean unclipped inset highlight instead of the global clipped 2px outer outline.
    expect(css).toContain("[data-app-sidebar] button:focus-visible");
    expect(css).toContain("outline: none;");
  });

  test("top-bar and rail interactive controls are never inside an un-exempted drag region or overlapped by a fixed cluster on macOS", async () => {
    window.helmDesktop = { platform: "darwin", onShortcut: () => () => {} } as unknown as HelmDesktopBridge;
    useHelmStore.setState({ ...cleanShellState, webApps: [slackApp], projects: [projectAlpha] });

    // Collapsed rail on macOS
    const { container } = await dom.mount(<AppShell />);
    expect(container.querySelector("[data-sidebar-collapsed-controls]")).toBeNull();
    const dragSpacer = container.querySelector("[data-rail-drag-spacer]");
    expect(dragSpacer?.getAttribute("data-drag-region")).toBe("true");
    expect(dragSpacer?.querySelector("button")).toBeNull();

    const collapsedControls = container.querySelectorAll<HTMLButtonElement>("[data-sidebar-rail] button:not(.icon-btn)");
    expect(collapsedControls.length).toBeGreaterThanOrEqual(8);
    for (const button of collapsedControls) {
      expect(button.closest("[data-drag-region]")).toBeNull();
      expect(button.hasAttribute("data-no-drag")).toBe(true);
    }

    // Expanded sidebar on macOS: header buttons sit outside [data-drag-region] and carry data-no-drag.
    await act(async () => { useSidebarPrefs.getState().setSidebarCollapsed(false); });
    const headerButtons = container.querySelectorAll<HTMLButtonElement>("[data-sidebar-header] button");
    expect(headerButtons.length).toBeGreaterThanOrEqual(4);
    for (const button of headerButtons) {
      expect(button.closest("[data-drag-region]")).toBeNull();
      expect(button.hasAttribute("data-no-drag")).toBe(true);
    }
    const sidebarDragSpacers = container.querySelectorAll("[data-sidebar-header] [data-drag-region]");
    expect(sidebarDragSpacers.length).toBeGreaterThanOrEqual(2);
    for (const spacer of sidebarDragSpacers) {
      expect(spacer.querySelector("button")).toBeNull();
    }

    // Main header bars (HorizontalTabBar, ChatTabBar, BrowserView) also mark interactive controls data-no-drag.
    renderState({
      ...cleanShellState,
      section: "browser",
      activeBrowserTabId: 1,
      browserTabs: [tab({ tabId: 1, title: "Docs" })],
    });
    expect(renderToStaticMarkup(<HorizontalTabBar target={{ kind: "section", section: "browser", key: "section:browser" }} docked />))
      .toContain('data-no-drag="true"');
    expect(renderToStaticMarkup(
      <ChatTabBar
        tabs={[]} draft={false} totalChats={0} unreadCount={0} allChatsOpen={false}
        onToggleAllChats={() => {}} titleOf={() => ""} liveThreadIds={new Set()} t3LiveThreadIds={new Set()} waitingThreadIds={new Set()}
        onSelectTab={() => {}} onCloseTab={() => {}} onNewChat={() => {}} showSession={false} onToggleSession={() => {}} liveSessionCount={0}
      />,
    )).toContain('data-no-drag="true"');
    expect(renderToStaticMarkup(<BrowserView />)).toContain('data-no-drag="true"');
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

  test("⌘\\ toggles between collapsed icon rail and expanded sidebar on the same <aside>, and pins when peek-open", async () => {
    useHelmStore.setState({ ...cleanShellState });
    const { container } = await dom.mount(<AppShell />);
    expect(useSidebarPrefs.getState().collapsed).toBe(true);
    const aside = container.querySelector<HTMLElement>("[data-app-sidebar]")!;
    expect(aside).not.toBeNull();
    expect(aside.getAttribute("data-sidebar-collapsed")).toBe("true");
    expect(container.querySelector('[aria-label="Resize sidebar"]')).toBeNull();

    // ⌘\ expands the exact same <aside> element (smooth width transition, never unmounted/remounted).
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "\\", metaKey: macKeys, ctrlKey: !macKeys, bubbles: true, cancelable: true }));
    });
    expect(useSidebarPrefs.getState().collapsed).toBe(false);
    expect(container.querySelector("[data-app-sidebar]") === aside).toBe(true);
    expect(aside.getAttribute("data-sidebar-collapsed")).toBe("false");
    expect(container.querySelector('[aria-label="Resize sidebar"]')).not.toBeNull();

    // ⌘\ collapses back to the icon rail on the same <aside>.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "\\", metaKey: macKeys, ctrlKey: !macKeys, bubbles: true, cancelable: true }));
    });
    expect(useSidebarPrefs.getState().collapsed).toBe(true);
    expect(container.querySelector("[data-app-sidebar]") === aside).toBe(true);
    expect(aside.getAttribute("data-sidebar-collapsed")).toBe("true");
    expect(container.querySelector('[aria-label="Resize sidebar"]')).toBeNull();

    // While peek-open, clicking Pin (or ⌘\) pins the sidebar open permanently.
    await act(async () => { useHelmStore.getState().openSidebarFocus(); });
    expect(useHelmStore.getState()).toMatchObject({ sidebarPeekOpen: true, sidebarFocused: true });
    expect(aside.getAttribute("data-sidebar-collapsed")).toBe("false");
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

  test("double-tap ⌘⌘ peeks open collapsed rail, calls focusShell, focuses active nav button, supports Arrow/Home/End/Enter, Esc, 2nd ⌘⌘, pointerdown, and ⌘1", async () => {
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
    const aside = container.querySelector<HTMLElement>("[data-app-sidebar]")!;
    expect(aside.getAttribute("data-sidebar-collapsed")).toBe("true");

    // Content focus (!sidebarFocused): ⌘2 switches horizontal Browser tab (Tab B), does NOT leave Browser.
    expect(effectiveNavScope(useHelmStore.getState())).toBe("item");
    expect(handleSectionNumberShortcut("2", useHelmStore.getState())).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "browser", activeBrowserTabId: 11 });

    // Double-tap ⌘⌘: expands collapsed rail in peek mode, focuses shell & active nav button.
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
    expect(container.querySelector("[data-app-sidebar]") === aside).toBe(true);
    expect(aside.getAttribute("data-sidebar-collapsed")).toBe("false");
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

    // Escape closes peek, returns cleanly to collapsed icon rail, restores item scope, and refocuses active native tab.
    focusCalls.length = 0;
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(useHelmStore.getState()).toMatchObject({ sidebarFocused: false, sidebarPeekOpen: false, navScope: "item" });
    expect(aside.getAttribute("data-sidebar-collapsed")).toBe("true");
    expect(focusCalls).toEqual(["focusTab:11"]);

    // ⌘⌘ again → then 2nd ⌘⌘ closes peek back to icon rail and refocuses native tab.
    focusCalls.length = 0;
    now += 500;
    await doubleTap();
    now += 40;
    await act(async () => { window.dispatchEvent(modEvent("keyup")); });
    expect(useHelmStore.getState().sidebarFocused).toBe(true);
    expect(aside.getAttribute("data-sidebar-collapsed")).toBe("false");
    now += 500;
    await doubleTap();
    now += 40;
    await act(async () => { window.dispatchEvent(modEvent("keyup")); });
    expect(useHelmStore.getState()).toMatchObject({ sidebarFocused: false, sidebarPeekOpen: false, navScope: "item" });
    expect(aside.getAttribute("data-sidebar-collapsed")).toBe("true");
    expect(focusCalls).toEqual(["focusShell", "focusTab:11"]);

    // ⌘⌘ → pointerdown inside <main> closes peek back to icon rail & restores scope WITHOUT stealing focus via focusTab.
    focusCalls.length = 0;
    now += 500;
    await doubleTap();
    now += 40;
    await act(async () => { window.dispatchEvent(modEvent("keyup")); });
    const main = container.querySelector("main")!;
    await act(async () => { main.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true })); });
    expect(useHelmStore.getState()).toMatchObject({ sidebarFocused: false, sidebarPeekOpen: false, navScope: "item" });
    expect(aside.getAttribute("data-sidebar-collapsed")).toBe("true");
    expect(focusCalls).toEqual(["focusShell"]);

    // ⌘⌘ (still holding 2nd ⌘) + ⌘1 activates Workspace #1 (Slack), returns to icon rail & refocuses Slack tab.
    focusCalls.length = 0;
    now += 500;
    await doubleTap();
    expect(useHelmStore.getState()).toMatchObject({ sidebarFocused: true, sidebarPeekOpen: true, navScope: "global" });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", metaKey: macKeys, ctrlKey: !macKeys, bubbles: true, cancelable: true }));
    });
    expect(useHelmStore.getState()).toMatchObject({ section: "app", activeAppId: "app_slack", sidebarFocused: false, sidebarPeekOpen: false });
    expect(aside.getAttribute("data-sidebar-collapsed")).toBe("true");
    expect(focusCalls).toContain("focusTab:20");

    // ⌘⌘ → rove to Board button and press Enter → navigates to Board and returns to icon rail.
    now += 40;
    await act(async () => { window.dispatchEvent(modEvent("keyup")); });
    now += 500;
    await doubleTap();
    now += 40;
    await act(async () => { window.dispatchEvent(modEvent("keyup")); });
    const boardBtn = getSidebarNavButtons(aside).find((b) => b.textContent?.includes("Board"))!;
    expect(boardBtn).toBeDefined();
    boardBtn.focus();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(useHelmStore.getState()).toMatchObject({ section: "board", sidebarFocused: false, sidebarPeekOpen: false });
    expect(aside.getAttribute("data-sidebar-collapsed")).toBe("true");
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

describe("hover-hold overlay expansion of collapsed sidebar", () => {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  test("holding hover on collapsed rail expands as an overlay without reflowing main slot, and collapses back on leave", async () => {
    renderState({ ...cleanShellState, webApps: [slackApp], projects: [projectAlpha] });
    await dom.mount(<AppShell />);

    const slot = () => document.querySelector<HTMLElement>("[data-sidebar-slot]")!;
    const aside = () => document.querySelector<HTMLElement>("[data-app-sidebar]")!;
    expect(slot().style.width).toBe(`${SIDEBAR_RAIL_WIDTH_DEFAULT}px`);
    expect(aside().getAttribute("data-sidebar-collapsed")).toBe("true");
    expect(aside().hasAttribute("data-sidebar-overlay")).toBe(false);

    // Brief hover (< SIDEBAR_HOVER_OPEN_MS) does not expand immediately.
    await act(async () => {
      aside().dispatchEvent(new window.PointerEvent("pointerenter", { bubbles: false, pointerType: "mouse" }));
      aside().dispatchEvent(new window.PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }));
      await wait(Math.floor(SIDEBAR_HOVER_OPEN_MS / 2));
    });
    expect(aside().getAttribute("data-sidebar-collapsed")).toBe("true");

    // Holding hover past SIDEBAR_HOVER_OPEN_MS expands as an overlay while keeping [data-sidebar-slot] at railWidth!
    await act(async () => {
      await wait(SIDEBAR_HOVER_OPEN_MS);
    });
    expect(aside().getAttribute("data-sidebar-collapsed")).toBe("false");
    expect(aside().getAttribute("data-sidebar-overlay")).toBe("true");
    expect(aside().getAttribute("data-sidebar-hover")).toBe("true");
    expect(slot().style.width).toBe(`${SIDEBAR_RAIL_WIDTH_DEFAULT}px`);
    expect(aside().style.width).toBe("228px");
    expect(document.querySelector('[data-sidebar-toggle="pin"]')).not.toBeNull();

    // Leaving and quickly re-entering inside the grace window keeps the overlay open.
    await act(async () => {
      aside().dispatchEvent(new window.PointerEvent("pointerleave", { bubbles: false, pointerType: "mouse" }));
      await wait(Math.floor(SIDEBAR_HOVER_CLOSE_MS / 2));
      aside().dispatchEvent(new window.PointerEvent("pointerenter", { bubbles: false, pointerType: "mouse" }));
      await wait(SIDEBAR_HOVER_CLOSE_MS);
    });
    expect(aside().getAttribute("data-sidebar-hover")).toBe("true");

    // Leaving past SIDEBAR_HOVER_CLOSE_MS collapses cleanly back to the icon rail.
    await act(async () => {
      aside().dispatchEvent(new window.PointerEvent("pointerleave", { bubbles: false, pointerType: "mouse" }));
      await wait(SIDEBAR_HOVER_CLOSE_MS + 60);
    });
    expect(aside().getAttribute("data-sidebar-collapsed")).toBe("true");
    expect(aside().hasAttribute("data-sidebar-overlay")).toBe(false);
    expect(aside().style.width).toBe(`${SIDEBAR_RAIL_WIDTH_DEFAULT}px`);
  });

  test("direct rail click cancels pending hover open, navigation dismisses hover overlay without re-opening until leave, and Pin docks in-flow", async () => {
    renderState({ ...cleanShellState, webApps: [slackApp], projects: [projectAlpha] });
    await dom.mount(<AppShell />);

    const slot = () => document.querySelector<HTMLElement>("[data-sidebar-slot]")!;
    const aside = () => document.querySelector<HTMLElement>("[data-app-sidebar]")!;
    const clipsBtn = () => document.querySelector<HTMLButtonElement>("[data-rail-clips]")!;

    // Pointer enters then clicks Clips before hover-hold completes -> navigates without popping overlay open.
    await act(async () => {
      aside().dispatchEvent(new window.PointerEvent("pointerenter", { bubbles: false, pointerType: "mouse" }));
      clipsBtn().dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
      clipsBtn().click();
      await wait(SIDEBAR_HOVER_OPEN_MS + 60);
    });
    expect(useHelmStore.getState().section).toBe("clips");
    expect(aside().getAttribute("data-sidebar-collapsed")).toBe("true");

    // Leave and re-enter to hover-open, then click Pin -> permanently pinned in-flow.
    await act(async () => {
      aside().dispatchEvent(new window.PointerEvent("pointerleave", { bubbles: false, pointerType: "mouse" }));
      aside().dispatchEvent(new window.PointerEvent("pointerenter", { bubbles: false, pointerType: "mouse" }));
      await wait(SIDEBAR_HOVER_OPEN_MS + 60);
    });
    expect(aside().getAttribute("data-sidebar-overlay")).toBe("true");

    await click(document.querySelector<HTMLButtonElement>('[data-sidebar-toggle="pin"]')!);
    expect(useSidebarPrefs.getState().collapsed).toBe(false);
    expect(aside().hasAttribute("data-sidebar-overlay")).toBe(false);
    expect(slot().style.width).toBe("228px");
  });

  test("hovering only the macOS traffic-light spacer does not trigger hover-overlay expansion", async () => {
    window.helmDesktop = { platform: "darwin" } as HelmDesktopBridge;
    renderState({ ...cleanShellState });
    await dom.mount(<AppShell />);

    const aside = () => document.querySelector<HTMLElement>("[data-app-sidebar]")!;
    const spacer = () => document.querySelector<HTMLElement>("[data-rail-drag-spacer]")!;
    expect(spacer()).not.toBeNull();

    await act(async () => {
      spacer().dispatchEvent(new window.PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }));
      await wait(SIDEBAR_HOVER_OPEN_MS + 60);
    });
    expect(aside().getAttribute("data-sidebar-collapsed")).toBe("true");
  });

  test("unified sidebar keeps the exact same DOM button nodes across collapsed, hover-overlay, and pinned states (zero remount or scroll reset)", async () => {
    renderState({
      ...cleanShellState,
      webApps: [slackApp],
      browserTabs: [tab({ tabId: 1, title: "Docs" }), tab({ tabId: 2, title: "PRs" })],
      projects: [projectAlpha],
    });
    await dom.mount(<AppShell />);

    const aside = () => document.querySelector<HTMLElement>("[data-app-sidebar]")!;
    const boardBefore = document.querySelector<HTMLButtonElement>('[data-rail-item="section:board"]')!;
    const scrollBefore = document.querySelector<HTMLElement>("[data-sidebar-nav-region]")!;
    expect(boardBefore).not.toBeNull();

    await act(async () => {
      aside().dispatchEvent(new window.PointerEvent("pointerenter", { bubbles: false, pointerType: "mouse" }));
      aside().dispatchEvent(new window.PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }));
      await wait(SIDEBAR_HOVER_OPEN_MS + 60);
    });
    expect(aside().getAttribute("data-sidebar-overlay")).toBe("true");
    expect(document.querySelector<HTMLButtonElement>('[data-rail-item="section:board"]')).toBe(boardBefore);
    expect(document.querySelector<HTMLElement>("[data-sidebar-nav-region]")).toBe(scrollBefore);

    await click(document.querySelector<HTMLButtonElement>('[data-sidebar-toggle="pin"]')!);
    expect(document.querySelector<HTMLButtonElement>('[data-rail-item="section:board"]')).toBe(boardBefore);
    expect(document.querySelector<HTMLElement>("[data-sidebar-nav-region]")).toBe(scrollBefore);
  });

  test("NativeBrowserViewport uses freeze-frame snapshot during sidebar overlay without resizing or pushing WebContentsView", async () => {
    const calls: DesktopTabBounds[] = [];
    const snapshotsRequested: number[] = [];
    const fakeDataUrl = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/";
    const native = {
      setBounds: (bounds: DesktopTabBounds) => calls.push(bounds),
      captureSnapshot: async (tabId: number) => { snapshotsRequested.push(tabId); return fakeDataUrl; },
      openDevTools: async () => {},
    } as unknown as DesktopBrowserApi;

    renderState({
      ...cleanShellState,
      section: "app",
      activeAppId: "app_slack",
      webApps: [slackApp],
      browserTabs: [tab({ tabId: 7, appId: "app_slack", url: "https://app.slack.com/", title: "Slack" })],
      nativeBrowser: native,
      refreshBrowserState: async () => {},
    });
    await dom.mount(<AppShell />);

    const aside = () => document.querySelector<HTMLElement>("[data-app-sidebar]")!;
    const vp = () => document.querySelector<HTMLElement>('[data-native-tab="7"]')!;
    vp().getBoundingClientRect = () =>
      ({ left: 56, top: 44, right: 1440, bottom: 900, width: 1384, height: 856, x: 56, y: 44, toJSON: () => ({}) }) as DOMRect;
    calls.length = 0;

    // Hover over collapsed rail: precaptures snapshot and hides native WebContentsView WITHOUT shrinking its width!
    await act(async () => {
      aside().dispatchEvent(new window.PointerEvent("pointerenter", { bubbles: false, pointerType: "mouse" }));
      aside().dispatchEvent(new window.PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }));
      await wait(SIDEBAR_HOVER_OPEN_MS + 80);
    });
    expect(snapshotsRequested).toEqual([7]);
    expect(useHelmStore.getState().sidebarOverlayCovering).toBe(true);
    expect(calls.some((c) => c.visible && c.width < 1384)).toBe(false);
    expect(calls.at(-1)).toEqual({ tabId: 7, x: 0, y: 0, width: 0, height: 0, visible: false });
    const img = document.querySelector<HTMLImageElement>('[data-native-tab-snapshot="7"]');
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toBe(fakeDataUrl);

    // Leave sidebar -> hover close grace collapses overlay while freeze-frame stays up during the 200ms slide-back.
    await act(async () => {
      aside().dispatchEvent(new window.PointerEvent("pointerleave", { bubbles: false, pointerType: "mouse" }));
      await wait(SIDEBAR_HOVER_CLOSE_MS + 40);
    });
    expect(aside().getAttribute("data-sidebar-collapsed")).toBe("true");
    expect(useHelmStore.getState().sidebarOverlayCovering).toBe(true);

    // After the close transition completes, live WebContentsView restores at its exact full 1384px width.
    await act(async () => {
      await wait(SIDEBAR_OVERLAY_CLOSE_MS + 60);
    });
    expect(useHelmStore.getState().sidebarOverlayCovering).toBe(false);
    expect(document.querySelector('[data-native-tab-snapshot="7"]')).toBeNull();
    expect(calls.at(-1)).toEqual({ tabId: 7, x: 56, y: 44, width: 1384, height: 856, visible: true });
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
