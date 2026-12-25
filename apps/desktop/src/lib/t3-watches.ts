import type { T3CodeWatch, TaskId, Thread, ThreadId } from "@helm/protocol";
import { perArray } from "./per-array";

/**
 * Pure helpers over the T3 Code threads linked to Helm chats and tasks (`state.t3Watches`).
 * A Helm run can finish while T3 Code keeps working; these let every surface say so.
 */

type Tone = "ok" | "warn" | "bad" | "info" | "quiet";
type WatchState = { t3Watches: readonly T3CodeWatch[] };
type WatchThreadState = WatchState & { threads: readonly Pick<Thread, "id" | "taskId">[] };

export type T3WatchPhase = "running" | "waiting_input" | "completed" | "failed" | "cancelled" | "timed_out";

/** UI phase: an active watch is `running`; a settled one that wants the user is `waiting_input`. */
export function t3WatchPhase(watch: T3CodeWatch): T3WatchPhase {
  if (watch.status === "watching") return "running";
  if (watch.t3Status && /waiting|input/i.test(watch.t3Status)) return "waiting_input";
  return watch.status;
}

export const isT3WatchLive = (watch: T3CodeWatch): boolean => watch.status === "watching";

const isWaitingOnChildren = (watch: T3CodeWatch) => watch.t3Status?.toLowerCase() === "waiting_for_children";

export function t3WatchShortLabel(watch: T3CodeWatch): string {
  const phase = t3WatchPhase(watch);
  switch (phase) {
    case "running": return isWaitingOnChildren(watch) ? "T3 waiting on children" : "T3 running";
    case "waiting_input": return "T3 needs input";
    case "completed": return "T3 done";
    case "failed": return "T3 failed";
    case "cancelled": return "T3 stopped";
    case "timed_out": return "T3 timed out";
  }
}

/** Longer status sentence for bars and tooltips. */
export function t3WatchSummary(watch: T3CodeWatch): string {
  const phase = t3WatchPhase(watch);
  if (phase === "running") return isWaitingOnChildren(watch) ? "Waiting on delegated work…" : "Working in T3 Code…";
  if (phase === "waiting_input") return "Waiting for input in T3 Code";
  return t3WatchShortLabel(watch);
}

const TONES: Record<T3WatchPhase, Tone> = {
  running: "info", waiting_input: "warn", completed: "ok", failed: "bad", cancelled: "quiet", timed_out: "warn",
};
export const t3WatchTone = (phase: T3WatchPhase): Tone => TONES[phase];

/** Display name for a linked T3 thread: its title, else a short id. */
export const t3WatchName = (watch: T3CodeWatch): string =>
  watch.title ?? (watch.t3ThreadId.length > 14 ? `${watch.t3ThreadId.slice(0, 12)}…` : watch.t3ThreadId);

const rank = (watch: T3CodeWatch) => isT3WatchLive(watch) ? 2 : t3WatchPhase(watch) === "waiting_input" ? 1 : 0;

/** Live first, then waiting for input, then most recently updated. */
export function compareT3Watches(a: T3CodeWatch, b: T3CodeWatch): number {
  return rank(b) - rank(a) || b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id);
}

/** Live wins, else the newest row: an older "needs input" never outranks a newer settled state. */
const newerOrLive = (a: T3CodeWatch, b: T3CodeWatch) =>
  Number(isT3WatchLive(b)) - Number(isT3WatchLive(a)) || b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id);

/** The current watch per T3 thread, sorted by {@link compareT3Watches}. */
function latestPerT3Thread(watches: readonly T3CodeWatch[]): T3CodeWatch[] {
  const best = new Map<string, T3CodeWatch>();
  for (const watch of watches) {
    const key = `${watch.serverName}\u0000${watch.t3ThreadId}`;
    const current = best.get(key);
    if (!current || newerOrLive(watch, current) < 0) best.set(key, watch);
  }
  return [...best.values()].sort(compareT3Watches);
}

export function t3WatchesForThread(state: WatchState, threadId: ThreadId | string | undefined): T3CodeWatch[] {
  if (!threadId) return [];
  return latestPerT3Thread(state.t3Watches.filter((w) => w.helmThreadId === threadId));
}

/**
 * Watches for a task: tagged with the task, or on any Helm thread currently linked to it
 * (its task thread and linked side chats, even after relinking).
 */
export function t3WatchesForTask(state: WatchThreadState, taskId: TaskId | string | undefined): T3CodeWatch[] {
  if (!taskId) return [];
  const threadIds = new Set<string>();
  for (const thread of state.threads) if (thread.taskId === taskId) threadIds.add(thread.id);
  return latestPerT3Thread(state.t3Watches.filter((w) => w.taskId === taskId || threadIds.has(w.helmThreadId)));
}

export function primaryT3Watch(watches: readonly T3CodeWatch[]): T3CodeWatch | undefined {
  let best: T3CodeWatch | undefined;
  for (const watch of watches) if (!best || compareT3Watches(watch, best) < 0) best = watch;
  return best;
}

const phasesByTask = perArray((watches: WatchState["t3Watches"]) => perArray((threads: WatchThreadState["threads"]) => {
  if (!watches.length) return new Map<string, T3WatchPhase>();
  const byTask = new Map<string, T3CodeWatch[]>();
  const taskOf = new Map<string, string | undefined>(threads.map((thread) => [thread.id, thread.taskId]));
  for (const watch of watches) for (const taskId of new Set([watch.taskId, taskOf.get(watch.helmThreadId)])) {
    if (taskId) byTask.set(taskId, [...byTask.get(taskId) ?? [], watch]);
  }
  return new Map([...byTask].map(([taskId, linked]) => [taskId, t3WatchPhase(primaryT3Watch(latestPerT3Thread(linked))!)]));
}));

/** The phase of every task's primary watch: `primaryT3Watch(t3WatchesForTask(state, id))` for all tasks in one pass. */
export const t3PhaseByTask = (state: WatchThreadState): ReadonlyMap<string, T3WatchPhase> => phasesByTask(state.t3Watches)(state.threads);

/** Helm threads with a T3 Code run in flight. */
export function liveT3ThreadIds(state: WatchState): Set<ThreadId> {
  const ids = new Set<ThreadId>();
  for (const watch of state.t3Watches) if (isT3WatchLive(watch)) ids.add(watch.helmThreadId as ThreadId);
  return ids;
}

/** Helm threads whose latest linked T3 thread is waiting for input (and none is running). */
export function waitingT3ThreadIds(state: WatchState): Set<ThreadId> {
  const byThread = new Map<string, T3CodeWatch[]>();
  for (const watch of state.t3Watches) {
    const list = byThread.get(watch.helmThreadId);
    if (list) list.push(watch); else byThread.set(watch.helmThreadId, [watch]);
  }
  const ids = new Set<ThreadId>();
  for (const [threadId, watches] of byThread) {
    const latest = latestPerT3Thread(watches);
    if (!latest.some(isT3WatchLive) && latest.some((w) => t3WatchPhase(w) === "waiting_input")) ids.add(threadId as ThreadId);
  }
  return ids;
}
