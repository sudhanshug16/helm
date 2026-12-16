import type { HelmCore } from "@helm/core";
import { ulid } from "@helm/protocol";
import type { McpCallOptions, McpCallResult } from "../tools/mcp-client";
import { errorMessage, type Logger } from "../util/log";

/**
 * Watches T3 Code runs that Helm started over a registered T3 Code MCP server
 * (`t3_thread_launch` / `t3_thread_send`) and wakes the originating Helm thread
 * once, when the run settles. Waiting is a plain `t3_thread_wait` long-poll, so
 * it costs zero LLM tokens. Watches live in the pod-local `t3_mcp_watches`
 * table (schema v15, never replicated) and resume after a daemon restart.
 */

export type T3McpWatchStatus = "watching" | "completed" | "failed" | "cancelled" | "timed_out";

export interface T3McpWatchInput {
  serverName: string;
  t3ThreadId: string;
  t3RunId?: string;
  environmentId?: string;
  link?: string;
  helmThreadId: string;
}

export interface T3McpWatch extends T3McpWatchInput {
  id: string;
  status: T3McpWatchStatus;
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
}

interface Row {
  id: string; server_name: string; t3_thread_id: string; t3_run_id: string | null; environment_id: string | null;
  link: string | null; helm_thread_id: string; status: T3McpWatchStatus; attempts: number;
  created_at: string; updated_at: string; expires_at: string;
}

const toWatch = (r: Row): T3McpWatch => ({
  id: r.id, serverName: r.server_name, t3ThreadId: r.t3_thread_id, t3RunId: r.t3_run_id ?? undefined,
  environmentId: r.environment_id ?? undefined, link: r.link ?? undefined, helmThreadId: r.helm_thread_id,
  status: r.status, attempts: r.attempts, createdAt: r.created_at, updatedAt: r.updated_at, expiresAt: r.expires_at,
});

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => typeof v === "string" && v.trim() ? v.trim() : undefined;

/** The JSON payload of an MCP tool result: `structuredContent`, a JSON text block, or the object itself. */
export function t3McpPayload(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  if (isRecord(raw.structuredContent)) return raw.structuredContent;
  if (isRecord(raw.result)) return raw.result;
  const content = Array.isArray(raw.content) ? raw.content : undefined;
  if (content) {
    for (const block of content) {
      if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
      try {
        const parsed = JSON.parse(block.text) as unknown;
        if (isRecord(parsed)) return parsed;
      } catch { /* not JSON */ }
    }
    if (typeof raw.text === "string") {
      try { const parsed = JSON.parse(raw.text) as unknown; if (isRecord(parsed)) return parsed; } catch { /* not JSON */ }
    }
    return undefined;
  }
  return raw;
}

/** Thread / run identifiers in a `t3_thread_launch` / `t3_thread_send` result. */
export function t3LaunchInfo(raw: unknown): { threadId?: string; runId?: string; environmentId?: string; link?: string; status?: string } | undefined {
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
  };
}

/** Statuses a launch can return that mean nothing is running, so there is nothing to watch. */
export const T3_IDLE_STATUSES = new Set(["idle", "completed", "failed", "cancelled", "canceled", "error"]);

export type T3RunOutcome = { watch: Exclude<T3McpWatchStatus, "watching" | "timed_out">; t3Status: string };

const COMPLETED = new Set(["completed", "complete", "succeeded", "success", "done", "finished", "settled", "idle"]);
const FAILED = new Set(["failed", "failure", "error", "errored"]);
const CANCELLED = new Set(["cancelled", "canceled", "interrupted", "stopped", "aborted"]);
const WAITING = new Set(["waiting_input", "waiting_for_input", "awaiting_input", "needs_input", "waiting_decision", "waiting_approval"]);

/** Whether a `t3_thread_wait` payload means the run settled (or now needs the user); `undefined` = still running. */
export function t3RunOutcome(payload: Record<string, unknown> | undefined): T3RunOutcome | undefined {
  if (!payload) return undefined;
  if (payload.pendingQuestion || payload.pendingApproval) return { watch: "completed", t3Status: "waiting_input" };
  const nested = [payload.resultRun, payload.run, payload.thread].filter(isRecord);
  for (const n of nested) if (n.pendingQuestion || n.pendingApproval) return { watch: "completed", t3Status: "waiting_input" };
  if (payload.timedOut === true) return undefined;
  const statuses = [payload.status, payload.state, ...nested.flatMap((n) => [n.status, n.state])]
    .map((s) => typeof s === "string" ? s.trim().toLowerCase() : undefined).filter((s): s is string => !!s);
  for (const s of statuses) {
    if (WAITING.has(s)) return { watch: "completed", t3Status: "waiting_input" };
    if (FAILED.has(s)) return { watch: "failed", t3Status: "failed" };
    if (CANCELLED.has(s)) return { watch: "cancelled", t3Status: "cancelled" };
    if (COMPLETED.has(s)) return { watch: "completed", t3Status: s === "idle" ? "idle" : "completed" };
  }
  return undefined;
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
    for (const watch of this.list("watching")) this.spawn(watch);
  }

  /** Abort every loop; rows stay `watching` so the next `start()` resumes them. */
  async stop(): Promise<void> {
    this.running = false;
    const loops = [...this.loops.values()];
    this.loops.clear();
    for (const loop of loops) loop.controller.abort();
    await Promise.all(loops.map((loop) => loop.done.catch(() => undefined)));
  }

  list(status?: T3McpWatchStatus): T3McpWatch[] {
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
      if (this.running && !this.loops.has(key)) this.spawn(watch);
      return { watch, deduped: true };
    }
    const now = new Date(this.now()).toISOString();
    const expires = new Date(this.now() + this.ttlMs).toISOString();
    const id = `t3w_${ulid()}`;
    this.deps.core.db.run(
      `INSERT INTO t3_mcp_watches (id, server_name, t3_thread_id, t3_run_id, environment_id, link, helm_thread_id, status, attempts, created_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'watching', 0, ?, ?, ?)`,
      id, input.serverName, input.t3ThreadId, input.t3RunId ?? null, input.environmentId ?? null, input.link ?? null,
      input.helmThreadId, now, now, expires,
    );
    const watch = this.get(id)!;
    if (this.running) this.spawn(watch);
    this.deps.logger?.info("watching T3 Code MCP run", { area: "t3", watchId: id, server: input.serverName, t3ThreadId: input.t3ThreadId, t3RunId: input.t3RunId, helmThreadId: input.helmThreadId });
    return { watch, deduped: false };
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
        outcome = t3RunOutcome(t3McpPayload(result));
      } catch (error) {
        if (signal.aborted) return;
        failures++;
        lastError = errorMessage(error);
        this.deps.logger?.warn("T3 Code MCP wait failed", { area: "t3", watchId: watch.id, failures, error: lastError });
        if (failures > this.maxRetries) return this.finish(watch, "failed", { t3Status: "unknown", note: `Helm could not reach the T3 Code MCP server: ${lastError}` });
        await sleep(Math.min(this.backoffMs * 2 ** (failures - 1), this.maxBackoffMs), signal);
        continue;
      }
      if (outcome) return this.finish(watch, outcome.watch, { t3Status: outcome.t3Status });
      await sleep(this.pollDelayMs, signal);
    }
  }

  private bumpAttempts(id: string) {
    this.deps.core.db.run("UPDATE t3_mcp_watches SET attempts = attempts + 1, updated_at = ? WHERE id = ?", new Date(this.now()).toISOString(), id);
  }

  private async finish(watch: T3McpWatch, status: Exclude<T3McpWatchStatus, "watching">, info: { t3Status: string; note?: string }): Promise<void> {
    let reply: string | undefined;
    if (status !== "timed_out" && !info.note) {
      try {
        const read = await this.deps.mcp.callTool(watch.serverName, "t3_thread_read", {
          threadId: watch.t3ThreadId, ...(watch.environmentId ? { environmentId: watch.environmentId } : {}), limit: 3, maxCharsPerItem: 8000,
        }, { timeoutMs: 30_000 });
        if (!read.isError) reply = t3LatestReply(t3McpPayload(read));
      } catch (error) {
        this.deps.logger?.warn("T3 Code MCP read failed; waking Helm without the reply", { area: "t3", watchId: watch.id, error: errorMessage(error) });
      }
    }
    // Claim the terminal state first: only the caller that flips `watching` wakes Helm.
    const claimed = this.deps.core.db.run(
      "UPDATE t3_mcp_watches SET status = ?, updated_at = ? WHERE id = ? AND status = 'watching'",
      status, new Date(this.now()).toISOString(), watch.id,
    ).changes;
    if (!claimed) return;
    const thread = this.deps.core.getThread(watch.helmThreadId);
    if (!thread || thread.status === "archived") {
      this.deps.logger?.info("T3 Code MCP run settled; Helm thread gone or archived", { area: "t3", watchId: watch.id, helmThreadId: watch.helmThreadId });
      return;
    }
    const content = formatT3Update(watch, info.t3Status, reply, info.note);
    try {
      this.deps.core.sendToThread(watch.helmThreadId, { content, authorType: "system", authorId: "t3-mcp-watcher", authorName: "T3 Code", wake: true });
    } catch (error) {
      this.deps.logger?.warn("could not post T3 Code MCP result", { area: "t3", watchId: watch.id, error: errorMessage(error) });
    }
  }
}

export function formatT3Update(watch: Pick<T3McpWatch, "t3ThreadId" | "link" | "serverName">, t3Status: string, reply?: string, note?: string): string {
  const trimmed = reply && reply.length > MAX_REPLY_CHARS ? `${reply.slice(0, MAX_REPLY_CHARS)}…` : reply;
  return [
    `T3 Code thread ${watch.link ?? watch.t3ThreadId} (${watch.serverName}) settled: **${t3Status}**.`,
    note,
    t3Status === "waiting_input" && "It is waiting for input. Answer it with t3_thread_send or ask the owner.",
    trimmed ? `Latest reply:\n\n${trimmed}` : !note && "No reply text was available; read it with t3_thread_read if needed.",
  ].filter(Boolean).join("\n\n");
}
