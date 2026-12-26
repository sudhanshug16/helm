import { useEffect, useMemo, useRef, useState } from "react";
import { Archive, ArchiveRestore, Clock, Globe, MessageSquare, Search, SquareKanban, X } from "lucide-react";
import type { Thread, ThreadId, ThreadSearchHit } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { isWaiting, threadWaiting } from "../lib/attention";
import { findAttachedRecordForThread } from "../lib/attached-chats";
import { chatLabel, earliestOwnerMessage, type ChatListFilter } from "../lib/chat-list";
import { shortTime } from "../lib/presentation";
import { errorText, useHelmStore } from "../store/useHelmStore";
import { cx, Segmented, useOverlayModal } from "./ui";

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

/**
 * Global searchable Chat History overlay opened from `Chat history` at the bottom of the left sidebar.
 * Groups all conversations (including attached tab/app chats, marked with their source badge) by date
 * so finding last Tuesday's chat works from any screen without remembering its exact title.
 */
export function ChatHistoryModal() {
  const state = useHelmStore(useShallow((s) => ({
    open: s.chatHistoryOpen,
    setOpen: s.setChatHistoryOpen,
    threads: s.threads,
    messages: s.messages,
    secretRequests: s.secretRequests,
    attachedChats: s.attachedChats,
    threadId: s.threadId,
    call: s.call,
    openThread: s.openThread,
    bulkUpdateThreads: s.bulkUpdateThreads,
    notify: s.notify,
  })));

  useOverlayModal(state.open);

  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ChatListFilter>("active");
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
    if (!state.open || !trimmed) {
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
  }, [state.open, trimmed, state.call]);

  const allChats = useMemo(
    () => state.threads.filter((t) => !t.handoff && t.kind !== "system_internal"),
    [state.threads],
  );
  const unreadTotal = useMemo(() => allChats.filter((t) => t.status !== "archived" && t.unreadCount > 0).length, [allChats]);
  const archivedTotal = useMemo(() => allChats.filter((t) => t.status === "archived").length, [allChats]);

  const filtered = useMemo(() => {
    const q = trimmed.toLowerCase();
    const hitIds = new Set((hits?.query === trimmed ? hits.items : []).map((h) => h.threadId));
    return allChats
      .filter((t) => {
        if (filter === "archived") return t.status === "archived";
        if (filter === "unread") return t.status !== "archived" && t.unreadCount > 0;
        return t.status !== "archived";
      })
      .filter((t) => {
        if (!q) return true;
        if (hitIds.has(t.id)) return true;
        const first = earliestOwnerMessage(state.messages[t.id]);
        const { title } = chatLabel(t, first);
        const attached = findAttachedRecordForThread(state.attachedChats, t.id);
        return title.toLowerCase().includes(q)
          || (attached?.sourceTitle?.toLowerCase().includes(q) ?? false)
          || (attached?.sourceUrl?.toLowerCase().includes(q) ?? false);
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [allChats, filter, trimmed, hits, state.messages, state.attachedChats]);

  const groups = useMemo(() => {
    const now = Date.now();
    const map = new Map<string, Thread[]>();
    const pending = { secretRequests: state.secretRequests };
    for (const thread of filtered.slice(0, limit)) {
      const waiting = isWaiting(threadWaiting(pending, thread));
      const key = waiting ? "Needs you" : dateBucket(thread.updatedAt, now);
      const bucket = map.get(key) ?? [];
      bucket.push(thread);
      map.set(key, bucket);
    }
    return map;
  }, [filtered, limit, state.secretRequests]);

  if (!state.open) return null;

  const selectThread = (id: ThreadId) => {
    state.setOpen(false);
    state.openThread(id);
  };

  const toggleArchive = (thread: Thread) => {
    const action = thread.status === "archived" ? "unarchive" : "archive";
    void state.bulkUpdateThreads([thread.id], action).catch((err) => state.notify(errorText(err)));
  };

  return <div
    role="dialog"
    aria-modal="true"
    aria-label="Chat history"
    data-chat-history-modal
    onMouseDown={(e) => { if (e.target === e.currentTarget) state.setOpen(false); }}
    className="no-drag fixed inset-0 z-[70] flex items-start justify-center bg-black/55 pt-[76px] px-4 backdrop-blur-[2px] animate-fade-in"
  >
    <div className="flex max-h-[min(680px,calc(100vh-110px))] w-full max-w-[540px] flex-col overflow-hidden rounded-xl border border-line-2 bg-raised shadow-pop animate-pop-in">
      {/* Header */}
      <div className="flex h-[46px] shrink-0 items-center justify-between border-b border-line px-4">
        <div className="flex items-center gap-2">
          <Clock size={14} className="text-fg-3" />
          <h2 className="text-sm font-semibold text-fg">Chat history</h2>
          <span className="tnum font-mono text-xs text-fg-3">{allChats.length}</span>
        </div>
        <button type="button" onClick={() => state.setOpen(false)} aria-label="Close chat history" className="icon-btn size-6 text-fg-3 hover:text-fg">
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
            placeholder="Search conversations and messages…"
            aria-label="Search conversations"
            onKeyDown={(e) => {
              if (e.key === "Enter" && filtered[0]) selectThread(filtered[0].id);
            }}
            className="field h-[32px] w-full pr-7 pl-8 text-xs"
          />
          {query && (
            <button type="button" onClick={() => setQuery("")} aria-label="Clear search" className="icon-btn absolute top-1 right-1 size-6 text-fg-3">
              <X size={12} />
            </button>
          )}
        </div>
        <Segmented
          label="Chat history filter"
          size="sm"
          value={filter}
          onChange={setFilter}
          options={[
            { value: "active", label: "Recent" },
            { value: "unread", label: "Unread", ...(unreadTotal > 0 && { count: unreadTotal }) },
            { value: "archived", label: "Archived", ...(archivedTotal > 0 && { count: archivedTotal }) },
          ]}
        />
      </div>

      {/* Grouped conversation list */}
      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 py-2">
        {["Needs you", "Today", "Yesterday", "Previous 7 days", "Older"].map((bucket) => {
          const rows = groups.get(bucket);
          if (!rows?.length) return null;
          return <section key={bucket} className="mb-2">
            <h3 className="px-2.5 pt-2 pb-1 text-[11px] font-medium text-fg-3">{bucket}</h3>
            <div className="flex flex-col gap-0.5">
              {rows.map((thread) => {
                const first = earliestOwnerMessage(state.messages[thread.id]);
                const { title } = chatLabel(thread, first);
                const attached = findAttachedRecordForThread(state.attachedChats, thread.id);
                const active = state.threadId === thread.id;
                const Icon = thread.taskId ? SquareKanban : MessageSquare;
                return <div
                  key={thread.id}
                  className={cx(
                    "group flex h-[36px] items-center gap-2 rounded-lg px-2.5 transition-colors",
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
                      <span className="inline-flex max-w-[140px] shrink-0 items-center gap-1 truncate rounded border border-info/25 bg-info/10 px-1.5 py-0.5 text-[10px] text-info">
                        <Globe size={9} className="shrink-0" />
                        <span className="truncate">{attached.sourceTitle}</span>
                      </span>
                    )}
                    <span className="tnum shrink-0 text-[11px] text-fg-3">{shortTime(thread.updatedAt)}</span>
                  </button>
                  <button
                    type="button"
                    title={thread.status === "archived" ? "Restore chat" : "Archive chat"}
                    aria-label={thread.status === "archived" ? `Restore ${title}` : `Archive ${title}`}
                    onClick={() => toggleArchive(thread)}
                    className="icon-btn hidden size-6 shrink-0 text-fg-3 group-hover:inline-flex hover:text-fg"
                  >
                    {thread.status === "archived" ? <ArchiveRestore size={12} /> : <Archive size={12} />}
                  </button>
                </div>;
              })}
            </div>
          </section>;
        })}

        {filtered.length > limit && (
          <button type="button" onClick={() => setLimit((n) => n + 60)} className="btn btn-ghost mt-2 w-full text-xs">
            Show more conversations ({filtered.length - limit} more)
          </button>
        )}

        {filtered.length === 0 && (
          <p className="py-10 text-center text-xs text-fg-3">
            {trimmed ? "No matching conversations" : filter === "unread" ? "You’re all caught up" : filter === "archived" ? "No archived conversations" : "Your conversations will appear here"}
          </p>
        )}
      </div>
    </div>
  </div>;
}
