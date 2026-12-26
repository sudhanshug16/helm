import { isTerminalRunStatus, type AgentRun, type SecretRequest, type Task, type Thread, type WebApp } from "@helm/protocol";
import { sidebarRecentChats } from "./chat-list";

/** What a role / thread / task is waiting on from the owner: secure-input requests. */
export interface Waiting {
  secrets: number;
}

export const NOT_WAITING: Waiting = { secrets: 0 };

export const isWaiting = (waiting: Waiting) => waiting.secrets > 0;

/** "Needs input" / "N waiting" — the one label every list uses. */
export function waitingLabel(waiting: Waiting): string {
  return waiting.secrets > 1 ? `${waiting.secrets} waiting` : "Needs input";
}

type Pending = { secretRequests: readonly SecretRequest[] };

/** Pending secret requests anywhere (Helm is the one agent). */
export function helmWaiting({ secretRequests }: Pending): Waiting {
  return { secrets: secretRequests.filter((item) => item.status === "pending").length };
}

/** Pending items raised in this thread, or on the task the thread is linked to. */
export function threadWaiting({ secretRequests }: Pending, thread: Pick<Thread, "id" | "taskId">): Waiting {
  const matches = (item: { threadId?: Thread["id"]; taskId?: Task["id"] }) => item.threadId === thread.id || (!!thread.taskId && item.taskId === thread.taskId);
  return { secrets: secretRequests.filter((item) => item.status === "pending" && matches(item)).length };
}

/** Pending items for a task — linked directly, or raised in its task thread. */
export function taskWaiting({ secretRequests }: Pending, task: Pick<Task, "id" | "threadId">): Waiting {
  const matches = (item: { threadId?: Thread["id"]; taskId?: Task["id"] }) => item.taskId === task.id || (!!task.threadId && item.threadId === task.threadId);
  return { secrets: secretRequests.filter((item) => item.status === "pending" && matches(item)).length };
}

/**
 * The thread to open when Helm is waiting: the oldest pending item's thread (or its task's thread),
 * so the inline SecretRequestCard is the first thing you see. Undefined when nothing maps to a thread.
 */
export function waitingThreadFor({ secretRequests }: Pending, threads: readonly Thread[]): Thread | undefined {
  const pending = [...secretRequests]
    .filter((item) => item.status === "pending")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const item of pending) {
    const thread = threads.find((candidate) => candidate.id === item.threadId)
      ?? (item.taskId ? threads.find((candidate) => candidate.taskId === item.taskId && candidate.status !== "archived") : undefined);
    if (thread) return thread;
  }
  return undefined;
}

/** Sidebar dots: does any agent / any task have something waiting? */
export function anyAgentWaiting({ secretRequests }: Pending): boolean {
  return secretRequests.some((item) => item.status === "pending");
}

export function anyTaskWaiting({ secretRequests }: Pending, tasks: readonly Pick<Task, "id" | "threadId">[]): boolean {
  const pending = secretRequests.filter((item) => item.status === "pending" && (item.taskId || item.threadId));
  if (!pending.length) return false;
  return tasks.some((task) => pending.some((item) => item.taskId === task.id || (!!task.threadId && item.threadId === task.threadId)));
}

/**
 * OS Dock badge count: matches the numeric unread counts shown in Helm's sidebar
 * (unread active chats + Web App unread counts like Slack) plus pending secret requests.
 * Board "Needs decision" tasks have no sidebar badge and never inflate the Dock count.
 */
export function dockBadgeCount(state: {
  threads: readonly Thread[];
  webApps: readonly Pick<WebApp, "id">[];
  appUnread: Readonly<Record<string, number>>;
  appBadges: Readonly<Record<string, { count: number; hasDot: boolean }>>;
  secretRequests: readonly SecretRequest[];
}): number {
  const unreadChats = sidebarRecentChats(state.threads).totalUnread;
  const webAppUnread = state.webApps.reduce(
    (sum, app) => sum + Math.max(state.appBadges[app.id]?.count ?? 0, state.appUnread[app.id] ?? 0),
    0,
  );
  const pendingSecrets = state.secretRequests.filter((request) => request.status === "pending").length;
  return unreadChats + webAppUnread + pendingSecrets;
}

/**
 * Whether a child handoff/subagent thread is still active (running or waiting on owner input).
 * Only active handoffs stay pinned above the composer; completed/settled ones belong chronologically in chat history.
 */
export function isHandoffActive(
  thread: Pick<Thread, "id">,
  runs: readonly Pick<AgentRun, "threadId" | "status">[],
  secretRequests: readonly Pick<SecretRequest, "threadId" | "status">[],
): boolean {
  return runs.some((run) => run.threadId === thread.id && !isTerminalRunStatus(run.status))
    || secretRequests.some((req) => req.status === "pending" && req.threadId === thread.id);
}
