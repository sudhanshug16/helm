import { HabitUpsertInput, newId, type HabitId, type UserHabit } from "@helm/protocol";
import type { CoreContext } from "../repositories/context";
import { nowOf } from "../repositories/context";
import { sourceId } from "../util/canonical";
import { notFound } from "../util/errors";
import { compact, opt } from "../util/rows";

interface HabitRow {
  id: string;
  context_summary: string;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

const habitFromRow = (r: HabitRow): UserHabit =>
  compact({
    id: r.id as HabitId,
    contextSummary: r.context_summary,
    archivedAt: opt(r.archived_at),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  });

/** Required columns only older versions read: they take a habit with these values as plain text, not as a rule about one action. */
const PLAIN_TEXT = { action_key: "context", target_pattern: "*", stance: "allow" } as const;

/**
 * Replicated User Habits (`user_habits`): the owner's plain-English standing preferences, added to
 * every agent's system prompt.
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

  /** Create a habit, or with `id` update that one in place, which restores an archived habit. */
  upsert(input: HabitUpsertInput): UserHabit {
    const p = HabitUpsertInput.parse(input);
    const habit = this.ctx.db.tx(() => {
      const id = p.id ? this.require(p.id).id : newId("habit");
      const now = nowOf(this.ctx);
      const fields = { ...PLAIN_TEXT, context_summary: p.contextSummary, archived_at: null, updated_at: now };
      if (p.id) this.ctx.oplog.commit("user_habits", id, "patch", fields);
      else this.ctx.oplog.commit("user_habits", id, "upsert", { id, ...fields, evidence_count: 0, evidence_refs_json: "[]", last_confirmed_at: null, created_at: now });
      return this.require(id);
    });
    this.changed(habit);
    return habit;
  }

  /** A habit copied from `source`, such as the company's template. Two computers of one person get the same one. */
  seed(source: string, contextSummary: string): void {
    const id = sourceId("habit", source);
    if (this.get(id)) return;
    const now = nowOf(this.ctx);
    this.ctx.oplog.commit("user_habits", id, "upsert", {
      id, ...PLAIN_TEXT, context_summary: contextSummary, archived_at: null, evidence_count: 0, evidence_refs_json: "[]", last_confirmed_at: null, created_at: now, updated_at: now,
    }, { seed: true });
    const habit = this.get(id);
    if (habit) this.changed(habit);
  }

  delete(id: string): void {
    const before = this.require(id);
    this.ctx.oplog.commit("user_habits", before.id, "delete");
    this.changed({ deleted: before.id });
  }
}
