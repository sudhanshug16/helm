import type { ReactNode, RefObject } from "react";
import { Activity, ChevronDown, Inbox, Plus, Sparkles, X } from "lucide-react";
import type { Thread, ThreadId } from "@helm/protocol";
import { useIsDeveloperMode } from "../lib/dev-mode";
import { modKey } from "../lib/presentation";
import { useHelmStore } from "../store/useHelmStore";
import { ProjectDot } from "./ProjectPicker";
import { ScopeBadge } from "./SidebarNav";
import { cx, Spinner } from "./ui";

export interface ChatTabBarProps {
  /** Working threads shown as horizontal tabs. */
  tabs: readonly Thread[];
  /** Currently active thread id (undefined when drafting a new chat). */
  activeThreadId?: ThreadId;
  /** Whether a blank `+ New chat` draft tab is open and active. */
  draft: boolean;
  /** Total active non-handoff chats (shown on the All chats button). */
  totalChats: number;
  /** Total unread active non-handoff chats (drives the unread dot on All chats). */
  unreadCount: number;
  /** Whether the anchored AllChatsPopover is currently open. */
  allChatsOpen: boolean;
  onToggleAllChats: () => void;
  /** Ref attached to the All chats trigger button for outside-click exclusion. */
  allChatsTriggerRef?: RefObject<HTMLButtonElement | null>;
  /** Anchored AllChatsPopover rendered directly below the All chats button when open. */
  popover?: ReactNode;
  /** Display title for a thread tab. */
  titleOf: (thread: Thread) => string;
  /** Thread ids with an active Helm run. */
  liveThreadIds: ReadonlySet<string>;
  /** Thread ids with a live T3 Code watch. */
  t3LiveThreadIds: ReadonlySet<string>;
  /** Thread ids waiting on owner input (secret request or T3 waiting for input). */
  waitingThreadIds: ReadonlySet<string>;
  onSelectTab: (threadId: ThreadId) => void;
  onCloseTab: (threadId: ThreadId) => void;
  onSelectDraft?: () => void;
  onCloseDraft?: () => void;
  onNewChat: () => void;
  /** Dedicated right-side Session drawer state. */
  showSession: boolean;
  onToggleSession: () => void;
  liveSessionCount: number;
  /** Show `⌘1`…`⌘9` keycaps directly on open horizontal tabs when locked onto Chat with ⌘ / Ctrl held. */
  showShortcutBadges?: boolean;
  /** Optional accent color resolver for project chat tabs (falls back to store projects). */
  projectColorOf?: (thread: Thread) => string | undefined;
}

/**
 * Horizontal Chrome-style working tab bar at the top of Chat:
 * - Left: `All chats` trigger button with total count + unread indicator + anchored popover
 * - Center: scrollable working chat tabs (live spinner / T3 cyan / waiting amber / unread dot, close `×`, middle-click close) + `+` new chat
 * - Right: `Session` drawer toggle with pulsing emerald indicator + live count when background runs are active
 */
export function ChatTabBar({
  tabs,
  activeThreadId,
  draft,
  totalChats,
  unreadCount,
  allChatsOpen,
  onToggleAllChats,
  allChatsTriggerRef,
  popover,
  titleOf,
  liveThreadIds,
  t3LiveThreadIds,
  waitingThreadIds,
  onSelectTab,
  onCloseTab,
  onSelectDraft,
  onCloseDraft,
  onNewChat,
  showSession,
  onToggleSession,
  liveSessionCount,
  showShortcutBadges = false,
  projectColorOf,
}: ChatTabBarProps) {
  const developerMode = useIsDeveloperMode();
  const projects = useHelmStore((state) => state.projects);
  return (
    <div
      data-drag-region
      data-chat-tab-bar
      className="relative flex h-[40px] shrink-0 items-center gap-1 border-b border-line bg-rail pl-2 pr-[calc(0.5rem+var(--wc-pad,0px))]"
    >
      <div className="relative shrink-0">
        <button
          ref={allChatsTriggerRef}
          type="button"
          data-no-drag
          data-all-chats-trigger
          aria-expanded={allChatsOpen}
          title="Browse, search, and manage all chats"
          onClick={onToggleAllChats}
          className={cx(
            "no-drag flex h-[28px] shrink-0 items-center gap-1.5 rounded-md border px-2 text-xs font-medium transition-colors duration-100",
            allChatsOpen
              ? "border-line-2 bg-active text-fg"
              : "border-line bg-surface text-fg-2 hover:border-line-2 hover:bg-hover hover:text-fg",
          )}
        >
          <Inbox size={12} className="shrink-0 text-fg-3" />
          <span>All chats</span>
          {totalChats > 0 && <span data-all-chats-count className="tnum text-2xs text-fg-3">{totalChats}</span>}
          {unreadCount > 0 && (
            <span
              data-all-chats-unread
              role="img"
              aria-label={`${unreadCount} unread ${unreadCount === 1 ? "chat" : "chats"}`}
              className="size-1.5 shrink-0 rounded-full bg-info"
            />
          )}
          <ChevronDown size={12} className={cx("shrink-0 text-fg-3 transition-transform duration-150", allChatsOpen && "rotate-180")} />
        </button>
        {allChatsOpen && popover}
      </div>

      <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-line" />

      <div
        role="tablist"
        aria-label="Open chats"
        className="flex min-w-0 shrink items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {tabs.map((thread, tabIndex) => {
          const active = !draft && thread.id === activeThreadId;
          const title = titleOf(thread);
          const live = liveThreadIds.has(thread.id);
          const t3Live = developerMode && t3LiveThreadIds.has(thread.id);
          const waiting = waitingThreadIds.has(thread.id);
          const unread = thread.unreadCount > 0;
          const projectColor = projectColorOf?.(thread)
            ?? (thread.projectId ? projects.find((project) => project.id === thread.projectId)?.color : undefined);
          return (
            <div
              key={thread.id}
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              data-chat-tab={thread.id}
              data-waiting={waiting || undefined}
              data-no-drag
              title={title}
              onClick={() => onSelectTab(thread.id)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onSelectTab(thread.id);
                }
              }}
              onMouseDown={(event) => {
                if (event.button === 1) event.preventDefault();
              }}
              onAuxClick={(event) => {
                if (event.button === 1) {
                  event.preventDefault();
                  onCloseTab(thread.id);
                }
              }}
              className={cx(
                "no-drag group/tab relative flex h-[30px] w-[180px] min-w-[96px] shrink cursor-default items-center gap-1.5 rounded-md pr-1 pl-2 text-xs transition-colors duration-100",
                active
                  ? "bg-active font-medium text-fg shadow-[0_1px_0_rgb(255_255_255/0.03)_inset]"
                  : "text-fg-3 hover:bg-hover hover:text-fg-2",
              )}
            >
              {live ? (
                <Spinner size={12} className="shrink-0" />
              ) : t3Live ? (
                <span data-chat-tab-t3 role="img" aria-label="Running in T3 Code" title="Running in T3 Code" className="size-1.5 shrink-0 rounded-full bg-info animate-pulse" />
              ) : waiting ? (
                <span data-chat-tab-waiting role="img" aria-label="Needs input" title="Needs input" className="size-1.5 shrink-0 rounded-full bg-warn" />
              ) : unread ? (
                <span data-chat-tab-unread role="img" aria-label="Unread" title="Unread" className="size-1.5 shrink-0 rounded-full bg-info" />
              ) : projectColor ? (
                <ProjectDot color={projectColor} size={7} />
              ) : null}
              <span className="min-w-0 flex-1 truncate">{title}</span>
              {live && t3Live && (
                <span data-chat-tab-t3 role="img" aria-label="Running in T3 Code" title="Running in T3 Code" className="size-1.5 shrink-0 rounded-full bg-info" />
              )}
              {live && waiting && (
                <span data-chat-tab-waiting role="img" aria-label="Needs input" title="Needs input" className="size-1.5 shrink-0 rounded-full bg-warn" />
              )}
              {showShortcutBadges ? (
                <ScopeBadge index={tabIndex} />
              ) : (
                <button
                  type="button"
                  className={cx("no-drag icon-btn size-5 shrink-0", active ? "opacity-100" : "opacity-0 group-hover/tab:opacity-100 focus-visible:opacity-100")}
                  title="Close tab"
                  aria-label="Close tab"
                  onClick={(event) => {
                    event.stopPropagation();
                    onCloseTab(thread.id);
                  }}
                >
                  <X size={11} />
                </button>
              )}
            </div>
          );
        })}

        {draft && (
          <div
            role="tab"
            aria-selected={true}
            tabIndex={0}
            data-chat-tab="draft"
            data-no-drag
            title="New chat"
            onClick={() => onSelectDraft?.()}
            onMouseDown={(event) => {
              if (event.button === 1) event.preventDefault();
            }}
            onAuxClick={(event) => {
              if (event.button === 1) {
                event.preventDefault();
                onCloseDraft?.();
              }
            }}
            className="no-drag group/tab relative flex h-[30px] w-[150px] min-w-[96px] shrink-0 cursor-default items-center gap-1.5 rounded-md bg-active pr-1 pl-2 text-xs font-medium text-fg shadow-[0_1px_0_rgb(255_255_255/0.03)_inset]"
          >
            <Sparkles size={11} className="shrink-0 text-info" />
            <span className="min-w-0 flex-1 truncate">New chat</span>
            {showShortcutBadges ? (
              <ScopeBadge index={tabs.length} />
            ) : onCloseDraft && (
              <button
                type="button"
                className="no-drag icon-btn size-5 shrink-0 opacity-100"
                title="Close tab"
                aria-label="Close tab"
                onClick={(event) => {
                  event.stopPropagation();
                  onCloseDraft();
                }}
              >
                <X size={11} />
              </button>
            )}
          </div>
        )}
      </div>

      <button
        type="button"
        data-no-drag
        data-new-chat
        aria-label="New chat"
        title={`New chat (${modKey}T)`}
        onClick={onNewChat}
        className="no-drag icon-btn size-7 shrink-0"
      >
        <Plus size={14} />
      </button>

      <div data-drag-region className="h-full min-w-4 flex-1" />

      <button
        type="button"
        data-no-drag
        data-session-toggle
        aria-expanded={showSession}
        aria-label={liveSessionCount > 0 ? `Session (${liveSessionCount} live)` : "Session"}
        title={showSession ? "Hide live session drawer" : "Show live session drawer"}
        onClick={onToggleSession}
        className={cx(
          "no-drag flex h-[28px] shrink-0 items-center gap-1.5 rounded-md border px-2 text-xs font-medium transition-colors duration-100",
          showSession
            ? "border-line-2 bg-active text-fg"
            : "border-transparent text-fg-2 hover:bg-hover hover:text-fg",
        )}
      >
        {liveSessionCount > 0 ? (
          <span data-session-live-dot aria-hidden className="size-1.5 shrink-0 rounded-full bg-ok animate-pulse-dot" />
        ) : (
          <Activity size={12} className="shrink-0 text-fg-3" />
        )}
        <span>Session</span>
        {liveSessionCount > 0 && (
          <span data-session-live-count className="tnum rounded-full bg-ok/15 px-1.5 text-2xs font-semibold text-ok">
            {liveSessionCount}
          </span>
        )}
      </button>
    </div>
  );
}
