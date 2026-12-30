import { z } from "zod";
import { MatterEdgeId, MatterEventId, MatterId, ProjectId } from "./ids";

/**
 * Where a piece of matter evidence came from. `thread_message` / `event` are written by the background
 * Memory Writer, `explicit_remember` by the `memory_remember` agent tool, `user_ui` by the Memory view,
 * `migration` holds what was copied in: the facts and memory blocks Helm had before Matters, and a Hub template's.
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
