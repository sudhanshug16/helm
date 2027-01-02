import {
  chatPreview,
  isListedChat,
  searchSnippet,
  waitingChatIds,
  type AgentRole,
  type AgentRun,
  type SecretRequest,
  type Thread,
  type ThreadId,
  type ThreadMessage,
  type ThreadSearchHit,
} from "@helm/protocol";
import type { OutboxEntry } from "./outbox";

export type ChatFilter = "active" | "unread" | "archived";

export type ChatGroupKey =
  | "needs_you"
  | "working"
  | "today"
  | "yesterday"
  | "this_week"
  | "older";

export const CHAT_GROUP_ORDER: readonly ChatGroupKey[] = [
  "needs_you",
  "working",
  "today",
  "yesterday",
  "this_week",
  "older",
];

export const CHAT_GROUP_LABELS: Record<ChatGroupKey, string> = {
  needs_you: "Needs you",
  working: "Working",
  today: "Today",
  yesterday: "Yesterday",
  this_week: "This week",
  older: "Older",
};

export type ChatRowStateKind = "needs_you" | "waits" | "working" | "failed" | "unread" | "idle";

export interface ChatRowModel {
  readonly kind: "thread";
  readonly key: string;
  readonly thread: Thread;
  readonly group: ChatGroupKey;
  readonly title: string;
  readonly timeLabel: string;
  /** Cleaned last words for line 2 (prefixed with speaker only when not written by the owner). */
  readonly snippet: string;
  readonly stateKind: ChatRowStateKind;
  readonly stateLabel: string;
  readonly unread: boolean;
  readonly canArchive: boolean;
}

export interface ChatGroupHeaderModel {
  readonly kind: "group";
  readonly key: string;
  readonly group: ChatGroupKey;
  readonly label: string;
}

export type ChatListItem = ChatGroupHeaderModel | ChatRowModel;

/** Lightweight list structure entry for fine-grained per-row rendering (`useThreadRow`). */
export type ChatListSlot =
  | ChatGroupHeaderModel
  | {
      readonly kind: "thread";
      readonly key: string;
      readonly threadId: ThreadId;
      readonly group: ChatGroupKey;
      readonly updatedAt: string;
    };

/** Short compact relative time for chat rows (keeps `now` / `5m` / `3h` / `Yesterday` / weekday / date). */
export function formatRowTime(iso: string | undefined, nowMs = Date.now()): string {
  if (!iso) return "";
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "";
  const diffSec = Math.max(0, Math.round((nowMs - then) / 1000));
  if (diffSec < 60) return "now";
  const mins = Math.round(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.round(mins / 60);
  if (hours < 24) {
    const startOfToday = startOfLocalDay(nowMs);
    if (then >= startOfToday) return `${hours}h`;
  }
  const startOfToday = startOfLocalDay(nowMs);
  const startOfYesterday = startOfToday - 86_400_000;
  if (then >= startOfYesterday && then < startOfToday) return "Yesterday";
  const days = Math.floor((startOfToday - startOfLocalDay(then)) / 86_400_000);
  if (days >= 1 && days < 7) {
    return new Date(then).toLocaleDateString(undefined, { weekday: "short" });
  }
  const d = new Date(then);
  const sameYear = d.getFullYear() === new Date(nowMs).getFullYear();
  return d.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "2-digit" });
}

function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function timeGroupFor(iso: string | undefined, nowMs = Date.now()): "today" | "yesterday" | "this_week" | "older" {
  const then = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(then)) return "older";
  const today = startOfLocalDay(nowMs);
  if (then >= today) return "today";
  const yesterday = today - 86_400_000;
  if (then >= yesterday) return "yesterday";
  const weekAgo = today - 6 * 86_400_000;
  if (then >= weekAgo) return "this_week";
  return "older";
}

export interface BuildChatListInput {
  readonly threads: readonly Thread[];
  readonly filter: ChatFilter;
  readonly activeRuns: Readonly<Record<string, AgentRun>>;
  readonly lastRuns: Readonly<Record<string, AgentRun>>;
  readonly pendingSecrets: readonly SecretRequest[];
  readonly outbox: readonly OutboxEntry[];
  readonly roles: readonly AgentRole[];
  readonly pauseFor: (run: AgentRun) => { checking: boolean; text: string } | undefined;
  readonly localLatestFor?: (threadId: ThreadId) => ThreadMessage | undefined;
  readonly nowMs?: number;
}

function formatSnippetLine(opts: {
  thread: Thread;
  localLatest?: ThreadMessage;
  unsent?: OutboxEntry;
  roleName?: string;
  scheduleWords?: string;
}): string {
  const { thread, localLatest, unsent, roleName, scheduleWords } = opts;
  if (unsent) {
    const clean = unsent.content.replace(/\s+/g, " ").trim();
    if (clean) return clean.slice(0, 140);
    if (unsent.files.length) return unsent.files.length === 1 ? "Attachment" : `${unsent.files.length} attachments`;
  }

  // Prefer server-computed lastMessage (zero SQLite roundtrips during list scroll/fling!).
  // Only fall back to local SQLite message when lastMessage is missing or localLatest is explicitly newer.
  if (localLatest && (!thread.lastMessage || localLatest.createdAt > thread.updatedAt)) {
    const preview = chatPreview({ thread, latestMessage: localLatest });
    if (preview.line) {
      return withSpeakerPrefix(preview.line, localLatest.authorType, localLatest.authorName, roleName);
    }
  }

  if (thread.lastMessage?.text) {
    return withSpeakerPrefix(
      thread.lastMessage.text,
      thread.lastMessage.authorType,
      thread.lastMessage.authorName,
      roleName,
    );
  }

  if (localLatest) {
    const preview = chatPreview({ thread, latestMessage: localLatest });
    if (preview.line) {
      return withSpeakerPrefix(preview.line, localLatest.authorType, localLatest.authorName, roleName);
    }
  }

  if (thread.firstQuestion) {
    return searchSnippet(thread.firstQuestion, [], 140);
  }
  if (scheduleWords?.trim()) {
    return scheduleWords.trim();
  }
  return "";
}

/**
 * Prefix the last words with who said it ONLY when it was not the person (owner) and not an
 * internal system note.
 */
export function withSpeakerPrefix(
  text: string,
  authorType: ThreadMessage["authorType"],
  authorName?: string,
  fallbackRoleName?: string,
): string {
  const clean = text.trim();
  if (!clean) return "";
  if (authorType === "owner" || authorType === "system") return clean;
  const speaker = authorName?.trim() || fallbackRoleName?.trim() || "Helm";
  return `${speaker}: ${clean}`;
}

/** Derive one row's display model from its fine-grained `useThreadRow(threadId)` slice. */
export function buildSingleRowModel(input: {
  readonly thread: Thread;
  readonly group: ChatGroupKey;
  readonly activeRun?: AgentRun;
  readonly lastRun?: AgentRun;
  readonly pendingSecrets: readonly SecretRequest[];
  readonly unsent?: OutboxEntry;
  readonly pause?: { checking: boolean; text: string };
  readonly roleName?: string;
  readonly scheduleWords?: string;
  readonly localLatest?: ThreadMessage;
  readonly nowMs?: number;
}): ChatRowModel {
  const nowMs = input.nowMs ?? Date.now();
  const { thread, activeRun, lastRun, pendingSecrets, unsent, pause, roleName, scheduleWords } = input;
  const threadRuns = [activeRun, lastRun].filter((r): r is AgentRun => Boolean(r));
  const preview = chatPreview({
    thread,
    runs: threadRuns,
    secretRequests: [...pendingSecrets],
    now: nowMs,
  });
  const title = preview.title === "Untitled chat" ? "New chat" : preview.title;
  const needsYou = preview.status === "waiting" || pendingSecrets.length > 0 || activeRun?.status === "waiting_input";

  let stateKind: ChatRowStateKind = "idle";
  let stateLabel = "";
  if (needsYou) {
    stateKind = "needs_you";
    stateLabel = "Needs you";
  } else if (unsent?.state === "failed" || preview.status === "failed") {
    stateKind = "failed";
    stateLabel = "Failed";
  } else if (pause || unsent?.state === "waiting") {
    stateKind = "waits";
    stateLabel = "Waits";
  } else if (activeRun || unsent?.state === "sending") {
    stateKind = "working";
    stateLabel = "Working";
  } else if (preview.status === "missed") {
    stateKind = "failed";
    stateLabel = "Missed";
  } else if (thread.unreadCount > 0) {
    stateKind = "unread";
    stateLabel = "";
  }

  const snippet = formatSnippetLine({
    thread,
    localLatest: !thread.lastMessage ? input.localLatest : undefined,
    unsent,
    roleName,
    scheduleWords,
  });

  return {
    kind: "thread",
    key: `thread:${thread.id}`,
    thread,
    group: input.group,
    title,
    timeLabel: formatRowTime(thread.updatedAt, nowMs),
    snippet,
    stateKind,
    stateLabel,
    unread: thread.unreadCount > 0,
    canArchive: thread.kind !== "role_main",
  };
}

/**
 * Build lightweight list slots (`group` headers + `threadId` slots) from fine-grained `useThreadIds`
 * + active runs / pending secrets / outbox, without running per-row SQLite reads.
 */
export function buildChatListSlots(input: {
  readonly ids: readonly ThreadId[];
  readonly getThread: (id: ThreadId) => Thread | undefined;
  readonly filter: ChatFilter;
  readonly activeRuns: Readonly<Record<string, AgentRun>>;
  readonly pendingSecrets: readonly SecretRequest[];
  readonly outbox: readonly OutboxEntry[];
  readonly nowMs?: number;
}): ChatListSlot[] {
  const nowMs = input.nowMs ?? Date.now();
  const status = input.filter === "archived" ? "archived" : "active";
  const threads: Thread[] = [];
  for (const id of input.ids) {
    const t = input.getThread(id);
    if (!t) continue;
    const ok = status === "archived"
      ? !t.handoff && t.kind !== "system_internal"
      : isListedChat(t);
    if (!ok) continue;
    if (input.filter === "unread" && t.unreadCount <= 0) continue;
    threads.push(t);
  }
  if (threads.length === 0) return [];

  const activeRunsList = Object.values(input.activeRuns);
  const waitingIds = waitingChatIds({
    threads,
    runs: activeRunsList,
    secretRequests: [...input.pendingSecrets],
  });
  const outboxActive = new Set<string>();
  for (const entry of input.outbox) {
    if (entry.state === "waiting" || entry.state === "sending") outboxActive.add(entry.threadId);
  }

  const grouped = new Map<ChatGroupKey, { threadId: ThreadId; updatedAt: string }[]>();
  for (const key of CHAT_GROUP_ORDER) grouped.set(key, []);

  for (const thread of threads) {
    let group: ChatGroupKey;
    if (input.filter === "active") {
      const activeRun = input.activeRuns[thread.id];
      if (waitingIds.has(thread.id) || activeRun?.status === "waiting_input") {
        group = "needs_you";
      } else if (activeRun || outboxActive.has(thread.id)) {
        group = "working";
      } else {
        group = timeGroupFor(thread.updatedAt, nowMs);
      }
    } else {
      group = timeGroupFor(thread.updatedAt, nowMs);
    }
    grouped.get(group)!.push({ threadId: thread.id, updatedAt: thread.updatedAt });
  }

  const slots: ChatListSlot[] = [];
  for (const groupKey of CHAT_GROUP_ORDER) {
    const rows = grouped.get(groupKey)!;
    if (rows.length === 0) continue;
    slots.push({
      kind: "group",
      key: `group:${groupKey}`,
      group: groupKey,
      label: CHAT_GROUP_LABELS[groupKey],
    });
    for (const row of rows) {
      slots.push({
        kind: "thread",
        key: `thread:${row.threadId}`,
        threadId: row.threadId,
        group: groupKey,
        updatedAt: row.updatedAt,
      });
    }
  }
  return slots;
}

export function buildChatListItems(input: BuildChatListInput): ChatListItem[] {
  const nowMs = input.nowMs ?? Date.now();
  const status = input.filter === "archived" ? "archived" : "active";
  const listed = input.threads.filter((thread) =>
    status === "archived"
      ? !thread.handoff && thread.kind !== "system_internal"
      : isListedChat(thread),
  );
  const filtered = listed.filter((thread) => input.filter !== "unread" || thread.unreadCount > 0);
  if (filtered.length === 0) return [];

  const allRunsMap = new Map<string, AgentRun>();
  for (const run of Object.values(input.lastRuns)) allRunsMap.set(run.id, run);
  for (const run of Object.values(input.activeRuns)) allRunsMap.set(run.id, run);
  const allRuns = [...allRunsMap.values()];

  const waitingIds = waitingChatIds({
    threads: filtered,
    runs: allRuns,
    secretRequests: [...input.pendingSecrets],
  });
  const roleById = new Map(input.roles.map((r) => [r.id, r]));
  const outboxByThread = new Map<string, OutboxEntry>();
  for (const entry of input.outbox) outboxByThread.set(entry.threadId, entry);

  const grouped = new Map<ChatGroupKey, ChatRowModel[]>();
  for (const key of CHAT_GROUP_ORDER) grouped.set(key, []);

  for (const thread of filtered) {
    const role = roleById.get(thread.roleId);
    const activeRun = input.activeRuns[thread.id];
    const lastRun = input.lastRuns[thread.id];
    const unsent = outboxByThread.get(thread.id);
    const pause = activeRun ? input.pauseFor(activeRun) : undefined;
    const threadSecrets = input.pendingSecrets.filter(
      (req) => req.status === "pending" && (req.threadId === thread.id || (Boolean(thread.taskId) && req.taskId === thread.taskId)),
    );
    const needsYou = waitingIds.has(thread.id) || activeRun?.status === "waiting_input" || threadSecrets.length > 0;

    let group: ChatGroupKey;
    if (input.filter === "active") {
      if (needsYou) group = "needs_you";
      else if (activeRun || pause || unsent?.state === "waiting" || unsent?.state === "sending") group = "working";
      else group = timeGroupFor(thread.updatedAt, nowMs);
    } else {
      group = timeGroupFor(thread.updatedAt, nowMs);
    }

    const row = buildSingleRowModel({
      thread,
      group,
      activeRun,
      lastRun,
      pendingSecrets: threadSecrets,
      unsent,
      pause,
      roleName: role?.name,
      localLatest: !thread.lastMessage ? input.localLatestFor?.(thread.id) : undefined,
      nowMs,
    });
    grouped.get(group)!.push(row);
  }

  const items: ChatListItem[] = [];
  for (const groupKey of CHAT_GROUP_ORDER) {
    const rows = grouped.get(groupKey)!;
    if (rows.length === 0) continue;
    items.push({
      kind: "group",
      key: `group:${groupKey}`,
      group: groupKey,
      label: CHAT_GROUP_LABELS[groupKey],
    });
    for (const row of rows) items.push(row);
  }
  return items;
}

/* ------------------------------------------------------------------------ */
/* Stable order lock (no row moves under finger or while scrolled)          */
/* ------------------------------------------------------------------------ */

export interface OrderLockSnapshot {
  /** Ordered thread IDs in the locked layout. */
  readonly order: readonly string[];
  /** Group each thread was placed in when locked. */
  readonly groupById: ReadonlyMap<string, ChatGroupKey>;
  /** Newest `updatedAt` among locked rows (so older rows paging onto the bottom never count as "new"). */
  readonly newestUpdatedAt: string;
  /** Filter the snapshot belongs to (changing filter always resets the lock). */
  readonly filter: ChatFilter;
}

type LockableEntry = ChatListItem | ChatListSlot;

function entryThreadId(entry: LockableEntry): string | undefined {
  if (entry.kind !== "thread") return undefined;
  return "thread" in entry ? entry.thread.id : entry.threadId;
}

function entryUpdatedAt(entry: LockableEntry): string {
  if (entry.kind !== "thread") return "";
  return "thread" in entry ? entry.thread.updatedAt : entry.updatedAt;
}

export interface StabilizedList<T extends LockableEntry> {
  readonly items: readonly T[];
  readonly snapshot: OrderLockSnapshot;
  /** Count of newly arrived top-of-list threads waiting outside the locked view. */
  readonly pendingNewCount: number;
  /** True when the live list wanted to reorder/add rows while locked. */
  readonly hasDeferredChanges: boolean;
}

/**
 * Keeps row order and group placement frozen while `locked` is true (finger down, scrolling,
 * scrolled away from top, swipe open, or menu open). Row content updates in place without moving
 * rows; explicitly removed/archived threads disappear cleanly; newly arriving top-of-list threads
 * wait in `pendingNewCount` until unlocked (older rows paging in at the bottom never trigger it).
 */
export function stabilizeChatListItems<T extends LockableEntry>(
  nextItems: readonly T[],
  filter: ChatFilter,
  locked: boolean,
  previous: OrderLockSnapshot | null,
): StabilizedList<T> {
  const nextRowsById = new Map<string, T>();
  let newestUpdatedAt = "";
  for (const item of nextItems) {
    const id = entryThreadId(item);
    if (!id) continue;
    nextRowsById.set(id, item);
    const at = entryUpdatedAt(item);
    if (at > newestUpdatedAt) newestUpdatedAt = at;
  }

  if (!locked || !previous || previous.filter !== filter || previous.order.length === 0) {
    const order: string[] = [];
    const groupById = new Map<string, ChatGroupKey>();
    for (const item of nextItems) {
      const id = entryThreadId(item);
      if (id) {
        order.push(id);
        groupById.set(id, item.group);
      }
    }
    return {
      items: nextItems,
      snapshot: { order, groupById, newestUpdatedAt, filter },
      pendingNewCount: 0,
      hasDeferredChanges: false,
    };
  }

  // Rebuild items strictly in the locked order & groups, skipping only removed rows.
  const keptOrder: string[] = [];
  const keptGroupById = new Map<string, ChatGroupKey>();
  const grouped = new Map<ChatGroupKey, T[]>();
  for (const key of CHAT_GROUP_ORDER) grouped.set(key, []);

  const lockedSet = new Set<string>();
  let hasDeferredChanges = false;
  let keptNewest = previous.newestUpdatedAt;

  for (const id of previous.order) {
    const fresh = nextRowsById.get(id);
    if (!fresh) continue;
    lockedSet.add(id);
    const lockedGroup = previous.groupById.get(id) ?? fresh.group;
    if (fresh.group !== lockedGroup) hasDeferredChanges = true;
    keptOrder.push(id);
    keptGroupById.set(id, lockedGroup);
    grouped.get(lockedGroup)!.push(
      fresh.group === lockedGroup ? fresh : ({ ...fresh, group: lockedGroup } as T),
    );
  }

  // Check if relative order of kept items changed in nextItems.
  if (!hasDeferredChanges) {
    let idx = 0;
    for (const item of nextItems) {
      const id = entryThreadId(item);
      if (!id || !lockedSet.has(id)) continue;
      if (keptOrder[idx] !== id) {
        hasDeferredChanges = true;
        break;
      }
      idx++;
    }
  }

  // Only count brand-new rows arriving at the top (needs_you / working / newer than previous newest).
  // Older threads sliding onto the bottom of a 100-item page after an archive are NOT "new".
  let pendingNewCount = 0;
  for (const [id, item] of nextRowsById) {
    if (lockedSet.has(id)) continue;
    hasDeferredChanges = true;
    const at = entryUpdatedAt(item);
    const isTopArrival =
      item.group === "needs_you" ||
      item.group === "working" ||
      (keptNewest !== "" && at > keptNewest);
    if (isTopArrival) pendingNewCount++;
  }

  const items: T[] = [];
  for (const groupKey of CHAT_GROUP_ORDER) {
    const rows = grouped.get(groupKey)!;
    if (rows.length === 0) continue;
    items.push({
      kind: "group",
      key: `group:${groupKey}`,
      group: groupKey,
      label: CHAT_GROUP_LABELS[groupKey],
    } as T);
    for (const row of rows) items.push(row);
  }

  return {
    items,
    snapshot: { order: keptOrder, groupById: keptGroupById, newestUpdatedAt: keptNewest, filter },
    pendingNewCount,
    hasDeferredChanges,
  };
}

/** Structural equality for LegendList `itemsAreEqual`. */
export function chatListItemsAreEqual(a: ChatListItem, b: ChatListItem): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind || a.key !== b.key) return false;
  if (a.kind === "group" && b.kind === "group") {
    return a.label === b.label;
  }
  if (a.kind === "thread" && b.kind === "thread") {
    return (
      a.title === b.title &&
      a.timeLabel === b.timeLabel &&
      a.snippet === b.snippet &&
      a.stateKind === b.stateKind &&
      a.stateLabel === b.stateLabel &&
      a.unread === b.unread &&
      a.canArchive === b.canArchive &&
      a.thread.status === b.thread.status &&
      a.thread.taskId === b.thread.taskId
    );
  }
  return false;
}

export function chatListSlotsAreEqual(a: ChatListSlot, b: ChatListSlot): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind || a.key !== b.key) return false;
  if (a.kind === "group" && b.kind === "group") return a.label === b.label;
  if (a.kind === "thread" && b.kind === "thread") {
    return a.threadId === b.threadId && a.group === b.group;
  }
  return false;
}

/* ------------------------------------------------------------------------ */
/* Instant local + remote search                                            */
/* ------------------------------------------------------------------------ */

export interface ChatSearchResult {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly snippet: string;
  readonly updatedAt: string;
  readonly source: "local" | "remote";
  readonly messageId?: string;
}

/**
 * Synchronously search what the phone already holds (titles, last-message previews, and locally
 * cached messages) so results appear on the very first keystroke without waiting for the pod.
 */
export function searchLocalChats(
  threads: readonly Thread[],
  query: string,
  messagesFor?: (threadId: ThreadId) => readonly ThreadMessage[],
  limit = 30,
): ChatSearchResult[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];

  const titleMatches: ChatSearchResult[] = [];
  const bodyMatches: ChatSearchResult[] = [];
  const seen = new Set<string>();

  for (const thread of threads) {
    if (thread.kind === "system_internal" || thread.handoff || seen.has(thread.id)) continue;
    const title = thread.title.trim() || "New chat";
    const lowerTitle = title.toLowerCase();
    const titleHit = tokens.every((tok) => lowerTitle.includes(tok));
    if (titleHit) {
      seen.add(thread.id);
      titleMatches.push({
        threadId: thread.id,
        title,
        snippet: thread.lastMessage?.text ?? (thread.firstQuestion ? searchSnippet(thread.firstQuestion, tokens, 120) : ""),
        updatedAt: thread.updatedAt,
        source: "local",
      });
      continue;
    }

    const previewText = thread.lastMessage?.text ?? "";
    if (previewText && tokens.every((tok) => previewText.toLowerCase().includes(tok))) {
      seen.add(thread.id);
      bodyMatches.push({
        threadId: thread.id,
        title,
        snippet: searchSnippet(previewText, tokens, 120),
        updatedAt: thread.updatedAt,
        source: "local",
      });
      continue;
    }

    if (messagesFor) {
      const msgs = messagesFor(thread.id);
      for (const msg of msgs) {
        const lower = msg.content.toLowerCase();
        if (tokens.every((tok) => lower.includes(tok))) {
          seen.add(thread.id);
          bodyMatches.push({
            threadId: thread.id,
            title,
            snippet: searchSnippet(msg.content, tokens, 120),
            updatedAt: thread.updatedAt,
            source: "local",
            messageId: msg.id,
          });
          break;
        }
      }
    }
  }

  return [...titleMatches, ...bodyMatches].slice(0, limit);
}

/** Merge instant local results with remote `threads.search` results, de-duplicated by threadId. */
export function mergeSearchResults(
  local: readonly ChatSearchResult[],
  remote: readonly ThreadSearchHit[] | undefined,
  query: string,
): ChatSearchResult[] {
  if (!remote || remote.length === 0) return [...local];
  const tokens = query.trim().split(/\s+/).filter(Boolean);
  const byId = new Map<string, ChatSearchResult>();
  const ordered: ChatSearchResult[] = [];

  const remoteById = new Map(remote.map((hit) => [hit.threadId, hit]));
  for (const item of local) {
    const server = remoteById.get(item.threadId);
    const merged: ChatSearchResult = server && server.snippet
      ? {
          ...item,
          snippet: searchSnippet(server.snippet, tokens, 140) || item.snippet,
          ...(server.messageId ? { messageId: server.messageId } : {}),
        }
      : item;
    byId.set(item.threadId, merged);
    ordered.push(merged);
  }

  for (const hit of remote) {
    if (byId.has(hit.threadId)) continue;
    const item: ChatSearchResult = {
      threadId: hit.threadId,
      title: hit.title.trim() || "New chat",
      snippet: hit.snippet ? searchSnippet(hit.snippet, tokens, 140) : "",
      updatedAt: hit.updatedAt,
      source: "remote",
      ...(hit.messageId ? { messageId: hit.messageId } : {}),
    };
    byId.set(hit.threadId, item);
    ordered.push(item);
  }

  return ordered;
}
