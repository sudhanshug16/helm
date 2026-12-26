import type { HelmCore } from "@helm/core";
import { TaskId, TaskPRInfo, T3CodeWatch, ulid, type HelmStreamEvent, type T3CodeWatchStatus } from "@helm/protocol";
import type { McpCallOptions, McpCallResult } from "../tools/mcp-client";
import { errorMessage, type Logger } from "../util/log";

/**
 * Watches T3 Code runs that Helm started over a registered T3 Code MCP server
 * (`t3_thread_launch` / `t3_thread_send`) and wakes the originating Helm thread
 * once, when the run settles. Waiting is a plain `t3_thread_wait` long-poll, so
 * it costs zero LLM tokens. Watches live in the pod-local `t3_mcp_watches`
 * table (schema v15, never replicated) and resume after a daemon restart.
 */

export interface T3McpWatchInput {
  serverName: string;
  t3ThreadId: string;
  t3RunId?: string;
  environmentId?: string;
  link?: string;
  /** T3 thread title, when the launch / read reported one. */
  title?: string;
  /** Raw T3 status / workState (e.g. `running`, `working`, `waiting_for_children`, `waiting_input`, `completed`). */
  t3Status?: string;
  helmThreadId: string;
}

export interface T3McpWatch extends T3McpWatchInput {
  id: string;
  status: T3CodeWatchStatus;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface T3McpWatcherOptions {
  core: HelmCore;
  mcp: { callTool(id: string, tool: string, args?: Record<string, unknown>, opts?: McpCallOptions): Promise<McpCallResult> };
  logger?: Logger;
  /** `timeoutMs` passed to each `t3_thread_wait` (T3 caps it at 45s). */
  waitTimeoutMs?: number;
  /** How long a watch lives before it is marked `timed_out`. Default 2h. */
  ttlMs?: number;
  /** Consecutive transport / MCP errors tolerated before the watch fails. */
  maxRetries?: number;
  /** First retry delay; doubles per consecutive failure up to `maxBackoffMs`. */
  backoffMs?: number;
  maxBackoffMs?: number;
  /** Pause between two non-terminal waits (guards against a server that returns at once). */
  pollDelayMs?: number;
  now?: () => number;
  /** Live stream sink for `t3.watch.updated` (the daemon hub). */
  publish?: (event: HelmStreamEvent) => void;
}

interface Row {
  id: string; server_name: string; t3_thread_id: string; t3_run_id: string | null; environment_id: string | null;
  link: string | null; helm_thread_id: string; status: T3CodeWatchStatus; attempts: number;
  created_at: string; updated_at: string; expires_at: string; t3_status: string | null; title: string | null;
}

const toWatch = (r: Row): T3McpWatch => ({
  id: r.id, serverName: r.server_name, t3ThreadId: r.t3_thread_id, t3RunId: r.t3_run_id ?? undefined,
  environmentId: r.environment_id ?? undefined, link: r.link ?? undefined, helmThreadId: r.helm_thread_id,
  title: r.title ?? undefined, t3Status: r.t3_status ?? undefined, status: r.status, attempts: r.attempts, createdAt: r.created_at, updatedAt: r.updated_at, expiresAt: r.expires_at,
});

export const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export const str = (v: unknown): string | undefined => typeof v === "string" && v.trim() ? v.trim() : undefined;

/** The JSON payload of an MCP tool result: `structuredContent` or a JSON text block. */
export function t3McpPayload(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  if (isRecord(raw.structuredContent)) return raw.structuredContent;
  if (!Array.isArray(raw.content)) return undefined;
  for (const block of raw.content) {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
    try {
      const parsed = JSON.parse(block.text) as unknown;
      if (isRecord(parsed)) return parsed;
    } catch { /* not JSON */ }
  }
  return undefined;
}

/** Thread / run identifiers in a `t3_thread_launch` / `t3_thread_send` result. */
export function t3LaunchInfo(raw: unknown): {
  threadId?: string; runId?: string; environmentId?: string; link?: string; status?: string; title?: string; workState?: string;
} | undefined {
  const p = t3McpPayload(raw);
  if (!p) return undefined;
  const thread = isRecord(p.thread) ? p.thread : undefined;
  const run = isRecord(p.run) ? p.run : undefined;
  return {
    threadId: str(p.threadId) ?? str(thread?.threadId) ?? str(thread?.id),
    runId: str(p.runId) ?? str(run?.runId) ?? str(run?.id),
    environmentId: str(p.environmentId) ?? str(thread?.environmentId),
    link: str(p.link) ?? str(thread?.link),
    status: str(p.status) ?? str(run?.status),
    title: str(p.title) ?? str(thread?.title),
    workState: str(p.workState) ?? str(thread?.workState),
  };
}

/** Statuses a launch can return that mean nothing is running, so there is nothing to watch. */
export const T3_IDLE_STATUSES = new Set(["idle", "completed", "failed", "cancelled", "canceled", "error"]);

export type T3RunOutcome = { watch: Exclude<T3CodeWatchStatus, "watching" | "timed_out">; t3Status: string };

const COMPLETED = new Set(["completed", "complete", "succeeded", "success", "done", "finished", "settled", "idle"]);
const FAILED = new Set(["failed", "failure", "error", "errored"]);
const CANCELLED = new Set(["cancelled", "canceled", "interrupted", "stopped", "aborted"]);
const WAITING = new Set(["waiting_input", "waiting_for_input", "awaiting_input", "needs_input", "waiting_decision", "waiting_approval"]);

const ACTIVE_RUN = new Set(["running", "queued", "preparing", "starting"]);
const ACTIVE_THREAD = new Set([...ACTIVE_RUN, "waiting"]);
const ACTIVE_WORK = new Set(["working", "waiting_for_children"]);
const lower = (v: unknown): string | undefined => typeof v === "string" && v.trim() ? v.trim().toLowerCase() : undefined;
const nonEmptyArray = (v: unknown): boolean => Array.isArray(v) && v.length > 0;

/** The run / thread needs the user (a question, an approval, or an explicit input wait). */
function needsInput(n: Record<string, unknown>): boolean {
  return !!n.pendingQuestion || !!n.pendingApproval || n.waitingForInput === true;
}

/** Whether a `t3_thread_wait` payload means the run settled (or now needs the user); `undefined` = still running. */
export function t3RunOutcome(payload: Record<string, unknown> | undefined): T3RunOutcome | undefined {
  if (!payload) return undefined;
  const nested = [payload.resultRun, payload.run, payload.thread].filter(isRecord);
  if ([payload, ...nested].some(needsInput)) return { watch: "completed", t3Status: "waiting_input" };
  if (payload.timedOut === true) return undefined;
  // Anything still working — the run, delegated children, background tasks — keeps the watch open.
  if ([payload, ...nested].some((n) => ACTIVE_WORK.has(lower(n.workState) ?? ""))) return undefined;
  const thread = isRecord(payload.thread) ? payload.thread : undefined;
  for (const n of [payload, thread].filter(isRecord)) {
    if (n.blockedOnThreadWait === true || nonEmptyArray(n.pendingBackgroundTasks)) return undefined;
  }
  if (thread && (str(thread.activeRunId) || ACTIVE_THREAD.has(lower(thread.status) ?? ""))) return undefined;
  const statuses = [payload.status, payload.state, ...nested.flatMap((n) => [n.status, n.state])]
    .map(lower).filter((s): s is string => !!s);
  for (const s of statuses) {
    if (WAITING.has(s)) return { watch: "completed", t3Status: "waiting_input" };
    if (FAILED.has(s)) return { watch: "failed", t3Status: "failed" };
    if (CANCELLED.has(s)) return { watch: "cancelled", t3Status: "cancelled" };
    if (COMPLETED.has(s)) return { watch: "completed", t3Status: s === "idle" ? "idle" : "completed" };
  }
  return undefined;
}

const runsOf = (payload: Record<string, unknown>, thread: Record<string, unknown>): Record<string, unknown>[] =>
  ([thread.recentRuns, payload.recentRuns, thread.runs, payload.runs].find(Array.isArray) as unknown[] | undefined ?? []).filter(isRecord);
const runIdOf = (r: Record<string, unknown>) => str(r.runId) ?? str(r.id);

/**
 * Whether a `t3_thread_read` payload shows the T3 thread still doing work —
 * an active run (possibly a follow-up of `watchedRunId`), delegated children,
 * a thread wait, or background tasks. A thread that is waiting for the user is
 * not "active": that is a settled state Helm should hear about. `runId` is the
 * run to follow next, when the read names one.
 */
export function t3ActiveRun(readPayload: Record<string, unknown> | undefined, watchedRunId?: string): { active: boolean; runId?: string } {
  if (!readPayload) return { active: false };
  const thread = isRecord(readPayload.thread) ? readPayload.thread : readPayload;
  if (needsInput(thread) || needsInput(readPayload)) return { active: false };
  const runs = runsOf(readPayload, thread);
  const activeRuns = runs.filter((r) => ACTIVE_RUN.has(lower(r.status) ?? lower(r.state) ?? ""));
  const latestRunId = str(thread.latestRunId) ?? str(readPayload.latestRunId);
  const latestActive = latestRunId && activeRuns.find((r) => runIdOf(r) === latestRunId) ? latestRunId : undefined;
  // Prefer a follow-up over the run we were already watching.
  const activeIds = activeRuns.map(runIdOf).filter((id): id is string => !!id);
  const runId = str(thread.activeRunId) ?? str(readPayload.activeRunId) ?? latestActive
    ?? activeIds.find((id) => id !== watchedRunId) ?? activeIds[0];
  const active = !!runId
    || activeRuns.length > 0
    || ACTIVE_RUN.has(lower(thread.status) ?? "")
    || thread.blockedOnThreadWait === true || readPayload.blockedOnThreadWait === true
    || nonEmptyArray(thread.pendingBackgroundTasks) || nonEmptyArray(readPayload.pendingBackgroundTasks)
    || ACTIVE_WORK.has(lower(thread.workState) ?? "") || ACTIVE_WORK.has(lower(readPayload.workState) ?? "");
  return { active, runId };
}

/** Whether a `t3_thread_read` payload lists a run that already settled (`watchedRunId` when given). */
export function t3HasSettledRun(readPayload: Record<string, unknown> | undefined, watchedRunId?: string): boolean {
  if (!readPayload) return false;
  const thread = isRecord(readPayload.thread) ? readPayload.thread : readPayload;
  return runsOf(readPayload, thread).some((r) => {
    if (watchedRunId && runIdOf(r) !== watchedRunId) return false;
    const s = lower(r.status) ?? lower(r.state) ?? "";
    return COMPLETED.has(s) || FAILED.has(s) || CANCELLED.has(s) || WAITING.has(s);
  });
}

/**
 * Display metadata from a `t3_thread_wait` / `t3_thread_read` payload: the thread title, link, and
 * the most telling raw status — an active `workState` (`working`, `waiting_for_children`) beats a
 * plain `status`, and a pending question / approval reads as `waiting_input`.
 */
export function t3ThreadMetadata(payload: Record<string, unknown> | undefined): { title?: string; link?: string; t3Status?: string } {
  if (!payload) return {};
  const thread = isRecord(payload.thread) ? payload.thread : undefined;
  const nested = [payload.resultRun, payload.run, thread].filter(isRecord);
  const nodes = [payload, ...nested];
  let t3Status: string | undefined;
  if (nodes.some(needsInput)) t3Status = "waiting_input";
  else {
    const work = nodes.map((n) => lower(n.workState)).find((w) => !!w && ACTIVE_WORK.has(w));
    t3Status = work ?? nodes.map((n) => lower(n.status) ?? lower(n.state)).find((v): v is string => !!v);
  }
  return {
    ...(str(thread?.title) ?? str(payload.title) ? { title: str(thread?.title) ?? str(payload.title) } : {}),
    ...(str(thread?.link) ?? str(payload.link) ? { link: str(thread?.link) ?? str(payload.link) } : {}),
    ...(t3Status ? { t3Status } : {}),
  };
}

/** A raw status that still reads as "working" while Helm keeps watching (terminal words become `running`). */
const liveT3Status = (s: string | undefined): string | undefined => {
  if (!s) return undefined;
  const l = s.toLowerCase();
  return COMPLETED.has(l) || FAILED.has(l) || CANCELLED.has(l) ? "running" : s;
};

/** How a settled `t3_thread_read` payload should be recorded (no poll loop, no wake). */
export function t3ObservedOutcome(payload: Record<string, unknown> | undefined): T3RunOutcome {
  if (!payload) return { watch: "completed", t3Status: "idle" };
  const thread = isRecord(payload.thread) ? payload.thread : payload;
  if (needsInput(thread) || needsInput(payload)) return { watch: "completed", t3Status: "waiting_input" };
  const runs = runsOf(payload, thread);
  const latestRunId = str(thread.latestRunId) ?? str(payload.latestRunId);
  const latest = (latestRunId && runs.find((r) => runIdOf(r) === latestRunId)) || runs[0];
  const runStatus = latest ? lower(latest.status) ?? lower(latest.state) : undefined;
  if (runStatus) {
    if (WAITING.has(runStatus)) return { watch: "completed", t3Status: "waiting_input" };
    if (FAILED.has(runStatus)) return { watch: "failed", t3Status: "failed" };
    if (CANCELLED.has(runStatus)) return { watch: "cancelled", t3Status: "cancelled" };
  }
  const outcome = t3RunOutcome(payload);
  if (outcome) return outcome;
  if (runStatus && COMPLETED.has(runStatus)) return { watch: "completed", t3Status: "completed" };
  return { watch: "completed", t3Status: "idle" };
}

const textOf = (v: unknown): string | undefined => {
  if (typeof v === "string") return v.trim() || undefined;
  if (Array.isArray(v)) {
    const parts = v.map((b) => typeof b === "string" ? b : isRecord(b) && typeof b.text === "string" ? b.text : "").filter(Boolean);
    return parts.join("\n").trim() || undefined;
  }
  return undefined;
};

/** Newest assistant message text in a `t3_thread_read` payload (newest-first or oldest-first lists). */
export function t3LatestReply(payload: Record<string, unknown> | undefined): string | undefined {
  if (!payload) return undefined;
  const list = [payload.messages, payload.items, payload.activity].find(Array.isArray) as unknown[] | undefined;
  if (!list) return undefined;
  const assistant = list.filter(isRecord).filter((m) => {
    const role = str(m.role) ?? str(m.authorType) ?? str(m.author) ?? str(m.kind) ?? str(m.type);
    return !role || /assistant|agent/i.test(role);
  });
  // Pick the newest by `position` / `createdAt` when present, else the first (T3 lists newest first).
  const sorted = [...assistant].sort((a, b) => {
    const pa = typeof a.position === "number" ? a.position : undefined;
    const pb = typeof b.position === "number" ? b.position : undefined;
    if (pa !== undefined && pb !== undefined) return pb - pa;
    const ca = str(a.createdAt), cb = str(b.createdAt);
    return ca && cb ? cb.localeCompare(ca) : 0;
  });
  for (const m of sorted) {
    const text = textOf(m.text) ?? textOf(m.content) ?? textOf(m.body) ?? textOf(m.message);
    if (text) return text;
  }
  return undefined;
}

const MAX_REPLY_CHARS = 6000;
/** Extra polls when `t3_thread_wait` says "idle" but the thread shows no settled run yet. */
const MAX_IDLE_RECHECKS = 3;
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) return resolve();
  // Always yield a macrotask so a server that answers instantly cannot starve the event loop.
  const timer = setTimeout(done, Math.max(0, ms));
  function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
  signal.addEventListener("abort", done, { once: true });
});

export class T3McpWatcher {
  private readonly loops = new Map<string, { id: string; controller: AbortController; done: Promise<void> }>();
  private readonly waitTimeoutMs: number;
  private readonly ttlMs: number;
  private readonly maxRetries: number;
  private readonly backoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly pollDelayMs: number;
  private readonly now: () => number;
  private running = false;

  constructor(private readonly deps: T3McpWatcherOptions) {
    this.waitTimeoutMs = deps.waitTimeoutMs ?? 45_000;
    this.ttlMs = deps.ttlMs ?? 2 * 60 * 60_000;
    this.maxRetries = deps.maxRetries ?? 5;
    this.backoffMs = deps.backoffMs ?? 2_000;
    this.maxBackoffMs = deps.maxBackoffMs ?? 60_000;
    this.pollDelayMs = deps.pollDelayMs ?? 1_000;
    this.now = deps.now ?? Date.now;
  }

  /** Resume every `watching` row (e.g. after a restart). */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.pruneReadOnlyObserved();
    for (const watch of this.list("watching")) this.spawn(watch);
  }

  /**
   * Drop rows v0.1.97 inserted when a Helm chat merely read an unrelated T3 thread. Those were born
   * settled (`created_at = expires_at`, never polled); every real watch expires `ttlMs` after it was created.
   */
  pruneReadOnlyObserved(): number {
    const removed = this.deps.core.db.run(
      "DELETE FROM t3_mcp_watches WHERE status != 'watching' AND attempts = 0 AND created_at = expires_at",
    ).changes;
    if (removed) this.deps.logger?.info("removed T3 Code threads that were only read, never started from Helm", { area: "t3", removed });
    return removed;
  }

  /** Abort every loop; rows stay `watching` so the next `start()` resumes them. */
  async stop(): Promise<void> {
    this.running = false;
    const loops = [...this.loops.values()];
    this.loops.clear();
    for (const loop of loops) loop.controller.abort();
    await Promise.all(loops.map((loop) => loop.done.catch(() => undefined)));
  }

  list(status?: T3CodeWatchStatus): T3McpWatch[] {
    const rows = status
      ? this.deps.core.db.all<Row>("SELECT * FROM t3_mcp_watches WHERE status = ? ORDER BY created_at", status)
      : this.deps.core.db.all<Row>("SELECT * FROM t3_mcp_watches ORDER BY created_at");
    return rows.map(toWatch);
  }

  get(id: string): T3McpWatch | undefined {
    const row = this.deps.core.db.get<Row>("SELECT * FROM t3_mcp_watches WHERE id = ?", id);
    return row && toWatch(row);
  }

  /** Watch a T3 run; deduplicated per (server, thread, run). Returns the watch and whether it already existed. */
  watch(input: T3McpWatchInput): { watch: T3McpWatch; deduped: boolean } {
    const key = this.key(input);
    const active = this.loops.get(key);
    if (active) {
      const existing = this.get(active.id);
      if (existing?.status === "watching") return { watch: existing, deduped: true };
    }
    const existing = this.deps.core.db.get<Row>(
      "SELECT * FROM t3_mcp_watches WHERE status = 'watching' AND server_name = ? AND t3_thread_id = ? AND COALESCE(t3_run_id, '') = ?",
      input.serverName, input.t3ThreadId, input.t3RunId ?? "",
    );
    if (existing) {
      const watch = toWatch(existing);
      this.updateMetadata(watch, { title: input.title, link: input.link });
      if (this.running && !this.loops.has(key)) this.spawn(watch);
      return { watch, deduped: true };
    }
    const now = new Date(this.now()).toISOString();
    const expires = new Date(this.now() + this.ttlMs).toISOString();
    const id = `t3w_${ulid()}`;
    this.deps.core.db.run(
      `INSERT INTO t3_mcp_watches (id, server_name, t3_thread_id, t3_run_id, environment_id, link, helm_thread_id, status, attempts, created_at, updated_at, expires_at, t3_status, title)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'watching', 0, ?, ?, ?, ?, ?)`,
      id, input.serverName, input.t3ThreadId, input.t3RunId ?? null, input.environmentId ?? null, input.link ?? null,
      input.helmThreadId, now, now, expires, liveT3Status(input.t3Status) ?? "running", input.title ?? null,
    );
    const watch = this.get(id)!;
    this.syncThreadLink(watch);
    this.emit(watch);
    if (this.running) this.spawn(watch);
    this.deps.logger?.info("watching T3 Code MCP run", { area: "t3", watchId: id, server: input.serverName, t3ThreadId: input.t3ThreadId, t3RunId: input.t3RunId, helmThreadId: input.helmThreadId });
    return { watch, deduped: false };
  }

  /** The active watch on a T3 thread for one Helm thread (any run), if any. */
  findWatching(serverName: string, t3ThreadId: string, helmThreadId: string): T3McpWatch | undefined {
    const row = this.deps.core.db.get<Row>(
      "SELECT * FROM t3_mcp_watches WHERE status = 'watching' AND server_name = ? AND t3_thread_id = ? AND helm_thread_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1",
      serverName, t3ThreadId, helmThreadId,
    );
    return row && toWatch(row);
  }

  /** The most recent row linking a T3 thread to one Helm thread, whatever its status. */
  findLatest(serverName: string, t3ThreadId: string, helmThreadId: string): T3McpWatch | undefined {
    const row = this.deps.core.db.get<Row>(
      "SELECT * FROM t3_mcp_watches WHERE server_name = ? AND t3_thread_id = ? AND helm_thread_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1",
      serverName, t3ThreadId, helmThreadId,
    );
    return row && toWatch(row);
  }

  /**
   * Record the settled state of a T3 thread a Helm thread is linked to (seen on `t3_thread_read`) so the
   * chat / task shows its link and status. Never starts a poll loop and never wakes Helm. An active watch
   * on the same (server, T3 thread, Helm thread) is left to its loop. Callers check {@link findLatest}
   * first: only `t3_thread_launch` / `t3_thread_send` may link a new T3 thread.
   */
  recordObserved(input: T3McpWatchInput & { status: Exclude<T3CodeWatchStatus, "watching">; t3Status: string }): T3McpWatch {
    const active = this.findWatching(input.serverName, input.t3ThreadId, input.helmThreadId);
    if (active) return active;
    const now = new Date(this.now()).toISOString();
    const current = this.findLatest(input.serverName, input.t3ThreadId, input.helmThreadId);
    if (current) {
      const next = {
        status: input.status,
        t3Status: input.t3Status,
        title: input.title ?? current.title,
        link: input.link ?? current.link,
        environmentId: input.environmentId ?? current.environmentId,
      };
      const changed = next.status !== current.status || next.t3Status !== current.t3Status || next.title !== current.title
        || next.link !== current.link || next.environmentId !== current.environmentId;
      if (!changed) return current;
      this.deps.core.db.run(
        "UPDATE t3_mcp_watches SET status = ?, t3_status = ?, title = ?, link = ?, environment_id = ?, updated_at = ? WHERE id = ? AND status != 'watching'",
        next.status, next.t3Status, next.title ?? null, next.link ?? null, next.environmentId ?? null, now, current.id,
      );
      const updated = this.get(current.id)!;
      this.syncThreadLink(updated);
      this.emit(updated);
      return updated;
    }
    const id = `t3w_${ulid()}`;
    this.deps.core.db.run(
      `INSERT INTO t3_mcp_watches (id, server_name, t3_thread_id, t3_run_id, environment_id, link, helm_thread_id, status, attempts, created_at, updated_at, expires_at, t3_status, title)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
      id, input.serverName, input.t3ThreadId, input.t3RunId ?? null, input.environmentId ?? null, input.link ?? null,
      input.helmThreadId, input.status, now, now, now, input.t3Status, input.title ?? null,
    );
    const watch = this.get(id)!;
    this.syncThreadLink(watch);
    this.emit(watch);
    return watch;
  }

  /**
   * Linked T3 threads for Desktop: every active watch plus recent settled ones, collapsed to the
   * latest row per (Helm thread, T3 thread) — an active row always wins.
   */
  listProtocol(opts: { helmThreadId?: string; taskId?: string; activeOnly?: boolean; limit?: number } = {}): T3CodeWatch[] {
    const limit = Math.max(1, Math.min(opts.limit ?? 100, 200));
    const where: string[] = [];
    const params: string[] = [];
    if (opts.helmThreadId) { where.push("helm_thread_id = ?"); params.push(opts.helmThreadId); }
    if (opts.activeOnly) where.push("status = 'watching'");
    const rows = this.deps.core.db.all<Row>(
      `SELECT * FROM t3_mcp_watches ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY (status = 'watching') DESC, updated_at DESC, id DESC LIMIT 2000`,
      ...params,
    );
    const seen = new Set<string>();
    const taskOf = new Map<string, string | undefined>();
    const out: T3CodeWatch[] = [];
    for (const row of rows) {
      const key = JSON.stringify([row.helm_thread_id, row.t3_thread_id]);
      if (seen.has(key)) continue;
      seen.add(key);
      const watch = this.toProtocolWatch(toWatch(row), taskOf);
      if (!watch) continue;
      if (opts.taskId && watch.taskId !== opts.taskId) continue;
      out.push(watch);
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Wire shape of a watch, with the Helm thread's task resolved. `undefined` when the row does not validate. */
  toProtocolWatch(watch: T3McpWatch, taskCache?: Map<string, string | undefined>): T3CodeWatch | undefined {
    let taskId: string | undefined;
    if (taskCache?.has(watch.helmThreadId)) taskId = taskCache.get(watch.helmThreadId);
    else {
      try { taskId = this.deps.core.getThread(watch.helmThreadId)?.taskId ?? undefined; } catch { taskId = undefined; }
      taskCache?.set(watch.helmThreadId, taskId);
    }
    const parsed = T3CodeWatch.safeParse({
      id: watch.id,
      serverName: watch.serverName,
      t3ThreadId: watch.t3ThreadId,
      ...(watch.t3RunId ? { t3RunId: watch.t3RunId } : {}),
      ...(watch.environmentId ? { environmentId: watch.environmentId } : {}),
      ...(watch.link ? { link: watch.link } : {}),
      ...(watch.title ? { title: watch.title } : {}),
      helmThreadId: watch.helmThreadId,
      ...(taskId && TaskId.safeParse(taskId).success ? { taskId } : {}),
      status: watch.status,
      ...(watch.t3Status ? { t3Status: watch.t3Status } : {}),
      createdAt: watch.createdAt,
      updatedAt: watch.updatedAt,
    });
    return parsed.success ? parsed.data : undefined;
  }

  private emit(watch: T3McpWatch): void {
    if (!this.deps.publish) return;
    const wire = this.toProtocolWatch(watch);
    if (!wire) return;
    try {
      this.deps.publish({ type: "t3.watch.updated", watch: wire });
    } catch (error) {
      this.deps.logger?.warn("could not publish T3 Code watch update", { area: "t3", watchId: watch.id, error: errorMessage(error) });
    }
  }

  /** Persist live metadata on an active watch; writes and emits only when something actually changed. */
  updateMetadata(watch: T3McpWatch, patch: { title?: string; link?: string; t3Status?: string; t3RunId?: string }): void {
    // A loop holds its own copy of the row: pick up what a `t3_thread_read` stored since, so it is never overwritten.
    const stored = this.get(watch.id);
    if (stored) Object.assign(watch, { title: stored.title, link: stored.link, t3Status: stored.t3Status, t3RunId: stored.t3RunId });
    const next = {
      title: patch.title ?? watch.title,
      link: patch.link ?? watch.link,
      t3Status: liveT3Status(patch.t3Status) ?? watch.t3Status,
      t3RunId: patch.t3RunId ?? watch.t3RunId,
    };
    if (next.title === watch.title && next.link === watch.link && next.t3Status === watch.t3Status && next.t3RunId === watch.t3RunId) return;
    const updatedAt = new Date(this.now()).toISOString();
    const changed = this.deps.core.db.run(
      "UPDATE t3_mcp_watches SET title = ?, link = ?, t3_status = ?, t3_run_id = ?, updated_at = ? WHERE id = ? AND status = 'watching'",
      next.title ?? null, next.link ?? null, next.t3Status ?? null, next.t3RunId ?? null, updatedAt, watch.id,
    ).changes;
    if (!changed) return;
    Object.assign(watch, next, { updatedAt });
    this.syncThreadLink(watch);
    this.emit(watch);
  }

  /** Best-effort mirror of a T3 Code watch into generic `thread_links` (never fails existing T3 behavior). */
  private syncThreadLink(watch: T3McpWatch): void {
    try {
      if (!this.deps.core.getThread(watch.helmThreadId)) return;
      this.deps.core.attachThreadLink({
        threadId: watch.helmThreadId as Parameters<HelmCore["attachThreadLink"]>[0]["threadId"],
        kind: "t3_thread",
        externalId: `${watch.serverName}:${watch.t3ThreadId}`,
        url: watch.link,
        title: watch.title ?? "",
        status: watch.t3Status ?? watch.status,
        watchEnabled: watch.status === "watching",
        createdBy: "t3-mcp-watcher",
        meta: {
          serverName: watch.serverName,
          t3ThreadId: watch.t3ThreadId,
          ...(watch.t3RunId ? { t3RunId: watch.t3RunId } : {}),
          ...(watch.environmentId ? { environmentId: watch.environmentId } : {}),
          watchId: watch.id,
          watchStatus: watch.status,
        },
      });
    } catch {
      // Best-effort only: never disrupt T3 watching.
    }
  }

  /** Best-effort attach any PRs reported by `t3_thread_read` onto the Helm thread's `thread_links`. */
  private syncPullRequestLinks(helmThreadId: string, readPayload: Record<string, unknown>): void {
    try {
      if (!this.deps.core.getThread(helmThreadId)) return;
      for (const pr of t3ThreadPullRequests(readPayload)) {
        const status = pr.state === "merged" ? "merged" : pr.state === "closed" ? "closed" : "open";
        this.deps.core.attachThreadLink({
          threadId: helmThreadId as Parameters<HelmCore["attachThreadLink"]>[0]["threadId"],
          kind: "github_pr",
          externalId: `${pr.repo}#${pr.number}`,
          url: pr.url,
          status,
          watchEnabled: status === "open",
          createdBy: "t3-mcp-watcher",
          meta: {
            repo: pr.repo,
            number: pr.number,
            ...(pr.headSha ? { headSha: pr.headSha } : {}),
            source: "t3_code",
          },
        });
      }
    } catch {
      // Best-effort only: never disrupt T3 watching.
    }
  }

  /** Resolves once the loop for `id` (if any) has exited. Test helper. */
  async settled(id: string): Promise<void> {
    for (const loop of this.loops.values()) if (loop.id === id) await loop.done;
  }

  private key(w: Pick<T3McpWatchInput, "serverName" | "t3ThreadId" | "t3RunId">) {
    return JSON.stringify([w.serverName, w.t3ThreadId, w.t3RunId ?? ""]);
  }

  private spawn(watch: T3McpWatch): void {
    const key = this.key(watch);
    if (this.loops.has(key)) return;
    // A loop that moved on to a follow-up run is keyed by its original run id.
    for (const loop of this.loops.values()) if (loop.id === watch.id) return;
    const controller = new AbortController();
    const entry = { id: watch.id, controller, done: Promise.resolve() };
    entry.done = this.loop(watch, controller.signal)
      .catch((error) => this.deps.logger?.warn("T3 Code MCP watch loop crashed", { area: "t3", watchId: watch.id, error: errorMessage(error) }))
      .finally(() => { if (this.loops.get(key) === entry) this.loops.delete(key); });
    this.loops.set(key, entry);
  }

  private async loop(watch: T3McpWatch, signal: AbortSignal): Promise<void> {
    let failures = 0;
    let lastError: string | undefined;
    let idleRechecks = 0;
    let titleLookedUp = false;
    const expiresAt = Date.parse(watch.expiresAt);
    while (!signal.aborted) {
      if (this.now() >= expiresAt) return this.finish(watch, "timed_out", { t3Status: "still running", note: "Helm stopped watching after its 2-hour limit." });
      let outcome: T3RunOutcome | undefined;
      try {
        const result = await this.deps.mcp.callTool(watch.serverName, "t3_thread_wait", {
          threadId: watch.t3ThreadId,
          ...(watch.t3RunId ? { runId: watch.t3RunId } : {}),
          ...(watch.environmentId ? { environmentId: watch.environmentId } : {}),
          timeoutMs: this.waitTimeoutMs,
          untilDelegatedWorkSettled: true,
        }, { timeoutMs: this.waitTimeoutMs + 30_000, signal });
        if (signal.aborted) return;
        this.bumpAttempts(watch.id);
        if (result.isError) throw new Error(result.content.map((b) => b.text ?? "").join("\n").trim().slice(0, 500) || "t3_thread_wait returned an error");
        failures = 0;
        const payload = t3McpPayload(result);
        outcome = t3RunOutcome(payload);
        if (!outcome) this.updateMetadata(watch, t3ThreadMetadata(payload));
      } catch (error) {
        if (signal.aborted) return;
        failures++;
        lastError = errorMessage(error);
        this.deps.logger?.warn("T3 Code MCP wait failed", { area: "t3", watchId: watch.id, failures, error: lastError });
        if (failures > this.maxRetries) return this.finish(watch, "failed", { t3Status: "unknown", note: `Helm could not reach the T3 Code MCP server: ${lastError}` });
        await sleep(Math.min(this.backoffMs * 2 ** (failures - 1), this.maxBackoffMs), signal);
        continue;
      }
      if (!outcome) {
        // T3 names a thread after `t3_thread_launch` returned, and waits don't always carry the name: look it up once.
        if (!watch.title && !titleLookedUp) {
          titleLookedUp = true;
          const { title, link } = t3ThreadMetadata(await this.readThread(watch, signal));
          if (signal.aborted) return;
          this.updateMetadata(watch, { title, link });
        }
        await sleep(this.pollDelayMs, signal);
        continue;
      }
      // Never trust the wait alone: confirm on the thread itself that nothing is still running.
      const read = await this.readThread(watch, signal);
      if (signal.aborted) return;
      if (read && outcome.t3Status !== "waiting_input") {
        const active = t3ActiveRun(read, watch.t3RunId);
        if (active.active) {
          // A follow-up run, delegated child, or background task is still going: follow it.
          if (active.runId && active.runId !== watch.t3RunId) this.followRun(watch, active.runId);
          const meta = t3ThreadMetadata(read);
          this.updateMetadata(watch, { ...meta, t3Status: meta.t3Status ?? "running" });
          await sleep(this.pollDelayMs, signal);
          continue;
        }
        // `t3_thread_wait` answers "idle" at once when the run has not started yet; give it a moment.
        if (outcome.t3Status === "idle" && idleRechecks < MAX_IDLE_RECHECKS && !t3HasSettledRun(read, watch.t3RunId)) {
          idleRechecks++;
          await sleep(this.pollDelayMs, signal);
          continue;
        }
      }
      return this.finish(watch, outcome.watch, { t3Status: outcome.t3Status }, read);
    }
  }

  /** `t3_thread_read` payload, or `undefined` when the read failed (the caller goes on without it). */
  private async readThread(watch: T3McpWatch, signal?: AbortSignal): Promise<Record<string, unknown> | undefined> {
    try {
      const read = await this.deps.mcp.callTool(watch.serverName, "t3_thread_read", {
        threadId: watch.t3ThreadId, ...(watch.environmentId ? { environmentId: watch.environmentId } : {}), limit: 3, maxCharsPerItem: 8000,
      }, { timeoutMs: 30_000, ...(signal ? { signal } : {}) });
      return read.isError ? undefined : t3McpPayload(read);
    } catch (error) {
      this.deps.logger?.warn("T3 Code MCP read failed; continuing without it", { area: "t3", watchId: watch.id, error: errorMessage(error) });
      return undefined;
    }
  }

  private followRun(watch: T3McpWatch, runId: string) {
    this.deps.logger?.info("T3 Code thread started a follow-up run; still watching", { area: "t3", watchId: watch.id, from: watch.t3RunId, to: runId });
    this.updateMetadata(watch, { t3RunId: runId });
  }

  private bumpAttempts(id: string) {
    this.deps.core.db.run("UPDATE t3_mcp_watches SET attempts = attempts + 1, updated_at = ? WHERE id = ?", new Date(this.now()).toISOString(), id);
  }

  private async finish(
    watch: T3McpWatch,
    status: Exclude<T3CodeWatchStatus, "watching">,
    info: { t3Status: string; note?: string },
    readPayload?: Record<string, unknown>,
  ): Promise<void> {
    const reply = status !== "timed_out" && !info.note ? t3LatestReply(readPayload) : undefined;
    // Claim the terminal state first: only the caller that flips `watching` wakes Helm.
    const meta = t3ThreadMetadata(readPayload);
    const updatedAt = new Date(this.now()).toISOString();
    const claimed = this.deps.core.db.run(
      "UPDATE t3_mcp_watches SET status = ?, t3_status = ?, title = COALESCE(?, title), link = COALESCE(?, link), updated_at = ? WHERE id = ? AND status = 'watching'",
      status, info.t3Status, meta.title ?? null, meta.link ?? null, updatedAt, watch.id,
    ).changes;
    if (!claimed) return;
    const settled = this.get(watch.id);
    if (settled) {
      this.syncThreadLink(settled);
      this.emit(settled);
    }
    const thread = this.deps.core.getThread(watch.helmThreadId);
    if (!thread || thread.status === "archived") {
      this.deps.logger?.info("T3 Code MCP run settled; Helm thread gone or archived", { area: "t3", watchId: watch.id, helmThreadId: watch.helmThreadId });
      return;
    }
    if (readPayload) this.syncPullRequestLinks(watch.helmThreadId, readPayload);
    if (thread.taskId && readPayload) this.attachTaskPullRequest(thread.taskId, readPayload, watch.id);
    const content = formatT3Update(watch, info.t3Status, reply, info.note);
    try {
      // `followup`: queue behind an active Helm run instead of steering / interrupting it.
      this.deps.core.sendToThread(watch.helmThreadId, {
        content, authorType: "system", authorId: "t3-mcp-watcher", authorName: "T3 Code", delivery: "followup", wake: true,
      });
    } catch (error) {
      this.deps.logger?.warn("could not post T3 Code MCP result", { area: "t3", watchId: watch.id, error: errorMessage(error) });
    }
  }

  /** Attach the T3 thread's primary PR to the linked Helm task so Pull Request & Gates stays up to date. */
  private attachTaskPullRequest(taskId: string, readPayload: Record<string, unknown>, watchId: string): void {
    const found = t3ThreadPullRequest(readPayload);
    if (!found) return;
    try {
      const existing = this.deps.core.tasks.get(taskId)?.pr;
      // A chat may also message other tasks' threads: only the thread that owns the linked PR may replace it.
      if (existing && !t3ThreadPullRequests(readPayload).some((pr) => pr.repo === existing.repo && pr.number === existing.number)) return;
      const base = existing && existing.repo === found.repo && existing.number === found.number ? existing : undefined;
      const pr = TaskPRInfo.parse({
        ...base,
        repo: found.repo,
        number: found.number,
        url: found.url,
        ...(found.headSha ? { headSha: found.headSha } : {}),
      });
      this.deps.core.updateTask(taskId, { pr }, "t3-mcp-watcher");
    } catch (error) {
      this.deps.logger?.warn("could not link T3 Code PR onto Helm task", { area: "t3", watchId, taskId, error: errorMessage(error) });
    }
  }
}

interface T3PullRequest { repo: string; number: number; url: string; headSha?: string; state?: string }

/** Every PR linked to the thread in a `t3_thread_read` payload. */
function t3ThreadPullRequests(payload: Record<string, unknown> | undefined): T3PullRequest[] {
  if (!payload) return [];
  const thread = isRecord(payload.thread) ? payload.thread : payload;
  const rawList: unknown[] = [];
  if (Array.isArray(thread.pullRequests)) rawList.push(...thread.pullRequests);
  if (isRecord(thread.linkedPullRequest)) rawList.push(thread.linkedPullRequest);
  return rawList.filter(isRecord).map((pr) => {
    const repo = str(pr.repository) ?? str(pr.repo);
    const number = typeof pr.number === "number" && Number.isInteger(pr.number) && pr.number > 0 ? pr.number : undefined;
    const url = str(pr.url) ?? (repo && number ? `https://github.com/${repo}/pull/${number}` : undefined);
    const headSha = str(pr.headSha) ?? str(pr.head_sha);
    const state = str(pr.state)?.toLowerCase();
    return repo && number && url ? { repo, number, url, ...(headSha && headSha.length >= 7 ? { headSha } : {}), state } : undefined;
  }).filter((x) => !!x) as T3PullRequest[];
}

/** Extract the primary PR (preferring an open one) from a `t3_thread_read` payload. */
export function t3ThreadPullRequest(payload: Record<string, unknown> | undefined): Omit<T3PullRequest, "state"> | undefined {
  const candidates = t3ThreadPullRequests(payload);
  if (!candidates.length) return undefined;
  const open = candidates.filter((c) => c.state === "open");
  const picked = (open.length ? open : candidates).at(-1)!;
  return { repo: picked.repo, number: picked.number, url: picked.url, ...(picked.headSha ? { headSha: picked.headSha } : {}) };
}

export function formatT3Update(watch: Pick<T3McpWatch, "t3ThreadId" | "link" | "serverName">, t3Status: string, reply?: string, note?: string): string {
  const trimmed = reply && reply.length > MAX_REPLY_CHARS ? `${reply.slice(0, MAX_REPLY_CHARS)}…` : reply;
  return [
    `T3 Code thread ${watch.link ?? watch.t3ThreadId} (${watch.serverName}) settled: **${t3Status}**.`,
    `threadId for T3 tools: ${watch.t3ThreadId}`,
    t3Status === "completed" && "The turn ended; that does not make a PR ready. Before you recommend or order a merge, check its live CI and review, and t3_thread_search the topic: a newer thread may have shipped the same change already.",
    note,
    t3Status === "waiting_input" && "It is waiting for input. Answer it with t3_thread_send or ask the owner.",
    trimmed ? `Latest reply:\n\n${trimmed}` : !note && "No reply text was available; read it with t3_thread_read if needed.",
  ].filter(Boolean).join("\n\n");
}
