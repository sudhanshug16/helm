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
import { TabsChatsDrawer } from "../components/WorkSidebar";
import {
  attachedKeyForApp, attachedKeyForStudio, attachedKeyForTab, attachThreadToTargetRecord, detachThreadRecord,
  handleAttachedTabClosed, hiddenAttachedThreadIds, shouldAutoHideSidebarForAsk,
} from "../lib/attached-chats";
import {
  activePlaceKeyOf, emptyPinnedPlacesState, formatUnpinNotice, pinPlaceToSlot, resolvePlaceSlots,
  swapPlaceSlots, unpinPlace, visiblePlaceBarSlots,
} from "../lib/places";
import { submitPointAsk } from "../lib/point-ask";
import { useSidebarPrefs } from "../lib/sidebar-prefs";
import { resolveSidebarWorkItems } from "../lib/work-sidebar";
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
  } catch { /* ignore */ }
  useSidebarPrefs.setState({ collapsed: false });
  useHelmStore.setState({
    ...initial,
    pinnedPlaces: emptyPinnedPlacesState(),
    attachedChats: {},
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

describe("Fixed 9-slot Top Places model", () => {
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
    expect(formatUnpinNotice("Board", preservedRightSlots, "⌘")).toBe("Board moved to All places · ⌘4–⌘5 stayed put");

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

  test("submitPointAsk attaches chats started on a Browser tab, Web App, or Studio App, and keeps Board/OS chats standalone", async () => {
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
      roles: [role], defaultRoleId: roleId, call: fakeCall, threads: [], openChatTabs: [], attachedChats: {},
    });

    // 1) Asked on a Helm Browser tab → attached to tab:842 with Ask Helm pane open.
    await submitPointAsk({
      sessionId: "s_tab", text: "Is this safe to merge?",
      target: { kind: "screen", source: "helm-tab", bounds: { x: 0, y: 0, width: 800, height: 600 }, tabId: 842, url: prTab.url, windowTitle: "PR #842" },
    });
    const tabThread = createdThreads.at(-1)!;
    expect(useHelmStore.getState().attachedChats[attachedKeyForTab(842)]).toMatchObject({
      kind: "tab", tabId: 842, threadId: tabThread.id, paneOpen: true,
    });
    // Opening that thread (e.g. from ⌘P) navigates back to tab 842 with its pane open!
    useHelmStore.getState().navigate("board");
    useHelmStore.getState().openThread(tabThread.id);
    expect(useHelmStore.getState()).toMatchObject({ section: "browser", activeBrowserTabId: 842 });
    expect(useHelmStore.getState().attachedChats[attachedKeyForTab(842)]?.paneOpen).toBe(true);

    // 2) Asked on a Web App (Slack) → attached to app:app_slack.
    await submitPointAsk({
      sessionId: "s_app", text: "Summarize this thread",
      target: { kind: "screen", source: "helm-tab", bounds: { x: 0, y: 0, width: 800, height: 600 }, tabId: 10, appId: "app_slack", appName: "Slack", windowTitle: "Slack | #ops" },
    });
    const appThread = createdThreads.at(-1)!;
    expect(useHelmStore.getState().attachedChats[attachedKeyForApp("app_slack")]).toMatchObject({
      kind: "app", appId: "app_slack", threadId: appThread.id, paneOpen: true,
    });

    // 3) Asked on a Studio App → attached to studio:app_crm.
    useHelmStore.setState({ section: "apps", appsMode: "apps", viewDetail: { section: "apps", entityId: "app_crm", title: "Customer CRM" } });
    await submitPointAsk({
      sessionId: "s_studio", text: "Add a revenue chart",
      target: { kind: "screen", source: "helm-shell", bounds: { x: 0, y: 0, width: 800, height: 600 }, appName: "Helm", windowTitle: "Customer CRM" },
    });
    const studioThread = createdThreads.at(-1)!;
    expect(useHelmStore.getState().attachedChats[attachedKeyForStudio("app_crm")]).toMatchObject({
      kind: "studio", studioAppId: "app_crm", threadId: studioThread.id, paneOpen: true,
    });

    // 4) Asked on Helm Board → standalone chat (NOT attached, added to openChatTabs!).
    useHelmStore.setState({ section: "board", viewDetail: undefined });
    await submitPointAsk({
      sessionId: "s_board", text: "Prioritize my backlog",
      target: { kind: "screen", source: "helm-shell", bounds: { x: 0, y: 0, width: 800, height: 600 }, appName: "Helm", windowTitle: "Board" },
    });
    const boardThread = createdThreads.at(-1)!;
    expect(useHelmStore.getState().openChatTabs).toContain(boardThread.id);
    expect(Object.values(useHelmStore.getState().attachedChats).some((r) => r.threadIds.includes(boardThread.id))).toBe(false);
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

  test("⌘1–9 always targets Top Places; ⌃1–9 flows straight down Tabs then Chats; ⌥⌘↑/↓ steps cleanly across both", () => {
    const t1 = makeTab({ tabId: 101, title: "PR #842" });
    const t2 = makeTab({ tabId: 102, title: "Stripe docs" });
    const c1 = makeThread("Fix onboarding");
    const c2 = makeThread("Investigate retries");
    renderState({
      mode: "live", section: "board", webApps: [slackApp, gmailApp], browserTabs: [t1, t2],
      roles: [role], defaultRoleId: roleId, threads: [c1, c2], openChatTabs: [c1.id, c2.id],
      pinnedPlaces: emptyPinnedPlacesState(), attachedChats: {},
      updateBrowserTab: (async () => t1) as unknown as HelmState["updateBrowserTab"],
    });

    // ⌘1 = Slack, ⌘3 = Board (never hijacked by open browser tabs!)
    expect(handleSectionNumberShortcut("1", useHelmStore.getState())).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "app", activeAppId: "app_slack" });
    expect(handleSectionNumberShortcut("3", useHelmStore.getState())).toBe(true);
    expect(useHelmStore.getState().section).toBe("board");

    // ⌃1 = Tab 1 (PR #842), ⌃2 = Tab 2 (Stripe docs), ⌃3 = Chat 1 (Fix onboarding), ⌃4 = Chat 2
    const ctrl = (key: string) => ({ key, metaKey: false, ctrlKey: true, altKey: false, shiftKey: false });
    expect(handleSidebarNumberShortcut(ctrl("1"), useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "browser", activeBrowserTabId: 101 });
    expect(handleSidebarNumberShortcut(ctrl("3"), useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId: c1.id });
    expect(handleSidebarNumberShortcut(ctrl("4"), useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId: c2.id });

    // ⌥⌘↑ steps straight up from Chat 2 → Chat 1 → Tab 2 → Tab 1!
    const optCmdUp = { key: "ArrowUp", metaKey: true, ctrlKey: false, altKey: true, shiftKey: false };
    expect(handleSidebarStepShortcut(optCmdUp, useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "agents", threadId: c1.id });
    expect(handleSidebarStepShortcut(optCmdUp, useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState()).toMatchObject({ section: "browser", activeBrowserTabId: 102 });

    // Holding Control on macOS sets ctrlModHeld so sidebar renders ⌃1–⌃4 keycaps (or Alt+1–Alt+4 on non-Mac).
    expect(trackNavModifier({ type: "keydown", key: "Control", metaKey: false, ctrlKey: true }, useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState().ctrlModHeld).toBe(true);
    renderState({ ctrlModHeld: true });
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

  test("unpinning Board via All places shows dashed + ⌘3 slot, Undo toast, and Recently unpinned Pin to ⌘3", async () => {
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

    // Unpin Board (⌘3)
    await click(container.querySelector<HTMLButtonElement>('[data-all-places-unpin="section:board"]')!);
    expect(container.querySelector('[data-place-empty-slot="3"]')).toBeTruthy();
    expect(container.querySelector('[data-place-tile="section:apps"]')?.getAttribute("data-place-slot")).toBe("4");
    expect(container.querySelector("[data-all-places-recent]")).toBeTruthy();
    expect(useHelmStore.getState().notices.at(-1)).toContain("Board moved to All places");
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

  test("clicking Ask Helm button in BrowserView toggles AttachedAskPane right beside the page", async () => {
    const prTab = makeTab({ tabId: 842, title: "PR #842 Fix retry logic" });
    useHelmStore.setState({
      mode: "live", section: "browser", activeBrowserTabId: 842, browserTabs: [prTab],
      nativeBrowser: fakeNative, roles: [role], defaultRoleId: roleId, threads: [], attachedChats: {},
    });
    const { container } = await dom.mount(<BrowserView />);
    expect(container.querySelector("[data-attached-ask-pane]")).toBeNull();

    await click(container.querySelector<HTMLButtonElement>("[data-toolbar-ask-helm]")!);
    expect(container.querySelector('[data-attached-ask-pane="tab:842"]')).toBeTruthy();
    expect(container.textContent).toContain("About PR #842 Fix retry logic");

    await click(container.querySelector<HTMLButtonElement>("[data-ask-pane-close]")!);
    expect(container.querySelector("[data-attached-ask-pane]")).toBeNull();
  });
});
