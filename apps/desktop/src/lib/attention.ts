import { isTerminalRunStatus, type AgentRun, type SecretRequest, type Task, type Thread } from "@helm/protocol";
import { isListedChat } from "./chat-list";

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

/** The number beside the menu bar item: chats with something new, and secrets asked for. */
export function newsCount({ threads, secretRequests }: { threads: readonly Thread[]; secretRequests: readonly SecretRequest[] }): number {
  return threads.filter((thread) => isListedChat(thread) && thread.unreadCount > 0).length + secretRequests.filter((request) => request.status === "pending").length;
}
