import { Database } from "bun:sqlite";
import {
  type HubEventScope,
  type HubAutomationRunReport,
  type HubNPlusOneWarning,
  type HubQueuedEvent,
  type HubRole,
  type HubUsageKind,
  type HubUsageSummaryRow,
  type IssueAttachment,
  type IssueReport,
  type IssueStatus,
  ulid,
} from "@helm/protocol";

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
  disabled: boolean;
  createdAt: string;
  updatedAt: string;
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

interface EventRow {
  seq: number;
  id: string;
  user_id: string | null;
  scope: string;
  topic: string;
  source: string;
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
  disabled: r.disabled === 1,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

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
}

const toEvent = (r: EventRow): StoredHubEvent => ({
  seq: r.seq,
  id: r.id,
  userId: r.user_id,
  topic: r.topic,
  source: r.source,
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

export interface UsageTotals {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  audioSeconds: number;
  estimatedCostUsd: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  /** `cacheReadTokens / inputTokens`, null without input tokens. */
  cacheHitRate: number | null;
  /** Mean upstream latency over requests that recorded one (null when none did). */
  avgLatencyMs: number | null;
  /** Requests whose upstream answered with HTTP status >= 400. */
  errorCount: number;
}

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
  /** `cliproxyapi` | `direct`; '' when unknown. */
  upstream?: string;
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

  constructor(readonly path: string) {
    this.raw = new Database(path, { create: true, strict: true });
    if (path !== ":memory:") this.raw.exec("PRAGMA journal_mode = WAL");
    this.raw.exec("PRAGMA synchronous = NORMAL");
    this.raw.exec("PRAGMA foreign_keys = ON");
    this.raw.exec("PRAGMA busy_timeout = 5000");
    this.migrate();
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
  }): HubUser {
    const now = nowIso();
    const id = newHubId("usr");
    this.raw
      .query(
        `INSERT INTO hub_users (id, email, name, role, webhook_token, allowed_providers_json, monthly_token_limit, disabled, created_at, updated_at)
         VALUES ($id, $email, $name, $role, $token, $providers, $limit, 0, $now, $now)`,
      )
      .run({
        id,
        email: input.email,
        name: input.name,
        role: input.role,
        token: input.webhookToken,
        providers: JSON.stringify(input.allowedProviders),
        limit: input.monthlyTokenLimit,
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
    patch: Partial<Pick<HubUser, "name" | "role" | "allowedProviders" | "monthlyTokenLimit" | "disabled" | "webhookToken">>,
  ): HubUser | null {
    const current = this.getUser(id);
    if (!current) return null;
    const next = { ...current, ...patch };
    this.raw
      .query(
        `UPDATE hub_users SET name = $name, role = $role, allowed_providers_json = $providers,
           monthly_token_limit = $limit, disabled = $disabled, webhook_token = $token, updated_at = $now WHERE id = $id`,
      )
      .run({
        id,
        name: next.name,
        role: next.role,
        providers: JSON.stringify(next.allowedProviders),
        limit: next.monthlyTokenLimit,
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
    payload: Record<string, unknown>;
    headers: Record<string, string>;
    dedupeKey: string | null;
  }): { event: StoredHubEvent; duplicate: boolean } {
    const id = newHubId("evt");
    const result = this.raw
      .query(
        `INSERT OR IGNORE INTO hub_events (id, user_id, scope, topic, source, payload_json, headers_json, dedupe_key, received_at)
         VALUES ($id, $user, $scope, $topic, $source, $payload, $headers, $dedupe, $now)`,
      )
      .run({
        id,
        user: input.userId,
        scope: input.scope,
        topic: input.topic,
        source: input.source,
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

  countEvents(): number {
    return (this.raw.query("SELECT COUNT(*) AS n FROM hub_events").get() as { n: number }).n;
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
           status_code, latency_ms, ttft_ms, created_at)
         VALUES ($id, $user, $kind, $provider, $model, $requests, $input, $output, $audio, $cost, $cacheRead, $cacheWrite, $reasoning,
           $savings, $tier, $upstream, $status, $latency, $ttft, $now)`,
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
}
