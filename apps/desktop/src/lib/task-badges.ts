import type { AgentRun, Thread } from "@helm/protocol";
import { perArray } from "./per-array";

const taskIds = (items: readonly { taskId?: string }[]): ReadonlySet<string> => new Set(items.flatMap((item) => item.taskId ?? []));

/** Tasks with a queued or running run (the Board's "Running"). */
export const runningTaskIds = perArray((runs: readonly AgentRun[]) =>
  taskIds(runs.filter((run) => run.status === "running" || run.status === "queued")));

/** First queued or running run per task, cached per `runs` array so board cards do zero per-card scans. */
export const runningRunByTask = perArray((runs: readonly AgentRun[]): ReadonlyMap<string, AgentRun> => {
  const byTask = new Map<string, AgentRun>();
  for (const run of runs) {
    if (run.taskId && (run.status === "running" || run.status === "queued") && !byTask.has(run.taskId)) {
      byTask.set(run.taskId, run);
    }
  }
  return byTask;
});

/** Tasks with an unread reply in any of their threads (the Board's unread dot). */
export const unreadTaskIds = perArray((threads: readonly Thread[]) => taskIds(threads.filter((thread) => thread.unreadCount > 0)));
