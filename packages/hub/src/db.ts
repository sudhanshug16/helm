import { Database } from "bun:sqlite";
import {
  type HubAutomationRunReport,
  type HubBirdseyeProviderBreakdown,
  type HubBirdseyeUsageOverview,
  type HubBirdseyeUserRow,
  type HubEventScope,
  type HubNPlusOneWarning,
  type HubProviderAccountSummary,
  type HubProviderConfig,
  type HubProviderConfigSummary,
  type HubProviderSummary,
  type HubProviderType,
  type HubQueuedEvent,
  type HubRole,
  type HubUsageKind,
  type HubUsageSummaryRow,
  type HubUserBudgetStatus,
  type HubUserBudgetWindow,
  type IssueAttachment,
  type IssueReport,
  type IssueStatus,
  type ProviderQuotaSnapshot,
  HubProviderSlugSchema,
  HubProviderTypeSchema,
  hubProviderProtocol,
  ulid,
} from "@helm/protocol";
import { HubSyncCloudStore } from "./sync-cloud-store";

/**
 * Hub storage: one SQLite file (WAL) holding users, hashed API keys, the
 * durable webhook event queue + per-device cursors + atomic automation claims,
 * automation run telemetry, issue reports, and proxy usage logs.
 */

/** Ordered schema migrations; `PRAGMA user_version` records the last one applied. Exported for upgrade tests. */
export const HUB_MIGRATIONS: readonly { version: number; sql: string }[] = [
  {
    version: 1,
    sql: `
CREATE TABLE hub_users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('member', 'admin')),
  webhook_token TEXT NOT NULL UNIQUE,
  allowed_providers_json TEXT NOT NULL DEFAULT '[]',
  monthly_token_limit INTEGER,
  disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE hub_api_keys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT '',
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  revoked_at TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX hub_api_keys_user ON hub_api_keys(user_id);

CREATE TABLE hub_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  user_id TEXT REFERENCES hub_users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('personal', 'shared')),
  topic TEXT NOT NULL,
  source TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  headers_json TEXT NOT NULL,
  dedupe_key TEXT,
  received_at TEXT NOT NULL
);
CREATE INDEX hub_events_user_seq ON hub_events(user_id, seq);
CREATE INDEX hub_events_scope_seq ON hub_events(scope, seq);
CREATE UNIQUE INDEX hub_events_dedupe ON hub_events(scope, IFNULL(user_id, ''), dedupe_key) WHERE dedupe_key IS NOT NULL;

CREATE TABLE hub_event_cursors (
  user_id TEXT NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  last_ack_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, device_id)
);

CREATE TABLE hub_event_claims (
  macro_id TEXT NOT NULL,
  event_id TEXT NOT NULL REFERENCES hub_events(id) ON DELETE CASCADE,
  claimed_by_user_id TEXT NOT NULL,
  claimed_by_device_id TEXT NOT NULL,
  claimed_at TEXT NOT NULL,
  PRIMARY KEY (macro_id, event_id)
);

CREATE TABLE hub_macro_runs (
  run_id TEXT PRIMARY KEY,
  macro_id TEXT NOT NULL,
  macro_name TEXT NOT NULL,
  user_id TEXT,
  device_id TEXT NOT NULL,
  trigger_kind TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  mcp_calls INTEGER NOT NULL,
  rows_returned INTEGER NOT NULL,
  sql_count INTEGER NOT NULL,
  n_plus_one_count INTEGER NOT NULL DEFAULT 0,
  n_plus_one_json TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  received_at TEXT NOT NULL
);
CREATE INDEX hub_macro_runs_macro ON hub_macro_runs(macro_id, started_at DESC);
CREATE INDEX hub_macro_runs_user ON hub_macro_runs(user_id, started_at DESC);

CREATE TABLE hub_issues (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  device_id TEXT,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  macro_id TEXT,
  run_id TEXT,
  mcp_server_id TEXT,
  mcp_tool TEXT,
  status TEXT NOT NULL CHECK (status IN ('open', 'acknowledged', 'resolved')),
  attachments_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX hub_issues_status ON hub_issues(status, created_at DESC);
CREATE INDEX hub_issues_user ON hub_issues(user_id, created_at DESC);

CREATE TABLE hub_usage_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('llm', 'dictation', 'mcp')),
  provider TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  requests INTEGER NOT NULL DEFAULT 1,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  audio_seconds REAL NOT NULL DEFAULT 0,
  estimated_cost_usd REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX hub_usage_user_time ON hub_usage_logs(user_id, created_at);
CREATE INDEX hub_usage_time ON hub_usage_logs(created_at);
`,
  },
  {
    version: 2,
    sql: `
CREATE TABLE hub_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
  },
  {
    version: 3,
    sql: `
CREATE TABLE hub_clips (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
  pod_clip_id TEXT,
  device_id TEXT,
  share_token TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  width INTEGER,
  height INTEGER,
  mime_type TEXT NOT NULL,
  video_file TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  has_thumbnail INTEGER NOT NULL DEFAULT 0 CHECK (has_thumbnail IN (0, 1)),
  trim_start_ms INTEGER NOT NULL DEFAULT 0,
  trim_end_ms INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX hub_clips_user ON hub_clips(user_id, created_at DESC);
CREATE UNIQUE INDEX hub_clips_pod_clip ON hub_clips(user_id, pod_clip_id) WHERE pod_clip_id IS NOT NULL;
`,
  },
  {
    version: 4,
    sql: `
CREATE TABLE hub_debug_snapshots (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
  uri TEXT NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  markdown TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX hub_debug_snapshots_expiry ON hub_debug_snapshots(expires_at);
CREATE INDEX hub_debug_snapshots_user ON hub_debug_snapshots(user_id, created_at DESC);
`,
  },
  {
    // Rich per-request telemetry for the Usage analytics page. Every column has a
    // default so rows logged before this migration stay valid (and read as "unknown").
    version: 5,
    sql: `
ALTER TABLE hub_usage_logs ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE hub_usage_logs ADD COLUMN cache_write_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE hub_usage_logs ADD COLUMN reasoning_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE hub_usage_logs ADD COLUMN service_tier TEXT NOT NULL DEFAULT '';
ALTER TABLE hub_usage_logs ADD COLUMN upstream TEXT NOT NULL DEFAULT '';
ALTER TABLE hub_usage_logs ADD COLUMN status_code INTEGER NOT NULL DEFAULT 200;
ALTER TABLE hub_usage_logs ADD COLUMN latency_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE hub_usage_logs ADD COLUMN ttft_ms INTEGER;
ALTER TABLE hub_usage_logs ADD COLUMN cache_savings_usd REAL NOT NULL DEFAULT 0;
CREATE INDEX hub_usage_provider_model_time ON hub_usage_logs(provider, model, created_at);
`,
  },
  {
    // Apps & Automations rename: run telemetry, event claims, issues and the
    // Master Template's pinned list move off the retired "macro" naming.
    version: 6,
    sql: `
ALTER TABLE hub_macro_runs RENAME TO hub_automation_runs;
ALTER TABLE hub_automation_runs RENAME COLUMN macro_id TO automation_id;
ALTER TABLE hub_automation_runs RENAME COLUMN macro_name TO automation_name;
DROP INDEX IF EXISTS hub_macro_runs_macro;
DROP INDEX IF EXISTS hub_macro_runs_user;
CREATE INDEX IF NOT EXISTS hub_automation_runs_automation ON hub_automation_runs(automation_id, started_at DESC);
CREATE INDEX IF NOT EXISTS hub_automation_runs_user ON hub_automation_runs(user_id, started_at DESC);

ALTER TABLE hub_event_claims RENAME COLUMN macro_id TO automation_id;

ALTER TABLE hub_issues RENAME COLUMN macro_id TO automation_id;
UPDATE hub_issues SET kind = 'automation_bug' WHERE kind = 'macro_bug';

UPDATE hub_settings
SET value_json = json_remove(
  json_set(value_json, '$.pinnedSharedAutomations', json(json_extract(value_json, '$.pinnedSharedMacros'))),
  '$.pinnedSharedMacros'
)
WHERE json_valid(value_json) AND json_type(value_json, '$.pinnedSharedMacros') = 'array';
`,
  },
  {
    // Native built-in providers + OAuth accounts, per-account usage attribution,
    // and rolling 5h / weekly / monthly USD user budgets.
    version: 7,
    sql: `
ALTER TABLE hub_users ADD COLUMN limit_5h_usd REAL;
ALTER TABLE hub_users ADD COLUMN limit_weekly_usd REAL;
ALTER TABLE hub_users ADD COLUMN limit_monthly_usd REAL;
ALTER TABLE hub_usage_logs ADD COLUMN account_id TEXT;

CREATE TABLE IF NOT EXISTS hub_providers (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hub_provider_accounts (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES hub_providers(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT '',
  email TEXT,
  account_id TEXT,
  project_id TEXT,
  plan_type TEXT,
  access_token TEXT NOT NULL,
  refresh_token TEXT,
  id_token TEXT,
  expires_at TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  quota_json TEXT,
  quota_updated_at TEXT,
  cooldown_until TEXT,
  last_used_at TEXT,
  last_error TEXT,
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_provider_accounts_provider ON hub_provider_accounts(provider_id, disabled);
CREATE INDEX IF NOT EXISTS idx_usage_logs_account ON hub_usage_logs(account_id, created_at);
`,
  },
  {
    // Named durable webhook sources (GitHub, Slack, Generic) + event source attribution.
    version: 8,
    sql: `
CREATE TABLE IF NOT EXISTS hub_webhook_sources (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('github', 'slack', 'generic')),
  scope TEXT NOT NULL CHECK (scope IN ('personal', 'shared')),
  user_id TEXT REFERENCES hub_users(id) ON DELETE CASCADE,
  secret TEXT,
  signature_header TEXT,
  default_topic TEXT NOT NULL DEFAULT '',
  link_kind TEXT,
  external_id_path TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_webhook_sources_user ON hub_webhook_sources(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_webhook_sources_scope ON hub_webhook_sources(scope, enabled);

ALTER TABLE hub_events ADD COLUMN source_id TEXT;
CREATE INDEX IF NOT EXISTS idx_hub_events_source_id ON hub_events(source_id, seq DESC);
`,
  },
  {
    // Allow re-issuing a custom exact API key after a previous copy was revoked by enforcing
    // uniqueness on active (non-revoked) keys only while keeping revoked rows for audit.
    version: 9,
    sql: `
CREATE TABLE hub_api_keys_new (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT '',
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  revoked_at TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL
);
INSERT INTO hub_api_keys_new (id, user_id, label, key_prefix, key_hash, revoked_at, last_used_at, created_at)
SELECT id, user_id, label, key_prefix, key_hash, revoked_at, last_used_at, created_at FROM hub_api_keys;
DROP TABLE hub_api_keys;
ALTER TABLE hub_api_keys_new RENAME TO hub_api_keys;
CREATE INDEX hub_api_keys_user ON hub_api_keys(user_id);
CREATE UNIQUE INDEX hub_api_keys_active_hash ON hub_api_keys(key_hash) WHERE revoked_at IS NULL;
`,
  },
  {
    // Hub data sync relay (OpLog, AES-256-GCM encrypted secrets, unified workspace/attachment files)
    // and multi-region AWS Cloud Pod hosts & per-user cloud pods.
    version: 10,
    sql: `
ALTER TABLE hub_users ADD COLUMN sync_key TEXT;
ALTER TABLE hub_users ADD COLUMN preferred_region TEXT;

CREATE TABLE IF NOT EXISTS hub_sync_ops (
  hub_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
  origin_pod_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  op_id TEXT NOT NULL,
  hlc TEXT NOT NULL,
  kind TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL,
  received_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_hub_sync_ops_unique ON hub_sync_ops(user_id, origin_pod_id, seq);
CREATE INDEX IF NOT EXISTS idx_hub_sync_ops_user_seq ON hub_sync_ops(user_id, hub_seq);

CREATE TABLE IF NOT EXISTS hub_sync_secrets (
  user_id TEXT PRIMARY KEY REFERENCES hub_users(id) ON DELETE CASCADE,
  version INTEGER NOT NULL DEFAULT 1,
  envelope_json TEXT NOT NULL,
  updated_by_pod_id TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hub_sync_files (
  user_id TEXT NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
  namespace TEXT NOT NULL CHECK (namespace IN ('workspace', 'attachments')),
  path TEXT NOT NULL,
  sha256 TEXT,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  mtime_ms INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
  updated_by_pod_id TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, namespace, path)
);
CREATE INDEX IF NOT EXISTS idx_hub_sync_files_user_ns ON hub_sync_files(user_id, namespace, updated_at DESC);

CREATE TABLE IF NOT EXISTS hub_cloud_hosts (
  id TEXT PRIMARY KEY,
  region TEXT NOT NULL,
  label TEXT NOT NULL,
  endpoint_url TEXT NOT NULL UNIQUE,
  agent_token TEXT NOT NULL,
  max_pods INTEGER NOT NULL DEFAULT 40,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_health_at TEXT,
  last_health_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hub_cloud_hosts_region ON hub_cloud_hosts(region, enabled);

CREATE TABLE IF NOT EXISTS hub_cloud_pods (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES hub_users(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL REFERENCES hub_cloud_hosts(id) ON DELETE RESTRICT,
  region TEXT NOT NULL,
  container_name TEXT NOT NULL UNIQUE,
  owner_token TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('provisioning', 'running', 'stopped', 'error')),
  last_error TEXT,
  last_seen_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hub_cloud_pods_host ON hub_cloud_pods(host_id, status);
`,
  },
  {
    // Per-user Hub/S3 storage quota override in bytes (NULL = default 20 GiB).
    version: 11,
    sql: `
ALTER TABLE hub_users ADD COLUMN storage_quota_bytes INTEGER;
`,
  },
  {
    // Automatic account-scoped pod mesh: one canonical mesh token per Hub user + peer directory.
    version: 12,
    sql: `
ALTER TABLE hub_users ADD COLUMN mesh_token TEXT;

CREATE TABLE IF NOT EXISTS hub_mesh_peers (
  user_id TEXT NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
  pod_id TEXT NOT NULL,
  pod_name TEXT NOT NULL DEFAULT '',
  advertise_url TEXT NOT NULL DEFAULT '',
  tailscale_ip TEXT,
  os TEXT,
  arch TEXT,
  version TEXT,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (user_id, pod_id)
);
CREATE INDEX IF NOT EXISTS idx_hub_mesh_peers_user ON hub_mesh_peers(user_id, last_seen_at DESC);
`,
  },
];

export const nowIso = (): string => new Date().toISOString();
export const newHubId = (prefix: string): string => `${prefix}_${ulid()}`;

// ---------------------------------------------------------------------------
// Row ↔ domain types
// ---------------------------------------------------------------------------

export interface HubUser {
  id: string;
  email: string;
  name: string;
  role: HubRole;
  webhookToken: string;
  allowedProviders: string[];
  monthlyTokenLimit: number | null;
  limit5hUsd: number | null;
  limitWeeklyUsd: number | null;
  limitMonthlyUsd: number | null;
  disabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface HubProvider {
  id: string;
  slug: string;
  name: string;
  type: HubProviderType;
  enabled: boolean;
  config: HubProviderConfig;
  createdAt: string;
  updatedAt: string;
}

export interface HubProviderAccount {
  id: string;
  providerId: string;
  label: string;
  email: string | null;
  accountId: string | null;
  projectId: string | null;
  planType: string | null;
  accessToken: string;
  refreshToken: string | null;
  idToken: string | null;
  expiresAt: string | null;
  metadata: Record<string, unknown>;
  quota: ProviderQuotaSnapshot | null;
  quotaUpdatedAt: string | null;
  cooldownUntil: string | null;
  lastUsedAt: string | null;
  lastError: string | null;
  disabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateProviderInput {
  slug: string;
  name: string;
  type: HubProviderType;
  enabled?: boolean | undefined;
  config?: HubProviderConfig | undefined;
}

export interface UpdateProviderPatch {
  slug?: string | undefined;
  name?: string | undefined;
  enabled?: boolean | undefined;
  config?: HubProviderConfig | undefined;
}

export interface CreateProviderAccountInput {
  providerId: string;
  label?: string | undefined;
  email?: string | null | undefined;
  accountId?: string | null | undefined;
  projectId?: string | null | undefined;
  planType?: string | null | undefined;
  accessToken: string;
  refreshToken?: string | null | undefined;
  idToken?: string | null | undefined;
  expiresAt?: string | null | undefined;
  metadata?: Record<string, unknown> | undefined;
  quota?: ProviderQuotaSnapshot | null | undefined;
  quotaUpdatedAt?: string | null | undefined;
  disabled?: boolean | undefined;
}

export interface UpdateProviderAccountTokensPatch {
  accessToken?: string | undefined;
  refreshToken?: string | null | undefined;
  idToken?: string | null | undefined;
  expiresAt?: string | null | undefined;
  email?: string | null | undefined;
  accountId?: string | null | undefined;
  projectId?: string | null | undefined;
  planType?: string | null | undefined;
  metadata?: Record<string, unknown> | undefined;
  clearError?: boolean | undefined;
}

export interface UpdateProviderAccountPatch {
  label?: string | undefined;
  disabled?: boolean | undefined;
  cooldownUntil?: string | null | undefined;
  lastError?: string | null | undefined;
}

export type RollingBudgetWindowKind = "5h" | "7d" | "monthly_usd";

export type RollingBudgetCheckResult =
  | { allowed: true; status: HubUserBudgetStatus }
  | {
      allowed: false;
      window: RollingBudgetWindowKind;
      spentUsd: number;
      limitUsd: number;
      resetAt: string | null;
      retryAfterSeconds: number;
      status: HubUserBudgetStatus;
    };

export interface BirdseyeUsageOptions {
  days?: number | undefined;
  now?: Date | undefined;
}

export interface HubApiKey {
  id: string;
  userId: string;
  label: string;
  prefix: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

/** A shared chat debug snapshot (`/d/<token>`), redacted before it is stored. */
export interface HubDebugSnapshotRecord {
  token: string;
  userId: string;
  uri: string;
  title: string;
  kind: string;
  snapshotJson: string;
  markdown: string;
  createdAt: string;
  expiresAt: string;
}

interface DebugSnapshotRow {
  token: string;
  user_id: string;
  uri: string;
  title: string;
  kind: string;
  snapshot_json: string;
  markdown: string;
  created_at: string;
  expires_at: string;
}

const toDebugSnapshot = (r: DebugSnapshotRow): HubDebugSnapshotRecord => ({
  token: r.token,
  userId: r.user_id,
  uri: r.uri,
  title: r.title,
  kind: r.kind,
  snapshotJson: r.snapshot_json,
  markdown: r.markdown,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
});

/** A stored Hub clip (files live under `<dataDir>/clips/<id>/`). */
export interface HubClipRecord {
  id: string;
  userId: string;
  podClipId: string | null;
  deviceId: string | null;
  shareToken: string;
  title: string;
  durationMs: number;
  width: number | null;
  height: number | null;
  mimeType: string;
  videoFile: string;
  sizeBytes: number;
  hasThumbnail: boolean;
  trimStartMs: number;
  trimEndMs: number | null;
  createdAt: string;
  updatedAt: string;
}

interface ClipRow {
  id: string;
  user_id: string;
  pod_clip_id: string | null;
  device_id: string | null;
  share_token: string;
  title: string;
  duration_ms: number;
  width: number | null;
  height: number | null;
  mime_type: string;
  video_file: string;
  size_bytes: number;
  has_thumbnail: number;
  trim_start_ms: number;
  trim_end_ms: number | null;
  created_at: string;
  updated_at: string;
}

const toClip = (r: ClipRow): HubClipRecord => ({
  id: r.id,
  userId: r.user_id,
  podClipId: r.pod_clip_id,
  deviceId: r.device_id,
  shareToken: r.share_token,
  title: r.title,
  durationMs: r.duration_ms,
  width: r.width,
  height: r.height,
  mimeType: r.mime_type,
  videoFile: r.video_file,
  sizeBytes: r.size_bytes,
  hasThumbnail: r.has_thumbnail === 1,
  trimStartMs: r.trim_start_ms,
  trimEndMs: r.trim_end_ms,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

interface UserRow {
  id: string;
  email: string;
  name: string;
  role: string;
  webhook_token: string;
  allowed_providers_json: string;
  monthly_token_limit: number | null;
  limit_5h_usd: number | null;
  limit_weekly_usd: number | null;
  limit_monthly_usd: number | null;
  disabled: number;
  created_at: string;
  updated_at: string;
}

interface ProviderRow {
  id: string;
  slug: string;
  name: string;
  type: string;
  enabled: number;
  config_json: string;
  created_at: string;
  updated_at: string;
}

interface ProviderAccountRow {
  id: string;
  provider_id: string;
  label: string;
  email: string | null;
  account_id: string | null;
  project_id: string | null;
  plan_type: string | null;
  access_token: string;
  refresh_token: string | null;
  id_token: string | null;
  expires_at: string | null;
  metadata_json: string;
  quota_json: string | null;
  quota_updated_at: string | null;
  cooldown_until: string | null;
  last_used_at: string | null;
  last_error: string | null;
  disabled: number;
  created_at: string;
  updated_at: string;
}

interface KeyRow {
  id: string;
  user_id: string;
  label: string;
  key_prefix: string;
  key_hash: string;
  revoked_at: string | null;
  last_used_at: string | null;
  created_at: string;
}

export const HUB_WEBHOOK_SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;

export type HubWebhookSourceKind = "github" | "slack" | "generic";

/** Internal webhook source row (includes signing secret — never expose directly in API responses). */
export interface HubWebhookSourceRecord {
  id: string;
  slug: string;
  name: string;
  kind: HubWebhookSourceKind;
  scope: HubEventScope;
  userId: string | null;
  secret: string | null;
  signatureHeader: string | null;
  defaultTopic: string;
  linkKind: string | null;
  externalIdPath: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Public webhook source DTO (never returns raw `secret`; exposes `hasSecret` + computed `webhookUrl`). */
export interface HubWebhookSourcePublic {
  id: string;
  slug: string;
  name: string;
  kind: HubWebhookSourceKind;
  scope: HubEventScope;
  userId?: string;
  hasSecret: boolean;
  signatureHeader?: string;
  defaultTopic: string;
  linkKind?: string;
  externalIdPath?: string;
  enabled: boolean;
  webhookUrl: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateWebhookSourceInput {
  slug: string;
  name: string;
  kind: HubWebhookSourceKind;
  scope: HubEventScope;
  userId?: string | null | undefined;
  secret?: string | null | undefined;
  signatureHeader?: string | null | undefined;
  defaultTopic?: string | undefined;
  linkKind?: string | null | undefined;
  externalIdPath?: string | null | undefined;
  enabled?: boolean | undefined;
}

export interface UpdateWebhookSourcePatch {
  name?: string | undefined;
  enabled?: boolean | undefined;
  secret?: string | null | undefined;
  signatureHeader?: string | null | undefined;
  defaultTopic?: string | undefined;
  linkKind?: string | null | undefined;
  externalIdPath?: string | null | undefined;
}

/** Convert an internal webhook source row into a secret-free public DTO. */
export function toPublicWebhookSource(source: HubWebhookSourceRecord, publicUrl: string): HubWebhookSourcePublic {
  const base = publicUrl.replace(/\/+$/, "");
  return {
    id: source.id,
    slug: source.slug,
    name: source.name,
    kind: source.kind,
    scope: source.scope,
    ...(source.userId ? { userId: source.userId } : {}),
    hasSecret: Boolean(source.secret && source.secret.length > 0),
    ...(source.signatureHeader ? { signatureHeader: source.signatureHeader } : {}),
    defaultTopic: source.defaultTopic,
    ...(source.linkKind ? { linkKind: source.linkKind } : {}),
    ...(source.externalIdPath ? { externalIdPath: source.externalIdPath } : {}),
    enabled: source.enabled,
    webhookUrl: `${base}/webhooks/${source.slug}`,
    createdAt: source.createdAt,
    updatedAt: source.updatedAt,
  };
}

interface WebhookSourceRow {
  id: string;
  slug: string;
  name: string;
  kind: string;
  scope: string;
  user_id: string | null;
  secret: string | null;
  signature_header: string | null;
  default_topic: string;
  link_kind: string | null;
  external_id_path: string | null;
  enabled: number;
  created_at: string;
  updated_at: string;
}

const toWebhookSource = (r: WebhookSourceRow): HubWebhookSourceRecord => ({
  id: r.id,
  slug: r.slug,
  name: r.name,
  kind: r.kind === "github" || r.kind === "slack" ? r.kind : "generic",
  scope: r.scope === "shared" ? "shared" : "personal",
  userId: r.user_id,
  secret: r.secret,
  signatureHeader: r.signature_header,
  defaultTopic: r.default_topic,
  linkKind: r.link_kind,
  externalIdPath: r.external_id_path,
  enabled: r.enabled === 1,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

interface EventRow {
  seq: number;
  id: string;
  user_id: string | null;
  scope: string;
  topic: string;
  source: string;
  source_id: string | null;
  payload_json: string;
  headers_json: string;
  dedupe_key: string | null;
  received_at: string;
}

interface RunRow {
  run_id: string;
  automation_id: string;
  automation_name: string;
  user_id: string | null;
  device_id: string;
  trigger_kind: string;
  status: string;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  mcp_calls: number;
  rows_returned: number;
  sql_count: number;
  n_plus_one_json: string;
  error: string | null;
}

interface IssueRow {
  id: string;
  user_id: string | null;
  device_id: string | null;
  kind: string;
  severity: string;
  title: string;
  description: string;
  automation_id: string | null;
  run_id: string | null;
  mcp_server_id: string | null;
  mcp_tool: string | null;
  status: string;
  attachments_json: string;
  created_at: string;
  updated_at: string;
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

const toUser = (r: UserRow): HubUser => ({
  id: r.id,
  email: r.email,
  name: r.name,
  role: r.role === "admin" ? "admin" : "member",
  webhookToken: r.webhook_token,
  allowedProviders: parseJson<string[]>(r.allowed_providers_json, []),
  monthlyTokenLimit: r.monthly_token_limit,
  limit5hUsd: r.limit_5h_usd ?? null,
  limitWeeklyUsd: r.limit_weekly_usd ?? null,
  limitMonthlyUsd: r.limit_monthly_usd ?? null,
  disabled: r.disabled === 1,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toProvider = (r: ProviderRow): HubProvider => ({
  id: r.id,
  slug: r.slug,
  name: r.name,
  type: HubProviderTypeSchema.parse(r.type),
  enabled: r.enabled === 1,
  config: parseJson<HubProviderConfig>(r.config_json, {}),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toProviderAccount = (r: ProviderAccountRow): HubProviderAccount => ({
  id: r.id,
  providerId: r.provider_id,
  label: r.label,
  email: r.email,
  accountId: r.account_id,
  projectId: r.project_id,
  planType: r.plan_type,
  accessToken: r.access_token,
  refreshToken: r.refresh_token,
  idToken: r.id_token,
  expiresAt: r.expires_at,
  metadata: parseJson<Record<string, unknown>>(r.metadata_json, {}),
  quota: r.quota_json ? parseJson<ProviderQuotaSnapshot | null>(r.quota_json, null) : null,
  quotaUpdatedAt: r.quota_updated_at,
  cooldownUntil: r.cooldown_until,
  lastUsedAt: r.last_used_at,
  lastError: r.last_error,
  disabled: r.disabled === 1,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** Strip secret token / metadata material from a provider account row. */
export function sanitizeProviderAccount(account: HubProviderAccount): HubProviderAccountSummary {
  return {
    id: account.id,
    providerId: account.providerId,
    label: account.label,
    email: account.email,
    accountId: account.accountId,
    projectId: account.projectId,
    planType: account.planType,
    expiresAt: account.expiresAt,
    quota: account.quota,
    quotaUpdatedAt: account.quotaUpdatedAt,
    cooldownUntil: account.cooldownUntil,
    lastUsedAt: account.lastUsedAt,
    lastError: account.lastError,
    disabled: account.disabled,
    createdAt: account.createdAt,
    updatedAt: account.updatedAt,
  };
}

/** Produce a secret-free summary of a provider's config (never exposes `apiKey`, `oauthClientSecret`, or `headers`). */
export function summarizeProviderConfig(provider: Pick<HubProvider, "type" | "config">): HubProviderConfigSummary | undefined {
  const out: HubProviderConfigSummary = {};
  if (provider.config.baseUrl) out.baseUrl = provider.config.baseUrl;
  if (provider.type === "openai_compatible" || provider.config.apiKey !== undefined) {
    out.hasApiKey = Boolean(provider.config.apiKey && provider.config.apiKey.length > 0);
  }
  if (provider.config.models && provider.config.models.length > 0) out.models = [...provider.config.models];
  if (provider.config.clientVariant) out.clientVariant = provider.config.clientVariant;
  if (provider.config.oauthClientId) out.oauthClientId = provider.config.oauthClientId;
  if (provider.type === "antigravity" || provider.config.oauthClientSecret !== undefined) {
    out.hasOAuthClientSecret = Boolean(provider.config.oauthClientSecret && provider.config.oauthClientSecret.length > 0);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const toKey = (r: KeyRow): HubApiKey => ({
  id: r.id,
  userId: r.user_id,
  label: r.label,
  prefix: r.key_prefix,
  revokedAt: r.revoked_at,
  lastUsedAt: r.last_used_at,
  createdAt: r.created_at,
});

export interface StoredHubEvent extends HubQueuedEvent {
  userId: string | null;
  sourceId: string | null;
}

const toEvent = (r: EventRow): StoredHubEvent => ({
  seq: r.seq,
  id: r.id,
  userId: r.user_id,
  topic: r.topic,
  source: r.source,
  sourceId: r.source_id ?? null,
  scope: r.scope === "shared" ? "shared" : "personal",
  payload: parseJson<Record<string, unknown>>(r.payload_json, {}),
  headers: parseJson<Record<string, string>>(r.headers_json, {}),
  dedupeKey: r.dedupe_key,
  receivedAt: r.received_at,
});

const toRun = (r: RunRow): HubAutomationRunReport =>
  ({
    runId: r.run_id,
    automationId: r.automation_id,
    automationName: r.automation_name,
    ...(r.user_id ? { userId: r.user_id } : {}),
    deviceId: r.device_id,
    triggerKind: r.trigger_kind,
    status: r.status,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    durationMs: r.duration_ms,
    mcpCalls: r.mcp_calls,
    rowsReturned: r.rows_returned,
    sqlCount: r.sql_count,
    nPlusOneWarnings: parseJson<HubNPlusOneWarning[]>(r.n_plus_one_json, []),
    error: r.error,
  }) as HubAutomationRunReport;

const toIssue = (r: IssueRow): IssueReport =>
  ({
    id: r.id,
    kind: r.kind,
    severity: r.severity,
    title: r.title,
    description: r.description,
    ...(r.automation_id ? { automationId: r.automation_id } : {}),
    ...(r.run_id ? { runId: r.run_id } : {}),
    ...(r.mcp_server_id ? { mcpServerId: r.mcp_server_id } : {}),
    ...(r.mcp_tool ? { mcpTool: r.mcp_tool } : {}),
    ...(r.user_id ? { userId: r.user_id } : {}),
    ...(r.device_id ? { deviceId: r.device_id } : {}),
    attachments: parseJson<IssueAttachment[]>(r.attachments_json, []),
    status: r.status,
    syncedToHub: true,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }) as IssueReport;

/** First instant (UTC) of the month containing `at`. */
export function monthStart(at: Date = new Date()): string {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1)).toISOString();
}

/** First instant (UTC) of the month immediately following `at`. */
export function nextMonthStart(at: Date = new Date()): string {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1)).toISOString();
}

export const WINDOW_5H_MS = 5 * 3_600_000;
export const WINDOW_7D_MS = 7 * 86_400_000;

function buildBudgetWindow(spentRaw: number | null | undefined, limitUsd: number | null, resetAt: string | null): HubUserBudgetWindow {
  const spentUsd = Math.max(0, roundUsd(spentRaw ?? 0));
  if (limitUsd === null) {
    return { spentUsd, limitUsd: null, remainingUsd: null, utilizationPercent: null, resetAt };
  }
  const remainingUsd = Math.max(0, roundUsd(limitUsd - spentUsd));
  const utilizationPercent = limitUsd > 0 ? Math.round((spentUsd / limitUsd) * 10_000) / 100 : spentUsd > 0 ? 100 : 0;
  return { spentUsd, limitUsd, remainingUsd, utilizationPercent, resetAt };
}

function rollingResetAt(oldestSpendAt: string | null | undefined, windowMs: number): string | null {
  if (!oldestSpendAt) return null;
  const parsed = Date.parse(oldestSpendAt);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed + windowMs).toISOString();
}

/** Query the bird's-eye overview directly against `db` (shared by `HubStore` and `usage-analytics.ts`). */
export function queryBirdseyeUsageOverview(db: Database, opts: BirdseyeUsageOptions = {}): HubBirdseyeUsageOverview {
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const days = Math.max(1, Math.min(3650, Math.floor(opts.days ?? 30)));
  const since = new Date(nowMs - days * 86_400_000).toISOString();
  const generatedAt = now.toISOString();
  const cutoff5h = new Date(nowMs - WINDOW_5H_MS).toISOString();
  const cutoff7d = new Date(nowMs - WINDOW_7D_MS).toISOString();
  const monthCutoff = monthStart(now);
  const monthReset = nextMonthStart(now);

  const allUsers = (db.query("SELECT * FROM hub_users ORDER BY created_at ASC").all() as UserRow[]).map(toUser);

  interface UserRangeAgg {
    user_id: string;
    requests: number | null;
    errors: number | null;
    input_tokens: number | null;
    output_tokens: number | null;
    cache_read_tokens: number | null;
    cache_write_tokens: number | null;
    reasoning_tokens: number | null;
    cost: number | null;
    last_used_at: string | null;
  }
  const rangeByUser = new Map<string, UserRangeAgg>();
  for (const r of db
    .query(
      `SELECT user_id, SUM(requests) AS requests,
         SUM(CASE WHEN status_code >= 400 THEN requests ELSE 0 END) AS errors,
         SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
         SUM(cache_read_tokens) AS cache_read_tokens, SUM(cache_write_tokens) AS cache_write_tokens,
         SUM(reasoning_tokens) AS reasoning_tokens, SUM(estimated_cost_usd) AS cost,
         MAX(created_at) AS last_used_at
       FROM hub_usage_logs WHERE created_at >= ? GROUP BY user_id`,
    )
    .all(since) as UserRangeAgg[]) {
    rangeByUser.set(r.user_id, r);
  }

  interface ProviderAgg {
    user_id?: string;
    provider: string;
    requests: number | null;
    input_tokens: number | null;
    output_tokens: number | null;
    cache_read_tokens: number | null;
    cache_write_tokens: number | null;
    reasoning_tokens: number | null;
    cost: number | null;
  }
  const toProviderBreakdown = (r: ProviderAgg): HubBirdseyeProviderBreakdown => {
    const inputTokens = r.input_tokens ?? 0;
    const outputTokens = r.output_tokens ?? 0;
    return {
      provider: r.provider,
      requests: r.requests ?? 0,
      inputTokens,
      outputTokens,
      cacheReadTokens: r.cache_read_tokens ?? 0,
      cacheWriteTokens: r.cache_write_tokens ?? 0,
      reasoningTokens: r.reasoning_tokens ?? 0,
      totalTokens: inputTokens + outputTokens,
      costUsd: roundUsd(r.cost ?? 0),
    };
  };

  const userProviders = new Map<string, HubBirdseyeProviderBreakdown[]>();
  for (const r of db
    .query(
      `SELECT user_id, provider, SUM(requests) AS requests,
         SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
         SUM(cache_read_tokens) AS cache_read_tokens, SUM(cache_write_tokens) AS cache_write_tokens,
         SUM(reasoning_tokens) AS reasoning_tokens, SUM(estimated_cost_usd) AS cost
       FROM hub_usage_logs WHERE created_at >= ?
       GROUP BY user_id, provider
       ORDER BY cost DESC, (SUM(input_tokens) + SUM(output_tokens)) DESC, provider ASC`,
    )
    .all(since) as (ProviderAgg & { user_id: string })[]) {
    const list = userProviders.get(r.user_id) ?? [];
    list.push(toProviderBreakdown(r));
    userProviders.set(r.user_id, list);
  }

  const byProvider = (
    db
      .query(
        `SELECT provider, SUM(requests) AS requests,
           SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
           SUM(cache_read_tokens) AS cache_read_tokens, SUM(cache_write_tokens) AS cache_write_tokens,
           SUM(reasoning_tokens) AS reasoning_tokens, SUM(estimated_cost_usd) AS cost
         FROM hub_usage_logs WHERE created_at >= ?
         GROUP BY provider
         ORDER BY cost DESC, (SUM(input_tokens) + SUM(output_tokens)) DESC, provider ASC`,
      )
      .all(since) as ProviderAgg[]
  ).map(toProviderBreakdown);

  interface RollingSpendRow {
    user_id: string;
    spent: number | null;
    oldest: string | null;
  }
  const spend5h = new Map<string, RollingSpendRow>();
  for (const r of db
    .query(
      `SELECT user_id, SUM(estimated_cost_usd) AS spent,
         MIN(CASE WHEN estimated_cost_usd > 0 THEN created_at END) AS oldest
       FROM hub_usage_logs WHERE created_at >= ? GROUP BY user_id`,
    )
    .all(cutoff5h) as RollingSpendRow[]) {
    spend5h.set(r.user_id, r);
  }

  const spend7d = new Map<string, RollingSpendRow>();
  for (const r of db
    .query(
      `SELECT user_id, SUM(estimated_cost_usd) AS spent,
         MIN(CASE WHEN estimated_cost_usd > 0 THEN created_at END) AS oldest
       FROM hub_usage_logs WHERE created_at >= ? GROUP BY user_id`,
    )
    .all(cutoff7d) as RollingSpendRow[]) {
    spend7d.set(r.user_id, r);
  }

  interface MonthlyRow {
    user_id: string;
    spent: number | null;
    tokens: number | null;
  }
  const spendMonth = new Map<string, MonthlyRow>();
  for (const r of db
    .query(
      `SELECT user_id, SUM(estimated_cost_usd) AS spent, SUM(input_tokens + output_tokens) AS tokens
       FROM hub_usage_logs WHERE created_at >= ? GROUP BY user_id`,
    )
    .all(monthCutoff) as MonthlyRow[]) {
    spendMonth.set(r.user_id, r);
  }

  const users: HubBirdseyeUserRow[] = allUsers.map((u) => {
    const r = rangeByUser.get(u.id);
    const s5 = spend5h.get(u.id);
    const s7 = spend7d.get(u.id);
    const sm = spendMonth.get(u.id);
    const monthSpent = sm?.spent ?? 0;
    const budget: HubUserBudgetStatus = {
      window5h: buildBudgetWindow(s5?.spent, u.limit5hUsd, rollingResetAt(s5?.oldest, WINDOW_5H_MS)),
      windowWeekly: buildBudgetWindow(s7?.spent, u.limitWeeklyUsd, rollingResetAt(s7?.oldest, WINDOW_7D_MS)),
      windowMonthlyUsd: buildBudgetWindow(
        monthSpent,
        u.limitMonthlyUsd,
        monthSpent > 0 || u.limitMonthlyUsd !== null ? monthReset : null,
      ),
      monthlyTokens: { used: sm?.tokens ?? 0, limit: u.monthlyTokenLimit },
    };
    const inputTokens = r?.input_tokens ?? 0;
    const outputTokens = r?.output_tokens ?? 0;
    return {
      userId: u.id,
      userName: u.name,
      email: u.email,
      role: u.role,
      disabled: u.disabled,
      budget,
      requests: r?.requests ?? 0,
      errors: r?.errors ?? 0,
      inputTokens,
      outputTokens,
      cacheReadTokens: r?.cache_read_tokens ?? 0,
      cacheWriteTokens: r?.cache_write_tokens ?? 0,
      reasoningTokens: r?.reasoning_tokens ?? 0,
      totalTokens: inputTokens + outputTokens,
      costUsd: roundUsd(r?.cost ?? 0),
      lastUsedAt: r?.last_used_at ?? null,
      byProvider: userProviders.get(u.id) ?? [],
    };
  });

  users.sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens || a.userName.localeCompare(b.userName));

  const totalsRow = db
    .query(
      `SELECT SUM(requests) AS requests,
         SUM(CASE WHEN status_code >= 400 THEN requests ELSE 0 END) AS errors,
         SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
         SUM(cache_read_tokens) AS cache_read_tokens, SUM(cache_write_tokens) AS cache_write_tokens,
         SUM(reasoning_tokens) AS reasoning_tokens, SUM(estimated_cost_usd) AS cost
       FROM hub_usage_logs WHERE created_at >= ?`,
    )
    .get(since) as Omit<UserRangeAgg, "user_id" | "last_used_at"> | null;

  const totalSpent5h = (db.query("SELECT SUM(estimated_cost_usd) AS s FROM hub_usage_logs WHERE created_at >= ?").get(cutoff5h) as { s: number | null })?.s ?? 0;
  const totalSpent7d = (db.query("SELECT SUM(estimated_cost_usd) AS s FROM hub_usage_logs WHERE created_at >= ?").get(cutoff7d) as { s: number | null })?.s ?? 0;
  const totalInput = totalsRow?.input_tokens ?? 0;
  const totalOutput = totalsRow?.output_tokens ?? 0;

  return {
    days,
    since,
    generatedAt,
    totals: {
      users: allUsers.length,
      activeUsers: users.filter((u) => u.requests > 0).length,
      requests: totalsRow?.requests ?? 0,
      errors: totalsRow?.errors ?? 0,
      inputTokens: totalInput,
      outputTokens: totalOutput,
      cacheReadTokens: totalsRow?.cache_read_tokens ?? 0,
      cacheWriteTokens: totalsRow?.cache_write_tokens ?? 0,
      reasoningTokens: totalsRow?.reasoning_tokens ?? 0,
      totalTokens: totalInput + totalOutput,
      costUsd: roundUsd(totalsRow?.cost ?? 0),
      spent5hUsd: roundUsd(totalSpent5h),
      spentWeeklyUsd: roundUsd(totalSpent7d),
    },
    byProvider,
    users,
  };
}

/** `avgLatencyMs` covers only requests that recorded a latency; `errorCount` counts upstream HTTP status >= 400. */
export type UsageTotals = Required<Omit<HubUsageSummaryRow, "userId" | "userName" | "provider" | "model" | "kind">>;

/** One proxied request to record in `hub_usage_logs`. */
export interface UsageLogInput {
  userId: string;
  kind: HubUsageKind;
  provider: string;
  model: string;
  requests?: number;
  inputTokens: number;
  outputTokens: number;
  audioSeconds: number;
  estimatedCostUsd: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  estimatedCacheSavingsUsd?: number;
  /** Normalized (trimmed, lowercase) service tier; '' when unknown. */
  serviceTier?: string;
  /** `native:<type>` | `direct` (or historical `cliproxyapi`); '' when unknown. */
  upstream?: string;
  /** Connected provider account id (`acc_...`), when served via a built-in native provider account. */
  accountId?: string | null;
  statusCode?: number;
  latencyMs?: number;
  ttftMs?: number | null;
  /** Override the timestamp (imports / seeding); defaults to now. */
  createdAt?: string;
}

/** SQL aggregate columns every usage rollup selects (alias-free column names). */
export const USAGE_AGG_SQL = `SUM(requests) AS requests, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
  SUM(audio_seconds) AS audio_seconds, SUM(estimated_cost_usd) AS cost, SUM(cache_read_tokens) AS cache_read_tokens,
  SUM(cache_write_tokens) AS cache_write_tokens, SUM(reasoning_tokens) AS reasoning_tokens, SUM(cache_savings_usd) AS cache_savings,
  SUM(CASE WHEN status_code >= 400 THEN requests ELSE 0 END) AS errors,
  AVG(CASE WHEN latency_ms > 0 THEN latency_ms END) AS avg_latency`;

export interface UsageAggRow {
  requests: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  audio_seconds: number | null;
  cost: number | null;
  cache_read_tokens?: number | null;
  cache_write_tokens?: number | null;
  reasoning_tokens?: number | null;
  cache_savings?: number | null;
  errors?: number | null;
  avg_latency?: number | null;
}

export const roundUsd = (n: number): number => Math.round(n * 1e6) / 1e6;
export const cacheHitRate = (cacheRead: number, input: number): number | null => (input > 0 ? Math.min(1, cacheRead / input) : null);

const toTotals = (r: UsageAggRow | null | undefined): UsageTotals => {
  const input = r?.input_tokens ?? 0;
  const cacheRead = r?.cache_read_tokens ?? 0;
  return {
    requests: r?.requests ?? 0,
    inputTokens: input,
    outputTokens: r?.output_tokens ?? 0,
    audioSeconds: r?.audio_seconds ?? 0,
    estimatedCostUsd: roundUsd(r?.cost ?? 0),
    cacheReadTokens: cacheRead,
    cacheWriteTokens: r?.cache_write_tokens ?? 0,
    reasoningTokens: r?.reasoning_tokens ?? 0,
    cacheHitRate: cacheHitRate(cacheRead, input),
    avgLatencyMs: r?.avg_latency == null ? null : Math.round(r.avg_latency),
    errorCount: r?.errors ?? 0,
  };
};

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export class HubStore {
  readonly raw: Database;
  readonly syncCloud: HubSyncCloudStore;

  constructor(readonly path: string) {
    this.raw = new Database(path, { create: true, strict: true });
    if (path !== ":memory:") this.raw.exec("PRAGMA journal_mode = WAL");
    this.raw.exec("PRAGMA synchronous = NORMAL");
    this.raw.exec("PRAGMA foreign_keys = ON");
    this.raw.exec("PRAGMA busy_timeout = 5000");
    this.migrate();
    this.syncCloud = new HubSyncCloudStore(this.raw);
  }

  private migrate(): void {
    const current = (this.raw.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    for (const m of HUB_MIGRATIONS) {
      if (m.version <= current) continue;
      this.raw.transaction(() => {
        this.raw.exec(m.sql);
        this.raw.exec(`PRAGMA user_version = ${m.version}`);
      })();
    }
  }

  close(): void {
    this.raw.close();
  }

  // -- clips ---------------------------------------------------------------

  /** Insert or replace a clip row (keyed by `id`); returns the stored record. */
  upsertClip(clip: HubClipRecord): HubClipRecord {
    this.raw
      .query(
        `INSERT INTO hub_clips (id, user_id, pod_clip_id, device_id, share_token, title, duration_ms, width, height, mime_type,
           video_file, size_bytes, has_thumbnail, trim_start_ms, trim_end_ms, created_at, updated_at)
         VALUES ($id, $user, $pod, $device, $token, $title, $duration, $width, $height, $mime, $file, $size, $thumb, $trimStart, $trimEnd, $created, $updated)
         ON CONFLICT(id) DO UPDATE SET pod_clip_id = excluded.pod_clip_id, device_id = excluded.device_id, title = excluded.title,
           duration_ms = excluded.duration_ms, width = excluded.width, height = excluded.height, mime_type = excluded.mime_type,
           video_file = excluded.video_file, size_bytes = excluded.size_bytes, has_thumbnail = excluded.has_thumbnail,
           trim_start_ms = excluded.trim_start_ms, trim_end_ms = excluded.trim_end_ms, updated_at = excluded.updated_at`,
      )
      .run({
        id: clip.id,
        user: clip.userId,
        pod: clip.podClipId,
        device: clip.deviceId,
        token: clip.shareToken,
        title: clip.title,
        duration: clip.durationMs,
        width: clip.width,
        height: clip.height,
        mime: clip.mimeType,
        file: clip.videoFile,
        size: clip.sizeBytes,
        thumb: clip.hasThumbnail ? 1 : 0,
        trimStart: clip.trimStartMs,
        trimEnd: clip.trimEndMs,
        created: clip.createdAt,
        updated: clip.updatedAt,
      });
    return this.getClip(clip.id) as HubClipRecord;
  }

  getClip(id: string): HubClipRecord | null {
    const row = this.raw.query("SELECT * FROM hub_clips WHERE id = ?").get(id) as ClipRow | null;
    return row ? toClip(row) : null;
  }

  getClipByShareToken(token: string): HubClipRecord | null {
    const row = this.raw.query("SELECT * FROM hub_clips WHERE share_token = ?").get(token) as ClipRow | null;
    return row ? toClip(row) : null;
  }

  getClipByPodClipId(userId: string, podClipId: string): HubClipRecord | null {
    const row = this.raw.query("SELECT * FROM hub_clips WHERE user_id = ? AND pod_clip_id = ?").get(userId, podClipId) as ClipRow | null;
    return row ? toClip(row) : null;
  }

  listClips(filter: { userId?: string | undefined; limit: number }): HubClipRecord[] {
    const sql = `SELECT * FROM hub_clips ${filter.userId ? "WHERE user_id = $user" : ""} ORDER BY created_at DESC LIMIT $limit`;
    const params: Record<string, string | number> = { limit: filter.limit };
    if (filter.userId) params.user = filter.userId;
    return (this.raw.query(sql).all(params) as ClipRow[]).map(toClip);
  }

  deleteClip(id: string): boolean {
    return this.raw.query("DELETE FROM hub_clips WHERE id = ?").run(id).changes > 0;
  }

  // -- chat debug snapshots ------------------------------------------------

  /** Delete expired snapshots; returns how many were removed. */
  pruneDebugSnapshots(now: string = nowIso()): number {
    return this.raw.query("DELETE FROM hub_debug_snapshots WHERE expires_at <= ?").run(now).changes;
  }

  insertDebugSnapshot(record: HubDebugSnapshotRecord): HubDebugSnapshotRecord {
    this.pruneDebugSnapshots();
    this.raw
      .query(
        `INSERT INTO hub_debug_snapshots (token, user_id, uri, title, kind, snapshot_json, markdown, created_at, expires_at)
         VALUES ($token, $user, $uri, $title, $kind, $json, $md, $created, $expires)`,
      )
      .run({
        token: record.token,
        user: record.userId,
        uri: record.uri,
        title: record.title,
        kind: record.kind,
        json: record.snapshotJson,
        md: record.markdown,
        created: record.createdAt,
        expires: record.expiresAt,
      });
    return record;
  }

  /** A live (unexpired) snapshot; expired rows are pruned first. */
  getDebugSnapshot(token: string, now: string = nowIso()): HubDebugSnapshotRecord | null {
    this.pruneDebugSnapshots(now);
    const row = this.raw.query("SELECT * FROM hub_debug_snapshots WHERE token = ?").get(token) as DebugSnapshotRow | null;
    return row ? toDebugSnapshot(row) : null;
  }

  deleteDebugSnapshot(token: string): boolean {
    return this.raw.query("DELETE FROM hub_debug_snapshots WHERE token = ?").run(token).changes > 0;
  }

  // -- settings ------------------------------------------------------------

  /** Read a JSON hub setting (`hub_settings`), or `undefined` when unset / unparseable. */
  getSetting<T = unknown>(key: string): { value: T; updatedAt: string } | undefined {
    const row = this.raw.query("SELECT value_json, updated_at FROM hub_settings WHERE key = ?").get(key) as
      | { value_json: string; updated_at: string }
      | null;
    if (!row) return undefined;
    try {
      return { value: JSON.parse(row.value_json) as T, updatedAt: row.updated_at };
    } catch {
      return undefined;
    }
  }

  setSetting(key: string, value: unknown): void {
    this.raw
      .query(
        `INSERT INTO hub_settings (key, value_json, updated_at) VALUES ($key, $value, $now)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run({ key, value: JSON.stringify(value), now: nowIso() });
  }

  deleteSetting(key: string): boolean {
    return this.raw.query("DELETE FROM hub_settings WHERE key = ?").run(key).changes > 0;
  }

  // -- users ---------------------------------------------------------------

  createUser(input: {
    email: string;
    name: string;
    role: HubRole;
    webhookToken: string;
    allowedProviders: string[];
    monthlyTokenLimit: number | null;
    limit5hUsd?: number | null;
    limitWeeklyUsd?: number | null;
    limitMonthlyUsd?: number | null;
  }): HubUser {
    const now = nowIso();
    const id = newHubId("usr");
    this.raw
      .query(
        `INSERT INTO hub_users (id, email, name, role, webhook_token, allowed_providers_json, monthly_token_limit,
           limit_5h_usd, limit_weekly_usd, limit_monthly_usd, disabled, created_at, updated_at)
         VALUES ($id, $email, $name, $role, $token, $providers, $limit, $limit5h, $limitWeekly, $limitMonthly, 0, $now, $now)`,
      )
      .run({
        id,
        email: input.email,
        name: input.name,
        role: input.role,
        token: input.webhookToken,
        providers: JSON.stringify(input.allowedProviders),
        limit: input.monthlyTokenLimit,
        limit5h: input.limit5hUsd ?? null,
        limitWeekly: input.limitWeeklyUsd ?? null,
        limitMonthly: input.limitMonthlyUsd ?? null,
        now,
      });
    return this.getUser(id) as HubUser;
  }

  getUser(id: string): HubUser | null {
    const row = this.raw.query("SELECT * FROM hub_users WHERE id = ?").get(id) as UserRow | null;
    return row ? toUser(row) : null;
  }

  getUserByEmail(email: string): HubUser | null {
    const row = this.raw.query("SELECT * FROM hub_users WHERE email = ?").get(email) as UserRow | null;
    return row ? toUser(row) : null;
  }

  getUserByWebhookToken(token: string): HubUser | null {
    const row = this.raw.query("SELECT * FROM hub_users WHERE webhook_token = ?").get(token) as UserRow | null;
    return row ? toUser(row) : null;
  }

  listUsers(): HubUser[] {
    return (this.raw.query("SELECT * FROM hub_users ORDER BY created_at").all() as UserRow[]).map(toUser);
  }

  updateUser(
    id: string,
    patch: Partial<
      Pick<
        HubUser,
        "name" | "role" | "allowedProviders" | "monthlyTokenLimit" | "limit5hUsd" | "limitWeeklyUsd" | "limitMonthlyUsd" | "disabled" | "webhookToken"
      >
    >,
  ): HubUser | null {
    const current = this.getUser(id);
    if (!current) return null;
    const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    const next = { ...current, ...defined };
    this.raw
      .query(
        `UPDATE hub_users SET name = $name, role = $role, allowed_providers_json = $providers,
           monthly_token_limit = $limit, limit_5h_usd = $limit5h, limit_weekly_usd = $limitWeekly,
           limit_monthly_usd = $limitMonthly, disabled = $disabled, webhook_token = $token, updated_at = $now WHERE id = $id`,
      )
      .run({
        id,
        name: next.name,
        role: next.role,
        providers: JSON.stringify(next.allowedProviders),
        limit: next.monthlyTokenLimit,
        limit5h: next.limit5hUsd,
        limitWeekly: next.limitWeeklyUsd,
        limitMonthly: next.limitMonthlyUsd,
        disabled: next.disabled ? 1 : 0,
        token: next.webhookToken,
        now: nowIso(),
      });
    return this.getUser(id);
  }

  // -- api keys ------------------------------------------------------------

  insertApiKey(input: { userId: string; label: string; prefix: string; hash: string }): HubApiKey {
    const id = newHubId("key");
    this.raw
      .query(
        `INSERT INTO hub_api_keys (id, user_id, label, key_prefix, key_hash, created_at)
         VALUES ($id, $user, $label, $prefix, $hash, $now)`,
      )
      .run({ id, user: input.userId, label: input.label, prefix: input.prefix, hash: input.hash, now: nowIso() });
    return this.getApiKey(id) as HubApiKey;
  }

  getApiKey(id: string): HubApiKey | null {
    const row = this.raw.query("SELECT * FROM hub_api_keys WHERE id = ?").get(id) as KeyRow | null;
    return row ? toKey(row) : null;
  }

  /** Active (non-revoked) key by SHA-256 hash. */
  findActiveKeyByHash(hash: string): HubApiKey | null {
    const row = this.raw.query("SELECT * FROM hub_api_keys WHERE key_hash = ? AND revoked_at IS NULL").get(hash) as KeyRow | null;
    return row ? toKey(row) : null;
  }

  listKeys(userId?: string): HubApiKey[] {
    const rows = userId
      ? (this.raw.query("SELECT * FROM hub_api_keys WHERE user_id = ? ORDER BY created_at").all(userId) as KeyRow[])
      : (this.raw.query("SELECT * FROM hub_api_keys ORDER BY created_at").all() as KeyRow[]);
    return rows.map(toKey);
  }

  revokeKey(id: string): HubApiKey | null {
    this.raw.query("UPDATE hub_api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(nowIso(), id);
    return this.getApiKey(id);
  }

  updateApiKeyLabel(id: string, label: string): HubApiKey | null {
    const existing = this.getApiKey(id);
    if (!existing) return null;
    this.raw.query("UPDATE hub_api_keys SET label = ? WHERE id = ?").run(label, id);
    return this.getApiKey(id);
  }

  touchKey(id: string, at: string): void {
    this.raw.query("UPDATE hub_api_keys SET last_used_at = ? WHERE id = ?").run(at, id);
  }

  // -- events --------------------------------------------------------------

  /** Enqueue an event; returns the existing row with `duplicate: true` when the dedupe key was already seen. */
  enqueueEvent(input: {
    userId: string | null;
    scope: HubEventScope;
    topic: string;
    source: string;
    sourceId?: string | null | undefined;
    payload: Record<string, unknown>;
    headers: Record<string, string>;
    dedupeKey: string | null;
  }): { event: StoredHubEvent; duplicate: boolean } {
    const id = newHubId("evt");
    const result = this.raw
      .query(
        `INSERT OR IGNORE INTO hub_events (id, user_id, scope, topic, source, source_id, payload_json, headers_json, dedupe_key, received_at)
         VALUES ($id, $user, $scope, $topic, $source, $sourceId, $payload, $headers, $dedupe, $now)`,
      )
      .run({
        id,
        user: input.userId,
        scope: input.scope,
        topic: input.topic,
        source: input.source,
        sourceId: input.sourceId ?? null,
        payload: JSON.stringify(input.payload),
        headers: JSON.stringify(input.headers),
        dedupe: input.dedupeKey,
        now: nowIso(),
      });
    if (result.changes === 0 && input.dedupeKey !== null) {
      const existing = this.raw
        .query("SELECT * FROM hub_events WHERE scope = ? AND IFNULL(user_id, '') = ? AND dedupe_key = ?")
        .get(input.scope, input.userId ?? "", input.dedupeKey) as EventRow | null;
      if (existing) return { event: toEvent(existing), duplicate: true };
    }
    return { event: toEvent(this.raw.query("SELECT * FROM hub_events WHERE id = ?").get(id) as EventRow), duplicate: false };
  }

  getEvent(id: string): StoredHubEvent | null {
    const row = this.raw.query("SELECT * FROM hub_events WHERE id = ?").get(id) as EventRow | null;
    return row ? toEvent(row) : null;
  }

  /** Events visible to `userId` (theirs + shared) with `seq > afterSeq`, oldest first. */
  pollEvents(userId: string, afterSeq: number, limit: number): { events: StoredHubEvent[]; remainingCount: number } {
    const rows = this.raw
      .query(
        `SELECT * FROM hub_events WHERE seq > $after AND (scope = 'shared' OR user_id = $user)
         ORDER BY seq ASC LIMIT $limit`,
      )
      .all({ after: afterSeq, user: userId, limit }) as EventRow[];
    const last = rows.at(-1)?.seq ?? afterSeq;
    const remaining = this.raw
      .query(`SELECT COUNT(*) AS n FROM hub_events WHERE seq > $after AND (scope = 'shared' OR user_id = $user)`)
      .get({ after: last, user: userId }) as { n: number };
    return { events: rows.map(toEvent), remainingCount: remaining.n };
  }

  /** Most recent events, newest first; all events when `userId` is null (admin). */
  recentEvents(userId: string | null, limit: number): (StoredHubEvent & { claims: number })[] {
    const rows = (
      userId === null
        ? this.raw.query("SELECT * FROM hub_events ORDER BY seq DESC LIMIT ?").all(limit)
        : this.raw
            .query("SELECT * FROM hub_events WHERE scope = 'shared' OR user_id = ? ORDER BY seq DESC LIMIT ?")
            .all(userId, limit)
    ) as EventRow[];
    const claimCount = this.raw.query("SELECT COUNT(*) AS n FROM hub_event_claims WHERE event_id = ?");
    return rows.map((r) => ({ ...toEvent(r), claims: (claimCount.get(r.id) as { n: number }).n }));
  }

  getCursor(userId: string, deviceId: string): number {
    const row = this.raw
      .query("SELECT last_ack_seq FROM hub_event_cursors WHERE user_id = ? AND device_id = ?")
      .get(userId, deviceId) as { last_ack_seq: number } | null;
    return row?.last_ack_seq ?? 0;
  }

  /** Advance (never rewind) a device's ack cursor; returns the stored value. */
  ackEvents(userId: string, deviceId: string, lastSeq: number): number {
    this.raw
      .query(
        `INSERT INTO hub_event_cursors (user_id, device_id, last_ack_seq, updated_at) VALUES ($user, $device, $seq, $now)
         ON CONFLICT (user_id, device_id) DO UPDATE SET
           last_ack_seq = MAX(hub_event_cursors.last_ack_seq, excluded.last_ack_seq),
           updated_at = excluded.updated_at`,
      )
      .run({ user: userId, device: deviceId, seq: lastSeq, now: nowIso() });
    return this.getCursor(userId, deviceId);
  }

  /** Atomic first-writer-wins claim of (automation, event). */
  claimEvent(input: { automationId: string; eventId: string; userId: string; deviceId: string }): {
    claimed: boolean;
    claimedByUserId: string;
    claimedByDeviceId: string;
  } {
    this.raw
      .query(
        `INSERT OR IGNORE INTO hub_event_claims (automation_id, event_id, claimed_by_user_id, claimed_by_device_id, claimed_at)
         VALUES ($automation, $event, $user, $device, $now)`,
      )
      .run({ automation: input.automationId, event: input.eventId, user: input.userId, device: input.deviceId, now: nowIso() });
    const row = this.raw
      .query("SELECT claimed_by_user_id, claimed_by_device_id FROM hub_event_claims WHERE automation_id = ? AND event_id = ?")
      .get(input.automationId, input.eventId) as { claimed_by_user_id: string; claimed_by_device_id: string };
    return {
      claimed: row.claimed_by_user_id === input.userId && row.claimed_by_device_id === input.deviceId,
      claimedByUserId: row.claimed_by_user_id,
      claimedByDeviceId: row.claimed_by_device_id,
    };
  }

  /** Release a claim held by `(userId, deviceId)` so another pod can process the event after a transient error. */
  releaseClaim(automationId: string, eventId: string, userId: string, deviceId: string): boolean {
    const result = this.raw
      .query(
        `DELETE FROM hub_event_claims
         WHERE automation_id = $automation
           AND event_id = $event
           AND claimed_by_user_id = $user
           AND claimed_by_device_id = $device`,
      )
      .run({ automation: automationId, event: eventId, user: userId, device: deviceId });
    return result.changes > 0;
  }

  countEvents(): number {
    return (this.raw.query("SELECT COUNT(*) AS n FROM hub_events").get() as { n: number }).n;
  }

  // -- webhook sources -----------------------------------------------------

  /** List webhook sources visible to `userId` (`shared` + own `personal`), or all sources when `includeAll` / `userId == null`. */
  listWebhookSources(filter?: { userId?: string | null | undefined; includeAll?: boolean | undefined }): HubWebhookSourceRecord[] {
    const rows =
      !filter || filter.includeAll || filter.userId == null
        ? (this.raw.query("SELECT * FROM hub_webhook_sources ORDER BY created_at DESC, slug ASC").all() as WebhookSourceRow[])
        : (this.raw
            .query("SELECT * FROM hub_webhook_sources WHERE scope = 'shared' OR user_id = ? ORDER BY created_at DESC, slug ASC")
            .all(filter.userId) as WebhookSourceRow[]);
    return rows.map(toWebhookSource);
  }

  getWebhookSourceById(id: string): HubWebhookSourceRecord | null {
    const row = this.raw.query("SELECT * FROM hub_webhook_sources WHERE id = ?").get(id) as WebhookSourceRow | null;
    return row ? toWebhookSource(row) : null;
  }

  getWebhookSourceBySlug(slug: string): HubWebhookSourceRecord | null {
    const row = this.raw.query("SELECT * FROM hub_webhook_sources WHERE slug = ?").get(slug.trim().toLowerCase()) as WebhookSourceRow | null;
    return row ? toWebhookSource(row) : null;
  }

  createWebhookSource(input: CreateWebhookSourceInput): HubWebhookSourceRecord {
    const slug = input.slug.trim().toLowerCase();
    if (!HUB_WEBHOOK_SLUG_RE.test(slug)) {
      throw new Error("webhook slug must match /^[a-z0-9][a-z0-9_-]{1,63}$/");
    }
    const name = input.name.trim();
    if (!name) throw new Error("webhook source name must not be empty");
    const id = newHubId("whs");
    const now = nowIso();
    const userId = input.scope === "shared" ? null : (input.userId ?? null);
    const secret = input.secret && input.secret.length > 0 ? input.secret : null;
    const signatureHeader = input.signatureHeader?.trim() ? input.signatureHeader.trim().toLowerCase() : null;
    const defaultTopic = (input.defaultTopic ?? "").trim();
    const linkKind = input.linkKind?.trim() ? input.linkKind.trim() : null;
    const externalIdPath = input.externalIdPath?.trim() ? input.externalIdPath.trim() : null;
    this.raw
      .query(
        `INSERT INTO hub_webhook_sources (
           id, slug, name, kind, scope, user_id, secret, signature_header,
           default_topic, link_kind, external_id_path, enabled, created_at, updated_at
         )
         VALUES (
           $id, $slug, $name, $kind, $scope, $userId, $secret, $signatureHeader,
           $defaultTopic, $linkKind, $externalIdPath, $enabled, $now, $now
         )`,
      )
      .run({
        id,
        slug,
        name,
        kind: input.kind,
        scope: input.scope,
        userId,
        secret,
        signatureHeader,
        defaultTopic,
        linkKind,
        externalIdPath,
        enabled: input.enabled === false ? 0 : 1,
        now,
      });
    return this.getWebhookSourceById(id) as HubWebhookSourceRecord;
  }

  updateWebhookSource(id: string, patch: UpdateWebhookSourcePatch): HubWebhookSourceRecord | null {
    const current = this.getWebhookSourceById(id);
    if (!current) return null;
    const name = patch.name !== undefined ? patch.name.trim() : current.name;
    if (!name) throw new Error("webhook source name must not be empty");
    const enabled = patch.enabled !== undefined ? patch.enabled : current.enabled;
    const secret =
      patch.secret === undefined
        ? current.secret
        : patch.secret && patch.secret.length > 0
          ? patch.secret
          : null;
    const signatureHeader =
      patch.signatureHeader === undefined
        ? current.signatureHeader
        : patch.signatureHeader?.trim()
          ? patch.signatureHeader.trim().toLowerCase()
          : null;
    const defaultTopic = patch.defaultTopic !== undefined ? patch.defaultTopic.trim() : current.defaultTopic;
    const linkKind =
      patch.linkKind === undefined
        ? current.linkKind
        : patch.linkKind?.trim()
          ? patch.linkKind.trim()
          : null;
    const externalIdPath =
      patch.externalIdPath === undefined
        ? current.externalIdPath
        : patch.externalIdPath?.trim()
          ? patch.externalIdPath.trim()
          : null;
    this.raw
      .query(
        `UPDATE hub_webhook_sources
         SET name = $name, enabled = $enabled, secret = $secret, signature_header = $signatureHeader,
             default_topic = $defaultTopic, link_kind = $linkKind, external_id_path = $externalIdPath, updated_at = $now
         WHERE id = $id`,
      )
      .run({
        id: current.id,
        name,
        enabled: enabled ? 1 : 0,
        secret,
        signatureHeader,
        defaultTopic,
        linkKind,
        externalIdPath,
        now: nowIso(),
      });
    return this.getWebhookSourceById(current.id);
  }

  deleteWebhookSource(id: string): boolean {
    return this.raw.query("DELETE FROM hub_webhook_sources WHERE id = ?").run(id).changes > 0;
  }

  // -- automation runs ----------------------------------------------------------

  /** Insert a run report; re-reporting the same `runId` is a no-op (returns false). */
  insertRun(report: HubAutomationRunReport): boolean {
    const result = this.raw
      .query(
        `INSERT INTO hub_automation_runs (run_id, automation_id, automation_name, user_id, device_id, trigger_kind, status, started_at, finished_at,
           duration_ms, mcp_calls, rows_returned, sql_count, n_plus_one_count, n_plus_one_json, error, received_at)
         VALUES ($run, $automation, $name, $user, $device, $trigger, $status, $started, $finished,
           $duration, $calls, $rows, $sql, $n1count, $n1json, $error, $now)
         ON CONFLICT (run_id) DO NOTHING`,
      )
      .run({
        run: report.runId,
        automation: report.automationId,
        name: report.automationName,
        user: report.userId ?? null,
        device: report.deviceId,
        trigger: report.triggerKind,
        status: report.status,
        started: report.startedAt,
        finished: report.finishedAt,
        duration: report.durationMs,
        calls: report.mcpCalls,
        rows: report.rowsReturned,
        sql: report.sqlCount,
        n1count: report.nPlusOneWarnings.length,
        n1json: JSON.stringify(report.nPlusOneWarnings),
        error: report.error ?? null,
        now: nowIso(),
      });
    return result.changes > 0;
  }

  listRuns(filter: { userId?: string | undefined; automationId?: string | undefined; limit: number }): HubAutomationRunReport[] {
    const where: string[] = [];
    const params: Record<string, string | number> = { limit: filter.limit };
    if (filter.userId) {
      where.push("user_id = $user");
      params.user = filter.userId;
    }
    if (filter.automationId) {
      where.push("automation_id = $automation");
      params.automation = filter.automationId;
    }
    const sql = `SELECT * FROM hub_automation_runs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY started_at DESC LIMIT $limit`;
    return (this.raw.query(sql).all(params) as RunRow[]).map(toRun);
  }

  runStats(since: string): { total: number; sinceCount: number; errorsSince: number; nPlusOneRunsSince: number; nPlusOneWarningsSince: number; activeAutomations: number } {
    const row = this.raw
      .query(
        `SELECT COUNT(*) AS total,
           SUM(CASE WHEN started_at >= $since THEN 1 ELSE 0 END) AS since_count,
           SUM(CASE WHEN started_at >= $since AND status != 'ok' THEN 1 ELSE 0 END) AS errors_since,
           SUM(CASE WHEN started_at >= $since AND n_plus_one_count > 0 THEN 1 ELSE 0 END) AS n1_runs,
           SUM(CASE WHEN started_at >= $since THEN n_plus_one_count ELSE 0 END) AS n1_warnings,
           COUNT(DISTINCT CASE WHEN started_at >= $since THEN automation_id END) AS active_automations
         FROM hub_automation_runs`,
      )
      .get({ since }) as Record<string, number | null>;
    return {
      total: row.total ?? 0,
      sinceCount: row.since_count ?? 0,
      errorsSince: row.errors_since ?? 0,
      nPlusOneRunsSince: row.n1_runs ?? 0,
      nPlusOneWarningsSince: row.n1_warnings ?? 0,
      activeAutomations: row.active_automations ?? 0,
    };
  }

  /** Per-automation rollup over runs since `since`, most recently run first. */
  automationSummaries(since: string, limit: number): {
    automationId: string;
    automationName: string;
    runs: number;
    errors: number;
    nPlusOneWarnings: number;
    avgDurationMs: number;
    lastRunAt: string;
    lastStatus: string;
  }[] {
    const rows = this.raw
      .query(
        `SELECT automation_id, MAX(automation_name) AS automation_name, COUNT(*) AS runs,
           SUM(CASE WHEN status != 'ok' THEN 1 ELSE 0 END) AS errors,
           SUM(n_plus_one_count) AS n1, AVG(duration_ms) AS avg_ms, MAX(started_at) AS last_run_at,
           (SELECT status FROM hub_automation_runs r2 WHERE r2.automation_id = r.automation_id ORDER BY started_at DESC LIMIT 1) AS last_status
         FROM hub_automation_runs r WHERE started_at >= $since GROUP BY automation_id ORDER BY last_run_at DESC LIMIT $limit`,
      )
      .all({ since, limit }) as {
      automation_id: string;
      automation_name: string;
      runs: number;
      errors: number;
      n1: number;
      avg_ms: number;
      last_run_at: string;
      last_status: string;
    }[];
    return rows.map((r) => ({
      automationId: r.automation_id,
      automationName: r.automation_name,
      runs: r.runs,
      errors: r.errors,
      nPlusOneWarnings: r.n1,
      avgDurationMs: Math.round(r.avg_ms),
      lastRunAt: r.last_run_at,
      lastStatus: r.last_status,
    }));
  }

  // -- issues --------------------------------------------------------------

  /** Insert an issue, or (same id from the same user) update it — pods re-sync local issues idempotently. */
  upsertIssue(issue: IssueReport): IssueReport {
    this.raw
      .query(
        `INSERT INTO hub_issues (id, user_id, device_id, kind, severity, title, description, automation_id, run_id, mcp_server_id,
           mcp_tool, status, attachments_json, created_at, updated_at)
         VALUES ($id, $user, $device, $kind, $severity, $title, $description, $automation, $run, $server, $tool, $status,
           $attachments, $created, $updated)
         ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, severity = excluded.severity, title = excluded.title,
           description = excluded.description, automation_id = excluded.automation_id, run_id = excluded.run_id,
           mcp_server_id = excluded.mcp_server_id, mcp_tool = excluded.mcp_tool,
           attachments_json = excluded.attachments_json, updated_at = excluded.updated_at
         WHERE IFNULL(hub_issues.user_id, '') = IFNULL(excluded.user_id, '')`,
      )
      .run({
        id: issue.id,
        user: issue.userId ?? null,
        device: issue.deviceId ?? null,
        kind: issue.kind,
        severity: issue.severity,
        title: issue.title,
        description: issue.description,
        automation: issue.automationId ?? null,
        run: issue.runId ?? null,
        server: issue.mcpServerId ?? null,
        tool: issue.mcpTool ?? null,
        status: issue.status,
        attachments: JSON.stringify(issue.attachments),
        created: issue.createdAt,
        updated: issue.updatedAt,
      });
    return this.getIssue(issue.id) as IssueReport;
  }

  getIssue(id: string): IssueReport | null {
    const row = this.raw.query("SELECT * FROM hub_issues WHERE id = ?").get(id) as IssueRow | null;
    return row ? toIssue(row) : null;
  }

  listIssues(filter: { userId?: string | undefined; status?: IssueStatus | undefined; limit: number }): IssueReport[] {
    const where: string[] = [];
    const params: Record<string, string | number> = { limit: filter.limit };
    if (filter.userId) {
      where.push("user_id = $user");
      params.user = filter.userId;
    }
    if (filter.status) {
      where.push("status = $status");
      params.status = filter.status;
    }
    const sql = `SELECT * FROM hub_issues ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT $limit`;
    return (this.raw.query(sql).all(params) as IssueRow[]).map(toIssue);
  }

  setIssueStatus(id: string, status: IssueStatus): IssueReport | null {
    this.raw.query("UPDATE hub_issues SET status = ?, updated_at = ? WHERE id = ?").run(status, nowIso(), id);
    return this.getIssue(id);
  }

  issueCounts(): Record<IssueStatus, number> {
    const rows = this.raw.query("SELECT status, COUNT(*) AS n FROM hub_issues GROUP BY status").all() as { status: IssueStatus; n: number }[];
    const out: Record<IssueStatus, number> = { open: 0, acknowledged: 0, resolved: 0 };
    for (const r of rows) out[r.status] = r.n;
    return out;
  }

  // -- usage ---------------------------------------------------------------

  logUsage(input: UsageLogInput): void {
    this.raw
      .query(
        `INSERT INTO hub_usage_logs (id, user_id, kind, provider, model, requests, input_tokens, output_tokens, audio_seconds,
           estimated_cost_usd, cache_read_tokens, cache_write_tokens, reasoning_tokens, cache_savings_usd, service_tier, upstream,
           account_id, status_code, latency_ms, ttft_ms, created_at)
         VALUES ($id, $user, $kind, $provider, $model, $requests, $input, $output, $audio, $cost, $cacheRead, $cacheWrite, $reasoning,
           $savings, $tier, $upstream, $accountId, $status, $latency, $ttft, $now)`,
      )
      .run({
        id: newHubId("use"),
        user: input.userId,
        kind: input.kind,
        provider: input.provider,
        model: input.model,
        requests: input.requests ?? 1,
        input: input.inputTokens,
        output: input.outputTokens,
        audio: input.audioSeconds,
        cost: input.estimatedCostUsd,
        cacheRead: Math.max(0, Math.round(input.cacheReadTokens ?? 0)),
        cacheWrite: Math.max(0, Math.round(input.cacheWriteTokens ?? 0)),
        reasoning: Math.max(0, Math.round(input.reasoningTokens ?? 0)),
        savings: input.estimatedCacheSavingsUsd ?? 0,
        tier: input.serviceTier ?? "",
        upstream: input.upstream ?? "",
        accountId: input.accountId ?? null,
        status: input.statusCode ?? 200,
        latency: Math.max(0, Math.round(input.latencyMs ?? 0)),
        ttft: input.ttftMs == null ? null : Math.max(0, Math.round(input.ttftMs)),
        now: input.createdAt ?? nowIso(),
      });
  }

  /** Tokens (input + output) a user consumed since `since`. */
  tokensUsedSince(userId: string, since: string): number {
    const row = this.raw
      .query("SELECT SUM(input_tokens + output_tokens) AS n FROM hub_usage_logs WHERE user_id = ? AND created_at >= ?")
      .get(userId, since) as { n: number | null };
    return row.n ?? 0;
  }

  usageTotals(since: string, userId?: string): UsageTotals {
    const sql = `SELECT ${USAGE_AGG_SQL}
      FROM hub_usage_logs WHERE created_at >= $since ${userId ? "AND user_id = $user" : ""}`;
    const params: Record<string, string> = { since };
    if (userId) params.user = userId;
    return toTotals(this.raw.query(sql).get(params) as UsageAggRow | null);
  }

  /** Usage grouped by user × provider × model × kind since `since`. */
  usageSummary(since: string, userId?: string): HubUsageSummaryRow[] {
    const sql = `SELECT l.user_id, MAX(u.name) AS user_name, l.provider, l.model, l.kind, ${USAGE_AGG_SQL}
      FROM hub_usage_logs l LEFT JOIN hub_users u ON u.id = l.user_id
      WHERE l.created_at >= $since ${userId ? "AND l.user_id = $user" : ""}
      GROUP BY l.user_id, l.provider, l.model, l.kind ORDER BY cost DESC, requests DESC`;
    const params: Record<string, string> = { since };
    if (userId) params.user = userId;
    const rows = this.raw.query(sql).all(params) as (UsageAggRow & {
      user_id: string;
      user_name: string | null;
      provider: string;
      model: string;
      kind: HubUsageKind;
    })[];
    return rows.map((r) => ({
      userId: r.user_id,
      ...(r.user_name ? { userName: r.user_name } : {}),
      provider: r.provider,
      model: r.model,
      kind: r.kind,
      ...toTotals(r),
    }));
  }

  /** Usage grouped by one dimension (`user_id` or `provider`) since `since`. */
  usageBy(dimension: "user_id" | "provider", since: string): ({ key: string } & UsageTotals)[] {
    const rows = this.raw
      .query(
        `SELECT ${dimension} AS key, ${USAGE_AGG_SQL}
         FROM hub_usage_logs WHERE created_at >= ? GROUP BY ${dimension} ORDER BY cost DESC`,
      )
      .all(since) as (UsageAggRow & { key: string })[];
    return rows.map((r) => ({ key: r.key, ...toTotals(r) }));
  }

  // -- native providers & accounts -----------------------------------------

  listProviders(): HubProvider[] {
    return (this.raw.query("SELECT * FROM hub_providers ORDER BY created_at ASC, slug ASC").all() as ProviderRow[]).map(toProvider);
  }

  /** Look up a provider by `id` OR `slug` (preferring an exact `id` match). */
  getProvider(idOrSlug: string): HubProvider | null {
    const row = this.raw
      .query("SELECT * FROM hub_providers WHERE id = $v OR slug = $v ORDER BY CASE WHEN id = $v THEN 0 ELSE 1 END LIMIT 1")
      .get({ v: idOrSlug }) as ProviderRow | null;
    return row ? toProvider(row) : null;
  }

  getProviderBySlug(slug: string): HubProvider | null {
    const row = this.raw.query("SELECT * FROM hub_providers WHERE slug = ?").get(slug) as ProviderRow | null;
    return row ? toProvider(row) : null;
  }

  createProvider(input: CreateProviderInput): HubProvider {
    const slug = HubProviderSlugSchema.parse(input.slug.trim());
    const type = HubProviderTypeSchema.parse(input.type);
    const name = input.name.trim();
    if (!name) throw new Error("provider name must not be empty");
    const id = newHubId("prv");
    const now = nowIso();
    this.raw
      .query(
        `INSERT INTO hub_providers (id, slug, name, type, enabled, config_json, created_at, updated_at)
         VALUES ($id, $slug, $name, $type, $enabled, $config, $now, $now)`,
      )
      .run({
        id,
        slug,
        name,
        type,
        enabled: input.enabled === false ? 0 : 1,
        config: JSON.stringify(input.config ?? {}),
        now,
      });
    return this.getProvider(id) as HubProvider;
  }

  updateProvider(idOrSlug: string, patch: UpdateProviderPatch): HubProvider | null {
    const current = this.getProvider(idOrSlug);
    if (!current) return null;
    const slug = patch.slug !== undefined ? HubProviderSlugSchema.parse(patch.slug.trim()) : current.slug;
    const name = patch.name !== undefined ? patch.name.trim() : current.name;
    if (!name) throw new Error("provider name must not be empty");
    const enabled = patch.enabled !== undefined ? patch.enabled : current.enabled;
    const config: HubProviderConfig =
      patch.config !== undefined
        ? {
            ...current.config,
            ...Object.fromEntries(Object.entries(patch.config).filter(([, v]) => v !== undefined)),
          }
        : current.config;
    this.raw
      .query(
        `UPDATE hub_providers SET slug = $slug, name = $name, enabled = $enabled, config_json = $config, updated_at = $now WHERE id = $id`,
      )
      .run({
        id: current.id,
        slug,
        name,
        enabled: enabled ? 1 : 0,
        config: JSON.stringify(config),
        now: nowIso(),
      });
    return this.getProvider(current.id);
  }

  deleteProvider(idOrSlug: string): boolean {
    const current = this.getProvider(idOrSlug);
    if (!current) return false;
    return this.raw.query("DELETE FROM hub_providers WHERE id = ?").run(current.id).changes > 0;
  }

  /**
   * Secret-free provider summary for public/admin endpoints.
   * `activeAccountCount` counts enabled accounts whose cooldown is absent or expired.
   */
  summarizeProvider(provider: HubProvider, publicUrl: string, includeAccounts = false, now: Date = new Date()): HubProviderSummary {
    const accounts = this.listProviderAccounts(provider.id);
    const nowMs = now.getTime();
    const activeAccountCount = accounts.filter((a) => {
      if (a.disabled) return false;
      if (!a.cooldownUntil) return true;
      const cd = Date.parse(a.cooldownUntil);
      return Number.isNaN(cd) || cd <= nowMs;
    }).length;
    const base = publicUrl.replace(/\/+$/, "");
    const configSummary = summarizeProviderConfig(provider);
    return {
      id: provider.id,
      slug: provider.slug,
      name: provider.name,
      type: provider.type,
      enabled: provider.enabled,
      endpointUrl: `${base}/p/${provider.slug}`,
      protocol: hubProviderProtocol(provider.type),
      ...(provider.config.models && provider.config.models.length > 0 ? { models: [...provider.config.models] } : {}),
      ...(configSummary ? { configSummary } : {}),
      accountCount: accounts.length,
      activeAccountCount,
      ...(includeAccounts ? { accounts: accounts.map(sanitizeProviderAccount) } : {}),
      createdAt: provider.createdAt,
      updatedAt: provider.updatedAt,
    };
  }

  listProviderAccounts(providerId: string): HubProviderAccount[] {
    return (
      this.raw.query("SELECT * FROM hub_provider_accounts WHERE provider_id = ? ORDER BY created_at ASC, id ASC").all(providerId) as ProviderAccountRow[]
    ).map(toProviderAccount);
  }

  listAllProviderAccounts(): HubProviderAccount[] {
    return (this.raw.query("SELECT * FROM hub_provider_accounts ORDER BY provider_id ASC, created_at ASC, id ASC").all() as ProviderAccountRow[]).map(
      toProviderAccount,
    );
  }

  /** Enabled, non-cooled-down accounts for a provider ordered least-recently-used first. */
  selectAvailableProviderAccounts(providerId: string, now: Date = new Date()): HubProviderAccount[] {
    const nowMs = now.getTime();
    return this.listProviderAccounts(providerId)
      .filter((a) => {
        if (a.disabled) return false;
        if (!a.cooldownUntil) return true;
        const cd = Date.parse(a.cooldownUntil);
        return Number.isNaN(cd) || cd <= nowMs;
      })
      .sort((a, b) => {
        if (!a.lastUsedAt && !b.lastUsedAt) return a.createdAt.localeCompare(b.createdAt);
        if (!a.lastUsedAt) return -1;
        if (!b.lastUsedAt) return 1;
        return a.lastUsedAt.localeCompare(b.lastUsedAt) || a.createdAt.localeCompare(b.createdAt);
      });
  }

  getProviderAccount(accountId: string): HubProviderAccount | null {
    const row = this.raw.query("SELECT * FROM hub_provider_accounts WHERE id = ?").get(accountId) as ProviderAccountRow | null;
    return row ? toProviderAccount(row) : null;
  }

  createProviderAccount(input: CreateProviderAccountInput): HubProviderAccount {
    const id = newHubId("acc");
    const now = nowIso();
    const quotaUpdatedAt = input.quotaUpdatedAt !== undefined ? input.quotaUpdatedAt : input.quota ? input.quota.fetchedAt || now : null;
    this.raw
      .query(
        `INSERT INTO hub_provider_accounts (
           id, provider_id, label, email, account_id, project_id, plan_type,
           access_token, refresh_token, id_token, expires_at, metadata_json,
           quota_json, quota_updated_at, disabled, created_at, updated_at
         )
         VALUES (
           $id, $providerId, $label, $email, $accountId, $projectId, $planType,
           $accessToken, $refreshToken, $idToken, $expiresAt, $metadata,
           $quota, $quotaUpdatedAt, $disabled, $now, $now
         )`,
      )
      .run({
        id,
        providerId: input.providerId,
        label: (input.label ?? "").trim(),
        email: input.email ?? null,
        accountId: input.accountId ?? null,
        projectId: input.projectId ?? null,
        planType: input.planType ?? null,
        accessToken: input.accessToken,
        refreshToken: input.refreshToken ?? null,
        idToken: input.idToken ?? null,
        expiresAt: input.expiresAt ?? null,
        metadata: JSON.stringify(input.metadata ?? {}),
        quota: input.quota ? JSON.stringify(input.quota) : null,
        quotaUpdatedAt,
        disabled: input.disabled ? 1 : 0,
        now,
      });
    return this.getProviderAccount(id) as HubProviderAccount;
  }

  /**
   * Insert a provider account, or update an existing account under the same provider
   * when `(providerId, accountId)` or `(providerId, lower(email))` already matches
   * so re-authenticating updates tokens cleanly instead of creating duplicates.
   */
  upsertProviderAccount(input: CreateProviderAccountInput): HubProviderAccount {
    let existingRow: ProviderAccountRow | null = null;
    if (input.accountId) {
      existingRow = this.raw
        .query("SELECT * FROM hub_provider_accounts WHERE provider_id = ? AND account_id = ? LIMIT 1")
        .get(input.providerId, input.accountId) as ProviderAccountRow | null;
    }
    if (!existingRow && input.email) {
      existingRow = this.raw
        .query("SELECT * FROM hub_provider_accounts WHERE provider_id = ? AND LOWER(email) = LOWER(?) LIMIT 1")
        .get(input.providerId, input.email) as ProviderAccountRow | null;
    }
    if (!existingRow) return this.createProviderAccount(input);

    const existing = toProviderAccount(existingRow);
    const now = nowIso();
    const label = input.label !== undefined && input.label.trim() !== "" ? input.label.trim() : existing.label;
    const quota = input.quota !== undefined ? input.quota : existing.quota;
    const quotaUpdatedAt =
      input.quotaUpdatedAt !== undefined
        ? input.quotaUpdatedAt
        : input.quota
          ? input.quota.fetchedAt || now
          : existing.quotaUpdatedAt;

    this.raw
      .query(
        `UPDATE hub_provider_accounts
         SET label = $label, email = $email, account_id = $accountId, project_id = $projectId, plan_type = $planType,
             access_token = $accessToken, refresh_token = $refreshToken, id_token = $idToken, expires_at = $expiresAt,
             metadata_json = $metadata, quota_json = $quota, quota_updated_at = $quotaUpdatedAt,
             cooldown_until = NULL, last_error = NULL, disabled = $disabled, updated_at = $now
         WHERE id = $id`,
      )
      .run({
        id: existing.id,
        label,
        email: input.email ?? existing.email,
        accountId: input.accountId ?? existing.accountId,
        projectId: input.projectId ?? existing.projectId,
        planType: input.planType ?? existing.planType,
        accessToken: input.accessToken,
        refreshToken: input.refreshToken ?? existing.refreshToken,
        idToken: input.idToken ?? existing.idToken,
        expiresAt: input.expiresAt !== undefined ? input.expiresAt : existing.expiresAt,
        metadata: JSON.stringify({ ...existing.metadata, ...(input.metadata ?? {}) }),
        quota: quota ? JSON.stringify(quota) : null,
        quotaUpdatedAt,
        disabled: input.disabled !== undefined ? (input.disabled ? 1 : 0) : existing.disabled ? 1 : 0,
        now,
      });
    return this.getProviderAccount(existing.id) as HubProviderAccount;
  }

  updateProviderAccountTokens(accountId: string, patch: UpdateProviderAccountTokensPatch): HubProviderAccount | null {
    const existing = this.getProviderAccount(accountId);
    if (!existing) return null;
    const clearError = patch.clearError === true;
    this.raw
      .query(
        `UPDATE hub_provider_accounts
         SET access_token = $accessToken, refresh_token = $refreshToken, id_token = $idToken, expires_at = $expiresAt,
             email = $email, account_id = $accountId, project_id = $projectId, plan_type = $planType,
             metadata_json = $metadata, cooldown_until = $cooldown, last_error = $lastError, updated_at = $now
         WHERE id = $id`,
      )
      .run({
        id: existing.id,
        accessToken: patch.accessToken !== undefined ? patch.accessToken : existing.accessToken,
        refreshToken: patch.refreshToken !== undefined ? patch.refreshToken : existing.refreshToken,
        idToken: patch.idToken !== undefined ? patch.idToken : existing.idToken,
        expiresAt: patch.expiresAt !== undefined ? patch.expiresAt : existing.expiresAt,
        email: patch.email !== undefined ? patch.email : existing.email,
        accountId: patch.accountId !== undefined ? patch.accountId : existing.accountId,
        projectId: patch.projectId !== undefined ? patch.projectId : existing.projectId,
        planType: patch.planType !== undefined ? patch.planType : existing.planType,
        metadata: JSON.stringify(patch.metadata ? { ...existing.metadata, ...patch.metadata } : existing.metadata),
        cooldown: clearError ? null : existing.cooldownUntil,
        lastError: clearError ? null : existing.lastError,
        now: nowIso(),
      });
    return this.getProviderAccount(existing.id);
  }

  updateProviderAccountQuota(accountId: string, quota: ProviderQuotaSnapshot, fetchedAt?: string): HubProviderAccount | null {
    const existing = this.getProviderAccount(accountId);
    if (!existing) return null;
    const now = nowIso();
    const at = fetchedAt ?? quota.fetchedAt ?? now;
    const planType = quota.planType ? quota.planType : existing.planType;
    this.raw
      .query(
        `UPDATE hub_provider_accounts
         SET quota_json = $quota, quota_updated_at = $at, plan_type = $planType, updated_at = $now
         WHERE id = $id`,
      )
      .run({
        id: existing.id,
        quota: JSON.stringify(quota),
        at,
        planType,
        now,
      });
    return this.getProviderAccount(existing.id);
  }

  markProviderAccountUsed(accountId: string, at?: string): void {
    const now = nowIso();
    const ts = at ?? now;
    this.raw
      .query("UPDATE hub_provider_accounts SET last_used_at = $ts, last_error = NULL, updated_at = $now WHERE id = $id")
      .run({ id: accountId, ts, now });
  }

  markProviderAccountError(accountId: string, error: string, cooldownUntil?: string | null): void {
    const now = nowIso();
    if (cooldownUntil === undefined) {
      this.raw
        .query("UPDATE hub_provider_accounts SET last_error = $error, updated_at = $now WHERE id = $id")
        .run({ id: accountId, error, now });
      return;
    }
    this.raw
      .query("UPDATE hub_provider_accounts SET last_error = $error, cooldown_until = $cooldown, updated_at = $now WHERE id = $id")
      .run({ id: accountId, error, cooldown: cooldownUntil, now });
  }

  updateProviderAccount(accountId: string, patch: UpdateProviderAccountPatch): HubProviderAccount | null {
    const existing = this.getProviderAccount(accountId);
    if (!existing) return null;
    this.raw
      .query(
        `UPDATE hub_provider_accounts
         SET label = $label, disabled = $disabled, cooldown_until = $cooldown, last_error = $lastError, updated_at = $now
         WHERE id = $id`,
      )
      .run({
        id: existing.id,
        label: patch.label !== undefined ? patch.label.trim() : existing.label,
        disabled: patch.disabled !== undefined ? (patch.disabled ? 1 : 0) : existing.disabled ? 1 : 0,
        cooldown: patch.cooldownUntil !== undefined ? patch.cooldownUntil : existing.cooldownUntil,
        lastError: patch.lastError !== undefined ? patch.lastError : existing.lastError,
        now: nowIso(),
      });
    return this.getProviderAccount(existing.id);
  }

  deleteProviderAccount(accountId: string): boolean {
    return this.raw.query("DELETE FROM hub_provider_accounts WHERE id = ?").run(accountId).changes > 0;
  }

  sanitizeProviderAccount(account: HubProviderAccount): HubProviderAccountSummary {
    return sanitizeProviderAccount(account);
  }

  // -- rolling USD budgets & bird's-eye overview ---------------------------

  private resolveBudgetUser(user: HubUser | string): HubUser | null {
    return typeof user === "string" ? this.getUser(user) : user;
  }

  private rollingSpendSummary(userId: string, cutoffIso: string): { spent: number; oldestSpendAt: string | null } {
    const row = this.raw
      .query(
        `SELECT SUM(estimated_cost_usd) AS spent,
           MIN(CASE WHEN estimated_cost_usd > 0 THEN created_at END) AS oldest
         FROM hub_usage_logs WHERE user_id = ? AND created_at >= ?`,
      )
      .get(userId, cutoffIso) as { spent: number | null; oldest: string | null };
    return { spent: row.spent ?? 0, oldestSpendAt: row.oldest ?? null };
  }

  /**
   * Compute live rolling 5-hour, rolling 7-day, calendar-month USD, and calendar-month token
   * budget status for `user`.
   */
  userBudgetStatus(user: HubUser | string, now: Date = new Date()): HubUserBudgetStatus {
    const u = this.resolveBudgetUser(user);
    if (!u) {
      return {
        window5h: buildBudgetWindow(0, null, null),
        windowWeekly: buildBudgetWindow(0, null, null),
        windowMonthlyUsd: buildBudgetWindow(0, null, null),
        monthlyTokens: { used: 0, limit: null },
      };
    }
    const nowMs = now.getTime();
    const s5 = this.rollingSpendSummary(u.id, new Date(nowMs - WINDOW_5H_MS).toISOString());
    const s7 = this.rollingSpendSummary(u.id, new Date(nowMs - WINDOW_7D_MS).toISOString());
    const monthCutoff = monthStart(now);
    const monthRow = this.raw
      .query("SELECT SUM(estimated_cost_usd) AS spent, SUM(input_tokens + output_tokens) AS tokens FROM hub_usage_logs WHERE user_id = ? AND created_at >= ?")
      .get(u.id, monthCutoff) as { spent: number | null; tokens: number | null };
    const monthSpent = monthRow.spent ?? 0;

    return {
      window5h: buildBudgetWindow(s5.spent, u.limit5hUsd, rollingResetAt(s5.oldestSpendAt, WINDOW_5H_MS)),
      windowWeekly: buildBudgetWindow(s7.spent, u.limitWeeklyUsd, rollingResetAt(s7.oldestSpendAt, WINDOW_7D_MS)),
      windowMonthlyUsd: buildBudgetWindow(
        monthSpent,
        u.limitMonthlyUsd,
        monthSpent > 0 || u.limitMonthlyUsd !== null ? nextMonthStart(now) : null,
      ),
      monthlyTokens: { used: monthRow.tokens ?? 0, limit: u.monthlyTokenLimit },
    };
  }

  /**
   * Enforce rolling 5h, rolling 7d, and calendar-month USD limits.
   * Returns `{ allowed: true, status }` or `{ allowed: false, window, spentUsd, limitUsd, resetAt, retryAfterSeconds, status }`.
   */
  checkUserRollingBudget(user: HubUser | string, now: Date = new Date()): RollingBudgetCheckResult {
    const status = this.userBudgetStatus(user, now);
    const nowMs = now.getTime();
    const checks: readonly [RollingBudgetWindowKind, HubUserBudgetWindow | undefined][] = [
      ["5h", status.window5h],
      ["7d", status.windowWeekly],
      ["monthly_usd", status.windowMonthlyUsd],
    ];
    for (const [kind, win] of checks) {
      if (!win || win.limitUsd === null) continue;
      if (win.spentUsd >= win.limitUsd) {
        const retryAfterSeconds =
          win.resetAt !== null ? Math.max(1, Math.ceil((Date.parse(win.resetAt) - nowMs) / 1000)) : 0;
        return {
          allowed: false,
          window: kind,
          spentUsd: win.spentUsd,
          limitUsd: win.limitUsd,
          resetAt: win.resetAt,
          retryAfterSeconds,
          status,
        };
      }
    }
    return { allowed: true, status };
  }

  /**
   * Bird's-eye overview of all users (including 0-usage users) with live 5h/weekly USD budgets,
   * token breakdown, spend, request counts, and per-provider splits over the last `days` days.
   */
  birdseyeUsageOverview(opts: BirdseyeUsageOptions = {}): HubBirdseyeUsageOverview {
    return queryBirdseyeUsageOverview(this.raw, opts);
  }
}
