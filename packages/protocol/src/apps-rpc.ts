import { z } from "zod";
import {
  ActionIdSchema,
  AppDocSchema,
  AppIdSchema,
  AppOriginSchema,
  AppVersionIdSchema,
  ComponentIdSchema,
  HubAppIdSchema,
  PageIdSchema,
  QueryIdSchema,
  StudioConnectionIdSchema,
  StudioIssueSchema,
  StudioLinkSchema,
} from "./apps";
import { StudioOpSchema } from "./apps-ops";
import { ConflictSchema, SetupItemKindSchema } from "./merge";

// ---------------------------------------------------------------------------
// Shared App & Version DTOs
// ---------------------------------------------------------------------------

export const AppVersionAuthorSchema = z.enum(["me", "helm", "company"]);
export type AppVersionAuthor = z.infer<typeof AppVersionAuthorSchema>;

export const AppNewsBannerSchema = z.object({
  release: z.number().int().positive(),
  words: z.string(),
  at: z.string(),
  dismissedAt: z.string().optional(),
});
export type AppNewsBannerDto = z.infer<typeof AppNewsBannerSchema>;

export const AppRemovedNoticeSchema = z.object({
  id: z.string().min(1),
  hubAppId: HubAppIdSchema,
  appName: z.string(),
  kind: z.enum(["withdrawn", "recalled"]),
  reason: z.string(),
  at: z.string(),
});
export type AppRemovedNotice = z.infer<typeof AppRemovedNoticeSchema>;

export const AppSummarySchema = z.object({
  id: AppIdSchema,
  name: z.string(),
  icon: z.string(),
  about: z.string(),
  headVersionId: AppVersionIdSchema.nullable(),
  origin: AppOriginSchema.nullable(),
  conflicts: z.array(ConflictSchema),
  slotBindings: z.record(z.string(), z.string()),
  news: AppNewsBannerSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  deletedAt: z.string().optional(),
  hasNews: z.boolean(),
  conflictCount: z.number().int().nonnegative(),
  pageCount: z.number().int().nonnegative(),
});
export type AppSummary = z.infer<typeof AppSummarySchema>;

export const AppVersionSummarySchema = z.object({
  id: AppVersionIdSchema,
  appId: AppIdSchema,
  parentId: AppVersionIdSchema.nullable(),
  parent2Id: AppVersionIdSchema.nullable(),
  at: z.string(),
  by: AppVersionAuthorSchema,
  words: z.string(),
  origin: AppOriginSchema.nullable(),
  docHash: z.string(),
  isBase: z.boolean(),
});
export type AppVersionSummaryDto = z.infer<typeof AppVersionSummarySchema>;

// ---------------------------------------------------------------------------
// Store & Editing RPC payloads (A1 — wired to core.apps)
// ---------------------------------------------------------------------------

export const AppsCreateInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  icon: z.string().trim().max(40).optional(),
  description: z.string().max(500).optional(),
  doc: AppDocSchema.optional(),
  words: z.string().max(500).optional(),
});
export type AppsCreateInput = z.infer<typeof AppsCreateInputSchema>;

export const AppsEditInputSchema = z.object({
  appId: AppIdSchema,
  baseRevision: z.number().int().nonnegative(),
  ops: z.array(StudioOpSchema).min(1).max(100),
  by: z.enum(["me", "helm"]).default("me"),
  words: z.string().max(500).optional(),
});
export type AppsEditInput = z.infer<typeof AppsEditInputSchema>;

export const AppsEditResultSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    summary: AppSummarySchema,
    doc: AppDocSchema,
    version: AppVersionSummarySchema,
  }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(["conflict", "validation", "not_found"]),
    message: z.string(),
    currentDoc: AppDocSchema.optional(),
    issues: z.array(StudioIssueSchema).optional(),
  }),
]);
export type AppsEditResult = z.infer<typeof AppsEditResultSchema>;

export const AppsSaveDocInputSchema = z.object({
  appId: AppIdSchema,
  doc: AppDocSchema,
  by: z.enum(["me", "helm"]).default("me"),
  words: z.string().max(500).optional(),
});
export type AppsSaveDocInput = z.infer<typeof AppsSaveDocInputSchema>;

export const AppsSaveDocResultSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    summary: AppSummarySchema,
    doc: AppDocSchema,
    version: AppVersionSummarySchema,
  }),
  z.object({
    ok: z.literal(false),
    reason: z.literal("validation"),
    message: z.string(),
    issues: z.array(StudioIssueSchema),
  }),
]);
export type AppsSaveDocResult = z.infer<typeof AppsSaveDocResultSchema>;

// ---------------------------------------------------------------------------
// Runtime & Check RPC payloads (A4 owns implementation)
// ---------------------------------------------------------------------------

export const AppSourceErrorKindSchema = z.enum([
  "not_signed_in",
  "not_allowed",
  "server_away",
  "too_slow",
  "changed",
  "broken",
]);
export type AppSourceErrorKind = z.infer<typeof AppSourceErrorKindSchema>;

export const AppSourceStateSchema = z.object({
  queryId: z.string(),
  status: z.enum(["ok", "error", "cached"]),
  data: z.unknown().optional(),
  rows: z.array(z.record(z.string(), z.unknown())).optional(),
  total: z.number().int().nonnegative().optional(),
  scanned: z.number().int().nonnegative().optional(),
  hasMore: z.boolean().optional(),
  page: z.number().int().positive().optional(),
  pageSize: z.number().int().positive().optional(),
  /** Known 3-letter ISO currency code discovered from the answer envelope or tool schema/description (never guessed). */
  currency: z.string().trim().regex(/^[A-Z]{3}$/).optional(),
  fetchedAt: z.string().optional(),
  stale: z.boolean().optional(),
  cached: z.boolean().optional(),
  errorKind: AppSourceErrorKindSchema.optional(),
  errorMessage: z.string().optional(),
  errorDetails: z.string().optional(),
  schemaDiff: z.string().optional(),
  canRetry: z.boolean().optional(),
  canFixWithHelm: z.boolean().optional(),
  canTellOwner: z.boolean().optional(),
});
export type AppSourceState = z.infer<typeof AppSourceStateSchema>;

export const AppConnectionMatchSchema = z.object({
  slot: z.string(),
  name: z.string(),
  why: z.string(),
  url: z.string().optional(),
  template: z.string().optional(),
  state: z.enum(["matched", "needs_consent", "ambiguous", "missing", "needs_signin"]),
  boundConnectionId: z.string().optional(),
  candidates: z.array(z.object({
    id: z.string(),
    name: z.string(),
    url: z.string().optional(),
    fromCompany: z.boolean().optional(),
  })),
});
export type AppConnectionMatch = z.infer<typeof AppConnectionMatchSchema>;

export const AppsPageInputSchema = z.object({
  appId: AppIdSchema,
  pageId: PageIdSchema,
  params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  filters: z.record(z.string(), z.unknown()).optional(),
  paging: z.record(z.string(), z.object({
    page: z.number().int().positive(),
    sort: z.object({ field: z.string(), dir: z.enum(["asc", "desc"]) }).optional(),
  })).optional(),
  fresh: z.boolean().optional(),
  /** Optional unsaved working copy when live-previewing changes in Changing mode. */
  draftDoc: AppDocSchema.optional(),
});
export type AppsPageInput = z.infer<typeof AppsPageInputSchema>;

export const AppsPageResultSchema = z.object({
  appId: AppIdSchema,
  pageId: PageIdSchema,
  docHash: z.string(),
  fetchedAt: z.string(),
  offline: z.boolean(),
  sources: z.record(z.string(), AppSourceStateSchema),
  connections: z.array(AppConnectionMatchSchema),
  warnings: z.array(z.string()),
});
export type AppsPageResult = z.infer<typeof AppsPageResultSchema>;

export const AppsActionInputSchema = z.object({
  appId: AppIdSchema,
  actionKey: z.string().min(1).max(160),
  componentId: ComponentIdSchema.optional(),
  actionId: ActionIdSchema.optional(),
  /** Unique id per user press so a lost reply is never silently re-sent. */
  requestId: z.string().min(1).max(120),
  args: z.record(z.string(), z.unknown()).optional(),
  rowIds: z.array(z.string()).max(100).optional(),
  row: z.record(z.string(), z.unknown()).optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  confirmed: z.boolean().optional(),
  /** Exact bound connection name displayed on a native comment Send button (verified by daemon). */
  shownConnectionName: z.string().max(200).optional(),
  /** True in Changing mode: resolve and validate without calling the external server. */
  dryRun: z.boolean().optional(),
  draftDoc: AppDocSchema.optional(),
});
export type AppsActionInput = z.infer<typeof AppsActionInputSchema>;

export const AppsActionResultSchema = z.object({
  ok: z.boolean(),
  status: z.enum(["done", "needs_confirm", "uncertain", "dry_run", "error"]),
  requestId: z.string(),
  /** Unforgeable Helm summary shown alongside app confirmation words. */
  summary: z.object({
    connection: z.string(),
    tool: z.string(),
    args: z.record(z.string(), z.unknown()),
    undoable: z.boolean().optional(),
  }).optional(),
  confirm: z.object({
    title: z.string(),
    message: z.string().optional(),
    confirmLabel: z.string().optional(),
  }).optional(),
  fieldErrors: z.record(z.string(), z.string()).optional(),
  message: z.string().optional(),
  refresh: z.union([z.boolean(), z.array(QueryIdSchema)]).optional(),
  goTo: StudioLinkSchema.optional(),
  result: z.unknown().optional(),
});
export type AppsActionResult = z.infer<typeof AppsActionResultSchema>;

export const AppsAutoPageInputSchema = z.object({
  connection: StudioConnectionIdSchema,
  resource: z.string().min(1).max(120),
  kind: z.enum(["list", "detail", "form"]),
  recordId: z.string().max(200).optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  filters: z.record(z.string(), z.unknown()).optional(),
  page: z.number().int().positive().optional(),
});
export type AppsAutoPageInput = z.infer<typeof AppsAutoPageInputSchema>;

export const AppsAutoPageResultSchema = z.object({
  doc: AppDocSchema,
  pageId: PageIdSchema,
  sources: z.record(z.string(), AppSourceStateSchema),
  connections: z.array(AppConnectionMatchSchema),
});
export type AppsAutoPageResult = z.infer<typeof AppsAutoPageResultSchema>;

export const AppsCheckInputSchema = z.object({
  appId: AppIdSchema.optional(),
  doc: AppDocSchema.optional(),
  live: z.boolean().default(false),
  requireConnections: z.boolean().optional(),
  requireCopy: z.boolean().optional(),
});
export type AppsCheckInput = z.infer<typeof AppsCheckInputSchema>;

export const AppsCheckResultSchema = z.object({
  ok: z.boolean(),
  releaseReady: z.boolean(),
  issues: z.array(StudioIssueSchema),
  oneLineIssues: z.array(z.string()),
  liveChecked: z.boolean(),
});
export type AppsCheckResult = z.infer<typeof AppsCheckResultSchema>;

export const AppsConnectionsResultSchema = z.object({
  connections: z.array(AppConnectionMatchSchema),
  available: z.array(z.object({
    id: z.string(),
    name: z.string(),
    url: z.string().optional(),
    connected: z.boolean(),
    fromCompany: z.boolean(),
    tools: z.array(z.object({
      name: z.string(),
      description: z.string().optional(),
      readOnly: z.boolean().optional(),
    })).optional(),
  })),
});
export type AppsConnectionsResult = z.infer<typeof AppsConnectionsResultSchema>;

// ---------------------------------------------------------------------------
// Sharing, Catalogue & Company Setup RPC payloads (A3 owns implementation)
// ---------------------------------------------------------------------------

export const HubUserRoleSchema = z.enum(["person", "editor", "admin"]);
export type HubUserRole = z.infer<typeof HubUserRoleSchema>;

export const HubAppStateWireSchema = z.enum(["waiting", "live", "withdrawn", "recalled"]);
export type HubAppStateWire = z.infer<typeof HubAppStateWireSchema>;

export const HubAppRecallKindSchema = z.enum(["app", "page", "component", "action"]);
export type HubAppRecallKind = z.infer<typeof HubAppRecallKindSchema>;

/**
 * Infers the kind of a recalled app part from its canonical id prefix
 * (`pg_` -> page, `act_` -> action, `cmp_` -> component).
 */
export function inferHubAppPartRecallKind(targetId: string): Exclude<HubAppRecallKind, "app"> {
  if (targetId.startsWith("pg_")) return "page";
  if (targetId.startsWith("act_")) return "action";
  return "component";
}

/**
 * Canonical wire shape for a part-level recall ("must go") inside a company app:
 * removes a specific page (`pg_*`), component (`cmp_*`), or action (`act_*`) from every computer.
 */
export const HubAppPartRecallSchema = z.object({
  targetId: z.string().min(1),
  kind: HubAppRecallKindSchema,
  mode: z.enum(["remove", "replace"]).default("remove"),
  replacementId: z.string().min(1).optional(),
  reason: z.string().min(1),
  at: z.string().default(""),
});
export type HubAppPartRecall = z.infer<typeof HubAppPartRecallSchema>;

/**
 * Canonical wire shape for a whole-app recall tombstone ("must go") sent by
 * the Hub in `GET /api/apps` (`recalls`) and in `403` recall errors.
 */
export const HubRecalledAppSchema = z.object({
  hubAppId: HubAppIdSchema,
  name: z.string().min(1),
  reason: z.string(),
  at: z.string(),
});
export type HubRecalledApp = z.infer<typeof HubRecalledAppSchema>;

/**
 * Canonical wire shape for `403` responses when a non-admin requests a recalled app
 * (`GET /api/apps/:id`, `/releases/*`, or `POST /api/apps/:id/install`).
 */
export const HubAppRecalledErrorSchema = z.object({
  error: z.string(),
  code: z.literal("app_recalled"),
  recall: HubRecalledAppSchema,
});
export type HubAppRecalledError = z.infer<typeof HubAppRecalledErrorSchema>;

export const HubCatalogueAppSchema = z.object({
  hubAppId: HubAppIdSchema,
  name: z.string(),
  about: z.string(),
  icon: z.string(),
  ownerName: z.string(),
  state: HubAppStateWireSchema,
  release: z.number().int().nonnegative(),
  audience: z.enum(["everybody", "opt_in"]),
  installedAppId: AppIdSchema.optional(),
  installedRelease: z.number().int().nonnegative().optional(),
  updatedAt: z.string(),
});
export type HubCatalogueApp = z.infer<typeof HubCatalogueAppSchema>;

/**
 * Canonical wire shape for `GET /api/apps` parsed by both Hub and computer.
 */
export const HubAppsCatalogueWireSchema = z.object({
  items: z.array(HubCatalogueAppSchema),
  role: z.enum(["person", "editor", "admin", "member"]).nullable().optional(),
  recalls: z.array(HubRecalledAppSchema),
});
export type HubAppsCatalogueWire = z.infer<typeof HubAppsCatalogueWireSchema>;

/**
 * Canonical wire shape for `GET /api/apps/:id` parsed by both Hub and computer.
 */
export const HubAppDetailWireSchema = z.object({
  hubAppId: HubAppIdSchema,
  name: z.string(),
  about: z.string(),
  icon: z.string(),
  ownerId: z.string().nullable().optional(),
  ownerName: z.string(),
  state: HubAppStateWireSchema,
  recalled: z.boolean(),
  stateReason: z.string(),
  release: z.number().int().nonnegative(),
  audience: z.enum(["everybody", "opt_in"]),
  latestCommit: z.string().nullable(),
  latestHash: z.string().nullable(),
  locks: z.array(z.string()),
  recalls: z.array(HubAppPartRecallSchema),
  gitUrl: z.string().optional(),
  installedRelease: z.number().int().nonnegative().optional(),
  installCount: z.number().int().nonnegative().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string(),
});
export type HubAppDetailWire = z.infer<typeof HubAppDetailWireSchema>;

/**
 * Canonical wire shape for `GET /api/apps/:id/releases/:ref` parsed by both Hub and computer.
 */
export const HubAppReleaseWireSchema = z.object({
  hubAppId: HubAppIdSchema,
  name: z.string(),
  about: z.string(),
  icon: z.string(),
  audience: z.enum(["everybody", "opt_in"]),
  state: HubAppStateWireSchema,
  recalled: z.boolean(),
  stateReason: z.string(),
  release: z.number().int().nonnegative(),
  commit: z.string(),
  hash: z.string().min(1),
  words: z.string(),
  authorId: z.string().nullable(),
  authorName: z.string(),
  approvedBy: z.string().nullable(),
  at: z.string(),
  locks: z.array(z.string()),
  recalls: z.array(HubAppPartRecallSchema),
  doc: AppDocSchema,
});
export type HubAppReleaseWire = z.infer<typeof HubAppReleaseWireSchema>;

export const ConflictResolutionAnswerSchema = z.object({
  conflictId: z.string().min(1),
  choice: z.enum(["mine", "theirs", "both", "custom"]),
  customValue: z.unknown().optional(),
});
export type ConflictResolutionAnswer = z.infer<typeof ConflictResolutionAnswerSchema>;

export const CompanySetupItemStatusSchema = z.object({
  id: z.string(),
  kind: SetupItemKindSchema,
  itemId: z.string(),
  label: z.string(),
  state: z.enum(["on", "removed_here", "removed_upstream", "conflict"]),
  release: z.number().int().nonnegative(),
  must: z.boolean(),
  canGoBack: z.boolean().optional(),
  conflicts: z.array(ConflictSchema),
});
export type CompanySetupItemStatus = z.infer<typeof CompanySetupItemStatusSchema>;

export const CompanyFirstStepSchema = z.object({
  id: z.string(),
  label: z.string(),
  done: z.boolean(),
  kind: z.enum(["signin", "secret", "harness", "connection"]),
  target: z.string().optional(),
});
export type CompanyFirstStep = z.infer<typeof CompanyFirstStepSchema>;

export const CompanySetupStatusSchema = z.object({
  connected: z.boolean(),
  /** True when the company server answered the last check; false when configured but currently not answering. */
  reachable: z.boolean().optional(),
  /** ISO timestamp of the last successful contact with the company server, when known. */
  lastContactAt: z.string().nullable().optional(),
  /** Optional error from the last company server check (formatted plainly in UI). */
  error: z.string().nullable().optional(),
  companyName: z.string().optional(),
  companyIcon: z.string().optional(),
  role: HubUserRoleSchema.nullable(),
  release: z.number().int().nonnegative().nullable(),
  latestRelease: z.number().int().nonnegative().nullable(),
  syncedAt: z.string().nullable(),
  items: z.array(CompanySetupItemStatusSchema),
  firstSteps: z.array(CompanyFirstStepSchema),
  news: z.array(z.object({
    release: z.number().int().nonnegative(),
    at: z.string(),
    words: z.string(),
  })),
});
export type CompanySetupStatus = z.infer<typeof CompanySetupStatusSchema>;

export const HubApprovalConnectionSchema = z.object({
  name: z.string(),
  url: z.string().optional(),
  inCompanySetup: z.boolean().optional(),
});
export type HubApprovalConnection = z.infer<typeof HubApprovalConnectionSchema>;

export const HubApprovalItemSchema = z.object({
  id: z.string(),
  hubAppId: HubAppIdSchema,
  name: z.string(),
  about: z.string(),
  icon: z.string().optional(),
  audience: z.enum(["everybody", "opt_in"]).optional(),
  authorId: z.string(),
  authorName: z.string(),
  release: z.number().int().nonnegative(),
  words: z.string(),
  reads: z.array(z.string()),
  writes: z.array(z.string()),
  changes: z.array(z.string()),
  connections: z.array(HubApprovalConnectionSchema).optional(),
  screenshots: z.array(z.string()),
  requiresApprovalReason: z.string().optional(),
  submittedAt: z.string(),
});
export type HubApprovalItem = z.infer<typeof HubApprovalItemSchema>;
