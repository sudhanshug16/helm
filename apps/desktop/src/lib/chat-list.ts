import { isCanonicalProjectThread, isListedChat, type Thread, type ThreadBulkAction, type ThreadId } from "@helm/protocol";
import { perArray } from "./per-array";

/** The Chats list filter (`Recent` | `Unread` | `Archived`). */
export type ChatListFilter = "active" | "unread" | "archived";

const newestFirst = (a: Thread, b: Thread) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id);

/** Active chats' ids, newest first. Several selectors read this on every store write, so they share one sort per `threads` array. */
export const activeChatIdsByRecency = perArray((threads: readonly Thread[]): readonly ThreadId[] =>
  threads.filter(isListedChat).sort(newestFirst).map((thread) => thread.id));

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

/** Whether `action` would change this chat (mirrors the pod's `threads.bulk` skip rules). */
export function bulkActionApplies(thread: Thread, action: ThreadBulkAction): boolean {
  if (action === "mark_read") return thread.unreadCount > 0;
  if (action === "archive") return thread.kind !== "role_main" && !isCanonicalProjectThread(thread) && thread.status !== "archived";
  return thread.status === "archived";
}

/** Apply a finished mass action to the local chat list (same identity for untouched chats). */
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
