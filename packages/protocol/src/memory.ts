import { z } from "zod";
import { Timestamp } from "./common";
import { AgentId, BlockId, MemoryId, MessageId, ProjectId, ProposalId } from "./ids";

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

export const BoundaryProposalStatus = z.enum(["pending", "approved", "rejected"]);
export type BoundaryProposalStatus = z.infer<typeof BoundaryProposalStatus>;

/** Agent-proposed rule/boundary learned from interactions; owner approves before it binds. */
export const BoundaryProposal = z.object({
  id: ProposalId,
  title: z.string().min(1),
  rationale: z.string(),
  proposedRule: z.string().min(1),
  evidenceMessageIds: z.array(MessageId).default([]),
  status: BoundaryProposalStatus.default("pending"),
  createdAt: Timestamp,
  resolvedAt: Timestamp.optional(),
});
export type BoundaryProposal = z.infer<typeof BoundaryProposal>;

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

/** A Tier 1 episode (immutable record of something that happened). */
export const MemoryEpisode = z.object({
  id: MemoryId,
  kind: z.string(),
  roleId: z.string().optional(),
  taskId: z.string().optional(),
  threadId: z.string().optional(),
  /** Unset = Global; inherited from the task when recorded for one. */
  projectId: ProjectId.optional(),
  actor: z.string(),
  content: z.string(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  occurredAt: Timestamp,
  createdAt: Timestamp,
});
export type MemoryEpisode = z.infer<typeof MemoryEpisode>;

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
