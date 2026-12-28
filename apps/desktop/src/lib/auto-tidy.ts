import {
  isCanonicalProjectThread, isTerminalRunStatus,
  type AgentRun, type SecretRequest, type T3CodeWatch, type Task, type Thread, type ThreadId,
} from "@helm/protocol";
import type { SplitGroup } from "./split-tabs";
import { isT3WatchLive, t3WatchPhase } from "./t3-watches";

export const CHAT_LAST_ACTIVE_KEY = "helm.chatLastActive.v1";

export function readChatLastActive(): Record<string, number> {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(CHAT_LAST_ACTIVE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function writeChatLastActive(map: Readonly<Record<string, number>>): void {
  try {
    if (typeof localStorage === "undefined") return;
    const entries = Object.entries(map).sort((a, b) => b[1] - a[1]).slice(0, 200);
    localStorage.setItem(CHAT_LAST_ACTIVE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    /* ignore storage errors */
  }
}

export function touchChatActivity(
  map: Readonly<Record<string, number>>,
  threadId: ThreadId,
  now = Date.now(),
): Record<string, number> {
  return { ...map, [threadId]: now };
}

export interface ChatAutoTidyInput {
  openChatTabs: readonly ThreadId[];
  threads: readonly Thread[];
  tasks: readonly Pick<Task, "id" | "status">[];
  runs: readonly Pick<AgentRun, "threadId" | "status">[];
  secretRequests: readonly Pick<SecretRequest, "threadId" | "taskId" | "status">[];
  t3Watches: readonly T3CodeWatch[];
  activeSplitGroup?: SplitGroup;
  section: string;
  activeThreadId?: ThreadId;
  chatLastActiveAt: Readonly<Record<string, number>>;
  now: number;
  /** Inactivity threshold in milliseconds before an idle non-task chat leaves the sidebar (default 60m). */
  idleMs: number;
  /** Whether idle chat auto-tidy is enabled (archived / shipped task chats always leave the sidebar). */
  enabled: boolean;
  /** Chats pinned to the Top Places Bar are protected from idle auto-tidy. */
  pinnedChatIds?: ReadonlySet<string>;
}

export interface ChatAutoTidyResult {
  /** Thread IDs whose status is archived or whose task shipped/archived — always removed from sidebar. */
  archivedIds: ThreadId[];
  /** Non-task idle thread IDs removed from sidebar (kept `status: "active"` in History). */
  idleIds: ThreadId[];
  /** Union of `archivedIds` and `idleIds` in deterministic order. */
  removeIds: ThreadId[];
}

/**
 * Determine which sidebar chats should be removed automatically (Tab Wrangler for chats):
 * 1. Archived chats and shipped/archived task chats always drop out of the sidebar (unless actively
 *    on screen right now) and remain restorable/revivable from History.
 * 2. When `enabled` is true, unactioned idle chats (no active run, no live/waiting T3 watch, no
 *    pending secret request, no unread messages, not active on screen or in the active Split Tab,
 *    not Main thread or canonical Project chat, and not linked to an active working/needs_decision task)
 *    leave the sidebar after `idleMs` while staying `active` in History.
 */
export function selectChatsToTidy(input: ChatAutoTidyInput): ChatAutoTidyResult {
  const visibleIds = new Set<ThreadId>();
  if (input.section === "agents" && input.activeThreadId) {
    visibleIds.add(input.activeThreadId);
  }
  if (input.activeSplitGroup) {
    if (input.activeSplitGroup.left.kind === "chat") visibleIds.add(input.activeSplitGroup.left.threadId);
    if (input.activeSplitGroup.right.kind === "chat") visibleIds.add(input.activeSplitGroup.right.threadId);
  }

  const threadById = new Map(input.threads.map((t) => [t.id, t]));
  const taskById = new Map(input.tasks.map((t) => [t.id, t]));

  const activeRunThreadIds = new Set<string>();
  for (const run of input.runs) {
    if (run.threadId && !isTerminalRunStatus(run.status)) activeRunThreadIds.add(run.threadId);
  }

  const liveT3ThreadIds = new Set<string>();
  for (const w of input.t3Watches) {
    if (!w.helmThreadId) continue;
    const phase = t3WatchPhase(w);
    if (isT3WatchLive(w) || phase === "waiting_input") liveT3ThreadIds.add(w.helmThreadId);
  }

  const waitingThreadIds = new Set<string>();
  const waitingTaskIds = new Set<string>();
  for (const req of input.secretRequests) {
    if (req.status !== "pending") continue;
    if (req.threadId) waitingThreadIds.add(req.threadId);
    if (req.taskId) waitingTaskIds.add(req.taskId);
  }

  const archivedIds: ThreadId[] = [];
  const idleIds: ThreadId[] = [];
  const seen = new Set<ThreadId>();

  for (const id of input.openChatTabs) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (visibleIds.has(id)) continue;

    const thread = threadById.get(id);
    if (!thread) {
      archivedIds.push(id);
      continue;
    }

    if (thread.status === "archived" || thread.handoff || thread.kind === "system_internal") {
      archivedIds.push(id);
      continue;
    }

    const linkedTask = thread.taskId ? taskById.get(thread.taskId) : undefined;
    if (linkedTask && (linkedTask.status === "shipped" || linkedTask.status === "archived")
      && (thread.kind === "task_thread" || thread.autoArchiveOnTaskLand)) {
      archivedIds.push(id);
      continue;
    }

    if (!input.enabled) continue;

    // Protected active / canonical / pinned / actioned chats are never auto-removed from the sidebar.
    if (thread.kind === "role_main" || isCanonicalProjectThread(thread)) continue;
    if (input.pinnedChatIds?.has(id)) continue;
    if (thread.unreadCount > 0) continue;
    if (activeRunThreadIds.has(id) || liveT3ThreadIds.has(id)) continue;
    if (waitingThreadIds.has(id) || (thread.taskId && waitingTaskIds.has(thread.taskId))) continue;
    if (linkedTask && (linkedTask.status === "working" || linkedTask.status === "needs_decision")) continue;

    const updatedMs = Date.parse(thread.updatedAt);
    const viewedMs = input.chatLastActiveAt[id] ?? 0;
    const lastActivity = Math.max(Number.isFinite(updatedMs) ? updatedMs : 0, viewedMs);
    if (lastActivity > 0 && input.now - lastActivity >= input.idleMs) {
      idleIds.push(id);
    }
  }

  return {
    archivedIds,
    idleIds,
    removeIds: [...archivedIds, ...idleIds],
  };
}
