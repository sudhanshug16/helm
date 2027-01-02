import { isListedChat, type Thread, type ThreadStatus } from "@helm/protocol";
import { reconcileArray, sameValue } from "./equality";

/** Rows a chat list holds: the first page of `threads.list` for one status. */
export const THREAD_LIST_LIMIT = 100;

export interface ThreadList {
  items: Thread[];
  /** The pod has more threads than this page. */
  more: boolean;
}

/** `threads.list` order: `updatedAt`, then `id`, both newest first. */
const sortsBefore = (a: Thread, b: Thread) => a.updatedAt === b.updatedAt ? a.id > b.id : a.updatedAt > b.updatedAt;

/**
 * Reconciles a freshly fetched list against the previous one so unchanged `Thread` rows keep
 * their object identity and an identical list keeps its `ThreadList` identity.
 */
export function reconcileThreadList(prev: ThreadList | undefined, next: ThreadList): ThreadList {
  if (!prev) return next;
  const items = reconcileArray(prev.items, next.items, (thread) => thread.id);
  if (items === prev.items && prev.more === next.more) return prev;
  return { items, more: next.more };
}

/**
 * Applies one `thread.created` / `thread.updated` to a list, so it equals a fresh `threads.list`.
 * `incomplete` means a thread this phone does not hold may now belong on the page: fetch it again.
 *
 * Relies on one fact: when there is `more`, every thread not held sorts after the last held one.
 */
export function applyThread(list: ThreadList, status: ThreadStatus, thread: Thread): { list: ThreadList; incomplete: boolean } {
  const existingIndex = list.items.findIndex((item) => item.id === thread.id);
  const held = existingIndex !== -1;
  if (thread.status !== status || thread.kind === "system_internal") {
    if (!held) return { list, incomplete: false };
    const items = list.items.filter((item) => item.id !== thread.id);
    return { list: { ...list, items }, incomplete: list.more };
  }
  if (held && sameValue(list.items[existingIndex], thread)) {
    return { list, incomplete: false };
  }
  const last = list.items.at(-1);
  const pastPage = list.more && (!last || sortsBefore(last, thread));
  if (pastPage && !held) return { list, incomplete: !last };

  const items = held ? list.items.filter((item) => item.id !== thread.id) : [...list.items];
  const index = items.findIndex((item) => sortsBefore(thread, item));
  items.splice(index === -1 ? items.length : index, 0, thread);
  const more = list.more || items.length > THREAD_LIST_LIMIT;
  return { list: { items: items.slice(0, THREAD_LIST_LIMIT), more }, incomplete: pastPage };
}

export const countUnread = (list: ThreadList | undefined) =>
  list?.items.filter((thread) => thread.unreadCount > 0 && isListedChat({ ...thread, status: thread.status ?? "active" })).length ?? 0;
