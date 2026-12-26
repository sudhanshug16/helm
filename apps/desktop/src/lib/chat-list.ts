import { isCanonicalProjectThread, redactChatDebugText, type Attachment, type Task, type Thread, type ThreadBulkAction, type ThreadId, type ThreadMessage } from "@helm/protocol";
import { citationSummaryText, parseMessageCitations } from "./composer-quotes";
import { perArray } from "./per-array";

/** The Chats rail filter (`Recent` | `Unread` | `Archived`). */
export type ChatListFilter = "active" | "unread" | "archived";

/**
 * The owner's first message in a chat: the owner message with the earliest `createdAt` (ties: smallest id, then
 * array order). Order-independent, so it never shifts as follow-ups arrive — the store keeps `messages[threadId]`
 * newest-first, where a plain `.find(owner)` would return the *latest* question.
 */
export function earliestOwnerMessage(messages: readonly ThreadMessage[] | undefined): string | undefined {
  let first: ThreadMessage | undefined;
  for (const message of messages ?? []) {
    if (message.authorType !== "owner") continue;
    if (!first || message.createdAt < first.createdAt || (message.createdAt === first.createdAt && message.id < first.id)) first = message;
  }
  return first?.content;
}

/** Drop the attached `<helm_point_context>`, `<helm_view_context>`, and `<helm_citations>` blocks from a message. */
export function stripHelmContext(content: string): string {
  const withoutScreen = content.replace(/<helm_(point|view)_context>[\s\S]*?(?:<\/helm_\1_context>|$)/g, "");
  const parsed = parseMessageCitations(withoutScreen);
  if (parsed.citations.length) {
    return parsed.body.trim() || citationSummaryText(parsed.citations);
  }
  return withoutScreen.replace(/<helm_citations>[\s\S]*?(?:<\/helm_citations>|$)/g, "");
}

/** A chat's list title: the live task title for primary task threads, else its own title or first question. */
export function chatLabel(thread: Thread, firstMessage?: string, task?: Pick<Task, "key" | "title" | "threadId">) {
  if (task?.title && (thread.kind === "task_thread" || task.threadId === thread.id)) {
    return { title: `${task.key}: ${task.title}`, source: undefined };
  }
  const source = /^(?:Point & )?Ask · (.+)$/i.exec(thread.title)?.[1];
  const generic = source || !thread.title || thread.title === "Main";
  if ((generic || thread.title === "New chat") && task?.title) {
    return { title: `${task.key}: ${task.title}`, source: undefined };
  }
  const question = generic && (thread.firstQuestion || (firstMessage &&
    redactChatDebugText(stripHelmContext(firstMessage)).replace(/\s+/g, " ").trim().slice(0, 120)));
  return { title: question || source || thread.title || "Untitled chat", source: question ? source : undefined };
}

/** Title for a chat started from a blank draft: its first non-empty line (no attached context), ~60 chars; without text, its first file's name. */
export function draftChatTitle(content: string, max = 60, attachments: readonly Pick<Attachment, "name">[] = []): string {
  const visible = stripHelmContext(content);
  const line = visible.split(/\r?\n/).map((item) => item.replace(/\s+/g, " ").trim()).find(Boolean) ?? "";
  if (!line) return attachments[0]?.name.trim() ? draftChatTitle(attachments[0].name, max) : "New chat";
  if (line.length <= max) return line;
  const cut = line.slice(0, max - 1);
  const word = cut.lastIndexOf(" ");
  return `${(word > max / 2 ? cut.slice(0, word) : cut).trimEnd()}…`;
}

/** Most chats nested under `Chat` in the left sidebar. */
export const SIDEBAR_CHAT_LIMIT = 4;

export interface SidebarRecentChats {
  /** At most `SIDEBAR_CHAT_LIMIT` chats: unread first (newest first), then the most recent read ones. */
  items: readonly Thread[];
  /** Unread active chats, main threads included (the `Chat` badge). */
  totalUnread: number;
  /** Unread chats that didn't fit in `items` (main threads excluded: `Chat` itself opens main). */
  overflowUnread: number;
}

const newestFirst = (a: Thread, b: Thread) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id);

/** A chat the owner can see and triage: active, not a background handoff or an internal request. */
export const isListedChat = (thread: Thread) => thread.status === "active" && !thread.handoff && thread.kind !== "system_internal";

/**
 * The chats nested under `Chat` in the left sidebar (Arc-style). Unread chats win the slots, then the most
 * recently active read chats fill the rest, so the sidebar never grows past `SIDEBAR_CHAT_LIMIT` rows. Main threads
 * are left out (the `Chat` row opens main) but still count toward `totalUnread`. Several selectors read this on every
 * store write, so they share one result per `threads` array.
 */
const recencyCache = new WeakMap<readonly Thread[], readonly ThreadId[]>();

export const sidebarRecentChats = perArray((threads: readonly Thread[]): SidebarRecentChats => {
  const listed = threads.filter(isListedChat);
  const totalUnread = listed.filter((thread) => thread.unreadCount > 0).length;
  recencyCache.set(
    threads,
    [...listed]
      .sort(newestFirst)
      .map((thread) => thread.id),
  );
  const chats = listed.filter((thread) => thread.kind !== "role_main" && !isCanonicalProjectThread(thread));
  const unread = chats.filter((thread) => thread.unreadCount > 0).sort(newestFirst);
  const read = chats.filter((thread) => thread.unreadCount <= 0).sort(newestFirst);
  const items = [...unread.slice(0, SIDEBAR_CHAT_LIMIT), ...read.slice(0, Math.max(0, SIDEBAR_CHAT_LIMIT - unread.length))];
  return { items, totalUnread, overflowUnread: Math.max(0, unread.length - SIDEBAR_CHAT_LIMIT) };
});

/** Active non-handoff non-internal thread ids sorted newest-first, sharing `sidebarRecentChats`'s single pass per `threads` array. */
export function activeChatIdsByRecency(threads: readonly Thread[]): readonly ThreadId[] {
  sidebarRecentChats(threads);
  return recencyCache.get(threads) ?? [];
}

/* ------------------------------ multi-select ------------------------------ */

export interface ChatSelection {
  ids: ReadonlySet<ThreadId>;
  /** The last row toggled without Shift: the fixed end of a Shift+click range. */
  anchor?: ThreadId;
}

export const emptyChatSelection: ChatSelection = { ids: new Set() };

/**
 * Click on a row's checkbox (or a row in selection mode). Plain click toggles the row and makes it the anchor;
 * Shift+click selects every row between the anchor and the clicked row (in `order`, the rows as listed).
 */
export function toggleChatSelection(selection: ChatSelection, id: ThreadId, order: readonly ThreadId[], shift = false): ChatSelection {
  const from = selection.anchor ? order.indexOf(selection.anchor) : -1;
  const to = order.indexOf(id);
  if (shift && from >= 0 && to >= 0) {
    const ids = new Set(selection.ids);
    for (const item of order.slice(Math.min(from, to), Math.max(from, to) + 1)) ids.add(item);
    return { ids, anchor: selection.anchor };
  }
  const ids = new Set(selection.ids);
  if (ids.has(id)) ids.delete(id);
  else ids.add(id);
  return { ids, anchor: id };
}

/** Select every row in the current view (all filtered results, not just the rendered page). */
export function selectAllChats(order: readonly ThreadId[]): ChatSelection {
  return { ids: new Set(order), anchor: order[0] };
}

/** Drop ids that left the view (filter / search / archive changed it). Returns the same object when unchanged. */
export function pruneChatSelection(selection: ChatSelection, order: readonly ThreadId[]): ChatSelection {
  const visible = new Set(order);
  if ([...selection.ids].every((id) => visible.has(id)) && (!selection.anchor || visible.has(selection.anchor))) return selection;
  const ids = new Set([...selection.ids].filter((id) => visible.has(id)));
  return selection.anchor && visible.has(selection.anchor) ? { ids, anchor: selection.anchor } : { ids };
}

/* ------------------------------- mass actions ------------------------------ */

/** Whether `action` would change this thread (mirrors the pod's `threads.bulk` skip rules). */
export function bulkActionApplies(thread: Thread, action: ThreadBulkAction): boolean {
  if (action === "mark_read") return thread.unreadCount > 0;
  if (action === "archive") return thread.kind !== "role_main" && !isCanonicalProjectThread(thread) && thread.status !== "archived";
  return thread.status === "archived";
}

/** Apply a finished mass action to the local thread list (same identity for untouched threads). */
export function applyThreadBulk(threads: readonly Thread[], ids: readonly ThreadId[], action: ThreadBulkAction, at: string): Thread[] {
  const changed = new Set(ids);
  return threads.map((thread) => {
    if (!changed.has(thread.id)) return thread;
    if (action === "mark_read") return { ...thread, unreadCount: 0, lastReadAt: at };
    if (action === "archive") return { ...thread, status: "archived", unreadCount: 0 };
    return { ...thread, status: "active" };
  });
}

/** `Marked 15 chats read` · `Archived 1 chat` · `Restored 3 chats`. */
export function bulkSummary(action: ThreadBulkAction, count: number): string {
  const chats = `${count} ${count === 1 ? "chat" : "chats"}`;
  if (action === "mark_read") return `Marked ${chats} read`;
  return action === "archive" ? `Archived ${chats}` : `Restored ${chats}`;
}
