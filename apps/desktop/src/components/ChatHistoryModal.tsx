import { useEffect, useMemo, useRef, useState } from "react";
import { Archive, ArchiveRestore, Clock, Globe, MessageSquare, RotateCcw, Search, SquareKanban, Trash2, X } from "lucide-react";
import type { Thread, ThreadId, ThreadSearchHit } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { isWaiting, threadWaiting } from "../lib/attention";
import { findAttachedRecordForThread } from "../lib/attached-chats";
import { urlHost } from "../lib/browser";
import type { ClosedTabEntry } from "../lib/browser-features";
import { chatLabel, earliestOwnerMessage } from "../lib/chat-list";
import { shortTime } from "../lib/presentation";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { cx, Segmented, useOverlayModal } from "./ui";

type HistoryFilter = "all" | "tabs" | "chats" | "archived";

type HistoryEntry =
  | { kind: "tab"; id: string; timestamp: string; tab: ClosedTabEntry }
  | { kind: "chat"; id: string; timestamp: string; thread: Thread };

function dateBucket(iso: string, now: number): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "Older";
  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);
  const diffDays = Math.floor((todayStart.getTime() - ts) / 86_400_000);
  if (ts >= todayStart.getTime()) return "Today";
  if (diffDays < 1) return "Yesterday";
  if (diffDays < 7) return "Previous 7 days";
  return "Older";
}

function ClosedTabIcon({ tab }: { tab: ClosedTabEntry }) {
  if (tab.favIconUrl && /^(https?:|data:image\/(png|x-icon|vnd\.microsoft\.icon|jpeg|gif|webp);)/.test(tab.favIconUrl)) {
    return <img src={tab.favIconUrl} alt="" width={13} height={13} draggable={false} className="shrink-0 rounded-[3px]" />;
  }
  return <Globe size={13} className="shrink-0 text-fg-3" />;
}

/**
 * Unified searchable History overlay opened from `History` at the bottom of the left sidebar.
 * Holds both closed / auto-tidied Browser tabs (the Tab Wrangler corral) and all Chats (active,
 * tidied from sidebar, and archived / shipped task chats) — with 1-click restore and revive.
 */
export function ChatHistoryModal() {
  const state = useHelmStore(useShallow((s) => ({
    open: s.chatHistoryOpen,
    setOpen: s.setChatHistoryOpen,
    threads: s.threads,
    tasks: s.tasks,
    shippedTasks: s.history.shipped,
    archivedTasks: s.history.archived,
    messages: s.messages,
    secretRequests: s.secretRequests,
    attachedChats: s.attachedChats,
    browserClosedTabs: s.browserClosedTabs,
    threadId: s.threadId,
    call: s.call,
    openThread: s.openThread,
    bulkUpdateThreads: s.bulkUpdateThreads,
    unarchiveThread: s.unarchiveThread,
    restoreClosedTab: s.restoreClosedTab,
    removeClosedTab: s.removeClosedTab,
    clearClosedTabs: s.clearClosedTabs,
    notify: s.notify,
  })));

  useOverlayModal(state.open);

  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<HistoryFilter>("all");
  const [hits, setHits] = useState<{ query: string; items: ThreadSearchHit[]; failed?: boolean }>();
  const [limit, setLimit] = useState(60);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!state.open) {
      setQuery("");
      setHits(undefined);
      setLimit(60);
      return;
    }
    requestAnimationFrame(() => inputRef.current?.focus());
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        state.setOpen(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [state.open, state.setOpen]);

  const trimmed = query.trim();
  useEffect(() => {
    if (!state.open || !trimmed || filter === "tabs") {
      setHits(undefined);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void state.call("threads.search", { query: trimmed, limit: 40 }).then(
        ({ items }) => { if (!cancelled) setHits({ query: trimmed, items }); },
        () => { if (!cancelled) setHits({ query: trimmed, items: [], failed: true }); },
      );
    }, 150);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [state.open, trimmed, filter, state.call]);

  const taskById = useMemo(() => {
    const map = new Map<string, (typeof state.tasks)[number]>();
    for (const list of [state.tasks, state.shippedTasks ?? [], state.archivedTasks ?? []]) {
      for (const t of list) map.set(t.id, t);
    }
    return map;
  }, [state.tasks, state.shippedTasks, state.archivedTasks]);

  const allChats = useMemo(
    () => state.threads.filter((t) => !t.handoff && t.kind !== "system_internal"),
    [state.threads],
  );
  const closedTabs = state.browserClosedTabs;
  const archivedTotal = useMemo(() => allChats.filter((t) => t.status === "archived").length, [allChats]);

  const entries = useMemo<HistoryEntry[]>(() => {
    const q = trimmed.toLowerCase();
    const hitIds = new Set((hits?.query === trimmed ? hits.items : []).map((h) => h.threadId));
    const out: HistoryEntry[] = [];

    if (filter === "all" || filter === "tabs") {
      for (const tab of closedTabs) {
        if (q && !tab.title.toLowerCase().includes(q) && !tab.url.toLowerCase().includes(q)) continue;
        out.push({ kind: "tab", id: `tab:${tab.id}`, timestamp: tab.closedAt, tab });
      }
    }

    if (filter !== "tabs") {
      for (const t of allChats) {
        if (filter === "archived" && t.status !== "archived") continue;
        if (filter === "chats" && t.status === "archived") continue;
        if (filter === "all" && !q && t.status === "archived") continue;
        if (q) {
          const first = earliestOwnerMessage(state.messages[t.id]);
          const linkedTask = t.taskId ? taskById.get(t.taskId) : undefined;
          const { title } = chatLabel(t, first, linkedTask);
          const attached = findAttachedRecordForThread(state.attachedChats, t.id);
          const matched = hitIds.has(t.id)
            || title.toLowerCase().includes(q)
            || (linkedTask?.key.toLowerCase().includes(q) ?? false)
            || (linkedTask?.title.toLowerCase().includes(q) ?? false)
            || (attached?.sourceTitle?.toLowerCase().includes(q) ?? false)
            || (attached?.sourceUrl?.toLowerCase().includes(q) ?? false);
          if (!matched) continue;
        }
        out.push({ kind: "chat", id: `chat:${t.id}`, timestamp: t.updatedAt, thread: t });
      }
    }

    out.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    return out;
  }, [allChats, closedTabs, filter, trimmed, hits, state.messages, state.attachedChats, taskById]);

  const groups = useMemo(() => {
    const now = Date.now();
    const map = new Map<string, HistoryEntry[]>();
    const pending = { secretRequests: state.secretRequests };
    for (const entry of entries.slice(0, limit)) {
      const waiting = entry.kind === "chat" && entry.thread.status !== "archived" && isWaiting(threadWaiting(pending, entry.thread));
      const key = waiting ? "Needs you" : dateBucket(entry.timestamp, now);
      const bucket = map.get(key) ?? [];
      bucket.push(entry);
      map.set(key, bucket);
    }
    return map;
  }, [entries, limit, state.secretRequests]);

  if (!state.open) return null;

  const selectThread = (id: ThreadId) => {
    state.setOpen(false);
    state.openThread(id, undefined, { forceStandalone: true });
  };

  const reviveThread = (thread: Thread) => {
    state.setOpen(false);
    void state.unarchiveThread(thread.id)
      .then(() => {
        state.openThread(thread.id, undefined, { forceStandalone: true });
        state.notify("Restored chat");
      })
      .catch((err) => state.notify(errorText(err)));
  };

  const restoreTab = (tab: ClosedTabEntry) => {
    state.setOpen(false);
    void state.restoreClosedTab(tab.id).catch((err) => state.notify(errorText(err)));
  };

  const toggleArchive = (thread: Thread) => {
    if (thread.status === "archived") {
      reviveThread(thread);
      return;
    }
    void state.bulkUpdateThreads([thread.id], "archive").catch((err) => state.notify(errorText(err)));
  };

  const activateFirst = () => {
    const first = entries[0];
    if (!first) return;
    if (first.kind === "tab") restoreTab(first.tab);
    else selectThread(first.thread.id);
  };

  return <div
    role="dialog"
    aria-modal="true"
    aria-label="History"
    data-chat-history-modal
    onMouseDown={(e) => { if (e.target === e.currentTarget) state.setOpen(false); }}
    className="no-drag fixed inset-0 z-[70] flex items-start justify-center bg-black/55 pt-[76px] px-4 backdrop-blur-[2px] animate-fade-in"
  >
    <div className="flex max-h-[min(680px,calc(100vh-110px))] w-full max-w-[580px] flex-col overflow-hidden rounded-xl border border-line-2 bg-raised shadow-pop animate-pop-in">
      {/* Header */}
      <div className="flex h-[46px] shrink-0 items-center justify-between border-b border-line px-4">
        <div className="flex items-center gap-2">
          <Clock size={14} className="text-fg-3" />
          <h2 className="text-sm font-semibold text-fg">History</h2>
          <span className="tnum font-mono text-xs text-fg-3">{allChats.length + closedTabs.length}</span>
        </div>
        <button type="button" onClick={() => state.setOpen(false)} aria-label="Close history" className="icon-btn size-6 text-fg-3 hover:text-fg">
          <X size={14} />
        </button>
      </div>

      {/* Search + Filters */}
      <div className="flex shrink-0 flex-col gap-2.5 border-b border-line px-4 py-3">
        <div className="relative">
          <Search size={14} className="pointer-events-none absolute top-2 left-2.5 text-fg-3" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search closed tabs, chats, and messages…"
            aria-label="Search tabs and chats"
            onKeyDown={(e) => {
              if (e.key === "Enter") activateFirst();
            }}
            className="field h-[32px] w-full pr-7 pl-8 text-xs"
          />
          {query && (
            <button type="button" onClick={() => setQuery("")} aria-label="Clear search" className="icon-btn absolute top-1 right-1 size-6 text-fg-3">
              <X size={12} />
            </button>
          )}
        </div>
        <div className="flex items-center justify-between gap-2">
          <Segmented
            label="History filter"
            size="sm"
            value={filter}
            onChange={setFilter}
            options={[
              { value: "all", label: "All" },
              { value: "tabs", label: "Tabs", ...(closedTabs.length > 0 && { count: closedTabs.length }) },
              { value: "chats", label: "Chats" },
              { value: "archived", label: "Archived", ...(archivedTotal > 0 && { count: archivedTotal }) },
            ]}
          />
          {filter === "tabs" && closedTabs.length > 0 && (
            <button
              type="button"
              data-clear-closed-tabs
              onClick={() => void state.clearClosedTabs().then(() => state.notify("Cleared closed tabs")).catch((err) => state.notify(errorText(err)))}
              className="btn btn-ghost h-6 shrink-0 px-2 text-2xs text-fg-3 hover:text-fg"
            >
              <Trash2 size={11} /> Clear
            </button>
          )}
        </div>
      </div>

      {/* Unified timeline */}
      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 py-2">
        {["Needs you", "Today", "Yesterday", "Previous 7 days", "Older"].map((bucket) => {
          const rows = groups.get(bucket);
          if (!rows?.length) return null;
          return <section key={bucket} className="mb-2">
            <h3 className="px-2.5 pt-2 pb-1 text-[11px] font-medium text-fg-3">{bucket}</h3>
            <div className="flex flex-col gap-0.5">
              {rows.map((entry) => {
                if (entry.kind === "tab") {
                  const { tab } = entry;
                  const host = urlHost(tab.url);
                  return <div
                    key={entry.id}
                    data-history-tab-row={tab.id}
                    className="group flex h-[38px] items-center gap-2 rounded-lg px-2.5 text-fg-2 transition-colors hover:bg-hover hover:text-fg"
                  >
                    <button
                      type="button"
                      onClick={() => restoreTab(tab)}
                      title={`Restore ${tab.title}\n${tab.url}`}
                      className="flex h-full min-w-0 flex-1 items-center gap-2.5 text-left"
                    >
                      <ClosedTabIcon tab={tab} />
                      <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                        <span className="truncate text-[13px] font-medium text-fg">{tab.title || host || tab.url}</span>
                        {host && host !== tab.title && (
                          <span className="hidden shrink-0 truncate font-mono text-[10.5px] text-fg-3 sm:inline">{host}</span>
                        )}
                      </span>
                      {tab.reason === "wrangled" && (
                        <span className="shrink-0 rounded border border-info/25 bg-info/10 px-1.5 py-0.5 text-[10px] font-medium text-info">
                          Auto-tidied
                        </span>
                      )}
                      <span className="tnum shrink-0 text-[11px] text-fg-3">{shortTime(tab.closedAt)}</span>
                    </button>
                    <button
                      type="button"
                      title="Restore tab"
                      aria-label={`Restore ${tab.title}`}
                      onClick={() => restoreTab(tab)}
                      className="icon-btn hidden size-6 shrink-0 text-fg-3 group-hover:inline-flex hover:text-info"
                    >
                      <RotateCcw size={12} />
                    </button>
                    <button
                      type="button"
                      title="Remove from history"
                      aria-label={`Remove ${tab.title} from closed tabs`}
                      onClick={() => void state.removeClosedTab(tab.id).catch((err) => state.notify(errorText(err)))}
                      className="icon-btn hidden size-6 shrink-0 text-fg-3 group-hover:inline-flex hover:text-fg"
                    >
                      <X size={12} />
                    </button>
                  </div>;
                }

                const { thread } = entry;
                const first = earliestOwnerMessage(state.messages[thread.id]);
                const linkedTask = thread.taskId ? taskById.get(thread.taskId) : undefined;
                const { title } = chatLabel(thread, first, linkedTask);
                const attached = findAttachedRecordForThread(state.attachedChats, thread.id);
                const active = state.threadId === thread.id;
                const archived = thread.status === "archived";
                const shipped = linkedTask?.status === "shipped";
                const Icon = thread.taskId ? SquareKanban : MessageSquare;
                return <div
                  key={entry.id}
                  data-history-chat-row={thread.id}
                  className={cx(
                    "group flex h-[38px] items-center gap-2 rounded-lg px-2.5 transition-colors",
                    active ? "bg-active text-fg" : "text-fg-2 hover:bg-hover hover:text-fg",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => selectThread(thread.id)}
                    className="flex h-full min-w-0 flex-1 items-center gap-2.5 text-left"
                  >
                    <Icon size={13} className="shrink-0 text-fg-3" />
                    <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{title}</span>
                    {attached?.sourceTitle && (
                      <span className="inline-flex max-w-[130px] shrink-0 items-center gap-1 truncate rounded border border-info/25 bg-info/10 px-1.5 py-0.5 text-[10px] text-info">
                        <Globe size={9} className="shrink-0" />
                        <span className="truncate">{attached.sourceTitle}</span>
                      </span>
                    )}
                    {archived && (
                      <span className="shrink-0 rounded border border-line bg-surface px-1.5 py-0.5 text-[10px] font-medium text-fg-3">
                        {shipped ? "Shipped" : "Archived"}
                      </span>
                    )}
                    <span className="tnum shrink-0 text-[11px] text-fg-3">{shortTime(thread.updatedAt)}</span>
                  </button>
                  {archived ? (
                    <button
                      type="button"
                      data-revive-chat={thread.id}
                      title="Revive chat back into sidebar"
                      aria-label={`Revive ${title}`}
                      onClick={() => reviveThread(thread)}
                      className="btn btn-ghost h-6 shrink-0 gap-1 px-2 text-2xs text-info hover:bg-info/15 hover:text-info"
                    >
                      <ArchiveRestore size={11} />
                      <span>Revive</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      title="Archive chat"
                      aria-label={`Archive ${title}`}
                      onClick={() => toggleArchive(thread)}
                      className="icon-btn hidden size-6 shrink-0 text-fg-3 group-hover:inline-flex hover:text-fg"
                    >
                      <Archive size={12} />
                    </button>
                  )}
                </div>;
              })}
            </div>
          </section>;
        })}

        {entries.length > limit && (
          <button type="button" onClick={() => setLimit((n) => n + 60)} className="btn btn-ghost mt-2 w-full text-xs">
            Show more ({entries.length - limit} more)
          </button>
        )}

        {entries.length === 0 && (
          <p className="py-10 text-center text-xs text-fg-3">
            {trimmed
              ? "No matching tabs or chats"
              : filter === "tabs"
                ? "Closed and auto-tidied tabs will appear here"
                : filter === "archived"
                  ? "No archived or shipped chats yet"
                  : "Your tabs and chats will appear here"}
          </p>
        )}
      </div>
    </div>
  </div>;
}
