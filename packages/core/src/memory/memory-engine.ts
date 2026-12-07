import {
  newId,
  type AgentId,
  type Allowance,
  type BlockId,
  type BoundaryProposal,
  type BoundaryProposalStatus,
  type EventRoutingRule,
  type HelmStreamEvent,
  type MemoryFact,
  type MemoryFactType,
  type MemoryScope,
  type MemorySearchHit,
  type MessageId,
  type PolicyRule,
  type ProjectId,
  type ProposalId,
  type RequesterMatch,
  type WorkingMemoryBlock,
} from "@helm/protocol";
import type { HelmDatabase, SqlParam } from "../db/database";
import type { OpLogEngine } from "../oplog/sync";
import { sha256Hex } from "../util/canonical";
import type { Clock } from "../util/clock";
import { badRequest, conflict, HelmError, notFound } from "../util/errors";
import { compact, decodeCursor, opt, pageResult, parseJson, placeholders, toJson } from "../util/rows";
import { blobToVector, cosineSimilarity, ftsQuery, tokenize, vectorToBlob, type Embedder } from "./embedder";

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

/** Tier 1: an immutable record of something that happened. */
export interface MemoryEpisode {
  id: string;
  kind: string;
  roleId?: string;
  taskId?: string;
  threadId?: string;
  /** Unset = Global. */
  projectId?: ProjectId;
  actor: string;
  content: string;
  metadata: Record<string, unknown>;
  occurredAt: string;
  createdAt: string;
  /** Full content length (set on list / search previews). */
  contentLength?: number;
  /** True when `content` is a preview of a longer episode. */
  truncated?: boolean;
  /** Excerpt around the first query match (filtered lists / search). */
  snippet?: string;
}

export interface ListEpisodesInput {
  limit?: number;
  kind?: string;
  /** Full-text filter: FTS5 over content / actor / kind, plus LIKE over metadata (title, path). */
  query?: string;
  /** Preview size per episode (default 4000; `0` = metadata only). */
  maxContentChars?: number;
}

export interface ListFactsInput {
  entity?: string;
  /** Only facts true now (default true). */
  onlyCurrent?: boolean;
  limit?: number;
}

export interface RecordEpisodeInput {
  content: string;
  kind?: string;
  roleId?: string;
  taskId?: string;
  threadId?: string;
  /** Defaults to the task's project when `taskId` is set, else Global. */
  projectId?: string;
  actor?: string;
  metadata?: Record<string, unknown>;
  occurredAt?: string;
}

/**
 * Project scoping for memory reads (mirrors `MemoryProjectScope` in the protocol).
 * - no `projectId`, or `includeAllProjects`: every project + Global.
 * - `projectId`: that project + Global (Global dropped when `includeGlobal === false`).
 */
export interface ProjectScopeQuery {
  projectId?: string;
  includeGlobal?: boolean;
  includeAllProjects?: boolean;
}

/** SQL predicate for `column` under a project scope (empty when unrestricted). */
export function projectScopeSql(column: string, q: ProjectScopeQuery = {}): { sql?: string; params: SqlParam[] } {
  if (!q.projectId || q.includeAllProjects) return { params: [] };
  return q.includeGlobal === false
    ? { sql: `${column} = ?`, params: [q.projectId] }
    : { sql: `(${column} = ? OR ${column} IS NULL)`, params: [q.projectId] };
}

export interface EpisodeSearchHit {
  episode: MemoryEpisode;
  score: number;
  matchedBy: "fts" | "vector" | "hybrid";
}

export interface UpsertFactInput {
  entity: string;
  predicate: string;
  object: string;
  factType?: MemoryFactType;
  scopeRoleId?: AgentId;
  /** Unset = Global. A project-scoped fact never supersedes a Global one (or another project's). */
  scopeProjectId?: ProjectId;
  confidence?: number;
  provenanceMessageIds?: MessageId[];
  /** When the fact became true in the world. Defaults to now. */
  validFrom?: string;
  /**
   * Multi-valued predicates (e.g. `works_with`) keep one current fact per
   * object instead of superseding. Default false: one current value per
   * `(entity, predicate, scopeRoleId)`.
   */
  multiValued?: boolean;
}

export interface UpsertFactResult {
  fact: MemoryFact;
  /** The previous current fact this one replaced, now closed (`validUntil`, `supersededBy`). */
  superseded?: MemoryFact;
  /** False when an identical current fact already existed. */
  created: boolean;
}

export interface FactQuery extends ProjectScopeQuery {
  entity?: string;
  predicate?: string;
  factType?: MemoryFactType;
  /** Include facts scoped to this role (global facts are always included). */
  scopeRoleId?: AgentId;
  /** Valid-time travel: facts that were true at this instant. */
  asOf?: string;
}

export interface Neighborhood {
  root: string;
  nodes: string[];
  edges: MemoryFact[];
}

export type ProposalMaterialization =
  | {
      kind: "allowance";
      allowance: {
        roleId?: AgentId;
        toolPattern: string;
        targetPattern?: string;
        requesterMatch?: RequesterMatch;
        argConstraints?: Record<string, string | number | boolean>;
        maxUsesPerDay?: number;
        expiresAt?: string;
        note?: string;
      };
    }
  | { kind: "policy_rule"; roleId: AgentId; rule: PolicyRule }
  | { kind: "routing_rule"; rule: Omit<EventRoutingRule, "id"> }
  | {
      kind: "fact";
      fact: { entity: string; predicate: string; object: string; factType?: MemoryFactType; scopeRoleId?: AgentId };
    };

export interface CreateProposalInput {
  title: string;
  rationale?: string;
  proposedRule: string;
  evidenceMessageIds?: MessageId[];
  proposedBy?: string;
  /** Structured effect applied automatically on approval. Without it, approval records a `rule` fact. */
  materialize?: ProposalMaterialization;
}

export interface ResolveProposalResult {
  proposal: BoundaryProposal;
  materialized?: { kind: ProposalMaterialization["kind"]; entityId: string };
}

/** Effects the memory engine cannot perform itself; wired up by `HelmCore`. */
export interface ProposalHooks {
  createAllowance(
    spec: Extract<ProposalMaterialization, { kind: "allowance" }>["allowance"],
    grantedBy: string,
  ): Allowance;
  addPolicyRule(roleId: AgentId, rule: PolicyRule): void;
  upsertRoutingRule(rule: Omit<EventRoutingRule, "id">): { id: string };
}

export interface ReadOnlyQueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  truncated: boolean;
}

export interface MemoryEngineOptions {
  /** Weights for hybrid ranking; normalized scores in [0,1] are combined linearly. */
  weights?: { fts: number; vector: number; recency: number };
  /** Recency half-life in days. */
  recencyHalfLifeDays?: number;
  /** Vector-only candidates below this cosine similarity are ignored. */
  minVectorSimilarity?: number;
}

/* -------------------------------------------------------------------------- */
/* Rows                                                                       */
/* -------------------------------------------------------------------------- */

interface EpisodeRow {
  id: string;
  kind: string;
  role_id: string | null;
  task_id: string | null;
  thread_id: string | null;
  project_id: string | null;
  actor: string;
  content: string;
  metadata_json: string;
  occurred_at: string;
  created_at: string;
}

interface FactRow {
  id: string;
  entity: string;
  predicate: string;
  object: string;
  fact_type: string;
  scope_role_id: string | null;
  scope_project_id: string | null;
  confidence: number;
  provenance_json: string;
  valid_from: string;
  valid_until: string | null;
  ingested_at: string;
  superseded_by: string | null;
}

interface BlockRow {
  id: string;
  scope: string;
  scope_id: string;
  label: string;
  content: string;
  version: number;
  updated_by: string;
  updated_at: string;
}

interface ProposalRow {
  id: string;
  title: string;
  rationale: string;
  proposed_rule: string;
  evidence_json: string;
  status: string;
  materialize_json: string | null;
  materialized_entity_id: string | null;
  proposed_by: string;
  created_at: string;
  resolved_at: string | null;
  resolved_by: string | null;
}

/** Lowercased query words (2+ chars) used to locate a snippet. */
function searchTerms(query: string): string[] {
  return [...new Set((query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length >= 2))];
}

/** ~240-char excerpt around the earliest occurrence of any term (start of text if none). */
function excerpt(content: string, terms: string[], radius = 120): string {
  const lower = content.toLowerCase();
  let at = -1;
  for (const t of terms) {
    const i = lower.indexOf(t);
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  if (at < 0) return content.slice(0, radius * 2).replace(/\s+/g, " ").trim();
  const start = Math.max(0, at - radius);
  const end = Math.min(content.length, at + radius);
  return `${start > 0 ? "…" : ""}${content.slice(start, end).replace(/\s+/g, " ").trim()}${end < content.length ? "…" : ""}`;
}

const episodeFromRow = (r: EpisodeRow): MemoryEpisode =>
  compact({
    id: r.id,
    kind: r.kind,
    roleId: opt(r.role_id),
    taskId: opt(r.task_id),
    threadId: opt(r.thread_id),
    projectId: opt(r.project_id) as ProjectId | undefined,
    actor: r.actor,
    content: r.content,
    metadata: parseJson<Record<string, unknown>>(r.metadata_json, {}),
    occurredAt: r.occurred_at,
    createdAt: r.created_at,
  });

export const factFromRow = (r: FactRow): MemoryFact =>
  compact({
    id: r.id as MemoryFact["id"],
    entity: r.entity,
    predicate: r.predicate,
    object: r.object,
    factType: r.fact_type as MemoryFactType,
    scopeRoleId: opt(r.scope_role_id) as AgentId | undefined,
    scopeProjectId: opt(r.scope_project_id) as ProjectId | undefined,
    confidence: r.confidence,
    provenanceMessageIds: parseJson<MessageId[]>(r.provenance_json, []),
    validFrom: r.valid_from,
    validUntil: opt(r.valid_until),
    ingestedAt: r.ingested_at,
    supersededBy: opt(r.superseded_by) as MemoryFact["id"] | undefined,
  });

const blockFromRow = (r: BlockRow): WorkingMemoryBlock => ({
  id: r.id as BlockId,
  scope: r.scope as MemoryScope,
  scopeId: r.scope_id,
  label: r.label,
  content: r.content,
  version: r.version,
  updatedBy: r.updated_by,
  updatedAt: r.updated_at,
});

const proposalFromRow = (r: ProposalRow): BoundaryProposal =>
  compact({
    id: r.id as ProposalId,
    title: r.title,
    rationale: r.rationale,
    proposedRule: r.proposed_rule,
    evidenceMessageIds: parseJson<MessageId[]>(r.evidence_json, []),
    status: r.status as BoundaryProposalStatus,
    createdAt: r.created_at,
    resolvedAt: opt(r.resolved_at),
  });

/* -------------------------------------------------------------------------- */
/* Read-only SQL guard                                                        */
/* -------------------------------------------------------------------------- */

/** Tables / views an agent may read through `queryReadOnlySql`. */
export const READ_ONLY_SQL_ALLOWLIST: ReadonlySet<string> = new Set([
  "v_tasks",
  "v_current_facts",
  "v_episodes",
  "v_runs",
  "v_decisions",
  "tasks",
  "task_breadcrumbs",
  "task_messages",
  "threads",
  "thread_messages",
  "agent_roles",
  "agent_runs",
  "decisions",
  "memory_episodes",
  "memory_episodes_fts",
  "memory_facts",
  "memory_facts_fts",
  "working_memory_blocks",
  "boundary_proposals",
  "projects",
  "v_projects",
  "event_inbox",
  "event_routing_rules",
]);

const FORBIDDEN_SQL =
  /\b(insert|update|delete|drop|alter|create|replace|attach|detach|pragma|vacuum|reindex|analyze|begin|commit|rollback|savepoint|release|transaction|load_extension|readfile|writefile|edit|fts3_tokenizer)\b/i;

/** Validate a single SELECT/WITH statement over allowlisted relations. Returns the normalized SQL. */
export function validateReadOnlySql(sql: string, allowlist: ReadonlySet<string> = READ_ONLY_SQL_ALLOWLIST): string {
  // Strip comments, then string literals (so keywords inside strings don't trip checks).
  const noComments = sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").trim();
  const stmt = noComments.replace(/;\s*$/, "");
  const scrubbed = stmt.replace(/'(?:[^']|'')*'/g, "''");
  if (scrubbed.includes(";")) throw badRequest("only a single statement is allowed");
  if (!/^(select|with)\b/i.test(scrubbed)) throw badRequest("only SELECT / WITH queries are allowed");
  if (FORBIDDEN_SQL.test(scrubbed)) throw badRequest("query contains a forbidden keyword");
  if (/["`[]/.test(scrubbed)) throw badRequest("quoted identifiers are not allowed");

  const cteNames = new Set<string>();
  for (const m of scrubbed.matchAll(/(?:\bwith|,)\s+(?:recursive\s+)?([a-z_][a-z0-9_]*)\s*(?:\([^)]*\))?\s+as\s*\(/gi)) {
    cteNames.add((m[1] as string).toLowerCase());
  }
  for (const m of scrubbed.matchAll(/\b(?:from|join)\s+([a-z_][a-z0-9_.]*)/gi)) {
    const name = (m[1] as string).toLowerCase();
    if (name.includes(".")) throw badRequest(`schema-qualified names are not allowed: ${name}`);
    if (!allowlist.has(name) && !cteNames.has(name)) throw badRequest(`relation not readable: ${name}`);
  }
  // Comma joins: FROM a, b
  for (const m of scrubbed.matchAll(/\bfrom\s+[a-z_][a-z0-9_]*(?:\s+(?:as\s+)?[a-z_][a-z0-9_]*)?((?:\s*,\s*[a-z_][a-z0-9_]*(?:\s+(?:as\s+)?[a-z_][a-z0-9_]*)?)+)/gi)) {
    for (const part of (m[1] as string).split(",")) {
      const name = part.trim().split(/\s+/)[0]?.toLowerCase();
      if (name && !allowlist.has(name) && !cteNames.has(name)) throw badRequest(`relation not readable: ${name}`);
    }
  }
  return stmt;
}

/* -------------------------------------------------------------------------- */
/* Engine                                                                     */
/* -------------------------------------------------------------------------- */

const DAY_MS = 86_400_000;

type MemoryStreamEvent = Extract<HelmStreamEvent, { type: `memory.${string}` | "allowance.changed" }>;

export class MemoryEngine {
  private hooks?: ProposalHooks;
  private readonly weights: { fts: number; vector: number; recency: number };
  private readonly halfLifeDays: number;
  private readonly minVectorSim: number;

  constructor(
    private readonly db: HelmDatabase,
    private readonly oplog: OpLogEngine,
    private readonly clock: Clock,
    readonly embedder: Embedder,
    opts: MemoryEngineOptions = {},
    private readonly emit?: (event: MemoryStreamEvent) => void,
  ) {
    this.weights = opts.weights ?? { fts: 0.45, vector: 0.45, recency: 0.1 };
    this.halfLifeDays = opts.recencyHalfLifeDays ?? 30;
    this.minVectorSim = opts.minVectorSimilarity ?? 0.12;
  }

  /** Called by HelmCore to let approved proposals create allowances / rules. */
  setProposalHooks(hooks: ProposalHooks): void {
    this.hooks = hooks;
  }

  private now(): string {
    return this.clock().toISOString();
  }

  /* ======================================================================== */
  /* Tier 1 — episodes                                                        */
  /* ======================================================================== */

  recordEpisode(input: RecordEpisodeInput): MemoryEpisode {
    if (!input.content.trim()) throw badRequest("episode content is required");
    const id = newId("memory");
    const now = this.now();
    const projectId =
      input.projectId ??
      (input.taskId
        ? this.db.get<{ project_id: string | null }>("SELECT project_id FROM tasks WHERE id = ?", input.taskId)?.project_id
        : undefined) ??
      null;
    this.oplog.commit("memory_episodes", id, "append", {
      id,
      kind: input.kind ?? "note",
      role_id: input.roleId ?? null,
      task_id: input.taskId ?? null,
      thread_id: input.threadId ?? null,
      project_id: projectId,
      actor: input.actor ?? "",
      content: input.content,
      metadata_json: toJson(input.metadata ?? {}),
      occurred_at: input.occurredAt ?? now,
      created_at: now,
    });
    return this.getEpisode(id) as MemoryEpisode;
  }

  getEpisode(id: string): MemoryEpisode | undefined {
    const r = this.db.get<EpisodeRow>("SELECT * FROM memory_episodes WHERE id = ?", id);
    return r ? episodeFromRow(r) : undefined;
  }

  /** Chronological episodes (oldest first) filtered by task / role / thread / time window. */
  getTimeline(
    opts: { taskId?: string; roleId?: string; threadId?: string; since?: string; until?: string; limit?: number } & ProjectScopeQuery = {},
  ): MemoryEpisode[] {
    const where: string[] = [];
    const params: SqlParam[] = [];
    const scope = projectScopeSql("project_id", opts);
    if (scope.sql) (where.push(scope.sql), params.push(...scope.params));
    if (opts.taskId) (where.push("task_id = ?"), params.push(opts.taskId));
    if (opts.roleId) (where.push("role_id = ?"), params.push(opts.roleId));
    if (opts.threadId) (where.push("thread_id = ?"), params.push(opts.threadId));
    if (opts.since) (where.push("occurred_at >= ?"), params.push(opts.since));
    if (opts.until) (where.push("occurred_at < ?"), params.push(opts.until));
    const sql = `SELECT * FROM memory_episodes ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY occurred_at ASC, id ASC LIMIT ?`;
    return this.db.all<EpisodeRow>(sql, ...params, opts.limit ?? 200).map(episodeFromRow);
  }

  /**
   * `memory.episodes.list`: browse episodes newest first, optionally by
   * `kind`. With `query`, matches FTS5 over content (falling back to LIKE
   * when the FTS query cannot run) or LIKE over the metadata (title / path),
   * ranked by BM25 relevance, then recency. Content is cut to a preview of
   * `maxContentChars` so multi-hundred-KB living guides stay cheap to list.
   */
  listEpisodes(input: ListEpisodesInput = {}): { episodes: MemoryEpisode[]; total: number } {
    const limit = Math.max(1, Math.min(input.limit ?? 50, 500));
    const maxChars = Math.max(0, input.maxContentChars ?? 4000);
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (input.kind) (where.push("e.kind = ?"), params.push(input.kind));
    const query = input.query?.trim();
    let rankJoin = "";
    let order = "e.occurred_at DESC, e.id DESC";
    if (query) {
      const like = `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const match = ftsQuery(query);
      let ftsOk = false;
      if (match) {
        try {
          this.db.get("SELECT rowid FROM memory_episodes_fts WHERE memory_episodes_fts MATCH ? LIMIT 1", match);
          ftsOk = true;
        } catch {
          ftsOk = false;
        }
      }
      if (ftsOk && match) {
        rankJoin = `LEFT JOIN (SELECT rowid AS rid, bm25(memory_episodes_fts) AS rank FROM memory_episodes_fts WHERE memory_episodes_fts MATCH ?) m ON m.rid = e.rowid`;
        where.push("(m.rid IS NOT NULL OR e.metadata_json LIKE ? ESCAPE '\\')");
        params.unshift(match);
        params.push(like);
        order = "m.rank IS NULL, m.rank ASC, e.occurred_at DESC, e.id DESC";
      } else {
        where.push("(e.content LIKE ? ESCAPE '\\' OR e.metadata_json LIKE ? ESCAPE '\\')");
        params.push(like, like);
      }
    }
    const filter = `FROM memory_episodes e ${rankJoin} ${where.length ? `WHERE ${where.join(" AND ")}` : ""}`;
    const total = this.db.get<{ n: number }>(`SELECT COUNT(*) AS n ${filter}`, ...params)?.n ?? 0;
    const rows = this.db.all<EpisodeRow & { content_length: number }>(
      `SELECT e.id, e.kind, e.role_id, e.task_id, e.thread_id, e.actor, e.metadata_json, e.occurred_at, e.created_at,
        length(e.content) AS content_length, ${query ? "e.content" : "substr(e.content, 1, ?)"} AS content
       ${filter} ORDER BY ${order} LIMIT ?`,
      ...(query ? [] : [maxChars]),
      ...params,
      limit,
    );
    const terms = query ? searchTerms(query) : [];
    return {
      total,
      episodes: rows.map((r) => {
        const full = episodeFromRow(r);
        const snippet = terms.length ? excerpt(r.content, terms) : undefined;
        return compact({
          ...full,
          content: r.content.slice(0, maxChars),
          contentLength: r.content_length,
          truncated: r.content_length > maxChars,
          snippet,
        });
      }),
    };
  }

  /** Hybrid FTS5 (BM25) + vector cosine + recency search over episodes. */
  async searchEpisodes(
    query: string,
    opts: { limit?: number; roleId?: string; taskId?: string; since?: string } & ProjectScopeQuery = {},
  ): Promise<EpisodeSearchHit[]> {
    const where: string[] = [];
    const params: SqlParam[] = [];
    const scope = projectScopeSql("project_id", opts);
    if (scope.sql) (where.push(scope.sql), params.push(...scope.params));
    if (opts.roleId) (where.push("role_id = ?"), params.push(opts.roleId));
    if (opts.taskId) (where.push("task_id = ?"), params.push(opts.taskId));
    if (opts.since) (where.push("occurred_at >= ?"), params.push(opts.since));
    const rows = this.db.all<EpisodeRow>(
      `SELECT * FROM memory_episodes ${where.length ? `WHERE ${where.join(" AND ")}` : ""}`,
      ...params,
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    const fts = this.ftsScores(
      "SELECT e.id AS id, bm25(memory_episodes_fts) AS rank FROM memory_episodes_fts JOIN memory_episodes e ON e.rowid = memory_episodes_fts.rowid WHERE memory_episodes_fts MATCH ? ORDER BY rank LIMIT 500",
      query,
    );
    const ranked = await this.rank(
      "episode",
      query,
      rows.map((r) => ({ id: r.id, text: `${r.actor} ${r.content}`, time: r.occurred_at, weight: 1 })),
      fts,
    );
    return ranked.slice(0, opts.limit ?? 20).map((h) => ({
      episode: episodeFromRow(byId.get(h.id) as EpisodeRow),
      score: h.score,
      matchedBy: h.matchedBy === "graph" ? "hybrid" : h.matchedBy,
    }));
  }

  /**
   * `memory.search`: hybrid search over facts current at `asOf` (default now).
   * FTS5 BM25 + vector cosine + recency, plus graph expansion from entities
   * named in the query.
   */
  async searchMemory(input: {
    query: string;
    scopeRoleId?: AgentId;
    asOf?: string;
    limit?: number;
  } & ProjectScopeQuery): Promise<{ hits: MemorySearchHit[] }> {
    const scope: ProjectScopeQuery = {
      projectId: input.projectId,
      includeGlobal: input.includeGlobal,
      includeAllProjects: input.includeAllProjects,
    };
    const facts = this.getCurrentFacts({ scopeRoleId: input.scopeRoleId, asOf: input.asOf, ...scope });
    const byId = new Map(facts.map((f) => [f.id as string, f]));
    const ftsAll = this.ftsScores(
      "SELECT f.id AS id, bm25(memory_facts_fts) AS rank FROM memory_facts_fts JOIN memory_facts f ON f.rowid = memory_facts_fts.rowid WHERE memory_facts_fts MATCH ? ORDER BY rank LIMIT 500",
      input.query,
    );
    const fts = new Map([...ftsAll].filter(([id]) => byId.has(id)));

    // Graph boost: facts adjacent to entities mentioned in the query.
    const graph = new Map<string, number>();
    const qTokens = new Set(tokenize(input.query));
    const entities = new Set(facts.map((f) => f.entity));
    for (const entity of entities) {
      const eTokens = tokenize(entity);
      if (eTokens.length === 0 || !eTokens.every((t) => qTokens.has(t))) continue;
      const hood = this.getNeighborhood(entity, { depth: 1, scopeRoleId: input.scopeRoleId, asOf: input.asOf, ...scope });
      for (const edge of hood.edges) {
        if (byId.has(edge.id)) graph.set(edge.id, Math.max(graph.get(edge.id) ?? 0, edge.entity === entity ? 1 : 0.6));
      }
    }

    const ranked = await this.rank(
      "fact",
      input.query,
      facts.map((f) => ({
        id: f.id,
        text: `${f.entity} ${f.predicate.replace(/_/g, " ")} ${f.object}`,
        time: f.validFrom,
        weight: 0.5 + 0.5 * f.confidence,
      })),
      fts,
      graph,
    );
    return {
      hits: ranked.slice(0, input.limit ?? 20).map((h) => ({
        fact: byId.get(h.id) as MemoryFact,
        score: h.score,
        matchedBy: h.matchedBy,
      })),
    };
  }

  /* ======================================================================== */
  /* Tier 2 — bi-temporal facts                                               */
  /* ======================================================================== */

  /**
   * Assert a fact. Never overwrites: if a different current value exists for
   * `(entity, predicate, scopeRoleId)`, the old fact is closed
   * (`validUntil = validFrom of the new fact`, `supersededBy = new id`) and the
   * successor is inserted, preserving full history.
   */
  upsertFact(input: UpsertFactInput): UpsertFactResult {
    const result = this.db.tx(() => this.writeFact(input));
    if (result.created) this.emit?.({ type: "memory.fact.added", fact: result.fact });
    return result;
  }

  private writeFact(input: UpsertFactInput): UpsertFactResult {
    const entity = input.entity.trim();
    const predicate = input.predicate.trim();
    if (!entity || !predicate) throw badRequest("entity and predicate are required");
    const confidence = input.confidence ?? 1;
    if (confidence < 0 || confidence > 1) throw badRequest("confidence must be within [0, 1]");
    const scope = input.scopeRoleId ?? null;
    const projectScope = input.scopeProjectId ?? null;

    const now = this.now();
    const current = this.db.get<FactRow>(
      `SELECT * FROM memory_facts
       WHERE entity = ? AND predicate = ? AND scope_role_id IS ? AND scope_project_id IS ? AND superseded_by IS NULL
         AND (valid_until IS NULL OR valid_until > ?) ${input.multiValued ? "AND object = ?" : ""}
       ORDER BY valid_from DESC LIMIT 1`,
      ...([entity, predicate, scope, projectScope, now, ...(input.multiValued ? [input.object] : [])] as SqlParam[]),
    );

    if (current && current.object === input.object) {
      // Same value: merge provenance, keep the stronger confidence. No new version.
      const prov = [...new Set([...parseJson<string[]>(current.provenance_json, []), ...(input.provenanceMessageIds ?? [])])];
      const nextConfidence = Math.max(current.confidence, confidence);
      if (prov.length !== parseJson<string[]>(current.provenance_json, []).length || nextConfidence !== current.confidence) {
        this.oplog.commit("memory_facts", current.id, "patch", {
          provenance_json: toJson(prov),
          confidence: nextConfidence,
        });
      }
      return { fact: this.getFact(current.id) as MemoryFact, created: false };
    }

    const id = newId("memory");
    const validFrom = input.validFrom ?? now;
    this.oplog.commit("memory_facts", id, "upsert", {
      id,
      entity,
      predicate,
      object: input.object,
      fact_type: input.factType ?? "entity",
      scope_role_id: scope,
      scope_project_id: projectScope,
      confidence,
      provenance_json: toJson(input.provenanceMessageIds ?? []),
      valid_from: validFrom,
      valid_until: null,
      ingested_at: now,
      superseded_by: null,
    });

    let superseded: MemoryFact | undefined;
    if (current) {
      const validUntil = validFrom >= current.valid_from ? validFrom : current.valid_from;
      this.oplog.commit("memory_facts", current.id, "patch", { valid_until: validUntil, superseded_by: id });
      superseded = this.getFact(current.id);
    }
    return compact({ fact: this.getFact(id) as MemoryFact, superseded, created: true });
  }

  /** End a fact's validity without a successor (it stopped being true). */
  retractFact(id: string, at?: string): MemoryFact {
    const f = this.getFact(id);
    if (!f) throw notFound("fact", id);
    const until = at ?? this.now();
    this.oplog.commit("memory_facts", id, "patch", { valid_until: until < f.validFrom ? f.validFrom : until });
    return this.getFact(id) as MemoryFact;
  }

  getFact(id: string): MemoryFact | undefined {
    const r = this.db.get<FactRow>("SELECT * FROM memory_facts WHERE id = ?", id);
    return r ? factFromRow(r) : undefined;
  }

  /**
   * Facts true now (or at `asOf`), global plus those scoped to `scopeRoleId`.
   * Project scope: every project + Global by default; with `projectId`, that
   * project + Global (see `ProjectScopeQuery`).
   */
  getCurrentFacts(q: FactQuery = {}): MemoryFact[] {
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (q.asOf) {
      where.push("valid_from <= ?", "(valid_until IS NULL OR valid_until > ?)");
      params.push(q.asOf, q.asOf);
    } else {
      const now = this.now();
      where.push("superseded_by IS NULL", "valid_from <= ?", "(valid_until IS NULL OR valid_until > ?)");
      params.push(now, now);
    }
    if (q.entity) (where.push("entity = ?"), params.push(q.entity));
    if (q.predicate) (where.push("predicate = ?"), params.push(q.predicate));
    if (q.factType) (where.push("fact_type = ?"), params.push(q.factType));
    if (q.scopeRoleId) (where.push("(scope_role_id IS NULL OR scope_role_id = ?)"), params.push(q.scopeRoleId));
    else where.push("scope_role_id IS NULL");
    const project = projectScopeSql("scope_project_id", q);
    if (project.sql) (where.push(project.sql), params.push(...project.params));
    return this.db
      .all<FactRow>(`SELECT * FROM memory_facts WHERE ${where.join(" AND ")} ORDER BY entity, predicate, valid_from`, ...params)
      .map(factFromRow);
  }

  /**
   * `memory.facts.list`: facts (most recently learned first) plus distinct
   * entity counts, optionally for one entity and/or only those true now.
   * All scopes are included: this is the owner's view of the graph.
   */
  listFacts(input: ListFactsInput = {}): { facts: MemoryFact[]; entities: { entity: string; count: number }[]; total: number } {
    const limit = Math.max(1, Math.min(input.limit ?? 100, 500));
    const base: string[] = [];
    const baseParams: SqlParam[] = [];
    if (input.onlyCurrent ?? true) {
      const now = this.now();
      base.push("superseded_by IS NULL", "valid_from <= ?", "(valid_until IS NULL OR valid_until > ?)");
      baseParams.push(now, now);
    }
    const entityWhere = [...base];
    const entityParams = [...baseParams];
    if (input.entity) (entityWhere.push("entity = ?"), entityParams.push(input.entity));
    const clause = (w: string[]) => (w.length ? `WHERE ${w.join(" AND ")}` : "");
    const total = this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM memory_facts ${clause(entityWhere)}`, ...entityParams)?.n ?? 0;
    const facts = this.db
      .all<FactRow>(
        `SELECT * FROM memory_facts ${clause(entityWhere)} ORDER BY ingested_at DESC, valid_from DESC, id DESC LIMIT ?`,
        ...entityParams,
        limit,
      )
      .map(factFromRow);
    const entities = this.db.all<{ entity: string; count: number }>(
      `SELECT entity, COUNT(*) AS count FROM memory_facts ${clause(base)} GROUP BY entity ORDER BY count DESC, entity ASC LIMIT 200`,
      ...baseParams,
    );
    return { facts, entities, total };
  }

  /** `memory.facts.history`: every version ever recorded for an entity, oldest first. */
  getFactHistory(input: { entity: string; predicate?: string }): { facts: MemoryFact[] } {
    const params: SqlParam[] = [input.entity];
    let sql = "SELECT * FROM memory_facts WHERE entity = ?";
    if (input.predicate) (sql += " AND predicate = ?"), params.push(input.predicate);
    sql += " ORDER BY predicate, valid_from, ingested_at";
    return { facts: this.db.all<FactRow>(sql, ...params).map(factFromRow) };
  }

  /** Multi-hop traversal of the entity graph (subject → object and object ← subject edges). */
  getNeighborhood(
    entity: string,
    opts: { depth?: number; scopeRoleId?: AgentId; asOf?: string; maxEdges?: number } & ProjectScopeQuery = {},
  ): Neighborhood {
    const depth = Math.max(1, Math.min(opts.depth ?? 2, 5));
    const maxEdges = opts.maxEdges ?? 500;
    const facts = this.getCurrentFacts({
      scopeRoleId: opts.scopeRoleId,
      asOf: opts.asOf,
      projectId: opts.projectId,
      includeGlobal: opts.includeGlobal,
      includeAllProjects: opts.includeAllProjects,
    });
    const out = new Map<string, MemoryFact[]>();
    const inc = new Map<string, MemoryFact[]>();
    for (const f of facts) {
      (out.get(f.entity) ?? out.set(f.entity, []).get(f.entity))?.push(f);
      (inc.get(f.object) ?? inc.set(f.object, []).get(f.object))?.push(f);
    }
    const nodes = new Set<string>([entity]);
    const edges = new Map<string, MemoryFact>();
    let frontier = [entity];
    for (let d = 0; d < depth && frontier.length && edges.size < maxEdges; d++) {
      const next: string[] = [];
      for (const node of frontier) {
        for (const f of [...(out.get(node) ?? []), ...(inc.get(node) ?? [])]) {
          if (edges.size >= maxEdges) break;
          edges.set(f.id, f);
          for (const n of [f.entity, f.object]) {
            // Only expand through values that are themselves entities in the graph.
            if (!nodes.has(n) && (out.has(n) || inc.has(n))) {
              nodes.add(n);
              if (out.has(n)) next.push(n);
            }
          }
        }
      }
      frontier = next;
    }
    return { root: entity, nodes: [...nodes], edges: [...edges.values()] };
  }

  /** The current `source_of_record` fact for a topic (case-insensitive), highest confidence first. */
  getSourceOfRecord(topic: string, scopeRoleId?: AgentId): MemoryFact | undefined {
    const t = topic.trim().toLowerCase();
    return this.getCurrentFacts({ factType: "source_of_record", scopeRoleId })
      .filter((f) => f.entity.toLowerCase() === t || f.predicate.toLowerCase() === t)
      .sort((a, b) => b.confidence - a.confidence || (a.validFrom < b.validFrom ? 1 : -1))[0];
  }

  /* ======================================================================== */
  /* Tier 3 — working memory blocks                                          */
  /* ======================================================================== */

  /** Return the block for `(scope, scopeId, label)`, creating it empty if missing. */
  ensureWorkingBlock(input: {
    scope: MemoryScope;
    scopeId: string;
    label: string;
    content?: string;
    updatedBy?: string;
  }): WorkingMemoryBlock {
    const scopeId = input.scope === "global" ? "global" : input.scopeId;
    const { block, created } = this.db.tx(() => {
      const existing = this.getWorkingBlock({ scope: input.scope, scopeId, label: input.label });
      if (existing) return { block: existing, created: false };
      const id = newId("block");
      this.oplog.commit("working_memory_blocks", id, "upsert", {
        id,
        scope: input.scope,
        scope_id: scopeId,
        label: input.label,
        content: input.content ?? "",
        version: 0,
        updated_by: input.updatedBy ?? "system",
        updated_at: this.now(),
      });
      return { block: this.getWorkingBlock(id) as WorkingMemoryBlock, created: true };
    });
    if (created) this.emit?.({ type: "memory.block.updated", block });
    return block;
  }

  getWorkingBlock(key: string | { scope: MemoryScope; scopeId: string; label: string }): WorkingMemoryBlock | undefined {
    const r =
      typeof key === "string"
        ? this.db.get<BlockRow>("SELECT * FROM working_memory_blocks WHERE id = ?", key)
        : this.db.get<BlockRow>(
            "SELECT * FROM working_memory_blocks WHERE scope = ? AND scope_id = ? AND label = ? ORDER BY id LIMIT 1",
            key.scope,
            key.scope === "global" ? "global" : key.scopeId,
            key.label,
          );
    return r ? blockFromRow(r) : undefined;
  }

  /**
   * List blocks. Project scope: every block by default; with `projectId`, that
   * project's blocks plus the non-project (Global / role / task) ones — or only
   * the project's when `includeGlobal === false`.
   */
  listWorkingBlocks(q: { scope?: MemoryScope; scopeId?: string } & ProjectScopeQuery = {}): { blocks: WorkingMemoryBlock[] } {
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (q.scope) (where.push("scope = ?"), params.push(q.scope));
    if (q.scopeId) (where.push("scope_id = ?"), params.push(q.scopeId));
    if (q.projectId && !q.includeAllProjects) {
      if (q.includeGlobal === false) (where.push("scope = 'project' AND scope_id = ?"), params.push(q.projectId));
      else (where.push("(scope <> 'project' OR scope_id = ?)"), params.push(q.projectId));
    }
    const rows = this.db.all<BlockRow>(
      `SELECT * FROM working_memory_blocks ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY scope, scope_id, label`,
      ...params,
    );
    return { blocks: rows.map(blockFromRow) };
  }

  /**
   * Global + project + role + task blocks — what gets pinned into an agent's
   * context. The project defaults to the task's project.
   */
  getContextBlocks(opts: { roleId?: string; taskId?: string; projectId?: string } = {}): WorkingMemoryBlock[] {
    const scopes: [MemoryScope, string][] = [["global", "global"]];
    const projectId =
      opts.projectId ??
      (opts.taskId
        ? this.db.get<{ project_id: string | null }>("SELECT project_id FROM tasks WHERE id = ?", opts.taskId)?.project_id ?? undefined
        : undefined);
    if (projectId) scopes.push(["project", projectId]);
    if (opts.roleId) scopes.push(["role", opts.roleId]);
    if (opts.taskId) scopes.push(["task", opts.taskId]);
    return scopes.flatMap(([scope, scopeId]) => this.listWorkingBlocks({ scope, scopeId }).blocks);
  }

  /**
   * `memory.blocks.create`: a new block scoped to Global or a project. Returns
   * the existing block (`created: false`) when the label is already used in
   * that scope.
   */
  createWorkingBlock(input: { label: string; content?: string; projectId?: string; updatedBy?: string }): {
    block: WorkingMemoryBlock;
    created: boolean;
  } {
    const label = input.label.trim();
    if (!label) throw badRequest("label is required");
    if (input.projectId && !this.db.get("SELECT 1 FROM projects WHERE id = ? AND deleted_at IS NULL", input.projectId)) {
      throw notFound("project", input.projectId);
    }
    const scope: MemoryScope = input.projectId ? "project" : "global";
    const scopeId = input.projectId ?? "global";
    const existing = this.getWorkingBlock({ scope, scopeId, label });
    if (existing) return { block: existing, created: false };
    return {
      block: this.ensureWorkingBlock({ scope, scopeId, label, content: input.content ?? "", updatedBy: input.updatedBy }),
      created: true,
    };
  }

  /** `memory.blocks.update`: optimistic concurrency — fails with `conflict` on version mismatch. */
  updateWorkingBlock(input: { id: string; content: string; expectedVersion: number; updatedBy?: string }): {
    block: WorkingMemoryBlock;
  } {
    const result = this.db.tx(() => {
      const current = this.getWorkingBlock(input.id);
      if (!current) throw notFound("block", input.id);
      if (current.version !== input.expectedVersion) {
        throw conflict(`block version mismatch: expected ${input.expectedVersion}, current ${current.version}`, {
          currentVersion: current.version,
        });
      }
      this.oplog.commit("working_memory_blocks", input.id, "patch", {
        content: input.content,
        version: current.version + 1,
        updated_by: input.updatedBy ?? "system",
        updated_at: this.now(),
      });
      return { block: this.getWorkingBlock(input.id) as WorkingMemoryBlock };
    });
    this.emit?.({ type: "memory.block.updated", block: result.block });
    return result;
  }

  /**
   * Guarded read-only SQL for agents: one SELECT/WITH statement, allowlisted
   * relations only, executed with `PRAGMA query_only` and a row cap.
   */
  queryReadOnlySql(sql: string, params: SqlParam[] = [], opts: { maxRows?: number } = {}): ReadOnlyQueryResult {
    const stmt = validateReadOnlySql(sql);
    const maxRows = Math.max(1, Math.min(opts.maxRows ?? 200, 5000));
    this.db.exec("PRAGMA query_only = ON");
    try {
      const q = this.db.raw.query(`SELECT * FROM (${stmt}) LIMIT ${maxRows + 1}`);
      const rows = q.all(...params) as Record<string, unknown>[];
      return { columns: q.columnNames, rows: rows.slice(0, maxRows), truncated: rows.length > maxRows };
    } catch (e) {
      if (e instanceof HelmError) throw e;
      throw badRequest(`query failed: ${(e as Error).message}`);
    } finally {
      this.db.exec("PRAGMA query_only = OFF");
    }
  }

  /* ======================================================================== */
  /* Boundary proposals                                                       */
  /* ======================================================================== */

  createBoundaryProposal(input: CreateProposalInput): BoundaryProposal {
    if (!input.title.trim() || !input.proposedRule.trim()) throw badRequest("title and proposedRule are required");
    const id = newId("proposal");
    this.oplog.commit("boundary_proposals", id, "upsert", {
      id,
      title: input.title.trim(),
      rationale: input.rationale ?? "",
      proposed_rule: input.proposedRule,
      evidence_json: toJson(input.evidenceMessageIds ?? []),
      status: "pending",
      materialize_json: input.materialize ? toJson(input.materialize) : null,
      materialized_entity_id: null,
      proposed_by: input.proposedBy ?? "",
      created_at: this.now(),
      resolved_at: null,
      resolved_by: null,
    });
    const proposal = this.getBoundaryProposal(id) as BoundaryProposal;
    this.emit?.({ type: "memory.proposal.created", proposal });
    return proposal;
  }

  getBoundaryProposal(id: string): BoundaryProposal | undefined {
    const r = this.db.get<ProposalRow>("SELECT * FROM boundary_proposals WHERE id = ?", id);
    return r ? proposalFromRow(r) : undefined;
  }

  listBoundaryProposals(q: { status?: BoundaryProposalStatus; limit?: number; cursor?: string } = {}): {
    items: BoundaryProposal[];
    nextCursor?: string;
  } {
    const limit = q.limit ?? 50;
    const offset = decodeCursor(q.cursor);
    const rows = q.status
      ? this.db.all<ProposalRow>(
          "SELECT * FROM boundary_proposals WHERE status = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?",
          q.status,
          limit + 1,
          offset,
        )
      : this.db.all<ProposalRow>(
          "SELECT * FROM boundary_proposals ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?",
          limit + 1,
          offset,
        );
    return pageResult(rows.map(proposalFromRow), limit, offset);
  }

  /** Approve (materializing its effect atomically) or reject a pending proposal. */
  resolveBoundaryProposal(input: { id: string; approve: boolean; resolvedBy?: string }): ResolveProposalResult {
    let addedFact: MemoryFact | undefined;
    let addedAllowance: Allowance | undefined;
    const result = this.db.tx(() => {
      const row = this.db.get<ProposalRow>("SELECT * FROM boundary_proposals WHERE id = ?", input.id);
      if (!row) throw notFound("proposal", input.id);
      if (row.status !== "pending") throw conflict(`proposal already ${row.status}`);
      const resolvedBy = input.resolvedBy ?? "owner";
      let materialized: ResolveProposalResult["materialized"];

      if (input.approve) {
        const spec = parseJson<ProposalMaterialization | null>(row.materialize_json, null);
        const effect = this.materialize(spec, row, resolvedBy);
        materialized = effect.materialized;
        addedFact = effect.addedFact;
        addedAllowance = effect.addedAllowance;
      }
      this.oplog.commit("boundary_proposals", row.id, "patch", {
        status: input.approve ? "approved" : "rejected",
        resolved_at: this.now(),
        resolved_by: resolvedBy,
        materialized_entity_id: materialized?.entityId ?? null,
      });
      return compact({ proposal: this.getBoundaryProposal(row.id) as BoundaryProposal, materialized });
    });
    if (addedFact) this.emit?.({ type: "memory.fact.added", fact: addedFact });
    if (addedAllowance) this.emit?.({ type: "allowance.changed", allowance: addedAllowance });
    return result;
  }

  private materialize(
    spec: ProposalMaterialization | null,
    row: ProposalRow,
    resolvedBy: string,
  ): { materialized: NonNullable<ResolveProposalResult["materialized"]>; addedFact?: MemoryFact; addedAllowance?: Allowance } {
    const needHooks = (): ProposalHooks => {
      if (!this.hooks) throw new HelmError("internal", "proposal hooks not configured");
      return this.hooks;
    };
    if (!spec) {
      const { fact, created } = this.writeFact({
        entity: "boundary",
        predicate: row.title,
        object: row.proposed_rule,
        factType: "rule",
        provenanceMessageIds: parseJson<MessageId[]>(row.evidence_json, []),
      });
      return { materialized: { kind: "fact", entityId: fact.id }, addedFact: created ? fact : undefined };
    }
    switch (spec.kind) {
      case "allowance": {
        const a = needHooks().createAllowance(
          { ...spec.allowance, note: spec.allowance.note ?? `boundary proposal ${row.id}: ${row.title}` },
          resolvedBy,
        );
        return { materialized: { kind: "allowance", entityId: a.id }, addedAllowance: a };
      }
      case "policy_rule":
        needHooks().addPolicyRule(spec.roleId, spec.rule);
        return { materialized: { kind: "policy_rule", entityId: spec.roleId } };
      case "routing_rule": {
        const r = needHooks().upsertRoutingRule(spec.rule);
        return { materialized: { kind: "routing_rule", entityId: r.id } };
      }
      case "fact": {
        const { fact, created } = this.writeFact({
          ...spec.fact,
          factType: spec.fact.factType ?? "rule",
          provenanceMessageIds: parseJson<MessageId[]>(row.evidence_json, []),
        });
        return { materialized: { kind: "fact", entityId: fact.id }, addedFact: created ? fact : undefined };
      }
    }
  }

  /* ======================================================================== */
  /* Ranking internals                                                        */
  /* ======================================================================== */

  private ftsScores(sql: string, query: string): Map<string, number> {
    const match = ftsQuery(query);
    const scores = new Map<string, number>();
    if (!match) return scores;
    let rows: { id: string; rank: number }[];
    try {
      rows = this.db.all<{ id: string; rank: number }>(sql, match);
    } catch {
      return scores;
    }
    // bm25() is lower-is-better (negative); flip and normalize to [0,1].
    let best = 0;
    for (const r of rows) best = Math.max(best, -r.rank);
    for (const r of rows) scores.set(r.id, best > 0 ? -r.rank / best : 1);
    return scores;
  }

  private async rank(
    kind: "episode" | "fact",
    query: string,
    candidates: { id: string; text: string; time: string; weight: number }[],
    fts: Map<string, number>,
    graph: Map<string, number> = new Map(),
  ): Promise<{ id: string; score: number; matchedBy: MemorySearchHit["matchedBy"] }[]> {
    if (candidates.length === 0) return [];
    const vectors = await this.ensureEmbeddings(kind, candidates);
    const [qv] = await this.embedder.embed([query]);
    const nowMs = this.clock().getTime();
    const w = this.weights;
    const out: { id: string; score: number; matchedBy: MemorySearchHit["matchedBy"] }[] = [];
    for (const c of candidates) {
      const f = fts.get(c.id) ?? 0;
      const v = qv && vectors.get(c.id) ? cosineSimilarity(qv, vectors.get(c.id) as Float32Array) : 0;
      const vec = v >= this.minVectorSim ? v : 0;
      const g = graph.get(c.id) ?? 0;
      if (f === 0 && vec === 0 && g === 0) continue;
      const ageDays = Math.max(0, (nowMs - Date.parse(c.time)) / DAY_MS);
      const recency = Math.pow(0.5, ageDays / this.halfLifeDays);
      const score = (w.fts * f + w.vector * vec + w.recency * recency + 0.3 * g) * c.weight;
      const matchedBy: MemorySearchHit["matchedBy"] =
        f > 0 && vec > 0 ? "hybrid" : f > 0 ? (g > 0 ? "hybrid" : "fts") : vec > 0 ? (g > 0 ? "hybrid" : "vector") : "graph";
      out.push({ id: c.id, score: Math.round(score * 1e6) / 1e6, matchedBy });
    }
    return out.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
  }

  /** Load cached vectors; embed (in one batch) any candidate missing or stale for this embedder. */
  private async ensureEmbeddings(
    kind: "episode" | "fact",
    candidates: { id: string; text: string }[],
  ): Promise<Map<string, Float32Array>> {
    const vectors = new Map<string, Float32Array>();
    const hashes = new Map(candidates.map((c) => [c.id, sha256Hex(c.text).slice(0, 16)]));
    const ids = candidates.map((c) => c.id);
    const cached = new Map<string, { vector: Uint8Array; text_hash: string }>();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      for (const r of this.db.all<{ entity_id: string; vector: Uint8Array; text_hash: string }>(
        `SELECT entity_id, vector, text_hash FROM memory_embeddings WHERE model = ? AND entity_id IN (${placeholders(chunk.length)})`,
        this.embedder.id,
        ...chunk,
      )) {
        cached.set(r.entity_id, r);
      }
    }
    const missing = candidates.filter((c) => cached.get(c.id)?.text_hash !== hashes.get(c.id));
    for (const c of candidates) {
      const hit = cached.get(c.id);
      if (hit && hit.text_hash === hashes.get(c.id)) vectors.set(c.id, blobToVector(hit.vector));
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
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(entity_id, model) DO UPDATE SET vector = excluded.vector, dims = excluded.dims,
               text_hash = excluded.text_hash, updated_at = excluded.updated_at`,
            m.id,
            kind,
            this.embedder.id,
            v.length,
            vectorToBlob(v),
            hashes.get(m.id) as string,
            now,
          );
        });
      });
    }
    return vectors;
  }
}
