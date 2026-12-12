import { z } from "zod";
import { Timestamp } from "./common";
import {
  type AppDoc,
  AppDocSchema,
  AppIdSchema,
  ComponentIdSchema,
  PageIdSchema,
  QueryIdSchema,
  STUDIO_LIMITS,
  StudioConnectionIdSchema,
  StudioConnectionMetadataSchema,
  StudioIssueSchema,
} from "./apps";
import { StudioEditSchema, StudioOpSchema, type StudioSuggestAnchor, StudioSuggestAnchorSchema } from "./apps-ops";
import { pageOfComponent } from "./apps-validate";
import { StudioActionAvailabilitySchema, StudioPageStateSchema, StudioQueryResultSchema } from "./apps-runtime";

/**
 * Plain payloads for the `studio.*` RPC methods (wired in `rpc.ts`). Apps live
 * in helmd's local app store: every accepted save is a draft revision, Publish
 * promotes the current draft to the local published copy, and Live only ever
 * runs the published copy with the viewer's own MCP identity.
 */

export const StudioAppSummarySchema = z.object({
  id: AppIdSchema,
  name: z.string(),
  description: z.string().optional(),
  draftRevision: z.number().int().nonnegative(),
  /** Draft revision the published copy came from; null until first publish. */
  publishedRevision: z.number().int().nonnegative().nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  publishedAt: Timestamp.nullable(),
  hasUnpublishedChanges: z.boolean(),
});
export type StudioAppSummary = z.infer<typeof StudioAppSummarySchema>;

export const StudioHistoryEntrySchema = z.object({
  /** Draft revision this entry produced (for `publish`, the revision published). */
  revision: z.number().int().nonnegative(),
  kind: z.enum(["create", "save", "restore", "publish"]),
  at: Timestamp,
  /** `restore` only: the revision whose content was restored. */
  restoredFrom: z.number().int().nonnegative().optional(),
  /** One line, e.g. from `describeStudioOp` or a proposal summary. */
  summary: z.string().optional(),
});
export type StudioHistoryEntry = z.infer<typeof StudioHistoryEntrySchema>;

/** Result of `studio.save` and `studio.restore`. A stale base returns the current draft for replay. */
export const StudioSaveResultSchema = z.union([
  z.object({ ok: z.literal(true), summary: StudioAppSummarySchema, draft: AppDocSchema, issues: z.array(StudioIssueSchema) }),
  z.discriminatedUnion("reason", [
    z.object({ ok: z.literal(false), reason: z.literal("stale_revision"), message: z.string(), draft: AppDocSchema }),
    z.object({ ok: z.literal(false), reason: z.literal("op_failed"), message: z.string(), opIndex: z.number().int().nonnegative() }),
    z.object({ ok: z.literal(false), reason: z.literal("invalid"), message: z.string(), issues: z.array(StudioIssueSchema) }),
  ]),
]);
export type StudioSaveResult = z.infer<typeof StudioSaveResultSchema>;

/** Result of `studio.publish`. Blocked when the draft has `error`/`blocker` issues (checked with fresh metadata). */
export const StudioPublishResultSchema = z.union([
  z.object({
    ok: z.literal(true),
    summary: StudioAppSummarySchema,
    published: AppDocSchema,
    /** Remaining warnings, e.g. disconnected pages listed for the author. */
    issues: z.array(StudioIssueSchema),
    disconnectedPageIds: z.array(PageIdSchema),
  }),
  z.discriminatedUnion("reason", [
    z.object({ ok: z.literal(false), reason: z.literal("stale_revision"), message: z.string(), currentRevision: z.number().int().nonnegative() }),
    z.object({ ok: z.literal(false), reason: z.literal("blocked"), message: z.string(), issues: z.array(StudioIssueSchema) }),
  ]),
]);
export type StudioPublishResult = z.infer<typeof StudioPublishResultSchema>;

export const StudioMetadataInputSchema = z.object({
  connection: StudioConnectionIdSchema,
  /** Resources to describe; omitted → those the App already uses plus the resource list. */
  resources: z.array(z.string().min(1)).max(20).optional(),
  /** false → cached metadata only (no MCP calls); true → read `tools/list` and the metadata tool now. */
  refresh: z.boolean().default(false),
});
export const StudioMetadataResultSchema = z.object({
  metadata: StudioConnectionMetadataSchema.nullable(),
  /** All resource names the connection lists, when known. */
  resourceNames: z.array(z.string()).default([]),
  error: z.string().optional(),
});
export type StudioMetadataResult = z.output<typeof StudioMetadataResultSchema>;

export const StudioLivePageInputSchema = z.object({
  appId: AppIdSchema,
  pageId: PageIdSchema,
  /** Raw page params; coerced with `resolvePageParams`. */
  params: z.record(z.string(), z.unknown()).default({}),
  state: StudioPageStateSchema.default({}),
});
export type StudioLivePageInput = z.input<typeof StudioLivePageInputSchema>;

export const StudioLivePageResultSchema = z.object({
  appId: AppIdSchema,
  pageId: PageIdSchema,
  /** Published revision that ran; send it back with actions. */
  revision: z.number().int().nonnegative(),
  /** Captured once per load; time windows evaluate against it. */
  now: Timestamp,
  params: z.record(z.string(), z.union([z.string(), z.number()])),
  /** MCP calls made (never more than the page's query count). */
  calls: z.number().int().nonnegative(),
  results: z.record(QueryIdSchema, StudioQueryResultSchema),
  /** Batch action availability per table component. */
  actions: z.record(ComponentIdSchema, StudioActionAvailabilitySchema),
});
export type StudioLivePageResult = z.infer<typeof StudioLivePageResultSchema>;

/** A confirmed batch action, resolved from the published App only (the client never sends tool or args). */
export const StudioLiveActionInputSchema = z.object({
  appId: AppIdSchema,
  pageId: PageIdSchema,
  componentId: ComponentIdSchema,
  /** Published revision the viewer saw; a newer publish rejects the action as stale. */
  revision: z.number().int().nonnegative(),
  params: z.record(z.string(), z.unknown()).default({}),
  selectedIds: z.array(z.union([z.string().min(1).max(200), z.number().int()])).min(1).max(STUDIO_LIMITS.maxSelection),
  confirmed: z.literal(true),
});
export type StudioLiveActionInput = z.input<typeof StudioLiveActionInputSchema>;

export const StudioLiveActionResultSchema = z.union([
  z.object({
    ok: z.literal(true),
    /** `structuredContent.count` when the tool returns one, else the number of ids sent. */
    count: z.number().int().nonnegative(),
    message: z.string().optional(),
    result: z.unknown().optional(),
  }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(["stale_revision", "unavailable", "invalid", "tool_error"]),
    /** For `tool_error`, the server's `isError` message. Roster and selection stay as they were. */
    message: z.string(),
  }),
]);
export type StudioLiveActionResult = z.infer<typeof StudioLiveActionResultSchema>;

/**
 * Ask the optional assistant for a proposal. Input carries the anchor, prompt
 * and metadata the viewer is authorized to read; never rows or credentials.
 */
export const StudioSuggestInputSchema = z.strictObject({
  appId: AppIdSchema,
  baseRevision: z.number().int().nonnegative(),
  anchor: StudioSuggestAnchorSchema,
  prompt: z.string().trim().min(1).max(4000),
  metadata: z.array(StudioConnectionMetadataSchema).max(10).optional(),
});
export type StudioSuggestInput = z.input<typeof StudioSuggestInputSchema>;

/** Ask jobs discover metadata in helmd. Clients supply neither context nor operations. */
export const StudioAskInputSchema = StudioSuggestInputSchema.omit({ metadata: true });
export type StudioAskInput = z.input<typeof StudioAskInputSchema>;

/** A thread belongs to a page. The anchor independently limits what one message may change. */
export function studioAskPage(doc: AppDoc, anchor: StudioSuggestAnchor) {
  return anchor.kind === "component" ? pageOfComponent(doc, anchor.componentId) ?? undefined
    : anchor.kind === "page" ? anchor.pageId : undefined;
}

export const StudioAskTurnSchema = StudioAskInputSchema.extend({
  id: z.string().min(1),
  /** Derived by the daemon at acceptance, so removing a component preserves its messages. */
  pageId: PageIdSchema.optional(),
  status: z.enum(["queued", "running", "applied", "failed"]),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  /** Saved draft revision, only present after a successful edit. */
  revision: z.number().int().nonnegative().optional(),
  summary: z.string().max(500).optional(),
  error: z.string().max(500).optional(),
});
export type StudioAskTurn = z.infer<typeof StudioAskTurnSchema>;

export const StudioChatInputSchema = z.strictObject({ appId: AppIdSchema, anchor: StudioSuggestAnchorSchema.optional() });
export type StudioChatInput = z.input<typeof StudioChatInputSchema>;

/** Legacy `studio.suggest` returns a proposal. Background Ask jobs validate and save one automatically. */
export const StudioProposalSchema = z.object({
  baseRevision: z.number().int().nonnegative(),
  anchor: StudioSuggestAnchorSchema,
  /** Human-readable summary of the change. */
  summary: z.string().min(1).max(2000),
  ops: z.array(StudioOpSchema).max(200),
  /** Validation of the draft with the ops applied (empty when clean). */
  issues: z.array(StudioIssueSchema),
});
export type StudioProposal = z.infer<typeof StudioProposalSchema>;

export const StudioSaveInputSchema = StudioEditSchema.extend({ appId: AppIdSchema });
export type StudioSaveInput = z.input<typeof StudioSaveInputSchema>;
