import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import {
  helmAgentTemplate, newId, nowIso, PodBrowserTab, type AgentId, type AgentRole, type Thread, type ThreadId, type WebApp,
} from "@helm/protocol";
import { FocusController } from "../../electron/focus-controller";
import { installMockElectron } from "./mock-electron";

installMockElectron();
import { handleBrowserShortcut, handleSplitFocusShortcut } from "../components/AppShell";
import { runBrowserTabMenuAction } from "../components/BrowserTabMenu";
import { nativeViewportHidden } from "../components/NativeOverlay";
import { SplitStage } from "../components/SplitStage";
import { WorkSidebarContent } from "../components/WorkSidebar";
import { findVerticalDropTarget } from "../lib/pointer-reorder";
import {
  activeSplitGroupOf, activeSplitTargetOf, createOrUpdateSplit, promoteDraftInSplits, readSplitGroups,
  removePaneFromSplits, separateSplit, SPLIT_TABS_STORAGE_KEY, swapSplitSides, visibleNativeTabIdsOf,
  writeSplitGroups,
} from "../lib/split-tabs";
import { useSidebarPrefs } from "../lib/sidebar-prefs";
import { resolveSidebarWorkItems, SIDEBAR_WORK_ORDER_KEY } from "../lib/work-sidebar";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { click, installDom, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";

const { initial } = storeHarness();
const roleId = newId("agent") as AgentId;
const role: AgentRole = { ...helmAgentTemplate(), id: roleId, createdAt: nowIso(), updatedAt: nowIso() };
const slackApp: WebApp = { id: "app_slack", name: "Slack", url: "https://app.slack.com/", order: 0, createdAt: nowIso() };

const pointer = (type: string, init: MouseEventInit = {}) =>
  typeof PointerEvent !== "undefined"
    ? new PointerEvent(type, { bubbles: true, cancelable: true, ...init })
    : new MouseEvent(type, { bubbles: true, cancelable: true, ...init });

const makeTab = (overrides: Partial<PodBrowserTab> & { tabId: number }): PodBrowserTab =>
  PodBrowserTab.parse({ url: `https://github.com/noscrubs/pull/${overrides.tabId}`, title: `PR #${overrides.tabId}`, ...overrides });

const makeThread = (title: string, overrides: Partial<Thread> = {}): Thread => ({
  id: newId("thread") as ThreadId,
  kind: "side_chat",
  roleId,
  title,
  status: "active",
  unreadCount: 0,
  autoArchiveOnTaskLand: false,
  createdAt: "2026-12-26T10:00:00.000Z",
  updatedAt: "2026-12-26T10:00:00.000Z",
  ...overrides,
});

const resetAll = () => {
  try {
    localStorage.removeItem(SPLIT_TABS_STORAGE_KEY);
    localStorage.removeItem(SIDEBAR_WORK_ORDER_KEY);
    localStorage.removeItem("helm.chat.openTabs");
  } catch { /* ignore */ }
  useSidebarPrefs.setState({ collapsed: false });
  useHelmStore.setState({
    ...initial,
    splitGroups: [],
    attachedChats: {},
    sidebarWorkOrder: [],
    sidebarWorkFilter: "all",
    floatingOverlayCount: 0,
    sidebarAutoHiddenForAsk: false,
    notices: [],
    noticeActions: [],
  }, true);
};

/* ------------------------------------------------------------------------ */
/* 1. Pure Split Tabs model & exclusions                                    */
/* ------------------------------------------------------------------------ */

describe("Split Tabs model", () => {
  afterEach(resetAll);

  test("supports tab|chat, chat|chat, tab|tab, app|chat, app|tab, studio|chat and rejects self-split", () => {
    const c1 = makeThread("Chat 1");
    const c2 = makeThread("Chat 2");
    const selfSplit = createOrUpdateSplit([], { kind: "tab", tabId: 1 }, { kind: "tab", tabId: 1 });
    expect(selfSplit.group).toBeUndefined();
    expect(selfSplit.groups).toHaveLength(0);

    // Build several disjoint groups across all compatible kinds
    let groups = createOrUpdateSplit([], { kind: "tab", tabId: 1 }, { kind: "chat", threadId: c1.id }, { id: "g1" }).groups;
    groups = createOrUpdateSplit(groups, { kind: "tab", tabId: 2 }, { kind: "tab", tabId: 3 }, { id: "g2" }).groups;
    groups = createOrUpdateSplit(groups, { kind: "app", appId: "app_slack" }, { kind: "chat", threadId: c2.id }, { id: "g3" }).groups;
    groups = createOrUpdateSplit(groups, { kind: "studio", studioAppId: "app_crm", title: "CRM" }, { kind: "draft", draftId: "d1" }, { id: "g4" }).groups;
    expect(groups).toHaveLength(4);

    // Splitting tab:1 with tab:2 cleanly detaches c1 and tab:3 into `displaced`
    const reSplit = createOrUpdateSplit(groups, { kind: "tab", tabId: 1 }, { kind: "tab", tabId: 2 }, { id: "g5" });
    expect(reSplit.displaced).toEqual([{ kind: "chat", threadId: c1.id }, { kind: "tab", tabId: 3 }]);
    expect(reSplit.groups.map((g) => g.id)).toEqual(["g3", "g4", "g5"]);

    // Swap preserves focus on the user's side and inverts ratio
    const swapped = swapSplitSides(reSplit.groups, "g5");
    const g5 = swapped.find((g) => g.id === "g5")!;
    expect(g5.left).toEqual({ kind: "tab", tabId: 2 });
    expect(g5.right).toEqual({ kind: "tab", tabId: 1 });
    expect(g5.activeSide).toBe("left");

    // Promote draft in place
    const c3 = makeThread("CRM Chat");
    const promoted = promoteDraftInSplits(swapped, "d1", c3.id);
    expect(promoted.promotedGroup?.right).toEqual({ kind: "chat", threadId: c3.id });

    // Remove one pane dissolves only that group and returns survivor
    const removed = removePaneFromSplits(promoted.groups, "tab:2");
    expect(removed.dissolved).toHaveLength(1);
    expect(removed.dissolved[0]?.survivor).toEqual({ kind: "tab", tabId: 1 });
    expect(removed.groups.some((g) => g.id === "g5")).toBe(false);

    // Separate dissolves cleanly without closing either pane
    const sep = separateSplit(removed.groups, "g3");
    expect(sep.separated?.id).toBe("g3");
    expect(sep.groups.map((g) => g.id)).toEqual(["g4"]);
  });

  test("Board, Settings, Clips and empty Apps gallery can never participate in splits", () => {
    const t1 = makeTab({ tabId: 1 });
    const c1 = makeThread("Work");
    const base = {
      activeBrowserTabId: 1,
      activeAppId: "app_slack",
      activeAppTabs: {},
      threadId: c1.id,
      chatDraft: false,
      appsMode: "apps",
      browserTabs: [t1],
      threads: [c1],
      webApps: [slackApp],
      splitGroups: [{ id: "g1", left: { kind: "tab" as const, tabId: 1 }, right: { kind: "chat" as const, threadId: c1.id }, ratio: 0.5, activeSide: "left" as const, createdAt: 1 }],
    };
    expect(activeSplitTargetOf({ ...base, section: "board" })).toBeUndefined();
    expect(activeSplitTargetOf({ ...base, section: "settings" })).toBeUndefined();
    expect(activeSplitTargetOf({ ...base, section: "clips" })).toBeUndefined();
    expect(activeSplitTargetOf({ ...base, section: "apps", viewDetail: undefined })).toBeUndefined();
    expect(activeSplitGroupOf({ ...base, section: "board" })).toBeUndefined();
    expect(activeSplitGroupOf({ ...base, section: "settings" })).toBeUndefined();

    // Open Studio App IS splittable
    expect(activeSplitTargetOf({ ...base, section: "apps", viewDetail: { section: "apps", entityId: "app_crm", title: "CRM" } }))
      .toEqual({ kind: "studio", studioAppId: "app_crm", title: "CRM" });

    // visibleNativeTabIdsOf reports BOTH native tabs in tab|tab and app|tab splits, and keeps Browser visible when Chat pane is focused!
    const t2 = makeTab({ tabId: 2 });
    const slackTab = makeTab({ tabId: 10, appId: "app_slack", url: "https://app.slack.com/" });
    expect(visibleNativeTabIdsOf({ ...base, section: "agents", threadId: c1.id })).toEqual([1]);
    expect(nativeViewportHidden({
      mode: "live", overlayModalCount: 0, section: "agents", threadId: c1.id,
      browserTabs: [t1], threads: [c1], webApps: [slackApp], splitGroups: base.splitGroups, activeAppTabs: {},
    })).toBe(false);
    expect(visibleNativeTabIdsOf({
      ...base,
      section: "browser",
      activeBrowserTabId: 1,
      browserTabs: [t1, t2],
      splitGroups: [{ id: "dual", left: { kind: "tab", tabId: 1 }, right: { kind: "tab", tabId: 2 }, ratio: 0.5, activeSide: "right", createdAt: 1 }],
    })).toEqual([1, 2]);
    expect(visibleNativeTabIdsOf({
      ...base,
      section: "app",
      activeAppId: "app_slack",
      browserTabs: [t1, slackTab],
      splitGroups: [{ id: "appTab", left: { kind: "app", appId: "app_slack" }, right: { kind: "tab", tabId: 1 }, ratio: 0.5, activeSide: "left", createdAt: 1 }],
    })).toEqual([10, 1]);
  });

  test("persists valid split groups and ignores corrupted entries on reload", () => {
    const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
    const mem = new Map<string, string>();
    (globalThis as { localStorage?: Storage }).localStorage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.set(k, String(v)); },
      removeItem: (k: string) => { mem.delete(k); },
      clear: () => { mem.clear(); },
      key: (i: number) => [...mem.keys()][i] ?? null,
      get length() { return mem.size; },
    };
    try {
      const c1 = makeThread("Persist");
      writeSplitGroups([{ id: "sp_1", left: { kind: "tab", tabId: 9 }, right: { kind: "chat", threadId: c1.id }, ratio: 0.6, activeSide: "right", createdAt: 1 }]);
      expect(readSplitGroups()).toEqual([
        { id: "sp_1", left: { kind: "tab", tabId: 9 }, right: { kind: "chat", threadId: c1.id }, ratio: 0.6, activeSide: "right", createdAt: 1 },
      ]);
      localStorage.setItem(SPLIT_TABS_STORAGE_KEY, JSON.stringify([{ bad: true }, { id: "dup", left: { kind: "tab", tabId: 9 }, right: { kind: "tab", tabId: 9 } }]));
      expect(readSplitGroups()).toEqual([]);
    } finally {
      if (prevStorage === undefined) delete (globalThis as { localStorage?: Storage }).localStorage;
      else (globalThis as { localStorage?: Storage }).localStorage = prevStorage;
    }
  });

  test("sidebar collapses sidebar splits into ONE paired slot, hides place-anchored chats, and filters cleanly", () => {
    const t1 = makeTab({ tabId: 11, title: "Docs" });
    const t2 = makeTab({ tabId: 12, title: "PR #12" });
    const c1 = makeThread("Ask Docs");
    const c2 = makeThread("Slack thread");
    const c3 = makeThread("Solo chat");
    const splits = [
      { id: "sp_side", left: { kind: "tab" as const, tabId: 11 }, right: { kind: "chat" as const, threadId: c1.id }, ratio: 0.5, activeSide: "right" as const, createdAt: 1 },
      { id: "sp_slack", left: { kind: "app" as const, appId: "app_slack" }, right: { kind: "chat" as const, threadId: c2.id }, ratio: 0.62, activeSide: "right" as const, createdAt: 2 },
    ];
    const resolved = resolveSidebarWorkItems({
      browserTabs: [t1, t2],
      webApps: [slackApp],
      threads: [c1, c2, c3],
      openChatTabs: [c1.id, c2.id, c3.id],
      runs: [],
      secretRequests: [],
      attachedChats: {},
      splitGroups: splits,
      sidebarWorkOrder: ["tab:12", "split:sp_side", `chat:${c3.id}`],
    });
    // One paired row (`split:sp_side`) + tab:12 + c3; Slack's c2 does NOT duplicate in sidebar!
    expect(resolved.items.map((item) => (item.kind === "split" ? `split:${item.group.id}` : item.kind === "tab" ? `tab:${item.tab.tabId}` : `chat:${item.kind === "chat" ? item.thread.id : ""}`)))
      .toEqual(["tab:12", "split:sp_side", `chat:${c3.id}`]);

    // Both "tabs" and "chats" filters include the `tab | chat` paired tile
    const tabsOnly = resolveSidebarWorkItems({
      browserTabs: [t1, t2], webApps: [slackApp], threads: [c1, c2, c3], openChatTabs: [c1.id, c2.id, c3.id],
      runs: [], secretRequests: [], attachedChats: {}, splitGroups: splits,
    }, { filter: "tabs" });
    expect(tabsOnly.visibleRows.some((r) => r.kind === "split" && r.group.id === "sp_side")).toBe(true);
    expect(tabsOnly.visibleRows.some((r) => r.kind === "chat")).toBe(false);

    const chatsOnly = resolveSidebarWorkItems({
      browserTabs: [t1, t2], webApps: [slackApp], threads: [c1, c2, c3], openChatTabs: [c1.id, c2.id, c3.id],
      runs: [], secretRequests: [], attachedChats: {}, splitGroups: splits,
    }, { filter: "chats" });
    expect(chatsOnly.visibleRows.some((r) => r.kind === "split" && r.group.id === "sp_side")).toBe(true);
    expect(chatsOnly.visibleRows.some((r) => r.kind === "tab")).toBe(false);
  });

  test("findVerticalDropTarget separates edge insert zones from middle-50% split zone", () => {
    const rects = [
      { key: "tab:1", top: 0, bottom: 32, splittable: true },
      { key: "chat:a", top: 34, bottom: 66, splittable: true },
      { key: "split:s1", top: 68, bottom: 102, splittable: false },
    ];
    expect(findVerticalDropTarget(4, rects, { fromKey: "chat:a", allowSplit: true })).toEqual({ kind: "insert", index: 0 });
    expect(findVerticalDropTarget(16, rects, { fromKey: "chat:a", allowSplit: true })).toEqual({ kind: "split", targetKey: "tab:1", index: 0 });
    expect(findVerticalDropTarget(30, rects, { fromKey: "chat:a", allowSplit: true })).toEqual({ kind: "insert", index: 1 });
    // Existing split rows cannot accept another item into a 3-way split
    expect(findVerticalDropTarget(80, rects, { fromKey: "chat:a", allowSplit: true })).toEqual({ kind: "insert", index: 2 });
  });
});

/* ------------------------------------------------------------------------ */
/* 2. Interactive DOM: middle-click close, paired tile, drag-to-split, ⌘W   */
/* ------------------------------------------------------------------------ */

describe("Interactive Split Tabs & Middle-click close", () => {
  let dom: TestDom;
  beforeAll(async () => { dom = await installDom(); });
  afterAll(async () => { await dom.restore(); });
  afterEach(async () => { await dom.cleanup(); resetAll(); });

  test("middle-click prevents autoscroll and closes tabs, chats, drafts, and individual split halves", async () => {
    const closedTabs: number[] = [];
    const t1 = makeTab({ tabId: 301, title: "GitHub PR" });
    const t2 = makeTab({ tabId: 302, title: "Linear" });
    const c1 = makeThread("Debug logs");
    const c2 = makeThread("Deploy notes");
    useHelmStore.setState({
      mode: "live",
      section: "browser",
      activeBrowserTabId: 301,
      browserTabs: [t1, t2],
      threads: [c1, c2],
      openChatTabs: [c1.id, c2.id],
      chatDraft: true,
      roles: [role],
      defaultRoleId: roleId,
      closeBrowserTab: (async (id: number) => {
        closedTabs.push(id);
        useHelmStore.setState((s) => ({ browserTabs: s.browserTabs.filter((t) => t.tabId !== id) }));
      }) as unknown as HelmState["closeBrowserTab"],
    });

    const { container } = await dom.mount(<WorkSidebarContent mode="docked" />);

    // 1) Middle-click Browser tab row → prevents default on mousedown & closes tab on auxclick
    const tabRow = container.querySelector<HTMLElement>('[data-sidebar-tab-row="301"]')!;
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 1 });
    await act(async () => { tabRow.dispatchEvent(down); });
    expect(down.defaultPrevented).toBe(true);
    await act(async () => { tabRow.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 })); });
    expect(closedTabs).toEqual([301]);

    // 2) Middle-click standalone Chat row → removes from openChatTabs
    const chatRow = container.querySelector<HTMLElement>(`[data-sidebar-chat-row="${c1.id}"]`)!;
    await act(async () => { chatRow.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 })); });
    expect(useHelmStore.getState().openChatTabs).not.toContain(c1.id);

    // 3) Middle-click draft row → clears chatDraft
    const draftRow = container.querySelector<HTMLElement>("[data-sidebar-draft-row]")!;
    await act(async () => { draftRow.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 })); });
    expect(useHelmStore.getState().chatDraft).toBe(false);

    // 4) Pair t2 | c2 into a Split Tab → renders ONE paired tile, and middle-clicking ONLY the right half (c2) closes c2 and leaves t2 full-width!
    await act(async () => {
      useHelmStore.getState().splitWith({ kind: "tab", tabId: 302 }, { kind: "chat", threadId: c2.id }, { activeSide: "right", activate: true });
    });
    const splitRow = container.querySelector<HTMLElement>("[data-sidebar-split-row]")!;
    expect(splitRow).toBeTruthy();
    const rightHalf = splitRow.querySelector<HTMLElement>('[data-sidebar-split-half="right"]')!;
    await act(async () => { rightHalf.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 })); });

    expect(useHelmStore.getState().splitGroups).toHaveLength(0);
    expect(useHelmStore.getState().openChatTabs).not.toContain(c2.id);
    // Surviving tab t2 stays open and becomes the active single tab!
    expect(useHelmStore.getState().section).toBe("browser");
    expect(useHelmStore.getState().activeBrowserTabId).toBe(302);
    expect(container.querySelector('[data-sidebar-tab-row="302"]')).toBeTruthy();
  });

  test("drag onto middle of a sidebar row creates a Split Tab; Alt+click & right-click Open in split view work; Separate & Swap work", async () => {
    const t1 = makeTab({ tabId: 401, title: "API Spec" });
    const t2 = makeTab({ tabId: 402, title: "Staging" });
    const c1 = makeThread("Review spec");
    useHelmStore.setState({
      mode: "live",
      section: "browser",
      activeBrowserTabId: 401,
      browserTabs: [t1, t2],
      threads: [c1],
      openChatTabs: [c1.id],
      roles: [role],
      defaultRoleId: roleId,
      sidebarWorkOrder: ["tab:401", `chat:${c1.id}`, "tab:402"],
      updateBrowserTab: (async () => t1) as unknown as HelmState["updateBrowserTab"],
    });

    const { container } = await dom.mount(<WorkSidebarContent mode="docked" />);
    const rows = [...container.querySelectorAll<HTMLElement>("[data-sidebar-work-key]")];
    rows.forEach((row, idx) => {
      const top = idx * 34;
      row.getBoundingClientRect = () => ({ left: 0, right: 220, top, bottom: top + 32, width: 220, height: 32, x: 0, y: top, toJSON: () => ({}) });
    });

    // Drag chat:c1 onto the center (y=16) of tab:401 → shows Split drop highlight and pairs them!
    const chatRow = container.querySelector<HTMLElement>(`[data-sidebar-work-key="chat:${c1.id}"]`)!;
    await act(async () => { chatRow.dispatchEvent(pointer("pointerdown", { button: 0, clientX: 60, clientY: 50 })); });
    await act(async () => { window.dispatchEvent(pointer("pointermove", { clientX: 60, clientY: 16 })); });
    expect(container.querySelector('[data-sidebar-work-key="tab:401"]')?.getAttribute("data-sidebar-split-drop-target")).toBe("true");
    await act(async () => { window.dispatchEvent(pointer("pointerup", { clientX: 60, clientY: 16 })); });

    expect(useHelmStore.getState().splitGroups).toHaveLength(1);
    const group = useHelmStore.getState().splitGroups[0]!;
    expect(group.left).toEqual({ kind: "tab", tabId: 401 });
    expect(group.right).toEqual({ kind: "chat", threadId: c1.id });
    expect(container.querySelector(`[data-sidebar-split-row="${group.id}"]`)).toBeTruthy();

    // Right-click paired tile → Swap sides, then Separate split!
    await act(async () => {
      container.querySelector<HTMLElement>(`[data-sidebar-split-row="${group.id}"]`)!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector("[data-split-context-menu]")).toBeTruthy();
    await click(container.querySelector<HTMLButtonElement>('[data-menu-item="swap"]')!);
    expect(useHelmStore.getState().splitGroups[0]?.left).toEqual({ kind: "chat", threadId: c1.id });
    expect(useHelmStore.getState().splitGroups[0]?.right).toEqual({ kind: "tab", tabId: 401 });

    await act(async () => {
      container.querySelector<HTMLElement>(`[data-sidebar-split-row="${group.id}"]`)!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await click(container.querySelector<HTMLButtonElement>('[data-menu-item="separate"]')!);
    expect(useHelmStore.getState().splitGroups).toHaveLength(0);
    expect(container.querySelector('[data-sidebar-tab-row="401"]')).toBeTruthy();
    expect(container.querySelector(`[data-sidebar-chat-row="${c1.id}"]`)).toBeTruthy();

    // Alt+click tab:402 while viewing tab:401 opens tab:401 | tab:402 in Split View!
    useHelmStore.getState().openBrowser(401);
    const tab2Btn = container.querySelector<HTMLButtonElement>('[data-sidebar-tab-row="402"] button')!;
    await act(async () => { tab2Btn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, altKey: true })); });
    expect(useHelmStore.getState().splitGroups[0]).toMatchObject({
      left: { kind: "tab", tabId: 401 },
      right: { kind: "tab", tabId: 402 },
    });

    // Browser tab menu "split" action also pairs cleanly with active view (and refuses on Board!)
    useHelmStore.getState().separateSplitGroup(useHelmStore.getState().splitGroups[0]!.id);
    useHelmStore.getState().navigate("board");
    runBrowserTabMenuAction("split", t2);
    expect(useHelmStore.getState().splitGroups).toHaveLength(0);
    expect(useHelmStore.getState().notices[0]).toContain("split view");
  });

  test("SplitStage renders dual panes, ⌥⌘←/→ switches focus, and ⌘W closes ONLY the focused pane", async () => {
    const t1 = makeTab({ tabId: 501, title: "Docs" });
    const c1 = makeThread("Notes");
    const c2 = makeThread("Second chat");
    useHelmStore.setState({
      mode: "live",
      section: "agents",
      threadId: c1.id,
      browserTabs: [t1],
      webApps: [slackApp],
      threads: [c1, c2],
      openChatTabs: [c1.id, c2.id],
      roles: [role],
      defaultRoleId: roleId,
      updateBrowserTab: (async () => t1) as unknown as HelmState["updateBrowserTab"],
    });

    const group = useHelmStore.getState().splitWith({ kind: "chat", threadId: c1.id }, { kind: "chat", threadId: c2.id }, { activeSide: "right", activate: true })!;
    const { container } = await dom.mount(<SplitStage group={group} />);
    expect(container.querySelector('[data-split-pane="left"]')?.getAttribute("data-split-pane-key")).toBe(`chat:${c1.id}`);
    expect(container.querySelector('[data-split-pane="right"]')?.getAttribute("data-split-pane-key")).toBe(`chat:${c2.id}`);
    expect(container.querySelector('[data-split-pane="right"]')?.getAttribute("data-split-active")).toBe("true");

    // ⌥⌘← focuses left pane
    const optCmdLeft = { key: "ArrowLeft", metaKey: true, ctrlKey: false, altKey: true, shiftKey: false };
    let handled = false;
    await act(async () => {
      handled = handleSplitFocusShortcut(optCmdLeft, useHelmStore.getState(), true);
    });
    expect(handled).toBe(true);
    expect(useHelmStore.getState().splitGroups[0]?.activeSide).toBe("left");
    expect(useHelmStore.getState().threadId).toBe(c1.id);

    // ⌘W closes ONLY the focused left pane (c1), leaving c2 full-width!
    await act(async () => {
      handled = handleBrowserShortcut("w", useHelmStore.getState(), false);
    });
    expect(handled).toBe(true);
    expect(useHelmStore.getState().splitGroups).toHaveLength(0);
    expect(useHelmStore.getState().threadId).toBe(c2.id);
    expect(useHelmStore.getState().openChatTabs).toContain(c2.id);
    expect(useHelmStore.getState().openChatTabs).not.toContain(c1.id);

    // On a single-tab Web App | Chat split with Web App focused, ⌘W closes the peer chat and leaves Slack intact!
    await act(async () => {
      useHelmStore.getState().splitWith({ kind: "app", appId: "app_slack" }, { kind: "chat", threadId: c2.id }, { activeSide: "left", activate: true });
      handled = handleBrowserShortcut("w", useHelmStore.getState(), false);
    });
    expect(handled).toBe(true);
    expect(useHelmStore.getState().splitGroups).toHaveLength(0);
    expect(useHelmStore.getState()).toMatchObject({ section: "app", activeAppId: "app_slack" });
  });
});

/* ------------------------------------------------------------------------ */
/* 3. Multi-pane Electron native WebContentsView (`BrowserManager`)         */
/* ------------------------------------------------------------------------ */

describe("BrowserManager multi-pane Split Tab views", () => {
  test("setBounds with paneId left & right keeps BOTH native tabs visible side-by-side and tracks focus cleanly", async () => {
    const { BrowserManager } = await import("../../electron/browser-manager");
    const proto = BrowserManager.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    const sent: { channel: string; payload: unknown }[] = [];

    const makeFakeView = () => {
      let visible = false;
      let bounds = { x: 0, y: 0, width: 0, height: 0 };
      let focused = false;
      return {
        getVisible: () => visible,
        setVisible: (v: boolean) => { visible = v; },
        getBounds: () => bounds,
        setBounds: (r: { x: number; y: number; width: number; height: number }) => { bounds = r; },
        webContents: {
          isDestroyed: () => false,
          isFocused: () => focused,
          focus: () => { focused = true; },
          send: () => {},
        },
        setFocused: (v: boolean) => { focused = v; },
      };
    };

    const view1 = makeFakeView();
    const view2 = makeFakeView();
    const t1 = { info: makeTab({ tabId: 1, title: "Left Page" }), view: view1, lastActiveAt: 0, generation: 0, meta: { zoomFactor: 1, audible: false, muted: false } };
    const t2 = { info: makeTab({ tabId: 2, title: "Right Page" }), view: view2, lastActiveAt: 0, generation: 0, meta: { zoomFactor: 1, audible: false, muted: false } };

    const win = {
      isDestroyed: () => false,
      isFocused: () => true,
      isVisible: () => true,
      isMinimized: () => false,
      webContents: {
        isDestroyed: () => false,
        isFocused: () => false,
        focus: () => {},
        send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
      },
    };
    const focus = new FocusController({
      isWindowFocused: () => true,
      isShellFocused: () => false,
      visibleTab: () => undefined,
      focusShell: () => {},
    });

    const mgr = Object.assign(Object.create(BrowserManager.prototype), {
      disposed: false,
      win,
      focus,
      tabs: new Map([[1, t1], [2, t2]]),
      popouts: new Map(),
      webApps: [],
      tabFocus: { sync: () => {}, forget: () => {} },
      bridge: { syncTabs: () => {} },
      extensions: { selectTab: () => {} },
      changed: () => {},
      now: () => 1000,
    });

    // Mount left pane (tab 1) and right pane (tab 2)
    (proto.setBounds as (b: unknown) => void).call(mgr, { tabId: 1, paneId: "left", active: false, x: 240, y: 88, width: 500, height: 700, visible: true });
    (proto.setBounds as (b: unknown) => void).call(mgr, { tabId: 2, paneId: "right", active: true, x: 745, y: 88, width: 500, height: 700, visible: true });

    expect(view1.getVisible()).toBe(true);
    expect(view2.getVisible()).toBe(true);
    expect(view1.getBounds()).toEqual({ x: 240, y: 88, width: 500, height: 700 });
    expect(view2.getBounds()).toEqual({ x: 745, y: 88, width: 500, height: 700 });
    expect(mgr.visibleId).toBe(2);

    // Point & Ask sees BOTH visible panes so ⌘J detects whichever side the cursor hovers
    const surfaces = (proto.pointSurfaces as () => { tabId: number }[]).call(mgr);
    expect(surfaces.map((s) => s.tabId).sort()).toEqual([1, 2]);

    // Clicking inside tab 1 updates visibleId to 1 and notifies shell via helm-browser-tab-focused (NOT focusStolen!)
    sent.length = 0;
    (proto.onTabFocus as (tab: unknown) => void).call(mgr, t1);
    expect(mgr.visibleId).toBe(1);
    expect(sent).toContainEqual({ channel: "helm-browser-tab-focused", payload: { tabId: 1 } });

    // Switching back to single-pane ("main") hides tab 2 cleanly
    (proto.setBounds as (b: unknown) => void).call(mgr, { tabId: 1, x: 240, y: 88, width: 1000, height: 700, visible: true });
    expect(view1.getVisible()).toBe(true);
    expect(view2.getVisible()).toBe(false);
    expect(mgr.visibleId).toBe(1);
  });
});
