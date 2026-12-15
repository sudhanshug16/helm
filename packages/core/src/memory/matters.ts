import {
  deterministicId,
  MATTER_SEARCH_EVENT_CHARS,
  MATTER_SEARCH_HEAD_EVENTS,
  MATTER_SEARCH_TAIL_EVENTS,
  newId,
  type Matter,
  type MatterAssociation,
  type MatterAssociationOrigin,
  type MatterAssociationState,
  type MatterDetail,
  type MatterEvent,
  type MatterEventDecision,
  type MatterLink,
  type MatterLinkKind,
  type MatterSourceKind,
} from "@helm/protocol";
import type { HelmDatabase, SqlParam } from "../db/database";
import type { OpLogEngine } from "../oplog/sync";
import type { Clock } from "../util/clock";
import { badRequest, conflict, notFound } from "../util/errors";
import { compact, decodeCursor, opt, pageResult, parseJson, placeholders, toJson } from "../util/rows";
import { blobToVector, cosineSimilarity, ftsQuery, vectorToBlob, type Embedder } from "./embedder";

/* -------------------------------------------------------------------------- */
/* Rows                                                                       */
/* -------------------------------------------------------------------------- */

interface MatterRow {
  id: string;
  title: string;
  summary: string;
  first_occurred_at: string;
  last_occurred_at: string;
  lock_version: number;
  search_revision: number;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

interface EventRow {
  id: string;
  source_kind: string;
  source_key: string;
  body: string;
  metadata_json: string;
  occurred_at: string;
  decision: string;
  created_at: string;
  action?: string;
  role?: string;
  justification?: string;
}

interface AssociationRow {
  id: string;
  matter_id: string;
  entity_type: string;
  entity_id: string;
  state: string;
  origin: string;
  ended_at: string | null;
  ended_reason: string | null;
  created_at: string;
}

interface LinkRow {
  id: string;
  from_matter_id: string;
  to_matter_id: string;
  kind: string;
  justification: string;
  ended_at: string | null;
  created_at: string;
}

const associationFromRow = (r: AssociationRow): MatterAssociation =>
  compact({
    id: r.id as MatterAssociation["id"],
    matterId: r.matter_id as MatterAssociation["matterId"],
    entityType: r.entity_type,
    entityId: r.entity_id,
    state: r.state as MatterAssociationState,
    origin: r.origin as MatterAssociationOrigin,
    endedAt: opt(r.ended_at),
    endedReason: opt(r.ended_reason),
    createdAt: r.created_at,
  });

const linkFromRow = (r: LinkRow): MatterLink =>
  compact({
    id: r.id as MatterLink["id"],
    fromMatterId: r.from_matter_id as MatterLink["fromMatterId"],
    toMatterId: r.to_matter_id as MatterLink["toMatterId"],
    kind: r.kind as MatterLinkKind,
    justification: r.justification,
    endedAt: opt(r.ended_at),
    createdAt: r.created_at,
  });

function eventFromRow(r: EventRow, maxChars?: number): MatterEvent {
  const cut = maxChars !== undefined && r.body.length > maxChars;
  return compact({
    id: r.id as MatterEvent["id"],
    sourceKind: r.source_kind as MatterSourceKind,
    sourceKey: r.source_key,
    body: cut ? `${r.body.slice(0, maxChars - 1)}…` : r.body,
    metadata: parseJson<Record<string, unknown>>(r.metadata_json, {}),
    occurredAt: r.occurred_at,
    decision: r.decision as MatterEventDecision,
    createdAt: r.created_at,
    action: opt(r.action) as MatterEvent["action"],
    role: opt(r.role) as MatterEvent["role"],
    justification: r.justification || undefined,
    ...(cut ? { bodyLength: r.body.length, truncated: true } : {}),
  });
}

/* -------------------------------------------------------------------------- */
/* Inputs                                                                     */
/* -------------------------------------------------------------------------- */

export interface MatterEvidenceInput {
  sourceKind: MatterSourceKind;
  /** Idempotency / provenance key (message id, event id, `fact:<id>`, ...). */
  sourceKey?: string;
  body: string;
  metadata?: Record<string, unknown>;
  occurredAt?: string;
  role?: "primary" | "related";
  justification?: string;
}

export interface MatterAssociationSpec {
  entityType: string;
  entityId: string;
  state?: MatterAssociationState;
  origin?: MatterAssociationOrigin;
}

export interface CreateMatterInput {
  title: string;
  summary?: string;
  evidence: MatterEvidenceInput;
  associations?: MatterAssociationSpec[];
  /** Deterministic id (migration); default a fresh ULID. */
  id?: string;
}

export interface AppendMatterInput {
  matterId: string;
  evidence: MatterEvidenceInput;
  /** Optimistic lock: fail with `conflict` unless the Matter is still at this version. */
  expectedLockVersion?: number;
  title?: string;
  summary?: string;
  associations?: MatterAssociationSpec[];
}

export interface MatterSearchQuery {
  query?: string;
  entityType?: string;
  entityId?: string;
  projectId?: string;
  includeArchived?: boolean;
  limit?: number;
  /** Event window per hit (default first 2 + last 10, bodies capped at 600 chars). */
  headEvents?: number;
  tailEvents?: number;
  maxEventChars?: number;
}

export interface MatterStoreOptions {
  weights?: { fts: number; vector: number; recency: number };
  recencyHalfLifeDays?: number;
  minVectorSimilarity?: number;
}

const DAY_MS = 86_400_000;
const TITLE_MAX = 200;
const SUMMARY_MAX = 500;

const oneLine = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/**
 * Unified memory: Matters with immutable evidence. Every write goes through the op log (so Matters
 * replicate across the mesh) and bumps the shared `memoryRev` once per logical change, which makes
 * long-lived harness sessions pick up the refreshed volatile prompt. Multi-step writes run inside
 * `batch()`: one SQLite transaction, one `memoryRev` bump and one change event per touched Matter.
 */
export class MatterStore {
  private readonly weights: { fts: number; vector: number; recency: number };
  private readonly halfLifeDays: number;
  private readonly minVectorSim: number;
  private pending?: Set<string>;

  constructor(
    private readonly db: HelmDatabase,
    private readonly oplog: OpLogEngine,
    private readonly clock: Clock,
    private readonly embedder: Embedder,
    private readonly hooks: { bump: () => void; changed?: (matter: Matter) => void },
    opts: MatterStoreOptions = {},
  ) {
    this.weights = opts.weights ?? { fts: 0.45, vector: 0.45, recency: 0.1 };
    this.halfLifeDays = opts.recencyHalfLifeDays ?? 30;
    this.minVectorSim = opts.minVectorSimilarity ?? 0.12;
  }

  private now(): string {
    return this.clock().toISOString();
  }

  /* ------------------------------- batching ------------------------------- */

  /**
   * Run several writes atomically: all-or-nothing in one transaction, then a single `memoryRev`
   * bump and one `changed` notification per touched Matter (none when `fn` throws).
   */
  batch<T>(fn: () => T): T {
    if (this.pending) return fn();
    const touched = new Set<string>();
    this.pending = touched;
    let result: T;
    try {
      result = this.db.tx(fn);
    } finally {
      this.pending = undefined;
    }
    this.flush(touched);
    return result;
  }

  private touch(id: string): void {
    if (this.pending) this.pending.add(id);
    else this.flush(new Set([id]));
  }

  private flush(ids: Set<string>): void {
    if (!ids.size) return;
    this.hooks.bump();
    for (const id of ids) {
      const m = this.getMatter(id);
      if (m) this.hooks.changed?.(m);
    }
  }

  /* -------------------------------- reads -------------------------------- */

  private row(id: string): MatterRow | undefined {
    return this.db.get<MatterRow>("SELECT * FROM matters WHERE id = ?", id);
  }

  private hydrate(rows: MatterRow[]): Matter[] {
    if (!rows.length) return [];
    const ids = rows.map((r) => r.id);
    const assoc = new Map<string, MatterAssociation[]>();
    const counts = new Map<string, number>();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      for (const a of this.db.all<AssociationRow>(
        `SELECT * FROM matter_associations WHERE ended_at IS NULL AND matter_id IN (${placeholders(chunk.length)}) ORDER BY created_at, id`,
        ...chunk,
      )) {
        (assoc.get(a.matter_id) ?? assoc.set(a.matter_id, []).get(a.matter_id))?.push(associationFromRow(a));
      }
      for (const c of this.db.all<{ matter_id: string; n: number }>(
        `SELECT matter_id, COUNT(*) AS n FROM matter_event_links WHERE matter_id IN (${placeholders(chunk.length)}) GROUP BY matter_id`,
        ...chunk,
      )) {
        counts.set(c.matter_id, c.n);
      }
    }
    return rows.map((r) =>
      compact({
        id: r.id as Matter["id"],
        title: r.title,
        summary: r.summary,
        firstOccurredAt: r.first_occurred_at,
        lastOccurredAt: r.last_occurred_at,
        lockVersion: r.lock_version,
        searchRevision: r.search_revision,
        archivedAt: opt(r.archived_at),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        associations: assoc.get(r.id) ?? [],
        eventCount: counts.get(r.id) ?? 0,
      }),
    );
  }

  getMatter(id: string): Matter | undefined {
    const r = this.row(id);
    return r ? this.hydrate([r])[0] : undefined;
  }

  /** Chronological evidence (oldest first) with the link that attached it. */
  events(matterId: string): EventRow[] {
    return this.db.all<EventRow>(
      `SELECT e.*, l.action AS action, l.role AS role, l.justification AS justification
       FROM matter_event_links l JOIN matter_events e ON e.id = l.event_id
       WHERE l.matter_id = ? ORDER BY e.occurred_at, l.created_at, e.id`,
      matterId,
    );
  }

  /** Active links touching a Matter (either direction). */
  links(matterId: string, includeEnded = false): MatterLink[] {
    return this.db
      .all<LinkRow>(
        `SELECT * FROM matter_links WHERE (from_matter_id = ? OR to_matter_id = ?) ${includeEnded ? "" : "AND ended_at IS NULL"} ORDER BY created_at, id`,
        matterId,
        matterId,
      )
      .map(linkFromRow);
  }

  /** Every association ever made (ended ones included), for history views and tests. */
  associationHistory(matterId: string): MatterAssociation[] {
    return this.db.all<AssociationRow>("SELECT * FROM matter_associations WHERE matter_id = ? ORDER BY created_at, id", matterId).map(associationFromRow);
  }

  /** A Matter with its timeline: everything by default, or a head/tail window with capped bodies. */
  get(id: string, window?: { head: number; tail: number; maxChars: number }): MatterDetail | undefined {
    const matter = this.getMatter(id);
    if (!matter) return undefined;
    return this.detail(matter, window);
  }

  require(id: string): MatterDetail {
    const m = this.get(id);
    if (!m) throw notFound("matter", id);
    return m;
  }

  private detail(matter: Matter, window?: { head: number; tail: number; maxChars: number }): MatterDetail {
    const rows = this.events(matter.id);
    let picked = rows;
    let omitted = 0;
    if (window && rows.length > window.head + window.tail) {
      picked = [...rows.slice(0, window.head), ...rows.slice(rows.length - window.tail)];
      omitted = rows.length - picked.length;
    }
    return compact({
      ...matter,
      events: picked.map((r) => eventFromRow(r, window?.maxChars)),
      ...(omitted ? { omittedEvents: omitted } : {}),
      links: this.links(matter.id),
    });
  }

  /** Matters most recently active first. */
  list(q: { limit?: number; cursor?: string; includeArchived?: boolean; entityType?: string; entityId?: string } = {}): {
    items: Matter[];
    nextCursor?: string;
  } {
    const limit = Math.max(1, Math.min(q.limit ?? 50, 500));
    const offset = decodeCursor(q.cursor);
    const { where, params } = this.filters(q);
    const rows = this.db.all<MatterRow>(
      `SELECT m.* FROM matters m ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY m.last_occurred_at DESC, m.id DESC LIMIT ? OFFSET ?`,
      ...params,
      limit + 1,
      offset,
    );
    const page = pageResult(rows, limit, offset);
    return { ...page, items: this.hydrate(page.items) };
  }

  /** The `limit` most recently active non-archived Matters (agent context). */
  recent(limit = 20): Matter[] {
    return this.hydrate(
      this.db.all<MatterRow>(
        "SELECT * FROM matters WHERE archived_at IS NULL ORDER BY last_occurred_at DESC, id DESC LIMIT ?",
        Math.max(1, limit),
      ),
    );
  }

  private filters(q: { includeArchived?: boolean; entityType?: string; entityId?: string; projectId?: string }): { where: string[]; params: SqlParam[] } {
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (!q.includeArchived) where.push("m.archived_at IS NULL");
    if (q.entityType || q.entityId) {
      const conds = ["a.matter_id = m.id", "a.ended_at IS NULL"];
      if (q.entityType) (conds.push("a.entity_type = ?"), params.push(q.entityType));
      if (q.entityId) (conds.push("a.entity_id = ?"), params.push(q.entityId));
      where.push(`EXISTS (SELECT 1 FROM matter_associations a WHERE ${conds.join(" AND ")})`);
    }
    if (q.projectId) {
      where.push("EXISTS (SELECT 1 FROM matter_associations p WHERE p.matter_id = m.id AND p.ended_at IS NULL AND p.entity_type = 'project' AND p.entity_id = ?)");
      params.push(q.projectId);
    }
    return { where, params };
  }

  /** Source keys already recorded (idempotency for the Memory Writer). */
  hasEvidence(sourceKind: MatterSourceKind, sourceKey: string): boolean {
    return !!this.db.get("SELECT 1 FROM matter_events WHERE source_kind = ? AND source_key = ? LIMIT 1", sourceKind, sourceKey);
  }

  /* ------------------------------- search -------------------------------- */

  /**
   * Hybrid search: FTS5 BM25 over titles / summaries and evidence bodies, cosine similarity over
   * cached embeddings (fuzzy via the embedder's sub-word features), plus recency. Without a query,
   * the filtered Matters most recently active first. Each hit carries the first 2 + last 10 events.
   */
  async search(q: MatterSearchQuery = {}): Promise<MatterDetail[]> {
    const limit = Math.max(1, Math.min(q.limit ?? 10, 50));
    const window = {
      head: q.headEvents ?? MATTER_SEARCH_HEAD_EVENTS,
      tail: q.tailEvents ?? MATTER_SEARCH_TAIL_EVENTS,
      maxChars: q.maxEventChars ?? MATTER_SEARCH_EVENT_CHARS,
    };
    const { where, params } = this.filters(q);
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const query = q.query?.trim();
    if (!query) {
      const rows = this.db.all<MatterRow>(`SELECT m.* FROM matters m ${clause} ORDER BY m.last_occurred_at DESC, m.id DESC LIMIT ?`, ...params, limit);
      return this.hydrate(rows).map((m) => this.detail(m, window));
    }
    const rows = this.db.all<MatterRow>(`SELECT m.* FROM matters m ${clause}`, ...params);
    if (!rows.length) return [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const fts = this.ftsScores(query, byId);
    const vectors = await this.ensureEmbeddings(rows);
    const [qv] = await this.embedder.embed([query]);
    const nowMs = this.clock().getTime();
    const scored: { id: string; score: number }[] = [];
    for (const r of rows) {
      const f = fts.get(r.id) ?? 0;
      const v = qv && vectors.get(r.id) ? cosineSimilarity(qv, vectors.get(r.id) as Float32Array) : 0;
      const vec = v >= this.minVectorSim ? v : 0;
      if (f === 0 && vec === 0) continue;
      const ageDays = Math.max(0, (nowMs - Date.parse(r.last_occurred_at)) / DAY_MS);
      const recency = Math.pow(0.5, ageDays / this.halfLifeDays);
      const score = this.weights.fts * f + this.weights.vector * vec + this.weights.recency * recency;
      scored.push({ id: r.id, score: Math.round(score * 1e6) / 1e6 });
    }
    scored.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
    const top = scored.slice(0, limit);
    const hydrated = new Map(this.hydrate(top.map((t) => byId.get(t.id) as MatterRow)).map((m) => [m.id as string, m]));
    return top.map((t) => ({ ...this.detail(hydrated.get(t.id) as Matter, window), score: t.score }));
  }

  /** BM25 matches over titles / summaries and (weighted 0.8) evidence bodies, each normalized to [0, 1]. */
  private ftsScores(query: string, allowed: Map<string, MatterRow>): Map<string, number> {
    const match = ftsQuery(query);
    const out = new Map<string, number>();
    if (!match) return out;
    const take = (sql: string, weight: number) => {
      let rows: { id: string; rank: number }[];
      try {
        rows = this.db.all<{ id: string; rank: number }>(sql, match).filter((r) => allowed.has(r.id));
      } catch {
        return;
      }
      // bm25() is lower-is-better (negative); flip and normalize per source.
      let best = 0;
      for (const r of rows) best = Math.max(best, -r.rank);
      for (const r of rows) {
        const v = (best > 0 ? -r.rank / best : 1) * weight;
        out.set(r.id, Math.max(out.get(r.id) ?? 0, v));
      }
    };
    take(
      "SELECT m.id AS id, bm25(matters_fts, 2.0, 1.0) AS rank FROM matters_fts JOIN matters m ON m.rowid = matters_fts.rowid WHERE matters_fts MATCH ? ORDER BY rank LIMIT 500",
      1,
    );
    take(
      `SELECT l.matter_id AS id, MIN(h.rank) AS rank
       FROM (SELECT rowid AS rid, bm25(matter_events_fts) AS rank FROM matter_events_fts WHERE matter_events_fts MATCH ? ORDER BY rank LIMIT 2000) h
       JOIN matter_events e ON e.rowid = h.rid JOIN matter_event_links l ON l.event_id = e.id
       GROUP BY l.matter_id`,
      0.8,
    );
    return out;
  }

  /** Embedding text for a Matter: title, summary and its latest evidence (bounded). */
  private embeddingText(r: MatterRow): string {
    const bodies = this.db
      .all<{ body: string }>(
        `SELECT e.body FROM matter_event_links l JOIN matter_events e ON e.id = l.event_id WHERE l.matter_id = ? ORDER BY e.occurred_at DESC LIMIT 5`,
        r.id,
      )
      .map((b) => b.body.slice(0, 1000));
    return [r.title, r.summary, ...bodies].join("\n");
  }

  private async ensureEmbeddings(rows: MatterRow[]): Promise<Map<string, Float32Array>> {
    const vectors = new Map<string, Float32Array>();
    const cached = new Map<string, { vector: Uint8Array; text_hash: string }>();
    const ids = rows.map((r) => r.id);
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      for (const c of this.db.all<{ entity_id: string; vector: Uint8Array; text_hash: string }>(
        `SELECT entity_id, vector, text_hash FROM memory_embeddings WHERE model = ? AND entity_id IN (${placeholders(chunk.length)})`,
        this.embedder.id,
        ...chunk,
      )) {
        cached.set(c.entity_id, c);
      }
    }
    // The cache is keyed by search revision: only Matters whose searchable text changed are re-embedded.
    const missing: { id: string; text: string; hash: string }[] = [];
    for (const r of rows) {
      const revKey = `rev:${r.search_revision}:${r.lock_version}`;
      const hit = cached.get(r.id);
      if (hit && hit.text_hash === revKey) vectors.set(r.id, blobToVector(hit.vector));
      else missing.push({ id: r.id, text: this.embeddingText(r), hash: revKey });
    }
    if (missing.length) {
      const embedded = await this.embedder.embed(missing.map((m) => m.text));
      const now = this.now();
      this.db.tx(() => {
        missing.forEach((m, i) => {
          const v = embedded[i];
          if (!v) return;
          vectors.set(m.id, v);
          this.db.run(
            `INSERT INTO memory_embeddings (entity_id, kind, model, dims, vector, text_hash, updated_at)
             VALUES (?, 'matter', ?, ?, ?, ?, ?)
             ON CONFLICT(entity_id, model) DO UPDATE SET vector = excluded.vector, dims = excluded.dims,
               text_hash = excluded.text_hash, updated_at = excluded.updated_at`,
            m.id,
            this.embedder.id,
            v.length,
            vectorToBlob(v),
            m.hash,
            now,
          );
        });
      });
    }
    return vectors;
  }

  /* -------------------------------- writes -------------------------------- */

  /** Fail with `conflict` unless the Matter exists and is at `expected`. Returns its row. */
  checkLock(id: string, expected?: number): MatterRow {
    const r = this.row(id);
    if (!r) throw notFound("matter", id);
    if (expected !== undefined && r.lock_version !== expected) {
      throw conflict(`matter ${id} changed: expected lockVersion ${expected}, current ${r.lock_version}`, { currentLockVersion: r.lock_version });
    }
    return r;
  }

  /** Create a Matter with its first piece of evidence (and optional associations). */
  create(input: CreateMatterInput, opts: { seed?: boolean } = {}): MatterDetail {
    const title = oneLine(input.title, TITLE_MAX);
    if (!title) throw badRequest("matter title is required");
    const summary = oneLine(input.summary ?? "", SUMMARY_MAX);
    const id = input.id ?? newId("matter");
    this.batch(() => {
      const at = input.evidence.occurredAt ?? this.now();
      const now = this.now();
      this.oplog.commit(
        "matters",
        id,
        "upsert",
        {
          id,
          title,
          summary,
          first_occurred_at: at,
          last_occurred_at: at,
          lock_version: 0,
          search_revision: 0,
          archived_at: null,
          created_at: now,
          updated_at: now,
        },
        opts,
      );
      this.attachEvidence(id, input.evidence, "create", opts);
      for (const a of input.associations ?? []) this.associate(id, a, opts);
    });
    return this.require(id);
  }

  /**
   * Append evidence to a Matter (optionally retitling / re-summarizing it and adding associations).
   * With `expectedLockVersion`, fails with `conflict` when the Matter changed since it was read.
   */
  append(input: AppendMatterInput): MatterDetail {
    this.batch(() => {
      const row = this.checkLock(input.matterId, input.expectedLockVersion);
      const at = input.evidence.occurredAt ?? this.now();
      this.attachEvidence(row.id, input.evidence, "append");
      const title = input.title !== undefined ? oneLine(input.title, TITLE_MAX) : undefined;
      const summary = input.summary !== undefined ? oneLine(input.summary, SUMMARY_MAX) : undefined;
      if (title === "") throw badRequest("matter title is required");
      this.oplog.commit("matters", row.id, "patch", {
        ...(title !== undefined ? { title } : {}),
        ...(summary !== undefined ? { summary } : {}),
        first_occurred_at: at < row.first_occurred_at ? at : row.first_occurred_at,
        last_occurred_at: at > row.last_occurred_at ? at : row.last_occurred_at,
        lock_version: row.lock_version + 1,
        search_revision: row.search_revision + 1,
        updated_at: this.now(),
      });
      for (const a of input.associations ?? []) this.associate(row.id, a);
    });
    return this.require(input.matterId);
  }

  /** Edit title / summary (optimistic lock). */
  update(input: { id: string; expectedLockVersion: number; title?: string; summary?: string; note?: MatterEvidenceInput }): MatterDetail {
    if (input.note) {
      return this.append({ matterId: input.id, expectedLockVersion: input.expectedLockVersion, evidence: input.note, title: input.title, summary: input.summary });
    }
    this.batch(() => {
      const row = this.checkLock(input.id, input.expectedLockVersion);
      const title = input.title !== undefined ? oneLine(input.title, TITLE_MAX) : undefined;
      if (title === "") throw badRequest("matter title is required");
      const summary = input.summary !== undefined ? oneLine(input.summary, SUMMARY_MAX) : undefined;
      if ((title === undefined || title === row.title) && (summary === undefined || summary === row.summary)) return;
      this.oplog.commit("matters", row.id, "patch", {
        ...(title !== undefined ? { title } : {}),
        ...(summary !== undefined ? { summary } : {}),
        lock_version: row.lock_version + 1,
        search_revision: row.search_revision + 1,
        updated_at: this.now(),
      });
      this.touch(row.id);
    });
    return this.require(input.id);
  }

  /** Archive (or restore) a Matter. Archived Matters leave agent context and default lists / search. */
  archive(input: { id: string; archived?: boolean; expectedLockVersion?: number }): MatterDetail {
    this.batch(() => {
      const row = this.checkLock(input.id, input.expectedLockVersion);
      const archived = input.archived ?? true;
      if (archived === !!row.archived_at) return;
      this.oplog.commit("matters", row.id, "patch", {
        archived_at: archived ? this.now() : null,
        lock_version: row.lock_version + 1,
        updated_at: this.now(),
      });
      this.touch(row.id);
    });
    return this.require(input.id);
  }

  /** Add an association unless an identical active one exists; a confirmed one upgrades a tentative one. */
  associate(matterId: string, spec: MatterAssociationSpec, opts: { seed?: boolean } = {}): MatterAssociation | undefined {
    const entityType = spec.entityType.trim();
    const entityId = spec.entityId.trim();
    if (!entityType || !entityId) throw badRequest("association entityType and entityId are required");
    const state = spec.state ?? "confirmed";
    return this.batch(() => {
      if (!this.row(matterId)) throw notFound("matter", matterId);
      const active = this.db.get<AssociationRow>(
        "SELECT * FROM matter_associations WHERE matter_id = ? AND entity_type = ? AND entity_id = ? AND ended_at IS NULL ORDER BY created_at LIMIT 1",
        matterId,
        entityType,
        entityId,
      );
      if (active && (active.state === state || active.state === "confirmed")) return associationFromRow(active);
      if (active) this.endAssociation(active.id, "upgraded to confirmed");
      const id = opts.seed ? deterministicId("matterEdge", `assoc:${matterId}:${entityType}:${entityId}`) : newId("matterEdge");
      this.oplog.commit(
        "matter_associations",
        id,
        "upsert",
        {
          id,
          matter_id: matterId,
          entity_type: entityType,
          entity_id: entityId,
          state,
          origin: spec.origin ?? "explicit",
          ended_at: null,
          ended_reason: null,
          created_at: this.now(),
        },
        opts,
      );
      this.touch(matterId);
      return associationFromRow(this.db.get<AssociationRow>("SELECT * FROM matter_associations WHERE id = ?", id) as AssociationRow);
    });
  }

  /** Soft-end an association (kept for history). */
  endAssociation(id: string, reason = ""): MatterAssociation {
    const r = this.db.get<AssociationRow>("SELECT * FROM matter_associations WHERE id = ?", id);
    if (!r) throw notFound("matter association", id);
    if (r.ended_at) return associationFromRow(r);
    this.batch(() => {
      this.oplog.commit("matter_associations", id, "patch", { ended_at: this.now(), ended_reason: reason });
      this.touch(r.matter_id);
    });
    return associationFromRow(this.db.get<AssociationRow>("SELECT * FROM matter_associations WHERE id = ?", id) as AssociationRow);
  }

  /** Link two Matters (`same_matter` / `related`); an identical active link is reused. */
  link(input: { fromMatterId: string; toMatterId: string; kind: MatterLinkKind; justification?: string }): MatterLink {
    if (input.fromMatterId === input.toMatterId) throw badRequest("a matter cannot link to itself");
    return this.batch(() => {
      if (!this.row(input.fromMatterId)) throw notFound("matter", input.fromMatterId);
      if (!this.row(input.toMatterId)) throw notFound("matter", input.toMatterId);
      const existing = this.db.get<LinkRow>(
        `SELECT * FROM matter_links WHERE ended_at IS NULL AND kind = ?
         AND ((from_matter_id = ? AND to_matter_id = ?) OR (from_matter_id = ? AND to_matter_id = ?)) LIMIT 1`,
        input.kind,
        input.fromMatterId,
        input.toMatterId,
        input.toMatterId,
        input.fromMatterId,
      );
      if (existing) return linkFromRow(existing);
      const id = newId("matterEdge");
      this.oplog.commit("matter_links", id, "upsert", {
        id,
        from_matter_id: input.fromMatterId,
        to_matter_id: input.toMatterId,
        kind: input.kind,
        justification: input.justification ?? "",
        ended_at: null,
        created_at: this.now(),
      });
      this.touch(input.fromMatterId);
      this.touch(input.toMatterId);
      return linkFromRow(this.db.get<LinkRow>("SELECT * FROM matter_links WHERE id = ?", id) as LinkRow);
    });
  }

  /** Retract a Matter link (kept for history). */
  unlink(id: string): MatterLink {
    const r = this.db.get<LinkRow>("SELECT * FROM matter_links WHERE id = ?", id);
    if (!r) throw notFound("matter link", id);
    if (r.ended_at) return linkFromRow(r);
    this.batch(() => {
      this.oplog.commit("matter_links", id, "patch", { ended_at: this.now() });
      this.touch(r.from_matter_id);
      this.touch(r.to_matter_id);
    });
    return linkFromRow(this.db.get<LinkRow>("SELECT * FROM matter_links WHERE id = ?", id) as LinkRow);
  }

  /** Insert one immutable evidence row and its immutable link to `matterId`. */
  private attachEvidence(matterId: string, e: MatterEvidenceInput, action: "create" | "append", opts: { seed?: boolean } = {}): void {
    const body = e.body.trim();
    if (!body) throw badRequest("matter evidence body is required");
    const at = e.occurredAt ?? this.now();
    const now = this.now();
    const key = e.sourceKey ?? "";
    const eventId = opts.seed ? deterministicId("matterEvent", `event:${e.sourceKind}:${key}:${matterId}`) : newId("matterEvent");
    const linkId = opts.seed ? deterministicId("matterEdge", `elink:${matterId}:${eventId}`) : newId("matterEdge");
    this.oplog.commit(
      "matter_events",
      eventId,
      "append",
      {
        id: eventId,
        source_kind: e.sourceKind,
        source_key: key,
        body,
        metadata_json: toJson(e.metadata ?? {}),
        occurred_at: at,
        decision: "remember",
        created_at: now,
      },
      opts,
    );
    this.oplog.commit(
      "matter_event_links",
      linkId,
      "append",
      {
        id: linkId,
        matter_id: matterId,
        event_id: eventId,
        action,
        role: e.role ?? "primary",
        justification: e.justification ?? "",
        created_at: now,
      },
      opts,
    );
    this.touch(matterId);
  }

  /* ------------------------------ migration ------------------------------- */

  /**
   * One-time import of legacy memory into Matters: current non-guide facts (one Matter per entity)
   * and non-empty non-guide working-memory blocks (one Matter each). `guide:*` blocks and guide
   * description facts stay where they are (`SkillStore.migrateLegacyGuides` turns them into skills). Rows get deterministic ids
   * and seed HLCs, so pods that migrate independently converge, and re-running (on every start and
   * after a legacy import) only adds Matters for sources not migrated yet.
   */
  migrateLegacy(): { matters: number } {
    let created = 0;
    const now = this.now();
    this.batch(() => {
      const facts = this.db.all<{
        id: string;
        entity: string;
        predicate: string;
        object: string;
        fact_type: string;
        scope_role_id: string | null;
        scope_project_id: string | null;
        valid_from: string;
      }>(
        `SELECT id, entity, predicate, object, fact_type, scope_role_id, scope_project_id, valid_from FROM memory_facts
         WHERE superseded_by IS NULL AND (valid_until IS NULL OR valid_until > ?) AND entity NOT LIKE 'guide:%'
         ORDER BY entity, valid_from, id`,
        now,
      );
      const byEntity = new Map<string, typeof facts>();
      for (const f of facts) (byEntity.get(f.entity) ?? byEntity.set(f.entity, []).get(f.entity))?.push(f);
      for (const [entity, group] of byEntity) {
        const id = deterministicId("matter", `migration:entity:${entity}`, Date.parse(group[0]?.valid_from ?? now) || 0);
        if (this.row(id)) continue;
        const line = (f: (typeof group)[number]) => `${f.predicate.replace(/_/g, " ")}: ${f.object}`;
        const [first, ...rest] = group;
        if (!first) continue;
        this.create(
          {
            id,
            title: entity,
            summary: group.map(line).join("; "),
            evidence: { sourceKind: "migration", sourceKey: `fact:${first.id}`, body: `${entity} ${line(first)}`, occurredAt: first.valid_from, metadata: { factType: first.fact_type } },
            associations: [
              ...new Set(group.flatMap((f) => [f.scope_project_id ? `project\u0000${f.scope_project_id}` : "", f.scope_role_id ? `role\u0000${f.scope_role_id}` : ""]).filter(Boolean)),
            ].map((k) => {
              const [entityType, entityId] = k.split("\u0000") as [string, string];
              return { entityType, entityId, state: "confirmed" as const, origin: "source_fact" as const };
            }),
          },
          { seed: true },
        );
        for (const f of rest) {
          this.attachEvidence(id, { sourceKind: "migration", sourceKey: `fact:${f.id}`, body: `${entity} ${line(f)}`, occurredAt: f.valid_from, metadata: { factType: f.fact_type } }, "append", { seed: true });
          const r = this.row(id) as MatterRow;
          if (f.valid_from > r.last_occurred_at) this.oplog.commit("matters", id, "patch", { last_occurred_at: f.valid_from }, { seed: true });
        }
        created++;
      }
      const blocks = this.db.all<{ id: string; scope: string; scope_id: string; label: string; content: string; updated_at: string }>(
        "SELECT id, scope, scope_id, label, content, updated_at FROM working_memory_blocks WHERE label NOT LIKE 'guide:%' AND trim(content) <> '' ORDER BY scope, scope_id, label, id",
      );
      for (const b of blocks) {
        const id = deterministicId("matter", `migration:block:${b.id}`, Date.parse(b.updated_at) || 0);
        if (this.row(id)) continue;
        const firstLine = b.content.split("\n").map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean) ?? "";
        this.create(
          {
            id,
            title: b.label,
            summary: firstLine,
            evidence: { sourceKind: "migration", sourceKey: `block:${b.id}`, body: b.content, occurredAt: b.updated_at, metadata: { scope: b.scope, scopeId: b.scope_id } },
            associations: b.scope === "global" ? [] : [{ entityType: b.scope, entityId: b.scope_id, state: "confirmed", origin: "source_fact" }],
          },
          { seed: true },
        );
        created++;
      }
    });
    return { matters: created };
  }
}
