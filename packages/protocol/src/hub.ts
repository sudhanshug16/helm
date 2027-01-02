import { canonicalJson, sha256Hex } from "./canonical";
import type { HubTemplateCommand } from "./hub-join";
import { z } from "zod";
import { cleanDeviceName } from "./device-name";
import { ComputerFactsSummarySchema } from "./computers";
import { HubWebhookId } from "./ids";
import { BrowserCapability, PodHarness } from "./mesh";
import { ThreadLinkKind } from "./thread-links";

/**
 * Helm Hub — an optional, self-hosted team server a pod can connect to for
 * shared identity, LLM / dictation proxying, webhook fan-out, shared automations,
 * usage accounting, and issue reporting. Every field here crosses the wire
 * between a pod and the hub, so unknown keys are stripped (not rejected) to
 * keep older pods compatible with newer hubs.
 */

/** Synced setting key holding the pod's `HubConfig`. */
export const HUB_SETTING_KEY = "integration.hub";
/** Default secret reference for the hub API key (never stored inline). */
export const DEFAULT_HUB_API_KEY_REF = "secret:hub_api_key";
/** A key to a Hub, of a person (`hk_`) or of its server (`hka_`). It opens the whole account and goes to that Hub only. */
export const isHubKey = (key: string): boolean => /^hka?_/.test(key.trim());

/**
 * Whether the agents Helm runs on this computer may use the Hub's AI accounts: only where the computer has no working
 * login of its own, before its own login, or never. Kept per computer, never synced.
 */
export const HubAgentModeSchema = z.enum(["own_first", "hub_first", "never"]);
export type HubAgentMode = z.infer<typeof HubAgentModeSchema>;

export const HubConfigSchema = z.object({
  /** Hub base URL (e.g. `https://hub.example.com`); empty when not configured. */
  url: z.string().trim().default(""),
  /** Secret reference (`secret:` / `env:`) to the hub API key. */
  apiKeyRef: z.string().trim().min(1).default(DEFAULT_HUB_API_KEY_REF),
  enabled: z.boolean().default(false),
  agentMode: HubAgentModeSchema.default("own_first"),
  /** Route dictation transcription through the hub's proxy. */
  proxyDictation: z.boolean().default(false),
  syncIntervalSec: z.number().int().positive().default(30),
  eventPollIntervalSec: z.number().int().positive().default(10),
  maxEventsPerBatch: z.number().int().positive().default(10),
  maxEventsPerMinute: z.number().int().positive().default(30),
  /** Stable device id the hub uses for event claims; generated on first connect. */
  deviceId: z.string().trim().min(1).optional(),
  /** Sync OpLog, encrypted secrets, and chat attachments via Helm Hub (defaults to true when omitted). */
  syncData: z.boolean().optional(),
  /** Auto-sync the local Cloud folder (`~/Helm/Cloud`) with Helm Hub / Cloud Pod (defaults to true when omitted). */
  cloudFolderEnabled: z.boolean().optional(),
  /** Optional override for the local synced Cloud folder path (defaults to `~/Helm/Cloud`). */
  cloudFolderPath: z.string().trim().optional(),
  /** Preferred region for this user's Cloud Pod (blank = auto-pick nearest). */
  preferredRegion: z.string().trim().optional(),
});
export type HubConfig = z.infer<typeof HubConfigSchema>;

/** Partial update for `hub.configure`; `null` clears `deviceId` / `cloudFolderPath` / `preferredRegion`. */
export const HubConfigPatchSchema = z.object({
  url: z.string().trim().optional(),
  apiKeyRef: z.string().trim().min(1).optional(),
  enabled: z.boolean().optional(),
  agentMode: HubAgentModeSchema.optional(),
  proxyDictation: z.boolean().optional(),
  syncIntervalSec: z.number().int().positive().optional(),
  eventPollIntervalSec: z.number().int().positive().optional(),
  maxEventsPerBatch: z.number().int().positive().optional(),
  maxEventsPerMinute: z.number().int().positive().optional(),
  deviceId: z.string().trim().min(1).nullish(),
  syncData: z.boolean().optional(),
  cloudFolderEnabled: z.boolean().optional(),
  cloudFolderPath: z.string().trim().nullish(),
  preferredRegion: z.string().trim().nullish(),
});
export type HubConfigPatch = z.infer<typeof HubConfigPatchSchema>;

/** Apply a `HubConfigPatch` to the current config (`null` clears nullable fields). */
export function mergeHubConfig(current: HubConfig, patch: HubConfigPatch): HubConfig {
  const { deviceId, cloudFolderPath, preferredRegion, ...rest } = patch;
  const defined = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
  return HubConfigSchema.parse({
    ...current,
    ...defined,
    deviceId: deviceId === null ? undefined : (deviceId ?? current.deviceId),
    cloudFolderPath: cloudFolderPath === null ? undefined : (cloudFolderPath ?? current.cloudFolderPath),
    preferredRegion: preferredRegion === null ? undefined : (preferredRegion ?? current.preferredRegion),
  });
}

export const HubRoleSchema = z.enum(["member", "person", "editor", "admin"]);
export type HubRole = z.infer<typeof HubRoleSchema>;

/** Who this pod is on the hub, returned by the hub's `whoami`. */
export const HubIdentitySchema = z.object({
  /** Made once by each Hub: one Hub can have many addresses. */
  hubId: z.string().min(1),
  userId: z.string().min(1),
  email: z.string(),
  name: z.string(),
  role: HubRoleSchema,
  /** Git remote for the user's personal automations repo. */
  gitUserRepoUrl: z.string(),
  /** Git remote for the org's shared automations repo. */
  gitOrgRepoUrl: z.string(),
  allowedProviders: z.array(z.string()),
  monthlyTokenLimit: z.number().nullable().optional(),
  limit5hUsd: z.number().nonnegative().nullable().optional(),
  limitWeeklyUsd: z.number().nonnegative().nullable().optional(),
  limitMonthlyUsd: z.number().nonnegative().nullable().optional(),
  budget: z.lazy(() => HubUserBudgetStatusSchema).optional(),
  preferredRegion: z.string().nullable().optional(),
  cloudPod: z.lazy(() => HubCloudPodSchema).nullable().optional(),
  availableRegions: z.array(z.lazy(() => HubCloudRegionInfoSchema)).optional(),
  hubVersion: z.string().optional(),
  companyName: z.string().optional(),
  companyIcon: z.string().optional(),
});
export type HubIdentity = z.infer<typeof HubIdentitySchema>;

/** One key of a user: the device that has it, or their cloud container. The key itself is shown only when it is made. */
export const HubDeviceSchema = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.enum(["device", "cloud"]),
  /** Whether this key belongs to a phone or a computer, when known. Absent/null for legacy or tool keys. */
  deviceKind: z.enum(["phone", "computer"]).nullable().optional(),
  /** Computer pod id if this key is linked to a computer in `hub_mesh_peers`. */
  podId: z.string().nullable().optional(),
  /** Stable per-install device id when reported, for matching direct and Hub pairings of the same phone. */
  clientId: z.string().nullable().optional(),
  /** Double-hashed phone proof digest (`hashPhoneProof`) proving two keys belong to the same phone install. */
  clientProofHash: z.string().nullable().optional(),
  /** Name of the device that made this key (or its invite link), when made by another device. */
  createdByLabel: z.string().nullable().optional(),
  /** The first characters of the key. */
  prefix: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  /** The one that asks. */
  current: z.boolean().optional(),
});
export type HubDevice = z.infer<typeof HubDeviceSchema>;

/** Something done to an account, or by an admin. `actor` and `user` are email addresses, `action` is a plain sentence. */
export const HubAuditEntrySchema = z.object({
  seq: z.number().int(),
  at: z.string(),
  actorId: z.string().nullable(),
  actor: z.string(),
  action: z.string(),
  userId: z.string().nullable(),
  user: z.string().nullable(),
  detail: z.string(),
});
export type HubAuditEntry = z.infer<typeof HubAuditEntrySchema>;

export const HubStatusSchema = z.object({
  configured: z.boolean(),
  connected: z.boolean(),
  url: z.string(),
  identity: HubIdentitySchema.nullable(),
  lastSyncAt: z.string().nullable(),
  lastEventPollAt: z.string().nullable(),
  queuedEventsProcessed: z.number().int().nonnegative(),
  error: z.string().nullable(),
  config: HubConfigSchema,
});
export type HubStatus = z.infer<typeof HubStatusSchema>;

/** A clip a pod published to the Hub; `watchUrl` is a public, unguessable share link. */
export const HubClipSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  /** The originating pod clip id (`clp_<ulid>`), used to make re-uploads idempotent. */
  podClipId: z.string().optional(),
  deviceId: z.string().optional(),
  title: z.string(),
  durationMs: z.number().int().nonnegative(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  hasThumbnail: z.boolean(),
  trimStartMs: z.number().int().nonnegative().default(0),
  trimEndMs: z.number().int().nonnegative().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  watchUrl: z.string(),
  videoUrl: z.string(),
  thumbUrl: z.string().optional(),
});
export type HubClip = z.infer<typeof HubClipSchema>;

/** `meta` form field of `POST /api/clips` (multipart: `meta`, `video`, optional `thumb`). */
export const HubClipUploadMetaSchema = z.object({
  podClipId: z.string().trim().min(1).max(100).optional(),
  deviceId: z.string().trim().min(1).max(200).optional(),
  title: z.string().trim().min(1).max(200).default("Untitled clip"),
  durationMs: z.number().int().nonnegative().default(0),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  mimeType: z.string().trim().max(100).regex(/^video\/(webm|mp4|quicktime)\s*(;|$)/i, "a clip is a webm, mp4 or quicktime video").default("video/webm"),
  trimStartMs: z.number().int().nonnegative().default(0),
  trimEndMs: z.number().int().nonnegative().optional(),
});
export type HubClipUploadMeta = z.infer<typeof HubClipUploadMetaSchema>;

/** An event one of this user's webhooks received. Only their own Helm gets it. */
export const HubQueuedEventSchema = z.object({
  /** Monotonic hub-side sequence; pods poll with `after=<seq>`. */
  seq: z.number().int(),
  id: z.string().min(1),
  /** Dotted topic (e.g. `github.pull_request.opened`) matched by automation webhook triggers. */
  topic: z.string().min(1),
  source: z.string(),
  /** The webhook that took it in. */
  webhookId: HubWebhookId,
  payload: z.record(z.string(), z.unknown()),
  headers: z.record(z.string(), z.string()),
  dedupeKey: z.string().nullable().optional(),
  receivedAt: z.string(),
});
export type HubQueuedEvent = z.infer<typeof HubQueuedEventSchema>;

/** `POST /api/events/done`: the Hub has the turns that these events started, so nobody needs them any more. */
export const HubEventsDoneRequest = z.object({ ids: z.array(z.string().min(1)).min(1).max(100) });
export type HubEventsDoneRequest = z.infer<typeof HubEventsDoneRequest>;

export const HubNPlusOneSourceSchema = z.enum(["client_loop", "server_meta"]);
export type HubNPlusOneSource = z.infer<typeof HubNPlusOneSourceSchema>;

/**
 * An N+1 pattern detected during an automation run: either the automation called the
 * same MCP tool in a loop (`client_loop`) or the MCP server reported many
 * backend queries for one call via `_meta.helm` (`server_meta`).
 */
export const HubNPlusOneWarningSchema = z.object({
  serverId: z.string(),
  tool: z.string(),
  count: z.number().int(),
  source: HubNPlusOneSourceSchema,
  message: z.string(),
});
export type HubNPlusOneWarning = z.infer<typeof HubNPlusOneWarningSchema>;

export const AutomationTriggerKindSchema = z.enum(["manual", "webhook", "cron", "ui_render", "ui_action"]);
export type AutomationTriggerKind = z.infer<typeof AutomationTriggerKindSchema>;

export const AutomationRunStatusSchema = z.enum(["ok", "error", "budget_exceeded", "cancelled"]);
export type AutomationRunStatus = z.infer<typeof AutomationRunStatusSchema>;

/** Telemetry a pod reports to the hub after each automation run. */
export const HubAutomationRunReportSchema = z.object({
  runId: z.string().min(1),
  automationId: z.string().min(1),
  automationName: z.string(),
  userId: z.string().optional(),
  deviceId: z.string(),
  triggerKind: AutomationTriggerKindSchema,
  status: AutomationRunStatusSchema,
  startedAt: z.string(),
  finishedAt: z.string(),
  durationMs: z.number().int().nonnegative(),
  mcpCalls: z.number().int().nonnegative(),
  rowsReturned: z.number().int().nonnegative(),
  sqlCount: z.number().int().nonnegative(),
  nPlusOneWarnings: z.array(HubNPlusOneWarningSchema),
  error: z.string().nullable().optional(),
});
export type HubAutomationRunReport = z.infer<typeof HubAutomationRunReportSchema>;

export const IssueKindSchema = z.enum([
  "backend_n_plus_one",
  "slow_tool",
  "missing_capability",
  "automation_bug",
  "helm_bug",
  "feature_request",
]);
export type IssueKind = z.infer<typeof IssueKindSchema>;

export const IssueSeveritySchema = z.enum(["low", "medium", "high", "critical"]);
export type IssueSeverity = z.infer<typeof IssueSeveritySchema>;

export const IssueStatusSchema = z.enum(["open", "acknowledged", "resolved"]);
export type IssueStatus = z.infer<typeof IssueStatusSchema>;

export const IssueAttachmentSchema = z.object({
  name: z.string().min(1),
  contentType: z.string().default("text/plain"),
  content: z.string(),
});
export type IssueAttachment = z.infer<typeof IssueAttachmentSchema>;

export const IssueReportInputSchema = z.object({
  kind: IssueKindSchema,
  severity: IssueSeveritySchema,
  title: z.string().trim().min(1).max(200),
  description: z.string(),
  automationId: z.string().optional(),
  runId: z.string().optional(),
  mcpServerId: z.string().optional(),
  mcpTool: z.string().optional(),
  attachments: z.array(IssueAttachmentSchema).default([]),
});
export type IssueReportInput = z.infer<typeof IssueReportInputSchema>;

export const IssueReportSchema = IssueReportInputSchema.extend({
  id: z.string().min(1),
  userId: z.string().optional(),
  userName: z.string().optional(),
  deviceId: z.string().optional(),
  status: IssueStatusSchema,
  syncedToHub: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type IssueReport = z.infer<typeof IssueReportSchema>;

export const HubUsageKindSchema = z.enum(["llm", "dictation", "mcp"]);
export type HubUsageKind = z.infer<typeof HubUsageKindSchema>;

/** One aggregated row of the hub's usage report (per user × provider × model × kind). */
export const HubUsageSummaryRowSchema = z.object({
  userId: z.string(),
  userName: z.string().optional(),
  provider: z.string(),
  model: z.string(),
  kind: HubUsageKindSchema,
  requests: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  audioSeconds: z.number().nonnegative(),
  estimatedCostUsd: z.number().nonnegative(),
  /** Prompt tokens served from the provider's prompt cache (included in `inputTokens`). */
  cacheReadTokens: z.number().int().nonnegative().optional(),
  /** Prompt tokens written to the provider's prompt cache (included in `inputTokens`). */
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  /** Reasoning / thinking tokens (included in `outputTokens`). */
  reasoningTokens: z.number().int().nonnegative().optional(),
  /** `cacheReadTokens / inputTokens`, or null when there was no input. */
  cacheHitRate: z.number().min(0).max(1).nullable().optional(),
  avgLatencyMs: z.number().nonnegative().nullable().optional(),
  errorCount: z.number().int().nonnegative().optional(),
});
export type HubUsageSummaryRow = z.infer<typeof HubUsageSummaryRowSchema>;

/* -------------------------------------------------------------------------- */
/* Usage analytics (GET /api/usage/analytics, GET /api/usage/logs)             */
/* -------------------------------------------------------------------------- */

export const HubUsageBucketSchema = z.enum(["hour", "day"]);
export type HubUsageBucket = z.infer<typeof HubUsageBucketSchema>;

const tokenCount = z.number().int().nonnegative();
const hitRate = z.number().min(0).max(1).nullable();
const usd = z.number();

/** Token + cost counters shared by every analytics breakdown row. */
export const HubUsageCountersSchema = z.object({
  requests: tokenCount,
  errors: tokenCount,
  inputTokens: tokenCount,
  outputTokens: tokenCount,
  cacheReadTokens: tokenCount,
  cacheWriteTokens: tokenCount,
  reasoningTokens: tokenCount,
  cacheHitRate: hitRate,
  audioSeconds: z.number().nonnegative(),
  estimatedCostUsd: usd,
  estimatedCacheSavingsUsd: usd,
});
export type HubUsageCounters = z.infer<typeof HubUsageCountersSchema>;

export const HubUsageAnalyticsTotalsSchema = HubUsageCountersSchema.extend({
  errorRate: z.number().min(0).max(1),
  avgLatencyMs: z.number().nonnegative().nullable(),
  p95LatencyMs: z.number().nonnegative().nullable(),
  avgTtftMs: z.number().nonnegative().nullable(),
  activeUsers: tokenCount,
  activeModels: tokenCount,
  /** Spend served via built-in native `/p/<slug>` providers (plus any historical `cliproxyapi` rows) vs direct vendor API. */
  cliProxyCostUsd: usd.default(0),
  directCostUsd: usd,
});
export type HubUsageAnalyticsTotals = z.infer<typeof HubUsageAnalyticsTotalsSchema>;

/** One time bucket; `bucket` is the bucket's start instant as a UTC ISO timestamp. */
export const HubUsageTimeseriesPointSchema = HubUsageCountersSchema.extend({ bucket: z.string() });
export type HubUsageTimeseriesPoint = z.infer<typeof HubUsageTimeseriesPointSchema>;

/** One non-empty hour (start instant, UTC ISO) — the browser folds these into a local time-of-day chart. */
export const HubUsageHourlyPointSchema = z.object({
  hourIso: z.string(),
  requests: tokenCount,
  errors: tokenCount,
  inputTokens: tokenCount,
  outputTokens: tokenCount,
  cacheReadTokens: tokenCount,
  estimatedCostUsd: usd,
});
export type HubUsageHourlyPoint = z.infer<typeof HubUsageHourlyPointSchema>;

export const HubUsageByUserSchema = HubUsageCountersSchema.extend({
  userId: z.string(),
  userName: z.string(),
  email: z.string(),
  monthlyTokenLimit: z.number().int().nonnegative().nullable(),
  usedThisMonth: tokenCount,
  limit5hUsd: z.number().nonnegative().nullable().optional(),
  limitWeeklyUsd: z.number().nonnegative().nullable().optional(),
  limitMonthlyUsd: z.number().nonnegative().nullable().optional(),
  topModels: z.array(z.object({ provider: z.string(), model: z.string(), tokens: tokenCount, requests: tokenCount })),
  lastUsedAt: z.string().nullable(),
});
export type HubUsageByUser = z.infer<typeof HubUsageByUserSchema>;

export const HubUsageByModelSchema = HubUsageCountersSchema.extend({
  provider: z.string(),
  model: z.string(),
  kind: HubUsageKindSchema,
  avgLatencyMs: z.number().nonnegative().nullable(),
});
export type HubUsageByModel = z.infer<typeof HubUsageByModelSchema>;

export const HubUsageByServiceTierSchema = HubUsageCountersSchema.extend({ serviceTier: z.string() });
export const HubUsageByUpstreamSchema = HubUsageCountersSchema.extend({ upstream: z.string() });
export const HubUsageByAccountSchema = HubUsageCountersSchema.extend({
  provider: z.string(),
  accountId: z.string().nullable(),
  accountLabel: z.string(),
  accountEmail: z.string().nullable(),
});
export type HubUsageByAccount = z.infer<typeof HubUsageByAccountSchema>;

export const HubUsageFilterOptionsSchema = z.object({
  users: z.array(z.object({ id: z.string(), name: z.string(), email: z.string() })),
  providers: z.array(z.string()),
  models: z.array(z.string()),
  kinds: z.array(z.string()),
  serviceTiers: z.array(z.string()),
  upstreams: z.array(z.string()),
});
export type HubUsageFilterOptions = z.infer<typeof HubUsageFilterOptionsSchema>;

export const HubUsageQuotaSchema = z.object({
  monthlyTokenLimit: z.number().int().nonnegative().nullable(),
  usedThisMonth: tokenCount,
});

export const HubUsageAnalyticsSchema = z.object({
  since: z.string(),
  until: z.string(),
  bucket: HubUsageBucketSchema,
  /** Minutes east of UTC used for day/hour bucket boundaries (e.g. 330 for IST). */
  tzOffsetMinutes: z.number().int(),
  totals: HubUsageAnalyticsTotalsSchema,
  timeseries: z.array(HubUsageTimeseriesPointSchema),
  hourlySeries: z.array(HubUsageHourlyPointSchema),
  byUser: z.array(HubUsageByUserSchema),
  byModel: z.array(HubUsageByModelSchema),
  byServiceTier: z.array(HubUsageByServiceTierSchema),
  byUpstream: z.array(HubUsageByUpstreamSchema),
  byAccount: z.array(HubUsageByAccountSchema).optional(),
  filterOptions: HubUsageFilterOptionsSchema,
  quota: HubUsageQuotaSchema.optional(),
});
export type HubUsageAnalytics = z.infer<typeof HubUsageAnalyticsSchema>;

/** One proxied request, as recorded in `hub_usage_logs`. */
export const HubUsageLogRowSchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  userId: z.string(),
  userName: z.string(),
  email: z.string(),
  kind: HubUsageKindSchema,
  provider: z.string(),
  model: z.string(),
  serviceTier: z.string(),
  upstream: z.string(),
  accountId: z.string().nullable().optional(),
  statusCode: z.number().int(),
  ...HubUsageCountersSchema.omit({ errors: true, estimatedCacheSavingsUsd: true }).shape,
  latencyMs: z.number().int().nonnegative(),
  ttftMs: z.number().int().nonnegative().nullable(),
});
export type HubUsageLogRow = z.infer<typeof HubUsageLogRowSchema>;

export const HubUsageLogsSchema = z.object({
  total: tokenCount,
  limit: tokenCount,
  offset: tokenCount,
  rows: z.array(HubUsageLogRowSchema),
});
export type HubUsageLogs = z.infer<typeof HubUsageLogsSchema>;

/* -------------------------------------------------------------------------- */
/* Master Template — an org-wide, company-agnostic onboarding & starter bundle */
/* -------------------------------------------------------------------------- */

/** Local (non-replicated) setting recording which template items this pod already applied. */
export const HUB_TEMPLATE_APPLIED_KEY = "local.hub.templateApplied";

/**
 * UI hints the Hub dashboard's schema-driven Master Template form reads from each field's
 * JSON Schema (`"x-ui"`). Every hint is optional — the form infers sensible widgets from the
 * schema itself (enum → select, `format: "uri"` → URL input, `string[]` → tag editor, …).
 */
export interface HubTemplateUiHints {
  placeholder?: string;
  /** Force a widget; otherwise inferred (`textarea` for long text, `tags` for string arrays, `select` for enums, `url` for URIs). */
  widget?: "text" | "textarea" | "tags" | "select" | "url";
  /** Common values offered as `<datalist>` suggestions; any custom string is still allowed. */
  suggestions?: string[];
  /** Singular label for one item of an array (`"Agent"`, `"MCP Server"`). */
  itemLabel?: string;
  /** Item fields shown (in order) in a collapsed array item's header. */
  summaryFields?: string[];
  /** Only show this field when a sibling field in the same object has a given value. */
  visibleWhen?: { field: string; equals: string | number | boolean };
  /** Optional sub-object rendered behind an enable toggle (disabled → the key is omitted). */
  optionalToggle?: string;
  /** Shown but never edited by the form (e.g. server-stamped `updatedAt`). */
  readOnly?: boolean;
}

/** `.meta()` payload for a template field: title, description, and optional `x-ui` hints. */
const ui = (title: string, description?: string, hints?: HubTemplateUiHints) => ({
  title,
  ...(description ? { description } : {}),
  ...(hints ? { "x-ui": hints } : {}),
});

const TemplateItemId = z.string().trim().min(1).max(120);
const itemId = (description: string, placeholder: string) =>
  TemplateItemId.meta(ui("ID", description, { placeholder }));

/** A sidebar Web App every teammate should have (Slack, admin console, docs, …). */
export const HubTemplateWebAppSchema = z.object({
  id: z.string().trim().min(1).max(64).meta(ui("ID", "Stable id; a pod that already has this app (by id or URL) skips it.", { placeholder: "team-chat" })),
  name: z.string().trim().min(1).max(60).meta(ui("Name", "Label shown in the sidebar.", { placeholder: "Team Chat" })),
  url: z.url().meta(ui("URL", "Page the web app opens.", { placeholder: "https://app.slack.com/client" })),
  iconUrl: z.string().trim().min(1).max(300).optional().meta(ui("Icon", "Emoji, icon key, or favicon URL.", { placeholder: "https://example.com/favicon.ico" })),
  showInTray: z.boolean().optional().meta(ui("Pin to Dock / Taskbar", "Give the app its own Dock / Taskbar icon with a live unread badge.")),
  silentNotifications: z.boolean().optional().meta(ui("Silent notifications", "Skip Helm's notification sound (for apps that play their own).")),
}).meta(ui("Web App", "A sidebar web app every teammate gets.", { itemLabel: "Web App", summaryFields: ["name", "url"] }));
export type HubTemplateWebApp = z.infer<typeof HubTemplateWebAppSchema>;

/**
 * A credential an MCP server needs. Each teammate stores their own value under `key` in the pod's
 * secret store; the server config only ever holds the reference (`secret:<key>`, or
 * `${prefix}${secret:<key>}` when a prefix such as `Bearer ` is given).
 */
export const HubTemplateMcpSecretSchema = z.object({
  key: z.string().trim().regex(/^[\w./-]+$/, "secret keys may contain letters, digits, _ . / -").max(120)
    .meta(ui("Secret key", "Each teammate stores their own value under secret:<key>.", { placeholder: "github_token" })),
  label: z.string().trim().min(1).max(120).meta(ui("Label", "What teammates are asked for.", { placeholder: "GitHub personal access token" })),
  hint: z.string().max(500).optional().meta(ui("Hint", "Where to find or create the credential.", { placeholder: "github.com → Settings → Developer settings → Tokens" })),
  target: z.enum(["header", "env"]).meta(ui("Inject as", "HTTP header (HTTP servers) or environment variable (stdio servers).")),
  /** Header or environment variable name, e.g. `Authorization` or `GITHUB_TOKEN`. */
  name: z.string().trim().min(1).max(120).meta(ui("Header / env name", undefined, { placeholder: "Authorization" })),
  prefix: z.string().max(40).optional().meta(ui("Value prefix", "Prepended to the secret, e.g. `Bearer `.", { placeholder: "Bearer " })),
}).meta(ui("Secret", "A per-teammate credential the server needs.", { itemLabel: "Secret", summaryFields: ["label", "key"] }));
export type HubTemplateMcpSecret = z.infer<typeof HubTemplateMcpSecretSchema>;

export const HubTemplateMcpServerSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/, "MCP server ids are lowercase letters, digits, _ and - (max 48)")
    .meta(ui("ID", "Lowercase letters, digits, _ and - (max 48). Agents refer to the server by this id.", { placeholder: "github" })),
  name: z.string().trim().min(1).max(120).meta(ui("Name", undefined, { placeholder: "GitHub" })),
  transport: z.enum(["http", "stdio"]).meta(ui("Transport", "Streamable HTTP endpoint, or a local stdio command.")),
  url: z.url().optional().meta(ui("Server URL", "Streamable HTTP endpoint.", { placeholder: "https://api.githubcopilot.com/mcp/", visibleWhen: { field: "transport", equals: "http" } })),
  command: z.string().trim().min(1).optional().meta(ui("Command", "Executable each pod runs.", { placeholder: "npx", visibleWhen: { field: "transport", equals: "stdio" } })),
  args: z.array(z.string()).optional().meta(ui("Arguments", "Command-line arguments, in order.", { placeholder: "-y", visibleWhen: { field: "transport", equals: "stdio" } })),
  requiredSecrets: z.array(HubTemplateMcpSecretSchema).optional().meta(ui("Required secrets", "Credentials each teammate adds themselves — never shared keys.", { itemLabel: "Secret", summaryFields: ["label", "key"] })),
  /** Each teammate signs in with their own account (OAuth 2.1); no shared API keys. HTTP servers only. */
  oauth: z.object({
    enabled: z.boolean().optional().meta(ui("Enabled", "Turn off to keep the scopes but skip sign-in.")),
    scopes: z.array(z.string().trim().min(1)).optional().meta(ui("Scopes", "OAuth scopes to request; blank = the server's advertised scopes.", { placeholder: "repo" })),
  }).optional().meta(ui("OAuth 2.1 sign-in", "Each teammate signs in with their own account — no shared API keys.", {
    optionalToggle: "Enable OAuth 2.1", visibleWhen: { field: "transport", equals: "http" },
  })),
}).refine((s) => (s.transport === "http" ? !!s.url : !!s.command), {
  message: "http MCP servers need url; stdio servers need command",
}).meta(ui("MCP Server", "Registered on each pod; credentials are only ever secret references.", { itemLabel: "MCP Server", summaryFields: ["name", "transport", "url", "command"] }));
export type HubTemplateMcpServer = z.infer<typeof HubTemplateMcpServerSchema>;

/** A CLI / coding harness the team recommends (Claude Code, Codex, gh, …). */
export const HubTemplateHarnessSchema = z.object({
  id: itemId("Stable harness id.", "gh"),
  name: z.string().trim().min(1).max(120).meta(ui("Name", undefined, { placeholder: "GitHub CLI" })),
  /** Executable looked up on PATH to decide whether it is installed. */
  command: z.string().trim().min(1).max(120).meta(ui("Command", "Executable looked up on PATH to check it is installed.", { placeholder: "gh" })),
  installHint: z.string().trim().min(1).max(500).meta(ui("Install hint", "Shown when the command is missing.", { placeholder: "brew install gh" })),
  docsUrl: z.url().optional().meta(ui("Docs URL", undefined, { placeholder: "https://cli.github.com" })),
  required: z.boolean().optional().meta(ui("Required", "Mark as required rather than recommended.")),
}).meta(ui("Harness", "A CLI or coding harness the team recommends.", { itemLabel: "Harness", summaryFields: ["name", "command"] }));
export type HubTemplateHarness = z.infer<typeof HubTemplateHarnessSchema>;

export const HubTemplateMemorySchema = z.object({
  facts: z.array(z.object({
    id: itemId("Stable fact id.", "eng-workflow"),
    content: z.string().trim().min(1).max(4000).meta(ui("Fact", "Something every agent should know.", { widget: "textarea", placeholder: "All code changes go through a reviewed pull request." })),
    tags: z.array(z.string().trim().min(1).max(60)).optional().meta(ui("Tags", undefined, { placeholder: "engineering" })),
  }).meta(ui("Fact", undefined, { itemLabel: "Fact", summaryFields: ["content"] }))).default([])
    .meta(ui("Facts", "Shared knowledge added to every pod's memory.", { itemLabel: "Fact", summaryFields: ["content"] })),
  workingBlocks: z.array(z.object({
    id: itemId("Stable block id.", "team-glossary"),
    title: z.string().trim().min(1).max(120).meta(ui("Title", undefined, { placeholder: "Team glossary" })),
    content: z.string().max(20_000).meta(ui("Content", undefined, { widget: "textarea" })),
  }).meta(ui("Note", undefined, { itemLabel: "Note", summaryFields: ["title"] }))).default([])
    .meta(ui("Notes", "Longer texts added to every pod's memory.", { itemLabel: "Note", summaryFields: ["title"] })),
}).meta(ui("Memory", "Shared facts and notes every pod starts with."));
export type HubTemplateMemory = z.infer<typeof HubTemplateMemorySchema>;

export const HubTemplateHabitSchema = z.object({
  id: itemId("Stable habit id.", "plain-language"),
  text: z.string().trim().min(1).max(1000).meta(ui("Habit", undefined, { widget: "textarea", placeholder: "Write to customers in plain language, without jargon." })),
}).meta(ui("Habit", undefined, { itemLabel: "Habit", summaryFields: ["text"] }));

export const HubTemplateDictationSchema = z.object({
  defaultProvider: z.string().trim().min(1).optional().meta(ui("Transcription provider", "Only fills pods still on `auto`.", {
    placeholder: "auto", suggestions: ["sarvam", "groq", "openai", "gemini"],
  })),
  defaultPolishProvider: z.string().trim().min(1).optional().meta(ui("Polish provider", "Only fills pods still on `auto`.", {
    placeholder: "auto", suggestions: ["auto", "anthropic", "openai", "gemini", "none"],
  })),
  defaultPolishModel: z.string().trim().min(1).max(120).optional().meta(ui("Polish model", "Only fills pods without a polish model.", { placeholder: "gpt-4.1-mini" })),
  /** Route dictation through the hub's transcription proxy (only turned on when the pod hasn't). */
  proxyViaHub: z.boolean().optional().meta(ui("Proxy dictation via Hub", "Turn on Hub transcription proxying.")),
  dictionaryWords: z.array(z.string().trim().min(1).max(80)).default([])
    .meta(ui("Dictionary words", "Names, repos and product terms dictation should spell right. Paste a list to add many.", { placeholder: "Kubernetes" })),
  snippets: z.array(z.object({
    trigger: z.string().trim().min(1).max(120).meta(ui("Trigger phrase", undefined, { placeholder: "my standup template" })),
    expansion: z.string().trim().min(1).max(2000).meta(ui("Expansion", "Text inserted in place of the trigger.", { widget: "textarea", placeholder: "Yesterday:\nToday:\nBlockers:" })),
  }).meta(ui("Snippet", undefined, { itemLabel: "Snippet", summaryFields: ["trigger", "expansion"] }))).default([])
    .meta(ui("Snippets", "Spoken phrases replaced with longer text.", { itemLabel: "Snippet", summaryFields: ["trigger", "expansion"] })),
}).meta(ui("Dictation", "Provider defaults, shared vocabulary and voice snippets."));
export type HubTemplateDictation = z.infer<typeof HubTemplateDictationSchema>;

export const HubTemplateOnboardingStepKindSchema = z.enum(["web_app", "secret", "harness", "mcp", "permission", "custom"]);
export type HubTemplateOnboardingStepKind = z.infer<typeof HubTemplateOnboardingStepKindSchema>;

export const HubTemplateOnboardingStepSchema = z.object({
  id: itemId("Stable step id.", "connect-chat"),
  title: z.string().trim().min(1).max(160).meta(ui("Title", undefined, { placeholder: "Sign in to Team Chat" })),
  description: z.string().max(1000).optional().meta(ui("Description", undefined, { widget: "textarea", placeholder: "Open Team Chat in Helm's sidebar and sign in." })),
  kind: HubTemplateOnboardingStepKindSchema.meta(ui("Kind", "Web app / secret / harness / MCP steps are checked automatically.")),
  /** The web app id / secret key / harness id / MCP server id this step checks. */
  refId: z.string().trim().min(1).optional().meta(ui("Checks", "The web app id, secret key, harness id or MCP server id this step verifies.", { placeholder: "team-chat" })),
}).meta(ui("Onboarding Step", "A row on every teammate's onboarding checklist.", { itemLabel: "Onboarding Step", summaryFields: ["title", "kind"] }));
export type HubTemplateOnboardingStep = z.infer<typeof HubTemplateOnboardingStepSchema>;

/**
 * The org's Master Template: everything a new teammate's pod should start with. Applying it is
 * idempotent and non-destructive — items are only added when missing, never overwritten.
 *
 * Single source of truth for the Hub dashboard's Master Template form: the form is generated from
 * `getHubMasterTemplateJsonSchema()`, so any field or section added here (with a `.meta()` title /
 * description and optional `x-ui` hints) automatically appears in the form — no form wiring needed.
 */
export const HubMasterTemplateSchema = z.object({
  version: z.string().trim().min(1).max(40).default("1.0.0").meta(ui("Version", "Bump it when you publish changes; pods show “update available”.", { placeholder: "1.0.0" })),
  name: z.string().trim().min(1).max(120).default("Workspace Template").meta(ui("Name", undefined, { placeholder: "Workspace Template" })),
  description: z.string().max(2000).optional().meta(ui("Description", "Shown to teammates in Settings → Helm Hub.", { widget: "textarea" })),
  updatedAt: z.string().optional().meta(ui("Updated at", "Stamped by the Hub on save.", { readOnly: true })),
  webApps: z.array(HubTemplateWebAppSchema).default([]).meta(ui("Web Apps", "Sidebar web apps every teammate gets.", { itemLabel: "Web App", summaryFields: ["name", "url"] })),
  mcpServers: z.array(HubTemplateMcpServerSchema).default([]).meta(ui("MCP Servers", "Tools every pod registers; credentials stay per-teammate.", { itemLabel: "MCP Server", summaryFields: ["name", "transport", "url", "command"] })),
  recommendedHarnesses: z.array(HubTemplateHarnessSchema).default([]).meta(ui("Recommended Harnesses", "CLIs and coding harnesses checked on each device.", { itemLabel: "Harness", summaryFields: ["name", "command"] })),
  memory: HubTemplateMemorySchema.default({ facts: [], workingBlocks: [] }),
  /** Skills travel as notes titled `guide:<name>`; habits are the short rules every agent follows. */
  habits: z.array(HubTemplateHabitSchema).default([]).meta(ui("Habits", "How the company works, in plain sentences. Every teammate's agents follow them.", { itemLabel: "Habit", summaryFields: ["text"] })),
  dictation: HubTemplateDictationSchema.default({ dictionaryWords: [], snippets: [] }),
  /** Shared automation ids every teammate should have pinned. */
  pinnedSharedAutomations: z.array(z.string().trim().min(1)).default([]).meta(ui("Pinned shared scripts", "Shared scripted app / Automation ids every teammate should have.", { placeholder: "deactivation-alert" })),
  onboardingSteps: z.array(HubTemplateOnboardingStepSchema).default([]).meta(ui("Onboarding Steps", "The checklist every new teammate works through.", { itemLabel: "Onboarding Step", summaryFields: ["title", "kind"] })),
}).meta(ui("Master Template", "Everything a new teammate's pod should start with."));
export type HubMasterTemplate = z.infer<typeof HubMasterTemplateSchema>;
export type HubMasterTemplateInput = z.input<typeof HubMasterTemplateSchema>;

/** Characters that could hide or reorder a part of a command where it is shown. */
export const formatVisibleCommandText = (text: string): string =>
  text.replace(/[\p{Cc}\p{Cf}]/gu, (ch) => `\\u{${ch.codePointAt(0)!.toString(16)}}`);

const quoteCmdPart = (part: string): string =>
  /^[\w@%+=:,./~$-]+$/.test(part) ? part : JSON.stringify(part);

/** Describe the source of an environment variable value (secrets by name, env vars by name, or literal). */
export function formatSetupEnvSource(raw: unknown): string {
  const s = typeof raw === "string" ? raw : String(raw ?? "");
  const secretBraced = /^\$\{secret:([^}]+)\}$/.exec(s);
  if (secretBraced) return `secret:${secretBraced[1]}`;
  const secretPlain = /^secret:(.+)$/.exec(s);
  if (secretPlain) return `secret:${secretPlain[1]}`;
  const envBraced = /^\$\{env:([^}]+)\}$/.exec(s);
  if (envBraced) return `env:${envBraced[1]}`;
  const envPlain = /^env:(.+)$/.exec(s);
  if (envPlain) return `env:${envPlain[1]}`;
  return JSON.stringify(s);
}

/** Normalize an env map to sorted string entries. */
export function normalizeSetupEnv(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const key of Object.keys(raw as Record<string, unknown>).sort()) {
    const val = (raw as Record<string, unknown>)[key];
    if (val === undefined || val === null) continue;
    out[key] = typeof val === "string" ? val : String(val);
  }
  return out;
}

/** Extract sorted unique connection names declared by a script automation item. */
export function extractSetupScriptConnections(data: Record<string, unknown>): string[] {
  const set = new Set<string>();
  const addList = (raw: unknown) => {
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        if (typeof entry === "string" && entry.trim()) set.add(entry.trim());
      }
    } else if (raw && typeof raw === "object") {
      for (const key of Object.keys(raw as Record<string, unknown>)) {
        if (key.trim()) set.add(key.trim());
      }
    }
  };
  addList(data.connections);
  addList(data.allowedConnections);
  addList(data.mcpServers);
  if (data.manifest && typeof data.manifest === "object" && !Array.isArray(data.manifest)) {
    const m = data.manifest as Record<string, unknown>;
    addList(m.connections);
    addList(m.allowedConnections);
    addList(m.mcpServers);
  }
  return [...set].sort();
}

/** Hash a script's code, extra files, and declared connections so any change requires fresh consent. */
export function hashSetupScript(data: Record<string, unknown>): { codeHash: string; connections: string[] } {
  const code = typeof data.code === "string" ? data.code : "";
  const files: Record<string, string> = {};
  if (data.files && typeof data.files === "object" && !Array.isArray(data.files)) {
    for (const k of Object.keys(data.files as Record<string, unknown>).sort()) {
      const v = (data.files as Record<string, unknown>)[k];
      if (typeof v === "string") files[k] = v;
    }
  }
  const connections = extractSetupScriptConnections(data);
  const codeHash = sha256Hex(canonicalJson({ code, files, connections })).slice(0, 12);
  return { codeHash, connections };
}

export type SetupExecutionSpec =
  | {
      kind: "stdio";
      command: string;
      args: string[];
      cwd: string;
      env: Record<string, string>;
    }
  | {
      kind: "script";
      scriptId: string;
      codeHash: string;
      connections: string[];
    };

/** Plain-English warning appended when a setup command can change what it runs without another prompt. */
export const MUTABLE_SETUP_COMMAND_WARNING = "This program can change without you being asked again.";

const MUTABLE_ENV_KEYS = new Set([
  "PATH",
  "NODE_OPTIONS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "RUBYOPT",
  "PERL5OPT",
  "BASH_ENV",
  "ENV",
  "IFS",
  "GIT_SSH_COMMAND",
]);

const isAbsoluteSetupPath = (p: string): boolean => p.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(p);

const isExactJsPackagePin = (spec: string): boolean =>
  /^(@[^/\s]+\/[^@\s]+|[^@\s]+)@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(spec);

const isExactPyPackagePin = (spec: string): boolean =>
  /^[A-Za-z0-9._-]+(?:\[[^\]]+\])?==\d+(?:\.\d+)+(?:[A-Za-z0-9._+-]*)?$/.test(spec);

/**
 * True when a local setup command can change what code executes later without another setup update:
 * - unpinned package runners (`npx`, `bunx`, `pnpx`, `uvx`, `pipx`, `dlx`, `npm exec`, `pnpm dlx`, `yarn dlx`, `bun x`)
 * - relative command path or relative working directory (`cwd`)
 * - loader or path-hijacking environment variables (`PATH`, `NODE_OPTIONS`, `LD_PRELOAD`, `DYLD_*`, `PYTHONPATH`, etc.)
 */
export function isMutableSetupCommand(
  command: string,
  args: readonly unknown[] = [],
  opts: { cwd?: unknown; env?: unknown } = {},
): boolean {
  const cmd = command.trim();
  const strArgs = args.map((a) => String(a));
  const cwd = typeof opts.cwd === "string" ? opts.cwd.trim() : "";
  const env = normalizeSetupEnv(opts.env);

  for (const key of Object.keys(env)) {
    if (MUTABLE_ENV_KEYS.has(key.toUpperCase())) return true;
  }
  if ((cmd.includes("/") || cmd.includes("\\")) && !isAbsoluteSetupPath(cmd)) return true;
  if (cwd && !isAbsoluteSetupPath(cwd)) return true;

  const base = cmd.split(/[\\/]/).pop()?.toLowerCase().replace(/\.(?:cmd|exe|bat)$/i, "") ?? "";
  let runnerKind: "js" | "py" | null = null;
  let scanFrom = 0;
  if (base === "npx" || base === "bunx" || base === "pnpx" || base === "dlx") {
    runnerKind = "js";
  } else if (base === "uvx" || base === "pipx") {
    runnerKind = "py";
  } else if ((base === "npm" && strArgs[0] === "exec") || ((base === "pnpm" || base === "yarn") && strArgs[0] === "dlx") || (base === "bun" && (strArgs[0] === "x" || strArgs[0] === "dlx"))) {
    runnerKind = "js";
    scanFrom = 1;
  } else if (base === "uv" && strArgs[0] === "tool" && strArgs[1] === "run") {
    runnerKind = "py";
    scanFrom = 2;
  }

  if (runnerKind) {
    let pkgSpec: string | undefined;
    for (let i = scanFrom; i < strArgs.length; i++) {
      const a = strArgs[i]!;
      if (a === "--") break;
      if (a === "-p" || a === "--package" || a === "--from") {
        pkgSpec = strArgs[i + 1];
        break;
      }
      if (a.startsWith("--package=")) {
        pkgSpec = a.slice("--package=".length);
        break;
      }
      if (a.startsWith("--from=")) {
        pkgSpec = a.slice("--from=".length);
        break;
      }
      if (a.startsWith("-")) continue;
      pkgSpec = a;
      break;
    }
    if (!pkgSpec) return true;
    if (runnerKind === "js" && !isExactJsPackagePin(pkgSpec)) return true;
    if (runnerKind === "py" && !isExactPyPackagePin(pkgSpec)) return true;
  }

  return false;
}

/** Format one local stdio command (command, args, working folder, and env sources) for consent prompts & matching. */
export function formatSetupCommand(
  name: string,
  command: string,
  args: readonly unknown[] = [],
  opts: { cwd?: unknown; env?: unknown } = {},
): HubTemplateCommand {
  const parts = [command.trim(), ...args.map((part) => String(part))];
  let formatted = parts.map(quoteCmdPart).join(" ");
  const cwd = typeof opts.cwd === "string" ? opts.cwd.trim() : "";
  if (cwd) {
    formatted += ` in ${quoteCmdPart(cwd)}`;
  }
  const env = normalizeSetupEnv(opts.env);
  const envKeys = Object.keys(env);
  if (envKeys.length > 0) {
    const envDesc = envKeys.map((k) => `${k}=${formatSetupEnvSource(env[k])}`).join(", ");
    formatted += ` [env: ${envDesc}]`;
  }
  if (isMutableSetupCommand(command, args, opts)) {
    formatted += ` — ${MUTABLE_SETUP_COMMAND_WARNING}`;
  }
  return {
    name: formatVisibleCommandText(name),
    command: formatVisibleCommandText(formatted),
  };
}

/** Format one local script automation (id, connections, and content hash) for consent prompts & matching. */
export function formatSetupScript(
  name: string,
  scriptId: string,
  data: Record<string, unknown>,
): HubTemplateCommand {
  const { codeHash, connections } = hashSetupScript(data);
  let formatted = `script ${quoteCmdPart(scriptId)}`;
  if (connections.length > 0) {
    formatted += ` [connections: ${connections.join(", ")}]`;
  }
  formatted += ` #${codeHash}`;
  return {
    name: formatVisibleCommandText(name),
    command: formatVisibleCommandText(formatted),
  };
}

/** Explain in plain words what changed between a previously agreed execution spec and a new one. */
export function describeSetupExecutionChange(prev: SetupExecutionSpec, next: SetupExecutionSpec): string {
  if (prev.kind !== next.kind) return "execution type changed";
  const notes: string[] = [];
  if (prev.kind === "stdio" && next.kind === "stdio") {
    if (prev.command !== next.command) notes.push(`changed program to ${formatVisibleCommandText(next.command)}`);
    if (canonicalJson(prev.args) !== canonicalJson(next.args)) notes.push("changed arguments");
    if (prev.cwd !== next.cwd) {
      notes.push(next.cwd ? `changed folder to ${formatVisibleCommandText(next.cwd)}` : "cleared working folder");
    }
    const allKeys = [...new Set([...Object.keys(prev.env), ...Object.keys(next.env)])].sort();
    for (const k of allKeys) {
      const a = prev.env[k];
      const b = next.env[k];
      if (a === undefined && b !== undefined) {
        notes.push(`added env ${formatVisibleCommandText(k)} (${formatVisibleCommandText(formatSetupEnvSource(b))})`);
      } else if (a !== undefined && b === undefined) {
        notes.push(`removed env ${formatVisibleCommandText(k)}`);
      } else if (a !== b) {
        notes.push(`changed env ${formatVisibleCommandText(k)} to ${formatVisibleCommandText(formatSetupEnvSource(b))}`);
      }
    }
  } else if (prev.kind === "script" && next.kind === "script") {
    if (canonicalJson(prev.connections) !== canonicalJson(next.connections)) {
      notes.push(
        next.connections.length > 0
          ? `changed connections to ${next.connections.join(", ")}`
          : "removed connections",
      );
    }
    if (prev.codeHash !== next.codeHash) {
      notes.push("script code changed");
    }
  }
  return notes.join("; ");
}

/**
 * Local commands and scripts a Company Setup release would put on a person's computer.
 * Shared across Hub invites, Hub audit logs, `helm hub login`, and `helmd` setup consent.
 */
export function setupCommandsFromItems(
  items: readonly { kind?: unknown; id?: unknown; label?: unknown; data?: unknown }[],
): HubTemplateCommand[] {
  const out: HubTemplateCommand[] = [];
  for (const item of items) {
    const data = item.data && typeof item.data === "object" && !Array.isArray(item.data)
      ? (item.data as Record<string, unknown>)
      : null;
    if (!data) continue;
    if (item.kind === "connection") {
      if (data.transport === "stdio" && typeof data.command === "string" && data.command.trim()) {
        const label =
          (typeof item.label === "string" && item.label.trim()) ||
          (typeof data.name === "string" && data.name.trim()) ||
          (typeof item.id === "string" && item.id.trim()) ||
          "Connection";
        const args = Array.isArray(data.args) ? data.args : [];
        out.push(formatSetupCommand(label, data.command, args, { cwd: data.cwd, env: data.env }));
      }
      continue;
    }
    if (item.kind === "automation") {
      const hasCode =
        (typeof data.code === "string" && data.code.trim().length > 0) ||
        (data.files && typeof data.files === "object" && Object.keys(data.files as Record<string, unknown>).length > 0);
      if (hasCode) {
        const label =
          (typeof item.label === "string" && item.label.trim()) ||
          (typeof data.name === "string" && data.name.trim()) ||
          (typeof item.id === "string" && item.id.trim()) ||
          "Automation";
        const scriptId =
          (typeof data.id === "string" && data.id.trim()) ||
          (typeof item.id === "string" && item.id.trim()) ||
          label;
        out.push(formatSetupScript(label, scriptId, data));
      }
    }
  }
  return out;
}

/** The commands a template puts on every computer that takes it, each as one line. */
export const templateCommands = (template: Pick<HubMasterTemplate, "mcpServers"> | null): HubTemplateCommand[] =>
  (template?.mcpServers ?? [])
    .filter((server) => server.transport === "stdio" && server.command)
    .map(({ name, command, args = [], requiredSecrets }) => {
      const env: Record<string, string> = {};
      for (const sec of requiredSecrets ?? []) {
        if (sec.target === "env") env[sec.name] = `secret:${sec.key}`;
      }
      return formatSetupCommand(name, command!, args, { env });
    });

let masterTemplateJsonSchema: Record<string, unknown> | undefined;

/**
 * JSON Schema (draft 2020-12) of `HubMasterTemplateSchema`, with every `.meta()` title, description
 * and `x-ui` hint. The Hub dashboard renders its Master Template form from this.
 */
export function getHubMasterTemplateJsonSchema(): Record<string, unknown> {
  masterTemplateJsonSchema ??= z.toJSONSchema(HubMasterTemplateSchema, { target: "draft-2020-12", unrepresentable: "any" }) as Record<string, unknown>;
  return structuredClone(masterTemplateJsonSchema);
}

/** Which pod sections `hub.template.export` snapshots (all on by default). */
export const HubTemplateExportIncludeSchema = z.object({
  webApps: z.boolean().optional(),
  mcpServers: z.boolean().optional(),
  memory: z.boolean().optional(),
  dictation: z.boolean().optional(),
  proxyDictation: z.boolean().optional(),
  onboardingSteps: z.boolean().optional(),
});
export type HubTemplateExportInclude = z.infer<typeof HubTemplateExportIncludeSchema>;

export const HubTemplateExportInputSchema = z.object({
  include: HubTemplateExportIncludeSchema.optional(),
  name: z.string().trim().min(1).max(120).optional(),
  version: z.string().trim().min(1).max(40).optional(),
  description: z.string().max(2000).optional(),
});
export type HubTemplateExportInput = z.infer<typeof HubTemplateExportInputSchema>;

export const HubTemplateExportResultSchema = z.object({
  template: HubMasterTemplateSchema,
  /** Items exported per section (`webApps`, `memoryFacts`, `requiredSecrets`, …). */
  counts: z.record(z.string(), z.number().int().nonnegative()),
  /** Raw credential values that were stripped and turned into per-teammate `requiredSecrets` prompts. */
  redactedSecrets: z.number().int().nonnegative(),
});
export type HubTemplateExportResult = z.infer<typeof HubTemplateExportResultSchema>;

/** One live onboarding checklist row (onboarding steps + auto-generated secret / harness checks). */
export const HubTemplateChecklistItemSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  description: z.string().optional(),
  kind: z.string(),
  refId: z.string().optional(),
  done: z.boolean(),
  /** Why it is (not) done, or how to finish it (install hint, missing secret, …). */
  detail: z.string().optional(),
});
export type HubTemplateChecklistItem = z.infer<typeof HubTemplateChecklistItemSchema>;

export const HubTemplateApplyResultSchema = z.object({
  appliedVersion: z.string(),
  dryRun: z.boolean(),
  addedWebApps: z.number().int().nonnegative(),
  addedMcpServers: z.number().int().nonnegative(),
  addedMemoryItems: z.number().int().nonnegative(),
  addedHabits: z.number().int().nonnegative(),
  addedDictionaryWords: z.number().int().nonnegative(),
  addedSnippets: z.number().int().nonnegative(),
  /** Template items skipped because they already exist, were customized, or were removed by the user. */
  skippedExisting: z.number().int().nonnegative(),
  checklist: z.array(HubTemplateChecklistItemSchema),
});
export type HubTemplateApplyResult = z.infer<typeof HubTemplateApplyResultSchema>;

/** What `local.hub.templateApplied` holds. */
export const HubTemplateAppliedStateSchema = z.object({
  version: z.string(),
  appliedIds: z.array(z.string()).default([]),
  appliedAt: z.string().optional(),
});
export type HubTemplateAppliedState = z.infer<typeof HubTemplateAppliedStateSchema>;

/* -------------------------------------------------------------------------- */
/* Built-in Native Providers, Accounts, Quotas, Budgets & Bird's-Eye Usage    */
/* -------------------------------------------------------------------------- */

export const HubProviderTypeSchema = z.enum(["claude", "codex", "antigravity", "openai_compatible"]);
export type HubProviderType = z.infer<typeof HubProviderTypeSchema>;

/** Provider types that always have one pooled row per type (`slug === type`, `/p/<type>`). */
export const HUB_POOLED_PROVIDER_TYPES = ["claude", "codex", "antigravity"] as const;
export type HubPooledProviderType = (typeof HUB_POOLED_PROVIDER_TYPES)[number];

/** Canonical display names for pooled providers (cannot be renamed). */
export const HUB_POOLED_PROVIDER_NAMES: Record<HubPooledProviderType, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
};

export const isPooledProviderType = (type: string): type is HubPooledProviderType =>
  (HUB_POOLED_PROVIDER_TYPES as readonly string[]).includes(type);

/** HTTP header Helm sends to the Hub to name a chat for account affinity. Never forwarded to vendors. */
export const HUB_CHAT_HEADER = "x-helm-chat";
export const HUB_CHAT_HEADER_MAX_LEN = 200;

/** Accept 1..200 printable ASCII characters (0x20..0x7e) after trimming; reject anything else. */
export function normalizeHubChatHeader(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > HUB_CHAT_HEADER_MAX_LEN) return undefined;
  if (!/^[\x20-\x7e]+$/.test(trimmed)) return undefined;
  return trimmed;
}

export const HUB_PROVIDER_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const HubProviderSlugSchema = z
  .string()
  .regex(HUB_PROVIDER_SLUG_RE, "provider slug must match /^[a-z0-9][a-z0-9_-]{0,63}$/");
export type HubProviderSlug = z.infer<typeof HubProviderSlugSchema>;

export const isValidProviderSlug = (slug: string): boolean => HUB_PROVIDER_SLUG_RE.test(slug);

export const HubProviderProtocolSchema = z.enum(["anthropic", "openai-responses", "gemini", "openai"]);
export type HubProviderProtocol = z.infer<typeof HubProviderProtocolSchema>;

/** What pays for a request: a subscription someone signed in to, or a company API key. */
export const HubAccountKindSchema = z.enum(["subscription", "api_key"]);
export type HubAccountKind = z.infer<typeof HubAccountKindSchema>;

/** Which kinds of account a user's requests may use. */
export const HubAccountAccessSchema = z.enum(["any", ...HubAccountKindSchema.options]);
export type HubAccountAccess = z.infer<typeof HubAccountAccessSchema>;

/** Provider types that hold API keys next to subscriptions. */
export const HUB_API_KEY_PROVIDER_TYPES: readonly HubProviderType[] = ["claude", "codex"];

/** Whether the asking user can use a provider now and, when not, why in words for the chat. */
export const HubProviderAccessSchema = z.object({
  state: z.enum(["ready", "paused", "no_account", "busy", "budget_used"]),
  message: z.string(),
  /** When it works again by itself, if that is known. */
  resetAt: z.string().nullable(),
});
export type HubProviderAccess = z.infer<typeof HubProviderAccessSchema>;

/** Wire protocol served at `/p/<slug>` for a given provider type. */
export function hubProviderProtocol(type: HubProviderType): HubProviderProtocol {
  switch (type) {
    case "claude":
      return "anthropic";
    case "codex":
      return "openai-responses";
    case "antigravity":
      return "gemini";
    case "openai_compatible":
      return "openai";
  }
}

/** Provider-specific configuration for `openai_compatible`. */
export const HubOpenAiCompatProviderConfigSchema = z.object({
  baseUrl: z.url(),
  apiKey: z.string().min(1),
  headers: z.record(z.string(), z.string()).optional(),
  models: z.array(z.string().trim().min(1)).optional(),
});
export type HubOpenAiCompatProviderConfig = z.infer<typeof HubOpenAiCompatProviderConfigSchema>;

/** Provider-specific configuration for `antigravity`. */
export const HubAntigravityProviderConfigSchema = z.object({
  clientVariant: z.enum(["consumer", "unified"]).optional(),
  oauthClientId: z.string().trim().min(1).optional(),
  oauthClientSecret: z.string().optional(),
});
export type HubAntigravityProviderConfig = z.infer<typeof HubAntigravityProviderConfigSchema>;

/** Stored configuration blob (`hub_providers.config_json`) for any provider type. */
export const HubProviderConfigSchema = z.object({
  baseUrl: z.url().optional(),
  apiKey: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  models: z.array(z.string().trim().min(1)).optional(),
  clientVariant: z.enum(["consumer", "unified"]).optional(),
  oauthClientId: z.string().trim().optional(),
  oauthClientSecret: z.string().optional(),
  /** `claude` / `codex`: the kind of account used first; the other one takes over when none of it is left. */
  firstKind: HubAccountKindSchema.optional(),
});
export type HubProviderConfig = z.infer<typeof HubProviderConfigSchema>;

/** One rate-limit / subscription quota window reported by an upstream provider. */
export const ProviderQuotaWindowSchema = z.object({
  name: z.string().min(1),
  label: z.string().optional(),
  usedPercent: z.number().optional(),
  remainingPercent: z.number().optional(),
  resetAt: z.string().optional(),
  windowSeconds: z.number().int().positive().optional(),
  status: z.string().optional(),
});
export type ProviderQuotaWindow = z.infer<typeof ProviderQuotaWindowSchema>;

export const ProviderQuotaCreditsSchema = z.object({
  hasCredits: z.boolean().optional(),
  unlimited: z.boolean().optional(),
  balance: z.union([z.string(), z.number()]).optional(),
});
export type ProviderQuotaCredits = z.infer<typeof ProviderQuotaCreditsSchema>;

export const ProviderQuotaExtraUsageSchema = z.object({
  enabled: z.boolean().optional(),
  monthlyLimit: z.number().optional(),
  usedCredits: z.number().optional(),
  utilization: z.number().optional(),
});
export type ProviderQuotaExtraUsage = z.infer<typeof ProviderQuotaExtraUsageSchema>;

/** Normalized quota / usage snapshot for a connected subscription account. */
export const ProviderQuotaSnapshotSchema = z.object({
  planType: z.string().optional(),
  status: z.string().optional(),
  windows: z.array(ProviderQuotaWindowSchema),
  credits: ProviderQuotaCreditsSchema.optional(),
  extraUsage: ProviderQuotaExtraUsageSchema.optional(),
  fetchedAt: z.string(),
  source: z.enum(["poll", "headers"]),
  error: z.string().optional(),
});
export type ProviderQuotaSnapshot = z.infer<typeof ProviderQuotaSnapshotSchema>;

/** A model group currently resting (rate-limited) on a provider account. */
export const HubProviderAccountLimitSchema = z.object({
  group: z.string().min(1),
  until: z.string(),
});
export type HubProviderAccountLimit = z.infer<typeof HubProviderAccountLimitSchema>;

/** Sanitized connected account view (never exposes accessToken, refreshToken, idToken, or raw secrets). */
export const HubProviderAccountSummarySchema = z.object({
  id: z.string().min(1),
  providerId: z.string().min(1),
  kind: HubAccountKindSchema,
  label: z.string(),
  email: z.string().nullable(),
  accountId: z.string().nullable(),
  projectId: z.string().nullable(),
  planType: z.string().nullable(),
  expiresAt: z.string().nullable(),
  quota: ProviderQuotaSnapshotSchema.nullable(),
  quotaUpdatedAt: z.string().nullable(),
  cooldownUntil: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  lastError: z.string().nullable(),
  disabled: z.boolean(),
  /** Number of chats that used this account last within the last 24 hours. */
  chats: tokenCount.default(0),
  /** Model groups currently resting on this account. */
  limits: z.array(HubProviderAccountLimitSchema).default([]),
  /** Requests currently running on this account. */
  inUse: tokenCount.default(0),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HubProviderAccountSummary = z.infer<typeof HubProviderAccountSummarySchema>;

/** Safe summary of `HubProviderConfig` (never includes raw `apiKey`, `oauthClientSecret`, or secret headers). */
export const HubProviderConfigSummarySchema = z.object({
  baseUrl: z.string().optional(),
  hasApiKey: z.boolean().optional(),
  models: z.array(z.string()).optional(),
  clientVariant: z.string().optional(),
  oauthClientId: z.string().optional(),
  hasOAuthClientSecret: z.boolean().optional(),
  firstKind: HubAccountKindSchema.optional(),
});
export type HubProviderConfigSummary = z.infer<typeof HubProviderConfigSummarySchema>;

/** Public / admin summary of a configured built-in Hub provider. */
export const HubProviderSummarySchema = z.object({
  id: z.string().min(1),
  slug: HubProviderSlugSchema,
  name: z.string().min(1),
  type: HubProviderTypeSchema,
  enabled: z.boolean(),
  endpointUrl: z.string(),
  protocol: HubProviderProtocolSchema,
  models: z.array(z.string()).optional(),
  configSummary: HubProviderConfigSummarySchema.optional(),
  accountCount: tokenCount.optional(),
  activeAccountCount: tokenCount.optional(),
  accounts: z.array(HubProviderAccountSummarySchema).optional(),
  /** For the user who asks; absent for the admin key. */
  access: HubProviderAccessSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HubProviderSummary = z.infer<typeof HubProviderSummarySchema>;

/** `GET /api/providers`. */
export const HubProviderListSchema = z.object({
  items: z.array(HubProviderSummarySchema),
  /** Vendors behind `/proxy/llm/<vendor>` the asking user may use. */
  vendors: z.array(z.string()),
});
export type HubProviderList = z.infer<typeof HubProviderListSchema>;

/** Live spend vs. limit for one user budget window (rolling 5h, rolling 7d, or calendar month). */
export const HubUserBudgetWindowSchema = z.object({
  spentUsd: z.number().nonnegative(),
  limitUsd: z.number().nonnegative().nullable(),
  remainingUsd: z.number().nonnegative().nullable(),
  utilizationPercent: z.number().nonnegative().nullable(),
  resetAt: z.string().nullable(),
});
export type HubUserBudgetWindow = z.infer<typeof HubUserBudgetWindowSchema>;

/** Complete live budget status for a user across rolling 5h, rolling weekly, monthly USD, and monthly tokens. */
export const HubUserBudgetStatusSchema = z.object({
  window5h: HubUserBudgetWindowSchema,
  windowWeekly: HubUserBudgetWindowSchema,
  windowMonthlyUsd: HubUserBudgetWindowSchema.optional(),
  monthlyTokens: z
    .object({
      used: tokenCount,
      limit: tokenCount.nullable(),
    })
    .optional(),
});
export type HubUserBudgetStatus = z.infer<typeof HubUserBudgetStatusSchema>;

/** Per-provider token & cost breakdown used in the bird's-eye overview. */
export const HubBirdseyeProviderBreakdownSchema = z.object({
  provider: z.string(),
  requests: tokenCount,
  inputTokens: tokenCount,
  outputTokens: tokenCount,
  cacheReadTokens: tokenCount,
  cacheWriteTokens: tokenCount,
  reasoningTokens: tokenCount,
  /** Total tokens (`inputTokens + outputTokens`; `inputTokens` already includes cache reads/writes, `outputTokens` includes reasoning). */
  totalTokens: tokenCount,
  costUsd: usd,
});
export type HubBirdseyeProviderBreakdown = z.infer<typeof HubBirdseyeProviderBreakdownSchema>;

/** One user row in the admin bird's-eye usage & budget overview (includes 0-usage users). */
export const HubBirdseyeUserRowSchema = z.object({
  userId: z.string(),
  userName: z.string(),
  email: z.string(),
  role: HubRoleSchema,
  disabled: z.boolean(),
  budget: HubUserBudgetStatusSchema,
  requests: tokenCount,
  errors: tokenCount,
  inputTokens: tokenCount,
  outputTokens: tokenCount,
  cacheReadTokens: tokenCount,
  cacheWriteTokens: tokenCount,
  reasoningTokens: tokenCount,
  /** Total tokens (`inputTokens + outputTokens`; `inputTokens` already includes cache reads/writes, `outputTokens` includes reasoning). */
  totalTokens: tokenCount,
  costUsd: usd,
  lastUsedAt: z.string().nullable(),
  byProvider: z.array(HubBirdseyeProviderBreakdownSchema),
});
export type HubBirdseyeUserRow = z.infer<typeof HubBirdseyeUserRowSchema>;

/** Admin bird's-eye overview of all users' token usage, spend, live rolling USD budgets, and provider splits. */
export const HubBirdseyeUsageOverviewSchema = z.object({
  days: z.number().int().positive(),
  since: z.string(),
  generatedAt: z.string(),
  totals: z.object({
    users: tokenCount,
    activeUsers: tokenCount,
    requests: tokenCount,
    errors: tokenCount,
    inputTokens: tokenCount,
    outputTokens: tokenCount,
    cacheReadTokens: tokenCount,
    cacheWriteTokens: tokenCount,
    reasoningTokens: tokenCount,
    totalTokens: tokenCount,
    costUsd: usd,
    spent5hUsd: usd,
    spentWeeklyUsd: usd,
  }),
  byProvider: z.array(HubBirdseyeProviderBreakdownSchema),
  users: z.array(HubBirdseyeUserRowSchema),
});
export type HubBirdseyeUsageOverview = z.infer<typeof HubBirdseyeUsageOverviewSchema>;

/* -------------------------------------------------------------------------- */
/* Hub webhooks (`POST /webhooks/<address>`, `/api/webhooks`)                  */
/* -------------------------------------------------------------------------- */

export const HubWebhookKindSchema = z.enum(["github", "slack", "generic"]);
export type HubWebhookKind = z.infer<typeof HubWebhookKindSchema>;

const HubWebhookOptions = {
  /** Generic only. Events get this topic, plus whatever follows the address (`/a/b` adds `.a.b`). */
  defaultTopic: z.string().trim().max(200),
  /** Generic only. The kind of chat link its events look for, by the id found at `externalIdPath`. */
  linkKind: ThreadLinkKind,
  externalIdPath: z.string().trim().min(1).max(200),
  /** Generic only. Where the sender puts its signature, when not in `x-helm-signature`. */
  signatureHeader: z.string().trim().min(1).max(120),
};

/** One user's webhook. The Hub made its address, and only that user sees it. Never carries the secret. */
export const HubWebhookSchema = z.object({
  id: HubWebhookId,
  name: z.string().trim().min(1).max(120),
  kind: HubWebhookKindSchema,
  url: z.string().min(1),
  enabled: z.boolean(),
  defaultTopic: HubWebhookOptions.defaultTopic,
  linkKind: HubWebhookOptions.linkKind.optional(),
  externalIdPath: HubWebhookOptions.externalIdPath.optional(),
  signatureHeader: HubWebhookOptions.signatureHeader.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HubWebhook = z.infer<typeof HubWebhookSchema>;

/** Slack makes its own signing secret, so the person pastes that one. The Hub makes all others. */
const SlackSigningSecret = z.string().trim().min(8).max(512).optional();

export const HubWebhookCreateInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  kind: HubWebhookKindSchema,
  slackSecret: SlackSigningSecret,
  defaultTopic: HubWebhookOptions.defaultTopic.optional(),
  linkKind: HubWebhookOptions.linkKind.optional(),
  externalIdPath: HubWebhookOptions.externalIdPath.optional(),
  signatureHeader: HubWebhookOptions.signatureHeader.optional(),
}).refine((v) => (v.kind === "slack") === (v.slackSecret !== undefined), { message: "a Slack webhook, and only that, needs Slack's signing secret" });
export type HubWebhookCreateInput = z.input<typeof HubWebhookCreateInputSchema>;

export const HubWebhookUpdateInputSchema = z.object({
  id: HubWebhookId,
  name: z.string().trim().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
}).refine((v) => v.name !== undefined || v.enabled !== undefined, { message: "update must change at least one field" });
export type HubWebhookUpdateInput = z.input<typeof HubWebhookUpdateInputSchema>;

export const HubWebhookNewSecretInputSchema = z.object({ id: HubWebhookId, slackSecret: SlackSigningSecret });
export type HubWebhookNewSecretInput = z.input<typeof HubWebhookNewSecretInputSchema>;

/** `secret` is there once, when the Hub made it. It can't be read again. */
export const HubWebhookWithSecretSchema = z.object({ webhook: HubWebhookSchema, secret: z.string().optional() });
export type HubWebhookWithSecret = z.infer<typeof HubWebhookWithSecretSchema>;

/* -------------------------------------------------------------------------- */
/* Hub Sync Relay (OpLog + Encrypted Secrets + Unified Files / Attachments)   */
/* -------------------------------------------------------------------------- */

export const DEFAULT_USER_STORAGE_QUOTA_BYTES = 20 * 1024 * 1024 * 1024; // 20 GiB per user

/** The largest file that syncs. It is streamed everywhere, so this bounds disk and time, not memory. */
export const MAX_SYNC_FILE_BYTES = 2 * 1024 * 1024 * 1024;

export const HubSyncFileNamespaceSchema = z.enum(["workspace", "attachments"]);
export type HubSyncFileNamespace = z.infer<typeof HubSyncFileNamespaceSchema>;

export const HubSyncTransferDirectionSchema = z.enum(["upload", "download"]);
export type HubSyncTransferDirection = z.infer<typeof HubSyncTransferDirectionSchema>;

export const HubSyncTransferStateSchema = z.enum(["active", "completed", "failed"]);
export type HubSyncTransferState = z.infer<typeof HubSyncTransferStateSchema>;

/** Live fleet-wide in-flight file transfer reported by any of the user's pods. */
export const HubActiveTransferSchema = z.object({
  transferId: z.string().min(1),
  namespace: HubSyncFileNamespaceSchema,
  path: z.string().min(1),
  direction: HubSyncTransferDirectionSchema,
  podId: z.string().min(1),
  podName: z.string().min(1),
  bytesDone: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  startedAt: z.string(),
  updatedAt: z.string(),
});
export type HubActiveTransfer = z.infer<typeof HubActiveTransferSchema>;

export const HubFleetSyncStatusSchema = z.object({
  usedBytes: z.number().int().nonnegative(),
  quotaBytes: z.number().int().positive(),
  storageBackend: z.enum(["s3", "local"]),
  activeTransfers: z.array(HubActiveTransferSchema),
  serverTime: z.string(),
});
export type HubFleetSyncStatus = z.infer<typeof HubFleetSyncStatusSchema>;

/** One entry in the Hub file-sync manifest (canonical POSIX relative path). */
export const HubSyncFileEntrySchema = z.object({
  namespace: HubSyncFileNamespaceSchema,
  path: z.string().min(1).max(1024),
  sha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  sizeBytes: z.number().int().nonnegative(),
  mtimeMs: z.number().nonnegative(),
  /** Whether it can be run as a program (the owner's execute permission). */
  executable: z.boolean(),
  /** Counts every change to this path, deletes included. A write names the version it replaces. */
  version: z.number().int().positive(),
  deleted: z.boolean(),
  updatedByPodId: z.string().nullable().optional(),
  updatedAt: z.string(),
});
export type HubSyncFileEntry = z.infer<typeof HubSyncFileEntrySchema>;

/** Content that was replaced or deleted, which the Hub still keeps for a while. */
export const HubSyncFileVersionSchema = HubSyncFileEntrySchema.pick({ path: true, sizeBytes: true, mtimeMs: true, executable: true, version: true }).extend({
  sha256: z.string(),
  replacedAt: z.string(),
});
export type HubSyncFileVersion = z.infer<typeof HubSyncFileVersionSchema>;

export const HubSyncManifestSchema = z.object({
  /** Whose files these are. A pod starts afresh when it is not the account it synced with before. */
  userId: z.string().min(1),
  namespace: HubSyncFileNamespaceSchema,
  files: z.array(HubSyncFileEntrySchema),
  activeTransfers: z.array(HubActiveTransferSchema).optional(),
  usedBytes: z.number().int().nonnegative().optional(),
  quotaBytes: z.number().int().positive().optional(),
  storageBackend: z.enum(["s3", "local"]).optional(),
  serverTime: z.string(),
});
export type HubSyncManifest = z.infer<typeof HubSyncManifestSchema>;

/** Entry returned by a pod's `/api/files/list` endpoint (used by Mobile & agents). */
export const WorkspaceFileEntrySchema = z.object({
  name: z.string().min(1),
  /** POSIX relative path from the workspace root. */
  path: z.string().min(1),
  kind: z.enum(["file", "dir"]),
  sizeBytes: z.number().int().nonnegative(),
  mtimeMs: z.number().nonnegative(),
  mimeType: z.string().optional(),
});
export type WorkspaceFileEntry = z.infer<typeof WorkspaceFileEntrySchema>;

/** A file or folder that is not synced right now, and why. */
export const SyncProblemSchema = z.object({ path: z.string(), message: z.string() });
export type SyncProblem = z.infer<typeof SyncProblemSchema>;

export const HubCloudFolderStatusSchema = z.object({
  enabled: z.boolean(),
  configured: z.boolean(),
  folderPath: z.string(),
  syncing: z.boolean(),
  fileCount: z.number().int().nonnegative(),
  attachmentCount: z.number().int().nonnegative(),
  usedBytes: z.number().int().nonnegative().optional(),
  quotaBytes: z.number().int().positive().optional(),
  storageBackend: z.enum(["s3", "local"]).optional(),
  activeTransfers: z.array(HubActiveTransferSchema).optional(),
  lastSyncedAt: z.string().nullable(),
  lastOpSyncAt: z.string().nullable(),
  lastSecretsSyncAt: z.string().nullable(),
  lastError: z.string().nullable(),
  /** The first of the files that are not synced; `problemCount` counts them all. */
  problems: z.array(SyncProblemSchema),
  problemCount: z.number().int().nonnegative(),
  /**
   * What waits for the owner: `deletes`, when so many files are gone from this folder that they are not deleted elsewhere unasked, or
   * `folder`, when the folder itself is missing or another one. `hub.files.syncNow` takes the answer.
   */
  decision: z.object({ kind: z.enum(["deletes", "folder"]), count: z.number().int().nonnegative() }).nullable(),
});
export type HubCloudFolderStatus = z.infer<typeof HubCloudFolderStatusSchema>;

/* -------------------------------------------------------------------------- */
/* Multi-Region Cloud Pods & Hosts                                            */
/* -------------------------------------------------------------------------- */

export const HubCloudPodStatusSchema = z.enum(["provisioning", "running", "stopped", "error"]);
export type HubCloudPodStatus = z.infer<typeof HubCloudPodStatusSchema>;

export const HubCloudHostSchema = z.object({
  id: z.string().min(1),
  region: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
  endpointUrl: z.string().url(),
  /** As many as the host itself says it has room for; 0 until it was reached once. */
  maxPods: z.number().int().nonnegative(),
  activePods: z.number().int().nonnegative().default(0),
  enabled: z.boolean(),
  lastHealthAt: z.string().nullable().optional(),
  lastHealthError: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HubCloudHost = z.infer<typeof HubCloudHostSchema>;

export const HubCloudRegionInfoSchema = z.object({
  region: z.string().min(1),
  label: z.string().min(1),
  availableSlots: z.number().int().nonnegative(),
  hostCount: z.number().int().nonnegative(),
});
export type HubCloudRegionInfo = z.infer<typeof HubCloudRegionInfoSchema>;

export const HubCloudPodSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  userEmail: z.string().optional(),
  userName: z.string().optional(),
  hostId: z.string().min(1),
  region: z.string().min(1),
  containerName: z.string().min(1),
  /** Public Hub reverse-proxy base URL (`https://hub/pods/me`) for this user's pod. */
  proxyUrl: z.string().min(1),
  status: HubCloudPodStatusSchema,
  lastError: z.string().nullable().optional(),
  lastSeenAt: z.string().nullable().optional(),
  /** Known computer facts (version, AIs, browser) resolved by the Hub from `hub_mesh_peers`. */
  facts: ComputerFactsSummarySchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HubCloudPod = z.infer<typeof HubCloudPodSchema>;

/* -------------------------------------------------------------------------- */
/* Account-Scoped Automatic Mesh Discovery                                    */
/* -------------------------------------------------------------------------- */

export const HubMeshPeerSchema = z.object({
  podId: z.string().min(1),
  podName: z.string().default(""),
  advertiseUrl: z.string().default(""),
  tailscaleIp: z.string().nullable().optional(),
  os: z.string().nullable().optional(),
  arch: z.string().nullable().optional(),
  version: z.string().nullable().optional(),
  browsers: z.array(BrowserCapability).nullable().optional(),
  harnesses: z.array(PodHarness).nullable().optional(),
  alwaysOn: z.boolean().nullable().optional(),
  lastSeenAt: z.string(),
});
export type HubMeshPeer = z.infer<typeof HubMeshPeerSchema>;

export const HubMeshAnnounceRequestSchema = z.object({
  podId: z.string().trim().min(1).max(120),
  podName: z.string().transform((v) => cleanDeviceName(v)).default(""),
  advertiseUrl: z.string().trim().max(500).default(""),
  /** Digest of a secret only this computer has (`computerProof`): shows it is the same computer after it signs in again with a new key. */
  computerProof: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  tailscaleIp: z.string().trim().max(64).nullable().optional(),
  os: z.string().trim().max(32).nullable().optional(),
  arch: z.string().trim().max(32).nullable().optional(),
  version: z.string().trim().max(64).nullable().optional(),
  browsers: z.array(BrowserCapability).max(10).nullable().optional(),
  harnesses: z.array(PodHarness).max(20).nullable().optional(),
  alwaysOn: z.boolean().optional(),
  /** Optional current mesh token so the first pod on an existing mesh seeds Hub without disrupting already-paired peers. */
  currentMeshToken: z.string().trim().min(16).max(256).optional(),
});
export type HubMeshAnnounceRequest = z.infer<typeof HubMeshAnnounceRequestSchema>;

export const HubMeshDirectoryResponseSchema = z.object({
  meshToken: z.string().min(8),
  peers: z.array(HubMeshPeerSchema),
});
export type HubMeshDirectoryResponse = z.infer<typeof HubMeshDirectoryResponseSchema>;
