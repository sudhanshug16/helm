import {
  newId,
  ThreadLinkAttachInput,
  ThreadLinkListInput,
  ThreadLinkUpdateInput,
  type ThreadId,
  type ThreadLink,
  type ThreadLinkId,
  type ThreadLinkWatchState,
} from "@helm/protocol";
import type { SqlParam } from "../db/database";
import { notFound } from "../util/errors";
import { compact, opt, parseJson, toJson } from "../util/rows";
import { nowOf, type CoreContext } from "./context";

/** Maximum number of dedupe event keys retained per link in `thread_link_watch_state.seen_ids_json`. */
export const MAX_THREAD_LINK_SEEN_IDS = 200;

interface ThreadLinkRow {
  id: string;
  thread_id: string;
  kind: string;
  external_id: string;
  url: string | null;
  title: string;
  status: string | null;
  meta_json: string;
  watch_enabled: number;
  created_by: string;
  created_at: string;
  updated_at: string;
  removed_at: string | null;
  watch_cursor?: string | null;
  watch_last_checked_at?: string | null;
  watch_last_error?: string | null;
}

interface WatchStateRow {
  link_id: string;
  cursor: string | null;
  seen_ids_json: string;
  last_checked_at: string | null;
  last_error: string | null;
}

const SELECT_WITH_WATCH = `
  SELECT l.*,
         w.cursor AS watch_cursor,
         w.last_checked_at AS watch_last_checked_at,
         w.last_error AS watch_last_error
  FROM thread_links l
  LEFT JOIN thread_link_watch_state w ON w.link_id = l.id
`;

const linkFromRow = (r: ThreadLinkRow): ThreadLink =>
  compact({
    id: r.id as ThreadLinkId,
    threadId: r.thread_id as ThreadId,
    kind: r.kind,
    externalId: r.external_id,
    url: opt(r.url),
    title: r.title,
    status: opt(r.status),
    meta: parseJson<Record<string, unknown>>(r.meta_json, {}),
    watchEnabled: r.watch_enabled === 1,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    removedAt: opt(r.removed_at),
    cursor: opt(r.watch_cursor),
    lastCheckedAt: opt(r.watch_last_checked_at),
    lastError: opt(r.watch_last_error),
  });

const watchStateFromRow = (r: WatchStateRow): ThreadLinkWatchState =>
  compact({
    linkId: r.link_id as ThreadLinkId,
    cursor: opt(r.cursor),
    seenIds: parseJson<string[]>(r.seen_ids_json, []),
    lastCheckedAt: opt(r.last_checked_at),
    lastError: opt(r.last_error),
  });

/** GitHub owner/repo names are case-insensitive; other external keys remain case-sensitive. */
const externalIdPredicate = (kind: string | undefined, alias = "l"): string =>
  kind === "github_pr" ? `LOWER(${alias}.external_id) = LOWER(?)` : `${alias}.external_id = ?`;

export interface MarkThreadLinkSeenOptions {
  /** Updated incremental polling watermark (`null` clears it; omit to preserve existing). */
  cursor?: string | null;
  /** Timestamp of this check (defaults to current clock time). */
  lastCheckedAt?: string;
  /** Error string (`null` clears a previous error; omit to preserve existing). */
  lastError?: string | null;
}

/**
 * Replicated chat links (`thread_links`) paired with pod-local watch/dedupe state
 * (`thread_link_watch_state`, never replicated via op-log).
 */
export class ThreadLinkRepository {
  constructor(private readonly ctx: CoreContext) {}

  /* -------------------------------- reads -------------------------------- */

  list(q: ThreadLinkListInput = {}): ThreadLink[] {
    const parsed = ThreadLinkListInput.parse(q);
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (!parsed.includeRemoved) where.push("l.removed_at IS NULL");
    if (parsed.threadId) (where.push("l.thread_id = ?"), params.push(parsed.threadId));
    if (parsed.taskId) {
      where.push("l.thread_id IN (SELECT id FROM threads WHERE task_id = ?)");
      params.push(parsed.taskId);
    }
    if (parsed.kind) (where.push("l.kind = ?"), params.push(parsed.kind));
    if (parsed.externalId) {
      where.push(externalIdPredicate(parsed.kind));
      params.push(parsed.externalId);
    }
    if (parsed.watchEnabled !== undefined) {
      where.push("l.watch_enabled = ?");
      params.push(parsed.watchEnabled ? 1 : 0);
    }
    const rows = this.ctx.db.all<ThreadLinkRow>(
      `${SELECT_WITH_WATCH}
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY l.updated_at DESC, l.id DESC
       LIMIT ?`,
      ...params,
      parsed.limit,
    );
    return rows.map(linkFromRow);
  }

  get(id: string, opts: { includeRemoved?: boolean } = {}): ThreadLink | undefined {
    const row = this.ctx.db.get<ThreadLinkRow>(
      `${SELECT_WITH_WATCH} WHERE l.id = ? ${opts.includeRemoved ? "" : "AND l.removed_at IS NULL"}`,
      id,
    );
    return row ? linkFromRow(row) : undefined;
  }

  findByKey(
    threadId: string,
    kind: string,
    externalId: string,
    opts: { includeRemoved?: boolean } = {},
  ): ThreadLink | undefined {
    const row = this.ctx.db.get<ThreadLinkRow>(
      `${SELECT_WITH_WATCH}
       WHERE l.thread_id = ? AND l.kind = ? AND ${externalIdPredicate(kind)}
       ${opts.includeRemoved ? "" : "AND l.removed_at IS NULL"}
       ORDER BY (l.removed_at IS NOT NULL) ASC, l.created_at ASC, l.id ASC
       LIMIT 1`,
      threadId,
      kind,
      externalId,
    );
    return row ? linkFromRow(row) : undefined;
  }

  /** Active, watch-enabled links on active threads matching `kind` (and optionally `externalId`). */
  findWatchedByKind(kind: string, externalId?: string): ThreadLink[] {
    const where = [
      "l.removed_at IS NULL",
      "l.watch_enabled = 1",
      "t.status = 'active'",
      "l.kind = ?",
    ];
    const params: SqlParam[] = [kind];
    if (externalId !== undefined) {
      where.push(externalIdPredicate(kind));
      params.push(externalId);
    }
    const rows = this.ctx.db.all<ThreadLinkRow>(
      `SELECT l.*,
              w.cursor AS watch_cursor,
              w.last_checked_at AS watch_last_checked_at,
              w.last_error AS watch_last_error
       FROM thread_links l
       JOIN threads t ON t.id = l.thread_id
       LEFT JOIN thread_link_watch_state w ON w.link_id = l.id
       WHERE ${where.join(" AND ")}
       ORDER BY l.updated_at DESC, l.id DESC`,
      ...params,
    );
    return rows.map(linkFromRow);
  }

  /* ------------------------------- writes -------------------------------- */

  /**
   * Idempotently attach an external object to a thread. If a link with the same
   * `(threadId, kind, externalId)` already exists (active or soft-deleted), updates
   * provided fields and restores it if removed.
   */
  attach(input: ThreadLinkAttachInput): { link: ThreadLink; created: boolean } {
    const p = ThreadLinkAttachInput.parse(input);
    if (!this.ctx.db.get("SELECT 1 FROM threads WHERE id = ?", p.threadId)) {
      throw notFound("thread", p.threadId);
    }
    return this.ctx.db.tx(() => {
      const existing = this.findByKey(p.threadId, p.kind, p.externalId, { includeRemoved: true });
      const now = nowOf(this.ctx);
      if (existing) {
        const wasRemoved = !!existing.removedAt;
        const mergedMeta = p.meta !== undefined ? { ...existing.meta, ...p.meta } : existing.meta;
        const patch: Record<string, string | number | null> = {};
        if (wasRemoved) patch.removed_at = null;
        if (p.url !== undefined && p.url !== existing.url) patch.url = p.url;
        if (p.title !== undefined && p.title !== existing.title) patch.title = p.title;
        if (p.status !== undefined && p.status !== existing.status) patch.status = p.status;
        if (p.meta !== undefined && JSON.stringify(mergedMeta) !== JSON.stringify(existing.meta)) {
          patch.meta_json = toJson(mergedMeta);
        }
        const nextWatch = p.watchEnabled ?? (wasRemoved ? true : existing.watchEnabled);
        if (nextWatch !== existing.watchEnabled) patch.watch_enabled = nextWatch ? 1 : 0;
        if (Object.keys(patch).length > 0) {
          patch.updated_at = now;
          this.ctx.oplog.commit("thread_links", existing.id, "patch", patch);
        }
        return { link: this.get(existing.id) as ThreadLink, created: wasRemoved };
      }
      const id = newId("threadLink");
      this.ctx.oplog.commit("thread_links", id, "upsert", {
        id,
        thread_id: p.threadId,
        kind: p.kind,
        external_id: p.externalId,
        url: p.url ?? null,
        title: p.title ?? "",
        status: p.status ?? null,
        meta_json: toJson(p.meta ?? {}),
        watch_enabled: (p.watchEnabled ?? true) ? 1 : 0,
        created_by: p.createdBy ?? "owner",
        created_at: now,
        updated_at: now,
        removed_at: null,
      });
      return { link: this.get(id) as ThreadLink, created: true };
    });
  }

  update(id: string, patch: Omit<ThreadLinkUpdateInput, "id">): ThreadLink {
    const parsed = ThreadLinkUpdateInput.parse({ ...patch, id });
    return this.ctx.db.tx(() => {
      const existing = this.get(id);
      if (!existing) throw notFound("thread link", id);
      const fields: Record<string, string | number | null> = {};
      if (parsed.url !== undefined) {
        const nextUrl = parsed.url ?? null;
        if (nextUrl !== (existing.url ?? null)) fields.url = nextUrl;
      }
      if (parsed.title !== undefined && parsed.title !== existing.title) fields.title = parsed.title;
      if (parsed.status !== undefined) {
        const nextStatus = parsed.status ?? null;
        if (nextStatus !== (existing.status ?? null)) fields.status = nextStatus;
      }
      if (parsed.meta !== undefined) {
        const nextMeta = parsed.mergeMeta === false ? parsed.meta : { ...existing.meta, ...parsed.meta };
        if (JSON.stringify(nextMeta) !== JSON.stringify(existing.meta)) fields.meta_json = toJson(nextMeta);
      }
      if (parsed.watchEnabled !== undefined && parsed.watchEnabled !== existing.watchEnabled) {
        fields.watch_enabled = parsed.watchEnabled ? 1 : 0;
      }
      if (Object.keys(fields).length > 0) {
        fields.updated_at = nowOf(this.ctx);
        this.ctx.oplog.commit("thread_links", existing.id, "patch", fields);
      }
      return this.get(existing.id) as ThreadLink;
    });
  }

  /** Soft-delete a link (`removed_at`) so removals replicate cleanly via LWW op-log. */
  remove(id: string): ThreadLink {
    return this.ctx.db.tx(() => {
      const existing = this.get(id, { includeRemoved: true });
      if (!existing) throw notFound("thread link", id);
      if (existing.removedAt) return existing;
      const now = nowOf(this.ctx);
      this.ctx.oplog.commit("thread_links", existing.id, "patch", {
        removed_at: now,
        updated_at: now,
      });
      return this.get(existing.id, { includeRemoved: true }) as ThreadLink;
    });
  }

  /* ---------------------- pod-local watch state -------------------------- */

  getWatchState(linkId: string): ThreadLinkWatchState {
    const row = this.ctx.db.get<WatchStateRow>(
      "SELECT link_id, cursor, seen_ids_json, last_checked_at, last_error FROM thread_link_watch_state WHERE link_id = ?",
      linkId,
    );
    return row ? watchStateFromRow(row) : { linkId: linkId as ThreadLinkId, seenIds: [] };
  }

  hasSeen(linkId: string, eventKey: string): boolean {
    const key = eventKey.trim();
    if (!key) return false;
    return this.getWatchState(linkId).seenIds.includes(key);
  }

  /**
   * Append dedupe keys to pod-local `thread_link_watch_state.seen_ids_json` (bounded to the
   * most recent 200 keys) and optionally update `cursor`, `lastCheckedAt`, and `lastError`.
   * Deliberately NOT written to `op_log`.
   */
  markSeen(
    linkId: string,
    eventKeys: readonly string[],
    opts: MarkThreadLinkSeenOptions = {},
  ): ThreadLinkWatchState {
    return this.ctx.db.tx(() => {
      const current = this.getWatchState(linkId);
      const seen = [...current.seenIds];
      const seenSet = new Set(seen);
      for (const rawKey of eventKeys) {
        const key = rawKey.trim();
        if (!key || seenSet.has(key)) continue;
        seen.push(key);
        seenSet.add(key);
      }
      const bounded =
        seen.length > MAX_THREAD_LINK_SEEN_IDS ? seen.slice(seen.length - MAX_THREAD_LINK_SEEN_IDS) : seen;
      const cursor = opts.cursor === undefined ? (current.cursor ?? null) : opts.cursor;
      const lastCheckedAt = opts.lastCheckedAt ?? nowOf(this.ctx);
      const lastError = opts.lastError === undefined ? (current.lastError ?? null) : opts.lastError;
      this.ctx.db.run(
        `INSERT INTO thread_link_watch_state (link_id, cursor, seen_ids_json, last_checked_at, last_error)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(link_id) DO UPDATE SET
           cursor = excluded.cursor,
           seen_ids_json = excluded.seen_ids_json,
           last_checked_at = excluded.last_checked_at,
           last_error = excluded.last_error`,
        linkId,
        cursor,
        JSON.stringify(bounded),
        lastCheckedAt,
        lastError,
      );
      return this.getWatchState(linkId);
    });
  }
}
