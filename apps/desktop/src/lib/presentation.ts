import {
  isSyncActive, isTerminalRunStatus, type AgentRun, type DecisionRequest, type MemoryFact, type PeerSyncProgress, type Project, type ProjectId,
  type TaskStatus, type TaskDomain, type Task, type WorkingMemoryBlock,
} from "@helm/protocol";

export const taskStatuses: Record<TaskStatus, string> = {
  backlog: "Backlog", working: "Working", needs_decision: "Needs decision", blocked: "Blocked",
  in_review: "In review", parked: "Parked", ready: "Ready", shipped: "Shipped", archived: "Archived",
};
export const domains: Record<TaskDomain, string> = { hybrid: "All", engineering: "Engineering", ops: "Ops" };
export const domainTags: Record<TaskDomain, string> = { hybrid: "Hybrid", engineering: "Eng", ops: "Ops" };

export const textLabel = (value: string) => value.replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase());
export const matchesDomain = (task: Task, domain: TaskDomain) => domain === "hybrid" || task.domain === domain || task.domain === "hybrid";
/* ------------------------------- projects ------------------------------- */

/** `null` = All projects: everything matches. Otherwise only that project's items. */
export const matchesProject = (projectId: ProjectId | undefined, active: ProjectId | null) => active === null || projectId === active;

/** A decision belongs to its own project, else to its linked task's project. */
export function decisionProjectId(decision: DecisionRequest, tasks: readonly Task[]): ProjectId | undefined {
  return decision.projectId ?? (decision.taskId ? tasks.find((task) => task.id === decision.taskId)?.projectId : undefined);
}

/** Decisions for the project, plus decisions whose linked task is in it. */
export const matchesDecisionProject = (decision: DecisionRequest, tasks: readonly Task[], active: ProjectId | null) =>
  active === null || decision.projectId === active || (!!decision.taskId && tasks.some((task) => task.id === decision.taskId && task.projectId === active));

/** Working blocks: with a project selected, that project's blocks plus every non-project (Global / role / task) block. */
export const matchesBlockProject = (block: WorkingMemoryBlock, active: ProjectId | null) =>
  active === null || block.scope !== "project" || block.scopeId === active;

/** Facts: the project's plus Global, unless looking across all projects. */
export const matchesFactProject = (fact: MemoryFact, active: ProjectId | null, allProjects = false) =>
  active === null || allProjects || !fact.scopeProjectId || fact.scopeProjectId === active;

export const activeProjects = (projects: readonly Project[]) =>
  projects.filter((project) => !project.archivedAt).sort((a, b) => a.name.localeCompare(b.name));

export const projectById = (projects: readonly Project[], id: string | undefined) => (id ? projects.find((project) => project.id === id) : undefined);

export const sortTasks = (a: Task, b: Task) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id);
export const priorityTone = { urgent: "bad", high: "warn", normal: "quiet", low: "quiet" } as const;
export const roleIcons = { orchestrator: "Orbit", builder: "Code", support: "Headphones", bizops: "Layers", growth: "TrendingUp" } as const;

/**
 * A `format` that reuses its Intl.DateTimeFormat: building one costs far more than formatting, and list rows format
 * on every render. A formatter keeps the time zone it was built with, so it is rebuilt after a minute; asking for the
 * current time zone on every call would cost as much as building one.
 */
function dateFormat(options: Intl.DateTimeFormatOptions) {
  let formatter: Intl.DateTimeFormat | undefined;
  let builtAt = 0;
  return (date: Date) => {
    const now = Date.now();
    // `now < builtAt`: the clock was set back.
    if (!formatter || now < builtAt || now - builtAt >= 60_000) {
      formatter = new Intl.DateTimeFormat(undefined, options);
      builtAt = now;
    }
    return formatter.format(date);
  };
}

const formatDateTime = dateFormat({ month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const formatDate = dateFormat({ month: "short", day: "numeric", year: "numeric" });
const formatTime = dateFormat({ hour: "numeric", minute: "2-digit" });
const formatDay = dateFormat({ month: "short", day: "numeric" });

export function dateTime(value?: string) {
  return value ? formatDateTime(new Date(value)) : "—";
}

export function dateLabel(value?: string) {
  return value ? formatDate(new Date(value)) : "—";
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

/** Token counts as a quiet readout: `842`, `14.2k`, `1.6M`, `2B`. */
export function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n < 1000) return String(Math.round(n));
  const units = [["k", 1e3], ["M", 1e6], ["B", 1e9]] as const;
  let index = n < 1e6 ? 0 : n < 1e9 ? 1 : 2;
  if (index < 2 && Number((n / units[index]![1]).toFixed(1)) >= 1000) index++;
  const [suffix, size] = units[index]!;
  const value = n / size;
  return `${value >= 100 ? Math.round(value) : String(Number(value.toFixed(1)))}${suffix}`;
}

/** Token totals of a run: `input` excludes cache reads, which `cached` counts. */
export function runTokenUsage(run: Pick<AgentRun, "inputTokens" | "outputTokens" | "cachedTokens">) {
  const input = run.inputTokens ?? 0, cached = run.cachedTokens ?? 0, output = run.outputTokens ?? 0;
  return { input, cached, output, total: input + cached + output };
}

export const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
export const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });

export function shortTime(value?: string, now = Date.now()) {
  if (!value) return "—";
  const date = new Date(value);
  const sameDay = new Date(now).toDateString() === date.toDateString();
  return sameDay ? formatTime(date) : formatDay(date);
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

/* ------------------------------ memory ------------------------------ */

const episodeKinds: Record<string, string> = {
  core_doc: "Core doc", skill_guide: "Skill guide", daily_note: "Daily note", person_note: "Person note",
  group_note: "Group note", note: "Note", message: "Message", run: "Run", event: "Event", decision: "Decision",
};

interface EpisodeLike { kind: string; content: string; metadata: Record<string, unknown>; actor?: string }
const metaText = (episode: EpisodeLike, key: string) => {
  const value = episode.metadata[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
};

/** The episode's importer doc kind (`metadata.docKind`) or its own kind. */
export const episodeKind = (episode: EpisodeLike) => metaText(episode, "docKind") ?? episode.kind;
export const episodeKindLabel = (episode: EpisodeLike) => episodeKinds[episodeKind(episode)] ?? textLabel(episodeKind(episode));

/** `metadata.title`, else `metadata.path`, else the first Markdown heading / line. */
export function episodeTitle(episode: EpisodeLike): string {
  const fromMeta = metaText(episode, "title") ?? metaText(episode, "path");
  if (fromMeta) return fromMeta;
  const line = episode.content.split("\n").map((item) => item.replace(/^#+\s*/, "").trim()).find(Boolean);
  return line ? (line.length > 90 ? `${line.slice(0, 89)}…` : line) : episodeKindLabel(episode);
}

/**
 * Plain-text preview for list cards: front matter, the leading title heading,
 * code fences and Markdown markers dropped; whitespace collapsed.
 */
export function episodePreview(content: string, max = 220): string {
  const body = content.slice(0, Math.max(max * 8, 2000))
    .replace(/^\s*---\n[\s\S]*?\n---\s*\n/, "")
    .replace(/^\s*#[^\n]*\n/, "")
    .replace(/```[\s\S]*?(```|$)/g, " ");
  const plain = body.split("\n")
    .map((line) => line.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)?(?:\[[ xX]\]\s+)?/, ""))
    .join(" ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|`)/g, "")
    // Markers inside already-flattened text (search snippets): "## Heading", " - [ ] item".
    .replace(/(^|\s)#{1,6}(?=\s)/g, "$1").replace(/(^|\s)[-*+]\s+(?:\[[ xX]\]\s+)?/g, "$1").replace(/(^|\s)\[[ xX]\](?=\s)/g, "$1")
    .replace(/\s+/g, " ").trim();
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
}

export function sizeLabel(chars?: number) {
  if (chars === undefined) return "";
  if (chars < 1000) return `${chars} chars`;
  return chars < 1_000_000 ? `${Math.round(chars / 1000)} KB` : `${(chars / 1_000_000).toFixed(1)} MB`;
}

/* ---------------------------- prompt quick add ---------------------------- */

const TITLE_MAX = 96;

/**
 * Board Quick Add takes a prompt, not a title. Derive a crisp provisional title (≤ 96 chars) and keep the full
 * prompt in the description so nothing is lost before the agent refines the card via `helm_task_update`.
 */
export function draftTaskFromPrompt(rawPrompt: string): { title: string; description: string; prompt: string } {
  const prompt = rawPrompt.trim();
  const line = prompt.split(/\r?\n/)
    .map((item) => item.trim().replace(/^(?:#{1,6}\s*|[-*+]\s+)+/, "").trim())
    .find(Boolean) ?? prompt;
  let title: string;
  const boundary = /[.?!](?=\s+\S)/.exec(line);
  if (boundary && boundary.index + 1 >= 18 && boundary.index + 1 <= TITLE_MAX) title = line.slice(0, boundary.index + 1);
  else if (line.length <= TITLE_MAX) title = line;
  else {
    let cut = line.slice(0, TITLE_MAX - 1);
    const space = cut.lastIndexOf(" ");
    if (space >= 40) cut = cut.slice(0, space);
    title = `${cut.replace(/[\s,;:.\-–—]+$/, "")}…`;
  }
  if (!title && prompt) title = prompt.slice(0, TITLE_MAX);
  return { title, description: prompt !== title ? prompt : "", prompt };
}
