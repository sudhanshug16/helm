import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act } from "react";
import {
  helmAgentTemplate, newId, nowIso, PodBrowserTab,
  type AgentId, type AgentRole, type AgentRun, type SecretRequest, type T3CodeWatch, type Task, type TaskId, type Thread, type ThreadId,
} from "@helm/protocol";
import { installMockElectron } from "./mock-electron";

installMockElectron();
import { BrowserStorage } from "../../electron/browser-storage";
import { ChatHistoryModal } from "../components/ChatHistoryModal";
import { WorkSidebarContent } from "../components/WorkSidebar";
import { CHAT_LAST_ACTIVE_KEY, selectChatsToTidy } from "../lib/auto-tidy";
import { DEFAULT_BROWSER_PREFS, type ClosedTabEntry } from "../lib/browser-features";
import { chatLabel } from "../lib/chat-list";
import { OPEN_CHAT_TABS_KEY } from "../lib/open-chat-tabs";
import { SPLIT_TABS_STORAGE_KEY } from "../lib/split-tabs";
import { SIDEBAR_WORK_ORDER_KEY } from "../lib/work-sidebar";
import { applyEvent, useHelmStore, type HelmState } from "../store/useHelmStore";
import { BrowserSettings } from "../views/BrowserSettings";
import { click, installDom, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";

const { initial } = storeHarness();
const roleId = newId("agent") as AgentId;
const role: AgentRole = { ...helmAgentTemplate(), id: roleId, createdAt: nowIso(), updatedAt: nowIso() };
const HOUR_MS = 60 * 60 * 1000;

const makeTab = (overrides: Partial<PodBrowserTab> & { tabId: number }): PodBrowserTab =>
  PodBrowserTab.parse({ url: `https://example.com/page/${overrides.tabId}`, title: `Page ${overrides.tabId}`, ...overrides });

const makeThread = (title: string, overrides: Partial<Thread> = {}): Thread => ({
  id: newId("thread") as ThreadId,
  kind: "side_chat",
  roleId,
  title,
  status: "active",
  unreadCount: 0,
  autoArchiveOnTaskLand: false,
  createdAt: "2026-12-26T08:00:00.000Z",
  updatedAt: "2026-12-26T08:00:00.000Z",
  ...overrides,
});

const makeTask = (key: string, title: string, status: Task["status"], overrides: Partial<Task> = {}): Task => ({
  id: newId("task") as TaskId,
  key,
  title,
  description: "",
  status,
  priority: "medium",
  labels: [],
  createdBy: "owner",
  createdAt: "2026-12-26T08:00:00.000Z",
  updatedAt: "2026-12-26T08:00:00.000Z",
  ...overrides,
}) as unknown as Task;

const resetStore = () => {
  try {
    localStorage.removeItem(OPEN_CHAT_TABS_KEY);
    localStorage.removeItem(SIDEBAR_WORK_ORDER_KEY);
    localStorage.removeItem(SPLIT_TABS_STORAGE_KEY);
    localStorage.removeItem(CHAT_LAST_ACTIVE_KEY);
  } catch { /* ignore */ }
  useHelmStore.setState({
    ...initial,
    roles: [role],
    defaultRoleId: roleId,
    browserClosedTabs: [],
    browserPrefs: DEFAULT_BROWSER_PREFS,
    chatLastActiveAt: {},
    splitGroups: [],
    openChatTabs: [],
    sidebarWorkOrder: [],
    notices: [],
    noticeActions: [],
  }, true);
};

/* ------------------------------------------------------------------------ */
/* 1. Tab Wrangler + Persistent Tab Corral (Electron BrowserManager/Storage) */
/* ------------------------------------------------------------------------ */

describe("Tab Wrangler & persistent closed-tab corral", () => {
  test("wrangleIdleTabs closes oldest idle unpinned regular tabs past 1h, preserves min 4 floor & protected tabs, and persists to disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-tab-wrangler-"));
    try {
      const storage = new BrowserStorage(dir);
      const { BrowserManager } = await import("../../electron/browser-manager");
      let clock = Date.parse("2026-12-26T12:00:00.000Z");

      const tabs = new Map<number, Record<string, unknown>>();
      const addFakeTab = (tabId: number, lastActiveAt: number, opts: {
        pinned?: boolean; audible?: boolean; agentActive?: boolean; appId?: string; visible?: boolean;
      } = {}) => {
        const info = makeTab({
          tabId,
          url: `https://example.com/t/${tabId}`,
          title: `Tab ${tabId}`,
          pinned: Boolean(opts.pinned),
          agentActive: Boolean(opts.agentActive),
          ...(opts.appId ? { appId: opts.appId } : {}),
        });
        tabs.set(tabId, {
          info,
          lastActiveAt,
          generation: 0,
          meta: { zoomFactor: 1, audible: Boolean(opts.audible), muted: false },
        });
      };

      // 7 regular tabs + 1 Slack Web App tab (must never be touched or counted against regular floor):
      // - tab 1: 3h idle (wrangle!)
      // - tab 2: 2h idle (wrangle!)
      // - tab 3: 90m idle, PINNED (locked — protect!)
      // - tab 4: 80m idle, AUDIBLE (protect!)
      // - tab 5: 75m idle, AGENT ACTIVE (protect!)
      // - tab 6: 70m idle (wrangle — brings regular tabs from 7 -> 4, hitting minTabs floor!)
      // - tab 7: 65m idle (would be > 1h, but spared by the min 4 open tabs floor!)
      // - tab 99: Slack Web App, 5h idle (protect!)
      addFakeTab(1, clock - 3 * HOUR_MS);
      addFakeTab(2, clock - 2 * HOUR_MS);
      addFakeTab(3, clock - 90 * 60_000, { pinned: true });
      addFakeTab(4, clock - 80 * 60_000, { audible: true });
      addFakeTab(5, clock - 75 * 60_000, { agentActive: true });
      addFakeTab(6, clock - 70 * 60_000);
      addFakeTab(7, clock - 65 * 60_000);
      addFakeTab(99, clock - 5 * HOUR_MS, { appId: "app_slack" });

      const broadcasts: { channel: string; payload: unknown }[] = [];
      const win = { isDestroyed: () => false, isFocused: () => false, webContents: { isDestroyed: () => false, send: () => {} } };
      const mgr = Object.assign(Object.create(BrowserManager.prototype), {
        disposed: false,
        win,
        tabs,
        closedTabs: [],
        agentOpenedTabs: new Set<number>(),
        popouts: new Map(),
        storage,
        tabFocus: { forget: () => {} },
        extensions: { removeTab: () => {}, isLoadedExtensionUrl: () => false },
        driver: { removeTab: () => {} },
        changed: () => {},
        emitTabMeta: () => {},
        broadcast: (channel: string, payload: unknown) => broadcasts.push({ channel, payload }),
        now: () => clock,
      }) as InstanceType<typeof BrowserManager>;

      const res = mgr.wrangleIdleTabs();
      expect(res.wrangled).toBe(3);
      // Tabs 1, 2, 6 were wrangled; 3 (pinned), 4 (audible), 5 (agent), 7 (min-4 floor), 99 (Slack) survived!
      expect([...tabs.keys()].sort((a, b) => a - b)).toEqual([3, 4, 5, 7, 99]);

      // Persisted across restarts in BrowserStorage with reason="wrangled"!
      const reloaded = new BrowserStorage(dir);
      const closed = reloaded.listClosedTabs();
      expect(closed.map((c) => c.url)).toEqual([
        "https://example.com/t/6",
        "https://example.com/t/2",
        "https://example.com/t/1",
      ]);
      expect(closed.every((c) => c.reason === "wrangled")).toBe(true);
      expect(broadcasts.some((b) => b.channel === "helm-browser-closed-tabs-changed")).toBe(true);

      // Re-running wrangleIdleTabs does nothing now that only 4 regular tabs remain
      expect(mgr.wrangleIdleTabs().wrangled).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/* ------------------------------------------------------------------------ */
/* 2. Chat Auto-Tidy + Shipped Task Removal + Primary Task Chat Title       */
/* ------------------------------------------------------------------------ */

describe("Chat auto-tidy & primary task chat title display", () => {
  afterEach(resetStore);

  test("selectChatsToTidy removes shipped/archived task chats & idle unactioned chats while protecting active work", () => {
    const now = Date.parse("2026-12-26T12:00:00.000Z");
    const oldIso = new Date(now - 2 * HOUR_MS).toISOString();
    const freshIso = new Date(now - 10 * 60_000).toISOString();

    const main = makeThread("Main", { kind: "role_main", updatedAt: oldIso });
    const idleSide = makeThread("Old quick question", { updatedAt: oldIso });
    const recentSide = makeThread("Recent brainstorm", { updatedAt: freshIso });
    const unreadSide = makeThread("Unread reply", { unreadCount: 1, updatedAt: oldIso });
    const runningSide = makeThread("Running agent", { updatedAt: oldIso });
    const t3Side = makeThread("Live T3 task", { updatedAt: oldIso });
    const secretSide = makeThread("Needs approval", { updatedAt: oldIso });
    const activeVisible = makeThread("Viewing right now", { updatedAt: oldIso });
    const archivedShipped = makeThread("T-10: Shipped", { kind: "task_thread", status: "archived", updatedAt: freshIso });
    const workingTask = makeTask("T-20", "In progress feature", "working");
    const workingTaskChat = makeThread("T-20: In progress feature", { kind: "task_thread", taskId: workingTask.id, updatedAt: oldIso });
    const shippedTask = makeTask("T-21", "Already shipped", "shipped");
    const shippedTaskChat = makeThread("T-21: Already shipped", { kind: "task_thread", taskId: shippedTask.id, updatedAt: freshIso });

    const all = [main, idleSide, recentSide, unreadSide, runningSide, t3Side, secretSide, activeVisible, archivedShipped, workingTaskChat, shippedTaskChat];
    const runs: Pick<AgentRun, "threadId" | "status">[] = [{ threadId: runningSide.id, status: "running" }];
    const t3Watches: T3CodeWatch[] = [{
      id: "w_1",
      serverName: "t3",
      t3ThreadId: "t3_1",
      helmThreadId: t3Side.id,
      status: "watching",
      t3Status: "working",
      createdAt: oldIso,
      updatedAt: oldIso,
    } as unknown as T3CodeWatch];
    const secretRequests: Pick<SecretRequest, "threadId" | "taskId" | "status">[] = [{ threadId: secretSide.id, status: "pending" }];

    const res = selectChatsToTidy({
      openChatTabs: all.map((t) => t.id),
      threads: all,
      tasks: [workingTask, shippedTask],
      runs,
      secretRequests,
      t3Watches,
      section: "agents",
      activeThreadId: activeVisible.id,
      chatLastActiveAt: {},
      now,
      idleMs: HOUR_MS,
      enabled: true,
    });

    expect(res.archivedIds.sort()).toEqual([archivedShipped.id, shippedTaskChat.id].sort());
    expect(res.idleIds).toEqual([idleSide.id]);
    // Main, recent, unread, running, T3, waiting secret, active-on-screen, and active working task stay untouched!
    expect(res.removeIds).not.toContain(main.id);
    expect(res.removeIds).not.toContain(recentSide.id);
    expect(res.removeIds).not.toContain(unreadSide.id);
    expect(res.removeIds).not.toContain(runningSide.id);
    expect(res.removeIds).not.toContain(t3Side.id);
    expect(res.removeIds).not.toContain(secretSide.id);
    expect(res.removeIds).not.toContain(activeVisible.id);
    expect(res.removeIds).not.toContain(workingTaskChat.id);
  });

  test("live thread.updated archive event removes shipped chat from sidebar without losing it from threads", () => {
    const c1 = makeThread("T-551: Shipped task", { kind: "task_thread" });
    const c2 = makeThread("Other chat");
    useHelmStore.setState({
      mode: "live",
      section: "board",
      threadId: c1.id,
      threads: [c1, c2],
      openChatTabs: [c1.id, c2.id],
      sidebarWorkOrder: [`chat:${c1.id}`, `chat:${c2.id}`],
    });
    const patch = applyEvent(useHelmStore.getState(), { type: "thread.updated", thread: { ...c1, status: "archived" } });
    useHelmStore.setState(patch);
    expect(useHelmStore.getState().openChatTabs).toEqual([c2.id]);
    expect(useHelmStore.getState().sidebarWorkOrder).toEqual([`chat:${c2.id}`]);
    expect(useHelmStore.getState().threads.find((t) => t.id === c1.id)?.status).toBe("archived");
  });

  test("chatLabel resolves the task title for a promoted primary side_chat even before DB title sync", () => {
    const taskId = newId("task") as TaskId;
    const primarySide = makeThread("Build the proposed project", { kind: "side_chat", taskId });
    const task = makeTask("T-551", "ActiveAdmin pickup slot dropdown red highlight", "working", { id: taskId, threadId: primarySide.id });
    expect(chatLabel(primarySide, undefined, task).title).toBe("T-551: ActiveAdmin pickup slot dropdown red highlight");

    // A secondary side chat linked to the same task keeps its own title
    const secondary = makeThread("QA checklist", { kind: "side_chat", taskId });
    expect(chatLabel(secondary, undefined, task).title).toBe("QA checklist");
  });
});

/* ------------------------------------------------------------------------ */
/* 3. Unified History UI (Tabs + Chats + Revive) & Browser Settings         */
/* ------------------------------------------------------------------------ */

describe("Unified History UI & Auto-tidy settings", () => {
  let dom: TestDom;
  beforeAll(async () => { dom = await installDom(); });
  afterAll(async () => { await dom.restore(); });
  afterEach(async () => { await dom.cleanup(); resetStore(); });

  test("History modal shows auto-tidied tabs and chats, restores tabs in 1 click, and revives archived shipped chats", async () => {
    const shippedTaskId = newId("task") as TaskId;
    const shippedTask = makeTask("T-551", "ActiveAdmin pickup slot red highlight", "shipped", { id: shippedTaskId });
    const shippedChat = makeThread("Build the proposed project", {
      kind: "side_chat",
      taskId: shippedTaskId,
      status: "archived",
      updatedAt: nowIso(),
    });
    shippedTask.threadId = shippedChat.id;
    const idleChat = makeThread("Idle brainstorm", { status: "active", updatedAt: nowIso() });
    const closedTab: ClosedTabEntry = {
      id: "ct_1",
      url: "https://github.com/noscrubs/pull/5437",
      title: "PR #5437",
      closedAt: nowIso(),
      reason: "wrangled",
    };

    const restoredTabs: string[] = [];
    const unarchivedIds: string[] = [];
    useHelmStore.setState({
      mode: "live",
      section: "board",
      chatHistoryOpen: true,
      threads: [shippedChat, idleChat],
      tasks: [],
      history: { shipped: [shippedTask], archived: [] },
      browserClosedTabs: [closedTab],
      restoreClosedTab: (async (id: string) => {
        restoredTabs.push(id);
        useHelmStore.setState((s) => ({ browserClosedTabs: s.browserClosedTabs.filter((c) => c.id !== id) }));
      }) as unknown as HelmState["restoreClosedTab"],
      unarchiveThread: (async (id: ThreadId) => {
        unarchivedIds.push(id);
        useHelmStore.setState((s) => ({
          threads: s.threads.map((t) => (t.id === id ? { ...t, status: "active" } : t)),
        }));
      }) as unknown as HelmState["unarchiveThread"],
    });

    const { container } = await dom.mount(<ChatHistoryModal />);
    expect(container.textContent).toContain("History");
    expect(container.querySelector('[data-history-tab-row="ct_1"]')).toBeTruthy();
    expect(container.textContent).toContain("Auto-tidied");
    expect(container.querySelector(`[data-history-chat-row="${idleChat.id}"]`)).toBeTruthy();

    // Switch to Archived filter → shipped task chat renders its canonical task title and 1-click Revive button!
    const archivedTab = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Archived"))!;
    await click(archivedTab);
    expect(container.textContent).toContain("T-551: ActiveAdmin pickup slot red highlight");
    expect(container.textContent).toContain("Shipped");
    const reviveBtn = container.querySelector<HTMLButtonElement>(`[data-revive-chat="${shippedChat.id}"]`)!;
    expect(reviveBtn).toBeTruthy();
    await click(reviveBtn);
    expect(unarchivedIds).toEqual([shippedChat.id]);
    expect(useHelmStore.getState().chatHistoryOpen).toBe(false);

    // Reopen History on Tabs filter and restore the auto-tidied tab in 1 click!
    await act(async () => { useHelmStore.setState({ chatHistoryOpen: true }); });
    const tabsFilter = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Tabs"))!;
    await click(tabsFilter);
    const restoreRowBtn = container.querySelector<HTMLButtonElement>('[data-history-tab-row="ct_1"] button')!;
    await click(restoreRowBtn);
    expect(restoredTabs).toEqual(["ct_1"]);
    expect(useHelmStore.getState().chatHistoryOpen).toBe(false);
  });

  test("WorkSidebar renders 'History' footer and stays empty after auto-tidy clears all idle chats", async () => {
    const oldIso = new Date(Date.now() - 3 * HOUR_MS).toISOString();
    const idleChat = makeThread("Old question", { updatedAt: oldIso });
    useHelmStore.setState({
      mode: "live",
      section: "board",
      threads: [idleChat],
      openChatTabs: [idleChat.id],
      sidebarWorkOrder: [`chat:${idleChat.id}`],
      browserTabs: [],
    });
    const tidied = useHelmStore.getState().tidyIdleChats();
    expect(tidied).toEqual({ archived: 0, idle: 1 });
    expect(useHelmStore.getState().openChatTabs).toEqual([]);

    // WorkSidebar must NOT resurrect the tidied chat back into the sidebar!
    const { container } = await dom.mount(<WorkSidebarContent mode="docked" />);
    expect(container.querySelector(`[data-sidebar-chat-row="${idleChat.id}"]`)).toBeNull();
    expect(container.querySelector("[data-chat-history-trigger]")?.textContent).toContain("History");
  });

  test("BrowserSettings exposes minimal Auto-tidy Tabs & Chats controls with 1h / 4-tab defaults", async () => {
    let tidied = false;
    useHelmStore.setState({
      mode: "live",
      browserPrefs: DEFAULT_BROWSER_PREFS,
      wrangleIdleNow: (async () => { tidied = true; return { tabs: 2, chats: 1 }; }) as unknown as HelmState["wrangleIdleNow"],
    });
    const { container } = await dom.mount(<BrowserSettings />);
    expect(container.textContent).toContain("Auto-tidy Tabs & Chats");
    expect(container.querySelector<HTMLSelectElement>('select[aria-label="Tidy after inactivity"]')?.value).toBe("60");
    expect(container.querySelector<HTMLSelectElement>('select[aria-label="Keep at least open tabs"]')?.value).toBe("4");
    await click(container.querySelector<HTMLButtonElement>("[data-auto-tidy-now]")!);
    expect(tidied).toBe(true);
  });
});
