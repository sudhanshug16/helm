import { isSyncActive, isTerminalRunStatus, type AgentRun, type PeerSyncProgress, type TaskStatus, type TaskDomain, type Task } from "@helm/protocol";

export const taskStatuses: Record<TaskStatus, string> = {
  backlog: "Backlog", working: "Working", needs_decision: "Needs decision", parked: "Parked",
  ready: "Ready", shipped: "Shipped", archived: "Archived",
};
export const domains: Record<TaskDomain, string> = { hybrid: "All", engineering: "Engineering", ops: "Ops" };
export const domainTags: Record<TaskDomain, string> = { hybrid: "Hybrid", engineering: "Eng", ops: "Ops" };

export const textLabel = (value: string) => value.replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase());
export const matchesDomain = (task: Task, domain: TaskDomain) => domain === "hybrid" || task.domain === domain || task.domain === "hybrid";
export const sortTasks = (a: Task, b: Task) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id);
export const priorityTone = { urgent: "bad", high: "warn", normal: "quiet", low: "quiet" } as const;
export const roleIcons = { orchestrator: "Orbit", builder: "Code", support: "Headphones", bizops: "Layers", growth: "TrendingUp" } as const;

export function dateTime(value?: string) {
  return value ? new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(value)) : "—";
}

export function dateLabel(value?: string) {
  return value ? new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).format(new Date(value)) : "—";
}

export function age(value: string, now = Date.now()) {
  const minutes = Math.floor((now - new Date(value).getTime()) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}

export function taskSearch(task: Task, query: string) {
  const number = task.pr?.number;
  const fields = [
    task.key, task.title, task.description, ...task.labels, task.labels.map((label) => `#${label}`).join(" "),
    number ? `#${number} PR ${number} PR #${number} ${task.pr?.repo}` : "",
  ].join(" ").toLowerCase();
  return query.trim().toLowerCase().split(/\s+/).every((term) => fields.includes(term));
}

/** `⌘` on macOS, `Ctrl` elsewhere — for shortcut hints. */
export const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent);
export const modKey = isMac ? "⌘" : "Ctrl";

/** Run wall time: "42s", "3m 05s", "1h 12m"; live runs measure to `now`. */
export function runDuration(run: Pick<AgentRun, "startedAt" | "finishedAt">, now = Date.now()) {
  if (!run.startedAt) return "—";
  const end = run.finishedAt ? new Date(run.finishedAt).getTime() : now;
  const seconds = Math.max(0, Math.round((end - new Date(run.startedAt).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(seconds / 3600)}h ${String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")}m`;
}

const runTime = (run: AgentRun) => run.startedAt ?? run.finishedAt ?? "";

/** The most recent run on a thread (by start time), live or finished. */
export function latestRun(runs: readonly AgentRun[], threadId?: string): AgentRun | undefined {
  if (!threadId) return undefined;
  let latest: AgentRun | undefined;
  for (const run of runs) {
    if (run.threadId !== threadId) continue;
    if (!latest || runTime(run) > runTime(latest) || (runTime(run) === runTime(latest) && run.id > latest.id)) latest = run;
  }
  return latest;
}

/** Runs that still hold the agent: queued, running, or parked on a decision / input. */
export const isLiveRun = (run: AgentRun) => !isTerminalRunStatus(run.status);

/** Finished runs, most recently finished first. */
export function recentRuns(runs: readonly AgentRun[], limit = 50): AgentRun[] {
  return runs.filter((run) => isTerminalRunStatus(run.status))
    .sort((a, b) => (b.finishedAt ?? b.startedAt ?? "").localeCompare(a.finishedAt ?? a.startedAt ?? "") || b.id.localeCompare(a.id))
    .slice(0, limit);
}

export function isEditing(target: EventTarget | null) {
  return target instanceof HTMLElement && !!target.closest("input, textarea, select, [contenteditable=true], dialog");
}

export const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
export const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });

export function shortTime(value?: string, now = Date.now()) {
  if (!value) return "—";
  const date = new Date(value);
  const sameDay = new Date(now).toDateString() === date.toDateString();
  return new Intl.DateTimeFormat(undefined, sameDay ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric" }).format(date);
}

/* ------------------------------ mesh sync ------------------------------ */

const opsFormat = new Intl.NumberFormat("en-US");
const ops = (n: number) => opsFormat.format(Math.round(n));

/** Peer syncs currently in flight, largest backlog first. */
export function activeSyncs(progress: Record<string, PeerSyncProgress>): PeerSyncProgress[] {
  return Object.values(progress).filter(isSyncActive)
    .sort((a, b) => ((b.totalRemoteOps ?? 0) + (b.totalPushOps ?? 0)) - ((a.totalRemoteOps ?? 0) + (a.totalPushOps ?? 0)));
}

export function syncPeerName(p: PeerSyncProgress): string {
  if (p.peerName) return p.peerName;
  try { return new URL(p.peerUrl).host; } catch { return p.peerUrl; }
}

/** `{ done, total }` for the direction the sync is currently moving. */
export function syncCounts(p: PeerSyncProgress): { done: number; total?: number; direction: "pull" | "push" } {
  if (p.phase === "pushing") return { done: p.pushedOps, total: p.totalPushOps, direction: "push" };
  return { done: p.pulledOps, total: p.totalRemoteOps, direction: "pull" };
}

/** "12s ago" with second precision under a minute. */
export function agoShort(value: string, now = Date.now()) {
  const seconds = Math.max(0, Math.floor((now - new Date(value).getTime()) / 1000));
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  return age(value, now);
}

export function etaText(seconds?: number) {
  if (seconds === undefined) return undefined;
  if (seconds < 60) return `~${Math.max(1, Math.ceil(seconds))}s left`;
  if (seconds < 3600) return `~${Math.ceil(seconds / 60)}m left`;
  return `~${Math.round(seconds / 360) / 10}h left`;
}

/** Sidebar pill: "Syncing from jalebi · 1,420 / 2,800 ops · 51%". */
export function syncPillText(p: PeerSyncProgress) {
  const name = syncPeerName(p);
  if (p.phase === "connecting") return `Connecting to ${name}…`;
  const { done, total, direction } = syncCounts(p);
  const head = direction === "push" ? `Syncing to ${name}` : `Syncing from ${name}`;
  const count = total ? `${ops(done)} / ${ops(total)} ops` : `${ops(done)} ops`;
  return [head, count, p.percent !== undefined ? `${Math.floor(p.percent)}%` : undefined].filter(Boolean).join(" · ");
}

/** Pod row while syncing: "Pulling 1,420 / 2,800 ops · 480 ops/s · ~3s left". */
export function syncStatsText(p: PeerSyncProgress) {
  if (p.phase === "connecting") return "Connecting…";
  const { done, total, direction } = syncCounts(p);
  const verb = direction === "push" ? "Pushing" : p.phase === "applying" ? "Applying" : "Pulling";
  return [
    total ? `${verb} ${ops(done)} / ${ops(total)} ops` : `${verb} ${ops(done)} ops`,
    p.opsPerSec ? `${ops(p.opsPerSec)} ops/s` : undefined,
    etaText(p.etaSec),
  ].filter(Boolean).join(" · ");
}

/** Pod row when idle: "Synced · 2,800 ops · 12s ago". */
export function syncedText(p: PeerSyncProgress, now = Date.now()) {
  const moved = p.appliedOps + p.pushedOps;
  return ["Synced", moved ? `${ops(moved)} ops` : "up to date", p.lastSyncedAt ? agoShort(p.lastSyncedAt, now) : undefined].filter(Boolean).join(" · ");
}
