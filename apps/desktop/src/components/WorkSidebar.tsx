import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  Archive, ArrowUpToLine, Check, Clock, Globe, MessageSquare, MessageSquarePlus, PanelLeft, PanelLeftClose, Pin, Plus, SquareKanban, X,
} from "lucide-react";
import { isCanonicalProjectThread, isTerminalRunStatus, type PodBrowserTab, type Thread } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { isWaiting, threadWaiting } from "../lib/attention";
import { attachedKeyForTab } from "../lib/attached-chats";
import { focusAddressBar, urlHost } from "../lib/browser";
import { chatLabel, earliestOwnerMessage } from "../lib/chat-list";
import { desktopPlatform } from "../lib/desktop-bridge";
import { useIsDeveloperMode } from "../lib/dev-mode";
import { resolvePlaceSlots } from "../lib/places";
import { DRAG_THRESHOLD_PX, findVerticalInsertIndex, LONG_PRESS_MS, type VerticalRowRect } from "../lib/pointer-reorder";
import { liveT3ThreadIds, waitingT3ThreadIds } from "../lib/t3-watches";
import {
  resolveSidebarWorkItems, sidebarWorkItemKey, type SidebarWorkFilter, type SidebarWorkItemKey,
} from "../lib/work-sidebar";
import { errorText, markThreadRead, useHelmStore } from "../store/useHelmStore";
import { useBrowserTabMenu } from "./BrowserTabMenu";
import { cx, Spinner, useFloatingOverlay } from "./ui";

const isMacKeys = () => {
  const p = desktopPlatform();
  return p === "mac" || (p === "web" && typeof navigator !== "undefined" && /mac/i.test(navigator.platform));
};

function sidebarKeycap(index: number, mac: boolean): string | undefined {
  if (index < 0 || index > 8) return undefined;
  return mac ? `⌃${index + 1}` : `Alt+${index + 1}`;
}

function TabFavicon({ tab }: { tab: Pick<PodBrowserTab, "favIconUrl" | "loading"> }) {
  if (tab.loading) return <Spinner size={12} className="shrink-0" />;
  if (tab.favIconUrl && /^(https?:|data:image\/(png|x-icon|vnd\.microsoft\.icon|jpeg|gif|webp);)/.test(tab.favIconUrl)) {
    return <img src={tab.favIconUrl} alt="" width={14} height={14} draggable={false} className="shrink-0 rounded-[3px]" />;
  }
  return <Globe size={13} strokeWidth={1.7} className="shrink-0 text-fg-3" />;
}

export { SidebarDrawerTrigger } from "./SidebarDrawerTrigger";

interface ChatContextMenuState {
  thread: Thread;
  title: string;
  left: number;
  top: number;
}

interface SidebarPointerDrag {
  fromKey: SidebarWorkItemKey;
  fromIndex: number;
  insertIndex: number;
}

/**
 * Unified left sidebar list where Browser Tabs and standalone Chats live side-by-side as equal,
 * freely reorderable peers (long-press or drag to move any tab or chat into `⌃1–9` or group
 * related tabs and chats next to each other). Shared by the persistent sidebar and the floating
 * `Tabs & chats` drawer.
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
    threadId: s.threadId,
    chatDraft: s.chatDraft,
    browserTabs: s.browserTabs,
    webApps: s.webApps,
    projects: s.projects,
    sidebarOrder: s.sidebarOrder,
    sidebarWorkOrder: s.sidebarWorkOrder,
    sidebarWorkFilter: s.sidebarWorkFilter,
    setSidebarWorkFilter: s.setSidebarWorkFilter,
    reorderSidebarWork: s.reorderSidebarWork,
    moveSidebarWorkToTop: s.moveSidebarWorkToTop,
    pinnedPlaces: s.pinnedPlaces,
    threads: s.threads,
    openChatTabs: s.openChatTabs,
    messages: s.messages,
    runs: s.runs,
    secretRequests: s.secretRequests,
    t3Watches: s.t3Watches,
    attachedChats: s.attachedChats,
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
    toggleAttachedPane: s.toggleAttachedPane,
    setAttachedPaneOpen: s.setAttachedPaneOpen,
    toggleChatHistory: s.toggleChatHistory,
    notify: s.notify,
  })));

  const listRef = useRef<HTMLDivElement>(null);
  const chatCtxRef = useRef<HTMLDivElement>(null);
  const suppressNextClickRef = useRef(false);
  const activeDragCleanupRef = useRef<(() => void) | null>(null);
  const [pointerDrag, setPointerDrag] = useState<SidebarPointerDrag | null>(null);
  const [chatCtx, setChatCtx] = useState<ChatContextMenuState | null>(null);

  const tabMenu = useBrowserTabMenu();
  const mac = isMacKeys();

  // Keep native Electron `WebContentsView` freeze-framed while a chat context menu floats over the window.
  useFloatingOverlay(Boolean(chatCtx));

  useEffect(() => () => { activeDragCleanupRef.current?.(); }, []);

  useEffect(() => {
    if (!chatCtx) return;
    const onDown = (e: MouseEvent) => {
      if (chatCtxRef.current && !chatCtxRef.current.contains(e.target as Node)) setChatCtx(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); setChatCtx(null); }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [chatCtx]);

  const pinnedProjectIds = useMemo(() => {
    const slots = resolvePlaceSlots(state.pinnedPlaces, state.webApps, state.projects, state.sidebarOrder);
    return new Set(slots.filter((k): k is `project:${string}` => !!k && k.startsWith("project:")).map((k) => k.slice(8)));
  }, [state.pinnedPlaces, state.webApps, state.projects, state.sidebarOrder]);

  const { tabs, chats, items, visibleRows } = useMemo(() => resolveSidebarWorkItems({
    browserTabs: state.browserTabs,
    webApps: state.webApps,
    threads: state.threads,
    openChatTabs: state.openChatTabs,
    threadId: state.threadId,
    chatDraft: state.chatDraft,
    runs: state.runs,
    secretRequests: state.secretRequests,
    attachedChats: state.attachedChats,
    sidebarWorkOrder: state.sidebarWorkOrder,
    pinnedProjectIds,
  }, { filter: state.sidebarWorkFilter }), [
    state.browserTabs, state.webApps, state.threads, state.openChatTabs, state.threadId, state.chatDraft,
    state.runs, state.secretRequests, state.attachedChats, state.sidebarWorkOrder, pinnedProjectIds, state.sidebarWorkFilter,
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

  const measureRowRects = (): VerticalRowRect[] => {
    const container = listRef.current;
    if (!container) return [];
    const rects: VerticalRowRect[] = [];
    for (const el of container.querySelectorAll<HTMLElement>("[data-sidebar-work-key]")) {
      const key = el.dataset.sidebarWorkKey;
      if (!key) continue;
      const r = el.getBoundingClientRect();
      rects.push({ key, top: r.top, bottom: r.bottom });
    }
    return rects;
  };

  const startRowPointerReorder = (fromKey: SidebarWorkItemKey, fromIndex: number) => (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    if ((event.target as Element | null)?.closest("[data-row-action]")) return;
    activeDragCleanupRef.current?.();

    const startX = event.clientX;
    const startY = event.clientY;
    let activated = false;
    let currentInsert = fromIndex;
    let rects: VerticalRowRect[] = [];

    const activate = (clientY: number) => {
      if (activated) return;
      activated = true;
      rects = measureRowRects();
      currentInsert = rects.length ? findVerticalInsertIndex(clientY, rects) : fromIndex;
      setChatCtx(null);
      setPointerDrag({ fromKey, fromIndex, insertIndex: currentInsert });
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
      const nextInsert = findVerticalInsertIndex(moveEvent.clientY, rects);
      currentInsert = nextInsert;
      setPointerDrag({ fromKey, fromIndex, insertIndex: nextInsert });
    };

    const onUp = () => {
      const wasActive = activated;
      const targetInsert = currentInsert;
      cleanup();
      setPointerDrag(null);
      if (wasActive) {
        suppressNextClickRef.current = true;
        window.setTimeout(() => { suppressNextClickRef.current = false; }, 0);
        if (targetInsert !== fromIndex && targetInsert !== fromIndex + 1) {
          useHelmStore.getState().reorderSidebarWork(fromKey, targetInsert);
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

  const selectTab = (tab: PodBrowserTab) => {
    if (consumeSuppressedClick()) return;
    state.openBrowser(tab.tabId);
    void state.updateBrowserTab({ tabId: tab.tabId, active: true }).catch(() => {});
    onSelectItem?.();
  };

  const selectChat = (thread: Thread) => {
    if (consumeSuppressedClick()) return;
    state.openThread(thread.id, undefined, { forceStandalone: true });
    onSelectItem?.();
  };

  const pending = { secretRequests: state.secretRequests };
  const filters: { id: SidebarWorkFilter; label: string; count: number }[] = [
    { id: "all", label: "All", count: items.length },
    { id: "tabs", label: "Tabs", count: tabs.length },
    { id: "chats", label: "Chats", count: chats.length + (state.chatDraft ? 1 : 0) },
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

    {/* Unified draggable Tabs & Chats list */}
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
            const showIndicatorBefore = pointerDrag !== null
              && pointerDrag.insertIndex === idx
              && pointerDrag.fromIndex !== idx
              && pointerDrag.fromIndex + 1 !== idx;

            if (item.kind === "tab") {
              const { tab } = item;
              const active = state.section === "browser" && state.activeBrowserTabId === tab.tabId;
              const attached = state.attachedChats[attachedKeyForTab(tab.tabId)];
              const attachedWorking = attached ? liveRunsByThread.has(attached.threadId) : false;
              const attachedWaiting = attached
                ? isWaiting(threadWaiting(pending, { id: attached.threadId }))
                : false;
              const label = tab.title?.trim() || urlHost(tab.url) || "New tab";

              return <div key={key}>
                {showIndicatorBefore && dropIndicator}
                <div
                  data-sidebar-work-key={key}
                  data-sidebar-tab-row={tab.tabId}
                  data-sidebar-row-dragging={isDragging ? "true" : undefined}
                  onPointerDown={startRowPointerReorder(key, idx)}
                  className={cx(
                    "group relative flex h-[32px] shrink-0 touch-none items-center rounded-[7px] transition-colors",
                    active ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg",
                    isDragging && "bg-raised/95 opacity-85 shadow-card ring-1 ring-info/60",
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
                    title={`${label}\n${tab.url}\nHold & drag to move`}
                    onClick={() => selectTab(tab)}
                    className="flex h-full min-w-0 flex-1 items-center gap-2 pr-1 pl-3 text-left"
                  >
                    <span className="inline-flex size-4 shrink-0 items-center justify-center">
                      <TabFavicon tab={tab} />
                    </span>
                    <span className={cx("min-w-0 flex-1 truncate text-[13px]", active ? "font-medium text-fg" : "font-normal")}>
                      {label}
                    </span>
                  </button>

                  <div className="flex shrink-0 items-center gap-1 pr-1.5">
                    {ctrlBadge ? (
                      <span
                        data-sidebar-ctrl-badge={ctrlBadge}
                        className="inline-flex h-[17px] items-center rounded-[4px] border border-line-2 bg-raised px-1 font-mono text-[10px] leading-none tabular-nums text-fg animate-fade-in"
                      >
                        {ctrlBadge}
                      </span>
                    ) : (
                      <>
                        {tab.pinned && <Pin size={10} className="shrink-0 text-fg-3 group-hover:hidden" aria-label="Pinned tab" />}
                        {attached && (
                          <button
                            type="button"
                            data-row-action
                            data-tab-attached-chat={tab.tabId}
                            title={attached.paneOpen ? "Hide Ask Helm chat" : "Show attached Ask Helm chat"}
                            aria-label="Toggle attached Ask Helm chat"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (active) {
                                state.toggleAttachedPane(attached.targetKey);
                              } else {
                                state.setAttachedPaneOpen(attached.targetKey, true);
                                selectTab(tab);
                              }
                            }}
                            className={cx(
                              "inline-flex size-5 shrink-0 items-center justify-center rounded-[5px] transition-colors",
                              attachedWaiting
                                ? "bg-warn/15 text-warn"
                                : attachedWorking
                                  ? "bg-info/20 text-info animate-pulse"
                                  : attached.paneOpen
                                    ? "bg-info/15 text-info"
                                    : "text-info/75 hover:bg-info/15 hover:text-info",
                            )}
                          >
                            <MessageSquare size={11} />
                          </button>
                        )}
                        <button
                          type="button"
                          data-row-action
                          title="Close tab"
                          aria-label={`Close ${label}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void state.closeBrowserTab(tab.tabId).catch((err) => state.notify(errorText(err)));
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
              const active = state.section === "agents" && !state.chatDraft && state.threadId === thread.id;
              const firstMsg = earliestOwnerMessage(state.messages[thread.id]);
              const { title } = chatLabel(thread, firstMsg);
              const helmRunning = liveRunsByThread.has(thread.id);
              const t3IsLive = t3Live.has(thread.id);
              const waiting = isWaiting(threadWaiting(pending, thread)) || (!t3IsLive && t3Waiting.has(thread.id));
              const unread = thread.unreadCount > 0 && !active;
              const Icon = thread.taskId ? SquareKanban : MessageSquare;

              return <div key={key}>
                {showIndicatorBefore && dropIndicator}
                <div
                  data-sidebar-work-key={key}
                  data-sidebar-chat-row={thread.id}
                  data-sidebar-row-dragging={isDragging ? "true" : undefined}
                  onPointerDown={startRowPointerReorder(key, idx)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    const rect = event.currentTarget.getBoundingClientRect();
                    const left = typeof window !== "undefined" ? Math.max(8, Math.min(event.clientX, window.innerWidth - 210)) : event.clientX;
                    const top = typeof window !== "undefined" ? Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - 160)) : rect.bottom + 4;
                    setChatCtx({ thread, title, left, top });
                  }}
                  className={cx(
                    "group relative flex h-[32px] shrink-0 touch-none items-center rounded-[7px] transition-colors",
                    active ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg",
                    isDragging && "bg-raised/95 opacity-85 shadow-card ring-1 ring-info/60",
                  )}
                >
                  {active && (
                    <span aria-hidden className="pointer-events-none absolute top-1.5 bottom-1.5 left-1 w-[2px] rounded-full bg-info" />
                  )}
                  <button
                    type="button"
                    aria-current={active ? "page" : undefined}
                    title={`${title}\nHold & drag to move · Right-click for options`}
                    onClick={() => selectChat(thread)}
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
                    {ctrlBadge ? (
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
                            state.closeChatTab(thread.id);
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
                onPointerDown={startRowPointerReorder(key, idx)}
                className={cx(
                  "group relative flex h-[32px] shrink-0 touch-none items-center rounded-[7px] transition-colors",
                  state.section === "agents" && state.chatDraft ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg",
                  isDragging && "bg-raised/95 opacity-85 shadow-card ring-1 ring-info/60",
                )}
              >
                {state.section === "agents" && state.chatDraft && (
                  <span aria-hidden className="pointer-events-none absolute top-1.5 bottom-1.5 left-1 w-[2px] rounded-full bg-info" />
                )}
                <button
                  type="button"
                  onClick={() => {
                    if (consumeSuppressedClick()) return;
                    state.startNewChat();
                    onSelectItem?.();
                  }}
                  className="flex h-full min-w-0 flex-1 items-center gap-2 pr-1 pl-3 text-left"
                >
                  <MessageSquare size={13} className="shrink-0 text-info" />
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium italic">New chat</span>
                </button>
                <div className="flex shrink-0 items-center gap-1 pr-1.5">
                  {ctrlBadge ? (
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
          && pointerDrag.insertIndex === visibleRows.length
          && pointerDrag.fromIndex !== visibleRows.length - 1
          && dropIndicator}
      </div>
    </section>

    {syncSlot}

    {/* Anchored Chat history footer */}
    <button
      type="button"
      data-no-drag
      data-chat-history-trigger
      onClick={() => {
        onSelectItem?.();
        state.toggleChatHistory();
      }}
      className="no-drag flex h-[44px] w-full shrink-0 items-center justify-between border-t border-line px-3 text-left transition-colors hover:bg-hover"
    >
      <span className="flex items-center gap-2 text-xs font-medium text-fg-2">
        <Clock size={13} className="text-fg-3" />
        <span>Chat history</span>
      </span>
      {totalHistoryChats > 0 && (
        <span className="tnum font-mono text-[11px] text-fg-3">{totalHistoryChats}</span>
      )}
    </button>

    {tabMenu.menu}

    {/* Standalone chat right-click context menu (freeze-framed over live native WebViews) */}
    {chatCtx && (
      <div
        ref={chatCtxRef}
        role="menu"
        data-chat-context-menu
        aria-label={`${chatCtx.title} options`}
        style={{ left: chatCtx.left, top: chatCtx.top }}
        className="no-drag fixed z-[70] flex w-[200px] flex-col gap-0.5 rounded-lg border border-line-2 bg-raised p-1 text-xs shadow-pop animate-fade-in"
      >
        <button
          type="button"
          role="menuitem"
          data-chat-menu-top
          onClick={() => {
            const id = chatCtx.thread.id;
            setChatCtx(null);
            state.moveSidebarWorkToTop(`chat:${id}`);
          }}
          className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 hover:bg-hover hover:text-fg"
        >
          <ArrowUpToLine size={12} /> Move to top
        </button>
        {chatCtx.thread.unreadCount > 0 && (
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const id = chatCtx.thread.id;
              setChatCtx(null);
              void markThreadRead(id).catch((err: unknown) => state.notify(errorText(err)));
            }}
            className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 hover:bg-hover hover:text-fg"
          >
            <Check size={12} /> Mark as read
          </button>
        )}
        {chatCtx.thread.status !== "archived"
          && chatCtx.thread.kind !== "role_main"
          && !isCanonicalProjectThread(chatCtx.thread) && (
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const id = chatCtx.thread.id;
              setChatCtx(null);
              void state.bulkUpdateThreads([id], "archive").catch((err) => state.notify(errorText(err)));
            }}
            className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 hover:bg-hover hover:text-fg"
          >
            <Archive size={12} /> Archive chat
          </button>
        )}
        <button
          type="button"
          role="menuitem"
          onClick={() => {
            const id = chatCtx.thread.id;
            setChatCtx(null);
            state.closeChatTab(id);
          }}
          className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 hover:bg-hover hover:text-fg"
        >
          <X size={12} /> Remove from sidebar
        </button>
      </div>
    )}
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
