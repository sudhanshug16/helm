import type { PodBrowserTab, Thread, ThreadId } from "@helm/protocol";
import { sortTabs } from "./browser";
import { activeChatIdsByRecency } from "./chat-list";

/** Maximum number of regular Browser tabs shown nested under `Browser` in the left sidebar. */
export const SIDEBAR_BROWSER_TAB_LIMIT = 4;

/** Maximum number of recent chats auto-seeded into the horizontal tab strip on first open. */
export const SEED_CHAT_TAB_LIMIT = 4;

/** localStorage key for persisted open working chat tab ids. */
export const OPEN_CHAT_TABS_KEY = "helm.chat.openTabs";

/**
 * Pick at most `limit` regular (`!tab.appId`) browser tabs for the left sidebar:
 * - Always includes `activeId` if it is a regular tab.
 * - Fills remaining slots with pinned tabs first, then most-recently-used tabs (by `lastUsed` timestamp,
 *   tie-breaking by canonical tab order).
 * - Returns the chosen tabs in canonical strip order (pinned first, then open order) so sidebar rows stay
 *   spatially stable and match the horizontal tab bar and `⌘1–9` numbering.
 * - `overflow` is the number of remaining regular tabs living in the horizontal tab bar.
 */
export function selectSidebarBrowserTabs(
  tabs: readonly PodBrowserTab[],
  activeId: number | undefined,
  lastUsed: Readonly<Record<number, number>> = {},
  limit = SIDEBAR_BROWSER_TAB_LIMIT,
): { items: PodBrowserTab[]; overflow: number } {
  const regular = sortTabs(tabs.filter((tab) => !tab.appId));
  if (limit <= 0) return { items: [], overflow: regular.length };
  if (regular.length <= limit) return { items: regular, overflow: 0 };

  const indexById = new Map<number, number>();
  regular.forEach((tab, index) => indexById.set(tab.tabId, index));

  const chosen = new Set<number>();
  if (activeId !== undefined && indexById.has(activeId)) {
    chosen.add(activeId);
  }

  const remaining = regular
    .filter((tab) => !chosen.has(tab.tabId))
    .sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      const usedDiff = (lastUsed[b.tabId] ?? 0) - (lastUsed[a.tabId] ?? 0);
      if (usedDiff !== 0) return usedDiff;
      return (indexById.get(a.tabId) ?? 0) - (indexById.get(b.tabId) ?? 0);
    });

  for (const tab of remaining) {
    if (chosen.size >= limit) break;
    chosen.add(tab.tabId);
  }

  const items = regular.filter((tab) => chosen.has(tab.tabId));
  return { items, overflow: Math.max(0, regular.length - items.length) };
}

/** Append `id` to the working chat tab list if not already present, preserving existing order. */
export function addOpenChatTab(open: readonly ThreadId[], id: ThreadId): ThreadId[] {
  return open.includes(id) ? [...open] : [...open, id];
}

/**
 * Remove `id` from the working chat tab list (never archives or deletes the underlying thread).
 * When closing the active tab, chooses the nearest neighbor (preferring the right neighbor, else left).
 * When closing an inactive tab, preserves `activeId`.
 */
export function removeOpenChatTab(
  open: readonly ThreadId[],
  id: ThreadId,
  activeId: ThreadId | undefined,
): { open: ThreadId[]; nextActive?: ThreadId } {
  const index = open.indexOf(id);
  if (index === -1) {
    return { open: [...open], ...(activeId !== undefined && { nextActive: activeId }) };
  }
  const nextOpen = open.filter((item) => item !== id);
  if (activeId !== id) {
    return { open: nextOpen, ...(activeId !== undefined && { nextActive: activeId }) };
  }
  const neighbor = nextOpen[Math.min(index, nextOpen.length - 1)];
  return { open: nextOpen, ...(neighbor !== undefined && { nextActive: neighbor }) };
}

/**
 * Drop deleted, archived, handoff, or internal thread ids from the working tab strip (unless `activeId` matches
 * a still-existing thread currently being viewed). Deduplicates while preserving order.
 */
export function pruneOpenChatTabs(
  open: readonly ThreadId[],
  threads: readonly Thread[],
  activeId?: ThreadId,
): ThreadId[] {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const seen = new Set<ThreadId>();
  const result: ThreadId[] = [];
  for (const id of open) {
    if (seen.has(id)) continue;
    const thread = byId.get(id);
    if (!thread) continue;
    const isActive = activeId !== undefined && id === activeId;
    if (!isActive && (thread.status === "archived" || thread.handoff || thread.kind === "system_internal")) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

/**
 * Resolve the working chat tabs to display in the horizontal strip.
 * - Uses `open` (pruned against `threads`) when non-empty, ensuring a non-handoff `activeId` is included.
 * - On first open (`open` empty and not on a blank draft), auto-seeds with `activeId` + top recent active chats.
 * - When `draft` is true and `open` is empty (e.g. after closing the last tab), returns `[]` so only the draft tab shows.
 */
export function resolveOpenChatTabs(
  open: readonly ThreadId[],
  threads: readonly Thread[],
  activeId: ThreadId | undefined,
  draft: boolean,
  seedLimit = SEED_CHAT_TAB_LIMIT,
  opts: { allowEmpty?: boolean } = {},
): ThreadId[] {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const activeThread = !draft && activeId ? byId.get(activeId) : undefined;
  const activeUsable = activeThread && !activeThread.handoff && activeThread.kind !== "system_internal" ? activeThread : undefined;

  if (open.length > 0) {
    const pruned = pruneOpenChatTabs(open, threads, activeUsable?.id);
    if (pruned.length > 0) {
      return activeUsable && !pruned.includes(activeUsable.id) ? [...pruned, activeUsable.id] : pruned;
    }
  }
  if (draft) return [];
  if (opts.allowEmpty) return activeUsable && activeUsable.status !== "archived" ? [activeUsable.id] : [];

  const seeded: ThreadId[] = [];
  if (activeUsable) seeded.push(activeUsable.id);
  const recentIds = activeChatIdsByRecency(threads);
  for (const id of recentIds) {
    if (seeded.length >= seedLimit) break;
    if (!seeded.includes(id)) seeded.push(id);
  }
  return seeded;
}

/** True when `OPEN_CHAT_TABS_KEY` has already been written (including an intentionally emptied `[]`). */
export function hasSavedOpenChatTabs(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(OPEN_CHAT_TABS_KEY) !== null;
  } catch {
    return false;
  }
}

/** Read persisted open chat tab ids from localStorage (best-effort, SSR-safe). */
export function readOpenChatTabs(): ThreadId[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(OPEN_CHAT_TABS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: ThreadId[] = [];
    for (const item of parsed) {
      if (typeof item === "string" && item.trim() && !seen.has(item)) {
        seen.add(item);
        out.push(item as ThreadId);
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** Persist open chat tab ids to localStorage (best-effort, SSR-safe). */
export function writeOpenChatTabs(open: readonly ThreadId[]): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(OPEN_CHAT_TABS_KEY, JSON.stringify(open));
  } catch {
    /* ignore storage errors */
  }
}
