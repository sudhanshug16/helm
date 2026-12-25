import type { AgentRun, Thread } from "@helm/protocol";
import { perArray } from "./per-array";

const taskIds = (items: readonly { taskId?: string }[]): ReadonlySet<string> => new Set(items.flatMap((item) => item.taskId ?? []));

/** Tasks with a queued or running run (the Board's "Running"). */
export const runningTaskIds = perArray((runs: readonly AgentRun[]) =>
  taskIds(runs.filter((run) => run.status === "running" || run.status === "queued")));

/** Tasks with an unread reply in any of their threads (the Board's unread dot). */
export const unreadTaskIds = perArray((threads: readonly Thread[]) => taskIds(threads.filter((thread) => thread.unreadCount > 0)));
