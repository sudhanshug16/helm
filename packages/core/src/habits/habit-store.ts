import {
  AuthzVerdictRecord,
  habitActionMatch,
  habitMatches,
  habitPromotionAllowed,
  habitSpecificity,
  habitTargetMatch,
  HabitUpsertInput,
  newId,
  type AuthzSource,
  type AuthzVerdictKind,
  type HabitId,
  type HabitStance,
  type ImpactTier,
  type UserHabit,
} from "@helm/protocol";
import type { CoreContext } from "../repositories/context";
import { nowOf } from "../repositories/context";
import { badRequest, notFound } from "../util/errors";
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

/** What habits say about one concrete `(actionKey, target)`. A veto always wins over an allow. */
export interface HabitMatch {
  /** Most specific matching `allow` habit (ignored when `veto` is set). */
  allow?: UserHabit;
  /** Most specific matching `always_ask` habit. */
  veto?: UserHabit;
  matching: UserHabit[];
}

export interface HabitEvidenceInput {
  actionKey: string;
  targetPattern: string;
  contextSummary: string;
  impactTier: ImpactTier;
  riskClass?: string;
  /** The user stated a standing rule in chat ("you don't need to ask before …"). */
  explicitRule: boolean;
  refs?: string[];
}

export interface HabitEvidenceResult {
  promoted: boolean;
  why: string;
  approvals: number;
  habit?: UserHabit;
}

/** Pod-local audit of high-impact authorization outcomes (`authz_verdicts`, never replicated). */
export class AuthzAuditStore {
  constructor(private readonly ctx: CoreContext) {}

  record(input: {
    runId?: string;
    threadId?: string;
    toolName: string;
    actionKey: string;
    target: string;
    impactTier: ImpactTier;
    verdict: AuthzVerdictKind;
    source: AuthzSource;
    reason: string;
    habitId?: string;
  }): AuthzVerdictRecord {
    const id = newId("authzVerdict");
    this.ctx.db.run(
      `INSERT INTO authz_verdicts (id, run_id, thread_id, tool_name, action_key, target, impact_tier, verdict, source, reason, habit_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.runId ?? null,
      input.threadId ?? null,
      input.toolName,
      input.actionKey,
      input.target.slice(0, 500),
      input.impactTier,
      input.verdict,
      input.source,
      input.reason.slice(0, 1000),
      input.habitId ?? null,
      nowOf(this.ctx),
    );
    return this.get(id) as AuthzVerdictRecord;
  }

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

  /**
   * Chat approvals (`allow` / `chat_explicit`) of `actionKey` on targets covered by `targetPattern`,
   * counted newest first and stopping at the most recent refusal (`owner_veto`): only a consistent
   * run of approvals counts as evidence.
   */
  consistentApprovals(actionKey: string, targetPattern: string): { count: number; refs: string[] } {
    const rows = this.ctx.db.all<VerdictRow>(
      "SELECT * FROM authz_verdicts WHERE action_key = ? ORDER BY created_at DESC, id DESC LIMIT 500",
      actionKey,
    );
    const refs: string[] = [];
    for (const r of rows) {
      if (!habitTargetMatch(targetPattern, r.target)) continue;
      if (r.source === "owner_veto") break;
      if (r.verdict === "allow" && r.source === "chat_explicit") refs.push(r.id);
    }
    return { count: refs.length, refs };
  }
}

/**
 * Replicated User Habits (`user_habits`). Matching is deterministic and narrow (anchored globs on the
 * action key and target: `feat/*` never matches `main`), and every promotion to `allow` passes
 * `habitPromotionAllowed`. A veto (`always_ask`) applies immediately and always wins.
 */
export class HabitStore {
  constructor(
    private readonly ctx: CoreContext,
    private readonly audit: AuthzAuditStore,
    private readonly changed: (habit: UserHabit | { deleted: HabitId }) => void = () => {},
  ) {}

  list(opts: { includeArchived?: boolean } = {}): UserHabit[] {
    return this.ctx.db
      .all<HabitRow>(
        `SELECT * FROM user_habits ${opts.includeArchived ? "" : "WHERE archived_at IS NULL"}
         ORDER BY archived_at IS NOT NULL, action_key, target_pattern, id`,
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

  /** Deterministic habit lookup for one concrete call. */
  match(actionKey: string, target: string): HabitMatch {
    const matching = this.list()
      .filter((h) => habitMatches(h, actionKey, target))
      .sort((a, b) => habitSpecificity(b) - habitSpecificity(a));
    const veto = matching.find((h) => h.stance === "always_ask");
    const allow = matching.find((h) => h.stance === "allow");
    return { matching, ...(veto ? { veto } : {}), ...(allow ? { allow } : {}) };
  }

  /** Habits worth showing the judge for an action: same action key (any target) or same namespace. */
  relevant(actionKey: string, limit = 12): UserHabit[] {
    const ns = actionKey.split(".")[0] ?? actionKey;
    return this.list()
      .filter((h) => habitActionMatch(h.actionKey, actionKey) || h.actionKey.split(".")[0] === ns)
      .sort((a, b) => Number(b.stance === "always_ask") - Number(a.stance === "always_ask") || habitSpecificity(b) - habitSpecificity(a))
      .slice(0, limit);
  }

  /** Create or update by id, else by `(actionKey, targetPattern)`. Restores an archived habit. */
  upsert(input: HabitUpsertInput, opts: { evidenceDelta?: number; confirmed?: boolean } = {}): UserHabit {
    const p = HabitUpsertInput.parse(input);
    const habit = this.ctx.db.tx(() => {
      const before = p.id ? this.require(p.id) : this.findExact(p.actionKey, p.targetPattern);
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
        ...(p.contextSummary ? { context_summary: p.contextSummary } : {}),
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

  /**
   * An approval (or an explicit standing rule) for `(actionKey, targetPattern)`. Promotes to `allow`
   * only when `habitPromotionAllowed` agrees, counting consistent chat approvals from the audit log.
   * An existing `always_ask` veto is only lifted by an explicit standing rule.
   */
  recordEvidence(input: HabitEvidenceInput): HabitEvidenceResult {
    const actionKey = input.actionKey.trim().toLowerCase();
    const targetPattern = input.targetPattern.trim();
    const { count, refs } = this.audit.consistentApprovals(actionKey, targetPattern);
    const existing = this.findExact(actionKey, targetPattern);
    if (existing?.stance === "always_ask" && !input.explicitRule) {
      return { promoted: false, why: "an always-ask habit only changes by an explicit standing rule", approvals: count, habit: existing };
    }
    const decision = habitPromotionAllowed({
      impactTier: input.impactTier,
      actionKey,
      targetPattern,
      approvals: count,
      explicitRule: input.explicitRule,
      ...(input.riskClass ? { riskClass: input.riskClass } : {}),
    });
    if (!decision.ok) return { promoted: false, why: decision.why, approvals: count, ...(existing ? { habit: existing } : {}) };
    const habit = this.upsert(
      { actionKey, targetPattern, contextSummary: input.contextSummary, stance: "allow", evidenceRefs: [...refs, ...(input.refs ?? [])] },
      { evidenceDelta: existing ? 1 : Math.max(1, count), confirmed: true },
    );
    return { promoted: existing?.stance !== "allow", why: decision.why, approvals: count, habit };
  }

  /** A refusal or "always ask before X": immediately `always_ask` (no threshold, no model). */
  veto(input: { actionKey: string; targetPattern: string; contextSummary: string; refs?: string[] }): UserHabit {
    const actionKey = input.actionKey.trim().toLowerCase();
    if (!actionKey) throw badRequest("veto needs an action key");
    return this.upsert(
      { actionKey, targetPattern: input.targetPattern.trim() || "*", contextSummary: input.contextSummary, stance: "always_ask", evidenceRefs: input.refs ?? [] },
      { evidenceDelta: 1, confirmed: true },
    );
  }
}
