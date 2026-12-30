import {
  isCanonicalProjectThread, isTerminalRunStatus,
  type AgentRun, type SecretRequest, type T3CodeWatch, type Task, type Thread, type ThreadId,
} from "@helm/protocol";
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

/** How long an idle non-task chat stays on the list of open chats. */
export const IDLE_CHAT_MS = 60 * 60_000;

export interface ChatAutoTidyInput {
  openChatTabs: readonly ThreadId[];
  threads: readonly Thread[];
  tasks: readonly Pick<Task, "id" | "status">[];
  runs: readonly Pick<AgentRun, "threadId" | "status">[];
  secretRequests: readonly Pick<SecretRequest, "threadId" | "taskId" | "status">[];
  t3Watches: readonly T3CodeWatch[];
  section: string;
  activeThreadId?: ThreadId;
  chatLastActiveAt: Readonly<Record<string, number>>;
  now: number;
}

export interface ChatAutoTidyResult {
  /** Thread IDs whose status is archived or whose task shipped/archived — always removed. */
  archivedIds: ThreadId[];
  /** Non-task idle thread IDs that are removed (kept `status: "active"` in History). */
  idleIds: ThreadId[];
  /** Union of `archivedIds` and `idleIds` in deterministic order. */
  removeIds: ThreadId[];
}

/**
 * Which open chats should leave the list by themselves:
 * 1. Archived chats and shipped/archived task chats, unless on screen right now. History still has them.
 * 2. Idle chats, after `IDLE_CHAT_MS`: no active run, no live/waiting T3 watch, no pending secret request, no unread
 *    messages, not on screen, not the main thread or a project's own chat, and not linked to a task being worked on
 *    or waiting for a decision. They stay `active` in History.
 */
export function selectChatsToTidy(input: ChatAutoTidyInput): ChatAutoTidyResult {
  const visibleIds = new Set<ThreadId>();
  if (input.section === "agents" && input.activeThreadId) {
    visibleIds.add(input.activeThreadId);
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

    // Active, canonical and actioned chats are never removed.
    if (thread.kind === "role_main" || isCanonicalProjectThread(thread)) continue;
    if (thread.unreadCount > 0) continue;
    if (activeRunThreadIds.has(id) || liveT3ThreadIds.has(id)) continue;
    if (waitingThreadIds.has(id) || (thread.taskId && waitingTaskIds.has(thread.taskId))) continue;
    if (linkedTask && (linkedTask.status === "working" || linkedTask.status === "needs_decision")) continue;

    const updatedMs = Date.parse(thread.updatedAt);
    const viewedMs = input.chatLastActiveAt[id] ?? 0;
    const lastActivity = Math.max(Number.isFinite(updatedMs) ? updatedMs : 0, viewedMs);
    if (lastActivity > 0 && input.now - lastActivity >= IDLE_CHAT_MS) {
      idleIds.push(id);
    }
  }

  return {
    archivedIds,
    idleIds,
    removeIds: [...archivedIds, ...idleIds],
  };
}
