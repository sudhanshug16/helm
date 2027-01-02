import {
  AgentRunStatus,
  isTerminalRunStatus,
  MAX_RUN_STALLS,
  newId,
  NOBODY,
  TERMINAL_RUN_STATUSES,
  type AgentId,
  type AgentRun,
  type MessageId,
  type PodId,
  type RunId,
  type TaskId,
  type ThreadId,
  type TriggerId,
} from "@helm/protocol";
import type { SqlParam } from "../db/database";
import type { Fields } from "../oplog/sync";
import { badRequest, conflict, notFound } from "../util/errors";
import { compact, decodeCursor, opt, pageResult, placeholders } from "../util/rows";
import { nowOf, type CoreContext } from "./context";
import type { RoleRepository } from "./roles";

interface RunRow {
  id: string;
  agent_id: string;
  thread_id: string;
  task_id: string | null;
  pod_id: string;
  epoch: number;
  stays: number;
  stalls: number;
  status: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  estimated_cost_usd: number;
  trigger_id: string | null;
  due_at: string | null;
  topic: string | null;
  started_at: string | null;
  finished_at: string | null;
  summary: string | null;
  error: string | null;
  waiting_json: string | null;
  tried_json: string | null;
  created_at: string;
}

const runFromRow = (r: RunRow): AgentRun =>
  compact({
    id: r.id as RunId,
    agentId: r.agent_id as AgentId,
    threadId: r.thread_id as ThreadId,
    taskId: opt(r.task_id) as TaskId | undefined,
    podId: r.pod_id as PodId,
    epoch: r.epoch,
    stays: r.stays ? true : undefined,
    stalls: r.stalls || undefined,
    status: r.status as AgentRunStatus,
    model: r.model,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    cachedTokens: r.cached_tokens,
    estimatedCostUsd: r.estimated_cost_usd,
    triggerId: opt(r.trigger_id) as TriggerId | undefined,
    dueAt: opt(r.due_at),
    topic: opt(r.topic),
    startedAt: opt(r.started_at),
    finishedAt: opt(r.finished_at),
    summary: opt(r.summary),
    error: opt(r.error),
    waiting: r.waiting_json ? JSON.parse(r.waiting_json) as MessageId[] : undefined,
    tried: r.tried_json ? JSON.parse(r.tried_json) as string[] : undefined,
  });

export interface NewRunInput {
  /** When it is made from what started it (`HelmCore.startOnce`). */
  id?: RunId;
  agentId: string;
  threadId: string;
  taskId?: string;
  model?: string;
  triggerId?: TriggerId;
  dueAt?: string;
  topic?: string;
  podId: PodId;
  /** `queued` (default), `running` (stamps startedAt), or `skipped` with the reason in `error`: nobody will begin it. */
  status?: "queued" | "running" | "skipped";
  error?: string;
  /** The message it is queued for. */
  messageId?: string;
}

/** The epoch in which the writer got the run. A write from an older one is refused, also when the run came back to this pod. */
interface HeldEpoch {
  epoch?: number;
}

export interface RunStatusExtra extends HeldEpoch {
  summary?: string;
  error?: string;
}

export interface TokenUsageDelta extends HeldEpoch {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  costUsd?: number;
}

export interface RunStatsBucket {
  runs: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
}

export interface RunStats {
  totals: RunStatsBucket;
  byRole: (RunStatsBucket & { roleId: string; slug?: string })[];
  byModel: (RunStatsBucket & { model: string })[];
  byStatus: Record<AgentRunStatus, number>;
}

/**
 * `status NOT IN (terminal)` written as the ranges between the terminal values, so SQLite can seek
 * `idx_agent_runs_status` instead of reading every run. Like NOT IN, it matches every non-terminal
 * status, including one synced from a newer pod that this version does not know.
 */
const TERMINAL_SORTED = [...TERMINAL_RUN_STATUSES].sort();
const ACTIVE_RUN_FILTER = [
  "status < ?",
  ...TERMINAL_SORTED.slice(1).map(() => "(status > ? AND status < ?)"),
  "status > ?",
].join(" OR ");
const ACTIVE_RUN_PARAMS = TERMINAL_SORTED.flatMap((s) => [s, s]);

export class RunRepository {
  constructor(
    private readonly ctx: CoreContext,
    private readonly roles: RoleRepository,
  ) {}

  get(id: string): AgentRun | undefined {
    const r = this.ctx.db.get<RunRow>("SELECT * FROM agent_runs WHERE id = ?", id);
    return r ? runFromRow(r) : undefined;
  }

  require(id: string): AgentRun {
    const r = this.get(id);
    if (!r) throw notFound("run", id);
    return r;
  }

  start(input: NewRunInput): AgentRun {
    const role = this.roles.require(input.agentId);
    if (!this.ctx.db.get("SELECT 1 FROM threads WHERE id = ?", input.threadId)) throw notFound("thread", input.threadId);
    const id = input.id ?? newId("run");
    const now = nowOf(this.ctx);
    const status = input.status ?? "queued";
    this.ctx.oplog.commit("agent_runs", id, "upsert", {
      id,
      agent_id: role.id,
      thread_id: input.threadId,
      task_id: input.taskId ?? null,
      pod_id: input.podId,
      epoch: 1,
      stays: 0,
      stalls: 0,
      status,
      model: input.model ?? role.modelConfig.model,
      input_tokens: 0,
      output_tokens: 0,
      cached_tokens: 0,
      estimated_cost_usd: 0,
      trigger_id: input.triggerId,
      due_at: input.dueAt,
      topic: input.topic,
      started_at: status === "running" ? now : null,
      finished_at: status === "skipped" ? now : null,
      summary: null,
      error: input.error ?? null,
      waiting_json: input.messageId ? JSON.stringify([input.messageId]) : null,
      tried_json: null,
      created_at: now,
    });
    return this.get(id) as AgentRun;
  }

  setWaiting(id: string, messageIds: readonly string[]): AgentRun {
    return this.write(this.require(id), { waiting_json: JSON.stringify(messageIds) });
  }

  /** This pod's run answers these messages now, and stands for the due time. */
  join(id: string, messageIds: readonly string[], dueAt: string | undefined): AgentRun {
    return this.write(this.requireHeld(id), { waiting_json: JSON.stringify(messageIds), due_at: dueAt });
  }

  /** End a run that nobody began, and that nobody else has. */
  skip(id: string, why: { error: string } | { summary: string }): AgentRun {
    return this.ctx.db.tx(() => {
      const run = this.require(id);
      if (run.status !== "queued" || run.startedAt) throw conflict(`run ${id} is ${run.status} and has begun`);
      if (run.podId !== NOBODY && run.podId !== this.ctx.podId) throw conflict(`run ${id} belongs to ${run.podId}`);
      return this.write(run, { status: "skipped", finished_at: nowOf(this.ctx), ...why });
    });
  }

  setRoutedModel(id: string, model: string): void {
    const run = this.requireHeld(id);
    if (run.status === "queued" && run.model !== model) this.write(run, { model });
  }

  /** Every write names the hold it was made under: `RunClock` in the op log orders by it. */
  private write(run: Pick<AgentRun, "id" | "podId" | "epoch">, fields: Fields): AgentRun {
    this.ctx.oplog.commit("agent_runs", run.id, "patch", { ...fields, pod_id: run.podId, epoch: run.epoch });
    return this.require(run.id);
  }

  /** The run, if this pod has it (since `epoch`, when given). */
  private requireHeld(id: string, epoch?: number): AgentRun {
    const run = this.require(id);
    if (run.podId !== this.ctx.podId || (epoch !== undefined && epoch !== run.epoch)) {
      throw conflict(`run ${id} went on elsewhere: ${run.podId} has it (epoch ${run.epoch})`);
    }
    return run;
  }

  /**
   * Give a run to `podId`, or start it again on the pod that has it: it is queued there under the higher `epoch`.
   * Past `MAX_RUN_STALLS` consecutive starts without progress it fails instead. `stays`: nobody else may take it from
   * that pod. `progressed`: the previous start finished a step or wrote text, resetting the stall count.
   */
  move(id: string, { stays = false, progressed = false, tried, ...to }: { podId: PodId; epoch: number; stays?: boolean; progressed?: boolean; tried?: readonly string[] }): AgentRun {
    return this.ctx.db.tx(() => {
      const run = this.require(id);
      if (isTerminalRunStatus(run.status)) throw conflict(`run ${id} already ${run.status}`);
      if (to.epoch <= run.epoch) throw conflict(`run ${id} is already at epoch ${run.epoch}, on ${run.podId}`);
      const stalls = progressed ? 0 : run.status === "queued" ? (run.stalls ?? 0) : (run.stalls ?? 0) + 1;
      const broken = stalls > MAX_RUN_STALLS;
      const mergedTried = tried?.length || run.tried?.length
        ? [...new Set([...(run.tried ?? []), ...(tried ?? [])])]
        : undefined;
      return this.write({ id: run.id, ...to }, {
        status: broken ? "failed" : "queued",
        // What only that computer has stays there, also when it starts again.
        stays: stays || (run.stays && to.podId === run.podId) ? 1 : 0,
        stalls,
        // The messages it has from now on. The pod that had it compares them with the ones it knows of.
        waiting_json: run.waiting ? JSON.stringify(run.waiting) : null,
        tried_json: mergedTried?.length ? JSON.stringify(mergedTried) : null,
        finished_at: broken ? nowOf(this.ctx) : null,
        error: broken ? "started many times without finishing" : null,
        summary: null,
      });
    });
  }

  /** Add token usage (deltas) and the resulting cost to a run. */
  updateTokens(id: string, delta: TokenUsageDelta): AgentRun {
    for (const v of [delta.inputTokens, delta.outputTokens, delta.cachedTokens, delta.costUsd]) {
      if (v !== undefined && (!Number.isFinite(v) || v < 0)) throw badRequest("token / cost deltas must be non-negative");
    }
    return this.ctx.db.tx(() => {
      const run = this.requireHeld(id, delta.epoch);
      const inT = delta.inputTokens ?? 0;
      const outT = delta.outputTokens ?? 0;
      const cachedT = delta.cachedTokens ?? 0;
      return this.write(run, {
        input_tokens: run.inputTokens + inT,
        output_tokens: run.outputTokens + outT,
        cached_tokens: run.cachedTokens + cachedT,
        estimated_cost_usd: Math.round((run.estimatedCostUsd + (delta.costUsd ?? 0)) * 1e8) / 1e8,
      });
    });
  }

  /** Transition a run this pod has. Terminal runs are immutable. */
  updateStatus(id: string, status: AgentRunStatus, extra: RunStatusExtra = {}): AgentRun {
    return this.ctx.db.tx(() => this.transition(this.requireHeld(id, extra.epoch), status, extra));
  }

  /** Any pod may stop a run, whoever has it. */
  cancel(id: string): AgentRun {
    return this.ctx.db.tx(() => this.transition(this.require(id), "cancelled"));
  }

  private transition(run: AgentRun, status: AgentRunStatus, extra: RunStatusExtra = {}): AgentRun {
    if (isTerminalRunStatus(run.status)) throw conflict(`run ${run.id} already ${run.status}`);
    const now = nowOf(this.ctx);
    return this.write(run, {
      status,
      started_at: run.startedAt ?? (status === "queued" ? undefined : now),
      finished_at: isTerminalRunStatus(status) ? now : undefined,
      summary: extra.summary,
      error: extra.error,
    });
  }

  list(
    q: { threadId?: string; taskId?: string; triggerId?: string; status?: AgentRunStatus[]; limit?: number; cursor?: string } = {},
  ): { items: AgentRun[]; nextCursor?: string } {
    const limit = q.limit ?? 50;
    const offset = decodeCursor(q.cursor);
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (q.threadId) (where.push("thread_id = ?"), params.push(q.threadId));
    if (q.taskId) (where.push("task_id = ?"), params.push(q.taskId));
    if (q.triggerId) (where.push("trigger_id = ?"), params.push(q.triggerId));
    if (q.status) (where.push(`status IN (${placeholders(q.status.length)})`), params.push(...q.status));
    const rows = this.ctx.db.all<RunRow>(
      `SELECT * FROM agent_runs ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      ...params,
      limit + 1,
      offset,
    );
    return pageResult(rows.map(runFromRow), limit, offset);
  }

  /** The newest due time of a trigger that has a run, however that ended. */
  lastDue(triggerId: string): string | undefined {
    return this.ctx.db.get<{ due_at: string | null }>("SELECT MAX(due_at) AS due_at FROM agent_runs WHERE trigger_id = ?", triggerId)?.due_at ?? undefined;
  }

  /** Multi-miss lines of this trigger with a due time strictly after `dueAt`. */
  multiMissesAfter(triggerId: string, dueAt: string): { dueAt: string; count: number }[] {
    const rows = this.ctx.db.all<{ due_at: string; error: string }>(
      "SELECT due_at, error FROM agent_runs WHERE trigger_id = ? AND status = 'skipped' AND due_at > ? AND error LIKE 'Missed % times %'",
      triggerId, dueAt,
    );
    return rows.flatMap((row) => {
      const n = Number(/^Missed (\d+) times\b/.exec(row.error)?.[1]);
      return Number.isFinite(n) && n > 1 ? [{ dueAt: row.due_at, count: n }] : [];
    });
  }

  /**
   * The run that acts on a message posted earlier, worked out from the times: with `steer`, one that was active when
   * it was posted, else the first one started since (it read the message from the transcript).
   */
  forMessage(m: { threadId: string; createdAt: string }, steer: boolean): { run: AgentRun; steered: boolean } | undefined {
    const rows = this.ctx.db.all<RunRow>(
      `SELECT * FROM agent_runs WHERE thread_id = ? AND (created_at >= ? OR finished_at IS NULL OR finished_at > ?)
       ORDER BY created_at, rowid`,
      m.threadId, m.createdAt, m.createdAt,
    );
    const active = steer ? rows.filter((r) => r.created_at < m.createdAt) : [];
    // A harness that cannot take a message mid-turn cancels the turn and goes on in a new run.
    const row = active.find((r) => r.status !== "cancelled") ?? rows.find((r) => r.created_at >= m.createdAt) ?? active[0];
    return row && { run: runFromRow(row), steered: active.length > 0 };
  }

  /** Every non-terminal run (queued, running, waiting for input), oldest first; ties in insertion order. */
  listActive(): AgentRun[] {
    return this.ctx.db
      .all<RunRow>(`SELECT * FROM agent_runs WHERE ${ACTIVE_RUN_FILTER} ORDER BY created_at, rowid`, ...ACTIVE_RUN_PARAMS)
      .map(runFromRow);
  }

  /** Token and cost totals, by role and by model, for runs created in `[since, until)`. */
  stats(q: { since?: string; until?: string } = {}): RunStats {
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (q.since) (where.push("created_at >= ?"), params.push(q.since));
    if (q.until) (where.push("created_at < ?"), params.push(q.until));
    const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const agg = `COUNT(*) AS runs, COALESCE(SUM(input_tokens),0) AS inputTokens, COALESCE(SUM(output_tokens),0) AS outputTokens,
      COALESCE(SUM(cached_tokens),0) AS cachedTokens, COALESCE(SUM(estimated_cost_usd),0) AS costUsd`;
    const totals = this.ctx.db.get<RunStatsBucket>(`SELECT ${agg} FROM agent_runs ${w}`, ...params) as RunStatsBucket;
    const byRole = this.ctx.db
      .all<RunStatsBucket & { roleId: string }>(
        `SELECT agent_id AS roleId, ${agg} FROM agent_runs ${w} GROUP BY agent_id ORDER BY costUsd DESC, roleId`,
        ...params,
      )
      .map((r) => compact({ ...r, slug: this.roles.get(r.roleId)?.slug }));
    const byModel = this.ctx.db.all<RunStatsBucket & { model: string }>(
      `SELECT model, ${agg} FROM agent_runs ${w} GROUP BY model ORDER BY costUsd DESC, model`,
      ...params,
    );
    const byStatus = Object.fromEntries(
      AgentRunStatus.options.map((s) => [s, 0]),
    ) as Record<AgentRunStatus, number>;
    for (const r of this.ctx.db.all<{ status: AgentRunStatus; n: number }>(
      `SELECT status, COUNT(*) AS n FROM agent_runs ${w} GROUP BY status`,
      ...params,
    )) {
      byStatus[r.status] = r.n;
    }
    return { totals, byRole, byModel, byStatus };
  }
}
