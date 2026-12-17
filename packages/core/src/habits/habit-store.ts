import {
  AuthzVerdictRecord,
  CONTEXT_HABIT_ACTION_KEY,
  HabitUpsertInput,
  newId,
  type HabitId,
  type HabitStance,
  type UserHabit,
} from "@helm/protocol";
import type { CoreContext } from "../repositories/context";
import { nowOf } from "../repositories/context";
import { notFound } from "../util/errors";
import { compact, opt, parseJson } from "../util/rows";

interface HabitRow {
  id: string;
  action_key: string;
  target_pattern: string;
  context_summary: string;
  stance: string;
  evidence_count: number;
  evidence_refs_json: string;
  last_confirmed_at: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

interface VerdictRow {
  id: string;
  run_id: string | null;
  thread_id: string | null;
  tool_name: string;
  action_key: string;
  target: string;
  impact_tier: string;
  verdict: string;
  source: string;
  reason: string;
  habit_id: string | null;
  created_at: string;
}

const MAX_REFS = 50;

export const habitFromRow = (r: HabitRow): UserHabit =>
  compact({
    id: r.id as HabitId,
    actionKey: r.action_key,
    targetPattern: r.target_pattern,
    contextSummary: r.context_summary,
    stance: r.stance as HabitStance,
    evidenceCount: r.evidence_count,
    evidenceRefs: parseJson<string[]>(r.evidence_refs_json, []),
    lastConfirmedAt: opt(r.last_confirmed_at),
    archivedAt: opt(r.archived_at),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  });

const verdictFromRow = (r: VerdictRow): AuthzVerdictRecord =>
  AuthzVerdictRecord.parse(
    compact({
      id: r.id,
      runId: opt(r.run_id),
      threadId: opt(r.thread_id),
      toolName: r.tool_name,
      actionKey: r.action_key,
      target: r.target,
      impactTier: r.impact_tier,
      verdict: r.verdict,
      source: r.source,
      reason: r.reason,
      habitId: opt(r.habit_id),
      createdAt: r.created_at,
    }),
  );

const mergeRefs = (prev: readonly string[], add: readonly string[] = []): string[] => {
  const out = [...prev];
  for (const r of add) if (r && !out.includes(r)) out.push(r);
  return out.slice(-MAX_REFS);
};

/** Legacy pod-local audit of the retired authorization judge (`authz_verdicts`, never replicated); read-only. */
export class AuthzAuditStore {
  constructor(private readonly ctx: CoreContext) {}

  get(id: string): AuthzVerdictRecord | undefined {
    const r = this.ctx.db.get<VerdictRow>("SELECT * FROM authz_verdicts WHERE id = ?", id);
    return r ? verdictFromRow(r) : undefined;
  }

  /** Newest first. */
  list(opts: { threadId?: string; runId?: string; limit?: number } = {}): AuthzVerdictRecord[] {
    const where: string[] = [];
    const args: string[] = [];
    if (opts.threadId) (where.push("thread_id = ?"), args.push(opts.threadId));
    if (opts.runId) (where.push("run_id = ?"), args.push(opts.runId));
    return this.ctx.db
      .all<VerdictRow>(
        `SELECT * FROM authz_verdicts ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT ?`,
        ...args,
        Math.min(500, Math.max(1, opts.limit ?? 100)),
      )
      .map(verdictFromRow);
  }
}

/**
 * Replicated User Habits (`user_habits`): the owner's plain-English standing preferences, added to
 * every agent's system prompt. The table keeps its legacy structured columns so rows replicate with
 * older pods; new habits are `actionKey: "context"`, `targetPattern: "*"`, `stance: "allow"`.
 */
export class HabitStore {
  constructor(
    private readonly ctx: CoreContext,
    private readonly changed: (habit: UserHabit | { deleted: HabitId }) => void = () => {},
  ) {}

  list(opts: { includeArchived?: boolean } = {}): UserHabit[] {
    return this.ctx.db
      .all<HabitRow>(
        `SELECT * FROM user_habits ${opts.includeArchived ? "" : "WHERE archived_at IS NULL"}
         ORDER BY archived_at IS NOT NULL, created_at, id`,
      )
      .map(habitFromRow);
  }

  get(id: string): UserHabit | undefined {
    const r = this.ctx.db.get<HabitRow>("SELECT * FROM user_habits WHERE id = ?", id);
    return r ? habitFromRow(r) : undefined;
  }

  require(id: string): UserHabit {
    const h = this.get(id);
    if (!h) throw notFound("habit", id);
    return h;
  }

  findExact(actionKey: string, targetPattern: string): UserHabit | undefined {
    const r = this.ctx.db.get<HabitRow>(
      "SELECT * FROM user_habits WHERE action_key = ? AND target_pattern = ? AND archived_at IS NULL ORDER BY created_at, id LIMIT 1",
      actionKey.trim().toLowerCase(),
      targetPattern.trim(),
    );
    return r ? habitFromRow(r) : undefined;
  }

  /**
   * Create or update a habit. With `id`, updates that row in place. Without it, a plain contextual
   * habit (`actionKey: "context"`) is always a new row; a legacy dotted key updates its
   * `(actionKey, targetPattern)` row. Restores an archived habit.
   */
  upsert(input: HabitUpsertInput, opts: { evidenceDelta?: number; confirmed?: boolean } = {}): UserHabit {
    const p = HabitUpsertInput.parse(input);
    const habit = this.ctx.db.tx(() => {
      const before = p.id
        ? this.require(p.id)
        : p.actionKey === CONTEXT_HABIT_ACTION_KEY
          ? undefined
          : this.findExact(p.actionKey, p.targetPattern);
      const now = nowOf(this.ctx);
      if (!before) {
        const id = p.id ?? newId("habit");
        this.ctx.oplog.commit("user_habits", id, "upsert", {
          id,
          action_key: p.actionKey,
          target_pattern: p.targetPattern,
          context_summary: p.contextSummary,
          stance: p.stance,
          evidence_count: Math.max(0, opts.evidenceDelta ?? 0),
          evidence_refs_json: JSON.stringify(mergeRefs([], p.evidenceRefs)),
          last_confirmed_at: opts.confirmed ? now : null,
          archived_at: null,
          created_at: now,
          updated_at: now,
        });
        return this.get(id) as UserHabit;
      }
      this.ctx.oplog.commit("user_habits", before.id, "patch", {
        action_key: p.actionKey,
        target_pattern: p.targetPattern,
        context_summary: p.contextSummary,
        stance: p.stance,
        evidence_count: before.evidenceCount + Math.max(0, opts.evidenceDelta ?? 0),
        evidence_refs_json: JSON.stringify(mergeRefs(before.evidenceRefs, p.evidenceRefs)),
        ...(opts.confirmed ? { last_confirmed_at: now } : {}),
        archived_at: null,
        updated_at: now,
      });
      return this.get(before.id) as UserHabit;
    });
    this.changed(habit);
    return habit;
  }

  setStance(id: string, stance: HabitStance): UserHabit {
    const habit = this.ctx.db.tx(() => {
      const before = this.require(id);
      if (before.stance === stance) return before;
      const now = nowOf(this.ctx);
      this.ctx.oplog.commit("user_habits", before.id, "patch", { stance, last_confirmed_at: now, updated_at: now });
      return this.get(before.id) as UserHabit;
    });
    this.changed(habit);
    return habit;
  }

  delete(id: string): void {
    const before = this.require(id);
    this.ctx.oplog.commit("user_habits", before.id, "delete");
    this.changed({ deleted: before.id });
  }
}
