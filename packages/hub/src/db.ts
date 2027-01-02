import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import {
  cleanDeviceName,
  HUB_API_KEY_PROVIDER_TYPES,
  HUB_POOLED_PROVIDER_NAMES,
  HUB_POOLED_PROVIDER_TYPES,
  HubAccountAccessSchema,
  HubAccountKindSchema,
  HubAppPartRecallSchema,
  inferHubAppPartRecallKind,
  isPooledProviderType,
  type HubAccountAccess,
  type HubAccountKind,
  type HubAppPartRecall,
  type HubRecalledApp,
  type HubAuditEntry,
  type HubAutomationRunReport,
  type HubBirdseyeProviderBreakdown,
  type HubBirdseyeUsageOverview,
  type HubBirdseyeUserRow,
  type HubNPlusOneWarning,
  type HubPooledProviderType,
  type HubProviderAccountLimit,
  type HubProviderAccountSummary,
  type HubProviderConfig,
  type HubProviderConfigSummary,
  type HubProviderSummary,
  type HubProviderType,
  type HubQueuedEvent,
  type HubRole,
  type HubUserRole,
  type HubUsageKind,
  type HubUsageSummaryRow,
  type HubUserBudgetStatus,
  type HubUserBudgetWindow,
  type HubWebhook,
  type HubWebhookId,
  type HubWebhookKind,
  type IssueAttachment,
  type IssueReport,
  type IssueStatus,
  type ProviderQuotaSnapshot,
  HubProviderSlugSchema,
  HubProviderTypeSchema,
  HubWebhookSchema,
  hubProviderProtocol,
  ulid,
} from "@helm/protocol";
import { HubSyncCloudStore } from "./sync-cloud-store";

/**
 * Hub storage: one SQLite file (WAL) holding users, hashed API keys, the
 * durable webhook event queue + per-device cursors + claims between a user's computers,
 * automation run telemetry, issue reports, and proxy usage logs.
 */

/** Ordered schema migrations; `PRAGMA user_version` records the last one applied. Exported for upgrade tests. */
export const HUB_MIGRATIONS: readonly { version: number; sql: string; foreignKeysOff?: boolean; run?: (db: Database) => void }[] = [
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
  {
    // Every webhook and every event belongs to one user. The old webhooks, what was queued and its claims are dropped.
    // Events go on counting where they were: each computer asks for what came after the last number it had.
    version: 13,
    sql: `
UPDATE hub_users SET webhook_token = id;
DROP TABLE hub_webhook_sources;
DROP TABLE hub_event_claims;
DROP INDEX hub_events_user_seq;
DROP INDEX hub_events_scope_seq;
DROP INDEX hub_events_dedupe;
DROP INDEX idx_hub_events_source_id;
ALTER TABLE hub_events RENAME TO old_hub_events;

CREATE TABLE hub_webhooks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
  address TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('github', 'slack', 'generic')),
  secret TEXT NOT NULL,
  signature_header TEXT,
  default_topic TEXT NOT NULL DEFAULT '',
  link_kind TEXT,
  external_id_path TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX hub_webhooks_user ON hub_webhooks(user_id, created_at DESC);

CREATE TABLE hub_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
  webhook_id TEXT NOT NULL,
  topic TEXT NOT NULL,
  source TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  headers_json TEXT NOT NULL,
  dedupe_key TEXT,
  received_at TEXT NOT NULL
);
CREATE INDEX hub_events_user_seq ON hub_events(user_id, seq);
CREATE UNIQUE INDEX hub_events_dedupe ON hub_events(webhook_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
INSERT INTO sqlite_sequence (name, seq) SELECT 'hub_events', seq FROM sqlite_sequence WHERE name = 'old_hub_events';
DROP TABLE old_hub_events;

CREATE TABLE hub_event_claims (
  event_id TEXT NOT NULL REFERENCES hub_events(id) ON DELETE CASCADE,
  handler TEXT NOT NULL,
  device_id TEXT NOT NULL,
  claimed_at TEXT NOT NULL,
  PRIMARY KEY (event_id, handler)
);
`,
  },
  {
    // Synced files: whether they can be run, and what was replaced or deleted, so it can be brought back.
    version: 14,
    sql: `
ALTER TABLE hub_sync_files ADD COLUMN executable INTEGER NOT NULL DEFAULT 0;

CREATE TABLE hub_sync_file_versions (
  user_id TEXT NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
  namespace TEXT NOT NULL,
  path TEXT NOT NULL,
  version INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  mtime_ms INTEGER NOT NULL,
  executable INTEGER NOT NULL,
  replaced_at TEXT NOT NULL,
  PRIMARY KEY (user_id, namespace, path, version)
);
CREATE INDEX hub_sync_file_versions_sha ON hub_sync_file_versions(sha256);
CREATE INDEX hub_sync_files_sha ON hub_sync_files(sha256);
`,
  },
  {
    // The Hub key a Cloud Pod works with, kept so that its settings stay the same from one ensure to the next.
    // "stopped" has every pod set up again, with that key, the next time it is used.
    version: 15,
    sql: `
ALTER TABLE hub_cloud_pods ADD COLUMN hub_api_key TEXT NOT NULL DEFAULT '';
UPDATE hub_cloud_pods SET status = 'stopped';
`,
  },
  {
    // Accounts belong to their users: invites, a key per device, and a log of what was done to an account.
    // Every key goes on working. Who was disabled before this has no `delete_at`: the update deletes nobody.
    // Before version 15 a container's key synced to all of its person's computers and took the place of theirs. Such a
    // key belongs to a device: taken for the container's, it would stop, and sign them all out, with the container's
    // next key. Only the key that version 15 kept for a container is that container's alone.
    version: 16,
    sql: `
ALTER TABLE hub_users ADD COLUMN delete_at TEXT;
ALTER TABLE hub_api_keys ADD COLUMN kind TEXT NOT NULL DEFAULT 'device' CHECK (kind IN ('device', 'cloud'));
ALTER TABLE hub_api_keys ADD COLUMN revoked_why TEXT;
UPDATE hub_api_keys SET kind = 'cloud' WHERE label LIKE 'cloud-pod-%' AND EXISTS (
  SELECT 1 FROM hub_cloud_pods p WHERE p.user_id = hub_api_keys.user_id AND p.hub_api_key <> '' AND substr(p.hub_api_key, 1, 10) = key_prefix);
ALTER TABLE hub_mesh_peers ADD COLUMN key_id TEXT;

CREATE TABLE hub_invites (
  user_id TEXT PRIMARY KEY REFERENCES hub_users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  key_id TEXT
);

-- Which hosts have files of a user. The files stay when a container is deleted, so this outlives hub_cloud_pods.
-- Of containers deleted before this only the region is known, from their keys.
CREATE TABLE hub_cloud_files (
  user_id TEXT NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL REFERENCES hub_cloud_hosts(id) ON DELETE CASCADE,
  forgotten_pod INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, host_id)
);
INSERT INTO hub_cloud_files (user_id, host_id) SELECT user_id, host_id FROM hub_cloud_pods;
INSERT OR IGNORE INTO hub_cloud_files (user_id, host_id) SELECT k.user_id, h.id FROM hub_api_keys k JOIN hub_cloud_hosts h ON k.label = 'cloud-pod-' || h.region;
UPDATE hub_api_keys SET label = 'Shared with the old container (' || label || ')' WHERE label LIKE 'cloud-pod-%' AND kind = 'device';

CREATE TABLE hub_audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor_id TEXT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  user_id TEXT,
  user_label TEXT,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX hub_audit_log_user ON hub_audit_log(user_id, seq DESC);
`,
  },
  {
    // Company API keys next to subscriptions, and which of the two each user may use.
    version: 17,
    sql: `
ALTER TABLE hub_provider_accounts ADD COLUMN kind TEXT NOT NULL DEFAULT 'subscription';
ALTER TABLE hub_users ADD COLUMN account_access TEXT NOT NULL DEFAULT 'any';
`,
  },
  {
    // Turns that go on on another computer (`run-keeper.ts`): the computers, with the goodbye of those that left, and
    // the turns with what each one did. Times are milliseconds since 1970.
    version: 18,
    sql: `
CREATE TABLE hub_run_pods (
  user_id TEXT NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
  pod_id TEXT NOT NULL,
  yields INTEGER NOT NULL,
  seen_at INTEGER NOT NULL,
  goodbye_json TEXT,
  PRIMARY KEY (user_id, pod_id)
);
CREATE TABLE hub_runs (
  user_id TEXT NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  run_json TEXT NOT NULL,
  changed_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, run_id)
);
CREATE TABLE hub_run_steps (
  n INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  step_json TEXT NOT NULL,
  UNIQUE (user_id, run_id, step_id),
  FOREIGN KEY (user_id, run_id) REFERENCES hub_runs(user_id, run_id) ON DELETE CASCADE
);
`,
  },
  {
    // An event waits until one of its user's computers says that it is done with it. What any computer had acked is done.
    version: 19,
    sql: `
ALTER TABLE hub_events ADD COLUMN done_at TEXT;
UPDATE hub_events SET done_at = received_at WHERE seq <= IFNULL(
  (SELECT MAX(last_ack_seq) FROM hub_event_cursors c WHERE c.user_id = hub_events.user_id), 0);
DROP TABLE hub_event_claims;
DROP TABLE hub_event_cursors;
CREATE INDEX hub_events_waiting ON hub_events(user_id, seq) WHERE done_at IS NULL;
CREATE INDEX hub_events_done ON hub_events(user_id, done_at) WHERE done_at IS NOT NULL;
`,
  },
  {
    // Apps catalogue, immutable per-app releases, approval queue, installs, company setup releases,
    // and expanded user roles (person / editor / admin, keeping legacy 'member') + trusted_app_author.
    version: 20,
    foreignKeysOff: true,
    sql: `
CREATE TABLE hub_users_new (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('member', 'person', 'editor', 'admin')),
  webhook_token TEXT NOT NULL UNIQUE,
  allowed_providers_json TEXT NOT NULL DEFAULT '[]',
  monthly_token_limit INTEGER,
  disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  limit_5h_usd REAL,
  limit_weekly_usd REAL,
  limit_monthly_usd REAL,
  sync_key TEXT,
  preferred_region TEXT,
  storage_quota_bytes INTEGER,
  mesh_token TEXT,
  delete_at TEXT,
  account_access TEXT NOT NULL DEFAULT 'any',
  trusted_app_author INTEGER NOT NULL DEFAULT 0 CHECK (trusted_app_author IN (0, 1))
);
INSERT INTO hub_users_new (
  id, email, name, role, webhook_token, allowed_providers_json, monthly_token_limit, disabled,
  created_at, updated_at, limit_5h_usd, limit_weekly_usd, limit_monthly_usd, sync_key,
  preferred_region, storage_quota_bytes, mesh_token, delete_at, account_access, trusted_app_author
)
SELECT
  id, email, name, role, webhook_token, allowed_providers_json, monthly_token_limit, disabled,
  created_at, updated_at, limit_5h_usd, limit_weekly_usd, limit_monthly_usd, sync_key,
  preferred_region, storage_quota_bytes, mesh_token, delete_at, account_access, 0
FROM hub_users;
DROP TABLE hub_users;
ALTER TABLE hub_users_new RENAME TO hub_users;

CREATE TABLE hub_apps (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  about TEXT NOT NULL DEFAULT '',
  icon TEXT NOT NULL DEFAULT '',
  owner_id TEXT,
  owner_name TEXT NOT NULL DEFAULT '',
  audience TEXT NOT NULL DEFAULT 'opt_in' CHECK (audience IN ('everybody', 'opt_in')),
  state TEXT NOT NULL CHECK (state IN ('waiting', 'live', 'withdrawn')),
  recalled INTEGER NOT NULL DEFAULT 0 CHECK (recalled IN (0, 1)),
  state_reason TEXT NOT NULL DEFAULT '',
  release INTEGER NOT NULL DEFAULT 0,
  latest_commit TEXT,
  latest_hash TEXT,
  locks_json TEXT NOT NULL DEFAULT '[]',
  recalls_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_hub_apps_state ON hub_apps(state, recalled, updated_at DESC);
CREATE INDEX idx_hub_apps_owner ON hub_apps(owner_id);

CREATE TABLE hub_releases (
  app_id TEXT NOT NULL REFERENCES hub_apps(id) ON DELETE CASCADE,
  number INTEGER NOT NULL,
  commit_sha TEXT NOT NULL,
  hash TEXT NOT NULL,
  words TEXT NOT NULL DEFAULT '',
  author_id TEXT,
  author_name TEXT NOT NULL DEFAULT '',
  approved_by TEXT,
  at TEXT NOT NULL,
  PRIMARY KEY (app_id, number)
);
CREATE UNIQUE INDEX idx_hub_releases_commit ON hub_releases(app_id, commit_sha);
CREATE INDEX idx_hub_releases_app_num ON hub_releases(app_id, number DESC);

CREATE TABLE hub_release_docs (
  app_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  doc_json TEXT NOT NULL,
  PRIMARY KEY (app_id, number),
  FOREIGN KEY (app_id, number) REFERENCES hub_releases(app_id, number) ON DELETE CASCADE
);

CREATE TABLE hub_app_approvals (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL REFERENCES hub_apps(id) ON DELETE CASCADE,
  release_number INTEGER NOT NULL,
  pending_ref TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  hash TEXT NOT NULL,
  name TEXT NOT NULL,
  about TEXT NOT NULL DEFAULT '',
  icon TEXT NOT NULL DEFAULT '',
  audience TEXT NOT NULL DEFAULT 'opt_in' CHECK (audience IN ('everybody', 'opt_in')),
  author_id TEXT,
  author_name TEXT NOT NULL DEFAULT '',
  words TEXT NOT NULL DEFAULT '',
  reads_json TEXT NOT NULL DEFAULT '[]',
  writes_json TEXT NOT NULL DEFAULT '[]',
  changes_json TEXT NOT NULL DEFAULT '[]',
  screenshots_json TEXT NOT NULL DEFAULT '[]',
  requires_approval_reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('waiting', 'approved', 'rejected')),
  decided_by TEXT,
  decision_word TEXT NOT NULL DEFAULT '',
  decided_at TEXT,
  doc_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_hub_app_approvals_status ON hub_app_approvals(status, created_at DESC);
CREATE INDEX idx_hub_app_approvals_app ON hub_app_approvals(app_id, created_at DESC);
CREATE INDEX idx_hub_app_approvals_ref ON hub_app_approvals(app_id, pending_ref);

CREATE TABLE hub_installs (
  app_id TEXT NOT NULL REFERENCES hub_apps(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
  release INTEGER NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (app_id, user_id)
);
CREATE INDEX idx_hub_installs_user ON hub_installs(user_id);

CREATE TABLE hub_setup_releases (
  number INTEGER PRIMARY KEY,
  commit_sha TEXT NOT NULL UNIQUE,
  hash TEXT NOT NULL,
  words TEXT NOT NULL DEFAULT '',
  author_id TEXT,
  author_name TEXT NOT NULL DEFAULT '',
  item_count INTEGER NOT NULL DEFAULT 0,
  rolled_back_from INTEGER,
  at TEXT NOT NULL
);

CREATE TABLE hub_setup_release_docs (
  number INTEGER PRIMARY KEY REFERENCES hub_setup_releases(number) ON DELETE CASCADE,
  setup_json TEXT NOT NULL
);

CREATE TABLE hub_idempotency (
  scope TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  request_id TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (scope, actor_key, request_id)
);
CREATE INDEX idx_hub_idempotency_created ON hub_idempotency(created_at);
`,
  },
  {
    version: 21,
    sql: `ALTER TABLE hub_idempotency ADD COLUMN request_hash TEXT NOT NULL DEFAULT '';`,
  },
  {
    // Distinguish phones, computers, and legacy sign-ins on hub_api_keys, plus computer facts on hub_mesh_peers.
    // All existing rows survive; legacy keys already used in hub_mesh_peers are marked as computers.
    version: 22,
    sql: `
ALTER TABLE hub_api_keys ADD COLUMN device_kind TEXT CHECK (device_kind IS NULL OR device_kind IN ('phone', 'computer'));
ALTER TABLE hub_api_keys ADD COLUMN client_id TEXT;
ALTER TABLE hub_api_keys ADD COLUMN client_proof_hash TEXT;
ALTER TABLE hub_api_keys ADD COLUMN created_by_key_id TEXT;
ALTER TABLE hub_api_keys ADD COLUMN label_custom INTEGER NOT NULL DEFAULT 0 CHECK (label_custom IN (0, 1));
UPDATE hub_api_keys SET device_kind = 'computer'
  WHERE kind = 'device' AND device_kind IS NULL
    AND EXISTS (SELECT 1 FROM hub_mesh_peers p WHERE p.user_id = hub_api_keys.user_id AND p.key_id = hub_api_keys.id);
ALTER TABLE hub_mesh_peers ADD COLUMN browsers_json TEXT;
ALTER TABLE hub_mesh_peers ADD COLUMN harnesses_json TEXT;
ALTER TABLE hub_mesh_peers ADD COLUMN always_on INTEGER;
ALTER TABLE hub_mesh_peers ADD COLUMN proof_hash TEXT;
`,
  },
  {
    // One pooled provider row per type for claude / codex / antigravity, legacy slug redirects,
    // durable per-chat account affinity, and per-model-group rate-limit rests.
    version: 23,
    sql: `
CREATE TABLE IF NOT EXISTS hub_provider_addresses (
  slug TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES hub_providers(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS hub_chat_accounts (
  user_id TEXT NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL REFERENCES hub_providers(id) ON DELETE CASCADE,
  chat TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES hub_provider_accounts(id) ON DELETE CASCADE,
  used_at TEXT NOT NULL,
  PRIMARY KEY (user_id, provider_id, chat)
);
CREATE INDEX IF NOT EXISTS idx_hub_chat_accounts_account_used ON hub_chat_accounts(account_id, used_at);
CREATE INDEX IF NOT EXISTS idx_hub_chat_accounts_user_used ON hub_chat_accounts(user_id, used_at);
CREATE INDEX IF NOT EXISTS idx_hub_chat_accounts_used ON hub_chat_accounts(used_at);

CREATE TABLE IF NOT EXISTS hub_account_limits (
  account_id TEXT NOT NULL REFERENCES hub_provider_accounts(id) ON DELETE CASCADE,
  model_group TEXT NOT NULL,
  until TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (account_id, model_group)
);
CREATE INDEX IF NOT EXISTS idx_hub_account_limits_until ON hub_account_limits(until);
`,
    run(db: Database) {
      migrateProviderPools(db);
    },
  },
];

/**
 * True when two provider accounts represent the same vendor seat / API key:
 * - `api_key`: identical raw key (`accessToken`).
 * - `subscription`: every one of `(accountId, email)` that BOTH sides know must be equal,
 *   and at least one of the two must be known on both sides.
 *   (ChatGPT Team seats share `accountId` = workspace id but differ in `email`; one email across
 *   personal and team workspaces shares `email` but differs in `accountId` — both stay separate.)
 */
export function sameProviderAccount(
  a: { kind: string; accountId?: string | null; email?: string | null; accessToken?: string },
  b: { kind: string; accountId?: string | null; email?: string | null; accessToken?: string },
): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "api_key") {
    return Boolean(a.accessToken && b.accessToken && a.accessToken === b.accessToken);
  }
  const aId = a.accountId?.trim() || "";
  const bId = b.accountId?.trim() || "";
  const aEmail = a.email?.trim().toLowerCase() || "";
  const bEmail = b.email?.trim().toLowerCase() || "";

  const bothHaveId = Boolean(aId && bId);
  const bothHaveEmail = Boolean(aEmail && bEmail);
  if (!bothHaveId && !bothHaveEmail) return false;
  if (bothHaveId && aId !== bId) return false;
  if (bothHaveEmail && aEmail !== bEmail) return false;
  return true;
}

/** Merge multiple claude/codex/antigravity provider connections into one pooled row per type (migration 23). */
function migrateProviderPools(db: Database): void {
  const providers = db
    .query("SELECT * FROM hub_providers ORDER BY created_at ASC, id ASC")
    .all() as ProviderRow[];

  const oldSlugToCanonical = new Map<string, HubPooledProviderType>();
  const renamedCompatSlugs = new Map<HubPooledProviderType, string>();
  const enabledSlugsByType = new Map<HubPooledProviderType, string[]>();
  const enabledAccountSourcesByType = new Map<HubPooledProviderType, Set<string>[]>();
  const nowMs = Date.now();

  const parseObj = <T>(raw: string | null, fallback: T): T => {
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  };

  for (const type of HUB_POOLED_PROVIDER_TYPES) {
    const rows = providers.filter((p) => p.type === type);
    if (rows.length === 0) continue;

    const kept = rows[0]!;
    const keptEnabled = rows.some((r) => r.enabled === 1) ? 1 : 0;

    // If a non-pooled row (e.g. openai_compatible) happens to occupy the canonical slug, rename it out of the way.
    const slugBlocker = db
      .query("SELECT id, slug FROM hub_providers WHERE slug = ? AND type <> ?")
      .get(type, type) as { id: string; slug: string } | null;
    if (slugBlocker) {
      let candidate = `${type}-custom`;
      let suffix = 2;
      while (
        db.query("SELECT 1 FROM hub_providers WHERE slug = ?").get(candidate) ||
        db.query("SELECT 1 FROM hub_provider_addresses WHERE slug = ?").get(candidate)
      ) {
        candidate = `${type}-custom-${suffix++}`;
      }
      db.query("UPDATE hub_providers SET slug = ? WHERE id = ?").run(candidate, slugBlocker.id);
      renamedCompatSlugs.set(type, candidate);
    }

    interface MigratingAccount {
      row: ProviderAccountRow;
      metadata: Record<string, unknown>;
      label: string;
      disabled: number;
      sourceSlug: string;
      sourceEnabled: boolean;
    }

    enabledSlugsByType.set(
      type,
      rows.filter((r) => r.enabled === 1).map((r) => r.slug),
    );
    const enabledAccountSources: Set<string>[] = [];

    const collected: MigratingAccount[] = [];
    for (const r of rows) {
      if (r.slug !== type) oldSlugToCanonical.set(r.slug, type);
      const rCfg = parseObj<HubProviderConfig>(r.config_json, {});
      const accts = db
        .query("SELECT * FROM hub_provider_accounts WHERE provider_id = ? ORDER BY created_at ASC, id ASC")
        .all(r.id) as ProviderAccountRow[];

      for (const acc of accts) {
        const disabled = r.enabled === 0 ? 1 : acc.disabled;
        const metadata: Record<string, unknown> = { ...parseObj<Record<string, unknown>>(acc.metadata_json, {}) };
        if (type === "antigravity") {
          if (rCfg.clientVariant && !metadata.clientVariant) metadata.clientVariant = rCfg.clientVariant;
          if (rCfg.oauthClientId && !metadata.oauthClientId) metadata.oauthClientId = rCfg.oauthClientId;
          if (rCfg.oauthClientSecret && !metadata.oauthClientSecret) metadata.oauthClientSecret = rCfg.oauthClientSecret;
        }
        let label = acc.label.trim();
        if (!label) {
          const connName = r.name.trim();
          const emailLower = (acc.email ?? "").trim().toLowerCase();
          if (connName && connName.toLowerCase() !== emailLower && connName.toLowerCase() !== type) {
            label = connName;
          }
        }
        collected.push({ row: acc, metadata, label, disabled, sourceSlug: r.slug, sourceEnabled: r.enabled === 1 });
      }
    }

    const isRefreshableOrValid = (m: MigratingAccount): boolean => {
      if (m.row.kind === "api_key" || m.row.refresh_token) return true;
      if (!m.row.expires_at) return true;
      const exp = Date.parse(m.row.expires_at);
      return Number.isNaN(exp) || exp > nowMs;
    };

    const compareWinner = (a: MigratingAccount, b: MigratingAccount): number => {
      // 1. Enabled before disabled
      if (a.disabled !== b.disabled) return a.disabled - b.disabled;
      // 2. Working (no last_error) before errored
      const aErr = a.row.last_error ? 1 : 0;
      const bErr = b.row.last_error ? 1 : 0;
      if (aErr !== bErr) return aErr - bErr;
      // 3. Refreshable / non-expired before expired without refresh token
      const aValid = isRefreshableOrValid(a) ? 0 : 1;
      const bValid = isRefreshableOrValid(b) ? 0 : 1;
      if (aValid !== bValid) return aValid - bValid;
      // 4. Newest sign-in first
      return (
        b.row.updated_at.localeCompare(a.row.updated_at) ||
        b.row.created_at.localeCompare(a.row.created_at) ||
        b.row.id.localeCompare(a.row.id)
      );
    };

    // Clique-safe duplicate grouping: an account joins a cluster ONLY if it matches EVERY member
    // already in that cluster via `sameProviderAccount`. Transitive chains (A~B, B~C with A!~C)
    // can never merge A and C that differ. Seed with accounts carrying both id & email first.
    const asIdent = (r: ProviderAccountRow) => ({
      kind: r.kind,
      accountId: r.account_id,
      email: r.email,
      accessToken: r.access_token,
    });
    const infoRank = (r: ProviderAccountRow) =>
      (r.account_id?.trim() ? 1 : 0) + (r.email?.trim() ? 1 : 0);
    const orderedForCluster = [...collected].sort(
      (a, b) => infoRank(b.row) - infoRank(a.row) || compareWinner(a, b),
    );
    const clusters: MigratingAccount[][] = [];
    for (const item of orderedForCluster) {
      const ident = asIdent(item.row);
      let placed = false;
      for (const cluster of clusters) {
        if (cluster.every((m) => sameProviderAccount(ident, asIdent(m.row)))) {
          cluster.push(item);
          placed = true;
          break;
        }
      }
      if (!placed) clusters.push([item]);
    }

    const hasGoodQuota = (raw: string | null): boolean => {
      if (!raw) return false;
      const q = parseObj<ProviderQuotaSnapshot | null>(raw, null);
      return Boolean(q && !q.error && Array.isArray(q.windows));
    };

    for (const cluster of clusters) {
      cluster.sort(compareWinner);
      const winner = cluster[0]!;
      if (winner.disabled === 0) {
        const sources = new Set<string>();
        for (const member of cluster) {
          if (member.sourceEnabled && member.row.disabled === 0) sources.add(member.sourceSlug);
        }
        enabledAccountSources.push(sources);
      }
      let label = winner.label;
      let email = winner.row.email;
      let accountId = winner.row.account_id;
      let projectId = winner.row.project_id;
      let planType = winner.row.plan_type;
      let quotaJson = winner.row.quota_json;
      let quotaUpdatedAt = winner.row.quota_updated_at;
      let lastUsedAt = winner.row.last_used_at;

      for (let i = 1; i < cluster.length; i++) {
        const loser = cluster[i]!;
        if (!label && loser.label) label = loser.label;
        if (!email && loser.row.email) email = loser.row.email;
        if (!accountId && loser.row.account_id) accountId = loser.row.account_id;
        if (!projectId && loser.row.project_id) projectId = loser.row.project_id;
        if (!planType && loser.row.plan_type) planType = loser.row.plan_type;
        if (loser.row.quota_json) {
          const winnerGood = hasGoodQuota(quotaJson);
          const loserGood = hasGoodQuota(loser.row.quota_json);
          const loserNewer = (loser.row.quota_updated_at ?? "") > (quotaUpdatedAt ?? "");
          if (!quotaJson || (!winnerGood && loserGood) || (loserGood && loserNewer)) {
            quotaJson = loser.row.quota_json;
            quotaUpdatedAt = loser.row.quota_updated_at;
          }
        }
        if (loser.row.last_used_at && (!lastUsedAt || loser.row.last_used_at > lastUsedAt)) {
          lastUsedAt = loser.row.last_used_at;
        }
        db.query("UPDATE hub_usage_logs SET account_id = ? WHERE account_id = ?").run(winner.row.id, loser.row.id);
        db.query("DELETE FROM hub_provider_accounts WHERE id = ?").run(loser.row.id);
      }

      db.query(
        `UPDATE hub_provider_accounts
         SET provider_id = $providerId, label = $label, email = $email, account_id = $accountId,
             project_id = $projectId, plan_type = $planType, metadata_json = $metadata,
             quota_json = $quota, quota_updated_at = $quotaUpdatedAt, last_used_at = $lastUsedAt,
             disabled = $disabled
         WHERE id = $id`,
      ).run({
        id: winner.row.id,
        providerId: kept.id,
        label,
        email,
        accountId,
        projectId,
        planType,
        metadata: JSON.stringify(winner.metadata),
        quota: quotaJson,
        quotaUpdatedAt,
        lastUsedAt,
        disabled: winner.disabled,
      });
    }

    enabledAccountSourcesByType.set(type, enabledAccountSources);

    // Merge provider-level config for the kept row.
    const keptConfig: HubProviderConfig = { ...parseObj<HubProviderConfig>(kept.config_json, {}) };
    if (type === "codex") {
      const modelUnion: string[] = [];
      const seenModels = new Set<string>();
      for (const r of rows) {
        const cfg = parseObj<HubProviderConfig>(r.config_json, {});
        for (const m of cfg.models ?? []) {
          const clean = typeof m === "string" ? m.trim() : "";
          if (clean && !seenModels.has(clean)) {
            seenModels.add(clean);
            modelUnion.push(clean);
          }
        }
      }
      if (modelUnion.length > 0) keptConfig.models = modelUnion;
    }
    if (type === "claude" || type === "codex") {
      if (!keptConfig.firstKind) {
        for (const r of rows) {
          const cfg = parseObj<HubProviderConfig>(r.config_json, {});
          if (cfg.firstKind) {
            keptConfig.firstKind = cfg.firstKind;
            break;
          }
        }
      }
    }
    if (type === "antigravity") {
      delete keptConfig.clientVariant;
      delete keptConfig.oauthClientId;
      delete keptConfig.oauthClientSecret;
    }

    // Remove superseded provider rows before updating kept.slug to the canonical type.
    for (let i = 1; i < rows.length; i++) {
      db.query("DELETE FROM hub_providers WHERE id = ?").run(rows[i]!.id);
    }

    db.query(
      `UPDATE hub_providers SET slug = $slug, name = $name, enabled = $enabled, config_json = $config WHERE id = $id`,
    ).run({
      id: kept.id,
      slug: type,
      name: HUB_POOLED_PROVIDER_NAMES[type],
      enabled: keptEnabled,
      config: JSON.stringify(keptConfig),
    });

    // Preserve old slugs so existing client settings keep working via /p/<old-slug>.
    for (const r of rows) {
      if (r.slug !== type) {
        db.query("INSERT OR IGNORE INTO hub_provider_addresses (slug, provider_id) VALUES (?, ?)").run(r.slug, kept.id);
      }
    }
  }

  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_hub_providers_pooled_type
     ON hub_providers(type) WHERE type IN ('claude', 'codex', 'antigravity')`,
  );

  // Remap usage log provider slugs to canonical pooled types.
  for (const [oldSlug, canonical] of oldSlugToCanonical) {
    db.query("UPDATE hub_usage_logs SET provider = ? WHERE provider = ?").run(canonical, oldSlug);
  }

  // Remap user allowed_providers_json entries safely without ever granting wider access:
  // - Empty list (`[]`) stays `[]` ("all").
  // - If a colliding non-pooled server at `<type>` was renamed to `<candidate>`, rewrite `p:<type>`,
  //   `p/<type>`, and `/p/<type>` to `<candidate>` so a limited user keeps access to that server
  //   and never gains access to the pooled `<type>` provider.
  // - A limited list gets the pooled type only when the user had at least one enabled connection
  //   of that type AND every switched-on account now in the pool was reachable for them before
  //   (or, when no enabled accounts exist yet, every enabled connection of that type was allowed).
  // - Otherwise the old slug stays as-is (it matches nothing, so they have no access and the list
  //   never becomes empty).
  if (oldSlugToCanonical.size > 0 || renamedCompatSlugs.size > 0) {
    const users = db.query("SELECT id, allowed_providers_json FROM hub_users").all() as {
      id: string;
      allowed_providers_json: string;
    }[];
    for (const u of users) {
      const list = parseObj<string[]>(u.allowed_providers_json, []);
      if (!Array.isArray(list) || list.length === 0) continue;

      const userAllowedPreMigration = (slug: string, type: HubPooledProviderType): boolean => {
        const accepted = new Set([
          "*",
          slug,
          type,
          `llm:${slug}`,
          `llm/${slug}`,
          `llm:${type}`,
          `llm/${type}`,
          `p:${slug}`,
          `p/${slug}`,
          `/p/${slug}`,
        ]);
        return list.some((entry) => accepted.has(entry));
      };

      const canUpgradeType = new Map<HubPooledProviderType, boolean>();
      for (const type of HUB_POOLED_PROVIDER_TYPES) {
        const enabledSlugs = enabledSlugsByType.get(type) ?? [];
        if (enabledSlugs.length === 0 || !enabledSlugs.some((slug) => userAllowedPreMigration(slug, type))) {
          canUpgradeType.set(type, false);
          continue;
        }
        const enabledSources = enabledAccountSourcesByType.get(type) ?? [];
        if (enabledSources.length === 0) {
          // No switched-on accounts yet: only upgrade if every enabled connection of this type was allowed.
          canUpgradeType.set(
            type,
            enabledSlugs.every((slug) => userAllowedPreMigration(slug, type)),
          );
          continue;
        }
        const everyEnabledAccountReachable = enabledSources.every((sourceSlugs) =>
          [...sourceSlugs].some((slug) => userAllowedPreMigration(slug, type)),
        );
        canUpgradeType.set(type, everyEnabledAccountReachable);
      }

      let changed = false;
      const next: string[] = [];
      const seen = new Set<string>();
      const pushUnique = (val: string) => {
        if (!seen.has(val)) {
          seen.add(val);
          next.push(val);
        } else {
          changed = true;
        }
      };

      for (const raw of list) {
        // 1. Check `p:<type>`, `p/<type>`, `/p/<type>` pointing to a renamed colliding custom server.
        const pathMatch = /^(\/?p)([:/])(.+)$/.exec(raw);
        if (pathMatch) {
          const targetSlug = pathMatch[3]!;
          const renamedCompat = isPooledProviderType(targetSlug) ? renamedCompatSlugs.get(targetSlug) : undefined;
          if (renamedCompat) {
            const mapped = `${pathMatch[1]}${pathMatch[2]}${renamedCompat}`;
            if (mapped !== raw) changed = true;
            pushUnique(mapped);
            continue;
          }
        }

        // 2. Check bare `<type>` or `llm:<type>` / `llm/<type>` when a colliding custom server was renamed.
        const llmMatch = /^(llm)([:/])(.+)$/.exec(raw);
        const directOrLlmTarget = llmMatch ? llmMatch[3]! : raw;
        if (isPooledProviderType(directOrLlmTarget) && renamedCompatSlugs.has(directOrLlmTarget)) {
          const renamedCompat = renamedCompatSlugs.get(directOrLlmTarget)!;
          const compatEntry = llmMatch ? `${llmMatch[1]}${llmMatch[2]}${renamedCompat}` : renamedCompat;
          if (canUpgradeType.get(directOrLlmTarget)) {
            pushUnique(raw);
            changed = true;
            pushUnique(compatEntry);
          } else {
            changed = true;
            pushUnique(compatEntry);
          }
          continue;
        }

        // 3. Old pooled provider slug -> canonical type (only when every switched-on account was reachable).
        let mapped = raw;
        const direct = oldSlugToCanonical.get(raw);
        if (direct) {
          if (canUpgradeType.get(direct)) mapped = direct;
        } else {
          const m = /^(\/?p|llm)([:/])(.+)$/.exec(raw);
          const canonical = m ? oldSlugToCanonical.get(m[3]!) : undefined;
          if (m && canonical && canUpgradeType.get(canonical)) {
            mapped = `${m[1]}${m[2]}${canonical}`;
          }
        }
        if (mapped !== raw) changed = true;
        pushUnique(mapped);
      }
      if (changed) {
        db.query("UPDATE hub_users SET allowed_providers_json = ? WHERE id = ?").run(JSON.stringify(next), u.id);
      }
    }
  }
}

/** Events are kept this long after they are done, so that a sender who repeats one is known, and for the dashboard. */
const DONE_EVENTS_KEPT_MS = 30 * 24 * 3_600_000;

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
  allowedProviders: string[];
  /** Which kinds of provider account this user's requests may use. */
  accountAccess: HubAccountAccess;
  monthlyTokenLimit: number | null;
  limit5hUsd: number | null;
  limitWeeklyUsd: number | null;
  limitMonthlyUsd: number | null;
  disabled: boolean;
  /** When a disabled account and its data are deleted. Null for one disabled before the Hub did this: an admin decides. */
  deleteAt: string | null;
  /** Admin-granted trust allowing non-risky app releases without per-release approval. */
  trustedAppAuthor: boolean;
  createdAt: string;
  updatedAt: string;
}

export type HubAppState = "waiting" | "live" | "withdrawn";
export type HubAppAudience = "everybody" | "opt_in";
export type { HubAppPartRecall, HubRecalledApp };

export interface HubAppRecord {
  id: string;
  name: string;
  about: string;
  icon: string;
  ownerId: string | null;
  ownerName: string;
  audience: HubAppAudience;
  state: HubAppState;
  recalled: boolean;
  stateReason: string;
  release: number;
  latestCommit: string | null;
  latestHash: string | null;
  locks: string[];
  recalls: HubAppPartRecall[];
  createdAt: string;
  updatedAt: string;
}

export interface HubAppReleaseRecord {
  appId: string;
  number: number;
  commitSha: string;
  hash: string;
  words: string;
  authorId: string | null;
  authorName: string;
  approvedBy: string | null;
  at: string;
}

export interface HubAppReleaseWithDoc extends HubAppReleaseRecord {
  docJson: string;
}

export type HubAppApprovalStatus = "waiting" | "approved" | "rejected";

export interface HubAppApprovalRecord {
  id: string;
  appId: string;
  releaseNumber: number;
  pendingRef: string;
  commitSha: string;
  hash: string;
  name: string;
  about: string;
  icon: string;
  audience: HubAppAudience;
  authorId: string | null;
  authorName: string;
  words: string;
  reads: string[];
  writes: string[];
  changes: string[];
  screenshots: string[];
  requiresApprovalReason: string;
  status: HubAppApprovalStatus;
  decidedBy: string | null;
  decisionWord: string;
  decidedAt: string | null;
  docJson: string;
  createdAt: string;
}

export interface HubInstallRecord {
  appId: string;
  userId: string;
  release: number;
  at: string;
}

export interface HubSetupReleaseRecord {
  number: number;
  commitSha: string;
  hash: string;
  words: string;
  authorId: string | null;
  authorName: string;
  itemCount: number;
  rolledBackFrom: number | null;
  at: string;
}

export interface HubSetupReleaseWithDoc extends HubSetupReleaseRecord {
  setupJson: string;
}

/** Normalize stored `hub_users.role` into the canonical 3-role Apps/Setup model. */
export function normalizeHubAppRole(role: string): HubUserRole {
  if (role === "admin") return "admin";
  if (role === "editor") return "editor";
  return "person";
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
  kind: HubAccountKind;
  label: string;
  email: string | null;
  accountId: string | null;
  projectId: string | null;
  planType: string | null;
  /** The OAuth access token, or the vendor's API key of an `api_key` account. */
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
  kind?: HubAccountKind | undefined;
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

/** Why a key stopped, for the device that still has it. */
export type KeyStopReason = "person" | "admin" | "reset" | "disabled" | "replaced";

export interface HubApiKey {
  id: string;
  userId: string;
  /** `cloud`: the one the Hub made for the user's cloud container. It never has admin rights. */
  kind: "device" | "cloud";
  /** `phone` or `computer` when known; null for legacy or unclassified keys. */
  deviceKind: "phone" | "computer" | null;
  /** Stable per-install device id when reported. */
  clientId: string | null;
  /** Double-hashed phone proof digest (`hashPhoneProof`) proving two keys belong to the same phone install. */
  clientProofHash: string | null;
  /** Key id of the device that created this key (directly or via a device invite), or null if admin/bootstrap. */
  createdByKeyId: string | null;
  /** True once the user explicitly renamed this key, so automatic device-name updates leave it alone. */
  labelCustom: boolean;
  label: string;
  prefix: string;
  revokedWhy: KeyStopReason | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

/** A user's newest one-time invite; making another replaces it. */
export interface HubInvite {
  userId: string;
  keyId: string | null;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
}

interface InviteRow { user_id: string; key_id: string | null; created_at: string; expires_at: string; used_at: string | null }

const toInvite = (r: InviteRow): HubInvite => ({ userId: r.user_id, keyId: r.key_id ?? null, createdAt: r.created_at, expiresAt: r.expires_at, usedAt: r.used_at });

interface AuditRow { seq: number; at: string; actor_id: string | null; actor: string; action: string; user_id: string | null; user_label: string | null; detail: string }

const toAudit = (r: AuditRow): HubAuditEntry => ({
  seq: r.seq, at: r.at, actorId: r.actor_id, actor: r.actor, action: r.action, userId: r.user_id, user: r.user_label, detail: r.detail,
});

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
  allowed_providers_json: string;
  account_access: string;
  monthly_token_limit: number | null;
  limit_5h_usd: number | null;
  limit_weekly_usd: number | null;
  limit_monthly_usd: number | null;
  disabled: number;
  delete_at: string | null;
  trusted_app_author: number;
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
  kind: string;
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
  kind: "device" | "cloud";
  device_kind: "phone" | "computer" | null;
  client_id: string | null;
  client_proof_hash: string | null;
  created_by_key_id: string | null;
  label_custom: number;
  key_prefix: string;
  key_hash: string;
  revoked_at: string | null;
  revoked_why: KeyStopReason | null;
  last_used_at: string | null;
  created_at: string;
}

/** A webhook as stored, with its secret: never answer with this one. */
export interface HubWebhookRecord {
  id: string;
  userId: string;
  /** The unguessable end of its URL. */
  address: string;
  name: string;
  kind: HubWebhookKind;
  secret: string;
  signatureHeader: string | null;
  defaultTopic: string;
  linkKind: string | null;
  externalIdPath: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/** What its owner gets to see: no secret. */
export const toPublicWebhook = (w: HubWebhookRecord, publicUrl: string): HubWebhook => HubWebhookSchema.parse({
  id: w.id,
  name: w.name,
  kind: w.kind,
  url: `${publicUrl.replace(/\/+$/, "")}/webhooks/${w.address}`,
  enabled: w.enabled,
  defaultTopic: w.defaultTopic,
  linkKind: w.linkKind ?? undefined,
  externalIdPath: w.externalIdPath ?? undefined,
  signatureHeader: w.signatureHeader ?? undefined,
  createdAt: w.createdAt,
  updatedAt: w.updatedAt,
});

interface WebhookRow {
  id: string;
  user_id: string;
  address: string;
  name: string;
  kind: HubWebhookKind;
  secret: string;
  signature_header: string | null;
  default_topic: string;
  link_kind: string | null;
  external_id_path: string | null;
  enabled: number;
  created_at: string;
  updated_at: string;
}

const toWebhook = (r: WebhookRow): HubWebhookRecord => ({
  id: r.id,
  userId: r.user_id,
  address: r.address,
  name: r.name,
  kind: r.kind,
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
  user_id: string;
  webhook_id: string;
  topic: string;
  source: string;
  payload_json: string;
  headers_json: string;
  dedupe_key: string | null;
  received_at: string;
  done_at: string | null;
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

const toStoredRole = (raw: string): HubRole => {
  if (raw === "admin" || raw === "editor" || raw === "person" || raw === "member") return raw;
  return "member";
};

const toUser = (r: UserRow): HubUser => ({
  id: r.id,
  email: r.email,
  name: r.name,
  role: toStoredRole(r.role),
  allowedProviders: parseJson<string[]>(r.allowed_providers_json, []),
  accountAccess: HubAccountAccessSchema.parse(r.account_access),
  monthlyTokenLimit: r.monthly_token_limit,
  limit5hUsd: r.limit_5h_usd ?? null,
  limitWeeklyUsd: r.limit_weekly_usd ?? null,
  limitMonthlyUsd: r.limit_monthly_usd ?? null,
  disabled: r.disabled === 1,
  deleteAt: r.delete_at,
  trustedAppAuthor: r.trusted_app_author === 1,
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
  kind: HubAccountKindSchema.parse(r.kind),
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
    kind: account.kind,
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
    chats: 0,
    limits: [],
    inUse: 0,
    createdAt: account.createdAt,
    updatedAt: account.updatedAt,
  };
}

/** Build a sanitized account summary enriched with live pool metrics (`chats`, `limits`, `inUse`). */
export function summarizeProviderAccount(
  account: HubProviderAccount,
  live?: { chats?: number; limits?: HubProviderAccountLimit[]; inUse?: number },
): HubProviderAccountSummary {
  return {
    ...sanitizeProviderAccount(account),
    chats: live?.chats ?? 0,
    limits: live?.limits ?? [],
    inUse: live?.inUse ?? 0,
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
  if (HUB_API_KEY_PROVIDER_TYPES.includes(provider.type)) out.firstKind = provider.config.firstKind ?? "subscription";
  return Object.keys(out).length > 0 ? out : undefined;
}

const toKey = (r: KeyRow): HubApiKey => ({
  id: r.id,
  userId: r.user_id,
  kind: r.kind,
  deviceKind: r.device_kind ?? null,
  clientId: r.client_id ?? null,
  clientProofHash: r.client_proof_hash ?? null,
  createdByKeyId: r.created_by_key_id ?? null,
  labelCustom: r.label_custom === 1,
  label: r.label,
  prefix: r.key_prefix,
  revokedAt: r.revoked_at,
  revokedWhy: r.revoked_why,
  lastUsedAt: r.last_used_at,
  createdAt: r.created_at,
});

export interface StoredHubEvent extends HubQueuedEvent {
  userId: string;
  /** When one of the user's computers was done with it. Null while it waits. */
  doneAt: string | null;
}

const toEvent = (r: EventRow): StoredHubEvent => ({
  seq: r.seq,
  id: r.id,
  userId: r.user_id,
  topic: r.topic,
  source: r.source,
  webhookId: r.webhook_id as HubWebhookId,
  payload: parseJson<Record<string, unknown>>(r.payload_json, {}),
  headers: parseJson<Record<string, string>>(r.headers_json, {}),
  dedupeKey: r.dedupe_key,
  receivedAt: r.received_at,
  doneAt: r.done_at,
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

/** Maximum remembered chat-to-account rows kept per person (oldest evicted first). */
export const MAX_CHATS_PER_USER = 20_000;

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
    // Ensure per-user LRU index exists even on databases migrated to v23 earlier.
    this.raw.exec("CREATE INDEX IF NOT EXISTS idx_hub_chat_accounts_user_used ON hub_chat_accounts(user_id, used_at)");
    this.syncCloud = new HubSyncCloudStore(this.raw);
  }

  private migrate(): void {
    const current = (this.raw.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    for (const m of HUB_MIGRATIONS) {
      if (m.version <= current) continue;
      if (m.foreignKeysOff) this.raw.exec("PRAGMA foreign_keys = OFF");
      try {
        this.raw.transaction(() => {
          this.raw.exec(m.sql);
          m.run?.(this.raw);
          this.raw.exec(`PRAGMA user_version = ${m.version}`);
        })();
      } finally {
        if (m.foreignKeysOff) this.raw.exec("PRAGMA foreign_keys = ON");
      }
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

  /** For the public link, which stops with its owner's account. */
  getClipByShareToken(token: string): HubClipRecord | null {
    const row = this.raw.query("SELECT c.* FROM hub_clips c JOIN hub_users u ON u.id = c.user_id WHERE c.share_token = ? AND u.disabled = 0").get(token) as ClipRow | null;
    return row ? toClip(row) : null;
  }

  getClipByPodClipId(userId: string, podClipId: string): HubClipRecord | null {
    const row = this.raw.query("SELECT * FROM hub_clips WHERE user_id = ? AND pod_clip_id = ?").get(userId, podClipId) as ClipRow | null;
    return row ? toClip(row) : null;
  }

  listClips(userId: string, limit = -1): HubClipRecord[] {
    return (this.raw.query("SELECT * FROM hub_clips WHERE user_id = ? ORDER BY created_at DESC LIMIT ?").all(userId, limit) as ClipRow[]).map(toClip);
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

  /** A live (unexpired) snapshot of an account that is not disabled; expired rows are pruned first. */
  getDebugSnapshot(token: string, now: string = nowIso()): HubDebugSnapshotRecord | null {
    this.pruneDebugSnapshots(now);
    const row = this.raw.query("SELECT d.* FROM hub_debug_snapshots d JOIN hub_users u ON u.id = d.user_id WHERE d.token = ? AND u.disabled = 0").get(token) as DebugSnapshotRow | null;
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
    allowedProviders: string[];
    accountAccess?: HubAccountAccess;
    monthlyTokenLimit: number | null;
    limit5hUsd?: number | null;
    limitWeeklyUsd?: number | null;
    limitMonthlyUsd?: number | null;
  }): HubUser {
    const now = nowIso();
    const id = newHubId("usr");
    // `webhook_token` is a leftover SQLite can't drop without rebuilding this table. Nothing reads it.
    this.raw
      .query(
        `INSERT INTO hub_users (id, email, name, role, webhook_token, allowed_providers_json, account_access, monthly_token_limit,
           limit_5h_usd, limit_weekly_usd, limit_monthly_usd, disabled, created_at, updated_at)
         VALUES ($id, $email, $name, $role, $id, $providers, $access, $limit, $limit5h, $limitWeekly, $limitMonthly, 0, $now, $now)`,
      )
      .run({
        id,
        email: input.email,
        name: input.name,
        role: input.role,
        providers: JSON.stringify(input.allowedProviders),
        access: input.accountAccess ?? "any",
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

  listUsers(): HubUser[] {
    return (this.raw.query("SELECT * FROM hub_users ORDER BY created_at").all() as UserRow[]).map(toUser);
  }

  updateUser(
    id: string,
    patch: Partial<
      Pick<
        HubUser,
        "name" | "role" | "allowedProviders" | "accountAccess" | "monthlyTokenLimit" | "limit5hUsd" | "limitWeeklyUsd" | "limitMonthlyUsd" | "trustedAppAuthor"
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
           account_access = $access, monthly_token_limit = $limit, limit_5h_usd = $limit5h, limit_weekly_usd = $limitWeekly,
           limit_monthly_usd = $limitMonthly, trusted_app_author = $trusted, updated_at = $now WHERE id = $id`,
      )
      .run({
        id,
        name: next.name,
        role: next.role,
        providers: JSON.stringify(next.allowedProviders),
        access: next.accountAccess,
        limit: next.monthlyTokenLimit,
        limit5h: next.limit5hUsd,
        limitWeekly: next.limitWeeklyUsd,
        limitMonthly: next.limitMonthlyUsd,
        trusted: next.trustedAppAuthor ? 1 : 0,
        now: nowIso(),
      });
    return this.getUser(id);
  }

  setUserTrustedAppAuthor(id: string, trusted: boolean): void {
    this.raw.query("UPDATE hub_users SET trusted_app_author = ?, updated_at = ? WHERE id = ?").run(trusted ? 1 : 0, nowIso(), id);
  }

  /** `deleteAt`: when everything of a disabled user is deleted. */
  setUserDisabled(id: string, disabled: boolean, deleteAt: string | null): void {
    this.raw.query("UPDATE hub_users SET disabled = ?, delete_at = ?, updated_at = ? WHERE id = ?").run(disabled ? 1 : 0, deleteAt, nowIso(), id);
  }

  /** Everything in the database that is this user's. What they spent stays, under an id that names nobody; so does the log. */
  deleteUser(id: string): void {
    this.raw.transaction(() => {
      this.raw.query("DELETE FROM hub_automation_runs WHERE user_id = ?").run(id);
      this.raw.query("DELETE FROM hub_issues WHERE user_id = ?").run(id);
      this.raw.query("DELETE FROM hub_users WHERE id = ?").run(id);
    })();
  }

  // -- invites ---------------------------------------------------------------

  /** `keyId`: the device that made it. Null when an admin did. */
  putInvite(userId: string, tokenHash: string, expiresAt: string, keyId: string | null): HubInvite {
    this.raw
      .query("INSERT OR REPLACE INTO hub_invites (user_id, token_hash, created_at, expires_at, used_at, key_id) VALUES (?, ?, ?, ?, NULL, ?)")
      .run(userId, tokenHash, nowIso(), expiresAt, keyId);
    return this.getInvite(userId)!;
  }

  getInvite(userId: string): HubInvite | null {
    const row = this.raw.query("SELECT * FROM hub_invites WHERE user_id = ?").get(userId) as InviteRow | null;
    return row ? toInvite(row) : null;
  }

  findInvite(tokenHash: string): HubInvite | null {
    const row = this.raw.query("SELECT * FROM hub_invites WHERE token_hash = ?").get(tokenHash) as InviteRow | null;
    return row ? toInvite(row) : null;
  }

  /** False when somebody was faster. */
  useInvite(userId: string): boolean {
    return this.raw.query("UPDATE hub_invites SET used_at = ? WHERE user_id = ? AND used_at IS NULL").run(nowIso(), userId).changes > 0;
  }

  deleteInvite(userId: string): void {
    this.raw.query("DELETE FROM hub_invites WHERE user_id = ?").run(userId);
  }

  // -- audit log -------------------------------------------------------------

  addAudit(entry: Omit<HubAuditEntry, "seq" | "at">): void {
    this.raw
      .query("INSERT INTO hub_audit_log (at, actor_id, actor, action, user_id, user_label, detail) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(nowIso(), entry.actorId, entry.actor, entry.action, entry.userId, entry.user, entry.detail);
  }

  /** Newest first: everything, or what was done to one user's account. */
  listAudit(limit: number, userId?: string): HubAuditEntry[] {
    const rows = userId === undefined
      ? this.raw.query("SELECT * FROM hub_audit_log ORDER BY seq DESC LIMIT ?").all(limit)
      : this.raw.query("SELECT * FROM hub_audit_log WHERE user_id = ? ORDER BY seq DESC LIMIT ?").all(userId, limit);
    return (rows as AuditRow[]).map(toAudit);
  }

  // -- api keys ------------------------------------------------------------

  insertApiKey(input: {
    userId: string;
    label: string;
    prefix: string;
    hash: string;
    kind?: HubApiKey["kind"];
    deviceKind?: "phone" | "computer" | null;
    clientId?: string | null;
    clientProofHash?: string | null;
    createdByKeyId?: string | null;
  }): HubApiKey {
    const id = newHubId("key");
    this.raw
      .query(
        `INSERT INTO hub_api_keys (id, user_id, label, kind, device_kind, client_id, client_proof_hash, created_by_key_id, key_prefix, key_hash, created_at)
         VALUES ($id, $user, $label, $kind, $deviceKind, $clientId, $clientProofHash, $createdByKeyId, $prefix, $hash, $now)`,
      )
      .run({
        id,
        user: input.userId,
        label: input.label,
        kind: input.kind ?? "device",
        deviceKind: input.deviceKind ?? null,
        clientId: input.clientId ?? null,
        clientProofHash: input.clientProofHash ?? null,
        createdByKeyId: input.createdByKeyId ?? null,
        prefix: input.prefix,
        hash: input.hash,
        now: nowIso(),
      });
    return this.getApiKey(id) as HubApiKey;
  }

  /** True when another active (non-revoked) key of this user already owns `clientId`. */
  hasOtherActiveKeyWithClientId(userId: string, clientId: string, excludeKeyId?: string): boolean {
    const row = excludeKeyId
      ? this.raw
          .query("SELECT 1 FROM hub_api_keys WHERE user_id = ? AND client_id = ? AND revoked_at IS NULL AND id != ? LIMIT 1")
          .get(userId, clientId, excludeKeyId)
      : this.raw
          .query("SELECT 1 FROM hub_api_keys WHERE user_id = ? AND client_id = ? AND revoked_at IS NULL LIMIT 1")
          .get(userId, clientId);
    return row !== null;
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

  /** The key with this hash that stopped last. */
  findStoppedKeyByHash(hash: string): HubApiKey | null {
    const row = this.raw.query("SELECT * FROM hub_api_keys WHERE key_hash = ? AND revoked_at IS NOT NULL ORDER BY revoked_at DESC LIMIT 1").get(hash) as KeyRow | null;
    return row ? toKey(row) : null;
  }

  activeKeys(userId: string): HubApiKey[] {
    return this.listKeys(userId).filter((k) => k.revokedAt === null);
  }

  listKeys(userId?: string): HubApiKey[] {
    const rows = userId
      ? (this.raw.query("SELECT * FROM hub_api_keys WHERE user_id = ? ORDER BY created_at").all(userId) as KeyRow[])
      : (this.raw.query("SELECT * FROM hub_api_keys ORDER BY created_at").all() as KeyRow[]);
    return rows.map(toKey);
  }

  /** Also stops the invite made with it, if nobody used that yet. Use `HubAuth.stopKeys`, which closes what the key has open too. */
  revokeKey(id: string, why: KeyStopReason): void {
    this.raw.query("DELETE FROM hub_invites WHERE key_id = ? AND used_at IS NULL").run(id);
    this.raw.query("UPDATE hub_api_keys SET revoked_at = ?, revoked_why = ? WHERE id = ? AND revoked_at IS NULL").run(nowIso(), why, id);
  }

  updateApiKeyLabel(id: string, label: string): HubApiKey | null {
    const existing = this.getApiKey(id);
    if (!existing) return null;
    const clean = cleanDeviceName(label);
    if (!clean) return existing;
    this.raw.query("UPDATE hub_api_keys SET label = ?, label_custom = 1 WHERE id = ?").run(clean, id);
    return this.getApiKey(id);
  }

  /** Update a device's own metadata (kind when unset, clientId/proof when unset, and label unless manually renamed). */
  updateApiKeyDeviceInfo(
    id: string,
    patch: { label?: string; deviceKind?: "phone"; clientId?: string; clientProofHash?: string; auto?: boolean },
  ): HubApiKey | null {
    const existing = this.getApiKey(id);
    if (!existing || existing.revokedAt !== null) return null;
    const cleanedLabel = patch.label !== undefined ? cleanDeviceName(patch.label) : "";
    const nextLabel = cleanedLabel && (!patch.auto || !existing.labelCustom) ? cleanedLabel : existing.label;
    const nextLabelCustom = cleanedLabel && !patch.auto ? 1 : existing.labelCustom ? 1 : 0;
    // Device kind is immutable once established; only an unclassified device key may self-report as "phone".
    const nextDeviceKind =
      existing.deviceKind ?? (patch.deviceKind === "phone" && existing.kind === "device" ? "phone" : null);
    // `clientId` and `clientProofHash` are set once by the key holder and never overwritten.
    const nextClientId = existing.clientId ?? patch.clientId ?? null;
    const nextClientProofHash = existing.clientProofHash ?? patch.clientProofHash ?? null;
    this.raw
      .query("UPDATE hub_api_keys SET label = ?, label_custom = ?, device_kind = ?, client_id = ?, client_proof_hash = ? WHERE id = ?")
      .run(nextLabel, nextLabelCustom, nextDeviceKind, nextClientId, nextClientProofHash, id);
    return this.getApiKey(id);
  }

  /** Record that a non-cloud key belongs to a computer when it announces itself in `hub_mesh_peers`. */
  markKeyAsComputerIfUnset(id: string): void {
    this.raw
      .query("UPDATE hub_api_keys SET device_kind = 'computer' WHERE id = ? AND kind = 'device' AND device_kind IS NULL")
      .run(id);
  }

  touchKey(id: string, at: string): void {
    this.raw.query("UPDATE hub_api_keys SET last_used_at = ? WHERE id = ?").run(at, id);
  }

  // -- events --------------------------------------------------------------

  /** Enqueue an event; returns the existing row with `duplicate: true` when this webhook already had the dedupe key. */
  enqueueEvent(input: {
    userId: string;
    webhookId: string;
    topic: string;
    source: string;
    payload: Record<string, unknown>;
    headers: Record<string, string>;
    dedupeKey: string | null;
  }): { event: StoredHubEvent; duplicate: boolean } {
    const id = newHubId("evt");
    this.raw.query("DELETE FROM hub_events WHERE user_id = ? AND done_at < ?").run(input.userId, new Date(Date.now() - DONE_EVENTS_KEPT_MS).toISOString());
    const result = this.raw
      .query(
        `INSERT OR IGNORE INTO hub_events (id, user_id, webhook_id, topic, source, payload_json, headers_json, dedupe_key, received_at)
         VALUES ($id, $user, $webhook, $topic, $source, $payload, $headers, $dedupe, $now)`,
      )
      .run({
        id,
        user: input.userId,
        webhook: input.webhookId,
        topic: input.topic,
        source: input.source,
        payload: JSON.stringify(input.payload),
        headers: JSON.stringify(input.headers),
        dedupe: input.dedupeKey,
        now: nowIso(),
      });
    if (result.changes === 0 && input.dedupeKey !== null) {
      const existing = this.raw.query("SELECT * FROM hub_events WHERE webhook_id = ? AND dedupe_key = ?").get(input.webhookId, input.dedupeKey) as EventRow | null;
      if (existing) return { event: toEvent(existing), duplicate: true };
    }
    return { event: toEvent(this.raw.query("SELECT * FROM hub_events WHERE id = ?").get(id) as EventRow), duplicate: false };
  }

  /** This user's oldest events that nobody is done with yet. */
  waitingEvents(userId: string, limit: number): { events: StoredHubEvent[]; remainingCount: number } {
    const rows = this.raw.query("SELECT * FROM hub_events WHERE user_id = ? AND done_at IS NULL ORDER BY seq LIMIT ?").all(userId, limit) as EventRow[];
    return { events: rows.map(toEvent), remainingCount: this.countWaitingEvents(userId) - rows.length };
  }

  /** One of the user's computers is done with these. Those of another user, and those that were done before, stay as they are. */
  eventsDone(userId: string, ids: readonly string[]): number {
    const set = this.raw.query("UPDATE hub_events SET done_at = ? WHERE id = ? AND user_id = ? AND done_at IS NULL"), now = nowIso();
    return this.raw.transaction(() => ids.reduce((n, id) => n + set.run(now, id, userId).changes, 0))();
  }

  /** This user's most recent events, newest first. */
  recentEvents(userId: string, limit: number): StoredHubEvent[] {
    return (this.raw.query("SELECT * FROM hub_events WHERE user_id = ? ORDER BY seq DESC LIMIT ?").all(userId, limit) as EventRow[]).map(toEvent);
  }

  /** Of one user, or of all. */
  countWaitingEvents(userId?: string): number {
    const where = userId === undefined ? "" : " AND user_id = ?";
    return (this.raw.query(`SELECT COUNT(*) AS n FROM hub_events WHERE done_at IS NULL${where}`).get(...(userId === undefined ? [] : [userId])) as { n: number }).n;
  }

  // -- webhooks --------------------------------------------------------------

  listWebhooks(userId: string): HubWebhookRecord[] {
    return (this.raw.query("SELECT * FROM hub_webhooks WHERE user_id = ? ORDER BY created_at DESC, id DESC").all(userId) as WebhookRow[]).map(toWebhook);
  }

  /** One of this user's webhooks; another user's is as good as missing. */
  getWebhook(userId: string, id: string): HubWebhookRecord | null {
    const row = this.raw.query("SELECT * FROM hub_webhooks WHERE id = ? AND user_id = ?").get(id, userId) as WebhookRow | null;
    return row ? toWebhook(row) : null;
  }

  /** The webhook a delivery is for, while it is on and its owner is not disabled. */
  getWebhookByAddress(address: string): HubWebhookRecord | null {
    const row = this.raw
      .query(`SELECT w.* FROM hub_webhooks w JOIN hub_users u ON u.id = w.user_id WHERE w.address = ? AND w.enabled = 1 AND u.disabled = 0`)
      .get(address) as WebhookRow | null;
    return row ? toWebhook(row) : null;
  }

  createWebhook(input: {
    userId: string; name: string; kind: HubWebhookKind; secret: string;
    signatureHeader?: string | undefined; defaultTopic?: string | undefined; linkKind?: string | undefined; externalIdPath?: string | undefined;
  }): HubWebhookRecord {
    const id = newHubId("whs"), now = nowIso();
    this.raw
      .query(
        `INSERT INTO hub_webhooks (id, user_id, address, name, kind, secret, signature_header, default_topic, link_kind, external_id_path, created_at, updated_at)
         VALUES ($id, $userId, $address, $name, $kind, $secret, $signatureHeader, $defaultTopic, $linkKind, $externalIdPath, $now, $now)`,
      )
      .run({
        id, now, userId: input.userId, name: input.name, kind: input.kind, secret: input.secret,
        address: randomBytes(24).toString("base64url"),
        signatureHeader: input.signatureHeader ?? null, defaultTopic: input.defaultTopic ?? "", linkKind: input.linkKind ?? null, externalIdPath: input.externalIdPath ?? null,
      });
    return this.getWebhook(input.userId, id)!;
  }

  updateWebhook(userId: string, id: string, patch: { name?: string | undefined; enabled?: boolean | undefined; secret?: string | undefined }): HubWebhookRecord | null {
    const current = this.getWebhook(userId, id);
    if (!current) return null;
    const next = { name: patch.name ?? current.name, enabled: patch.enabled ?? current.enabled, secret: patch.secret ?? current.secret };
    this.raw
      .query("UPDATE hub_webhooks SET name = ?, enabled = ?, secret = ?, updated_at = ? WHERE id = ? AND user_id = ?")
      .run(next.name, next.enabled ? 1 : 0, next.secret, nowIso(), id, userId);
    return this.getWebhook(userId, id);
  }

  deleteWebhook(userId: string, id: string): boolean {
    return this.raw.query("DELETE FROM hub_webhooks WHERE id = ? AND user_id = ?").run(id, userId).changes > 0;
  }

  /** For an admin, who sees nobody's webhooks but may come across an address, for example in a repository's settings. Says whose it was. */
  deleteAnyWebhook(idOrAddress: string): { userId: string; name: string } | null {
    const row = this.raw.query("DELETE FROM hub_webhooks WHERE id = $it OR address = $it RETURNING user_id, name").get({ it: idOrAddress }) as { user_id: string; name: string } | null;
    return row && { userId: row.user_id, name: row.name };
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

  getProviderByType(type: HubProviderType): HubProvider | null {
    const row = this.raw.query("SELECT * FROM hub_providers WHERE type = ? ORDER BY created_at ASC, id ASC LIMIT 1").get(type) as ProviderRow | null;
    return row ? toProvider(row) : null;
  }

  /** Resolve `/p/<slug>` to its provider, including legacy slugs preserved in `hub_provider_addresses`. */
  resolveProviderByAddress(slug: string): HubProvider | null {
    const direct = this.getProviderBySlug(slug);
    if (direct) return direct;
    const row = this.raw
      .query(
        `SELECT p.* FROM hub_provider_addresses a
         JOIN hub_providers p ON p.id = a.provider_id
         WHERE a.slug = ? LIMIT 1`,
      )
      .get(slug) as ProviderRow | null;
    return row ? toProvider(row) : null;
  }

  /** Legacy `/p/<old-slug>` aliases pointing to `providerId` (for tests/admin inspection; never listed publicly). */
  listProviderAddresses(providerId?: string): { slug: string; providerId: string }[] {
    const rows = (
      providerId
        ? this.raw.query("SELECT slug, provider_id FROM hub_provider_addresses WHERE provider_id = ? ORDER BY slug ASC").all(providerId)
        : this.raw.query("SELECT slug, provider_id FROM hub_provider_addresses ORDER BY slug ASC").all()
    ) as { slug: string; provider_id: string }[];
    return rows.map((r) => ({ slug: r.slug, providerId: r.provider_id }));
  }

  /** Return the single pooled provider row for `claude` / `codex` / `antigravity`, creating it if absent. */
  ensurePooledProvider(
    type: HubPooledProviderType,
    opts: { enabled?: boolean; config?: HubProviderConfig } = {},
  ): { provider: HubProvider; created: boolean } {
    const existing = this.getProviderByType(type);
    if (existing) return { provider: existing, created: false };
    const created = this.createProvider({
      slug: type,
      name: HUB_POOLED_PROVIDER_NAMES[type],
      type,
      enabled: opts.enabled,
      config: opts.config,
    });
    return { provider: created, created: true };
  }

  /**
   * Plain-English reason why `slug` cannot be used for an `openai_compatible` server, or `null` if free.
   * Pooled type names (`claude`, `codex`, `antigravity`) and legacy slugs in `hub_provider_addresses`
   * are always reserved so existing tools keep reaching their pool and never leak prompts elsewhere.
   */
  reservedSlugReason(slug: string, ignoreProviderId?: string): string | null {
    const clean = slug.trim();
    if (isPooledProviderType(clean)) {
      return `The address '/p/${clean}' is reserved for the built-in ${HUB_POOLED_PROVIDER_NAMES[clean]} provider.`;
    }
    const existing = this.getProviderBySlug(clean);
    if (existing && existing.id !== ignoreProviderId) {
      return `A provider with address '/p/${clean}' already exists.`;
    }
    const legacy = this.raw
      .query(
        `SELECT a.slug, p.name FROM hub_provider_addresses a
         JOIN hub_providers p ON p.id = a.provider_id
         WHERE a.slug = ? LIMIT 1`,
      )
      .get(clean) as { slug: string; name: string } | null;
    if (legacy) {
      return `The address '/p/${clean}' is kept for ${legacy.name} because existing tools may still send prompts there. Choose a different slug.`;
    }
    return null;
  }

  createProvider(input: CreateProviderInput): HubProvider {
    const type = HubProviderTypeSchema.parse(input.type);
    const slug = isPooledProviderType(type) ? type : HubProviderSlugSchema.parse(input.slug.trim());
    const name = isPooledProviderType(type) ? HUB_POOLED_PROVIDER_NAMES[type] : input.name.trim();
    if (!name) throw new Error("provider name must not be empty");
    if (!isPooledProviderType(type)) {
      const reason = this.reservedSlugReason(slug);
      if (reason) throw new Error(reason);
    }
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
    const slug = isPooledProviderType(current.type)
      ? current.type
      : patch.slug !== undefined
        ? HubProviderSlugSchema.parse(patch.slug.trim())
        : current.slug;
    const name = isPooledProviderType(current.type)
      ? HUB_POOLED_PROVIDER_NAMES[current.type]
      : patch.name !== undefined
        ? patch.name.trim()
        : current.name;
    if (!name) throw new Error("provider name must not be empty");
    if (!isPooledProviderType(current.type) && slug !== current.slug) {
      const reason = this.reservedSlugReason(slug, current.id);
      if (reason) throw new Error(reason);
    }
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
   * `activeAccountCount` counts enabled accounts whose whole-account cooldown is absent or expired.
   */
  summarizeProvider(
    provider: HubProvider,
    publicUrl: string,
    includeAccounts = false,
    now: Date = new Date(),
    inUseCounts?: ReadonlyMap<string, number>,
  ): HubProviderSummary {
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
    let summarizedAccounts: HubProviderAccountSummary[] | undefined;
    if (includeAccounts) {
      const recentChats = this.countRecentChatsByAccount(provider.id, new Date(nowMs - 24 * 3_600_000).toISOString());
      const limitsByAccount = this.listProviderAccountLimits(provider.id, now);
      summarizedAccounts = accounts.map((a) =>
        summarizeProviderAccount(a, {
          chats: recentChats.get(a.id) ?? 0,
          limits: (limitsByAccount.get(a.id) ?? []).map(({ group, until }) => ({ group, until })),
          inUse: inUseCounts?.get(a.id) ?? 0,
        }),
      );
    }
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
      ...(summarizedAccounts ? { accounts: summarizedAccounts } : {}),
      createdAt: provider.createdAt,
      updatedAt: provider.updatedAt,
    };
  }

  // -- per-chat account affinity (`hub_chat_accounts`) ----------------------

  getChatAccount(userId: string, providerId: string, chatHash: string, now: Date = new Date()): { accountId: string; usedAt: string } | null {
    const cutoff = new Date(now.getTime() - 30 * 86_400_000).toISOString();
    const row = this.raw
      .query(
        `SELECT account_id, used_at FROM hub_chat_accounts
         WHERE user_id = ? AND provider_id = ? AND chat = ? AND used_at >= ?`,
      )
      .get(userId, providerId, chatHash, cutoff) as { account_id: string; used_at: string } | null;
    return row ? { accountId: row.account_id, usedAt: row.used_at } : null;
  }

  /**
   * Persist which account answered a chat. Writes immediately when the account changed or is new;
   * throttles `used_at` updates to at most once a minute when the chat stayed on the same account.
   * Keeps at most `maxPerUser` (default 20,000) remembered chats per person, oldest evicted first.
   */
  setChatAccount(
    userId: string,
    providerId: string,
    chatHash: string,
    accountId: string,
    now: Date = new Date(),
    maxPerUser: number = MAX_CHATS_PER_USER,
  ): boolean {
    if (
      !this.raw.query("SELECT 1 FROM hub_provider_accounts WHERE id = ?").get(accountId) ||
      !this.raw.query("SELECT 1 FROM hub_providers WHERE id = ?").get(providerId) ||
      !this.raw.query("SELECT 1 FROM hub_users WHERE id = ?").get(userId)
    ) {
      return false;
    }
    const nowMs = now.getTime();
    const existing = this.raw
      .query("SELECT account_id, used_at FROM hub_chat_accounts WHERE user_id = ? AND provider_id = ? AND chat = ?")
      .get(userId, providerId, chatHash) as { account_id: string; used_at: string } | null;
    if (existing && existing.account_id === accountId) {
      const prevMs = Date.parse(existing.used_at);
      if (Number.isFinite(prevMs) && nowMs - prevMs < 60_000) return false;
    }
    const ts = now.toISOString();
    this.raw
      .query(
        `INSERT INTO hub_chat_accounts (user_id, provider_id, chat, account_id, used_at)
         VALUES ($userId, $providerId, $chat, $accountId, $usedAt)
         ON CONFLICT(user_id, provider_id, chat) DO UPDATE SET account_id = excluded.account_id, used_at = excluded.used_at`,
      )
      .run({ userId, providerId, chat: chatHash, accountId, usedAt: ts });

    if (!existing && maxPerUser > 0) {
      const count = (
        this.raw.query("SELECT COUNT(*) AS n FROM hub_chat_accounts WHERE user_id = ?").get(userId) as { n: number }
      ).n;
      const excess = count - maxPerUser;
      if (excess > 0) {
        this.raw
          .query(
            `DELETE FROM hub_chat_accounts
             WHERE rowid IN (
               SELECT rowid FROM hub_chat_accounts
               WHERE user_id = ?
               ORDER BY used_at ASC, rowid ASC
               LIMIT ?
             )`,
          )
          .run(userId, excess);
      }
    }
    return true;
  }

  /** Remove chat-account affinity rows older than `cutoffIso` (default 30 days). */
  pruneChatAccounts(now: Date = new Date()): number {
    const cutoff = new Date(now.getTime() - 30 * 86_400_000).toISOString();
    return this.raw.query("DELETE FROM hub_chat_accounts WHERE used_at < ?").run(cutoff).changes;
  }

  /** Count how many distinct chats used each account of `providerId` last since `sinceIso`. */
  countRecentChatsByAccount(providerId: string, sinceIso: string): Map<string, number> {
    const rows = this.raw
      .query(
        `SELECT account_id, COUNT(*) AS n FROM hub_chat_accounts
         WHERE provider_id = ? AND used_at >= ? GROUP BY account_id`,
      )
      .all(providerId, sinceIso) as { account_id: string; n: number }[];
    return new Map(rows.map((r) => [r.account_id, r.n]));
  }

  // -- per-model-group rests (`hub_account_limits`) -------------------------

  listAccountLimits(accountId: string, now: Date = new Date()): { group: string; until: string; reason: string }[] {
    const nowIsoStr = now.toISOString();
    const rows = this.raw
      .query(
        `SELECT model_group, until, reason FROM hub_account_limits
         WHERE account_id = ? AND until > ? ORDER BY model_group ASC`,
      )
      .all(accountId, nowIsoStr) as { model_group: string; until: string; reason: string }[];
    return rows.map((r) => ({ group: r.model_group, until: r.until, reason: r.reason }));
  }

  listProviderAccountLimits(providerId: string, now: Date = new Date()): Map<string, { group: string; until: string; reason: string }[]> {
    const nowIsoStr = now.toISOString();
    const rows = this.raw
      .query(
        `SELECT l.account_id, l.model_group, l.until, l.reason
         FROM hub_account_limits l
         JOIN hub_provider_accounts a ON a.id = l.account_id
         WHERE a.provider_id = ? AND l.until > ?
         ORDER BY l.account_id ASC, l.model_group ASC`,
      )
      .all(providerId, nowIsoStr) as { account_id: string; model_group: string; until: string; reason: string }[];
    const map = new Map<string, { group: string; until: string; reason: string }[]>();
    for (const r of rows) {
      const list = map.get(r.account_id) ?? [];
      list.push({ group: r.model_group, until: r.until, reason: r.reason });
      map.set(r.account_id, list);
    }
    return map;
  }

  setAccountLimit(accountId: string, modelGroup: string, until: string, reason = ""): boolean {
    if (!this.raw.query("SELECT 1 FROM hub_provider_accounts WHERE id = ?").get(accountId)) {
      return false;
    }
    this.raw
      .query(
        `INSERT INTO hub_account_limits (account_id, model_group, until, reason)
         VALUES ($accountId, $group, $until, $reason)
         ON CONFLICT(account_id, model_group) DO UPDATE SET until = excluded.until, reason = excluded.reason`,
      )
      .run({ accountId, group: modelGroup, until, reason });
    return true;
  }

  clearAccountLimit(accountId: string, modelGroup: string): void {
    this.raw.query("DELETE FROM hub_account_limits WHERE account_id = ? AND model_group = ?").run(accountId, modelGroup);
  }

  clearAllAccountLimits(accountId: string): void {
    this.raw.query("DELETE FROM hub_account_limits WHERE account_id = ?").run(accountId);
  }

  pruneExpiredAccountLimits(now: Date = new Date()): number {
    return this.raw.query("DELETE FROM hub_account_limits WHERE until <= ?").run(now.toISOString()).changes;
  }

  listProviderAccounts(providerId: string): HubProviderAccount[] {
    return (
      this.raw.query("SELECT * FROM hub_provider_accounts WHERE provider_id = ? ORDER BY created_at ASC, id ASC").all(providerId) as ProviderAccountRow[]
    ).map(toProviderAccount);
  }

  /**
   * Collect vendor-known account identity tokens (email, vendor account/org/workspace/project ids,
   * including numeric ids and Codex `metadata.organizations`) across every provider account the Hub
   * knows. Local Hub labels and provider slugs are excluded — upstream vendors never know them and
   * short labels like "Max" or "Pro" would falsely match `max_tokens` or `gemini-2.5-pro`.
   */
  listAllAccountIdentityTokens(): string[] {
    const rows = this.raw
      .query("SELECT email, account_id, project_id, metadata_json FROM hub_provider_accounts")
      .all() as {
      email: string | null;
      account_id: string | null;
      project_id: string | null;
      metadata_json: string;
    }[];
    const seen = new Set<string>();
    const add = (raw: unknown) => {
      const s = typeof raw === "string" ? raw.trim() : typeof raw === "number" && Number.isFinite(raw) ? String(raw) : "";
      if (!s) return;
      if (/^\d+$/.test(s)) {
        if (s.length >= 6) seen.add(s);
        return;
      }
      if (s.length >= 3) seen.add(s);
    };
    for (const r of rows) {
      add(r.email);
      add(r.account_id);
      add(r.project_id);
      if (r.metadata_json && r.metadata_json !== "{}") {
        try {
          const meta = JSON.parse(r.metadata_json) as Record<string, unknown>;
          add(meta.organizationUuid);
          add(meta.organizationName);
          add(meta.userId);
          add(meta.projectNumber);
          if (Array.isArray(meta.organizations)) {
            for (const org of meta.organizations) {
              if (typeof org === "string" || typeof org === "number") {
                add(org);
              } else if (org && typeof org === "object") {
                const o = org as Record<string, unknown>;
                add(o.id);
                add(o.title);
                add(o.name);
              }
            }
          }
        } catch {
          // ignore malformed metadata
        }
      }
    }
    return [...seen];
  }

  /**
   * Accounts a request may use now, best first: the provider's first kind before the other one, then the account that
   * served the same session before, then the least recently used.
   */
  selectAvailableProviderAccounts(
    providerId: string,
    now: Date = new Date(),
    opts: { access?: HubAccountAccess; firstKind?: HubAccountKind | undefined; sessionAccountId?: string | undefined } = {},
  ): HubProviderAccount[] {
    const nowMs = now.getTime();
    const access = opts.access ?? "any";
    const firstKind = opts.firstKind ?? "subscription";
    const rank = (a: HubProviderAccount) => (a.kind === firstKind ? 0 : 2) + (a.id === opts.sessionAccountId ? 0 : 1);
    return this.listProviderAccounts(providerId)
      .filter((a) => {
        if (a.disabled || (access !== "any" && a.kind !== access)) return false;
        if (!a.cooldownUntil) return true;
        const cd = Date.parse(a.cooldownUntil);
        return Number.isNaN(cd) || cd <= nowMs;
      })
      .sort((a, b) => {
        if (rank(a) !== rank(b)) return rank(a) - rank(b);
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
           id, provider_id, kind, label, email, account_id, project_id, plan_type,
           access_token, refresh_token, id_token, expires_at, metadata_json,
           quota_json, quota_updated_at, disabled, created_at, updated_at
         )
         VALUES (
           $id, $providerId, $kind, $label, $email, $accountId, $projectId, $planType,
           $accessToken, $refreshToken, $idToken, $expiresAt, $metadata,
           $quota, $quotaUpdatedAt, $disabled, $now, $now
         )`,
      )
      .run({
        id,
        providerId: input.providerId,
        kind: input.kind ?? "subscription",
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
   * Insert a provider account, or renew an existing account of the same kind under the same provider
   * when `sameProviderAccount(existing, input)` holds (every identifier both sides have matches,
   * and at least one of accountId/email is known on both sides).
   */
  upsertProviderAccountWithStatus(input: CreateProviderAccountInput): { account: HubProviderAccount; renewed: boolean } {
    const kind = input.kind ?? "subscription";
    const candidates = (
      this.raw
        .query("SELECT * FROM hub_provider_accounts WHERE provider_id = ? AND kind = ? ORDER BY updated_at DESC, created_at DESC, id DESC")
        .all(input.providerId, kind) as ProviderAccountRow[]
    ).map(toProviderAccount);

    const inputIdent = {
      kind,
      accountId: input.accountId ?? null,
      email: input.email ?? null,
      accessToken: input.accessToken,
    };
    const matches = candidates.filter((c) => sameProviderAccount(c, inputIdent));
    // Prefer a match where both accountId and email are present and equal.
    const existing =
      matches.find(
        (c) =>
          Boolean(c.accountId?.trim() && input.accountId?.trim()) &&
          Boolean(c.email?.trim() && input.email?.trim()),
      ) ?? matches[0] ?? null;

    if (!existing) return { account: this.createProviderAccount(input), renewed: false };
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
    this.clearAllAccountLimits(existing.id);
    return { account: this.getProviderAccount(existing.id) as HubProviderAccount, renewed: true };
  }

  upsertProviderAccount(input: CreateProviderAccountInput): HubProviderAccount {
    return this.upsertProviderAccountWithStatus(input).account;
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
    if (patch.cooldownUntil === null) {
      this.clearAllAccountLimits(existing.id);
    }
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

  // -- apps catalogue, releases, approvals, installs -----------------------

  private toHubApp(r: {
    id: string;
    name: string;
    about: string;
    icon: string;
    owner_id: string | null;
    owner_name: string;
    audience: string;
    state: string;
    recalled: number;
    state_reason: string;
    release: number;
    latest_commit: string | null;
    latest_hash: string | null;
    locks_json: string;
    recalls_json: string;
    created_at: string;
    updated_at: string;
  }): HubAppRecord {
    return {
      id: r.id,
      name: r.name,
      about: r.about,
      icon: r.icon,
      ownerId: r.owner_id,
      ownerName: r.owner_name,
      audience: r.audience === "everybody" ? "everybody" : "opt_in",
      state: r.state === "live" || r.state === "withdrawn" ? r.state : "waiting",
      recalled: r.recalled === 1,
      stateReason: r.state_reason,
      release: r.release,
      latestCommit: r.latest_commit,
      latestHash: r.latest_hash,
      locks: parseJson<string[]>(r.locks_json, []),
      recalls: parseJson<unknown[]>(r.recalls_json, []).flatMap((raw) => {
        if (!raw || typeof raw !== "object") return [];
        const obj = raw as Record<string, unknown>;
        const targetId = typeof obj.targetId === "string" ? obj.targetId : "";
        if (!targetId) return [];
        const parsed = HubAppPartRecallSchema.safeParse({
          targetId,
          kind: obj.kind ?? inferHubAppPartRecallKind(targetId),
          mode: obj.mode ?? "remove",
          ...(typeof obj.replacementId === "string" && obj.replacementId ? { replacementId: obj.replacementId } : {}),
          reason: typeof obj.reason === "string" && obj.reason.trim() ? obj.reason : "Removed by an admin.",
          at: typeof obj.at === "string" ? obj.at : "",
        });
        return parsed.success ? [parsed.data] : [];
      }),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  private toHubAppRelease(r: {
    app_id: string;
    number: number;
    commit_sha: string;
    hash: string;
    words: string;
    author_id: string | null;
    author_name: string;
    approved_by: string | null;
    at: string;
  }): HubAppReleaseRecord {
    return {
      appId: r.app_id,
      number: r.number,
      commitSha: r.commit_sha,
      hash: r.hash,
      words: r.words,
      authorId: r.author_id,
      authorName: r.author_name,
      approvedBy: r.approved_by,
      at: r.at,
    };
  }

  private toHubAppApproval(r: {
    id: string;
    app_id: string;
    release_number: number;
    pending_ref: string;
    commit_sha: string;
    hash: string;
    name: string;
    about: string;
    icon: string;
    audience: string;
    author_id: string | null;
    author_name: string;
    words: string;
    reads_json: string;
    writes_json: string;
    changes_json: string;
    screenshots_json: string;
    requires_approval_reason: string;
    status: string;
    decided_by: string | null;
    decision_word: string;
    decided_at: string | null;
    doc_json: string;
    created_at: string;
  }): HubAppApprovalRecord {
    return {
      id: r.id,
      appId: r.app_id,
      releaseNumber: r.release_number,
      pendingRef: r.pending_ref,
      commitSha: r.commit_sha,
      hash: r.hash,
      name: r.name,
      about: r.about,
      icon: r.icon,
      audience: r.audience === "everybody" ? "everybody" : "opt_in",
      authorId: r.author_id,
      authorName: r.author_name,
      words: r.words,
      reads: parseJson<string[]>(r.reads_json, []),
      writes: parseJson<string[]>(r.writes_json, []),
      changes: parseJson<string[]>(r.changes_json, []),
      screenshots: parseJson<string[]>(r.screenshots_json, []),
      requiresApprovalReason: r.requires_approval_reason,
      status: r.status === "approved" || r.status === "rejected" ? r.status : "waiting",
      decidedBy: r.decided_by,
      decisionWord: r.decision_word,
      decidedAt: r.decided_at,
      docJson: r.doc_json,
      createdAt: r.created_at,
    };
  }

  private toHubSetupRelease(r: {
    number: number;
    commit_sha: string;
    hash: string;
    words: string;
    author_id: string | null;
    author_name: string;
    item_count: number;
    rolled_back_from: number | null;
    at: string;
  }): HubSetupReleaseRecord {
    return {
      number: r.number,
      commitSha: r.commit_sha,
      hash: r.hash,
      words: r.words,
      authorId: r.author_id,
      authorName: r.author_name,
      itemCount: r.item_count,
      rolledBackFrom: r.rolled_back_from,
      at: r.at,
    };
  }

  upsertHubApp(input: {
    id: string;
    name: string;
    about: string;
    icon: string;
    ownerId: string | null;
    ownerName: string;
    audience: HubAppAudience;
    state: HubAppState;
    recalled?: boolean;
    stateReason?: string;
    release: number;
    latestCommit: string | null;
    latestHash: string | null;
    locks?: string[];
    recalls?: HubAppPartRecall[];
    at?: string;
  }): HubAppRecord {
    const at = input.at ?? nowIso();
    const existing = this.getHubApp(input.id);
    if (!existing) {
      this.raw
        .query(
          `INSERT INTO hub_apps (
             id, name, about, icon, owner_id, owner_name, audience, state, recalled, state_reason,
             release, latest_commit, latest_hash, locks_json, recalls_json, created_at, updated_at
           ) VALUES ($id, $name, $about, $icon, $ownerId, $ownerName, $audience, $state, $recalled, $reason,
             $release, $commit, $hash, $locks, $recalls, $at, $at)`,
        )
        .run({
          id: input.id,
          name: input.name,
          about: input.about,
          icon: input.icon,
          ownerId: input.ownerId,
          ownerName: input.ownerName,
          audience: input.audience,
          state: input.state,
          recalled: input.recalled ? 1 : 0,
          reason: input.stateReason ?? "",
          release: input.release,
          commit: input.latestCommit,
          hash: input.latestHash,
          locks: JSON.stringify(input.locks ?? []),
          recalls: JSON.stringify(input.recalls ?? []),
          at,
        });
    } else {
      this.raw
        .query(
          `UPDATE hub_apps SET
             name = $name, about = $about, icon = $icon, owner_id = $ownerId, owner_name = $ownerName,
             audience = $audience, state = $state, recalled = $recalled, state_reason = $reason,
             release = $release, latest_commit = $commit, latest_hash = $hash,
             locks_json = $locks, recalls_json = $recalls, updated_at = $at
           WHERE id = $id`,
        )
        .run({
          id: input.id,
          name: input.name,
          about: input.about,
          icon: input.icon,
          ownerId: input.ownerId,
          ownerName: input.ownerName,
          audience: input.audience,
          state: input.state,
          recalled: (input.recalled ?? existing.recalled) ? 1 : 0,
          reason: input.stateReason ?? existing.stateReason,
          release: input.release,
          commit: input.latestCommit,
          hash: input.latestHash,
          locks: JSON.stringify(input.locks ?? existing.locks),
          recalls: JSON.stringify(input.recalls ?? existing.recalls),
          at,
        });
    }
    return this.getHubApp(input.id)!;
  }

  getHubApp(id: string): HubAppRecord | null {
    const row = this.raw.query("SELECT * FROM hub_apps WHERE id = ?").get(id) as Parameters<HubStore["toHubApp"]>[0] | null;
    return row ? this.toHubApp(row) : null;
  }

  listHubApps(opts: { includeHidden?: boolean; limit?: number; offset?: number } = {}): HubAppRecord[] {
    const where = opts.includeHidden ? "" : "WHERE state != 'waiting' AND recalled = 0";
    const limit = opts.limit ?? 500;
    const offset = opts.offset ?? 0;
    const rows = this.raw
      .query(`SELECT * FROM hub_apps ${where} ORDER BY updated_at DESC, id ASC LIMIT ? OFFSET ?`)
      .all(limit, offset) as Parameters<HubStore["toHubApp"]>[0][];
    return rows.map((r) => this.toHubApp(r));
  }

  listHubAppsByOwner(ownerId: string): HubAppRecord[] {
    const rows = this.raw
      .query("SELECT * FROM hub_apps WHERE owner_id = ? ORDER BY updated_at DESC, id ASC")
      .all(ownerId) as Parameters<HubStore["toHubApp"]>[0][];
    return rows.map((r) => this.toHubApp(r));
  }

  hasUserHubInstall(appId: string, userId: string): boolean {
    const row = this.raw
      .query("SELECT 1 AS found FROM hub_installs WHERE app_id = ? AND user_id = ? LIMIT 1")
      .get(appId, userId) as { found: number } | null;
    return row !== null;
  }

  listRecalledAppsForUser(userId: string): HubRecalledApp[] {
    const rows = this.raw
      .query(
        `SELECT a.id, a.name, a.state_reason, a.updated_at
         FROM hub_apps a
         WHERE a.recalled = 1
           AND (a.release > 0 OR EXISTS (SELECT 1 FROM hub_installs i WHERE i.app_id = a.id AND i.user_id = ?))
         ORDER BY a.updated_at DESC`,
      )
      .all(userId) as { id: string; name: string; state_reason: string; updated_at: string }[];
    return rows.map((r) => ({ hubAppId: r.id as HubRecalledApp["hubAppId"], name: r.name, reason: r.state_reason, at: r.updated_at }));
  }

  /** Cheap aggregate fingerprint for `GET /api/apps` ETag computation without loading app docs. */
  hubAppsCatalogFingerprint(opts: { includeHidden: boolean; userId: string | null }): string {
    const where = opts.includeHidden ? "" : "WHERE state != 'waiting' AND recalled = 0";
    const agg = this.raw
      .query(`SELECT COUNT(*) AS cnt, COALESCE(SUM(release), 0) AS rels, COALESCE(MAX(updated_at), '') AS max_at FROM hub_apps ${where}`)
      .get() as { cnt: number; rels: number; max_at: string };
    let installPart = "anon";
    if (opts.includeHidden) {
      const allInst = this.raw
        .query(
          `SELECT COUNT(*) AS cnt, COALESCE(SUM(i.release), 0) AS rels, COALESCE(MAX(i.at), '') AS max_at
           FROM hub_installs i JOIN hub_users u ON u.id = i.user_id WHERE u.disabled = 0`,
        )
        .get() as { cnt: number; rels: number; max_at: string };
      installPart = `all:${allInst.cnt}:${allInst.rels}:${allInst.max_at}`;
    } else if (opts.userId) {
      const inst = this.raw
        .query("SELECT COUNT(*) AS cnt, COALESCE(SUM(release), 0) AS rels, COALESCE(MAX(at), '') AS max_at FROM hub_installs WHERE user_id = ?")
        .get(opts.userId) as { cnt: number; rels: number; max_at: string };
      const rec = this.raw
        .query(
          `SELECT COUNT(*) AS cnt, COALESCE(MAX(a.updated_at), '') AS max_at
           FROM hub_apps a
           WHERE a.recalled = 1
             AND (a.release > 0 OR EXISTS (SELECT 1 FROM hub_installs i WHERE i.app_id = a.id AND i.user_id = ?))`,
        )
        .get(opts.userId) as { cnt: number; max_at: string };
      installPart = `${inst.cnt}:${inst.rels}:${inst.max_at}|rec:${rec.cnt}:${rec.max_at}`;
    }
    return `${opts.includeHidden ? "adm" : "usr"}|${agg.cnt}:${agg.rels}:${agg.max_at}|${installPart}`;
  }

  updateHubAppState(id: string, state: HubAppState, opts: { recalled?: boolean; reason?: string } = {}): HubAppRecord | null {
    const existing = this.getHubApp(id);
    if (!existing) return null;
    this.raw
      .query("UPDATE hub_apps SET state = ?, recalled = ?, state_reason = ?, updated_at = ? WHERE id = ?")
      .run(state, (opts.recalled ?? existing.recalled) ? 1 : 0, opts.reason ?? existing.stateReason, nowIso(), id);
    return this.getHubApp(id);
  }

  updateHubAppAudience(id: string, audience: "everybody" | "opt_in"): HubAppRecord | null {
    const existing = this.getHubApp(id);
    if (!existing) return null;
    this.raw
      .query("UPDATE hub_apps SET audience = ?, updated_at = ? WHERE id = ?")
      .run(audience, nowIso(), id);
    return this.getHubApp(id);
  }

  updateHubAppLocks(id: string, locks: readonly string[]): HubAppRecord | null {
    const existing = this.getHubApp(id);
    if (!existing) return null;
    const sorted = [...new Set(locks)].sort();
    this.raw
      .query("UPDATE hub_apps SET locks_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(sorted), nowIso(), id);
    return this.getHubApp(id);
  }

  updateHubAppRecalls(id: string, recalls: readonly HubAppPartRecall[]): HubAppRecord | null {
    const existing = this.getHubApp(id);
    if (!existing) return null;
    this.raw
      .query("UPDATE hub_apps SET recalls_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(recalls), nowIso(), id);
    return this.getHubApp(id);
  }

  transferHubAppOwner(id: string, newOwnerId: string, newOwnerName: string): HubAppRecord | null {
    const existing = this.getHubApp(id);
    if (!existing) return null;
    this.raw
      .query("UPDATE hub_apps SET owner_id = ?, owner_name = ?, updated_at = ? WHERE id = ?")
      .run(newOwnerId, newOwnerName, nowIso(), id);
    return this.getHubApp(id);
  }

  insertHubAppRelease(input: {
    appId: string;
    number: number;
    commitSha: string;
    hash: string;
    words: string;
    authorId: string | null;
    authorName: string;
    approvedBy: string | null;
    docJson: string;
    at?: string;
  }): HubAppReleaseRecord {
    const at = input.at ?? nowIso();
    this.raw.transaction(() => {
      this.raw
        .query(
          `INSERT OR REPLACE INTO hub_releases (app_id, number, commit_sha, hash, words, author_id, author_name, approved_by, at)
           VALUES ($appId, $number, $commitSha, $hash, $words, $authorId, $authorName, $approvedBy, $at)`,
        )
        .run({
          appId: input.appId,
          number: input.number,
          commitSha: input.commitSha,
          hash: input.hash,
          words: input.words,
          authorId: input.authorId,
          authorName: input.authorName,
          approvedBy: input.approvedBy,
          at,
        });
      this.raw
        .query(
          `INSERT OR REPLACE INTO hub_release_docs (app_id, number, doc_json)
           VALUES ($appId, $number, $docJson)`,
        )
        .run({ appId: input.appId, number: input.number, docJson: input.docJson });
    })();
    return this.getHubAppReleaseMeta(input.appId, input.number)!;
  }

  getHubAppReleaseMeta(appId: string, number: number): HubAppReleaseRecord | null {
    const row = this.raw
      .query("SELECT * FROM hub_releases WHERE app_id = ? AND number = ?")
      .get(appId, number) as Parameters<HubStore["toHubAppRelease"]>[0] | null;
    return row ? this.toHubAppRelease(row) : null;
  }

  getHubAppReleaseWithDoc(appId: string, number: number): HubAppReleaseWithDoc | null {
    const row = this.raw
      .query(
        `SELECT r.*, d.doc_json
         FROM hub_releases r
         JOIN hub_release_docs d ON d.app_id = r.app_id AND d.number = r.number
         WHERE r.app_id = ? AND r.number = ?`,
      )
      .get(appId, number) as (Parameters<HubStore["toHubAppRelease"]>[0] & { doc_json: string }) | null;
    if (!row) return null;
    return { ...this.toHubAppRelease(row), docJson: row.doc_json };
  }

  getHubAppReleaseByCommit(appId: string, commitSha: string): HubAppReleaseRecord | null {
    const row = this.raw
      .query("SELECT * FROM hub_releases WHERE app_id = ? AND commit_sha = ?")
      .get(appId, commitSha) as Parameters<HubStore["toHubAppRelease"]>[0] | null;
    return row ? this.toHubAppRelease(row) : null;
  }

  listHubAppReleases(appId: string, opts: { limit?: number; offset?: number } = {}): HubAppReleaseRecord[] {
    const limit = opts.limit ?? 50;
    const offset = opts.offset ?? 0;
    const rows = this.raw
      .query("SELECT * FROM hub_releases WHERE app_id = ? ORDER BY number DESC LIMIT ? OFFSET ?")
      .all(appId, limit, offset) as Parameters<HubStore["toHubAppRelease"]>[0][];
    return rows.map((r) => this.toHubAppRelease(r));
  }

  getMaxHubAppReleaseNumber(appId: string): number {
    const row = this.raw
      .query("SELECT COALESCE(MAX(number), 0) AS max_num FROM hub_releases WHERE app_id = ?")
      .get(appId) as { max_num: number };
    return row.max_num;
  }

  insertHubAppApproval(input: {
    id?: string;
    appId: string;
    releaseNumber: number;
    pendingRef: string;
    commitSha: string;
    hash: string;
    name: string;
    about: string;
    icon: string;
    audience: HubAppAudience;
    authorId: string | null;
    authorName: string;
    words: string;
    reads: string[];
    writes: string[];
    changes: string[];
    screenshots: string[];
    requiresApprovalReason: string;
    docJson: string;
    createdAt?: string;
  }): HubAppApprovalRecord {
    const id = input.id ?? newHubId("apr");
    const createdAt = input.createdAt ?? nowIso();
    this.raw
      .query(
        `INSERT INTO hub_app_approvals (
           id, app_id, release_number, pending_ref, commit_sha, hash, name, about, icon, audience,
           author_id, author_name, words, reads_json, writes_json, changes_json, screenshots_json,
           requires_approval_reason, status, doc_json, created_at
         ) VALUES (
           $id, $appId, $releaseNumber, $pendingRef, $commitSha, $hash, $name, $about, $icon, $audience,
           $authorId, $authorName, $words, $reads, $writes, $changes, $screenshots,
           $reason, 'waiting', $docJson, $createdAt
         )`,
      )
      .run({
        id,
        appId: input.appId,
        releaseNumber: input.releaseNumber,
        pendingRef: input.pendingRef,
        commitSha: input.commitSha,
        hash: input.hash,
        name: input.name,
        about: input.about,
        icon: input.icon,
        audience: input.audience,
        authorId: input.authorId,
        authorName: input.authorName,
        words: input.words,
        reads: JSON.stringify(input.reads),
        writes: JSON.stringify(input.writes),
        changes: JSON.stringify(input.changes),
        screenshots: JSON.stringify(input.screenshots),
        reason: input.requiresApprovalReason,
        docJson: input.docJson,
        createdAt,
      });
    return this.getHubAppApproval(id)!;
  }

  getHubAppApproval(id: string): HubAppApprovalRecord | null {
    const row = this.raw
      .query("SELECT * FROM hub_app_approvals WHERE id = ?")
      .get(id) as Parameters<HubStore["toHubAppApproval"]>[0] | null;
    return row ? this.toHubAppApproval(row) : null;
  }

  getHubAppApprovalByPendingRef(appId: string, pendingRef: string): HubAppApprovalRecord | null {
    const row = this.raw
      .query("SELECT * FROM hub_app_approvals WHERE app_id = ? AND pending_ref = ?")
      .get(appId, pendingRef) as Parameters<HubStore["toHubAppApproval"]>[0] | null;
    return row ? this.toHubAppApproval(row) : null;
  }

  listHubAppApprovals(opts: { status?: HubAppApprovalStatus | "all"; appId?: string; limit?: number } = {}): HubAppApprovalRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (opts.status && opts.status !== "all") {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    if (opts.appId) {
      clauses.push("app_id = ?");
      params.push(opts.appId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = opts.limit ?? 100;
    params.push(limit);
    const rows = this.raw
      .query(`SELECT * FROM hub_app_approvals ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as Parameters<HubStore["toHubAppApproval"]>[0][];
    return rows.map((r) => this.toHubAppApproval(r));
  }

  listHubAppApprovalsByScreenshotPath(screenshotPath: string): HubAppApprovalRecord[] {
    const rows = this.raw
      .query("SELECT * FROM hub_app_approvals WHERE instr(screenshots_json, ?) > 0 ORDER BY created_at DESC")
      .all(screenshotPath) as Parameters<HubStore["toHubAppApproval"]>[0][];
    return rows.map((r) => this.toHubAppApproval(r)).filter((r) => r.screenshots.includes(screenshotPath));
  }

  decideHubAppApproval(id: string, status: "approved" | "rejected", decidedBy: string, decisionWord: string): HubAppApprovalRecord | null {
    const at = nowIso();
    this.raw
      .query("UPDATE hub_app_approvals SET status = ?, decided_by = ?, decision_word = ?, decided_at = ? WHERE id = ?")
      .run(status, decidedBy, decisionWord, at, id);
    return this.getHubAppApproval(id);
  }

  upsertHubInstall(appId: string, userId: string, release: number): HubInstallRecord {
    const at = nowIso();
    this.raw
      .query(
        `INSERT INTO hub_installs (app_id, user_id, release, at) VALUES (?, ?, ?, ?)
         ON CONFLICT(app_id, user_id) DO UPDATE SET release = excluded.release, at = excluded.at`,
      )
      .run(appId, userId, release, at);
    return { appId, userId, release, at };
  }

  deleteHubInstall(appId: string, userId: string): boolean {
    return this.raw.query("DELETE FROM hub_installs WHERE app_id = ? AND user_id = ?").run(appId, userId).changes > 0;
  }

  /** Replace a user's reported installed company apps in one transaction (called on pod sync). */
  syncUserHubInstalls(userId: string, installed: readonly { appId: string; release: number }[]): HubInstallRecord[] {
    const at = nowIso();
    const valid: { appId: string; release: number }[] = [];
    const seen = new Set<string>();
    for (const item of installed) {
      if (seen.has(item.appId)) continue;
      const app = this.getHubApp(item.appId);
      // Only live apps with a published release can be reported as installed;
      // unknown, waiting, and recalled apps are ignored identically.
      if (!app || app.recalled || app.state !== "live" || app.release <= 0) continue;
      seen.add(item.appId);
      valid.push({ appId: item.appId, release: Math.max(1, Math.trunc(item.release || app.release || 1)) });
    }
    this.raw.transaction(() => {
      const existing = this.listUserHubInstalls(userId);
      for (const prev of existing) {
        if (!seen.has(prev.appId)) {
          this.raw.query("DELETE FROM hub_installs WHERE app_id = ? AND user_id = ?").run(prev.appId, userId);
        }
      }
      for (const item of valid) {
        this.raw
          .query(
            `INSERT INTO hub_installs (app_id, user_id, release, at) VALUES (?, ?, ?, ?)
             ON CONFLICT(app_id, user_id) DO UPDATE SET release = excluded.release, at = excluded.at`,
          )
          .run(item.appId, userId, item.release, at);
      }
    })();
    return this.listUserHubInstalls(userId);
  }

  listUserHubInstalls(userId: string): HubInstallRecord[] {
    const rows = this.raw
      .query("SELECT app_id, user_id, release, at FROM hub_installs WHERE user_id = ? ORDER BY at DESC")
      .all(userId) as { app_id: string; user_id: string; release: number; at: string }[];
    return rows.map((r) => ({ appId: r.app_id, userId: r.user_id, release: r.release, at: r.at }));
  }

  countHubAppInstalls(appId: string): number {
    const row = this.raw
      .query(
        `SELECT COUNT(DISTINCT i.user_id) AS cnt
         FROM hub_installs i
         JOIN hub_users u ON u.id = i.user_id
         WHERE i.app_id = ? AND u.disabled = 0`,
      )
      .get(appId) as { cnt: number };
    return row.cnt;
  }

  insertHubSetupRelease(input: {
    number: number;
    commitSha: string;
    hash: string;
    words: string;
    authorId: string | null;
    authorName: string;
    itemCount: number;
    rolledBackFrom?: number | null;
    setupJson: string;
    at?: string;
  }): HubSetupReleaseRecord {
    const at = input.at ?? nowIso();
    this.raw.transaction(() => {
      this.raw
        .query(
          `INSERT OR REPLACE INTO hub_setup_releases (
             number, commit_sha, hash, words, author_id, author_name, item_count, rolled_back_from, at
           ) VALUES ($number, $commitSha, $hash, $words, $authorId, $authorName, $itemCount, $rolledBackFrom, $at)`,
        )
        .run({
          number: input.number,
          commitSha: input.commitSha,
          hash: input.hash,
          words: input.words,
          authorId: input.authorId,
          authorName: input.authorName,
          itemCount: input.itemCount,
          rolledBackFrom: input.rolledBackFrom ?? null,
          at,
        });
      this.raw
        .query("INSERT OR REPLACE INTO hub_setup_release_docs (number, setup_json) VALUES ($number, $setupJson)")
        .run({ number: input.number, setupJson: input.setupJson });
    })();
    return this.getHubSetupReleaseMeta(input.number)!;
  }

  getLatestHubSetupReleaseMeta(): HubSetupReleaseRecord | null {
    const row = this.raw
      .query("SELECT * FROM hub_setup_releases ORDER BY number DESC LIMIT 1")
      .get() as Parameters<HubStore["toHubSetupRelease"]>[0] | null;
    return row ? this.toHubSetupRelease(row) : null;
  }

  getHubSetupReleaseMeta(number: number): HubSetupReleaseRecord | null {
    const row = this.raw
      .query("SELECT * FROM hub_setup_releases WHERE number = ?")
      .get(number) as Parameters<HubStore["toHubSetupRelease"]>[0] | null;
    return row ? this.toHubSetupRelease(row) : null;
  }

  getHubSetupReleaseWithDoc(number: number): HubSetupReleaseWithDoc | null {
    const row = this.raw
      .query(
        `SELECT r.*, d.setup_json
         FROM hub_setup_releases r
         JOIN hub_setup_release_docs d ON d.number = r.number
         WHERE r.number = ?`,
      )
      .get(number) as (Parameters<HubStore["toHubSetupRelease"]>[0] & { setup_json: string }) | null;
    if (!row) return null;
    return { ...this.toHubSetupRelease(row), setupJson: row.setup_json };
  }

  getHubSetupReleaseByCommit(commitSha: string): HubSetupReleaseRecord | null {
    const row = this.raw
      .query("SELECT * FROM hub_setup_releases WHERE commit_sha = ?")
      .get(commitSha) as Parameters<HubStore["toHubSetupRelease"]>[0] | null;
    return row ? this.toHubSetupRelease(row) : null;
  }

  listHubSetupReleases(opts: { limit?: number; offset?: number } = {}): HubSetupReleaseRecord[] {
    const limit = opts.limit ?? 50;
    const offset = opts.offset ?? 0;
    const rows = this.raw
      .query("SELECT * FROM hub_setup_releases ORDER BY number DESC LIMIT ? OFFSET ?")
      .all(limit, offset) as Parameters<HubStore["toHubSetupRelease"]>[0][];
    return rows.map((r) => this.toHubSetupRelease(r));
  }

  listHubSetupReleasesWithDocsAsc(): HubSetupReleaseWithDoc[] {
    const rows = this.raw
      .query(
        `SELECT r.*, d.setup_json
         FROM hub_setup_releases r
         JOIN hub_setup_release_docs d ON d.number = r.number
         ORDER BY r.number ASC`,
      )
      .all() as (Parameters<HubStore["toHubSetupRelease"]>[0] & { setup_json: string })[];
    return rows.map((r) => ({ ...this.toHubSetupRelease(r), setupJson: r.setup_json }));
  }

  getIdempotencyRecord(
    scope: string,
    actorKey: string,
    requestId: string,
  ): { statusCode: number; responseJson: string; requestHash: string } | null {
    const row = this.raw
      .query(
        "SELECT status_code, response_json, request_hash FROM hub_idempotency WHERE scope = ? AND actor_key = ? AND request_id = ?",
      )
      .get(scope, actorKey, requestId) as { status_code: number; response_json: string; request_hash: string } | null;
    if (!row) return null;
    return { statusCode: row.status_code, responseJson: row.response_json, requestHash: row.request_hash };
  }

  putIdempotencyRecord(
    scope: string,
    actorKey: string,
    requestId: string,
    statusCode: number,
    responseJson: string,
    requestHash: string,
    at = nowIso(),
  ): void {
    this.raw
      .query(
        `INSERT OR IGNORE INTO hub_idempotency (scope, actor_key, request_id, status_code, response_json, request_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(scope, actorKey, requestId, statusCode, responseJson, requestHash, at);
  }

  /** Remove idempotency records older than 30 days (same retention window as done events). */
  pruneIdempotencyRecords(now = Date.now(), maxAgeMs = DONE_EVENTS_KEPT_MS): number {
    const cutoff = new Date(now - maxAgeMs).toISOString();
    const res = this.raw.query("DELETE FROM hub_idempotency WHERE created_at < ?").run(cutoff);
    return res.changes;
  }
}
