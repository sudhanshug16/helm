import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import {
  Clock, Columns2, FolderOpen, Globe, MessageSquare, MessageSquarePlus, PanelLeft, PanelLeftClose, Pin, Plus, Settings2, Sparkles, SquareKanban, X,
} from "lucide-react";
import { isTerminalRunStatus, type PodBrowserTab, type Thread, type ThreadId } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { isWaiting, threadWaiting } from "../lib/attention";
import { focusAddressBar, urlHost } from "../lib/browser";
import { bulkActionApplies, chatLabel, earliestOwnerMessage } from "../lib/chat-list";
import { desktopPlatform, getDesktopBridge } from "../lib/desktop-bridge";
import { useIsDeveloperMode } from "../lib/dev-mode";
import { resolvePlaceSlots } from "../lib/places";
import {
  DRAG_THRESHOLD_PX, findVerticalDropTarget, LONG_PRESS_MS, type VerticalDropTarget, type VerticalRowRect,
} from "../lib/pointer-reorder";
import {
  activeSplitGroupOf, findSplitForKey, MAIN_CHAT_DRAFT_ID, type SplitGroup, type SplitPaneTarget, type SplitSide,
} from "../lib/split-tabs";
import { liveT3ThreadIds, waitingT3ThreadIds } from "../lib/t3-watches";
import {
  resolveSidebarWorkItems, sidebarWorkItemKey, type SidebarSingleWorkItem, type SidebarWorkFilter, type SidebarWorkItemKey,
} from "../lib/work-sidebar";
import { errorText, markThreadRead, useHelmStore } from "../store/useHelmStore";
import { useBrowserTabMenu } from "./BrowserTabMenu";
import { useContextMenu } from "./ContextMenu";
import { cx, Spinner } from "./ui";

const isMacKeys = () => {
  const p = desktopPlatform();
  return p === "mac" || (p === "web" && typeof navigator !== "undefined" && /mac/i.test(navigator.platform));
};

function sidebarKeycap(index: number, mac: boolean): string | undefined {
  if (index < 0 || index > 8) return undefined;
  return mac ? `⌃${index + 1}` : `Alt+${index + 1}`;
}

function TabFavicon({ tab, size = 14 }: { tab: Pick<PodBrowserTab, "favIconUrl" | "loading">; size?: number }) {
  if (tab.loading) return <Spinner size={Math.max(10, size - 2)} className="shrink-0" />;
  if (tab.favIconUrl && /^(https?:|data:image\/(png|x-icon|vnd\.microsoft\.icon|jpeg|gif|webp);)/.test(tab.favIconUrl)) {
    return <img src={tab.favIconUrl} alt="" width={size} height={size} draggable={false} className="shrink-0 rounded-[3px]" />;
  }
  return <Globe size={Math.max(11, size - 1)} strokeWidth={1.7} className="shrink-0 text-fg-3" />;
}

/** Suppress Chromium middle-click autoscroll and invoke `onClose` on middle-click (scroll-wheel click). */
function middleClickCloseProps(onClose: () => void) {
  return {
    onMouseDown: (e: ReactMouseEvent<HTMLElement>) => {
      if (e.button === 1) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    onAuxClick: (e: ReactMouseEvent<HTMLElement>) => {
      if (e.button === 1) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    },
  };
}

function splitPaneFromWorkKey(key: SidebarWorkItemKey): SplitPaneTarget | undefined {
  if (key === "draft") return { kind: "draft", draftId: MAIN_CHAT_DRAFT_ID };
  if (key.startsWith("tab:")) {
    const tabId = Number(key.slice(4));
    return Number.isInteger(tabId) ? { kind: "tab", tabId } : undefined;
  }
  if (key.startsWith("chat:")) return { kind: "chat", threadId: key.slice(5) as ThreadId };
  return undefined;
}

export { SidebarDrawerTrigger } from "./SidebarDrawerTrigger";

interface SidebarPointerDrag {
  fromKey: SidebarWorkItemKey;
  fromIndex: number;
  dropTarget: VerticalDropTarget;
}

/**
 * Unified left sidebar list where Browser Tabs, standalone Chats, and paired Split Tiles live
 * side-by-side as equal, freely reorderable peers:
 * - Middle-click any tab, chat, draft, or individual half of a paired split tile to close it.
 * - Long-press or drag between rows to reorder; drop onto the middle of another row to pair into a Split Tab.
 * - Option/Alt-click or right-click → Open in split view to pair with the active tab, chat, web app, or Studio app.
 * - Right-click menus use the OS native menu in Helm Desktop (with a freeze-framed DOM popover fallback).
 */
export function WorkSidebarContent({
  mode,
  onHideSidebar,
  onKeepOpen,
  onSelectItem,
  syncSlot,
}: {
  mode: "docked" | "drawer";
  onHideSidebar?: () => void;
  onKeepOpen?: () => void;
  onSelectItem?: () => void;
  syncSlot?: React.ReactNode;
}) {
  const developerMode = useIsDeveloperMode();
  const state = useHelmStore(useShallow((s) => ({
    section: s.section,
    activeBrowserTabId: s.activeBrowserTabId,
    activeAppId: s.activeAppId,
    activeAppTabs: s.activeAppTabs,
    threadId: s.threadId,
    chatDraft: s.chatDraft,
    appsMode: s.appsMode,
    viewDetail: s.viewDetail,
    popoutTarget: s.popoutTarget,
    poppedOutTargets: s.poppedOutTargets,
    browserTabs: s.browserTabs,
    browserTabMeta: s.browserTabMeta,
    browserClosedTabs: s.browserClosedTabs,
    webApps: s.webApps,
    projects: s.projects,
    sidebarOrder: s.sidebarOrder,
    sidebarWorkOrder: s.sidebarWorkOrder,
    sidebarWorkFilter: s.sidebarWorkFilter,
    setSidebarWorkFilter: s.setSidebarWorkFilter,
    reorderSidebarWork: s.reorderSidebarWork,
    moveSidebarWorkToTop: s.moveSidebarWorkToTop,
    pinnedPlaces: s.pinnedPlaces,
    pinPlace: s.pinPlace,
    unpinPlace: s.unpinPlace,
    threads: s.threads,
    tasks: s.tasks,
    openChatTabs: s.openChatTabs,
    messages: s.messages,
    runs: s.runs,
    secretRequests: s.secretRequests,
    t3Watches: s.t3Watches,
    attachedChats: s.attachedChats,
    splitGroups: s.splitGroups,
    splitWith: s.splitWith,
    openInSplitView: s.openInSplitView,
    activateSplitGroup: s.activateSplitGroup,
    separateSplitGroup: s.separateSplitGroup,
    swapSplitGroup: s.swapSplitGroup,
    closeSplitPane: s.closeSplitPane,
    ctrlModHeld: s.ctrlModHeld,
    openBrowser: s.openBrowser,
    openBrowserTab: s.openBrowserTab,
    updateBrowserTab: s.updateBrowserTab,
    closeBrowserTab: s.closeBrowserTab,
    openThread: s.openThread,
    startNewChat: s.startNewChat,
    closeChatTab: s.closeChatTab,
    closeChatDraft: s.closeChatDraft,
    bulkUpdateThreads: s.bulkUpdateThreads,
    toggleChatHistory: s.toggleChatHistory,
    setChatHistoryOpen: s.setChatHistoryOpen,
    openSettings: s.openSettings,
    notify: s.notify,
  })));

  const listRef = useRef<HTMLDivElement>(null);
  const suppressNextClickRef = useRef(false);
  const activeDragCleanupRef = useRef<(() => void) | null>(null);
  const [pointerDrag, setPointerDrag] = useState<SidebarPointerDrag | null>(null);
  const chatMenu = useContextMenu("chat");
  const splitMenu = useContextMenu("split");
  const tabMenu = useBrowserTabMenu();
  const mac = isMacKeys();

  useEffect(() => () => { activeDragCleanupRef.current?.(); }, []);

  const { pinnedProjectIds, pinnedChatIds } = useMemo(() => {
    const slots = resolvePlaceSlots(state.pinnedPlaces, state.webApps, state.projects, state.sidebarOrder, state.threads);
    return {
      pinnedProjectIds: new Set(slots.filter((k): k is `project:${string}` => !!k && k.startsWith("project:")).map((k) => k.slice(8))),
      pinnedChatIds: new Set(slots.filter((k): k is `chat:${ThreadId}` => !!k && k.startsWith("chat:")).map((k) => k.slice(5))),
    };
  }, [state.pinnedPlaces, state.webApps, state.projects, state.sidebarOrder, state.threads]);

  const { tabs, chats, items, visibleRows } = useMemo(() => resolveSidebarWorkItems({
    browserTabs: state.browserTabs,
    webApps: state.webApps,
    threads: state.threads,
    openChatTabs: state.openChatTabs,
    section: state.section,
    threadId: state.threadId,
    chatDraft: state.chatDraft,
    runs: state.runs,
    secretRequests: state.secretRequests,
    attachedChats: state.attachedChats,
    splitGroups: state.splitGroups,
    sidebarWorkOrder: state.sidebarWorkOrder,
    pinnedProjectIds,
    pinnedChatIds,
  }, { filter: state.sidebarWorkFilter }), [
    state.browserTabs, state.webApps, state.threads, state.openChatTabs, state.section, state.threadId, state.chatDraft,
    state.runs, state.secretRequests, state.attachedChats, state.splitGroups, state.sidebarWorkOrder, pinnedProjectIds, pinnedChatIds, state.sidebarWorkFilter,
  ]);

  const activeSplitGroup = useMemo(() => activeSplitGroupOf({
    section: state.section,
    activeBrowserTabId: state.activeBrowserTabId,
    activeAppId: state.activeAppId,
    activeAppTabs: state.activeAppTabs,
    threadId: state.threadId,
    chatDraft: state.chatDraft,
    appsMode: state.appsMode,
    viewDetail: state.viewDetail,
    browserTabs: state.browserTabs,
    threads: state.threads,
    webApps: state.webApps,
    splitGroups: state.splitGroups,
    popoutTarget: state.popoutTarget,
    poppedOutTargets: state.poppedOutTargets,
  }), [
    state.section, state.activeBrowserTabId, state.activeAppId, state.activeAppTabs,
    state.threadId, state.chatDraft, state.appsMode, state.viewDetail,
    state.browserTabs, state.threads, state.webApps, state.splitGroups, state.popoutTarget, state.poppedOutTargets,
  ]);

  const liveRunsByThread = useMemo(() => {
    const set = new Set<string>();
    for (const run of state.runs) {
      if (run.threadId && !isTerminalRunStatus(run.status)) set.add(run.threadId);
    }
    return set;
  }, [state.runs]);

  const t3Live = useMemo(() => (developerMode ? liveT3ThreadIds({ t3Watches: state.t3Watches }) : new Set<string>()), [developerMode, state.t3Watches]);
  const t3Waiting = useMemo(() => (developerMode ? waitingT3ThreadIds({ t3Watches: state.t3Watches }) : new Set<string>()), [developerMode, state.t3Watches]);

  const totalHistoryChats = useMemo(
    () => state.threads.filter((t) => !t.handoff && t.kind !== "system_internal").length,
    [state.threads],
  );

  const taskById = useMemo(
    () => new Map(state.tasks.map((task) => [task.id, task])),
    [state.tasks],
  );

  const measureRowRects = (): VerticalRowRect[] => {
    const container = listRef.current;
    if (!container) return [];
    const rects: VerticalRowRect[] = [];
    for (const el of container.querySelectorAll<HTMLElement>("[data-sidebar-work-key]")) {
      const key = el.dataset.sidebarWorkKey;
      if (!key) continue;
      const r = el.getBoundingClientRect();
      rects.push({ key, top: r.top, bottom: r.bottom, splittable: !key.startsWith("split:") });
    }
    return rects;
  };

  const startRowPointerReorder = (fromKey: SidebarWorkItemKey, fromIndex: number) => (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    if ((event.target as Element | null)?.closest("[data-row-action]")) return;
    activeDragCleanupRef.current?.();

    const allowSplit = !fromKey.startsWith("split:");
    const startX = event.clientX;
    const startY = event.clientY;
    let activated = false;
    let currentTarget: VerticalDropTarget = { kind: "insert", index: fromIndex };
    let rects: VerticalRowRect[] = [];

    const activate = (clientY: number) => {
      if (activated) return;
      activated = true;
      rects = measureRowRects();
      currentTarget = rects.length
        ? findVerticalDropTarget(clientY, rects, { fromKey, allowSplit })
        : { kind: "insert", index: fromIndex };
      setPointerDrag({ fromKey, fromIndex, dropTarget: currentTarget });
    };

    const timer = window.setTimeout(() => activate(startY), LONG_PRESS_MS);

    const cleanup = () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKeyDown, true);
      if (activeDragCleanupRef.current === cleanup) activeDragCleanupRef.current = null;
    };

    const onMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      if (!activated) {
        if (Math.abs(dx) > 20 && Math.abs(dx) > Math.abs(dy)) {
          cleanup();
          return;
        }
        if (Math.abs(dy) >= DRAG_THRESHOLD_PX) {
          window.clearTimeout(timer);
          activate(moveEvent.clientY);
        }
        return;
      }
      if (!rects.length) rects = measureRowRects();
      const nextTarget = findVerticalDropTarget(moveEvent.clientY, rects, { fromKey, allowSplit });
      currentTarget = nextTarget;
      setPointerDrag({ fromKey, fromIndex, dropTarget: nextTarget });
    };

    const onUp = () => {
      const wasActive = activated;
      const target = currentTarget;
      cleanup();
      setPointerDrag(null);
      if (wasActive) {
        suppressNextClickRef.current = true;
        window.setTimeout(() => { suppressNextClickRef.current = false; }, 0);
        if (target.kind === "split") {
          const leftPane = splitPaneFromWorkKey(target.targetKey as SidebarWorkItemKey);
          const rightPane = splitPaneFromWorkKey(fromKey);
          if (leftPane && rightPane) {
            useHelmStore.getState().splitWith(leftPane, rightPane, { activeSide: "right", activate: true });
            onSelectItem?.();
          }
        } else if (target.index !== fromIndex && target.index !== fromIndex + 1) {
          useHelmStore.getState().reorderSidebarWork(fromKey, target.index);
        }
      }
    };

    const onCancel = () => {
      cleanup();
      setPointerDrag(null);
    };

    const onKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === "Escape") {
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
        onCancel();
      }
    };

    activeDragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKeyDown, true);
  };

  const openChatMenu = (thread: Thread, title: string, point: { x: number; y: number }) => {
    const { id } = thread;
    const fail = (err: unknown) => state.notify(errorText(err));
    const isPinnedTop = pinnedChatIds.has(id);
    chatMenu.open(title, [
      { action: "split", label: "Open in split view", onSelect: () => { state.openInSplitView({ kind: "chat", threadId: id }); onSelectItem?.(); } },
      {
        action: "pin-top-bar",
        label: isPinnedTop ? "Remove from top bar" : "Pin to top bar",
        onSelect: () => {
          if (isPinnedTop) state.unpinPlace(`chat:${id}`, title);
          else {
            state.pinPlace(`chat:${id}`);
            state.notify(`Pinned ${title} to top bar`);
          }
        },
      },
      { action: "top", label: "Move to top", onSelect: () => state.moveSidebarWorkToTop(`chat:${id}`) },
      ...(thread.unreadCount > 0 ? [{ action: "read", label: "Mark as read", onSelect: () => { void markThreadRead(id).catch(fail); } }] : []),
      ...(bulkActionApplies(thread, "archive") ? [{ action: "archive", label: "Archive chat", onSelect: () => { void state.bulkUpdateThreads([id], "archive").catch(fail); } }] : []),
      { action: "remove", label: "Remove from sidebar", onSelect: () => state.closeChatTab(id) },
    ], point);
  };

  const openSplitMenu = (group: SplitGroup, leftLabel: string, rightLabel: string, point: { x: number; y: number }) => {
    splitMenu.open("Split tab", [
      { action: "swap", label: "Swap left & right", onSelect: () => state.swapSplitGroup(group.id) },
      { action: "separate", label: "Separate split", onSelect: () => state.separateSplitGroup(group.id) },
      { action: "top", label: "Move to top", onSelect: () => state.moveSidebarWorkToTop(`split:${group.id}`) },
      { action: "close-left", label: `Close ${leftLabel}`, onSelect: () => state.closeSplitPane(group.id, "left") },
      { action: "close-right", label: `Close ${rightLabel}`, onSelect: () => state.closeSplitPane(group.id, "right") },
    ], point);
  };

  const consumeSuppressedClick = () => {
    if (!suppressNextClickRef.current) return false;
    suppressNextClickRef.current = false;
    return true;
  };

  const handleNewTab = () => {
    if (state.sidebarWorkFilter === "chats") state.setSidebarWorkFilter("all");
    onSelectItem?.();
    void state.openBrowserTab({ activate: true }).then((opened) => {
      useHelmStore.getState().openBrowser(opened.tabId);
      requestAnimationFrame(() => focusAddressBar());
    }, (err) => state.notify(errorText(err)));
  };

  const handleNewChat = () => {
    if (state.sidebarWorkFilter === "tabs") state.setSidebarWorkFilter("all");
    onSelectItem?.();
    state.startNewChat();
  };

  const selectTab = (tab: PodBrowserTab, altKey = false) => {
    if (consumeSuppressedClick()) return;
    if (altKey) {
      state.openInSplitView({ kind: "tab", tabId: tab.tabId });
      onSelectItem?.();
      return;
    }
    const split = findSplitForKey(state.splitGroups, `tab:${tab.tabId}`);
    if (split) {
      const side: SplitSide = split.left.kind === "tab" && split.left.tabId === tab.tabId ? "left" : "right";
      state.activateSplitGroup(split.id, side);
      onSelectItem?.();
      return;
    }
    state.openBrowser(tab.tabId);
    void state.updateBrowserTab({ tabId: tab.tabId, active: true }).catch(() => {});
    onSelectItem?.();
  };

  const selectChat = (thread: Thread, altKey = false) => {
    if (consumeSuppressedClick()) return;
    if (altKey) {
      state.openInSplitView({ kind: "chat", threadId: thread.id });
      onSelectItem?.();
      return;
    }
    state.openThread(thread.id, undefined, { forceStandalone: true });
    onSelectItem?.();
  };

  const labelForSingle = (half: SidebarSingleWorkItem): string => {
    if (half.kind === "tab") return half.tab.title?.trim() || urlHost(half.tab.url) || "New tab";
    if (half.kind === "chat") {
      const linkedTask = half.thread.taskId ? taskById.get(half.thread.taskId) : undefined;
      return chatLabel(half.thread, earliestOwnerMessage(state.messages[half.thread.id]), linkedTask).title;
    }
    if (half.kind === "picker") return "Pick split…";
    return "New chat";
  };

  const pending = { secretRequests: state.secretRequests };
  const filters: { id: SidebarWorkFilter; label: string; count: number; unread?: boolean }[] = [
    { id: "all", label: "All", count: items.length },
    { id: "tabs", label: "Tabs", count: tabs.length },
    { id: "chats", label: "Chats", count: chats.length + (state.chatDraft ? 1 : 0), unread: state.sidebarWorkFilter === "tabs" && chats.some((c) => c.unreadCount > 0) },
  ];

  const dropIndicator = (
    <div
      aria-hidden
      data-sidebar-drop-indicator
      className="pointer-events-none relative my-px h-[2px] w-full rounded-full bg-info"
    >
      <span className="absolute -top-[2px] left-0 size-[6px] rounded-full bg-info" />
    </div>
  );

  const renderSplitHalf = (half: SidebarSingleWorkItem, side: SplitSide, group: SplitGroup, groupActive: boolean) => {
    const label = labelForSingle(half);
    const halfActive = groupActive && group.activeSide === side;
    const closeThisHalf = () => state.closeSplitPane(group.id, side);

    let icon: React.ReactNode;
    let unread = false;
    let waiting = false;
    if (half.kind === "tab") {
      icon = <TabFavicon tab={half.tab} size={12} />;
    } else if (half.kind === "chat") {
      const helmRunning = liveRunsByThread.has(half.thread.id);
      const t3IsLive = t3Live.has(half.thread.id);
      waiting = isWaiting(threadWaiting(pending, half.thread)) || (!t3IsLive && t3Waiting.has(half.thread.id));
      unread = half.thread.unreadCount > 0 && !halfActive;
      const ChatIcon = half.thread.taskId ? SquareKanban : MessageSquare;
      icon = helmRunning ? (
        <Spinner size={11} />
      ) : waiting ? (
        <span className="size-1.5 rounded-full bg-warn" title="Waiting for your input" />
      ) : t3IsLive ? (
        <span className="size-1.5 rounded-full bg-[#38BDF8] animate-pulse" title="T3 Code running" />
      ) : (
        <ChatIcon size={11} strokeWidth={1.8} className={halfActive ? "text-fg" : "text-fg-3"} />
      );
    } else if (half.kind === "picker") {
      icon = <Columns2 size={11} className="shrink-0 text-info" />;
    } else {
      icon = <Sparkles size={11} className="shrink-0 text-info" />;
    }

    return (
      <div
        data-sidebar-split-half={side}
        data-split-half-active={halfActive ? "true" : undefined}
        {...middleClickCloseProps(closeThisHalf)}
        className={cx(
          "group/half relative flex h-full min-w-0 flex-1 items-center rounded-[5px] transition-colors",
          halfActive
            ? "bg-active text-fg shadow-[inset_0_-1.5px_0_var(--c-info)]"
            : groupActive
              ? "text-fg-2 hover:bg-hover/90 hover:text-fg"
              : "text-fg-2 hover:bg-hover hover:text-fg",
        )}
      >
        <button
          type="button"
          aria-current={halfActive ? "page" : undefined}
          title={`${label} (${side === "left" ? "Left" : "Right"} split pane · Middle-click to close)`}
          onClick={() => {
            if (consumeSuppressedClick()) return;
            state.activateSplitGroup(group.id, side);
            onSelectItem?.();
          }}
          className="flex h-full min-w-0 flex-1 items-center gap-1.5 px-1.5 text-left"
        >
          <span className="inline-flex size-3.5 shrink-0 items-center justify-center">{icon}</span>
          <span className={cx("min-w-0 flex-1 truncate text-[12px]", halfActive || unread ? "font-medium text-fg" : "font-normal", (half.kind === "draft" || half.kind === "picker") && "italic")}>
            {label}
          </span>
        </button>
        {waiting && !state.ctrlModHeld && (
          <span className="mr-0.5 size-1.5 shrink-0 rounded-full bg-warn group-hover/half:hidden" aria-label="Waiting" />
        )}
        {!waiting && unread && !state.ctrlModHeld && (
          <span className="mr-0.5 size-1.5 shrink-0 rounded-full bg-info group-hover/half:hidden" aria-label="Unread" />
        )}
        {!state.ctrlModHeld && (
          <button
            type="button"
            data-row-action
            data-sidebar-split-close={side}
            title={`Close ${label}`}
            aria-label={`Close ${label}`}
            onClick={(e) => {
              e.stopPropagation();
              closeThisHalf();
            }}
            className="icon-btn mr-0.5 hidden size-4 shrink-0 text-fg-3 group-hover/half:inline-flex hover:text-fg"
          >
            <X size={10} />
          </button>
        )}
      </div>
    );
  };

  return <>
    {/* Top header: Hide sidebar (docked) OR Tabs & chats + Keep open (drawer) */}
    <div
      data-work-sidebar-header
      className="flex h-[40px] shrink-0 items-center justify-between border-b border-line px-2.5"
    >
      {mode === "docked" ? (
        <button
          type="button"
          data-no-drag
          data-sidebar-toggle="collapse"
          onClick={onHideSidebar}
          title={`Hide sidebar (${mac ? "⌘\\" : "Ctrl+\\"})`}
          className="no-drag flex h-7 flex-1 items-center justify-between rounded-md px-1.5 text-xs font-medium text-fg-2 transition-colors hover:bg-hover hover:text-fg"
        >
          <span className="flex items-center gap-2">
            <PanelLeftClose size={14} className="text-fg-3" />
            <span>Hide sidebar</span>
          </span>
          <span className="font-mono text-[10px] text-fg-3">{mac ? "⌘\\" : "Ctrl+\\"}</span>
        </button>
      ) : (
        <>
          <span className="pl-1 text-xs font-semibold text-fg">Tabs &amp; chats</span>
          <button
            type="button"
            data-no-drag
            data-sidebar-keep-open
            onClick={onKeepOpen}
            className="no-drag inline-flex h-[24px] items-center gap-1.5 rounded-[5px] border border-line-2 bg-surface px-2 text-[11px] font-medium text-fg-2 transition-colors hover:bg-hover hover:text-fg"
          >
            <PanelLeft size={11} />
            <span>Keep open</span>
          </button>
        </>
      )}
    </div>

    {/* Compact filter strip (All · Tabs · Chats) + quick + Tab / + Chat buttons */}
    <div
      data-sidebar-work-toolbar
      className="flex h-[34px] shrink-0 items-center justify-between gap-1 border-b border-line/70 px-2"
    >
      <div role="tablist" aria-label="Filter open items" className="flex items-center gap-0.5">
        {filters.map((f) => {
          const active = state.sidebarWorkFilter === f.id;
          return <button
            key={f.id}
            type="button"
            role="tab"
            aria-selected={active}
            data-sidebar-filter={f.id}
            onClick={() => state.setSidebarWorkFilter(f.id)}
            className={cx(
              "inline-flex h-[22px] items-center gap-1 rounded-[5px] px-1.5 text-[11px] font-medium transition-colors",
              active ? "bg-active text-fg" : "text-fg-3 hover:bg-hover hover:text-fg-2",
            )}
          >
            <span>{f.label}</span>
            {f.count > 0 && <span className="tnum font-mono text-[10px] text-fg-3">{f.count}</span>}
            {f.unread && <span className="size-1.5 rounded-full bg-info" aria-label="Unread chats" />}
          </button>;
        })}
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        <button
          type="button"
          data-sidebar-new-tab
          onClick={handleNewTab}
          title={`New browser tab (${mac ? "⌘T" : "Ctrl+T"})`}
          aria-label="New tab"
          className="icon-btn size-[22px] text-fg-3 hover:text-fg"
        >
          <Plus size={12} />
        </button>
        <button
          type="button"
          data-sidebar-new-chat
          onClick={handleNewChat}
          title={`New chat (${mac ? "⌘N" : "Ctrl+N"})`}
          aria-label="New chat"
          className="icon-btn size-[22px] text-fg-3 hover:text-fg"
        >
          <MessageSquarePlus size={12} />
        </button>
      </div>
    </div>

    {/* Unified draggable Tabs, Chats & Paired Split Tiles list */}
    <section
      aria-label="Tabs and chats"
      data-sidebar-work-list
      className={cx("flex min-h-0 flex-1 flex-col px-2 py-1.5", pointerDrag && "cursor-grabbing select-none")}
    >
      <div ref={listRef} className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto">
        {visibleRows.length === 0 ? (
          <div className="flex flex-col gap-1 py-1">
            {state.sidebarWorkFilter !== "chats" && (
              <button
                type="button"
                onClick={handleNewTab}
                className="flex h-[32px] items-center gap-2 rounded-[7px] px-2.5 text-left text-xs text-fg-3 transition-colors hover:bg-hover hover:text-fg-2"
              >
                <Globe size={12} className="shrink-0" />
                <span>Open a browser tab</span>
                <span className="ml-auto font-mono text-[10px]">{mac ? "⌘T" : "Ctrl+T"}</span>
              </button>
            )}
            {state.sidebarWorkFilter !== "tabs" && (
              <button
                type="button"
                onClick={handleNewChat}
                className="flex h-[32px] items-center gap-2 rounded-[7px] px-2.5 text-left text-xs text-fg-3 transition-colors hover:bg-hover hover:text-fg-2"
              >
                <MessageSquare size={12} className="shrink-0" />
                <span>Start a new chat</span>
                <span className="ml-auto font-mono text-[10px]">{mac ? "⌘N" : "Ctrl+N"}</span>
              </button>
            )}
          </div>
        ) : (
          visibleRows.map((item, idx) => {
            const key = sidebarWorkItemKey(item);
            const ctrlBadge = state.ctrlModHeld ? sidebarKeycap(idx, mac) : undefined;
            const isDragging = pointerDrag?.fromKey === key;
            const isSplitDropTarget = pointerDrag !== null
              && pointerDrag.dropTarget.kind === "split"
              && pointerDrag.dropTarget.targetKey === key;
            const showIndicatorBefore = pointerDrag !== null
              && pointerDrag.dropTarget.kind === "insert"
              && pointerDrag.dropTarget.index === idx
              && pointerDrag.fromIndex !== idx
              && pointerDrag.fromIndex + 1 !== idx;

            if (item.kind === "split") {
              const { group, left, right } = item;
              const groupActive = activeSplitGroup?.id === group.id;
              const leftLabel = labelForSingle(left);
              const rightLabel = labelForSingle(right);

              return <div key={key}>
                {showIndicatorBefore && dropIndicator}
                <div
                  data-sidebar-work-key={key}
                  data-sidebar-split-row={group.id}
                  data-sidebar-row-dragging={isDragging ? "true" : undefined}
                  onPointerDown={startRowPointerReorder(key, idx)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    openSplitMenu(group, leftLabel, rightLabel, { x: event.clientX, y: event.clientY });
                  }}
                  className={cx(
                    "relative flex h-[34px] shrink-0 touch-none items-center gap-0.5 rounded-[7px] border p-0.5 transition-colors",
                    groupActive
                      ? "border-[color-mix(in_srgb,var(--c-info)_45%,transparent)] bg-surface"
                      : "border-line bg-surface/65 hover:border-line-2",
                    isDragging && "bg-raised/95 opacity-85 shadow-card ring-1 ring-info/60",
                  )}
                >
                  {renderSplitHalf(left, "left", group, groupActive)}
                  <span aria-hidden className="h-4 w-px shrink-0 bg-line-2" />
                  {renderSplitHalf(right, "right", group, groupActive)}
                  {ctrlBadge && (
                    <span
                      data-sidebar-ctrl-badge={ctrlBadge}
                      className="pointer-events-none absolute top-1/2 right-1.5 z-10 inline-flex h-[17px] -translate-y-1/2 items-center rounded-[4px] border border-line-2 bg-raised px-1 font-mono text-[10px] leading-none tabular-nums text-fg shadow-card animate-fade-in"
                    >
                      {ctrlBadge}
                    </span>
                  )}
                </div>
              </div>;
            }

            if (item.kind === "tab") {
              const { tab } = item;
              const active = state.section === "browser" && state.activeBrowserTabId === tab.tabId && !activeSplitGroup;
              const pairedWithPlace = findSplitForKey(state.splitGroups, `tab:${tab.tabId}`);
              const label = tab.title?.trim() || urlHost(tab.url) || "New tab";
              const tabMeta = state.browserTabMeta[tab.tabId];
              const sleeping = !!tabMeta?.sleeping;
              const frozen = !!tabMeta?.frozen && !sleeping;
              const lifecycleHint = sleeping
                ? "\nSleeping to save memory · Click to reload (scroll & drafts restored)"
                : frozen
                  ? "\nPaused to save CPU · Click to resume instantly"
                  : "";
              const closeTab = () => {
                void state.closeBrowserTab(tab.tabId).catch((err) => state.notify(errorText(err)));
              };

              return <div key={key}>
                {showIndicatorBefore && dropIndicator}
                <div
                  data-sidebar-work-key={key}
                  data-sidebar-tab-row={tab.tabId}
                  data-sleeping={sleeping || undefined}
                  data-frozen={frozen || undefined}
                  data-sidebar-row-dragging={isDragging ? "true" : undefined}
                  data-sidebar-split-drop-target={isSplitDropTarget ? "true" : undefined}
                  onPointerDown={startRowPointerReorder(key, idx)}
                  {...middleClickCloseProps(closeTab)}
                  className={cx(
                    "group relative flex h-[32px] shrink-0 touch-none items-center rounded-[7px] transition-colors",
                    active ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg",
                    isDragging && "bg-raised/95 opacity-85 shadow-card ring-1 ring-info/60",
                    isSplitDropTarget && "bg-info/15 text-fg ring-1 ring-dashed ring-info",
                  )}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    const rect = event.currentTarget.getBoundingClientRect();
                    tabMenu.open(tab, { x: event.clientX, y: event.clientY }, { x: rect.left, y: rect.top, height: rect.height });
                  }}
                >
                  {active && (
                    <span aria-hidden className="pointer-events-none absolute top-1.5 bottom-1.5 left-1 w-[2px] rounded-full bg-info" />
                  )}
                  <button
                    type="button"
                    aria-current={active ? "page" : undefined}
                    title={`${label}\n${tab.url}${lifecycleHint}\nHold & drag to reorder or drop onto another row to split · ${mac ? "⌥" : "Alt"}+click to split · Middle-click to close`}
                    onClick={(e) => selectTab(tab, e.altKey)}
                    className="flex h-full min-w-0 flex-1 items-center gap-2 pr-1 pl-3 text-left"
                  >
                    <span className={cx("inline-flex size-4 shrink-0 items-center justify-center", !active && (sleeping ? "opacity-50" : frozen && "opacity-70"))}>
                      <TabFavicon tab={tab} />
                    </span>
                    <span className={cx("min-w-0 flex-1 truncate text-[13px]", active ? "font-medium text-fg" : "font-normal", !active && (sleeping ? "opacity-70" : frozen && "opacity-85"))}>
                      {label}
                    </span>
                  </button>

                  <div className="flex shrink-0 items-center gap-1 pr-1.5">
                    {isSplitDropTarget ? (
                      <span className="inline-flex h-[18px] items-center gap-1 rounded bg-info/20 px-1.5 text-[10px] font-medium text-info">
                        <Columns2 size={10} /> Split
                      </span>
                    ) : ctrlBadge ? (
                      <span
                        data-sidebar-ctrl-badge={ctrlBadge}
                        className="inline-flex h-[17px] items-center rounded-[4px] border border-line-2 bg-raised px-1 font-mono text-[10px] leading-none tabular-nums text-fg animate-fade-in"
                      >
                        {ctrlBadge}
                      </span>
                    ) : (
                      <>
                        {tab.pinned && <Pin size={10} className="shrink-0 text-fg-3 group-hover:hidden" aria-label="Pinned tab" />}
                        {pairedWithPlace && (
                          <span title="Paired in Split View" className="inline-flex size-4 shrink-0 items-center justify-center text-info/80 group-hover:hidden">
                            <Columns2 size={10} />
                          </span>
                        )}
                        <button
                          type="button"
                          data-row-action
                          title="Close tab"
                          aria-label={`Close ${label}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            closeTab();
                          }}
                          className="icon-btn hidden size-5 shrink-0 text-fg-3 group-hover:inline-flex hover:text-fg"
                        >
                          <X size={11} />
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>;
            }

            if (item.kind === "chat") {
              const { thread } = item;
              const active = state.section === "agents" && !state.chatDraft && state.threadId === thread.id && !activeSplitGroup;
              const firstMsg = earliestOwnerMessage(state.messages[thread.id]);
              const linkedTask = thread.taskId ? taskById.get(thread.taskId) : undefined;
              const { title } = chatLabel(thread, firstMsg, linkedTask);
              const helmRunning = liveRunsByThread.has(thread.id);
              const t3IsLive = t3Live.has(thread.id);
              const waiting = isWaiting(threadWaiting(pending, thread)) || (!t3IsLive && t3Waiting.has(thread.id));
              const unread = thread.unreadCount > 0 && !active;
              const Icon = thread.taskId ? SquareKanban : MessageSquare;
              const closeChat = () => state.closeChatTab(thread.id);

              return <div key={key}>
                {showIndicatorBefore && dropIndicator}
                <div
                  data-sidebar-work-key={key}
                  data-sidebar-chat-row={thread.id}
                  data-sidebar-row-dragging={isDragging ? "true" : undefined}
                  data-sidebar-split-drop-target={isSplitDropTarget ? "true" : undefined}
                  onPointerDown={startRowPointerReorder(key, idx)}
                  {...middleClickCloseProps(closeChat)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    openChatMenu(thread, title, { x: event.clientX, y: event.clientY });
                  }}
                  className={cx(
                    "group relative flex h-[32px] shrink-0 touch-none items-center rounded-[7px] transition-colors",
                    active ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg",
                    isDragging && "bg-raised/95 opacity-85 shadow-card ring-1 ring-info/60",
                    isSplitDropTarget && "bg-info/15 text-fg ring-1 ring-dashed ring-info",
                  )}
                >
                  {active && (
                    <span aria-hidden className="pointer-events-none absolute top-1.5 bottom-1.5 left-1 w-[2px] rounded-full bg-info" />
                  )}
                  <button
                    type="button"
                    aria-current={active ? "page" : undefined}
                    title={`${title}\nHold & drag to move or split · ${mac ? "⌥" : "Alt"}+click to split · Middle-click to close`}
                    onClick={(e) => selectChat(thread, e.altKey)}
                    className="flex h-full min-w-0 flex-1 items-center gap-2 pr-1 pl-3 text-left"
                  >
                    <span className="inline-flex size-4 shrink-0 items-center justify-center">
                      {helmRunning ? (
                        <Spinner size={12} />
                      ) : waiting ? (
                        <span className="size-2 rounded-full bg-warn" title="Waiting for your input" />
                      ) : t3IsLive ? (
                        <span className="size-2 rounded-full bg-[#38BDF8] animate-pulse" title="T3 Code running" />
                      ) : (
                        <Icon size={13} strokeWidth={1.7} className={active ? "text-fg" : "text-fg-3"} />
                      )}
                    </span>
                    <span className={cx("min-w-0 flex-1 truncate text-[13px]", active || unread ? "font-medium text-fg" : "font-normal")}>
                      {title}
                    </span>
                  </button>

                  <div className="flex shrink-0 items-center gap-1 pr-1.5">
                    {isSplitDropTarget ? (
                      <span className="inline-flex h-[18px] items-center gap-1 rounded bg-info/20 px-1.5 text-[10px] font-medium text-info">
                        <Columns2 size={10} /> Split
                      </span>
                    ) : ctrlBadge ? (
                      <span
                        data-sidebar-ctrl-badge={ctrlBadge}
                        className="inline-flex h-[17px] items-center rounded-[4px] border border-line-2 bg-raised px-1 font-mono text-[10px] leading-none tabular-nums text-fg animate-fade-in"
                      >
                        {ctrlBadge}
                      </span>
                    ) : (
                      <>
                        {waiting && <span className="text-[10px] font-medium text-warn group-hover:hidden">waiting</span>}
                        {!waiting && unread && <span className="size-1.5 rounded-full bg-info group-hover:hidden" aria-label="Unread" />}
                        <button
                          type="button"
                          data-row-action
                          title="Remove from sidebar (stays in Chat history)"
                          aria-label={`Close ${title}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            closeChat();
                          }}
                          className="icon-btn hidden size-5 shrink-0 text-fg-3 group-hover:inline-flex hover:text-fg"
                        >
                          <X size={11} />
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>;
            }

            // Blank `New chat` draft row
            return <div key={key}>
              {showIndicatorBefore && dropIndicator}
              <div
                data-sidebar-work-key={key}
                data-sidebar-draft-row
                data-sidebar-row-dragging={isDragging ? "true" : undefined}
                data-sidebar-split-drop-target={isSplitDropTarget ? "true" : undefined}
                onPointerDown={startRowPointerReorder(key, idx)}
                {...middleClickCloseProps(() => state.closeChatDraft())}
                className={cx(
                  "group relative flex h-[32px] shrink-0 touch-none items-center rounded-[7px] transition-colors",
                  state.section === "agents" && state.chatDraft && !activeSplitGroup ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg",
                  isDragging && "bg-raised/95 opacity-85 shadow-card ring-1 ring-info/60",
                  isSplitDropTarget && "bg-info/15 text-fg ring-1 ring-dashed ring-info",
                )}
              >
                {state.section === "agents" && state.chatDraft && !activeSplitGroup && (
                  <span aria-hidden className="pointer-events-none absolute top-1.5 bottom-1.5 left-1 w-[2px] rounded-full bg-info" />
                )}
                <button
                  type="button"
                  onClick={(e) => {
                    if (consumeSuppressedClick()) return;
                    if (e.altKey) {
                      state.openInSplitView({ kind: "draft", draftId: MAIN_CHAT_DRAFT_ID });
                    } else {
                      state.startNewChat();
                    }
                    onSelectItem?.();
                  }}
                  className="flex h-full min-w-0 flex-1 items-center gap-2 pr-1 pl-3 text-left"
                >
                  <MessageSquare size={13} className="shrink-0 text-info" />
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium italic">New chat</span>
                </button>
                <div className="flex shrink-0 items-center gap-1 pr-1.5">
                  {isSplitDropTarget ? (
                    <span className="inline-flex h-[18px] items-center gap-1 rounded bg-info/20 px-1.5 text-[10px] font-medium text-info">
                      <Columns2 size={10} /> Split
                    </span>
                  ) : ctrlBadge ? (
                    <span
                      data-sidebar-ctrl-badge={ctrlBadge}
                      className="inline-flex h-[17px] items-center rounded-[4px] border border-line-2 bg-raised px-1 font-mono text-[10px] leading-none tabular-nums text-fg animate-fade-in"
                    >
                      {ctrlBadge}
                    </span>
                  ) : (
                    <button
                      type="button"
                      data-row-action
                      title="Discard draft"
                      aria-label="Discard new chat draft"
                      onClick={(e) => { e.stopPropagation(); state.closeChatDraft(); }}
                      className="icon-btn size-5 shrink-0 text-fg-3 hover:text-fg"
                    >
                      <X size={11} />
                    </button>
                  )}
                </div>
              </div>
            </div>;
          })
        )}

        {pointerDrag !== null
          && pointerDrag.dropTarget.kind === "insert"
          && pointerDrag.dropTarget.index === visibleRows.length
          && pointerDrag.fromIndex !== visibleRows.length - 1
          && dropIndicator}
      </div>
    </section>

    {syncSlot}

    {/* Anchored unified History + Cloud folder + Settings footer */}
    <div className="no-drag flex h-[44px] w-full shrink-0 items-center border-t border-line">
      <button
        type="button"
        data-no-drag
        data-chat-history-trigger
        onClick={() => {
          onSelectItem?.();
          state.toggleChatHistory();
        }}
        className="no-drag flex h-full min-w-0 flex-1 items-center justify-between px-3 text-left transition-colors hover:bg-hover"
      >
        <span className="flex items-center gap-2 text-xs font-medium text-fg-2">
          <Clock size={13} className="text-fg-3" />
          <span>History</span>
        </span>
        {totalHistoryChats + state.browserClosedTabs.length > 0 && (
          <span className="tnum font-mono text-[11px] text-fg-3">
            {totalHistoryChats + state.browserClosedTabs.length}
          </span>
        )}
      </button>
      {getDesktopBridge()?.cloudFolder && (
        <button
          type="button"
          data-no-drag
          data-open-cloud-folder
          title="Open synced Cloud folder in Finder / Explorer"
          aria-label="Open synced Cloud folder"
          onClick={() => {
            onSelectItem?.();
            void (async () => {
              try {
                const status = await useHelmStore.getState().callSystem("hub.files.status", {}).catch(() => null);
                const res = await getDesktopBridge()?.cloudFolder?.open(status?.folderPath ? { path: status.folderPath } : undefined);
                if (res && !res.ok) useHelmStore.getState().notify(res.error ?? "Could not open Cloud folder");
              } catch (e) {
                useHelmStore.getState().notify(errorText(e));
              }
            })();
          }}
          className="no-drag flex h-full w-[38px] shrink-0 items-center justify-center border-l border-line text-fg-3 transition-colors hover:bg-hover hover:text-fg"
        >
          <FolderOpen size={14} />
        </button>
      )}
      <button
        type="button"
        data-no-drag
        data-sidebar-settings-trigger
        title={`Settings (${mac ? "⌘," : "Ctrl+,"})`}
        aria-label="Settings"
        aria-current={state.section === "settings" ? "page" : undefined}
        onClick={() => {
          onSelectItem?.();
          state.setChatHistoryOpen(false);
          state.openSettings();
        }}
        className={cx(
          "no-drag flex h-full w-[38px] shrink-0 items-center justify-center border-l border-line transition-colors",
          state.section === "settings" ? "bg-active text-fg" : "text-fg-3 hover:bg-hover hover:text-fg",
        )}
      >
        <Settings2 size={14} />
      </button>
    </div>

    {tabMenu.menu}
    {chatMenu.menu}
    {splitMenu.menu}
  </>;
}

/**
 * Floating `Tabs & chats` overlay drawer shown when the persistent sidebar is hidden and the user
 * clicks the `Tabs & chats ▾` toolbar button. Floats above AppShell's freeze-frame backdrop so
 * native Electron `WebContentsView` web pages never occlude it.
 */
export function TabsChatsDrawer({ onKeepOpen }: { onKeepOpen: () => void }) {
  const { open, setOpen } = useHelmStore(useShallow((s) => ({
    open: s.sidebarDrawerOpen,
    setOpen: s.setSidebarDrawerOpen,
  })));
  const drawerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (drawerRef.current?.contains(target) || target?.closest("[data-tabs-chats-trigger]")) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, setOpen]);

  if (!open) return null;

  return <div
    ref={drawerRef}
    role="dialog"
    aria-label="Tabs and chats"
    data-tabs-chats-drawer
    className="no-drag fixed top-[92px] left-3 z-[60] flex max-h-[min(640px,calc(100vh-112px))] w-[272px] flex-col overflow-hidden rounded-xl border border-line-2 bg-raised shadow-pop animate-pop-in"
  >
    <WorkSidebarContent
      mode="drawer"
      onKeepOpen={() => {
        setOpen(false);
        onKeepOpen();
      }}
      onSelectItem={() => setOpen(false)}
    />
  </div>;
}
