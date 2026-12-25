import {
  isTerminalRunStatus,
  newId,
  TERMINAL_RUN_STATUSES,
  type AgentId,
  type AgentRun,
  type AgentRunStatus,
  type EventId,
  type PodId,
  type RunId,
  type TaskId,
  type ThreadId,
} from "@helm/protocol";
import type { SqlParam } from "../db/database";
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
  status: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  estimated_cost_usd: number;
  trigger_event_id: string | null;
  started_at: string | null;
  finished_at: string | null;
  summary: string | null;
  error: string | null;
  created_at: string;
}

const runFromRow = (r: RunRow): AgentRun =>
  compact({
    id: r.id as RunId,
    agentId: r.agent_id as AgentId,
    threadId: r.thread_id as ThreadId,
    taskId: opt(r.task_id) as TaskId | undefined,
    podId: r.pod_id as PodId,
    status: r.status as AgentRunStatus,
    model: r.model,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    cachedTokens: r.cached_tokens,
    estimatedCostUsd: r.estimated_cost_usd,
    triggerEventId: opt(r.trigger_event_id) as EventId | undefined,
    startedAt: opt(r.started_at),
    finishedAt: opt(r.finished_at),
    summary: opt(r.summary),
    error: opt(r.error),
  });

/** USD per million tokens. Supply real prices via `HelmCoreOptions.modelPricing`; unknown models cost 0. */
export interface ModelPricing {
  inputPerMTok: number;
  outputPerMTok: number;
  cachedInputPerMTok?: number;
}

export interface StartRunInput {
  agentId: string;
  threadId: string;
  taskId?: string;
  model?: string;
  triggerEventId?: string;
  targetPodId?: PodId;
  /** `queued` (default) or `running` (stamps startedAt). */
  status?: "queued" | "running";
}

export interface TokenUsageDelta {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  /** Explicit cost for this delta; otherwise estimated from `modelPricing`. */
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
    private readonly pricing: Record<string, ModelPricing> = {},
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

  start(input: StartRunInput): AgentRun {
    const role = this.roles.require(input.agentId);
    if (!this.ctx.db.get("SELECT 1 FROM threads WHERE id = ?", input.threadId)) throw notFound("thread", input.threadId);
    const id = newId("run");
    const now = nowOf(this.ctx);
    const status = input.status ?? "queued";
    this.ctx.oplog.commit("agent_runs", id, "upsert", {
      id,
      agent_id: role.id,
      thread_id: input.threadId,
      task_id: input.taskId ?? null,
      pod_id: input.targetPodId ?? role.preferredPodId ?? this.ctx.podId,
      status,
      model: input.model ?? role.modelConfig.model,
      input_tokens: 0,
      output_tokens: 0,
      cached_tokens: 0,
      estimated_cost_usd: 0,
      trigger_event_id: input.triggerEventId ?? null,
      started_at: status === "running" ? now : null,
      finished_at: null,
      summary: null,
      error: null,
      created_at: now,
    });
    return this.get(id) as AgentRun;
  }

  setRoutedModel(id: string, model: string): void {
    const run = this.require(id);
    if (run.status === "queued" && run.model !== model) this.ctx.oplog.commit("agent_runs", id, "patch", { model });
  }

  /** Add token usage (deltas) and the resulting cost to a run. */
  updateTokens(id: string, delta: TokenUsageDelta): AgentRun {
    for (const v of [delta.inputTokens, delta.outputTokens, delta.cachedTokens, delta.costUsd]) {
      if (v !== undefined && (!Number.isFinite(v) || v < 0)) throw badRequest("token / cost deltas must be non-negative");
    }
    return this.ctx.db.tx(() => {
      const run = this.require(id);
      const inT = delta.inputTokens ?? 0;
      const outT = delta.outputTokens ?? 0;
      const cachedT = delta.cachedTokens ?? 0;
      const price = this.pricing[run.model];
      const cost =
        delta.costUsd ??
        (price
          ? (inT * price.inputPerMTok + outT * price.outputPerMTok + cachedT * (price.cachedInputPerMTok ?? price.inputPerMTok)) /
            1_000_000
          : 0);
      this.ctx.oplog.commit("agent_runs", id, "patch", {
        input_tokens: run.inputTokens + inT,
        output_tokens: run.outputTokens + outT,
        cached_tokens: run.cachedTokens + cachedT,
        estimated_cost_usd: Math.round((run.estimatedCostUsd + cost) * 1e8) / 1e8,
      });
      return this.get(id) as AgentRun;
    });
  }

  /** Transition a run. Terminal runs are immutable. */
  updateStatus(id: string, status: AgentRunStatus, extra: { summary?: string; error?: string } = {}): AgentRun {
    return this.ctx.db.tx(() => {
      const run = this.require(id);
      if (isTerminalRunStatus(run.status)) throw conflict(`run ${id} already ${run.status}`);
      const now = nowOf(this.ctx);
      this.ctx.oplog.commit("agent_runs", id, "patch", {
        status,
        started_at: run.startedAt ?? (status === "queued" ? undefined : now),
        finished_at: isTerminalRunStatus(status) ? now : undefined,
        summary: extra.summary,
        error: extra.error,
      });
      return this.get(id) as AgentRun;
    });
  }

  cancel(id: string): AgentRun {
    return this.updateStatus(id, "cancelled");
  }

  list(
    q: { threadId?: string; taskId?: string; status?: AgentRunStatus[]; limit?: number; cursor?: string } = {},
  ): { items: AgentRun[]; nextCursor?: string } {
    const limit = q.limit ?? 50;
    const offset = decodeCursor(q.cursor);
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (q.threadId) (where.push("thread_id = ?"), params.push(q.threadId));
    if (q.taskId) (where.push("task_id = ?"), params.push(q.taskId));
    if (q.status?.length) (where.push(`status IN (${placeholders(q.status.length)})`), params.push(...q.status));
    const rows = this.ctx.db.all<RunRow>(
      `SELECT * FROM agent_runs ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      ...params,
      limit + 1,
      offset,
    );
    return pageResult(rows.map(runFromRow), limit, offset);
  }

  /** Every non-terminal run (queued, running, waiting on a decision or input), oldest first; ties in insertion order. */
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
      ["queued", "running", "waiting_decision", "waiting_input", "completed", "failed", "cancelled"].map((s) => [s, 0]),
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
