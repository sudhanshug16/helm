import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown, ChevronRight, Clock, Globe, MessageSquare, PanelLeft, PanelLeftClose, Pin, Plus, SquareKanban, X,
} from "lucide-react";
import { isTerminalRunStatus, type PodBrowserTab, type Thread } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { isWaiting, threadWaiting } from "../lib/attention";
import { attachedKeyForTab } from "../lib/attached-chats";
import { focusAddressBar, urlHost } from "../lib/browser";
import { chatLabel, earliestOwnerMessage } from "../lib/chat-list";
import { desktopPlatform } from "../lib/desktop-bridge";
import { useIsDeveloperMode } from "../lib/dev-mode";
import { resolvePlaceSlots } from "../lib/places";
import { liveT3ThreadIds, waitingT3ThreadIds } from "../lib/t3-watches";
import { resolveSidebarWorkItems, type SidebarWorkItem } from "../lib/work-sidebar";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { useBrowserTabMenu } from "./BrowserTabMenu";
import { cx, Spinner } from "./ui";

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

/** Shared body used by both the persistent left sidebar and the floating `Tabs & chats` overlay drawer. */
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
    toggleAttachedPane: s.toggleAttachedPane,
    setAttachedPaneOpen: s.setAttachedPaneOpen,
    toggleChatHistory: s.toggleChatHistory,
    notify: s.notify,
  })));

  const [tabsCollapsed, setTabsCollapsed] = useState(false);
  const [chatsCollapsed, setChatsCollapsed] = useState(false);
  const tabMenu = useBrowserTabMenu();
  const mac = isMacKeys();

  const pinnedProjectIds = useMemo(() => {
    const slots = resolvePlaceSlots(state.pinnedPlaces, state.webApps, state.projects, state.sidebarOrder);
    return new Set(slots.filter((k): k is `project:${string}` => !!k && k.startsWith("project:")).map((k) => k.slice(8)));
  }, [state.pinnedPlaces, state.webApps, state.projects, state.sidebarOrder]);

  const { tabs, chats, hasDraft, visibleRows } = useMemo(() => resolveSidebarWorkItems({
    browserTabs: state.browserTabs,
    webApps: state.webApps,
    threads: state.threads,
    openChatTabs: state.openChatTabs,
    threadId: state.threadId,
    chatDraft: state.chatDraft,
    runs: state.runs,
    secretRequests: state.secretRequests,
    attachedChats: state.attachedChats,
    pinnedProjectIds,
  }, { tabsCollapsed, chatsCollapsed }), [
    state.browserTabs, state.webApps, state.threads, state.openChatTabs, state.threadId, state.chatDraft,
    state.runs, state.secretRequests, state.attachedChats, pinnedProjectIds, tabsCollapsed, chatsCollapsed,
  ]);

  const rowIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    visibleRows.forEach((item: SidebarWorkItem, idx: number) => {
      if (item.kind === "tab") map.set(`tab:${item.tab.tabId}`, idx);
      else if (item.kind === "chat") map.set(`chat:${item.thread.id}`, idx);
      else map.set("draft", idx);
    });
    return map;
  }, [visibleRows]);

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

  const handleNewTab = () => {
    onSelectItem?.();
    void state.openBrowserTab({ activate: true }).then((opened) => {
      useHelmStore.getState().openBrowser(opened.tabId);
      requestAnimationFrame(() => focusAddressBar());
    }, (err) => state.notify(errorText(err)));
  };

  const handleNewChat = () => {
    onSelectItem?.();
    state.startNewChat();
  };

  const selectTab = (tab: PodBrowserTab) => {
    state.openBrowser(tab.tabId);
    void state.updateBrowserTab({ tabId: tab.tabId, active: true }).catch(() => {});
    onSelectItem?.();
  };

  const selectChat = (thread: Thread) => {
    state.openThread(thread.id, undefined, { forceStandalone: true });
    onSelectItem?.();
  };

  const pending = { secretRequests: state.secretRequests };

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

    {/* Section 1: Tabs */}
    <section
      aria-label="Tabs"
      data-sidebar-tabs-section
      className={cx("flex min-h-0 flex-col px-2 py-2", tabsCollapsed ? "shrink-0" : "flex-1")}
    >
      <div className="flex h-[28px] shrink-0 items-center justify-between px-1.5">
        <button
          type="button"
          onClick={() => setTabsCollapsed((v) => !v)}
          className="flex items-center gap-1.5 text-xs font-semibold text-fg-2 transition-colors hover:text-fg"
        >
          {tabsCollapsed ? <ChevronRight size={11} className="text-fg-3" /> : <ChevronDown size={11} className="text-fg-3" />}
          <span>Tabs</span>
          <span className="tnum font-mono text-[11px] font-normal text-fg-3">{tabs.length}</span>
        </button>
        <button
          type="button"
          data-sidebar-new-tab
          onClick={handleNewTab}
          title={`New tab (${mac ? "⌘T" : "Ctrl+T"})`}
          aria-label="New tab"
          className="icon-btn size-[22px] text-fg-3 hover:text-fg"
        >
          <Plus size={12} />
        </button>
      </div>

      {!tabsCollapsed && (
        <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto pt-0.5">
          {tabs.length === 0 ? (
            <button
              type="button"
              onClick={handleNewTab}
              className="flex h-[32px] items-center gap-2 rounded-[7px] px-3 text-left text-xs text-fg-3 transition-colors hover:bg-hover hover:text-fg-2"
            >
              <Plus size={12} className="shrink-0" />
              <span>Open a browser tab</span>
              <span className="ml-auto font-mono text-[10px]">{mac ? "⌘T" : "Ctrl+T"}</span>
            </button>
          ) : (
            tabs.map((tab) => {
              const active = state.section === "browser" && state.activeBrowserTabId === tab.tabId;
              const attached = state.attachedChats[attachedKeyForTab(tab.tabId)];
              const attachedWorking = attached ? liveRunsByThread.has(attached.threadId) : false;
              const attachedWaiting = attached
                ? isWaiting(threadWaiting(pending, { id: attached.threadId }))
                : false;
              const rowIdx = rowIndexMap.get(`tab:${tab.tabId}`) ?? -1;
              const ctrlBadge = state.ctrlModHeld ? sidebarKeycap(rowIdx, mac) : undefined;
              const label = tab.title?.trim() || urlHost(tab.url) || "New tab";
              return <div
                key={tab.tabId}
                data-sidebar-tab-row={tab.tabId}
                className={cx(
                  "group relative flex h-[32px] shrink-0 items-center rounded-[7px] transition-colors",
                  active ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg",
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
                  title={`${label}\n${tab.url}`}
                  onClick={() => selectTab(tab)}
                  className="flex h-full min-w-0 flex-1 items-center gap-2 pr-1 pl-3.5 text-left"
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
                        data-tab-close={tab.tabId}
                        title={`Close tab (${mac ? "⌘W" : "Ctrl+W"})`}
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
              </div>;
            })
          )}
        </div>
      )}
    </section>

    <div className="h-px w-full shrink-0 bg-line" />

    {/* Section 2: Chats */}
    <section
      aria-label="Chats"
      data-sidebar-chats-section
      className={cx("flex min-h-0 flex-col px-2 py-2", chatsCollapsed ? "shrink-0" : "flex-1")}
    >
      <div className="flex h-[28px] shrink-0 items-center justify-between px-1.5">
        <button
          type="button"
          onClick={() => setChatsCollapsed((v) => !v)}
          className="flex items-center gap-1.5 text-xs font-semibold text-fg-2 transition-colors hover:text-fg"
        >
          {chatsCollapsed ? <ChevronRight size={11} className="text-fg-3" /> : <ChevronDown size={11} className="text-fg-3" />}
          <span>Chats</span>
          <span className="tnum font-mono text-[11px] font-normal text-fg-3">{chats.length}</span>
        </button>
        <button
          type="button"
          data-sidebar-new-chat
          onClick={handleNewChat}
          title={`New chat (${mac ? "⌘N" : "Ctrl+N"})`}
          aria-label="New chat"
          className="icon-btn size-[22px] text-fg-3 hover:text-fg"
        >
          <Plus size={12} />
        </button>
      </div>

      {!chatsCollapsed && (
        <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto pt-0.5">
          {chats.map((chat) => {
            const active = state.section === "agents" && !state.chatDraft && state.threadId === chat.id;
            const firstMsg = earliestOwnerMessage(state.messages[chat.id]);
            const { title } = chatLabel(chat, firstMsg);
            const waiting = isWaiting(threadWaiting(pending, chat)) || t3Waiting.has(chat.id);
            const working = liveRunsByThread.has(chat.id) || t3Live.has(chat.id);
            const unread = chat.unreadCount > 0 && !active;
            const rowIdx = rowIndexMap.get(`chat:${chat.id}`) ?? -1;
            const ctrlBadge = state.ctrlModHeld ? sidebarKeycap(rowIdx, mac) : undefined;
            const Icon = chat.taskId ? SquareKanban : MessageSquare;

            return <div
              key={chat.id}
              data-sidebar-chat-row={chat.id}
              className={cx(
                "group relative flex h-[32px] shrink-0 items-center rounded-[7px] transition-colors",
                active ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg",
              )}
            >
              {active && (
                <span aria-hidden className="pointer-events-none absolute top-1.5 bottom-1.5 left-1 w-[2px] rounded-full bg-info" />
              )}
              <button
                type="button"
                aria-current={active ? "page" : undefined}
                title={title}
                onClick={() => selectChat(chat)}
                className="flex h-full min-w-0 flex-1 items-center gap-2 pr-1 pl-3.5 text-left"
              >
                <span className="inline-flex size-4 shrink-0 items-center justify-center">
                  <Icon size={13} strokeWidth={1.7} className={active ? "text-fg-2" : "text-fg-3"} />
                </span>
                <span className={cx("min-w-0 flex-1 truncate text-[13px]", active || working || waiting || unread ? "font-medium text-fg" : "font-normal")}>
                  {title}
                </span>
              </button>

              <div className="flex shrink-0 items-center gap-1 pr-2">
                {ctrlBadge ? (
                  <span
                    data-sidebar-ctrl-badge={ctrlBadge}
                    className="inline-flex h-[17px] items-center rounded-[4px] border border-line-2 bg-raised px-1 font-mono text-[10px] leading-none tabular-nums text-fg animate-fade-in"
                  >
                    {ctrlBadge}
                  </span>
                ) : (
                  <>
                    {waiting ? (
                      <span className="inline-flex items-center gap-1 text-[11px] text-warn group-hover:hidden">
                        <span className="size-1.5 rounded-full bg-warn" />
                        <span>waiting</span>
                      </span>
                    ) : working ? (
                      <span className="inline-flex items-center gap-1 text-[11px] text-info group-hover:hidden">
                        <span className="size-1.5 rounded-full bg-info animate-pulse" />
                        <span>working</span>
                      </span>
                    ) : unread ? (
                      <span className="size-1.5 rounded-full bg-info group-hover:hidden" aria-label="Unread" />
                    ) : null}
                    <button
                      type="button"
                      data-chat-close={chat.id}
                      title="Remove from active list (stays in Chat history)"
                      aria-label={`Remove ${title} from active chats`}
                      onClick={(e) => {
                        e.stopPropagation();
                        state.closeChatTab(chat.id);
                      }}
                      className="icon-btn hidden size-5 shrink-0 text-fg-3 group-hover:inline-flex hover:text-fg"
                    >
                      <X size={11} />
                    </button>
                  </>
                )}
              </div>
            </div>;
          })}

          {hasDraft && (() => {
            const active = state.section === "agents" && state.chatDraft;
            const rowIdx = rowIndexMap.get("draft") ?? -1;
            const ctrlBadge = state.ctrlModHeld ? sidebarKeycap(rowIdx, mac) : undefined;
            return <div
              data-sidebar-chat-draft
              className={cx(
                "group relative flex h-[32px] shrink-0 items-center rounded-[7px] transition-colors",
                active ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg",
              )}
            >
              {active && <span aria-hidden className="pointer-events-none absolute top-1.5 bottom-1.5 left-1 w-[2px] rounded-full bg-info" />}
              <button
                type="button"
                aria-current={active ? "page" : undefined}
                onClick={handleNewChat}
                className="flex h-full min-w-0 flex-1 items-center gap-2 pr-1 pl-3.5 text-left"
              >
                <span className="inline-flex size-4 shrink-0 items-center justify-center">
                  <Plus size={13} className="text-info" />
                </span>
                <span className="min-w-0 flex-1 truncate text-[13px] font-medium">New chat</span>
              </button>
              <div className="flex shrink-0 items-center pr-2">
                {ctrlBadge ? (
                  <span className="inline-flex h-[17px] items-center rounded-[4px] border border-line-2 bg-raised px-1 font-mono text-[10px] leading-none tabular-nums text-fg">
                    {ctrlBadge}
                  </span>
                ) : (
                  <button
                    type="button"
                    aria-label="Close draft chat"
                    onClick={(e) => { e.stopPropagation(); state.closeChatDraft(); }}
                    className="icon-btn hidden size-5 shrink-0 text-fg-3 group-hover:inline-flex hover:text-fg"
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
            </div>;
          })()}

          {chats.length === 0 && !hasDraft && (
            <button
              type="button"
              onClick={handleNewChat}
              className="flex h-[32px] items-center gap-2 rounded-[7px] px-3 text-left text-xs text-fg-3 transition-colors hover:bg-hover hover:text-fg-2"
            >
              <Plus size={12} className="shrink-0" />
              <span>Start a new chat</span>
              <span className="ml-auto font-mono text-[10px]">{mac ? "⌘N" : "Ctrl+N"}</span>
            </button>
          )}
        </div>
      )}
    </section>

    {syncSlot}

    {/* Anchored Footer: Chat history */}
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
      <span className="flex items-center gap-2 text-[13px] font-medium text-fg-2">
        <Clock size={14} className="shrink-0 text-fg-3" />
        <span>Chat history</span>
      </span>
      <span className="flex items-center gap-1.5 text-fg-3">
        <span className="tnum font-mono text-[11px]">{totalHistoryChats}</span>
        <ChevronRight size={12} />
      </span>
    </button>

    {tabMenu.menu}
  </>;
}

/** Floating `Tabs & chats` drawer anchored below the toolbar trigger when the persistent sidebar is hidden. */
export function TabsChatsDrawer({ onKeepOpen }: { onKeepOpen: () => void }) {
  const { open, setOpen } = useHelmStore(useShallow((s) => ({
    open: s.sidebarDrawerOpen,
    setOpen: s.setSidebarDrawerOpen,
  })));
  const drawerRef = useRef<HTMLDivElement>(null);

  const close = useCallback(() => setOpen(false), [setOpen]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (drawerRef.current?.contains(target) || target?.closest("[data-tabs-chats-trigger]") || target?.closest("[role='menu']")) return;
      close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, close]);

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
        close();
        onKeepOpen();
      }}
      onSelectItem={close}
    />
  </div>;
}
