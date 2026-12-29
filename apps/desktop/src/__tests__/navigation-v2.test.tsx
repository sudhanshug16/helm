import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  helmAgentTemplate, newId, nowIso, PodBrowserTab, type AgentId, type AgentRole, type AgentRun, type Project,
  type SecretRequest, type Thread, type ThreadId, type ThreadMessage, type WebApp,
} from "@helm/protocol";
import {
  AppShell,
  handleBrowserShortcut,
  handleJumpToNextWaiting,
  handleSectionNumberShortcut,
  handleSidebarNumberShortcut,
  handleSidebarStepShortcut,
  trackNavModifier,
} from "../components/AppShell";
import { AllPlacesPopover, TopPlacesBar } from "../components/TopPlacesBar";
import { TabsChatsDrawer, WorkSidebarContent } from "../components/WorkSidebar";
import {
  attachedKeyForTab, attachThreadToTargetRecord, detachThreadRecord,
  handleAttachedTabClosed, hiddenAttachedThreadIds, shouldAutoHideSidebarForAsk,
} from "../lib/attached-chats";
import {
  activePlaceKeyOf, emptyPinnedPlacesState, formatUnpinNotice, pinPlaceToSlot, resolvePlaceSlots,
  readPinnedPlaces, suggestWebAppFromTab, swapPlaceSlots, unpinPlace, visiblePlaceBarSlots, writePinnedPlaces,
} from "../lib/places";
import { selectChatsToTidy } from "../lib/auto-tidy";
import { tabContextMenuItems } from "../lib/browser-overlays";
import { submitPointAsk } from "../lib/point-ask";
import { findHorizontalSlot, findVerticalInsertIndex, LONG_PRESS_MS } from "../lib/pointer-reorder";
import { useSidebarPrefs } from "../lib/sidebar-prefs";
import { SPLIT_TABS_STORAGE_KEY } from "../lib/split-tabs";
import { reorderSidebarWorkKeys, resolveSidebarWorkItems, SIDEBAR_WORK_ORDER_KEY, sidebarWorkItemKey } from "../lib/work-sidebar";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { BrowserView } from "../views/BrowserView";
import { click, installDom, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";

const { initial, renderState } = storeHarness();
const roleId = newId("agent") as AgentId;
const role: AgentRole = { ...helmAgentTemplate(), id: roleId, createdAt: nowIso(), updatedAt: nowIso() };
const slackApp: WebApp = { id: "app_slack", name: "Slack", url: "https://app.slack.com/", order: 0, createdAt: nowIso() };
const gmailApp: WebApp = { id: "app_gmail", name: "Gmail", url: "https://mail.google.com/", order: 1, createdAt: nowIso() };
const coreProject: Project = {
  id: newId("project"), slug: "core", name: "Core", description: "Core platform", color: "#38bdf8",
  createdAt: nowIso(), updatedAt: nowIso(),
};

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
  createdAt: "2026-12-25T10:00:00.000Z",
  updatedAt: "2026-12-25T10:00:00.000Z",
  ...overrides,
});

const resetNav = () => {
  try {
    localStorage.removeItem("helm.pinnedPlaces.v1");
    localStorage.removeItem("helm.attachedChats.v1");
    localStorage.removeItem("helm.sidebar.hidden");
    localStorage.removeItem("helm.chat.openTabs");
    localStorage.removeItem(SIDEBAR_WORK_ORDER_KEY);
    localStorage.removeItem(SPLIT_TABS_STORAGE_KEY);
  } catch { /* ignore */ }
  useSidebarPrefs.setState({ collapsed: false });
  useHelmStore.setState({
    ...initial,
    pinnedPlaces: emptyPinnedPlacesState(),
    attachedChats: {},
    splitGroups: [],
    sidebarWorkOrder: [],
    sidebarWorkFilter: "all",
    floatingOverlayCount: 0,
    askDraftTargetKey: undefined,
    allPlacesOpen: false,
    allPlacesTargetSlot: undefined,
    sidebarDrawerOpen: false,
    sidebarAutoHiddenForAsk: false,
    chatHistoryOpen: false,
    ctrlModHeld: false,
    recentLocations: [],
    notices: [],
    noticeActions: [],
  }, true);
};

/* ------------------------------------------------------------------------ */
/* 1. Fixed 9-slot Places model & unpin safety                              */
/* ------------------------------------------------------------------------ */

describe("Top Places model", () => {
  afterEach(resetNav);

  test("unpinning slot 3 (Board) leaves a gap so ⌘4–⌘6 never shift, and Undo restores slot 3", () => {
    const slots = resolvePlaceSlots(emptyPinnedPlacesState(), [slackApp, gmailApp], [coreProject]);
    // Slack (0), Gmail (1), Board (2), Apps (3), Core (4)
    expect(slots.slice(0, 5)).toEqual(["app:app_slack", "app:app_gmail", "section:board", "section:apps", `project:${coreProject.id}`]);

    const { next, freedSlot, preservedRightSlots } = unpinPlace(emptyPinnedPlacesState(), slots, "section:board", 1000);
    expect(freedSlot).toBe(2);
    expect(preservedRightSlots).toEqual([4, 5]);
    expect(next.slots[2]).toBeNull();
    expect(next.slots[3]).toBe("section:apps");
    expect(next.slots[4]).toBe(`project:${coreProject.id}`);
    expect(next.recentlyUnpinned[0]).toMatchObject({ key: "section:board", slot: 2 });
    expect(formatUnpinNotice("Work", preservedRightSlots, "⌘")).toBe("Work moved to All places · ⌘4–⌘5 stayed put");

    // Interior gap stays visible in the top bar (no trailing empty slots past the last occupied item).
    expect(visiblePlaceBarSlots(next.slots)).toEqual([
      { slot: 0, key: "app:app_slack" },
      { slot: 1, key: "app:app_gmail" },
      { slot: 2, key: null },
      { slot: 3, key: "section:apps" },
      { slot: 4, key: `project:${coreProject.id}` },
    ]);

    // Re-pinning to preferred slot 2 restores Board right back at ⌘3 without touching ⌘4/⌘5.
    const repinned = pinPlaceToSlot(next, next.slots, "section:board", 2);
    expect(repinned.slot).toBe(2);
    expect(repinned.next.slots[2]).toBe("section:board");
    expect(repinned.next.slots[3]).toBe("section:apps");
    expect(repinned.next.recentlyUnpinned).toEqual([]);
  });

  test("the bar holds any number of places; those past ⌘9 have no gaps, survive a reload and reorder", () => {
    const apps = Array.from({ length: 12 }, (_, i): WebApp => ({ id: `app_${i}`, name: `App ${i}`, url: `https://a${i}.com/`, order: i, createdAt: nowIso() }));
    const seeded = resolvePlaceSlots(emptyPinnedPlacesState(), apps, [coreProject]);
    expect(seeded).toEqual([...apps.map((app) => `app:${app.id}` as const), "section:board", "section:apps"]);

    const { next: pinned, slot } = pinPlaceToSlot(emptyPinnedPlacesState(), seeded, `project:${coreProject.id}`);
    expect(slot).toBe(14);
    const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const kept = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); } } });
    writePinnedPlaces(pinned);
    const reloaded = readPinnedPlaces();
    if (saved) Object.defineProperty(globalThis, "localStorage", saved);
    else delete (globalThis as { localStorage?: Storage }).localStorage;
    expect(resolvePlaceSlots(reloaded, apps, [coreProject])).toEqual(pinned.slots);

    // Past the numbered slots removing one closes up, and Undo puts it back where it was.
    const removed = unpinPlace(pinned, pinned.slots, "app:app_10");
    expect(removed).toMatchObject({ freedSlot: 10, preservedRightSlots: [] });
    expect(removed.next.slots).toHaveLength(14);
    expect(removed.next.slots).not.toContain(null);
    expect(pinPlaceToSlot(removed.next, removed.next.slots, "app:app_10", 10).next.slots).toEqual(pinned.slots);
    expect(swapPlaceSlots(pinned, pinned.slots, 14, 0).slots[0]).toBe(`project:${coreProject.id}`);

    // Taking a numbered slot never drops the place that was there.
    const taken = pinPlaceToSlot(removed.next, removed.next.slots, "app:app_10", 0).next.slots;
    expect([taken[0], taken.at(-1)]).toEqual(["app:app_10", "app:app_0"]);
  });

  test("shortcut numbers show on the tiles only while ⌘ / Ctrl is held, and only for the first nine", () => {
    const webApps = Array.from({ length: 11 }, (_, i): WebApp => ({ id: `app_${i}`, name: `App ${i}`, url: `https://a${i}.com/`, order: i, createdAt: nowIso() }));
    const base: Partial<HelmState> = { mode: "live", section: "board", roles: [role], defaultRoleId: roleId, webApps, pinnedPlaces: emptyPinnedPlacesState() };
    const count = (html: string, attr: string) => html.split(attr).length - 1;
    renderState({ ...base, navModHeld: false });
    const idle = renderToStaticMarkup(<AppShell />);
    expect(count(idle, "data-place-tile=")).toBe(13);
    expect(count(idle, "data-place-keycap=")).toBe(0);
    expect(idle).toContain("data-place-add-slot");
    renderState({ ...base, navModHeld: true });
    expect(count(renderToStaticMarkup(<AppShell />), "data-place-keycap=")).toBe(9);
  });

  test("explicitly unpinned web apps are never auto-re-pinned on refresh; swapPlaceSlots moves slots cleanly", () => {
    const seeded = resolvePlaceSlots(emptyPinnedPlacesState(), [slackApp, gmailApp], []);
    const { next } = unpinPlace(emptyPinnedPlacesState(), seeded, "app:app_gmail");
    const resolved = resolvePlaceSlots(next, [slackApp, gmailApp], []);
    expect(resolved[1]).toBeNull();
    expect(resolved.includes("app:app_gmail")).toBe(false);

    const swapped = swapPlaceSlots(next, resolved, 0, 2);
    expect(swapped.slots[0]).toBe("section:board");
    expect(swapped.slots[2]).toBe("app:app_slack");
  });

  test("activePlaceKeyOf guarantees one active highlight across the entire window", () => {
    expect(activePlaceKeyOf({ section: "board", threads: [] })).toBe("section:board");
    expect(activePlaceKeyOf({ section: "app", activeAppId: "app_slack", threads: [] })).toBe("app:app_slack");
    // Browser tabs & standalone chats NEVER highlight a top bar place!
    expect(activePlaceKeyOf({ section: "browser", threads: [] })).toBeUndefined();
    const standalone = makeThread("Side chat");
    expect(activePlaceKeyOf({ section: "agents", threadId: standalone.id, threads: [standalone] })).toBeUndefined();
    const projectChat = makeThread("Core", { projectId: coreProject.id });
    expect(activePlaceKeyOf({
      section: "agents", threadId: projectChat.id, threads: [projectChat], pinnedSlots: [`project:${coreProject.id}`],
    })).toBe(`project:${coreProject.id}`);
  });
});

/* ------------------------------------------------------------------------ */
/* 2. Attached Ask Helm chats & Point & Ask routing                         */
/* ------------------------------------------------------------------------ */

describe("Attached Ask Helm chats & Point & Ask routing", () => {
  afterEach(resetNav);

  test("attached chats stay hidden from active Chats while owner tab is open, detach on Open as chat, and promote if tab closes mid-run", () => {
    const prTab = makeTab({ tabId: 42, title: "PR #842 Fix retry logic" });
    const tPr = makeThread("Ask · PR #842");
    const tSolo = makeThread("Fix onboarding");
    const map = attachThreadToTargetRecord({}, {
      targetKey: attachedKeyForTab(42),
      kind: "tab",
      tabId: 42,
      threadId: tPr.id,
      openPane: true,
      sourceUrl: prTab.url,
      sourceTitle: prTab.title,
    });

    const hidden = hiddenAttachedThreadIds(map, [prTab], [slackApp], [], []);
    expect(hidden.has(tPr.id)).toBe(true);
    expect(hidden.has(tSolo.id)).toBe(false);

    const sidebar = resolveSidebarWorkItems({
      browserTabs: [prTab], webApps: [slackApp], threads: [tPr, tSolo], openChatTabs: [tPr.id, tSolo.id],
      runs: [], secretRequests: [], attachedChats: map,
    });
    expect(sidebar.tabs.map((t) => t.tabId)).toEqual([42]);
    expect(sidebar.chats.map((c) => c.id)).toEqual([tSolo.id]);

    // Closing the tab while idle saves it to Chat history (not promoted).
    const idleClose = handleAttachedTabClosed(map, 42, [], []);
    expect(idleClose.promotedThreadIds).toEqual([]);
    expect(idleClose.savedThreadIds).toEqual([tPr.id]);

    // Closing the tab while an agent run is live promotes the thread into Chats.
    const liveRun = { id: newId("run"), threadId: tPr.id, status: "running" } as AgentRun;
    const liveClose = handleAttachedTabClosed(map, 42, [liveRun], []);
    expect(liveClose.promotedThreadIds).toEqual([tPr.id]);

    // Detaching via Open as chat removes it from the tab record.
    const { next: afterDetach, detached } = detachThreadRecord(map, tPr.id);
    expect(detached?.targetKey).toBe("tab:42");
    expect(afterDetach["tab:42"]).toBeUndefined();
  });

  test("submitPointAsk opens a first-class Split Tab on Browser tab, Web App, or Studio App, and keeps Board/OS chats standalone", async () => {
    const createdThreads: Thread[] = [];
    const fakeCall = (async (method: string, params: Record<string, unknown>) => {
      if (method === "threads.create") {
        const thread = makeThread(String(params.title ?? "Ask"), { id: (params.id as ThreadId) ?? (newId("thread") as ThreadId) });
        createdThreads.push(thread);
        return { thread };
      }
      if (method === "threads.send") {
        const message: ThreadMessage = {
          id: newId("message"), threadId: params.threadId as ThreadId, authorType: "owner", authorId: "owner", authorName: "Owner",
          content: String(params.content ?? ""), attachments: [], toolCalls: [], createdAt: nowIso(),
        };
        return { message };
      }
      return {};
    }) as unknown as HelmState["call"];

    const prTab = makeTab({ tabId: 842, title: "PR #842" });
    renderState({
      mode: "live", section: "browser", activeBrowserTabId: 842, browserTabs: [prTab], webApps: [slackApp],
      roles: [role], defaultRoleId: roleId, call: fakeCall, threads: [], openChatTabs: [], attachedChats: {}, splitGroups: [],
    });

    // 1) Asked on a Helm Browser tab → paired in a Split Tab (`tab:842 | chat:<id>`).
    await submitPointAsk({
      sessionId: "s_tab", text: "Is this safe to merge?",
      target: { kind: "screen", source: "helm-tab", bounds: { x: 0, y: 0, width: 800, height: 600 }, tabId: 842, url: prTab.url, windowTitle: "PR #842" },
    });
    const tabThread = createdThreads.at(-1)!;
    expect(useHelmStore.getState().splitGroups).toEqual([
      expect.objectContaining({
        left: { kind: "tab", tabId: 842 },
        right: { kind: "chat", threadId: tabThread.id },
        activeSide: "right",
      }),
    ]);
    // Opening that thread (e.g. from ⌘P) navigates right back into that Split Tab!
    useHelmStore.getState().navigate("board");
    useHelmStore.getState().openThread(tabThread.id);
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId: tabThread.id });
    expect(useHelmStore.getState().splitGroups[0]?.activeSide).toBe("right");

    // 2) Asked on a Web App (Slack) → paired in a Split Tab (`app:app_slack | chat:<id>`).
    await submitPointAsk({
      sessionId: "s_app", text: "Summarize this thread",
      target: { kind: "screen", source: "helm-tab", bounds: { x: 0, y: 0, width: 800, height: 600 }, tabId: 10, appId: "app_slack", appName: "Slack", windowTitle: "Slack | #ops" },
    });
    const appThread = createdThreads.at(-1)!;
    expect(useHelmStore.getState().splitGroups).toEqual(expect.arrayContaining([
      expect.objectContaining({
        left: { kind: "app", appId: "app_slack" },
        right: { kind: "chat", threadId: appThread.id },
        activeSide: "right",
      }),
    ]));

    // 3) Asked on a Studio App → paired in a Split Tab (`studio:app_crm | chat:<id>`).
    useHelmStore.setState({ section: "apps", appsMode: "apps", viewDetail: { section: "apps", entityId: "app_crm", title: "Customer CRM" } });
    await submitPointAsk({
      sessionId: "s_studio", text: "Add a revenue chart",
      target: { kind: "screen", source: "helm-shell", bounds: { x: 0, y: 0, width: 800, height: 600 }, appName: "Helm", windowTitle: "Customer CRM" },
    });
    const studioThread = createdThreads.at(-1)!;
    expect(useHelmStore.getState().splitGroups).toEqual(expect.arrayContaining([
      expect.objectContaining({
        left: { kind: "studio", studioAppId: "app_crm", title: "Customer CRM" },
        right: { kind: "chat", threadId: studioThread.id },
        activeSide: "right",
      }),
    ]));

    // 4) Asked on Helm Board → standalone chat (NOT split, added to openChatTabs!).
    useHelmStore.setState({ section: "board", viewDetail: undefined });
    await submitPointAsk({
      sessionId: "s_board", text: "Prioritize my backlog",
      target: { kind: "screen", source: "helm-shell", bounds: { x: 0, y: 0, width: 800, height: 600 }, appName: "Helm", windowTitle: "Work" },
    });
    const boardThread = createdThreads.at(-1)!;
    expect(useHelmStore.getState().openChatTabs).toContain(boardThread.id);
    expect(useHelmStore.getState().splitGroups.some((g) =>
      (g.left.kind === "chat" && g.left.threadId === boardThread.id) || (g.right.kind === "chat" && g.right.threadId === boardThread.id),
    )).toBe(false);
  });

  test("narrow-viewport auto-hide heuristic triggers on MacBook Air widths (1280px) and stays open on wide screens (1440px)", () => {
    expect(shouldAutoHideSidebarForAsk(1280, 240, 368)).toBe(true);
    expect(shouldAutoHideSidebarForAsk(1440, 240, 368)).toBe(false);
  });
});

/* ------------------------------------------------------------------------ */
/* 3. Unambiguous keyboard model: ⌘1–9, ⌃1–9, ⌥⌘↑↓, Ctrl+Tab, ⇧⌘U, ⌘N      */
/* ------------------------------------------------------------------------ */

describe("Unambiguous keyboard navigation", () => {
  afterEach(resetNav);

  test("⌘1–9 always targets Top Places; ⌃1–9 reaches Chats even with 10+ tabs open and follows unified custom drag order", () => {
    const tabs = Array.from({ length: 10 }, (_, i) => makeTab({ tabId: 101 + i, title: `PR #${842 + i}` }));
    const t1 = tabs[0]!;
    const t2 = tabs[1]!;
    const c1 = makeThread("Fix onboarding");
    const c2 = makeThread("Investigate retries");
    renderState({
      mode: "live", section: "board", webApps: [slackApp, gmailApp], browserTabs: tabs,
      roles: [role], defaultRoleId: roleId, threads: [c1, c2], openChatTabs: [c1.id, c2.id],
      pinnedPlaces: emptyPinnedPlacesState(), attachedChats: {}, sidebarWorkOrder: [], sidebarWorkFilter: "all",
      updateBrowserTab: (async () => t1) as unknown as HelmState["updateBrowserTab"],
    });

    // ⌘1 = Slack, ⌘3 = Board (never hijacked by 10 open browser tabs!)
    expect(handleSectionNumberShortcut("1", useHelmStore.getState())).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "app", activeAppId: "app_slack" });
    expect(handleSectionNumberShortcut("3", useHelmStore.getState())).toBe(true);
    expect(useHelmStore.getState().section).toBe("board");

    // 1. Default seed puts chats newest-first ahead of unpinned tabs so 10 tabs NEVER bury chats past ⌃9!
    // (c1 and c2 share updatedAt here, so c1, c2, t1, t2...)
    const ctrl = (key: string) => ({ key, metaKey: false, ctrlKey: true, altKey: false, shiftKey: false });
    expect(handleSidebarNumberShortcut(ctrl("1"), useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId: c1.id });
    expect(handleSidebarNumberShortcut(ctrl("2"), useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId: c2.id });
    expect(handleSidebarNumberShortcut(ctrl("3"), useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "browser", activeBrowserTabId: t1.tabId });

    // Starting a brand-new chat (even before the user has ever dragged anything!) lands at index 0 (⌃1), NOT the bottom!
    const brandNew = makeThread("Fold support efficiency", { updatedAt: "2026-12-26T20:42:00.000Z" });
    useHelmStore.setState((s) => ({ threads: [...s.threads, brandNew] }));
    useHelmStore.getState().openThread(brandNew.id);
    expect(useHelmStore.getState().sidebarWorkOrder[0]).toBe(`chat:${brandNew.id}`);
    expect(handleSidebarNumberShortcut(ctrl("1"), useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId: brandNew.id });
    // Switching back to an existing chat never jumps it to the top.
    useHelmStore.getState().openThread(c2.id);
    expect(useHelmStore.getState().sidebarWorkOrder[0]).toBe(`chat:${brandNew.id}`);

    // Drag Tab 2 right to position 0 (interleaving Tabs & Chats freely!) → ⌃1 is now Tab 2, ⌃2 is brandNew!
    useHelmStore.getState().reorderSidebarWork(`tab:${t2.tabId}`, 0);
    expect(handleSidebarNumberShortcut(ctrl("1"), useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "browser", activeBrowserTabId: t2.tabId });
    expect(handleSidebarNumberShortcut(ctrl("2"), useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId: brandNew.id });

    // ⌥⌘↓ steps straight down from brandNew → c1 → c2 → t1; ⌥⌘↑ steps straight back up!
    const optCmdDown = { key: "ArrowDown", metaKey: true, ctrlKey: false, altKey: true, shiftKey: false };
    const optCmdUp = { key: "ArrowUp", metaKey: true, ctrlKey: false, altKey: true, shiftKey: false };
    expect(handleSidebarStepShortcut(optCmdDown, useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId: c1.id });
    expect(handleSidebarStepShortcut(optCmdDown, useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId: c2.id });
    expect(handleSidebarStepShortcut(optCmdUp, useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId: c1.id });

    // Holding Control on macOS sets ctrlModHeld so sidebar renders ⌃1–⌃9 keycaps (or Alt+1–Alt+9 on non-Mac).
    expect(trackNavModifier({ type: "keydown", key: "Control", metaKey: false, ctrlKey: true }, useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState().ctrlModHeld).toBe(true);
    renderState({ ctrlModHeld: true, sidebarWorkOrder: useHelmStore.getState().sidebarWorkOrder });
    const heldNonMacHtml = renderToStaticMarkup(<AppShell />);
    expect(heldNonMacHtml).toContain('data-sidebar-ctrl-badge="Alt+1"');
    expect(heldNonMacHtml).toContain('data-sidebar-ctrl-badge="Alt+3"');
    const prevWindow = (globalThis as unknown as { window?: unknown }).window;
    (globalThis as unknown as { window?: unknown }).window = { helmDesktop: { platform: "darwin" } };
    try {
      const heldMacHtml = renderToStaticMarkup(<AppShell />);
      expect(heldMacHtml).toContain('data-sidebar-ctrl-badge="⌃1"');
      expect(heldMacHtml).toContain('data-sidebar-ctrl-badge="⌃3"');
    } finally {
      if (prevWindow === undefined) delete (globalThis as unknown as { window?: unknown }).window;
      else (globalThis as unknown as { window?: unknown }).window = prevWindow;
    }
    expect(trackNavModifier({ type: "keyup", key: "Control", metaKey: false, ctrlKey: false }, useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState().ctrlModHeld).toBe(false);
  });

  test("pointer-reorder hit-testing & reorderSidebarWorkKeys handle interleaved and filtered lists cleanly", () => {
    expect(findHorizontalSlot(125, [
      { slot: 0, left: 0, right: 80 },
      { slot: 1, left: 84, right: 164 },
      { slot: 2, left: 168, right: 248 },
    ])).toBe(1);
    expect(findHorizontalSlot(500, [
      { slot: 0, left: 0, right: 80 },
      { slot: 2, left: 168, right: 248 },
    ])).toBe(2);

    expect(findVerticalInsertIndex(10, [
      { key: "chat:a", top: 0, bottom: 32 },
      { key: "tab:1", top: 34, bottom: 66 },
    ])).toBe(0);
    expect(findVerticalInsertIndex(25, [
      { key: "chat:a", top: 0, bottom: 32 },
      { key: "tab:1", top: 34, bottom: 66 },
    ])).toBe(1);
    expect(findVerticalInsertIndex(60, [
      { key: "chat:a", top: 0, bottom: 32 },
      { key: "tab:1", top: 34, bottom: 66 },
    ])).toBe(2);

    const a = makeThread("A");
    const b = makeThread("B");
    const full = [`chat:${a.id}`, "tab:1", `chat:${b.id}`, "tab:2"] as const;
    // Move tab:2 to top (index 0)
    expect(reorderSidebarWorkKeys(full, full, "tab:2", 0)).toEqual(["tab:2", `chat:${a.id}`, "tab:1", `chat:${b.id}`]);
    // Reorder inside "tabs" subset keeps chats in their exact relative slots!
    expect(reorderSidebarWorkKeys(full, ["tab:1", "tab:2"], "tab:2", 0)).toEqual([`chat:${a.id}`, "tab:2", `chat:${b.id}`, "tab:1"]);
  });

  test("⇧⌘U / waiting pill jumps straight to an attached waiting tab chat or standalone waiting chat", () => {
    const prTab = makeTab({ tabId: 842, title: "PR #842" });
    const attachedThread = makeThread("Ask · PR #842");
    const secret: SecretRequest = {
      id: "sec_wait_1", threadId: attachedThread.id, status: "pending", title: "Deploy key",
      fields: [{ name: "key", label: "Key", secret: true, required: true }], createdAt: nowIso(),
    } as unknown as SecretRequest;
    const map = attachThreadToTargetRecord({}, {
      targetKey: attachedKeyForTab(842), kind: "tab", tabId: 842, threadId: attachedThread.id, openPane: false, sourceTitle: "PR #842",
    });
    renderState({
      mode: "live", section: "board", browserTabs: [prTab], threads: [attachedThread],
      secretRequests: [secret], attachedChats: map,
      updateBrowserTab: (async () => prTab) as unknown as HelmState["updateBrowserTab"],
    });

    const barHtml = renderToStaticMarkup(<TopPlacesBar showMacTrafficLights={false} onOpenPalette={() => {}} onJumpWaiting={() => {}} />);
    expect(barHtml).toContain('data-top-waiting-pill="true"');
    expect(barHtml).toContain("1 waiting");

    expect(handleJumpToNextWaiting(useHelmStore.getState(), false)).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "browser", activeBrowserTabId: 842 });
    expect(useHelmStore.getState().attachedChats[attachedKeyForTab(842)]?.paneOpen).toBe(true);
  });

  test("⌘N starts a new standalone chat from any view", () => {
    renderState({ mode: "live", section: "board", roles: [role], defaultRoleId: roleId });
    expect(handleBrowserShortcut("n", useHelmStore.getState())).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", chatDraft: true });
  });
});

/* ------------------------------------------------------------------------ */
/* 4. Interactive DOM: All places unpin/undo + Hidden sidebar drawer        */
/* ------------------------------------------------------------------------ */

describe("Interactive UI: All places, hidden sidebar drawer & AttachedAskPane", () => {
  let dom: TestDom;
  let prevResizeObserver: typeof globalThis.ResizeObserver | undefined;
  const fakeNative = {
    setBounds() {},
    captureSnapshot: async () => "",
    focusTab() {},
  } as unknown as HelmState["nativeBrowser"];
  beforeAll(async () => {
    dom = await installDom();
    prevResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof globalThis.ResizeObserver;
  });
  afterEach(async () => {
    await dom.cleanup();
    resetNav();
  });
  afterAll(() => {
    globalThis.ResizeObserver = prevResizeObserver as typeof globalThis.ResizeObserver;
    dom.restore();
  });

  test("unpinning Work via All places shows dashed + ⌘3 slot, Undo toast, and Recently unpinned Pin to ⌘3", async () => {
    useHelmStore.setState({
      mode: "live", section: "board", webApps: [slackApp, gmailApp], projects: [coreProject],
      roles: [role], defaultRoleId: roleId, pinnedPlaces: emptyPinnedPlacesState(),
    });
    const { container } = await dom.mount(
      <>
        <TopPlacesBar showMacTrafficLights={false} onOpenPalette={() => {}} onJumpWaiting={() => {}} />
        <AllPlacesPopover showMacTrafficLights={false} />
      </>,
    );

    await click(container.querySelector<HTMLButtonElement>("[data-all-places-trigger]")!);
    expect(container.querySelector("[data-all-places-popover]")).toBeTruthy();

    // Its earlier name still finds it.
    const field = container.querySelector<HTMLInputElement>('[aria-label="Filter places"]')!;
    const found = async (text: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, text);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      return [...container.querySelectorAll("[data-all-places-row]")].map((row) => row.getAttribute("data-all-places-row"));
    };
    expect(await found("board")).toEqual(["section:board"]);
    expect(await found("work")).toEqual(["section:board"]);
    expect(await found("")).toContain("section:apps");

    // Unpin Work (⌘3)
    await click(container.querySelector<HTMLButtonElement>('[data-all-places-unpin="section:board"]')!);
    expect(container.querySelector('[data-place-empty-slot="3"]')).toBeTruthy();
    expect(container.querySelector('[data-place-tile="section:apps"]')?.getAttribute("data-place-slot")).toBe("4");
    expect(container.querySelector("[data-all-places-recent]")).toBeTruthy();
    expect(useHelmStore.getState().notices.at(-1)).toContain("Work moved to All places");
    expect(useHelmStore.getState().noticeActions.at(-1)?.label).toBe("Undo");

    // Click Undo action → restores Board right back to slot 3!
    await act(async () => { useHelmStore.getState().noticeActions.at(-1)?.onClick(); });
    expect(container.querySelector('[data-place-tile="section:board"]')?.getAttribute("data-place-slot")).toBe("3");
  });

  test("hiding the sidebar shows Tabs & chats button in BrowserView and Keep open restores it", async () => {
    const prTab = makeTab({ tabId: 842, title: "PR #842" });
    useSidebarPrefs.setState({ collapsed: true });
    useHelmStore.setState({
      mode: "live", section: "browser", activeBrowserTabId: 842, browserTabs: [prTab],
      nativeBrowser: fakeNative, roles: [role], defaultRoleId: roleId, threads: [makeThread("Fix onboarding")],
    });
    const { container } = await dom.mount(
      <>
        <BrowserView />
        <TabsChatsDrawer onKeepOpen={() => useSidebarPrefs.getState().setSidebarCollapsed(false)} />
      </>,
    );

    const trigger = container.querySelector<HTMLButtonElement>("[data-tabs-chats-trigger]")!;
    expect(trigger).toBeTruthy();
    expect(trigger.textContent).toContain("Tabs & chats");
    await click(trigger);
    expect(container.querySelector("[data-tabs-chats-drawer]")).toBeTruthy();
    expect(container.querySelector('[data-sidebar-tab-row="842"]')).toBeTruthy();

    await click(container.querySelector<HTMLButtonElement>("[data-sidebar-keep-open]")!);
    expect(useSidebarPrefs.getState().collapsed).toBe(false);
    expect(container.querySelector("[data-tabs-chats-trigger]")).toBeNull();
  });

  test("clicking Ask Helm button in BrowserView opens a normal Split Tab right beside the page", async () => {
    const prTab = makeTab({ tabId: 842, title: "PR #842 Fix retry logic" });
    useHelmStore.setState({
      mode: "live", section: "browser", activeBrowserTabId: 842, browserTabs: [prTab],
      nativeBrowser: fakeNative, roles: [role], defaultRoleId: roleId, threads: [], attachedChats: {}, splitGroups: [],
    });
    const { container } = await dom.mount(<BrowserView />);
    expect(useHelmStore.getState().splitGroups).toHaveLength(0);

    await click(container.querySelector<HTMLButtonElement>("[data-toolbar-ask-helm]")!);
    const splits = useHelmStore.getState().splitGroups;
    expect(splits).toHaveLength(1);
    expect(splits[0]).toMatchObject({
      left: { kind: "tab", tabId: 842 },
      right: { kind: "draft" },
      activeSide: "right",
    });

    // Clicking Ask Helm again while the peer is still an empty draft cleanly toggles the split off.
    await click(container.querySelector<HTMLButtonElement>("[data-toolbar-ask-helm]")!);
    expect(useHelmStore.getState().splitGroups).toHaveLength(0);
  });

  test("long-pressing and dragging a Top Place tile slide-inserts like browser tabs without swapping endpoints; right-click engages floating overlay", async () => {
    useHelmStore.setState({
      mode: "live", section: "board", webApps: [slackApp, gmailApp], projects: [coreProject],
      roles: [role], defaultRoleId: roleId, pinnedPlaces: emptyPinnedPlacesState(),
    });
    const { container } = await dom.mount(
      <TopPlacesBar showMacTrafficLights={false} onOpenPalette={() => {}} onJumpWaiting={() => {}} />,
    );

    const tileRects = () => {
      const tiles = [...container.querySelectorAll<HTMLButtonElement>("[data-place-slot-index]")];
      tiles.forEach((tile, idx) => {
        const left = 100 + idx * 84;
        tile.getBoundingClientRect = () => ({ left, right: left + 80, top: 8, bottom: 38, width: 80, height: 30, x: left, y: 8, toJSON: () => ({}) });
      });
    };
    tileRects();

    // Initial order: Slack (1), Gmail (2), Board (3), Apps (4), Core (5)
    // Press and hold Slack (slot 1) for > LONG_PRESS_MS → activates arrange mode!
    const slackTile = container.querySelector<HTMLButtonElement>('[data-place-tile="app:app_slack"]')!;
    await act(async () => {
      slackTile.dispatchEvent(pointer("pointerdown", { button: 0, clientX: 130, clientY: 22 }));
    });
    await act(async () => { await new Promise((r) => setTimeout(r, LONG_PRESS_MS + 30)); });
    expect(container.querySelector('[data-place-tile="app:app_slack"]')?.getAttribute("data-place-dragging")).toBe("true");

    // Drag past the right half of Board (x=330, insertIndex=3) → Gmail shifts to 1, Board shifts to 2, Slack lands at 3!
    await act(async () => {
      window.dispatchEvent(pointer("pointermove", { clientX: 330, clientY: 22 }));
    });
    expect(container.querySelector('[data-place-insert-indicator="3"]')).toBeTruthy();
    await act(async () => {
      window.dispatchEvent(pointer("pointerup", { clientX: 330, clientY: 22 }));
    });
    expect(container.querySelector('[data-place-tile="app:app_gmail"]')?.getAttribute("data-place-slot")).toBe("1");
    expect(container.querySelector('[data-place-tile="section:board"]')?.getAttribute("data-place-slot")).toBe("2");
    expect(container.querySelector('[data-place-tile="app:app_slack"]')?.getAttribute("data-place-slot")).toBe("3");
    expect(useHelmStore.getState().section).toBe("board");

    // Drag the last item (Core at slot 5) to the very front (x=105, insertIndex=0) → Core=1, Gmail=2, Board=3, Slack=4, Apps=5!
    tileRects();
    const coreTile = container.querySelector<HTMLButtonElement>(`[data-place-tile="project:${coreProject.id}"]`)!;
    await act(async () => {
      coreTile.dispatchEvent(pointer("pointerdown", { button: 0, clientX: 460, clientY: 22 }));
    });
    await act(async () => {
      window.dispatchEvent(pointer("pointermove", { clientX: 105, clientY: 22 }));
    });
    expect(container.querySelector('[data-place-insert-indicator="0"]')).toBeTruthy();
    await act(async () => {
      window.dispatchEvent(pointer("pointerup", { clientX: 105, clientY: 22 }));
    });
    expect(container.querySelector(`[data-place-tile="project:${coreProject.id}"]`)?.getAttribute("data-place-slot")).toBe("1");
    expect(container.querySelector('[data-place-tile="app:app_gmail"]')?.getAttribute("data-place-slot")).toBe("2");
    expect(container.querySelector('[data-place-tile="section:board"]')?.getAttribute("data-place-slot")).toBe("3");
    expect(container.querySelector('[data-place-tile="app:app_slack"]')?.getAttribute("data-place-slot")).toBe("4");
    expect(container.querySelector('[data-place-tile="section:apps"]')?.getAttribute("data-place-slot")).toBe("5");

    // Right-click menu exposes Move right & increments floatingOverlayCount so native webviews freeze underneath!
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-place-tile="section:board"]')!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector("[data-place-context-menu]")).toBeTruthy();
    expect(useHelmStore.getState().floatingOverlayCount).toBe(1);
    await click(container.querySelector<HTMLButtonElement>("[data-menu-item=\"move-right\"]")!);
    expect(useHelmStore.getState().floatingOverlayCount).toBe(0);
    expect(container.querySelector('[data-place-tile="section:board"]')?.getAttribute("data-place-slot")).toBe("4");
  });

  test("unified WorkSidebar lets users drag tabs and chats into any interleaved order and filter All/Tabs/Chats", async () => {
    const t1 = makeTab({ tabId: 201, title: "PR #201" });
    const t2 = makeTab({ tabId: 202, title: "Docs" });
    const c1 = makeThread("Deploy triage");
    useHelmStore.setState({
      mode: "live", section: "board", browserTabs: [t1, t2], threads: [c1], openChatTabs: [c1.id],
      roles: [role], defaultRoleId: roleId, sidebarWorkOrder: [], sidebarWorkFilter: "all",
    });

    const { container } = await dom.mount(<WorkSidebarContent mode="docked" />);
    const keysBefore = [...container.querySelectorAll<HTMLElement>("[data-sidebar-work-key]")].map((el) => el.dataset.sidebarWorkKey);
    expect(keysBefore).toEqual([`chat:${c1.id}`, "tab:201", "tab:202"]);

    // Assign row geometry and drag tab:202 up to the very top (above chat:c1) via pointer drag!
    const rows = [...container.querySelectorAll<HTMLElement>("[data-sidebar-work-key]")];
    rows.forEach((row, idx) => {
      const top = idx * 34;
      row.getBoundingClientRect = () => ({ left: 0, right: 220, top, bottom: top + 32, width: 220, height: 32, x: 0, y: top, toJSON: () => ({}) });
    });
    const tab2Row = container.querySelector<HTMLElement>('[data-sidebar-work-key="tab:202"]')!;
    await act(async () => {
      tab2Row.dispatchEvent(pointer("pointerdown", { button: 0, clientX: 60, clientY: 84 }));
    });
    await act(async () => {
      window.dispatchEvent(pointer("pointermove", { clientX: 60, clientY: 4 }));
    });
    expect(container.querySelector("[data-sidebar-drop-indicator]")).toBeTruthy();
    await act(async () => {
      window.dispatchEvent(pointer("pointerup", { clientX: 60, clientY: 4 }));
    });

    const keysAfter = [...container.querySelectorAll<HTMLElement>("[data-sidebar-work-key]")].map((el) => el.dataset.sidebarWorkKey);
    expect(keysAfter).toEqual(["tab:202", `chat:${c1.id}`, "tab:201"]);
    expect(sidebarWorkItemKey({ kind: "tab", tab: t2 })).toBe("tab:202");

    // Filter to Tabs only, then back to All
    await click(container.querySelector<HTMLButtonElement>('[data-sidebar-filter="tabs"]')!);
    expect([...container.querySelectorAll<HTMLElement>("[data-sidebar-work-key]")].map((el) => el.dataset.sidebarWorkKey))
      .toEqual(["tab:202", "tab:201"]);
    await click(container.querySelector<HTMLButtonElement>('[data-sidebar-filter="all"]')!);
    expect([...container.querySelectorAll<HTMLElement>("[data-sidebar-work-key]")].map((el) => el.dataset.sidebarWorkKey))
      .toEqual(["tab:202", `chat:${c1.id}`, "tab:201"]);

    // Right-click a chat row → opens freeze-framed chat menu → Move to top puts chat:c1 at index 0!
    await act(async () => {
      container.querySelector<HTMLElement>(`[data-sidebar-chat-row="${c1.id}"]`)!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector("[data-chat-context-menu]")).toBeTruthy();
    expect(useHelmStore.getState().floatingOverlayCount).toBe(1);
    await click(container.querySelector<HTMLButtonElement>("[data-menu-item=\"top\"]")!);
    expect(useHelmStore.getState().floatingOverlayCount).toBe(0);
    expect([...container.querySelectorAll<HTMLElement>("[data-sidebar-work-key]")].map((el) => el.dataset.sidebarWorkKey))
      .toEqual([`chat:${c1.id}`, "tab:202", "tab:201"]);
  });

  test("peer sync renders quietly in place of the top-right status dot (never in the sidebar)", () => {
    renderState({
      mode: "live",
      section: "board",
      streamOnline: true,
      roles: [role],
      defaultRoleId: roleId,
      syncProgress: {
        peer_mac: {
          peerId: "peer_mac",
          peerName: "MacBook Pro",
          phase: "pulling",
          direction: "pull",
          done: 40,
          total: 100,
          percent: 40,
          startedAt: nowIso(),
          updatedAt: nowIso(),
        } as unknown as HelmState["syncProgress"][string],
      },
    });
    const html = renderToStaticMarkup(<AppShell />);
    expect(html).toContain('data-top-live-indicator="true"');
    expect(html).toContain('data-top-sync-indicator="true"');
    expect(html).toContain("size-[28px]");
    // Never renders the old jarring 62px sync pill inside the sidebar!
    expect(html).not.toContain("h-[62px]");
  });
});

/* ------------------------------------------------------------------------ */
/* 5. Pin any Browser Tab or any Chat to the Top Bar                        */
/* ------------------------------------------------------------------------ */

describe("Pin any tab or chat to the Top Places bar", () => {
  let dom: TestDom;
  beforeAll(async () => { dom = await installDom(); });
  afterAll(async () => { await dom.restore(); });
  afterEach(async () => { await dom.cleanup(); resetNav(); });

  test("suggestWebAppFromTab derives clean names & flags for Gmail, PlanetScale, custom pages, and rejects blank tabs", () => {
    expect(suggestWebAppFromTab({ url: "about:blank", title: "" })).toBeUndefined();
    expect(suggestWebAppFromTab({
      url: "https://mail.google.com/mail/u/0/#inbox",
      title: "Inbox - sudhanshu@noscrubs.io - NoScrubs Mail",
      favIconUrl: "https://ssl.gstatic.com/ui/v1/icons/mail/rfr/gmail.ico",
    })).toEqual({
      name: "Gmail",
      url: "https://mail.google.com/mail/u/0/#inbox",
      icon: "https://ssl.gstatic.com/ui/v1/icons/mail/rfr/gmail.ico",
      preloadOnStart: true,
      silentNotifications: false,
    });
    expect(suggestWebAppFromTab({
      url: "https://app.planetscale.com/org",
      title: "Sign in - PlanetScale",
    })).toMatchObject({ name: "PlanetScale", preloadOnStart: false });
    expect(suggestWebAppFromTab({
      url: "https://internal.company.dev/orders",
      title: "(3) Orders Dashboard - Internal Tool",
    })).toMatchObject({ name: "Orders Dashboard" });
  });

  test("pinTabToTopBar promotes any live browser tab into a Top Bar Web App and adopts it in-place without reload", async () => {
    const gmailTab = makeTab({
      tabId: 501,
      url: "https://mail.google.com/mail/u/0/#inbox",
      title: "Inbox - sudhanshu@noscrubs.io - NoScrubs Mail",
      favIconUrl: "https://ssl.gstatic.com/ui/v1/icons/mail/rfr/gmail.ico",
    });
    const adoptedCalls: unknown[] = [];
    const createdApps: WebApp[] = [];

    renderState({
      mode: "live",
      section: "browser",
      activeBrowserTabId: 501,
      browserTabs: [gmailTab],
      webApps: [slackApp],
      roles: [role],
      defaultRoleId: roleId,
      pinnedPlaces: emptyPinnedPlacesState(),
      sidebarWorkOrder: ["tab:501"],
      upsertWebApp: (async (input: { name: string; url: string; icon?: string | null; preloadOnStart?: boolean }) => {
        const app: WebApp = {
          id: "app_gmail_new",
          name: input.name,
          url: input.url,
          ...(input.icon ? { icon: input.icon } : {}),
          preloadOnStart: input.preloadOnStart,
          order: 1,
          createdAt: nowIso(),
        };
        createdApps.push(app);
        useHelmStore.setState((s) => ({ webApps: [...s.webApps, app] }));
        return app;
      }) as unknown as HelmState["upsertWebApp"],
      nativeBrowser: {
        updateTab: async (input: { tabId: number; appId?: string; homeUrl?: string; active?: boolean }) => {
          adoptedCalls.push(input);
          const updated: PodBrowserTab = { ...gmailTab, appId: input.appId, pinned: false, active: true };
          return { tab: updated, tabs: [updated] };
        },
      } as unknown as HelmState["nativeBrowser"],
    });

    // BrowserView toolbar exposes the 1-click "Pin to top bar" button, and tab context menu includes it too.
    const browserHtml = renderToStaticMarkup(<BrowserView />);
    expect(browserHtml).toContain("data-pin-tab-top-bar");
    expect(tabContextMenuItems({
      pinned: false, muted: false, url: gmailTab.url, hasOthers: false, hasRight: false, canReopen: false,
    }).some((e) => e.type === "item" && e.action === "pin-top-bar" && e.label === "Pin to top bar" && e.enabled)).toBe(true);

    const app = await useHelmStore.getState().pinTabToTopBar(501);
    expect(app?.name).toBe("Gmail");
    expect(createdApps.length).toBe(1);
    expect(adoptedCalls[0]).toEqual({ tabId: 501, appId: "app_gmail_new", homeUrl: gmailTab.url, active: true });

    const next = useHelmStore.getState();
    expect(next.section).toBe("app");
    expect(next.activeAppId).toBe("app_gmail_new");
    expect(next.activeAppTabs.app_gmail_new).toBe(501);
    expect(next.sidebarWorkOrder).not.toContain("tab:501");
    expect(resolvePlaceSlots(next.pinnedPlaces, next.webApps, next.projects, next.sidebarOrder, next.threads)).toContain("app:app_gmail_new");
    expect(next.notices.at(-1)).toContain("Pinned Gmail to top bar");
  });

  test("any chat can be pinned to the Top Bar, jumped via ⌘1–9, hidden from sidebar, protected from auto-tidy, and unpinned back", async () => {
    const c1 = makeThread("Deploy AWS Cloud Pods");
    const c2 = makeThread("Investigate retry bug");
    const tab = makeTab({ tabId: 601, url: "https://planetscale.com/docs", title: "PlanetScale Docs" });

    renderState({
      mode: "live",
      section: "agents",
      threadId: c1.id,
      threads: [c1, c2],
      openChatTabs: [c1.id, c2.id],
      browserTabs: [tab],
      webApps: [slackApp],
      projects: [],
      roles: [role],
      defaultRoleId: roleId,
      pinnedPlaces: emptyPinnedPlacesState(),
      sidebarWorkOrder: [],
    });

    // Pin chat c1 directly to slot 2 (⌘2)
    const slot = useHelmStore.getState().pinPlace(`chat:${c1.id}`, 1);
    expect(slot).toBe(1);

    const s1 = useHelmStore.getState();
    const resolved = resolvePlaceSlots(s1.pinnedPlaces, s1.webApps, s1.projects, s1.sidebarOrder, s1.threads);
    expect(resolved[1]).toBe(`chat:${c1.id}`);
    expect(activePlaceKeyOf({ section: "agents", threadId: c1.id, threads: s1.threads, pinnedSlots: resolved })).toBe(`chat:${c1.id}`);

    // TopPlacesBar renders the pinned chat tile live, and ⌘2 navigates straight to it!
    const topBarMount = await dom.mount(
      <TopPlacesBar showMacTrafficLights={false} onOpenPalette={() => {}} onJumpWaiting={() => {}} />,
    );
    expect(topBarMount.container.querySelector(`[data-place-tile="chat:${c1.id}"]`)).toBeTruthy();
    expect(topBarMount.container.textContent).toContain("Deploy AWS Cloud Pods");
    await topBarMount.unmount();

    useHelmStore.getState().navigate("board");
    expect(handleSectionNumberShortcut("2", useHelmStore.getState())).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId: c1.id });

    // Pinned chat does NOT duplicate in the left sidebar (c2 stays, c1 is in the top bar)
    const work = resolveSidebarWorkItems({
      browserTabs: s1.browserTabs,
      webApps: s1.webApps,
      threads: s1.threads,
      openChatTabs: s1.openChatTabs,
      section: s1.section,
      threadId: s1.threadId,
      runs: [],
      secretRequests: [],
      attachedChats: {},
      pinnedChatIds: new Set([c1.id]),
    });
    expect(work.chats.map((t) => t.id)).toEqual([c2.id]);

    // Pinned chat is protected from idle auto-tidy even after 10 hours!
    const oldAt = Date.parse("2026-12-28T00:00:00.000Z");
    const oldC1 = { ...c1, updatedAt: "2026-12-28T00:00:00.000Z" };
    const oldC2 = { ...c2, updatedAt: "2026-12-28T00:00:00.000Z" };
    const tidy = selectChatsToTidy({
      openChatTabs: [c1.id, c2.id],
      threads: [oldC1, oldC2],
      tasks: [],
      runs: [],
      secretRequests: [],
      t3Watches: [],
      section: "board",
      chatLastActiveAt: { [c1.id]: oldAt, [c2.id]: oldAt },
      now: oldAt + 10 * 3600_000,
      idleMs: 3600_000,
      enabled: true,
      pinnedChatIds: new Set([c1.id]),
    });
    expect(tidy.idleIds).toEqual([c2.id]);

    // AllPlacesPopover lists both Chats and Open tabs with Pin controls
    useHelmStore.getState().openAllPlaces();
    const popoverMount = await dom.mount(<AllPlacesPopover showMacTrafficLights={false} />);
    expect(popoverMount.container.querySelector("[data-all-places-chats]")).toBeTruthy();
    expect(popoverMount.container.querySelector(`[data-all-places-row="chat:${c1.id}"]`)).toBeTruthy();
    expect(popoverMount.container.querySelector(`[data-all-places-row="chat:${c2.id}"]`)).toBeTruthy();
    expect(popoverMount.container.querySelector('[data-all-places-pin-tab="601"]')).toBeTruthy();
    await popoverMount.unmount();

    // Unpinning c1 from the top bar returns it to openChatTabs
    useHelmStore.getState().unpinPlace(`chat:${c1.id}`, "Deploy AWS Cloud Pods");
    expect(useHelmStore.getState().openChatTabs).toContain(c1.id);
    expect(resolvePlaceSlots(
      useHelmStore.getState().pinnedPlaces,
      useHelmStore.getState().webApps,
      useHelmStore.getState().projects,
      useHelmStore.getState().sidebarOrder,
      useHelmStore.getState().threads,
    )).not.toContain(`chat:${c1.id}`);
  });
});
