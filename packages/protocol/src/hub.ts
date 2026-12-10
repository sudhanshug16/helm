import { z } from "zod";

/**
 * Helm Hub — an optional, self-hosted team server a pod can connect to for
 * shared identity, LLM / dictation proxying, webhook fan-out, shared macros,
 * usage accounting, and issue reporting. Every field here crosses the wire
 * between a pod and the hub, so unknown keys are stripped (not rejected) to
 * keep older pods compatible with newer hubs.
 */

/** Synced setting key holding the pod's `HubConfig`. */
export const HUB_SETTING_KEY = "integration.hub";
/** Default secret reference for the hub API key (never stored inline). */
export const DEFAULT_HUB_API_KEY_REF = "secret:hub_api_key";

export const HubConfigSchema = z.object({
  /** Hub base URL (e.g. `https://hub.example.com`); empty when not configured. */
  url: z.string().trim().default(""),
  /** Secret reference (`secret:` / `env:`) to the hub API key. */
  apiKeyRef: z.string().trim().min(1).default(DEFAULT_HUB_API_KEY_REF),
  enabled: z.boolean().default(false),
  /** Route LLM calls through the hub's provider proxy (central keys + accounting). */
  proxyLlm: z.boolean().default(false),
  /** Route dictation transcription through the hub's proxy. */
  proxyDictation: z.boolean().default(false),
  syncIntervalSec: z.number().int().positive().default(30),
  eventPollIntervalSec: z.number().int().positive().default(10),
  maxEventsPerBatch: z.number().int().positive().default(10),
  maxEventsPerMinute: z.number().int().positive().default(30),
  /** Stable device id the hub uses for event claims; generated on first connect. */
  deviceId: z.string().trim().min(1).optional(),
});
export type HubConfig = z.infer<typeof HubConfigSchema>;

/** Partial update for `hub.configure`; `null` clears `deviceId`. */
export const HubConfigPatchSchema = z.object({
  url: z.string().trim().optional(),
  apiKeyRef: z.string().trim().min(1).optional(),
  enabled: z.boolean().optional(),
  proxyLlm: z.boolean().optional(),
  proxyDictation: z.boolean().optional(),
  syncIntervalSec: z.number().int().positive().optional(),
  eventPollIntervalSec: z.number().int().positive().optional(),
  maxEventsPerBatch: z.number().int().positive().optional(),
  maxEventsPerMinute: z.number().int().positive().optional(),
  deviceId: z.string().trim().min(1).nullish(),
});
export type HubConfigPatch = z.infer<typeof HubConfigPatchSchema>;

/** Apply a `HubConfigPatch` to the current config (`deviceId: null` clears it). */
export function mergeHubConfig(current: HubConfig, patch: HubConfigPatch): HubConfig {
  const { deviceId, ...rest } = patch;
  const defined = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
  return HubConfigSchema.parse({
    ...current,
    ...defined,
    deviceId: deviceId === null ? undefined : (deviceId ?? current.deviceId),
  });
}

export const HubRoleSchema = z.enum(["member", "admin"]);
export type HubRole = z.infer<typeof HubRoleSchema>;

/** Who this pod is on the hub, returned by the hub's `whoami`. */
export const HubIdentitySchema = z.object({
  userId: z.string().min(1),
  email: z.string(),
  name: z.string(),
  role: HubRoleSchema,
  /** Per-user token embedded in personal webhook URLs. */
  webhookToken: z.string(),
  webhookBaseUrl: z.string(),
  /** Git remote for the user's personal macros repo. */
  gitUserRepoUrl: z.string(),
  /** Git remote for the org's shared macros repo. */
  gitOrgRepoUrl: z.string(),
  allowedProviders: z.array(z.string()),
  monthlyTokenLimit: z.number().nullable().optional(),
  hubVersion: z.string().optional(),
});
export type HubIdentity = z.infer<typeof HubIdentitySchema>;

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

export const HubEventScopeSchema = z.enum(["personal", "shared"]);
export type HubEventScope = z.infer<typeof HubEventScopeSchema>;

/** A webhook (or other) event the hub queued for this user / org. */
export const HubQueuedEventSchema = z.object({
  /** Monotonic hub-side sequence; pods poll with `after=<seq>`. */
  seq: z.number().int(),
  id: z.string().min(1),
  /** Dotted topic (e.g. `github.pull_request.opened`) matched by macro webhook triggers. */
  topic: z.string().min(1),
  source: z.string(),
  scope: HubEventScopeSchema,
  payload: z.record(z.string(), z.unknown()),
  headers: z.record(z.string(), z.string()),
  dedupeKey: z.string().nullable().optional(),
  receivedAt: z.string(),
});
export type HubQueuedEvent = z.infer<typeof HubQueuedEventSchema>;

/** Claim a shared event for one macro so `once_globally` macros run on exactly one device. */
export const HubEventClaimRequestSchema = z.object({
  macroId: z.string().min(1),
  deviceId: z.string().min(1),
});
export type HubEventClaimRequest = z.infer<typeof HubEventClaimRequestSchema>;

export const HubEventClaimResponseSchema = z.object({
  claimed: z.boolean(),
  /** Device that holds the claim when `claimed` is false. */
  claimedBy: z.string().nullable().optional(),
});
export type HubEventClaimResponse = z.infer<typeof HubEventClaimResponseSchema>;

export const HubNPlusOneSourceSchema = z.enum(["client_loop", "server_meta"]);
export type HubNPlusOneSource = z.infer<typeof HubNPlusOneSourceSchema>;

/**
 * An N+1 pattern detected during a macro run: either the macro called the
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

export const MacroTriggerKindSchema = z.enum(["manual", "webhook", "cron", "ui_render", "ui_action"]);
export type MacroTriggerKind = z.infer<typeof MacroTriggerKindSchema>;

export const MacroRunStatusSchema = z.enum(["ok", "error", "budget_exceeded", "cancelled"]);
export type MacroRunStatus = z.infer<typeof MacroRunStatusSchema>;

/** Telemetry a pod reports to the hub after each macro run. */
export const HubMacroRunReportSchema = z.object({
  runId: z.string().min(1),
  macroId: z.string().min(1),
  macroName: z.string(),
  userId: z.string().optional(),
  deviceId: z.string(),
  triggerKind: MacroTriggerKindSchema,
  status: MacroRunStatusSchema,
  startedAt: z.string(),
  finishedAt: z.string(),
  durationMs: z.number().int().nonnegative(),
  mcpCalls: z.number().int().nonnegative(),
  rowsReturned: z.number().int().nonnegative(),
  sqlCount: z.number().int().nonnegative(),
  nPlusOneWarnings: z.array(HubNPlusOneWarningSchema),
  error: z.string().nullable().optional(),
});
export type HubMacroRunReport = z.infer<typeof HubMacroRunReportSchema>;

export const IssueKindSchema = z.enum([
  "backend_n_plus_one",
  "slow_tool",
  "missing_capability",
  "macro_bug",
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
  macroId: z.string().optional(),
  runId: z.string().optional(),
  mcpServerId: z.string().optional(),
  mcpTool: z.string().optional(),
  attachments: z.array(IssueAttachmentSchema).default([]),
});
export type IssueReportInput = z.infer<typeof IssueReportInputSchema>;

export const IssueReportSchema = IssueReportInputSchema.extend({
  id: z.string().min(1),
  userId: z.string().optional(),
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
});
export type HubUsageSummaryRow = z.infer<typeof HubUsageSummaryRowSchema>;
