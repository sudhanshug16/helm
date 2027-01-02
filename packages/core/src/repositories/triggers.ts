import { cleanName, globMatch, NOBODY, When, type PodId, type ThreadId, type Trigger, type TriggerId } from "@helm/protocol";
import type { Fields } from "../oplog/sync";
import { canonicalJson } from "../util/canonical";
import { compact, opt } from "../util/rows";
import { nowOf, type CoreContext } from "./context";

interface TriggerRow {
  id: string;
  name: string;
  enabled: number;
  when_json: string;
  say: string;
  thread_id: string;
  home_pod_id: string;
  since: string;
  from_outside?: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

const triggerFromRow = (r: TriggerRow): Trigger =>
  compact({
    id: r.id as TriggerId,
    name: r.name,
    enabled: r.enabled === 1,
    when: When.parse(JSON.parse(r.when_json)),
    say: r.say,
    threadId: r.thread_id as ThreadId,
    homePodId: r.home_pod_id as PodId,
    since: r.since,
    ...(r.from_outside === 1 ? { fromOutside: true } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    deletedAt: opt(r.deleted_at),
  });

/** What makes a due time the same one on every computer (`HelmCore.startOnce`, `missRun`). */
export const dueKey = (id: TriggerId, at: Date): string => `${id}@${at.toISOString()}`;
/** The same for an event. `key` says what happened, never when somebody heard of it. */
export const eventKey = (id: TriggerId, key: string): string => `${id}:${key}`;

type TriggerFields = Omit<Trigger, "id" | "createdAt" | "updatedAt" | "deletedAt">;

/** Schedules, reminders and events that start Helm. Synced field by field, so two changes on two computers both stay. */
export class TriggerRepository {
  constructor(private readonly ctx: CoreContext) {}

  list(): Trigger[] {
    return this.ctx.db.all<TriggerRow>("SELECT * FROM triggers WHERE deleted_at IS NULL ORDER BY name, id").map(triggerFromRow);
  }

  /** Deleted ones too. */
  get(id: string): Trigger | undefined {
    const r = this.ctx.db.get<TriggerRow>("SELECT * FROM triggers WHERE id = ?", id);
    return r ? triggerFromRow(r) : undefined;
  }

  /** Writes what differs from what is stored. False when nothing does. */
  write(id: TriggerId, t: TriggerFields): boolean {
    const before = this.ctx.db.get<TriggerRow>("SELECT * FROM triggers WHERE id = ?", id) as Record<string, unknown> | undefined;
    const changed = Object.entries(this.columns(t)).filter(([column, value]) => before?.[column] !== value);
    if (!changed.length) return false;
    const now = nowOf(this.ctx);
    this.ctx.oplog.commit("triggers", id, before ? "patch" : "upsert", { ...Object.fromEntries(changed), ...(!before && { id, created_at: now }), updated_at: now });
    return true;
  }

  delete(id: TriggerId): void {
    const now = nowOf(this.ctx);
    this.ctx.oplog.commit("triggers", id, "patch", { deleted_at: now, updated_at: now });
  }

  /** A row that is the same on every pod which writes it, and that any later change wins over. */
  seed(id: TriggerId, t: TriggerFields): void {
    const now = nowOf(this.ctx);
    this.ctx.oplog.commit("triggers", id, "upsert", { id, ...this.columns(t), created_at: now, updated_at: now }, { seed: true });
  }

  /** Somebody, here or on another pod, wrote it, and not only `seed`. */
  touched(id: TriggerId): boolean {
    return this.ctx.oplog.history(id, "updated_at").some((w) => !w.seed);
  }

  /**
   * What the routing rules of earlier versions did with Slack messages: whether they woke Helm, the channels they left
   * out, and those of them where naming @helm woke it all the same. Undefined when this pod never heard of a rule.
   */
  oldSlackRules(): { wakes: boolean; ignored: string[]; mentions: string[] } | undefined {
    const rows = this.ctx.db.all<{ match_pattern: string; action: string; live: number }>(
      "SELECT match_pattern, action, enabled = 1 AND deleted_at IS NULL AND source IN ('slack', 'all') AS live FROM event_routing_rules",
    );
    if (!rows.length) return undefined;
    const live = rows.filter((r) => r.live);
    const ignored = [...new Set(live.flatMap((r) => (r.action === "ignore" ? /^([^:*?{}\s]+):\*\*$/.exec(r.match_pattern)?.[1] ?? [] : [])))].sort();
    const waking = live.filter((r) => r.action === "wake_role" || r.action === "create_task_and_wake").map((r) => r.match_pattern.toLowerCase());
    const named = waking.filter((pattern) => pattern.includes("@helm"));
    return {
      wakes: waking.length > named.length, ignored,
      mentions: ignored.filter((channel) => named.some((pattern) => globMatch(pattern, `${channel.toLowerCase()}:@helm`))),
    };
  }

  private columns(t: TriggerFields): Fields {
    // No chat is at home nowhere.
    const home = t.homePodId === NOBODY ? this.ctx.podId : t.homePodId;
    return { name: cleanName(t.name, 120), enabled: t.enabled ? 1 : 0, when_json: canonicalJson(t.when), say: t.say, thread_id: t.threadId, home_pod_id: home, since: t.since, ...(t.fromOutside ? { from_outside: 1 } : { from_outside: 0 }) };
  }
}
