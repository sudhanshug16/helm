import { isCanonicalProjectThread, isTerminalRunStatus, type AgentRun, type PodBrowserTab, type SecretRequest, type T3CodeWatch, type Thread, type ThreadId, type WebApp } from "@helm/protocol";
import { sortTabs } from "./browser";
import { hiddenAttachedThreadIds, type AttachedChatRecord, type AttachedChatsMap } from "./attached-chats";
import { isListedChat } from "./chat-list";
import { hasSavedOpenChatTabs, resolveOpenChatTabs } from "./open-chat-tabs";
import {
  hiddenPlaceSplitThreadIds, isSidebarSplitGroup, MAIN_CHAT_DRAFT_ID, type SplitGroup, type SplitPaneTarget,
} from "./split-tabs";
import { waitingT3ThreadIds } from "./t3-watches";

export type SidebarSingleWorkItem =
  | { kind: "tab"; tab: PodBrowserTab }
  | { kind: "chat"; thread: Thread }
  | { kind: "draft"; draftId?: string }
  | { kind: "picker"; pickerId: string };

export type SidebarWorkItem =
  | SidebarSingleWorkItem
  | { kind: "split"; group: SplitGroup; left: SidebarSingleWorkItem; right: SidebarSingleWorkItem };

export type SidebarWorkItemKey = `tab:${number}` | `chat:${ThreadId}` | "draft" | `split:${string}`;
export type SidebarWorkFilter = "all" | "tabs" | "chats";

export const SIDEBAR_WORK_ORDER_KEY = "helm.sidebarWorkOrder.v1";

export function sidebarWorkItemKey(item: SidebarWorkItem): SidebarWorkItemKey {
  if (item.kind === "tab") return `tab:${item.tab.tabId}`;
  if (item.kind === "chat") return `chat:${item.thread.id}`;
  if (item.kind === "split") return `split:${item.group.id}`;
  return "draft";
}

export function isValidSidebarWorkItemKey(value: unknown): value is SidebarWorkItemKey {
  if (typeof value !== "string") return false;
  if (value === "draft") return true;
  if (value.startsWith("tab:")) {
    const n = Number(value.slice(4));
    return Number.isInteger(n) && n >= 0;
  }
  if (value.startsWith("split:")) return value.length > 6;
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
  /** Current main section (`"agents"`, `"browser"`, `"board"`, etc.) — prevents inactive `threadId` from sticking in sidebar after tidy/archive. */
  section?: string;
  threadId?: ThreadId;
  chatDraft?: boolean;
  runs: readonly Pick<AgentRun, "threadId" | "status">[];
  secretRequests: readonly Pick<SecretRequest, "threadId" | "taskId" | "status" | "createdAt">[];
  attachedChats: AttachedChatsMap;
  /** Active Split Tabs (sidebar pairs collapse into one paired tile; place-anchored chats stay with their place). */
  splitGroups?: readonly SplitGroup[];
  /** Persisted unified drag order across Browser tabs, standalone Chats, and Split tiles. */
  sidebarWorkOrder?: readonly SidebarWorkItemKey[];
  /** Pinned top-bar project IDs (keeps canonical project threads from duplicating top-bar tiles unless open). */
  pinnedProjectIds?: ReadonlySet<string>;
  /** Pinned top-bar chat thread IDs (keeps pinned chats from duplicating top-bar tiles in the sidebar). */
  pinnedChatIds?: ReadonlySet<string>;
}

/** Replace one key in `order` with one or more replacement keys at the exact same slot (deduped). */
export function replaceWorkKey(
  order: readonly SidebarWorkItemKey[],
  targetKey: SidebarWorkItemKey,
  replacements: readonly SidebarWorkItemKey[],
): SidebarWorkItemKey[] {
  const replaceSet = new Set(replacements);
  const idx = order.indexOf(targetKey);
  if (idx === -1) {
    const out = [...order];
    for (const r of replacements) if (!out.includes(r)) out.push(r);
    return out;
  }
  const before = order.slice(0, idx).filter((k) => !replaceSet.has(k));
  const after = order.slice(idx + 1).filter((k) => !replaceSet.has(k));
  return [...before, ...replacements, ...after];
}

function resolveSidebarSplitHalf(
  pane: SplitPaneTarget,
  tabById: ReadonlyMap<number, PodBrowserTab>,
  threadById: ReadonlyMap<ThreadId, Thread>,
): SidebarSingleWorkItem | undefined {
  if (pane.kind === "tab") {
    const tab = tabById.get(pane.tabId);
    return tab ? { kind: "tab", tab } : undefined;
  }
  if (pane.kind === "chat") {
    const thread = threadById.get(pane.threadId);
    return thread ? { kind: "chat", thread } : undefined;
  }
  if (pane.kind === "draft") {
    return { kind: "draft", draftId: pane.draftId };
  }
  if (pane.kind === "picker") {
    return { kind: "picker", pickerId: pane.pickerId };
  }
  return undefined;
}

function singleWorkItemKey(item: SidebarSingleWorkItem): SidebarWorkItemKey | undefined {
  if (item.kind === "tab") return `tab:${item.tab.tabId}`;
  if (item.kind === "chat") return `chat:${item.thread.id}`;
  if (item.kind === "picker") return undefined;
  return !item.draftId || item.draftId === MAIN_CHAT_DRAFT_ID ? "draft" : undefined;
}

/**
 * Resolve the unified sidebar list where Browser Tabs, standalone Chats, and paired Split Tiles
 * live side-by-side as equal, freely reorderable peers, driving `⌃1–9` and `⌥⌘↑/↓` directly.
 *
 * Ordering rules:
 * - Pinned tabs start at the top on initial seed, followed by active standalone chats (so chats
 *   are immediately reachable in `⌃1–9` even with 10+ browser tabs open), then regular tabs.
 * - Paired sidebar splits collapse both halves into ONE `kind: "split"` row occupying ONE `⌃N` slot
 *   at the earliest saved position of the split or either half.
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
  const tabById = new Map(tabs.map((tab) => [tab.tabId, tab]));
  const splitGroups = state.splitGroups ?? [];
  const hiddenAttachedIds = hiddenAttachedThreadIds(
    state.attachedChats,
    state.browserTabs,
    state.webApps,
    state.runs,
    state.secretRequests,
  );
  for (const id of hiddenPlaceSplitThreadIds(splitGroups)) hiddenAttachedIds.add(id);

  // Every unread chat the Dock badge counts needs a row (see `dockBadgeCount`). One attached to an open tab
  // shows on that tab; one attached to an app, or left behind by a closed tab, has no row of its own.
  const unreadIds = new Set(state.threads.filter((thread) => thread.unreadCount > 0 && isListedChat(thread)).map((thread) => thread.id));
  const openTabIds = new Set(tabs.map((tab) => tab.tabId));
  const onTabRow = new Set(Object.values(state.attachedChats)
    .filter((rec) => rec.kind === "tab" && rec.tabId !== undefined && openTabIds.has(rec.tabId))
    .map((rec) => rec.threadId));
  for (const id of unreadIds) if (!onTabRow.has(id)) hiddenAttachedIds.delete(id);
  // A pinned project's or pinned chat's top-bar tile already shows the unread/running dot.
  const onPinnedTile = (thread: Thread) =>
    (isCanonicalProjectThread(thread) && !!state.pinnedProjectIds?.has(thread.projectId!))
    || !!state.pinnedChatIds?.has(thread.id);

  // Filter eligible threads for standalone Chats (exclude attached & place-anchored split chats so nothing duplicates).
  const eligibleThreads = state.threads.filter((thread) => !hiddenAttachedIds.has(thread.id));
  const byId = new Map(eligibleThreads.map((thread) => [thread.id, thread]));
  const allThreadsById = new Map(state.threads.map((thread) => [thread.id, thread]));
  const viewingActiveThread = state.section === undefined || state.section === "agents";
  const activeStandaloneId = viewingActiveThread && state.threadId && byId.has(state.threadId) ? state.threadId : undefined;
  const openIds = resolveOpenChatTabs(
    state.openChatTabs,
    eligibleThreads,
    activeStandaloneId,
    Boolean(state.chatDraft),
    undefined,
    { allowEmpty: hasSavedOpenChatTabs() },
  );
  const chats = openIds
    .map((id) => byId.get(id))
    .filter((thread): thread is Thread => !!thread && (!onPinnedTile(thread) || (thread.id === activeStandaloneId && !state.pinnedChatIds?.has(thread.id))));

  // Ensure any thread participating in a sidebar split group, or any live/waiting/unread standalone thread, surfaces cleanly.
  const listedIds = new Set(chats.map((chat) => chat.id));
  for (const group of splitGroups) {
    if (!isSidebarSplitGroup(group)) continue;
    for (const half of [group.left, group.right]) {
      if (half.kind === "chat" && !listedIds.has(half.threadId)) {
        const thread = allThreadsById.get(half.threadId);
        if (thread) {
          chats.unshift(thread);
          listedIds.add(thread.id);
        }
      }
    }
  }

  // Ensure any live/waiting unattached standalone thread surfaces so running work is visible.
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

  // Resolve live sidebar SplitGroups (`tab/chat/draft` paired with `tab/chat/draft`) into single paired rows.
  const pairedSingleKeys = new Set<SidebarWorkItemKey>();
  const splitItems: { key: SidebarWorkItemKey; item: Extract<SidebarWorkItem, { kind: "split" }>; memberKeys: SidebarWorkItemKey[]; pinned: boolean }[] = [];
  for (const group of splitGroups) {
    if (!isSidebarSplitGroup(group)) continue;
    const left = resolveSidebarSplitHalf(group.left, tabById, allThreadsById);
    const right = resolveSidebarSplitHalf(group.right, tabById, allThreadsById);
    if (!left || !right) continue;
    const lk = singleWorkItemKey(left);
    const rk = singleWorkItemKey(right);
    if (lk && pairedSingleKeys.has(lk)) continue;
    if (rk && pairedSingleKeys.has(rk)) continue;
    const memberKeys: SidebarWorkItemKey[] = [];
    if (lk) { pairedSingleKeys.add(lk); memberKeys.push(lk); }
    if (rk) { pairedSingleKeys.add(rk); memberKeys.push(rk); }
    const pinned = (left.kind === "tab" && left.tab.pinned) || (right.kind === "tab" && right.tab.pinned);
    splitItems.push({
      key: `split:${group.id}`,
      item: { kind: "split", group, left, right },
      memberKeys,
      pinned,
    });
  }

  // Build unified lookup of every live top-level sidebar row.
  const pinnedTabs = tabs.filter((tab) => tab.pinned && !pairedSingleKeys.has(`tab:${tab.tabId}`));
  const regularTabs = tabs.filter((tab) => !tab.pinned && !pairedSingleKeys.has(`tab:${tab.tabId}`));
  const standaloneChats = chats.filter((chat) => !pairedSingleKeys.has(`chat:${chat.id}`));
  const standaloneDraft = hasDraft && !pairedSingleKeys.has("draft");

  const pinnedKeys = new Set<SidebarWorkItemKey>([
    ...pinnedTabs.map((tab): SidebarWorkItemKey => `tab:${tab.tabId}`),
    ...splitItems.filter((s) => s.pinned).map((s) => s.key),
  ]);

  const itemByKey = new Map<SidebarWorkItemKey, SidebarWorkItem>();
  for (const tab of tabs) {
    const key: SidebarWorkItemKey = `tab:${tab.tabId}`;
    if (!pairedSingleKeys.has(key)) itemByKey.set(key, { kind: "tab", tab });
  }
  for (const thread of standaloneChats) {
    itemByKey.set(`chat:${thread.id}`, { kind: "chat", thread });
  }
  if (standaloneDraft) itemByKey.set("draft", { kind: "draft", draftId: MAIN_CHAT_DRAFT_ID });
  const memberToSplitKey = new Map<SidebarWorkItemKey, SidebarWorkItemKey>();
  for (const s of splitItems) {
    itemByKey.set(s.key, s.item);
    for (const mk of s.memberKeys) memberToSplitKey.set(mk, s.key);
  }

  // Default seed order (when no custom order matches yet): pinned items → draft → newest chats & splits → regular tabs.
  const chatsNewestFirst = [...standaloneChats].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const defaultOrder: SidebarWorkItemKey[] = [
    ...pinnedTabs.map((t): SidebarWorkItemKey => `tab:${t.tabId}`),
    ...splitItems.filter((s) => s.pinned).map((s) => s.key),
    ...(standaloneDraft ? (["draft"] as const) : []),
    ...splitItems.filter((s) => !s.pinned).map((s) => s.key),
    ...chatsNewestFirst.map((c): SidebarWorkItemKey => `chat:${c.id}`),
    ...regularTabs.map((t): SidebarWorkItemKey => `tab:${t.tabId}`),
  ];

  const saved = state.sidebarWorkOrder ?? [];
  const placed: SidebarWorkItemKey[] = [];
  const placedSet = new Set<SidebarWorkItemKey>();
  for (const rawKey of saved) {
    const key = itemByKey.has(rawKey) ? rawKey : memberToSplitKey.get(rawKey);
    if (key && itemByKey.has(key) && !placedSet.has(key)) {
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
      if (pinnedKeys.has(key)) newPinned.push(key);
      else newUnpinned.push(key);
    }
    let splitAt = 0;
    while (splitAt < placed.length && pinnedKeys.has(placed[splitAt]!)) splitAt++;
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
    const hasTab = item.kind === "tab" || (item.kind === "split" && (item.left.kind === "tab" || item.right.kind === "tab"));
    const hasChat = item.kind !== "tab" && (item.kind !== "split" || item.left.kind !== "tab" || item.right.kind !== "tab");
    if (filter === "tabs" || opts.chatsCollapsed) {
      if (!hasTab) return false;
    }
    if (filter === "chats" || opts.tabsCollapsed) {
      if (!hasChat) return false;
    }
    return true;
  });

  // Keep `tabs` and `chats` aligned with unified order for callers that read them directly (including halves inside splits).
  const orderedTabs: PodBrowserTab[] = [];
  const orderedChats: Thread[] = [];
  for (const item of items) {
    if (item.kind === "tab") orderedTabs.push(item.tab);
    else if (item.kind === "chat") orderedChats.push(item.thread);
    else if (item.kind === "split") {
      for (const half of [item.left, item.right]) {
        if (half.kind === "tab") orderedTabs.push(half.tab);
        else if (half.kind === "chat") orderedChats.push(half.thread);
      }
    }
  }

  const hasUnread = [...unreadIds].some((id) => listedIds.has(id) || onTabRow.has(id));
  return { tabs: orderedTabs, chats: orderedChats, hasDraft, items, visibleRows, hiddenAttachedIds, hasUnread };
}

function singleItemMatchesActive(
  item: SidebarSingleWorkItem,
  state: { section: string; activeBrowserTabId?: number; threadId?: ThreadId; chatDraft?: boolean },
): boolean {
  if (state.section === "browser" && state.activeBrowserTabId !== undefined) {
    return item.kind === "tab" && item.tab.tabId === state.activeBrowserTabId;
  }
  if (state.section === "agents") {
    if (state.chatDraft) return item.kind === "draft";
    if (state.threadId) return item.kind === "chat" && item.thread.id === state.threadId;
  }
  return false;
}

/**
 * Find the current index inside `visibleRows` (or -1 if a Top Place like Board / Slack is active).
 */
export function activeSidebarWorkIndex(
  visibleRows: readonly SidebarWorkItem[],
  state: { section: string; activeBrowserTabId?: number; threadId?: ThreadId; chatDraft?: boolean; activeSplitGroupId?: string },
): number {
  if (state.activeSplitGroupId) {
    const bySplit = visibleRows.findIndex((item) => item.kind === "split" && item.group.id === state.activeSplitGroupId);
    if (bySplit >= 0) return bySplit;
  }
  return visibleRows.findIndex((item) => {
    if (item.kind === "split") {
      return singleItemMatchesActive(item.left, state) || singleItemMatchesActive(item.right, state);
    }
    return singleItemMatchesActive(item, state);
  });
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
