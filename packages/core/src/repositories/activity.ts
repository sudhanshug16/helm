import {
  ACTIVITY_LIST_DEFAULT_LIMIT,
  ACTIVITY_LIST_MAX_LIMIT,
  ACTIVITY_RETENTION_MAX_AGE_MS,
  ACTIVITY_RETENTION_MAX_ENTRIES,
  activityKindsFor,
  activityTargetKey,
  ActivityKind,
  sanitizeActivityUrl,
  ulid,
  UserViewContext,
  type ActivityKindFilter,
  type ActivitySource,
  type UserActivityEntry,
  type UserActivityInput,
} from "@helm/protocol";
import type { SqlParam } from "../db/database";
import { opt } from "../util/rows";
import { getLocalMeta, setLocalMeta } from "./settings";
import type { CoreContext } from "./context";

interface ActivityRow {
  id: string;
  ts: string;
  kind: string;
  section: string;
  title: string;
  subtitle: string | null;
  url: string | null;
  tab_id: number | null;
  app_id: string | null;
  app_name: string | null;
  entity_id: string | null;
  project_id: string | null;
  dwell_ms: number | null;
  source: string | null;
  target_key: string;
}

export interface ActivityListQuery {
  limit?: number;
  sinceMinutes?: number;
  kind?: ActivityKindFilter;
  query?: string;
}

export interface ActivityRetention {
  maxEntries: number;
  maxAgeMs: number;
}

const CURRENT_META = "user_activity.current";
/** A client clock running ahead is clamped to the pod's "now" (never sort into the future). */
const MAX_FUTURE_SKEW_MS = 60_000;

function rowToEntry(r: ActivityRow): UserActivityEntry {
  const entry: UserActivityEntry = { id: r.id, ts: r.ts, kind: r.kind as ActivityKind, section: r.section, title: r.title };
  const set = <K extends keyof UserActivityEntry>(key: K, value: UserActivityEntry[K] | null) => {
    const v = opt(value);
    if (v !== undefined) entry[key] = v;
  };
  set("subtitle", r.subtitle);
  set("url", r.url);
  set("tabId", r.tab_id);
  set("appId", r.app_id);
  set("appName", r.app_name);
  set("entityId", r.entity_id);
  set("projectId", r.project_id);
  set("dwellMs", r.dwell_ms);
  set("source", r.source as ActivitySource | null);
  return entry;
}

const likeEscape = (text: string) => text.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * Pod-local Helm navigation history (`user_activity`) plus the owner's latest
 * view snapshot. Not replicated. URLs are sanitized on ingest, consecutive
 * visits to the same place coalesce, and retention is enforced on every write.
 */
export class UserActivityRepository {
  readonly retention: ActivityRetention;

  constructor(private readonly ctx: CoreContext, retention: Partial<ActivityRetention> = {}) {
    this.retention = {
      maxEntries: retention.maxEntries ?? ACTIVITY_RETENTION_MAX_ENTRIES,
      maxAgeMs: retention.maxAgeMs ?? ACTIVITY_RETENTION_MAX_AGE_MS,
    };
  }

  private now(): number {
    return this.ctx.clock().getTime();
  }

  /** Record visits (oldest first) and, optionally, the current view. Returns how many rows were written. */
  record(entries: readonly UserActivityInput[], current?: UserViewContext): { recorded: number } {
    let recorded = 0;
    this.ctx.db.tx(() => {
      const ordered = [...entries].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
      for (const entry of ordered) if (this.upsert(entry)) recorded += 1;
      if (current) this.setCurrent(current);
      this.prune();
    });
    return { recorded };
  }

  private upsert(input: UserActivityInput): boolean {
    const nowMs = this.now();
    const tsMs = Date.parse(input.ts);
    if (!Number.isFinite(tsMs) || tsMs < nowMs - this.retention.maxAgeMs) return false;
    const ts = new Date(Math.min(tsMs, nowMs + MAX_FUTURE_SKEW_MS)).toISOString();
    const url = input.url ? sanitizeActivityUrl(input.url) || undefined : undefined;
    const entry: UserActivityInput = { ...input, ts, ...(url !== undefined ? { url } : {}) };
    if (url === undefined) delete entry.url;
    const targetKey = activityTargetKey(entry);
    const dwell = entry.dwellMs === undefined ? null : Math.max(0, Math.round(entry.dwellMs));

    // 1. Same visit re-reported (e.g. its dwell time once the owner moved on): update in place.
    const existing = entry.id ? this.ctx.db.get<ActivityRow>("SELECT * FROM user_activity WHERE id = ?", entry.id) : undefined;
    if (existing) {
      this.ctx.db.run(
        `UPDATE user_activity SET kind = ?, section = ?, title = ?, subtitle = ?, url = ?, tab_id = ?, app_id = ?, app_name = ?,
           entity_id = ?, project_id = ?, dwell_ms = COALESCE(?, dwell_ms), source = COALESCE(?, source), target_key = ?
         WHERE id = ?`,
        ...this.fields(entry),
        dwell,
        entry.source ?? null,
        targetKey,
        existing.id,
      );
      return true;
    }

    // 2. Back on the place the newest entry already points at: coalesce (sum dwell, keep the start time).
    const latest = this.ctx.db.get<ActivityRow>("SELECT * FROM user_activity ORDER BY ts DESC, rowid DESC LIMIT 1");
    if (latest && latest.target_key === targetKey && Date.parse(latest.ts) <= Date.parse(ts)) {
      const summed = dwell === null ? latest.dwell_ms : (latest.dwell_ms ?? 0) + dwell;
      this.ctx.db.run(
        `UPDATE user_activity SET title = ?, subtitle = ?, app_name = ?, project_id = ?, dwell_ms = ? WHERE id = ?`,
        entry.title,
        entry.subtitle ?? null,
        entry.appName ?? latest.app_name,
        entry.projectId ?? latest.project_id,
        summed,
        latest.id,
      );
      return true;
    }

    // 3. A new visit.
    const id = entry.id ?? `act_${ulid(tsMs)}`;
    this.ctx.db.run(
      `INSERT INTO user_activity
         (kind, section, title, subtitle, url, tab_id, app_id, app_name, entity_id, project_id, dwell_ms, source, target_key, id, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ...this.fields(entry),
      dwell,
      entry.source ?? null,
      targetKey,
      id,
      ts,
    );
    return true;
  }

  private fields(e: UserActivityInput): SqlParam[] {
    return [
      e.kind,
      e.section,
      e.title,
      e.subtitle ?? null,
      e.url ?? null,
      e.tabId ?? null,
      e.appId ?? null,
      e.appName ?? null,
      e.entityId ?? null,
      e.projectId ?? null,
    ];
  }

  /** Drop entries past the age limit and beyond the newest `maxEntries`. */
  prune(): number {
    const cutoff = new Date(this.now() - this.retention.maxAgeMs).toISOString();
    let removed = this.ctx.db.run("DELETE FROM user_activity WHERE ts < ?", cutoff).changes;
    removed += this.ctx.db.run(
      `DELETE FROM user_activity WHERE rowid IN (
         SELECT rowid FROM user_activity ORDER BY ts DESC, rowid DESC LIMIT -1 OFFSET ?
       )`,
      this.retention.maxEntries,
    ).changes;
    return removed;
  }

  /** Newest first. */
  list(q: ActivityListQuery = {}): UserActivityEntry[] {
    const where: string[] = [];
    const params: SqlParam[] = [];
    const kinds = activityKindsFor(q.kind);
    if (kinds.length < ActivityKind.options.length) {
      where.push(`kind IN (${kinds.map(() => "?").join(", ") || "NULL"})`);
      params.push(...kinds);
    }
    if (q.sinceMinutes !== undefined) {
      where.push("ts >= ?");
      params.push(new Date(this.now() - q.sinceMinutes * 60_000).toISOString());
    }
    const query = q.query?.trim();
    if (query) {
      const like = `%${likeEscape(query.toLowerCase())}%`;
      where.push(
        `(lower(title) LIKE ? ESCAPE '\\' OR lower(COALESCE(subtitle, '')) LIKE ? ESCAPE '\\' OR lower(COALESCE(url, '')) LIKE ? ESCAPE '\\'
          OR lower(COALESCE(app_name, '')) LIKE ? ESCAPE '\\' OR lower(COALESCE(entity_id, '')) LIKE ? ESCAPE '\\')`,
      );
      params.push(like, like, like, like, like);
    }
    const limit = Math.min(Math.max(1, Math.floor(q.limit ?? ACTIVITY_LIST_DEFAULT_LIMIT)), ACTIVITY_LIST_MAX_LIMIT);
    const rows = this.ctx.db.all<ActivityRow>(
      `SELECT * FROM user_activity ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ts DESC, rowid DESC LIMIT ?`,
      ...params,
      limit,
    );
    return rows.map(rowToEntry);
  }

  count(): number {
    return this.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM user_activity")?.n ?? 0;
  }

  /** The owner's latest view snapshot, if any was reported (URL already sanitized). */
  current(): UserViewContext | undefined {
    const raw = getLocalMeta(this.ctx, CURRENT_META);
    if (!raw) return undefined;
    try {
      const parsed = UserViewContext.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  setCurrent(view: UserViewContext): void {
    const url = view.url ? sanitizeActivityUrl(view.url) : undefined;
    const clean: UserViewContext = { ...view };
    if (url) clean.url = url;
    else delete clean.url;
    setLocalMeta(this.ctx, CURRENT_META, JSON.stringify(clean));
  }

  /** Delete every recorded visit and the current-view snapshot. Returns the number of visits removed. */
  clear(): number {
    return this.ctx.db.tx(() => {
      const removed = this.ctx.db.run("DELETE FROM user_activity").changes;
      this.ctx.db.run("DELETE FROM local_meta WHERE key = ?", CURRENT_META);
      return removed;
    });
  }
}
