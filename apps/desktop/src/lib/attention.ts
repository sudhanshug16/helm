import type { AgentRole, DecisionRequest, ProjectId, SecretRequest, Task, Thread } from "@helm/protocol";
import { matchesProject } from "./presentation";

/** What a role / thread / task is waiting on from the owner. */
export interface Waiting {
  approvals: number;
  secrets: number;
}

export const NOT_WAITING: Waiting = { approvals: 0, secrets: 0 };

export const isWaiting = (waiting: Waiting) => waiting.approvals + waiting.secrets > 0;

/** "Approval needed" / "Needs input" / "N waiting" — the one label every list uses. */
export function waitingLabel(waiting: Waiting): string {
  const total = waiting.approvals + waiting.secrets;
  if (total > 1) return `${total} waiting`;
  return waiting.approvals ? "Approval needed" : "Needs input";
}

type Pending = { decisions: readonly DecisionRequest[]; secretRequests: readonly SecretRequest[] };

/** Pending decisions and secret requests for one agent. */
export function roleWaiting({ decisions, secretRequests }: Pending, roleId: AgentRole["id"]): Waiting {
  return {
    approvals: decisions.filter((item) => item.status === "pending" && item.roleId === roleId).length,
    secrets: secretRequests.filter((item) => item.status === "pending" && item.roleId === roleId).length,
  };
}

/** Pending items raised in this thread, or on the task the thread is linked to. */
export function threadWaiting({ decisions, secretRequests }: Pending, thread: Pick<Thread, "id" | "taskId">): Waiting {
  const matches = (item: { threadId?: Thread["id"]; taskId?: Task["id"] }) => item.threadId === thread.id || (!!thread.taskId && item.taskId === thread.taskId);
  return {
    approvals: decisions.filter((item) => item.status === "pending" && matches(item)).length,
    secrets: secretRequests.filter((item) => item.status === "pending" && matches(item)).length,
  };
}

/** Pending items for a task — linked directly, or raised in its task thread. */
export function taskWaiting({ decisions, secretRequests }: Pending, task: Pick<Task, "id" | "threadId">): Waiting {
  const matches = (item: { threadId?: Thread["id"]; taskId?: Task["id"] }) => item.taskId === task.id || (!!task.threadId && item.threadId === task.threadId);
  return {
    approvals: decisions.filter((item) => item.status === "pending" && matches(item)).length,
    secrets: secretRequests.filter((item) => item.status === "pending" && matches(item)).length,
  };
}

/**
 * The thread to open when clicking a waiting agent: the oldest pending item's thread (or its task's thread),
 * so the inline DecisionCard / SecretRequestCard is the first thing you see. Undefined when nothing maps to a thread.
 */
export function waitingThreadFor({ decisions, secretRequests }: Pending, roleThreads: readonly Thread[], roleId: AgentRole["id"]): Thread | undefined {
  const pending = [...decisions, ...secretRequests]
    .filter((item) => item.status === "pending" && item.roleId === roleId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const item of pending) {
    const thread = roleThreads.find((candidate) => candidate.id === item.threadId)
      ?? (item.taskId ? roleThreads.find((candidate) => candidate.taskId === item.taskId && candidate.status !== "archived") : undefined);
    if (thread) return thread;
  }
  return undefined;
}

/** Sidebar dots: does any agent / any task have something waiting? */
export function anyAgentWaiting({ decisions, secretRequests }: Pending): boolean {
  return decisions.some((item) => item.status === "pending") || secretRequests.some((item) => item.status === "pending");
}

export function anyTaskWaiting({ decisions, secretRequests }: Pending, tasks: readonly Pick<Task, "id" | "threadId">[]): boolean {
  const pending = [...decisions, ...secretRequests].filter((item) => item.status === "pending" && (item.taskId || item.threadId));
  if (!pending.length) return false;
  return tasks.some((task) => pending.some((item) => item.taskId === task.id || (!!task.threadId && item.threadId === task.threadId)));
}

/**
 * Board tasks waiting on a human, not a tool approval: product questions (`needs_decision`) and UX PRs ready for
 * review. Scoped to the active project lens, newest activity first.
 */
export function tasksNeedingYou(tasks: readonly Task[], activeProjectId: ProjectId | null): Task[] {
  return tasks
    .filter((task) => matchesProject(task.projectId, activeProjectId)
      && (task.status === "needs_decision" || (task.status === "ready" && !!task.pr?.hasUxChanges)))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
