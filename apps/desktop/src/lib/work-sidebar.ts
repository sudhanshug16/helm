import { isCanonicalProjectThread, isTerminalRunStatus, type AgentRun, type PodBrowserTab, type SecretRequest, type T3CodeWatch, type Thread, type ThreadId, type WebApp } from "@helm/protocol";
import { sortTabs } from "./browser";
import { hiddenAttachedThreadIds, type AttachedChatRecord, type AttachedChatsMap } from "./attached-chats";
import { isListedChat } from "./chat-list";
import { resolveOpenChatTabs } from "./open-chat-tabs";
import { waitingT3ThreadIds } from "./t3-watches";

export type SidebarWorkItem =
  | { kind: "tab"; tab: PodBrowserTab }
  | { kind: "chat"; thread: Thread }
  | { kind: "draft" };

export type SidebarWorkItemKey = `tab:${number}` | `chat:${ThreadId}` | "draft";
export type SidebarWorkFilter = "all" | "tabs" | "chats";

export const SIDEBAR_WORK_ORDER_KEY = "helm.sidebarWorkOrder.v1";

export function sidebarWorkItemKey(item: SidebarWorkItem): SidebarWorkItemKey {
  if (item.kind === "tab") return `tab:${item.tab.tabId}`;
  if (item.kind === "chat") return `chat:${item.thread.id}`;
  return "draft";
}

export function isValidSidebarWorkItemKey(value: unknown): value is SidebarWorkItemKey {
  if (typeof value !== "string") return false;
  if (value === "draft") return true;
  if (value.startsWith("tab:")) {
    const n = Number(value.slice(4));
    return Number.isInteger(n) && n >= 0;
  }
  return value.startsWith("chat:") && value.length > 5;
}

export function readSidebarWorkOrder(): SidebarWorkItemKey[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(SIDEBAR_WORK_ORDER_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<SidebarWorkItemKey>();
    const out: SidebarWorkItemKey[] = [];
    for (const item of parsed) {
      if (isValidSidebarWorkItemKey(item) && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function writeSidebarWorkOrder(order: readonly SidebarWorkItemKey[]): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(SIDEBAR_WORK_ORDER_KEY, JSON.stringify(order));
    }
  } catch {
    /* ignore storage errors */
  }
}

/** Insert a newly opened work key right after any leading pinned items (or leave it where it is if already ordered). */
export function insertWorkKeyNearTop(
  order: readonly SidebarWorkItemKey[],
  key: SidebarWorkItemKey,
  pinnedKeys: ReadonlySet<SidebarWorkItemKey> = new Set(),
): SidebarWorkItemKey[] {
  if (order.includes(key)) return [...order];
  let insertAt = 0;
  while (insertAt < order.length && pinnedKeys.has(order[insertAt]!)) insertAt++;
  return [...order.slice(0, insertAt), key, ...order.slice(insertAt)];
}

export function removeWorkKey(order: readonly SidebarWorkItemKey[], key: SidebarWorkItemKey): SidebarWorkItemKey[] {
  if (!order.includes(key)) return [...order];
  return order.filter((item) => item !== key);
}

/**
 * Reorder `fromKey` to `insertIndex` (`0..filteredKeys.length`) within `filteredKeys`,
 * preserving relative slots of any hidden items in `fullKeys` when a subset filter is active.
 */
export function reorderSidebarWorkKeys(
  fullKeys: readonly SidebarWorkItemKey[],
  filteredKeys: readonly SidebarWorkItemKey[],
  fromKey: SidebarWorkItemKey,
  insertIndex: number,
): SidebarWorkItemKey[] {
  const fromFilteredIdx = filteredKeys.indexOf(fromKey);
  if (fromFilteredIdx === -1) return [...fullKeys];
  const clampedInsert = Math.max(0, Math.min(filteredKeys.length, insertIndex));
  if (clampedInsert === fromFilteredIdx || clampedInsert === fromFilteredIdx + 1) {
    return [...fullKeys];
  }
  const reorderedFiltered = filteredKeys.filter((k) => k !== fromKey);
  const adjustedIdx = fromFilteredIdx < clampedInsert ? clampedInsert - 1 : clampedInsert;
  reorderedFiltered.splice(adjustedIdx, 0, fromKey);

  if (filteredKeys.length === fullKeys.length) return reorderedFiltered;

  const filteredSet = new Set(filteredKeys);
  let cursor = 0;
  return fullKeys.map((k) => (filteredSet.has(k) ? reorderedFiltered[cursor++]! : k));
}

export interface SidebarWorkState {
  browserTabs: readonly PodBrowserTab[];
  webApps: readonly Pick<WebApp, "id">[];
  threads: readonly Thread[];
  openChatTabs: readonly ThreadId[];
  threadId?: ThreadId;
  chatDraft?: boolean;
  runs: readonly Pick<AgentRun, "threadId" | "status">[];
  secretRequests: readonly Pick<SecretRequest, "threadId" | "taskId" | "status" | "createdAt">[];
  attachedChats: AttachedChatsMap;
  /** Persisted unified drag order across Browser tabs and standalone Chats. */
  sidebarWorkOrder?: readonly SidebarWorkItemKey[];
  /** Pinned top-bar project IDs (keeps canonical project threads from duplicating top-bar tiles unless open). */
  pinnedProjectIds?: ReadonlySet<string>;
}

/**
 * Resolve the unified sidebar list where Browser Tabs and standalone Chats live side-by-side
 * as equal, freely reorderable peers, driving `⌃1–9` and `⌥⌘↑/↓` directly.
 *
 * Ordering rules:
 * - Pinned tabs start at the top on initial seed, followed by active standalone chats (so chats
 *   are immediately reachable in `⌃1–9` even with 10+ browser tabs open), then regular tabs.
 * - Once the user has a saved `sidebarWorkOrder`, every known item stays at its exact position;
 *   newly created unplaced items appear right below leading pinned tabs so `⌘N` / `⌘T` land in `⌃1–9`.
 */
export function resolveSidebarWorkItems(
  state: SidebarWorkState,
  opts: { filter?: SidebarWorkFilter; tabsCollapsed?: boolean; chatsCollapsed?: boolean } = {},
): {
  tabs: PodBrowserTab[];
  chats: Thread[];
  hasDraft: boolean;
  items: SidebarWorkItem[];
  visibleRows: SidebarWorkItem[];
  hiddenAttachedIds: Set<ThreadId>;
  /** An unread chat is behind one of these rows (a chat, or the chat attached to a tab), whatever the filter hides. */
  hasUnread: boolean;
} {
  const tabs = sortTabs(state.browserTabs.filter((tab) => !tab.appId));
  const hiddenAttachedIds = hiddenAttachedThreadIds(
    state.attachedChats,
    state.browserTabs,
    state.webApps,
    state.runs,
    state.secretRequests,
  );

  // Every unread chat the Dock badge counts needs a row (see `dockBadgeCount`). One attached to an open tab
  // shows on that tab; one attached to an app, or left behind by a closed tab, has no row of its own.
  const unreadIds = new Set(state.threads.filter((thread) => thread.unreadCount > 0 && isListedChat(thread)).map((thread) => thread.id));
  const openTabIds = new Set(tabs.map((tab) => tab.tabId));
  const onTabRow = new Set(Object.values(state.attachedChats)
    .filter((rec) => rec.kind === "tab" && rec.tabId !== undefined && openTabIds.has(rec.tabId))
    .map((rec) => rec.threadId));
  for (const id of unreadIds) if (!onTabRow.has(id)) hiddenAttachedIds.delete(id);
  // A pinned project's own chat is its top-bar tile, which shows the unread dot.
  const onPinnedTile = (thread: Thread) => isCanonicalProjectThread(thread) && !!state.pinnedProjectIds?.has(thread.projectId!);

  // Filter eligible threads for standalone Chats (exclude attached tab/app chats so nothing duplicates).
  const eligibleThreads = state.threads.filter((thread) => !hiddenAttachedIds.has(thread.id));
  const byId = new Map(eligibleThreads.map((thread) => [thread.id, thread]));
  const activeStandaloneId = state.threadId && byId.has(state.threadId) ? state.threadId : undefined;
  const openIds = resolveOpenChatTabs(state.openChatTabs, eligibleThreads, activeStandaloneId, Boolean(state.chatDraft));
  const chats = openIds
    .map((id) => byId.get(id))
    .filter((thread): thread is Thread => !!thread && (!onPinnedTile(thread) || thread.id === activeStandaloneId));

  // Ensure any live, waiting or unread standalone thread surfaces, including chats Helm opened that the owner has not seen.
  const listedIds = new Set(chats.map((chat) => chat.id));
  for (const thread of eligibleThreads) {
    if (listedIds.has(thread.id)) continue;
    if (!isListedChat(thread) || onPinnedTile(thread)) continue;
    const live = state.runs.some((run) => run.threadId === thread.id && !isTerminalRunStatus(run.status));
    const waiting = state.secretRequests.some((req) => req.status === "pending" && (req.threadId === thread.id || (!!thread.taskId && req.taskId === thread.taskId)));
    if (live || waiting || unreadIds.has(thread.id)) {
      chats.unshift(thread);
      listedIds.add(thread.id);
    }
  }

  const hasDraft = Boolean(state.chatDraft);

  // Build unified lookup of every live item.
  const pinnedTabs = tabs.filter((tab) => tab.pinned);
  const regularTabs = tabs.filter((tab) => !tab.pinned);
  const pinnedTabKeys = new Set<SidebarWorkItemKey>(pinnedTabs.map((tab) => `tab:${tab.tabId}` as const));

  const itemByKey = new Map<SidebarWorkItemKey, SidebarWorkItem>();
  for (const tab of tabs) itemByKey.set(`tab:${tab.tabId}`, { kind: "tab", tab });
  for (const thread of chats) itemByKey.set(`chat:${thread.id}`, { kind: "chat", thread });
  if (hasDraft) itemByKey.set("draft", { kind: "draft" });

  // Default seed order (when no custom order matches yet): pinned tabs → draft → newest chats first → regular tabs.
  const chatsNewestFirst = [...chats].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const defaultOrder: SidebarWorkItemKey[] = [
    ...pinnedTabs.map((t): SidebarWorkItemKey => `tab:${t.tabId}`),
    ...(hasDraft ? (["draft"] as const) : []),
    ...chatsNewestFirst.map((c): SidebarWorkItemKey => `chat:${c.id}`),
    ...regularTabs.map((t): SidebarWorkItemKey => `tab:${t.tabId}`),
  ];

  const saved = state.sidebarWorkOrder ?? [];
  const placed: SidebarWorkItemKey[] = [];
  const placedSet = new Set<SidebarWorkItemKey>();
  for (const key of saved) {
    if (itemByKey.has(key) && !placedSet.has(key)) {
      placed.push(key);
      placedSet.add(key);
    }
  }

  let unifiedKeys: SidebarWorkItemKey[];
  if (placed.length === 0) {
    unifiedKeys = defaultOrder;
  } else {
    const newPinned: SidebarWorkItemKey[] = [];
    const newUnpinned: SidebarWorkItemKey[] = [];
    for (const key of defaultOrder) {
      if (placedSet.has(key)) continue;
      if (pinnedTabKeys.has(key)) newPinned.push(key);
      else newUnpinned.push(key);
    }
    let splitAt = 0;
    while (splitAt < placed.length && pinnedTabKeys.has(placed[splitAt]!)) splitAt++;
    unifiedKeys = [
      ...placed.slice(0, splitAt),
      ...newPinned,
      ...newUnpinned,
      ...placed.slice(splitAt),
    ];
  }

  const items = unifiedKeys.map((key) => itemByKey.get(key)!);
  const filter = opts.filter ?? "all";
  const visibleRows = items.filter((item) => {
    if (filter === "tabs" || opts.chatsCollapsed) {
      if (item.kind !== "tab") return false;
    }
    if (filter === "chats" || opts.tabsCollapsed) {
      if (item.kind === "tab") return false;
    }
    return true;
  });

  // Keep `tabs` and `chats` aligned with unified order for callers that read them directly.
  const orderedTabs = items.filter((item): item is { kind: "tab"; tab: PodBrowserTab } => item.kind === "tab").map((item) => item.tab);
  const orderedChats = items.filter((item): item is { kind: "chat"; thread: Thread } => item.kind === "chat").map((item) => item.thread);

  const hasUnread = [...unreadIds].some((id) => listedIds.has(id) || onTabRow.has(id));
  return { tabs: orderedTabs, chats: orderedChats, hasDraft, items, visibleRows, hiddenAttachedIds, hasUnread };
}

/**
 * Find the current index inside `visibleRows` (or -1 if a Top Place like Board / Slack is active).
 */
export function activeSidebarWorkIndex(
  visibleRows: readonly SidebarWorkItem[],
  state: { section: string; activeBrowserTabId?: number; threadId?: ThreadId; chatDraft?: boolean },
): number {
  if (state.section === "browser" && state.activeBrowserTabId !== undefined) {
    return visibleRows.findIndex((item) => item.kind === "tab" && item.tab.tabId === state.activeBrowserTabId);
  }
  if (state.section === "agents") {
    if (state.chatDraft) return visibleRows.findIndex((item) => item.kind === "draft");
    if (state.threadId) return visibleRows.findIndex((item) => item.kind === "chat" && item.thread.id === state.threadId);
  }
  return -1;
}

/** Step up (-1) or down (+1) through `visibleRows` cleanly, wrapping around. */
export function stepSidebarWorkItem(
  visibleRows: readonly SidebarWorkItem[],
  currentIndex: number,
  delta: 1 | -1,
): SidebarWorkItem | undefined {
  if (!visibleRows.length) return undefined;
  if (currentIndex < 0) return delta === 1 ? visibleRows[0] : visibleRows.at(-1);
  return visibleRows[(currentIndex + delta + visibleRows.length) % visibleRows.length];
}

/**
 * Direct 1-chord sidebar modifier: `Control` (`⌃1–9`) on macOS (safe in text fields and off by default in
 * Mission Control), `Alt` (`Alt+1–9`) on Windows/Linux (where `Ctrl+1–9` drives the fixed top bar).
 */
export const sidebarNumberModifierKey = (mac: boolean): "Control" | "Alt" => (mac ? "Control" : "Alt");

export function isSidebarNumberShortcut(
  event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey?: boolean },
  mac: boolean,
): number | undefined {
  if (event.shiftKey) return undefined;
  const active = mac
    ? event.ctrlKey && !event.metaKey && !event.altKey
    : event.altKey && !event.ctrlKey && !event.metaKey;
  if (!active) return undefined;
  const n = Number(event.key);
  return Number.isInteger(n) && n >= 1 && n <= 9 ? n - 1 : undefined;
}

export function sidebarModifierHeldAfter(
  event: { type: string; key: string; ctrlKey: boolean; altKey?: boolean; metaKey: boolean },
  mac: boolean,
): boolean {
  const keyName = sidebarNumberModifierKey(mac);
  const altKey = Boolean(event.altKey);
  if (event.type === "keyup" && event.key === keyName) return false;
  if (event.type === "keydown" && event.key === keyName) {
    return mac ? !event.metaKey && !altKey : !event.ctrlKey && !event.metaKey;
  }
  return mac ? event.ctrlKey && !event.metaKey && !altKey : altKey && !event.ctrlKey && !event.metaKey;
}

/** `⌥⌘↑` / `⌥⌘↓` or `⇧⌘[` / `⇧⌘]` on macOS (Alt+Ctrl+↑/↓ or Ctrl+Shift+[/] elsewhere): step through unified Tabs & Chats. */
export function sidebarStepDelta(
  event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean },
  mac: boolean,
): 1 | -1 | undefined {
  const primary = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!primary) return undefined;
  if (event.altKey && !event.shiftKey) {
    if (event.key === "ArrowUp") return -1;
    if (event.key === "ArrowDown") return 1;
  }
  if (event.shiftKey && !event.altKey) {
    if (event.key === "[" || event.key === "{") return -1;
    if (event.key === "]" || event.key === "}") return 1;
  }
  return undefined;
}

/** `⇧⌘U` (macOS) / `Ctrl+Shift+U` (elsewhere): jump straight to the next waiting item. */
export function isNextWaitingShortcut(
  event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean },
  mac: boolean,
): boolean {
  if (event.altKey || !event.shiftKey || event.key.toLowerCase() !== "u") return false;
  return mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

export interface WaitingSummary {
  count: number;
  targets: { threadId: ThreadId; attached?: AttachedChatRecord }[];
}

/** Collect every thread currently waiting on owner input (pending secrets + waiting T3 watches in dev mode). */
export function collectWaitingTargets(state: {
  threads: readonly Thread[];
  secretRequests: readonly Pick<SecretRequest, "threadId" | "taskId" | "status" | "createdAt">[];
  t3Watches?: readonly T3CodeWatch[];
  attachedChats: AttachedChatsMap;
  developerMode?: boolean;
}): WaitingSummary {
  const seen = new Set<ThreadId>();
  const targets: { threadId: ThreadId; attached?: AttachedChatRecord }[] = [];
  const attachedByThread = new Map<ThreadId, AttachedChatRecord>();
  for (const rec of Object.values(state.attachedChats)) {
    for (const id of rec.threadIds) attachedByThread.set(id, rec);
  }
  const add = (threadId: ThreadId) => {
    if (seen.has(threadId)) return;
    seen.add(threadId);
    const attached = attachedByThread.get(threadId);
    targets.push({ threadId, ...(attached && { attached }) });
  };

  const pending = [...state.secretRequests]
    .filter((req) => req.status === "pending")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const req of pending) {
    const thread = state.threads.find((t) => t.id === req.threadId)
      ?? (req.taskId ? state.threads.find((t) => t.taskId === req.taskId && t.status !== "archived") : undefined);
    if (thread) add(thread.id);
  }
  if (state.developerMode && state.t3Watches?.length) {
    for (const id of waitingT3ThreadIds({ t3Watches: state.t3Watches })) add(id);
  }
  return { count: targets.length, targets };
}
