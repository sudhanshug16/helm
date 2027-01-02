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
}): string {
  const { thread, localLatest, unsent, roleName } = opts;
  if (unsent) {
    const clean = unsent.content.replace(/\s+/g, " ").trim();
    if (clean) return clean.slice(0, 140);
    if (unsent.files.length) return unsent.files.length === 1 ? "Attachment" : `${unsent.files.length} attachments`;
  }

  // Prefer local message if it exists and is at least as recent as the thread's updatedAt,
  // or when the server hasn't attached `thread.lastMessage`.
  if (localLatest && (!thread.lastMessage || localLatest.createdAt >= thread.updatedAt)) {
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
    const threadRuns = [activeRun, lastRun].filter((r): r is AgentRun => Boolean(r));
    const preview = chatPreview({
      thread,
      runs: threadRuns,
      secretRequests: [...input.pendingSecrets],
      now: nowMs,
    });
    const title = preview.title === "Untitled chat"
      ? (role?.name ? `${role.name} · New chat` : "New chat")
      : preview.title;
    const unsent = outboxByThread.get(thread.id);
    const pause = activeRun ? input.pauseFor(activeRun) : undefined;
    const needsYou = preview.status === "waiting" || waitingIds.has(thread.id);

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

    let group: ChatGroupKey;
    if (input.filter === "active") {
      if (stateKind === "needs_you") group = "needs_you";
      else if (stateKind === "working" || stateKind === "waits") group = "working";
      else group = timeGroupFor(thread.updatedAt, nowMs);
    } else {
      group = timeGroupFor(thread.updatedAt, nowMs);
    }

    const snippet = formatSnippetLine({
      thread,
      localLatest: input.localLatestFor?.(thread.id),
      unsent,
      roleName: role?.name,
    });

    grouped.get(group)!.push({
      kind: "thread",
      key: `thread:${thread.id}`,
      thread,
      group,
      title,
      timeLabel: formatRowTime(thread.updatedAt, nowMs),
      snippet,
      stateKind,
      stateLabel,
      unread: thread.unreadCount > 0,
      canArchive: thread.kind !== "role_main",
    });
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
  /** Filter the snapshot belongs to (changing filter always resets the lock). */
  readonly filter: ChatFilter;
}

export interface StabilizedChatList {
  readonly items: readonly ChatListItem[];
  readonly snapshot: OrderLockSnapshot;
  /** Count of newly arrived threads waiting outside the locked view. */
  readonly pendingNewCount: number;
}

/**
 * Keeps row order and group placement frozen while `locked` is true (finger down, scrolling,
 * scrolled away from top, swipe open, or menu open). Row content updates in place without moving
 * rows; explicitly removed/archived threads disappear cleanly; newly arriving threads wait in
 * `pendingNewCount` until unlocked.
 */
export function stabilizeChatListItems(
  nextItems: readonly ChatListItem[],
  filter: ChatFilter,
  locked: boolean,
  previous: OrderLockSnapshot | null,
): StabilizedChatList {
  const nextRowsById = new Map<string, ChatRowModel>();
  for (const item of nextItems) {
    if (item.kind === "thread") nextRowsById.set(item.thread.id, item);
  }

  if (!locked || !previous || previous.filter !== filter || previous.order.length === 0) {
    const order: string[] = [];
    const groupById = new Map<string, ChatGroupKey>();
    for (const item of nextItems) {
      if (item.kind === "thread") {
        order.push(item.thread.id);
        groupById.set(item.thread.id, item.group);
      }
    }
    return {
      items: nextItems,
      snapshot: { order, groupById, filter },
      pendingNewCount: 0,
    };
  }

  // Rebuild items strictly in the locked order & groups, skipping only removed rows.
  const keptOrder: string[] = [];
  const keptGroupById = new Map<string, ChatGroupKey>();
  const grouped = new Map<ChatGroupKey, ChatRowModel[]>();
  for (const key of CHAT_GROUP_ORDER) grouped.set(key, []);

  const lockedSet = new Set<string>();
  for (const id of previous.order) {
    const fresh = nextRowsById.get(id);
    if (!fresh) continue;
    lockedSet.add(id);
    const lockedGroup = previous.groupById.get(id) ?? fresh.group;
    keptOrder.push(id);
    keptGroupById.set(id, lockedGroup);
    grouped.get(lockedGroup)!.push(
      fresh.group === lockedGroup ? fresh : { ...fresh, group: lockedGroup },
    );
  }

  let pendingNewCount = 0;
  for (const id of nextRowsById.keys()) {
    if (!lockedSet.has(id)) pendingNewCount++;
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

  return {
    items,
    snapshot: { order: keptOrder, groupById: keptGroupById, filter },
    pendingNewCount,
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

    // Check lastMessage preview first (cheapest).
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

    // Check locally cached messages in SQLite if available.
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

  // Keep local matches first in their instant order, enriching snippet if remote has a message match.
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

  // Append remote-only matches (e.g. older messages not cached on the phone).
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
