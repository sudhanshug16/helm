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
  mimeType: z.string().trim().min(1).max(100).default("video/webm"),
  trimStartMs: z.number().int().nonnegative().default(0),
  trimEndMs: z.number().int().nonnegative().optional(),
});
export type HubClipUploadMeta = z.infer<typeof HubClipUploadMetaSchema>;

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

/* -------------------------------------------------------------------------- */
/* Master Template — an org-wide, company-agnostic onboarding & starter bundle */
/* -------------------------------------------------------------------------- */

/** Local (non-replicated) setting recording which template items this pod already applied. */
export const HUB_TEMPLATE_APPLIED_KEY = "local.hub.templateApplied";

const TemplateItemId = z.string().trim().min(1).max(120);

/** A sidebar Web App every teammate should have (Slack, admin console, docs, …). */
export const HubTemplateWebAppSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(60),
  url: z.url(),
  iconUrl: z.string().trim().min(1).max(300).optional(),
  showInTray: z.boolean().optional(),
  silentNotifications: z.boolean().optional(),
});
export type HubTemplateWebApp = z.infer<typeof HubTemplateWebAppSchema>;

/** A starter agent, created by `slug` only when the pod has no agent with that slug. */
export const HubTemplateAgentSchema = z.object({
  slug: z.string().trim().regex(/^[a-z][a-z0-9-]{1,31}$/, "slug must be lowercase letters, digits and dashes (2-32 chars)"),
  name: z.string().trim().min(1).max(80),
  description: z.string().max(500).optional(),
  systemPrompt: z.string().trim().min(1),
  /** Model provider (`anthropic`, `openai`, …); omitted = the pod's default agent model. */
  provider: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).optional(),
  allowedMcpServers: z.array(z.string().trim().min(1)).optional(),
  /** Make this the pod's default agent when it is created and the pod still uses the stock Main agent. */
  setAsDefault: z.boolean().optional(),
});
export type HubTemplateAgent = z.infer<typeof HubTemplateAgentSchema>;

/** An event routing rule whose target is resolved from an agent slug on each pod. */
export const HubTemplateRoutingRuleSchema = z.object({
  id: TemplateItemId,
  name: z.string().trim().min(1).max(120),
  /** A routing source (`slack`, `github`, `webhook`, … or `all`). */
  source: z.string().trim().min(1),
  /** Glob over `"<channelOrRepo>:<summary>"`, e.g. `#support:**`. */
  pattern: z.string().trim().min(1),
  targetAgentSlug: z.string().trim().min(1),
  priority: z.number().int().optional(),
  enabled: z.boolean().optional(),
});
export type HubTemplateRoutingRule = z.infer<typeof HubTemplateRoutingRuleSchema>;

/**
 * A credential an MCP server needs. Each teammate stores their own value under `key` in the pod's
 * secret store; the server config only ever holds the reference (`secret:<key>`, or
 * `${prefix}${secret:<key>}` when a prefix such as `Bearer ` is given).
 */
export const HubTemplateMcpSecretSchema = z.object({
  key: z.string().trim().regex(/^[\w./-]+$/, "secret keys may contain letters, digits, _ . / -").max(120),
  label: z.string().trim().min(1).max(120),
  hint: z.string().max(500).optional(),
  target: z.enum(["header", "env"]),
  /** Header or environment variable name, e.g. `Authorization` or `GITHUB_TOKEN`. */
  name: z.string().trim().min(1).max(120),
  prefix: z.string().max(40).optional(),
});
export type HubTemplateMcpSecret = z.infer<typeof HubTemplateMcpSecretSchema>;

export const HubTemplateMcpServerSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/, "MCP server ids are lowercase letters, digits, _ and - (max 48)"),
  name: z.string().trim().min(1).max(120),
  transport: z.enum(["http", "stdio"]),
  url: z.url().optional(),
  command: z.string().trim().min(1).optional(),
  args: z.array(z.string()).optional(),
  requiredSecrets: z.array(HubTemplateMcpSecretSchema).optional(),
  /** Each teammate signs in with their own account (OAuth 2.1); no shared API keys. HTTP servers only. */
  oauth: z.object({
    enabled: z.boolean().optional(),
    scopes: z.array(z.string().trim().min(1)).optional(),
  }).optional(),
}).refine((s) => (s.transport === "http" ? !!s.url : !!s.command), {
  message: "http MCP servers need url; stdio servers need command",
});
export type HubTemplateMcpServer = z.infer<typeof HubTemplateMcpServerSchema>;

/** A CLI / coding harness the team recommends (Claude Code, Codex, gh, …). */
export const HubTemplateHarnessSchema = z.object({
  id: TemplateItemId,
  name: z.string().trim().min(1).max(120),
  /** Executable looked up on PATH to decide whether it is installed. */
  command: z.string().trim().min(1).max(120),
  installHint: z.string().trim().min(1).max(500),
  docsUrl: z.url().optional(),
  required: z.boolean().optional(),
});
export type HubTemplateHarness = z.infer<typeof HubTemplateHarnessSchema>;

export const HubTemplateMemorySchema = z.object({
  facts: z.array(z.object({
    id: TemplateItemId,
    content: z.string().trim().min(1).max(4000),
    tags: z.array(z.string().trim().min(1).max(60)).optional(),
  })).default([]),
  workingBlocks: z.array(z.object({
    id: TemplateItemId,
    title: z.string().trim().min(1).max(120),
    content: z.string().max(20_000),
  })).default([]),
});
export type HubTemplateMemory = z.infer<typeof HubTemplateMemorySchema>;

export const HubTemplateDictationSchema = z.object({
  defaultProvider: z.string().trim().min(1).optional(),
  defaultPolishProvider: z.string().trim().min(1).optional(),
  defaultPolishModel: z.string().trim().min(1).max(120).optional(),
  /** Route dictation through the hub's transcription proxy (only turned on when the pod hasn't). */
  proxyViaHub: z.boolean().optional(),
  dictionaryWords: z.array(z.string().trim().min(1).max(80)).default([]),
  snippets: z.array(z.object({
    trigger: z.string().trim().min(1).max(120),
    expansion: z.string().trim().min(1).max(2000),
  })).default([]),
});
export type HubTemplateDictation = z.infer<typeof HubTemplateDictationSchema>;

export const HubTemplateOnboardingStepKindSchema = z.enum(["web_app", "secret", "harness", "mcp", "permission", "custom"]);
export type HubTemplateOnboardingStepKind = z.infer<typeof HubTemplateOnboardingStepKindSchema>;

export const HubTemplateOnboardingStepSchema = z.object({
  id: TemplateItemId,
  title: z.string().trim().min(1).max(160),
  description: z.string().max(1000).optional(),
  kind: HubTemplateOnboardingStepKindSchema,
  /** The web app id / secret key / harness id / MCP server id this step checks. */
  refId: z.string().trim().min(1).optional(),
});
export type HubTemplateOnboardingStep = z.infer<typeof HubTemplateOnboardingStepSchema>;

/**
 * The org's Master Template: everything a new teammate's pod should start with. Applying it is
 * idempotent and non-destructive — items are only added when missing, never overwritten.
 */
export const HubMasterTemplateSchema = z.object({
  version: z.string().trim().min(1).max(40).default("1.0.0"),
  name: z.string().trim().min(1).max(120).default("Workspace Template"),
  description: z.string().max(2000).optional(),
  updatedAt: z.string().optional(),
  /** Route direct-API LLM requests through the hub proxy (CLIProxyAPI or vendor keys). Defaults to `dictation.proxyViaHub` when unset; only turned on once per pod. */
  proxyLlm: z.boolean().optional(),
  webApps: z.array(HubTemplateWebAppSchema).default([]),
  agents: z.array(HubTemplateAgentSchema).default([]),
  routingRules: z.array(HubTemplateRoutingRuleSchema).default([]),
  mcpServers: z.array(HubTemplateMcpServerSchema).default([]),
  recommendedHarnesses: z.array(HubTemplateHarnessSchema).default([]),
  memory: HubTemplateMemorySchema.default({ facts: [], workingBlocks: [] }),
  dictation: HubTemplateDictationSchema.default({ dictionaryWords: [], snippets: [] }),
  /** Shared macro ids every teammate should have pinned. */
  pinnedSharedMacros: z.array(z.string().trim().min(1)).default([]),
  onboardingSteps: z.array(HubTemplateOnboardingStepSchema).default([]),
});
export type HubMasterTemplate = z.infer<typeof HubMasterTemplateSchema>;
export type HubMasterTemplateInput = z.input<typeof HubMasterTemplateSchema>;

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
  addedAgents: z.number().int().nonnegative(),
  addedRoutingRules: z.number().int().nonnegative(),
  addedMcpServers: z.number().int().nonnegative(),
  addedMemoryItems: z.number().int().nonnegative(),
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
