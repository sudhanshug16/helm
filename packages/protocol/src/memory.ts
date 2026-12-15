import { z } from "zod";
import { Timestamp } from "./common";
import { AgentId, BlockId, MatterEdgeId, MatterEventId, MatterId, MemoryId, MessageId, ProjectId } from "./ids";

export const MemoryFactType = z.enum(["entity", "rule", "decision", "preference", "source_of_record"]);
export type MemoryFactType = z.infer<typeof MemoryFactType>;

/**
 * Bi-temporal fact triple.
 * - Valid time: `validFrom` / `validUntil` — when the fact was true in the world.
 * - Transaction time: `ingestedAt` / `supersededBy` — when Helm learned / replaced it.
 */
export const MemoryFact = z
  .object({
    id: MemoryId,
    entity: z.string().min(1),
    predicate: z.string().min(1),
    object: z.string(),
    factType: MemoryFactType,
    /** Unset = global; set = only visible to this role. */
    scopeRoleId: AgentId.optional(),
    /** Unset = Global knowledge; set = belongs to this project (still readable cross-project). */
    scopeProjectId: ProjectId.optional(),
    confidence: z.number().min(0).max(1),
    provenanceMessageIds: z.array(MessageId).default([]),
    validFrom: Timestamp,
    validUntil: Timestamp.optional(),
    ingestedAt: Timestamp,
    supersededBy: MemoryId.optional(),
  })
  .refine((f) => !f.validUntil || f.validUntil >= f.validFrom, {
    message: "validUntil must not precede validFrom",
    path: ["validUntil"],
  });
export type MemoryFact = z.infer<typeof MemoryFact>;

/** True if the fact is current (not superseded) and valid at `at`. */
export function isFactCurrent(fact: MemoryFact, at: Date = new Date()): boolean {
  if (fact.supersededBy) return false;
  const t = at.getTime();
  if (new Date(fact.validFrom).getTime() > t) return false;
  return !fact.validUntil || new Date(fact.validUntil).getTime() > t;
}

export const MemoryScope = z.enum(["global", "project", "role", "task"]);
export type MemoryScope = z.infer<typeof MemoryScope>;

/** Always-in-context, small, editable memory block (persona, project brief, task scratchpad). */
export const WorkingMemoryBlock = z.object({
  id: BlockId,
  scope: MemoryScope,
  /** `"global"` for global scope, else the project / role / task id. */
  scopeId: z.string().min(1),
  label: z.string().min(1),
  content: z.string(),
  /** Optimistic-concurrency version; increments on every write. */
  version: z.number().int().nonnegative(),
  updatedBy: z.string().min(1),
  updatedAt: Timestamp,
});
export type WorkingMemoryBlock = z.infer<typeof WorkingMemoryBlock>;

/**
 * Project scoping shared by memory reads. Omitting `projectId` (or setting
 * `includeAllProjects`) reads across every project plus Global, so tools are
 * never walled off from cross-project knowledge. With a `projectId`, results
 * are that project's memory plus Global (unless `includeGlobal: false`).
 */
export const MemoryProjectScope = z.object({
  projectId: ProjectId.optional(),
  includeGlobal: z.boolean().default(true),
  includeAllProjects: z.boolean().default(false),
});
export type MemoryProjectScope = z.input<typeof MemoryProjectScope>;

export const MemorySearchInput = MemoryProjectScope.extend({
  query: z.string().min(1),
  scopeRoleId: AgentId.optional(),
  asOf: Timestamp.optional(),
  limit: z.number().int().min(1).max(100).default(20),
});
export type MemorySearchInput = z.input<typeof MemorySearchInput>;

export const MemorySearchHit = z.object({
  fact: MemoryFact,
  score: z.number(),
  matchedBy: z.enum(["fts", "vector", "graph", "hybrid"]),
});
export type MemorySearchHit = z.infer<typeof MemorySearchHit>;

/**
 * Tier 1: an immutable episodic record (a message, run, imported living
 * guide, daily note, ...). List / search responses may carry a content
 * preview only: `truncated` is then true and `contentLength` is the full
 * length; fetch the whole episode with `memory.episodes.get`.
 */
export const MemoryEpisode = z.object({
  id: z.string().min(1),
  kind: z.string(),
  roleId: z.string().optional(),
  taskId: z.string().optional(),
  threadId: z.string().optional(),
  /** Unset = Global; inherited from the task when recorded for one. */
  projectId: ProjectId.optional(),
  actor: z.string(),
  content: z.string(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  /** ISO timestamp (kept as a plain string: imported history may predate strict validation). */
  occurredAt: z.string(),
  createdAt: z.string(),
  /** Full content length in characters (set when the response may be a preview). */
  contentLength: z.number().int().nonnegative().optional(),
  /** True when `content` is a preview of a longer episode. */
  truncated: z.boolean().optional(),
  /** Short excerpt around the first query match (search / filtered lists only). */
  snippet: z.string().optional(),
});
export type MemoryEpisode = z.infer<typeof MemoryEpisode>;

/** Distinct entity in the knowledge graph with its fact count. */
export const MemoryEntityCount = z.object({ entity: z.string(), count: z.number().int().nonnegative() });
export type MemoryEntityCount = z.infer<typeof MemoryEntityCount>;

/* -------------------------------------------------------------------------- */
/* Unified memory: Matters                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Where a piece of matter evidence came from. `thread_message` / `event` are written by the background
 * Memory Writer, `explicit_remember` by the `memory_remember` agent tool, `user_ui` by the Memory view,
 * `migration` by the one-time import of legacy facts / working-memory blocks.
 */
export const MatterSourceKind = z.enum(["thread_message", "event", "explicit_remember", "user_ui", "migration"]);
export type MatterSourceKind = z.infer<typeof MatterSourceKind>;

export const MatterEventDecision = z.enum(["remember", "ignore"]);
export type MatterEventDecision = z.infer<typeof MatterEventDecision>;

export const MatterAssociationState = z.enum(["confirmed", "tentative"]);
export type MatterAssociationState = z.infer<typeof MatterAssociationState>;

export const MatterAssociationOrigin = z.enum(["source_fact", "model_inference", "explicit"]);
export type MatterAssociationOrigin = z.infer<typeof MatterAssociationOrigin>;

export const MatterLinkKind = z.enum(["same_matter", "related"]);
export type MatterLinkKind = z.infer<typeof MatterLinkKind>;

/** Entity kinds a Matter can be associated with (`project`, `thread`, `task`, `role`, `person`, `connector`, ...). */
export const MatterEntityType = z.string().trim().min(1).max(40).regex(/^[a-z][a-z0-9_]*$/, "lowercase snake_case entity type");
export type MatterEntityType = z.infer<typeof MatterEntityType>;

/** Soft-ended link from a Matter to a Helm entity (ended rows are kept for history). */
export const MatterAssociation = z.object({
  id: MatterEdgeId,
  matterId: MatterId,
  entityType: MatterEntityType,
  entityId: z.string().min(1),
  state: MatterAssociationState,
  origin: MatterAssociationOrigin,
  endedAt: z.string().optional(),
  endedReason: z.string().optional(),
  createdAt: z.string(),
});
export type MatterAssociation = z.infer<typeof MatterAssociation>;

/** Retractable Matter-to-Matter link. */
export const MatterLink = z.object({
  id: MatterEdgeId,
  fromMatterId: MatterId,
  toMatterId: MatterId,
  kind: MatterLinkKind,
  justification: z.string(),
  endedAt: z.string().optional(),
  createdAt: z.string(),
});
export type MatterLink = z.infer<typeof MatterLink>;

/** One immutable piece of evidence on a Matter's timeline (with how it was linked). */
export const MatterEvent = z.object({
  id: MatterEventId,
  sourceKind: MatterSourceKind,
  sourceKey: z.string(),
  body: z.string(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  occurredAt: z.string(),
  decision: MatterEventDecision,
  createdAt: z.string(),
  /** How this event joined the Matter (`create` for the first one). */
  action: z.enum(["create", "append"]).optional(),
  role: z.enum(["primary", "related"]).optional(),
  justification: z.string().optional(),
  /** Full body length when `body` was cut. */
  bodyLength: z.number().int().nonnegative().optional(),
  truncated: z.boolean().optional(),
});
export type MatterEvent = z.infer<typeof MatterEvent>;

/** A remembered thing: a concise title, a one-line summary and its active associations. */
export const Matter = z.object({
  id: MatterId,
  title: z.string(),
  summary: z.string(),
  firstOccurredAt: z.string(),
  lastOccurredAt: z.string(),
  /** Optimistic-concurrency version; bumps on every change (title / summary / append / archive). */
  lockVersion: z.number().int().nonnegative(),
  /** Bumps when searchable text changes (title, summary, new evidence). */
  searchRevision: z.number().int().nonnegative(),
  archivedAt: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Active (not ended) associations. */
  associations: z.array(MatterAssociation).default([]),
  eventCount: z.number().int().nonnegative().default(0),
});
export type Matter = z.infer<typeof Matter>;

/** A Matter with (a window of) its evidence timeline and active links. */
export const MatterDetail = Matter.extend({
  events: z.array(MatterEvent).default([]),
  /** Events left out of `events` (search results keep the first 2 + last 10). */
  omittedEvents: z.number().int().nonnegative().optional(),
  links: z.array(MatterLink).default([]),
  /** Search relevance (search results only). */
  score: z.number().optional(),
});
export type MatterDetail = z.infer<typeof MatterDetail>;

/** Association input for explicit writes. */
export const MatterAssociationInput = z.object({
  entityType: MatterEntityType,
  entityId: z.string().trim().min(1).max(200),
  state: MatterAssociationState.default("confirmed"),
});
export type MatterAssociationInput = z.input<typeof MatterAssociationInput>;

export const MatterSearchInput = z.object({
  query: z.string().trim().max(500).optional(),
  entityType: MatterEntityType.optional(),
  entityId: z.string().trim().min(1).optional(),
  projectId: ProjectId.optional(),
  includeArchived: z.boolean().default(false),
  limit: z.number().int().min(1).max(50).default(10),
});
export type MatterSearchInput = z.input<typeof MatterSearchInput>;

/** Search results keep the first N and last M events of each Matter, each body capped. */
export const MATTER_SEARCH_HEAD_EVENTS = 2;
export const MATTER_SEARCH_TAIL_EVENTS = 10;
export const MATTER_SEARCH_EVENT_CHARS = 600;
/** Recent Matter summaries injected into every agent's volatile context. */
export const RECENT_MATTERS_IN_CONTEXT = 20;
