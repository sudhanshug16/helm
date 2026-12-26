import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  helmAgentTemplate, newId, nowIso, PodBrowserTab,
  type AgentId, type AgentRole, type AgentRun, type SecretRequest, type T3CodeWatch, type Thread, type ThreadId, type WebApp,
} from "@helm/protocol";
import { AppShell, handleBrowserShortcut } from "../components/AppShell";
import { useSidebarPrefs } from "../lib/sidebar-prefs";
import { ChatTabBar } from "../components/ChatTabBar";
import { HorizontalTabBar } from "../components/HorizontalTabBar";
import { AgentsNav, PrimaryNav } from "../components/SidebarNav";
import {
  addOpenChatTab,
  OPEN_CHAT_TABS_KEY,
  pruneOpenChatTabs,
  removeOpenChatTab,
  resolveOpenChatTabs,
  selectSidebarBrowserTabs,
  SIDEBAR_BROWSER_TAB_LIMIT,
} from "../lib/open-chat-tabs";
import { SIDEBAR_CHAT_LIMIT } from "../lib/chat-list";
import { useDeveloperMode } from "../lib/dev-mode";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { AgentsView } from "../views/AgentsView";
import { BrowserView } from "../views/BrowserView";
import { click, installDom, press, type, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";

const { renderState } = storeHarness();

const roleId = newId("agent") as AgentId;
const role: AgentRole = { ...helmAgentTemplate(), id: roleId, createdAt: nowIso(), updatedAt: nowIso() };
const slackApp: WebApp = { id: "app_slack", name: "Slack", url: "https://app.slack.com/", order: 0, createdAt: nowIso() };

let tick = 0;
const makeThread = (title: string, overrides: Partial<Thread> = {}): Thread => {
  const at = new Date(Date.UTC(2026, 11, 20, 10, tick++)).toISOString();
  return {
    id: newId("thread") as ThreadId,
    roleId,
    title,
    kind: "side_chat",
    status: "active",
    autoArchiveOnTaskLand: false,
    unreadCount: 0,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
};

const makeTab = (overrides: Partial<PodBrowserTab> & { tabId: number }): PodBrowserTab =>
  PodBrowserTab.parse({ url: `https://tab${overrides.tabId}.example.com/`, title: `Tab ${overrides.tabId}`, ...overrides });

const makeRun = (threadId: ThreadId, overrides: Partial<AgentRun> = {}): AgentRun => ({
  id: newId("run"),
  threadId,
  agentId: roleId,
  status: "running",
  startedAt: "2026-12-20T10:04:00.000Z",
  ...overrides,
} as unknown as AgentRun);

const makeWatch = (helmThreadId: ThreadId, overrides: Partial<T3CodeWatch> = {}): T3CodeWatch => ({
  id: `t3w_${Math.random().toString(36).slice(2, 12)}` as unknown as T3CodeWatch["id"],
  helmThreadId,
  serverName: "mac-mini",
  t3ThreadId: `t3_${Math.random().toString(36).slice(2, 10)}`,
  title: "Ship Option D",
  status: "watching",
  link: "t3-thread://mac-mini/t1",
  createdAt: "2026-12-20T10:01:00.000Z",
  updatedAt: "2026-12-20T10:04:30.000Z",
  ...overrides,
} as unknown as T3CodeWatch);

/* ------------------------------------------------------------------------ */
/* 1. Pure helpers: open-chat-tabs.ts                                        */
/* ------------------------------------------------------------------------ */

describe("open-chat-tabs pure helpers", () => {
  test("SIDEBAR_BROWSER_TAB_LIMIT and SIDEBAR_CHAT_LIMIT are symmetric at 4", () => {
    expect(SIDEBAR_BROWSER_TAB_LIMIT).toBe(4);
    expect(SIDEBAR_CHAT_LIMIT).toBe(4);
  });

  test("selectSidebarBrowserTabs excludes app tabs, returns all when <= limit in pinned-first order", () => {
    const tabs = [
      makeTab({ tabId: 1, appId: "app_slack", title: "Slack" }),
      makeTab({ tabId: 2, title: "Docs" }),
      makeTab({ tabId: 3, title: "Pinned", pinned: true }),
      makeTab({ tabId: 4, title: "News" }),
    ];
    const result = selectSidebarBrowserTabs(tabs, 2, {});
    expect(result.items.map((t) => t.tabId)).toEqual([3, 2, 4]);
    expect(result.overflow).toBe(0);
  });

  test("selectSidebarBrowserTabs caps 15 tabs at 4: always includes active, prefers pinned & MRU, reports overflow", () => {
    const tabs = Array.from({ length: 15 }, (_, i) =>
      makeTab({ tabId: i + 1, pinned: i === 0 }),
    );
    const appTab = makeTab({ tabId: 99, appId: "app_slack" });
    const lastUsed: Record<number, number> = { 5: 300, 12: 500, 8: 200, 3: 100 };
    // Active is tab 14 (no lastUsed timestamp): must still be included alongside pinned tab 1 and MRU tabs 12 and 5.
    const result = selectSidebarBrowserTabs([...tabs, appTab], 14, lastUsed);
    expect(result.items).toHaveLength(4);
    expect(result.items.map((t) => t.tabId)).toEqual([1, 5, 12, 14]);
    expect(result.overflow).toBe(11);
  });

  test("addOpenChatTab appends without duplicating and preserves existing order", () => {
    const a = newId("thread") as ThreadId;
    const b = newId("thread") as ThreadId;
    const c = newId("thread") as ThreadId;
    expect(addOpenChatTab([], a)).toEqual([a]);
    expect(addOpenChatTab([a, b], c)).toEqual([a, b, c]);
    expect(addOpenChatTab([a, b, c], b)).toEqual([a, b, c]);
  });

  test("removeOpenChatTab picks nearest neighbor when closing active tab and keeps active when closing inactive", () => {
    const a = newId("thread") as ThreadId;
    const b = newId("thread") as ThreadId;
    const c = newId("thread") as ThreadId;
    // Closing middle active tab -> right neighbor
    expect(removeOpenChatTab([a, b, c], b, b)).toEqual({ open: [a, c], nextActive: c });
    // Closing last active tab -> left neighbor
    expect(removeOpenChatTab([a, b, c], c, c)).toEqual({ open: [a, b], nextActive: b });
    // Closing first active tab -> right neighbor
    expect(removeOpenChatTab([a, b, c], a, a)).toEqual({ open: [b, c], nextActive: b });
    // Closing sole tab -> no nextActive
    expect(removeOpenChatTab([a], a, a)).toEqual({ open: [] });
    // Closing inactive tab -> active stays unchanged
    expect(removeOpenChatTab([a, b, c], a, c)).toEqual({ open: [b, c], nextActive: c });
  });

  test("pruneOpenChatTabs drops deleted, archived, and handoff ids unless currently active", () => {
    const live = makeThread("Live");
    const archived = makeThread("Archived", { status: "archived" });
    const handoff = makeThread("Handoff", { handoff: { originRunId: newId("run"), skill: "general", effort: "low" } });
    const deleted = newId("thread") as ThreadId;

    expect(pruneOpenChatTabs([live.id, archived.id, handoff.id, deleted, live.id], [live, archived, handoff])).toEqual([live.id]);
    // Active archived thread stays visible while open.
    expect(pruneOpenChatTabs([live.id, archived.id, deleted], [live, archived], archived.id)).toEqual([live.id, archived.id]);
  });

  test("resolveOpenChatTabs auto-seeds on first open when empty, and respects empty draft state", () => {
    const threads = Array.from({ length: 6 }, (_, i) => makeThread(`Chat ${i}`));
    const active = threads[1]!;
    const seeded = resolveOpenChatTabs([], threads, active.id, false);
    expect(seeded).toHaveLength(4);
    expect(seeded[0]).toBe(active.id);
    expect(resolveOpenChatTabs([], threads, undefined, true)).toEqual([]);
  });
});

/* ------------------------------------------------------------------------ */
/* 2. Store: openChatTabs, closeChatTab, browserTabLastUsed                  */
/* ------------------------------------------------------------------------ */

describe("useHelmStore Option D state & actions", () => {
  afterEach(() => {
    try { localStorage.removeItem(OPEN_CHAT_TABS_KEY); } catch { /* ignore */ }
  });

  test("openThread / openChat seed and append non-handoff threads to openChatTabs; closeChatTab never archives threads", () => {
    const main = makeThread("Main", { kind: "role_main", updatedAt: "2026-12-25T10:03:00.000Z" });
    const a = makeThread("Alpha", { updatedAt: "2026-12-25T10:02:00.000Z" });
    const b = makeThread("Beta", { updatedAt: "2026-12-25T10:01:00.000Z" });
    const handoff = makeThread("Worker", { handoff: { originRunId: newId("run"), skill: "builder", effort: "high" } });

    renderState({ roles: [role], defaultRoleId: roleId, threads: [main, a, b, handoff], openChatTabs: [], chatDraft: false });
    const store = useHelmStore.getState();

    // First openChat auto-seeds active non-handoff threads starting with Main (excluding handoffs).
    store.openChat();
    expect(useHelmStore.getState().openChatTabs).toEqual([main.id, a.id, b.id]);

    // Opening a handoff never adds it to openChatTabs; closing `a` switches to neighbor `b`, never archiving.
    store.openThread(handoff.id);
    expect(useHelmStore.getState().openChatTabs).toEqual([main.id, a.id, b.id]);

    store.openThread(a.id);
    store.closeChatTab(a.id);
    expect(useHelmStore.getState().openChatTabs).toEqual([main.id, b.id]);
    expect(useHelmStore.getState().threadId).toBe(b.id);
    expect(useHelmStore.getState().threads.find((t) => t.id === a.id)?.status).toBe("active");

    // Re-opening `a` appends it to the end of the horizontal strip.
    store.openThread(a.id);
    expect(useHelmStore.getState().openChatTabs).toEqual([main.id, b.id, a.id]);
    store.closeChatTab(a.id);

    // Closing remaining tabs eventually lands on blank draft without archiving any thread.
    store.closeChatTab(b.id);
    expect(useHelmStore.getState().threadId).toBe(main.id);
    store.closeChatTab(main.id);
    expect(useHelmStore.getState().openChatTabs).toEqual([]);
    expect(useHelmStore.getState().chatDraft).toBe(true);
    expect(useHelmStore.getState().threads.find((t) => t.id === main.id)?.status).toBe("active");
  });

  test("openBrowser stamps browserTabLastUsed for regular tabs", () => {
    const t1 = makeTab({ tabId: 1 });
    const t2 = makeTab({ tabId: 2 });
    const appTab = makeTab({ tabId: 3, appId: "app_slack" });
    renderState({ browserTabs: [t1, t2, appTab], browserTabLastUsed: {} });

    useHelmStore.getState().openBrowser(2);
    expect(useHelmStore.getState().browserTabLastUsed[2]).toBeGreaterThan(0);
    expect(useHelmStore.getState().browserTabLastUsed[1]).toBeUndefined();
    expect(useHelmStore.getState().browserTabLastUsed[3]).toBeUndefined();
  });
});

/* ------------------------------------------------------------------------ */
/* 3. Symmetric MRU Left Sidebar & Docked HorizontalTabBar                   */
/* ------------------------------------------------------------------------ */

describe("Symmetric MRU Left Sidebar & Docked HorizontalTabBar", () => {
  test("Browser sidebar caps 15 tabs to 4 MRU rows + overflow button; Chat row has symmetric + New chat button", () => {
    const browserTabs = Array.from({ length: 15 }, (_, i) => makeTab({ tabId: i + 1 }));
    const chats = Array.from({ length: 6 }, (_, i) => makeThread(`Chat ${i}`));
    renderState({
      mode: "live",
      section: "browser",
      activeBrowserTabId: 10,
      browserTabs,
      browserTabLastUsed: { 10: 500, 4: 400, 12: 300, 2: 200 },
      roles: [role],
      defaultRoleId: roleId,
      threads: [makeThread("Main", { kind: "role_main" }), ...chats],
    });

    const primaryHtml = renderToStaticMarkup(<PrimaryNav boardWaiting={false} />);
    expect(primaryHtml.match(/data-browser-tab="/g)).toHaveLength(4);
    expect(primaryHtml).toContain('data-sidebar-browser-more="true"');
    expect(primaryHtml).toContain("+11 more in tab bar");
    expect(primaryHtml).toContain('data-browser-tab="10"');

    const agentsHtml = renderToStaticMarkup(<AgentsNav />);
    expect(agentsHtml).toContain('data-sidebar-new-chat="true"');
    expect(agentsHtml).toContain('aria-label="New chat"');
    expect(agentsHtml.match(/data-sidebar-chat="/g)).toHaveLength(4);
  });

  test("Browser renders docked HorizontalTabBar with all 15 scrollable tabs and no Dock button; single-tab Web App stays flat, multi-tab shows docked strip", () => {
    const fifteen = Array.from({ length: 15 }, (_, i) => makeTab({ tabId: i + 1 }));
    renderState({ mode: "live", section: "browser", browserTabs: fifteen, activeBrowserTabId: 7 });
    const browserHtml = renderToStaticMarkup(<BrowserView />);
    expect(browserHtml).toContain('data-horizontal-tab-bar="section:browser"');
    expect(browserHtml).toContain('data-docked="true"');
    expect(browserHtml).toContain("overflow-x-auto");
    expect(browserHtml).not.toContain("data-dock-button");
    expect(browserHtml.match(/data-horizontal-tab="/g)).toHaveLength(15);

    // Docked HorizontalTabBar component directly omits Dock button & popoutTitlebarPad.
    const dockedBar = renderToStaticMarkup(<HorizontalTabBar target={{ kind: "section", section: "browser", key: "section:browser" }} docked />);
    expect(dockedBar).not.toContain("data-dock-button");
    expect(dockedBar).not.toContain("pl-[80px]");

    // Single-tab Web App: flat (no tab bar)
    renderState({
      mode: "live", section: "app", activeAppId: "app_slack", webApps: [slackApp],
      browserTabs: [makeTab({ tabId: 1, appId: "app_slack", title: "Slack" })],
    });
    expect(renderToStaticMarkup(<BrowserView />)).not.toContain("data-horizontal-tab-bar");

    // Multi-tab Web App: docked HorizontalTabBar appears
    renderState({
      browserTabs: [makeTab({ tabId: 1, appId: "app_slack", title: "Slack 1" }), makeTab({ tabId: 2, appId: "app_slack", title: "Slack 2" })],
    });
    const multiWebAppHtml = renderToStaticMarkup(<BrowserView />);
    expect(multiWebAppHtml).toContain('data-horizontal-tab-bar="app:app_slack"');
    expect(multiWebAppHtml).toContain('data-docked="true"');
    expect(multiWebAppHtml).not.toContain("data-dock-button");
  });
});

/* ------------------------------------------------------------------------ */
/* 4. ChatTabBar, AllChatsPopover & Dedicated Resizable Session Drawer       */
/* ------------------------------------------------------------------------ */

describe("ChatTabBar, AllChatsPopover & Dedicated Resizable Session Drawer", () => {
  let dom: TestDom;
  const initial: HelmState = { ...useHelmStore.getInitialState() };

  beforeAll(async () => { dom = await installDom(); });
  afterEach(async () => {
    await dom.cleanup();
    try {
      localStorage.removeItem(OPEN_CHAT_TABS_KEY);
      localStorage.removeItem("helm.pane.chat-session-rail");
      localStorage.removeItem("helm.pane.app-sidebar");
    } catch { /* ignore */ }
    useHelmStore.setState(initial, true);
    useDeveloperMode.getState().resetForTests();
  });
  afterAll(() => dom.restore());

  test("ChatTabBar renders status indicators (spinner, T3 cyan dot in Developer Mode, waiting amber dot, unread dot) and supports close + middle-click close", async () => {
    const tRun = makeThread("Running chat");
    const tT3 = makeThread("T3 chat");
    const tWait = makeThread("Waiting chat");
    const tUnread = makeThread("Unread chat", { unreadCount: 2 });
    const closed: ThreadId[] = [];
    const selected: ThreadId[] = [];
    let newClicked = 0;

    // Developer Mode off: T3 cyan dot stays hidden.
    const { container, rerender } = await dom.mount(
      <ChatTabBar
        tabs={[tRun, tT3, tWait, tUnread]}
        activeThreadId={tRun.id}
        draft={false}
        totalChats={8}
        unreadCount={2}
        allChatsOpen={false}
        onToggleAllChats={() => {}}
        titleOf={(t) => t.title}
        liveThreadIds={new Set([tRun.id])}
        t3LiveThreadIds={new Set([tT3.id])}
        waitingThreadIds={new Set([tWait.id])}
        onSelectTab={(id) => selected.push(id)}
        onCloseTab={(id) => closed.push(id)}
        onNewChat={() => { newClicked++; }}
        showSession={false}
        onToggleSession={() => {}}
        liveSessionCount={3}
      />,
    );
    expect(container.querySelector(`[data-chat-tab="${tT3.id}"] [data-chat-tab-t3]`)).toBeNull();

    // Developer Mode on: T3 cyan dot appears.
    await act(async () => { useDeveloperMode.getState().setDeveloperMode(true); });
    await rerender(
      <ChatTabBar
        tabs={[tRun, tT3, tWait, tUnread]}
        activeThreadId={tRun.id}
        draft={false}
        totalChats={8}
        unreadCount={2}
        allChatsOpen={false}
        onToggleAllChats={() => {}}
        titleOf={(t) => t.title}
        liveThreadIds={new Set([tRun.id])}
        t3LiveThreadIds={new Set([tT3.id])}
        waitingThreadIds={new Set([tWait.id])}
        onSelectTab={(id) => selected.push(id)}
        onCloseTab={(id) => closed.push(id)}
        onNewChat={() => { newClicked++; }}
        showSession={false}
        onToggleSession={() => {}}
        liveSessionCount={3}
      />,
    );

    expect(container.querySelector("[data-all-chats-trigger]")?.textContent).toContain("All chats");
    expect(container.querySelector("[data-all-chats-count]")?.textContent).toBe("8");
    expect(container.querySelector("[data-all-chats-unread]")).toBeTruthy();
    expect(container.querySelector(`[data-chat-tab="${tRun.id}"] .animate-spin`)).toBeTruthy();
    expect(container.querySelector(`[data-chat-tab="${tT3.id}"] [data-chat-tab-t3]`)).toBeTruthy();
    expect(container.querySelector(`[data-chat-tab="${tWait.id}"] [data-chat-tab-waiting]`)).toBeTruthy();
    expect(container.querySelector(`[data-chat-tab="${tUnread.id}"] [data-chat-tab-unread]`)).toBeTruthy();
    expect(container.querySelector("[data-session-live-dot]")).toBeTruthy();
    expect(container.querySelector("[data-session-live-count]")?.textContent).toBe("3");

    // Click tab to select
    await click(container.querySelector<HTMLElement>(`[data-chat-tab="${tT3.id}"]`)!);
    expect(selected).toEqual([tT3.id]);

    // Click × button to close tab (does not bubble to select)
    await click(container.querySelector<HTMLButtonElement>(`[data-chat-tab="${tRun.id}"] button[aria-label="Close tab"]`)!);
    expect(closed).toEqual([tRun.id]);

    // Middle-click (auxclick button 1) closes tab
    await act(async () => {
      container.querySelector<HTMLElement>(`[data-chat-tab="${tUnread.id}"]`)!
        .dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
    });
    expect(closed).toEqual([tRun.id, tUnread.id]);

    // Click + button for new chat
    await click(container.querySelector<HTMLButtonElement>("[data-new-chat]")!);
    expect(newClicked).toBe(1);
  });

  test("AllChatsPopover opens from All chats trigger & openChatList, opens a tab on click, and dismisses cleanly on outside click / Escape", async () => {
    const main = makeThread("Main", { kind: "role_main" });
    const a = makeThread("Alpha project");
    const b = makeThread("Beta triage", { unreadCount: 1 });
    const secretReq = {
      id: "sec_option_d_1",
      threadId: a.id,
      status: "pending",
      title: "API Key",
      fields: [{ name: "api_key", label: "API Key", secret: true, required: true }],
      createdAt: nowIso(),
    } as unknown as SecretRequest;

    useHelmStore.setState({
      mode: "live",
      section: "agents",
      roles: [role],
      defaultRoleId: roleId,
      threads: [main, a, b],
      threadId: main.id,
      openChatTabs: [main.id],
      chatDraft: false,
      runs: [],
      t3Watches: [],
      secretRequests: [secretReq],
      call: (async () => ({ items: [] })) as unknown as HelmState["call"],
    });

    const { container } = await dom.mount(<AgentsView />);
    expect(container.querySelector("[data-all-chats-popover]")).toBeNull();
    expect(container.querySelector("[data-session-drawer]")).toBeNull();

    // Open popover via All chats trigger
    const trigger = container.querySelector<HTMLButtonElement>("[data-all-chats-trigger]")!;
    await click(trigger);
    expect(container.querySelector("[data-all-chats-popover]")).toBeTruthy();
    expect(container.querySelector(`[data-chat-row="${b.id}"]`)).toBeTruthy();

    // Escape clears search filter before dismissing popover
    const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="Search chats and messages"]')!;
    await type(searchInput, "Alpha");
    expect(searchInput.value).toBe("Alpha");
    await press(searchInput, "Escape");
    expect(searchInput.value).toBe("");
    expect(container.querySelector("[data-all-chats-popover]")).toBeTruthy();

    // Escape again closes the popover
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(container.querySelector("[data-all-chats-popover]")).toBeNull();

    // `openChatList("unread")` automatically reopens the popover
    await act(async () => {
      useHelmStore.getState().openChatList("unread");
    });
    expect(container.querySelector("[data-all-chats-popover]")).toBeTruthy();

    // Clicking a chat row opens it as a tab in ChatTabBar and closes the popover
    const rowBtn = container.querySelector<HTMLButtonElement>(`[data-chat-row="${b.id}"] button`)!;
    await click(rowBtn);
    expect(container.querySelector("[data-all-chats-popover]")).toBeNull();
    expect(useHelmStore.getState().threadId).toBe(b.id);
    expect(useHelmStore.getState().openChatTabs).toContain(b.id);
    expect(container.querySelector(`[data-chat-tab="${b.id}"]`)).toBeTruthy();

    // Escape while selecting exits selection mode without closing the popover
    await click(trigger);
    expect(container.querySelector("[data-all-chats-popover]")).toBeTruthy();
    const recentTab = [...container.querySelectorAll<HTMLButtonElement>("[data-all-chats-popover] button")].find((btn) => btn.textContent?.trim() === "Recent")!;
    await click(recentTab);
    const selectBtn = container.querySelector<HTMLButtonElement>("[data-chat-toolbar] button")!;
    await click(selectBtn);
    expect(container.querySelector('[data-chat-toolbar][data-selecting="true"]')).toBeTruthy();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(container.querySelector("[data-all-chats-popover]")).toBeTruthy();
    expect(container.querySelector('[data-chat-toolbar][data-selecting="true"]')).toBeNull();

    // Outside click dismisses the popover when not selecting
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(container.querySelector("[data-all-chats-popover]")).toBeNull();
  });

  test("Dedicated resizable right Session drawer toggles cleanly and resizes via keyboard", async () => {
    useDeveloperMode.getState().setDeveloperMode(true);
    const main = makeThread("Main", { kind: "role_main" });
    const side = makeThread("Deploy release");
    useHelmStore.setState({
      mode: "live",
      section: "agents",
      roles: [role],
      defaultRoleId: roleId,
      threads: [main, side],
      threadId: main.id,
      openChatTabs: [main.id],
      runs: [makeRun(side.id, { summary: "Running migration" })],
      t3Watches: [makeWatch(main.id)],
    });

    const { container } = await dom.mount(<AgentsView />);
    expect(container.querySelector("[data-session-drawer]")).toBeNull();

    const toggle = container.querySelector<HTMLButtonElement>("[data-session-toggle]")!;
    expect(toggle.querySelector("[data-session-live-count]")?.textContent).toBe("2");
    await click(toggle);

    const drawer = container.querySelector<HTMLElement>("[data-session-drawer]")!;
    expect(drawer).toBeTruthy();
    expect(drawer.style.width).toBe("280px");
    expect(container.querySelector("[data-live-session-rail]")).toBeTruthy();

    const handle = container.querySelector<HTMLElement>('[aria-label="Resize session drawer"]')!;
    expect(handle).toBeTruthy();
    // edge="start": ArrowLeft grows the right drawer by 16px (280 -> 296)
    await press(handle, "ArrowLeft");
    expect(drawer.style.width).toBe("296px");
    expect(localStorage.getItem("helm.pane.chat-session-rail")).toBe("296");

    // Close button dismisses drawer
    await click(container.querySelector<HTMLButtonElement>('button[aria-label="Close session drawer"]')!);
    expect(container.querySelector("[data-session-drawer]")).toBeNull();
  });
});

/* ------------------------------------------------------------------------ */
/* 5. AppShell Resizable Left Sidebar & ⌘T / ⌘W Parity in Chat               */
/* ------------------------------------------------------------------------ */

describe("AppShell Resizable Sidebar & ⌘T / ⌘W Parity", () => {
  afterEach(() => {
    try { localStorage.removeItem("helm.pane.app-sidebar"); } catch { /* ignore */ }
  });

  test("AppShell renders flex resizable sidebar with ResizeHandle when expanded", () => {
    renderState({ mode: "live", section: "board", roles: [role], defaultRoleId: roleId });
    useSidebarPrefs.setState({ collapsed: false });
    try {
      const html = renderToStaticMarkup(<AppShell />);
      expect(html).toContain('data-app-sidebar="true"');
      expect(html).toContain('style="width:228px"');
      expect(html).toContain('aria-label="Resize sidebar"');
      expect(html).toContain('data-resize-handle="vertical"');
      expect(html).not.toContain("grid-cols-[228px_minmax(0,1fr)]");
    } finally {
      useSidebarPrefs.setState({ collapsed: true });
    }
  });

  test("⌘T opens a new chat tab and ⌘W closes the active chat tab or draft in Chat", () => {
    const main = makeThread("Main", { kind: "role_main" });
    const side = makeThread("Feature planning");
    renderState({
      mode: "live",
      section: "agents",
      roles: [role],
      defaultRoleId: roleId,
      threads: [main, side],
      threadId: side.id,
      openChatTabs: [main.id, side.id],
      chatDraft: false,
      overlayModalCount: 0,
    });

    // ⌘T opens a blank draft tab
    expect(handleBrowserShortcut("t", useHelmStore.getState())).toBe(true);
    expect(useHelmStore.getState().chatDraft).toBe(true);
    expect(useHelmStore.getState().openChatTabs).toEqual([main.id, side.id]);

    // ⌘W on draft closes the draft and returns to the active open tab
    expect(handleBrowserShortcut("w", useHelmStore.getState())).toBe(true);
    expect(useHelmStore.getState().chatDraft).toBe(false);
    expect(useHelmStore.getState().threadId).toBe(side.id);

    // ⌘W on an open chat tab closes ONLY the tab (never archives!) and switches to neighbor
    expect(handleBrowserShortcut("w", useHelmStore.getState())).toBe(true);
    expect(useHelmStore.getState().openChatTabs).toEqual([main.id]);
    expect(useHelmStore.getState().threadId).toBe(main.id);
    expect(useHelmStore.getState().threads.find((t) => t.id === side.id)?.status).toBe("active");

    // ⌘W on the last open tab lands on blank draft
    expect(handleBrowserShortcut("w", useHelmStore.getState())).toBe(true);
    expect(useHelmStore.getState().openChatTabs).toEqual([]);
    expect(useHelmStore.getState().chatDraft).toBe(true);
  });
});
