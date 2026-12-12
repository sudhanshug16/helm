/**
 * Helm core SQLite schema, as ordered forward-only migrations.
 *
 * Conventions:
 * - Entity tables replicated through the op log use `id TEXT PRIMARY KEY`
 *   (prefixed ULIDs from `@helm/protocol`) — except `settings`, keyed by `key`.
 * - Arrays / objects are stored as JSON text in `*_json` columns.
 * - Booleans are stored as INTEGER 0/1.
 * - Timestamps are ISO-8601 strings (`Date#toISOString()`), which sort lexically.
 * - Uniqueness that could be violated by two pods writing concurrently (task keys,
 *   role slugs, block labels) is enforced in code, not with UNIQUE indexes, so
 *   replicated rows always project cleanly.
 */

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

const M001_CORE = /* sql */ `
-- ---------------------------------------------------------------------------
-- Local, non-replicated bookkeeping
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS local_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- Op log: hash-chained (per pod), HLC-stamped replicated operations
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS op_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,      -- local arrival order
  pod_id TEXT NOT NULL,
  pod_seq INTEGER NOT NULL,                   -- per-pod chain position (OpLogEntry.seq)
  hlc TEXT NOT NULL,
  op_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('upsert','patch','delete','append')),
  entity_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (pod_id, pod_seq)
);
CREATE INDEX IF NOT EXISTS idx_op_log_entity ON op_log(entity_id);
CREATE INDEX IF NOT EXISTS idx_op_log_hlc ON op_log(hlc);

-- Materializer state: last-writer-wins register per (entity, field).
CREATE TABLE IF NOT EXISTS sync_entity_state (
  entity_id TEXT PRIMARY KEY,
  tbl TEXT NOT NULL,
  doc_json TEXT NOT NULL,
  clocks_json TEXT NOT NULL,
  deleted_hlc TEXT,
  projected INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sync_entity_unprojected ON sync_entity_state(projected) WHERE projected = 0;

-- ---------------------------------------------------------------------------
-- Settings (replicated; keys prefixed "local." never leave this pod)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- Agents
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_roles (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  default_domain TEXT NOT NULL DEFAULT 'hybrid',
  system_instructions TEXT NOT NULL,
  model_config_json TEXT NOT NULL,
  allowed_tools_json TEXT NOT NULL DEFAULT '[]',
  allowed_mcp_servers_json TEXT NOT NULL DEFAULT '[]',
  policy_profile_json TEXT NOT NULL,
  auto_archive_side_chats INTEGER NOT NULL DEFAULT 1,
  is_default_pack INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_roles_slug ON agent_roles(slug);

-- ---------------------------------------------------------------------------
-- Work graph
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  key_num INTEGER NOT NULL,                   -- T-<key_num>, monotonic
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  domain TEXT NOT NULL,
  priority TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'helm',        -- helm | helm_v1 | slack | github | ...
  source_ref TEXT,                            -- idempotency key for imports / external origins
  reporter TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  assigned_role_id TEXT,                      -- Task.ownerRoleId
  assignee_role_ids_json TEXT NOT NULL DEFAULT '[]',
  thread_id TEXT,
  parent_task_id TEXT,
  labels_json TEXT NOT NULL DEFAULT '[]',
  pr_json TEXT,
  due_at TEXT,
  unread_count INTEGER NOT NULL DEFAULT 0,
  needs_attention INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  shipped_at TEXT,
  archived_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_tasks_key_num ON tasks(key_num);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_tasks_source_ref ON tasks(source_ref);
CREATE INDEX IF NOT EXISTS idx_tasks_role ON tasks(assigned_role_id);

CREATE TABLE IF NOT EXISTS task_breadcrumbs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  label TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  source_ref TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_breadcrumbs_task ON task_breadcrumbs(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_breadcrumbs_source_ref ON task_breadcrumbs(source_ref);

CREATE TABLE IF NOT EXISTS task_messages (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'message',       -- message | result
  author_type TEXT NOT NULL,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  run_id TEXT,
  source_ref TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_messages_task ON task_messages(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_task_messages_thread ON task_messages(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_task_messages_source_ref ON task_messages(source_ref);

-- ---------------------------------------------------------------------------
-- Threads & side chats
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL,
  task_id TEXT,
  title TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,                         -- role_main | side_chat | task_thread
  parent_thread_id TEXT,
  branch_from_message_id TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  auto_archive_on_task_land INTEGER NOT NULL DEFAULT 0,
  unread_count INTEGER NOT NULL DEFAULT 0,
  last_read_at TEXT,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_threads_role ON threads(role_id, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_threads_task ON threads(task_id, status);

CREATE TABLE IF NOT EXISTS thread_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  author_type TEXT NOT NULL,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  tool_calls_json TEXT NOT NULL DEFAULT '[]',
  run_id TEXT,
  copied_from_message_id TEXT,                -- set on forked copies
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_thread_messages_thread ON thread_messages(thread_id, created_at, id);

CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  task_id TEXT,
  pod_id TEXT NOT NULL,
  status TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd REAL NOT NULL DEFAULT 0,
  trigger_event_id TEXT,
  started_at TEXT,
  finished_at TEXT,
  summary TEXT,
  error TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_runs_status ON agent_runs(status);
CREATE INDEX IF NOT EXISTS idx_agent_runs_agent ON agent_runs(agent_id, created_at);

-- ---------------------------------------------------------------------------
-- Policy: decisions & allowances
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  thread_id TEXT,
  run_id TEXT,
  role_id TEXT NOT NULL,
  requester_type TEXT NOT NULL,
  requester_name TEXT NOT NULL DEFAULT '',
  action_tool TEXT NOT NULL,
  action_target TEXT NOT NULL DEFAULT '',
  action_digest TEXT NOT NULL,
  risk_class TEXT NOT NULL,
  summary TEXT NOT NULL,
  preview_payload_json TEXT NOT NULL DEFAULT '{}',
  urgent_bypass INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  expires_at TEXT,
  resolved_at TEXT,
  resolved_by TEXT,
  resolution_note TEXT,
  allowance_id TEXT,
  consumed_at TEXT                            -- approved_once: set when the single approval is used
);
CREATE INDEX IF NOT EXISTS idx_decisions_status ON decisions(status, urgent_bypass, created_at);
CREATE INDEX IF NOT EXISTS idx_decisions_digest ON decisions(action_digest);

CREATE TABLE IF NOT EXISTS allowances (
  id TEXT PRIMARY KEY,
  granted_by TEXT NOT NULL,
  requester_match_json TEXT NOT NULL DEFAULT '{}',
  role_id TEXT,
  tool_pattern TEXT NOT NULL,
  target_pattern TEXT NOT NULL DEFAULT '**',
  arg_constraints_json TEXT,
  max_uses_per_day INTEGER,
  uses_today INTEGER NOT NULL DEFAULT 0,
  uses_day TEXT,                              -- UTC YYYY-MM-DD that uses_today counts
  expires_at TEXT,
  revoked_at TEXT,
  source_decision_id TEXT,
  created_at TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_allowances_role ON allowances(role_id);

-- ---------------------------------------------------------------------------
-- Memory tier 1: episodes (+ FTS5) and local embeddings cache
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS memory_episodes (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'note',          -- message | event | run | note | decision | ...
  role_id TEXT,
  task_id TEXT,
  thread_id TEXT,
  actor TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_episodes_time ON memory_episodes(occurred_at);
CREATE INDEX IF NOT EXISTS idx_memory_episodes_task ON memory_episodes(task_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_memory_episodes_role ON memory_episodes(role_id, occurred_at);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_episodes_fts USING fts5(
  content, actor, kind,
  content = 'memory_episodes',
  content_rowid = 'rowid',
  tokenize = 'porter unicode61'
);
CREATE TRIGGER IF NOT EXISTS memory_episodes_ai AFTER INSERT ON memory_episodes BEGIN
  INSERT INTO memory_episodes_fts(rowid, content, actor, kind) VALUES (new.rowid, new.content, new.actor, new.kind);
END;
CREATE TRIGGER IF NOT EXISTS memory_episodes_ad AFTER DELETE ON memory_episodes BEGIN
  INSERT INTO memory_episodes_fts(memory_episodes_fts, rowid, content, actor, kind)
  VALUES ('delete', old.rowid, old.content, old.actor, old.kind);
END;
CREATE TRIGGER IF NOT EXISTS memory_episodes_au AFTER UPDATE ON memory_episodes BEGIN
  INSERT INTO memory_episodes_fts(memory_episodes_fts, rowid, content, actor, kind)
  VALUES ('delete', old.rowid, old.content, old.actor, old.kind);
  INSERT INTO memory_episodes_fts(rowid, content, actor, kind) VALUES (new.rowid, new.content, new.actor, new.kind);
END;

-- Derived, per-pod cache (never replicated): recomputed lazily from content.
CREATE TABLE IF NOT EXISTS memory_embeddings (
  entity_id TEXT NOT NULL,
  kind TEXT NOT NULL,                         -- episode | fact
  model TEXT NOT NULL,
  dims INTEGER NOT NULL,
  vector BLOB NOT NULL,                       -- Float32 little-endian
  text_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (entity_id, model)
);
CREATE INDEX IF NOT EXISTS idx_memory_embeddings_kind ON memory_embeddings(kind, model);

-- ---------------------------------------------------------------------------
-- Memory tier 2: bi-temporal facts (+ FTS5)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS memory_facts (
  id TEXT PRIMARY KEY,
  entity TEXT NOT NULL,
  predicate TEXT NOT NULL,
  object TEXT NOT NULL,
  fact_type TEXT NOT NULL,
  scope_role_id TEXT,
  confidence REAL NOT NULL DEFAULT 1,
  provenance_json TEXT NOT NULL DEFAULT '[]',
  valid_from TEXT NOT NULL,
  valid_until TEXT,
  ingested_at TEXT NOT NULL,
  superseded_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_memory_facts_entity ON memory_facts(entity, predicate);
CREATE INDEX IF NOT EXISTS idx_memory_facts_object ON memory_facts(object);
CREATE INDEX IF NOT EXISTS idx_memory_facts_current ON memory_facts(entity, predicate, scope_role_id) WHERE superseded_by IS NULL;

CREATE VIRTUAL TABLE IF NOT EXISTS memory_facts_fts USING fts5(
  entity, predicate, object,
  content = 'memory_facts',
  content_rowid = 'rowid',
  tokenize = 'porter unicode61'
);
CREATE TRIGGER IF NOT EXISTS memory_facts_ai AFTER INSERT ON memory_facts BEGIN
  INSERT INTO memory_facts_fts(rowid, entity, predicate, object) VALUES (new.rowid, new.entity, new.predicate, new.object);
END;
CREATE TRIGGER IF NOT EXISTS memory_facts_ad AFTER DELETE ON memory_facts BEGIN
  INSERT INTO memory_facts_fts(memory_facts_fts, rowid, entity, predicate, object)
  VALUES ('delete', old.rowid, old.entity, old.predicate, old.object);
END;
CREATE TRIGGER IF NOT EXISTS memory_facts_au AFTER UPDATE ON memory_facts BEGIN
  INSERT INTO memory_facts_fts(memory_facts_fts, rowid, entity, predicate, object)
  VALUES ('delete', old.rowid, old.entity, old.predicate, old.object);
  INSERT INTO memory_facts_fts(rowid, entity, predicate, object) VALUES (new.rowid, new.entity, new.predicate, new.object);
END;

-- ---------------------------------------------------------------------------
-- Memory tier 3: working-memory blocks; boundary proposals
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS working_memory_blocks (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,                        -- global | role | task
  scope_id TEXT NOT NULL,
  label TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 0,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_working_blocks_scope ON working_memory_blocks(scope, scope_id, label);

CREATE TABLE IF NOT EXISTS boundary_proposals (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  rationale TEXT NOT NULL DEFAULT '',
  proposed_rule TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending',
  materialize_json TEXT,                      -- structured action applied on approval
  materialized_entity_id TEXT,
  proposed_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_boundary_proposals_status ON boundary_proposals(status, created_at);

-- ---------------------------------------------------------------------------
-- Events & connectors
-- ---------------------------------------------------------------------------
-- Inbox is owned by the pod running the connectors (anchor); not replicated.
CREATE TABLE IF NOT EXISTS event_inbox (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  connector_id TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  actor_id TEXT NOT NULL DEFAULT '',
  actor_name TEXT NOT NULL DEFAULT '',
  is_owner INTEGER NOT NULL DEFAULT 0,
  channel_or_repo TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  received_at TEXT NOT NULL,
  routed_role_id TEXT,
  routed_rule_id TEXT,
  created_task_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  UNIQUE (source, connector_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS idx_event_inbox_received ON event_inbox(received_at);

CREATE TABLE IF NOT EXISTS event_routing_rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL,
  match_pattern TEXT NOT NULL,
  target_role_id TEXT NOT NULL,
  action TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT
);

CREATE TABLE IF NOT EXISTS connectors (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'disconnected',
  status_message TEXT,
  last_event_at TEXT,
  deleted_at TEXT
);

-- ---------------------------------------------------------------------------
-- Mesh: pod registry and fenced leases (local authority; not replicated)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS pods (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  tailscale_ip TEXT,
  base_url TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'online',
  last_heartbeat_at TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT '0.0.0',
  registered_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS leases (
  resource_key TEXT PRIMARY KEY,
  holder_pod_id TEXT NOT NULL,
  fence_token INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  renewed_at TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- Safe read-only views for agent SQL (queryReadOnlySql)
-- ---------------------------------------------------------------------------
CREATE VIEW IF NOT EXISTS v_tasks AS
  SELECT id, 'T-' || key_num AS key, title, description, status, domain, priority, source, reporter,
         assigned_role_id AS owner_role_id, labels_json, unread_count, needs_attention,
         created_at, updated_at, shipped_at, archived_at
  FROM tasks;
CREATE VIEW IF NOT EXISTS v_current_facts AS
  SELECT id, entity, predicate, object, fact_type, scope_role_id, confidence, valid_from, valid_until, ingested_at
  FROM memory_facts WHERE superseded_by IS NULL;
CREATE VIEW IF NOT EXISTS v_episodes AS
  SELECT id, kind, role_id, task_id, thread_id, actor, content, occurred_at FROM memory_episodes;
CREATE VIEW IF NOT EXISTS v_runs AS
  SELECT id, agent_id, thread_id, task_id, status, model, input_tokens, output_tokens, cached_tokens,
         estimated_cost_usd, started_at, finished_at
  FROM agent_runs;
CREATE VIEW IF NOT EXISTS v_decisions AS
  SELECT id, task_id, role_id, requester_type, action_tool, action_target, risk_class, summary, status,
         urgent_bypass, created_at, resolved_at
  FROM decisions;
`;

/**
 * v2 — first-class projects. Purely additive so live v1 databases (with
 * imported tasks / memory) migrate in place: every existing row stays Global
 * (`project_id` / `scope_project_id` NULL). Views are recreated to expose the
 * new columns to agent SQL.
 */
const M002_PROJECTS = /* sql */ `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,                         -- unique among live projects, enforced in code
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '#95a2b3',
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_projects_slug ON projects(slug);
CREATE INDEX IF NOT EXISTS idx_projects_active ON projects(archived_at, name);

ALTER TABLE tasks ADD COLUMN project_id TEXT;
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id, status, updated_at);

ALTER TABLE decisions ADD COLUMN project_id TEXT;
CREATE INDEX IF NOT EXISTS idx_decisions_project ON decisions(project_id, status);

ALTER TABLE memory_facts ADD COLUMN scope_project_id TEXT;
CREATE INDEX IF NOT EXISTS idx_memory_facts_project ON memory_facts(scope_project_id) WHERE superseded_by IS NULL;

ALTER TABLE memory_episodes ADD COLUMN project_id TEXT;
CREATE INDEX IF NOT EXISTS idx_memory_episodes_project ON memory_episodes(project_id, occurred_at);

DROP VIEW IF EXISTS v_tasks;
CREATE VIEW v_tasks AS
  SELECT id, 'T-' || key_num AS key, title, description, status, domain, priority, project_id, source, reporter,
         assigned_role_id AS owner_role_id, labels_json, unread_count, needs_attention,
         created_at, updated_at, shipped_at, archived_at
  FROM tasks;
DROP VIEW IF EXISTS v_current_facts;
CREATE VIEW v_current_facts AS
  SELECT id, entity, predicate, object, fact_type, scope_role_id, scope_project_id, confidence, valid_from, valid_until, ingested_at
  FROM memory_facts WHERE superseded_by IS NULL;
DROP VIEW IF EXISTS v_episodes;
CREATE VIEW v_episodes AS
  SELECT id, kind, role_id, task_id, thread_id, project_id, actor, content, occurred_at FROM memory_episodes;
DROP VIEW IF EXISTS v_decisions;
CREATE VIEW v_decisions AS
  SELECT id, task_id, project_id, role_id, requester_type, action_tool, action_target, risk_class, summary, status,
         urgent_bypass, created_at, resolved_at
  FROM decisions;
CREATE VIEW IF NOT EXISTS v_projects AS
  SELECT id, slug, name, description, color, archived_at, created_at, updated_at FROM projects WHERE deleted_at IS NULL;
`;

/**
 * v7 — Deterministic Macros run history, per-macro key/value state, and
 * issue reports. All three are pod-local (never replicated through the op
 * log): runs and issues sync to Helm Hub through their own reporting path.
 */
const M007_MACROS_ISSUES = /* sql */ `
CREATE TABLE IF NOT EXISTS macro_runs (
  run_id TEXT PRIMARY KEY,
  macro_id TEXT NOT NULL,
  macro_name TEXT NOT NULL,
  trigger_kind TEXT NOT NULL,
  trigger_event_id TEXT,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  result_json TEXT,
  logs_json TEXT NOT NULL DEFAULT '[]',
  telemetry_json TEXT NOT NULL DEFAULT '{}',
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_macro_runs_macro ON macro_runs(macro_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_macro_runs_started ON macro_runs(started_at DESC);

CREATE TABLE IF NOT EXISTS macro_kv (
  macro_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (macro_id, key)
);

CREATE TABLE IF NOT EXISTS issue_reports (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  macro_id TEXT,
  run_id TEXT,
  mcp_server_id TEXT,
  mcp_tool TEXT,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  user_id TEXT,
  device_id TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  synced_to_hub INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_issue_reports_created ON issue_reports(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_issue_reports_unsynced ON issue_reports(created_at) WHERE synced_to_hub = 0;
`;

/**
 * v8 — Pod-local Helm navigation history (`helm_user_activity`). Never
 * replicated; bounded (2,000 rows / 14 days) by the repository on write. The
 * owner's latest view snapshot lives in `local_meta`.
 */
const M008_USER_ACTIVITY = /* sql */ `
CREATE TABLE IF NOT EXISTS user_activity (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  kind TEXT NOT NULL,
  section TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  subtitle TEXT,
  url TEXT,
  tab_id INTEGER,
  app_id TEXT,
  app_name TEXT,
  entity_id TEXT,
  project_id TEXT,
  dwell_ms INTEGER,
  source TEXT,
  target_key TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_activity_ts ON user_activity(ts DESC);
CREATE INDEX IF NOT EXISTS idx_user_activity_kind ON user_activity(kind, ts DESC);
`;

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: "core", sql: M001_CORE },
  { version: 2, name: "projects", sql: M002_PROJECTS },
  {
    version: 3,
    name: "task message tool calls",
    sql: "ALTER TABLE task_messages ADD COLUMN tool_calls_json TEXT NOT NULL DEFAULT '[]'",
  },
  {
    version: 4,
    name: "replicated allowance usage",
    sql: `
      CREATE TABLE allowance_uses (
        id TEXT PRIMARY KEY,
        allowance_id TEXT NOT NULL REFERENCES allowances(id) ON DELETE CASCADE,
        used_day TEXT NOT NULL
      );
      CREATE INDEX idx_allowance_uses_day ON allowance_uses(allowance_id, used_day);
    `,
  },
  {
    version: 5,
    name: "pod-local connector status",
    sql: `
      CREATE TABLE local_connector_status (
        connector_id TEXT PRIMARY KEY REFERENCES connectors(id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        status_message TEXT
      );
    `,
  },
  {
    version: 6,
    name: "task origin and routing projects",
    sql: `
      ALTER TABLE event_routing_rules ADD COLUMN project_id TEXT;
      ALTER TABLE tasks ADD COLUMN origin_json TEXT;
      DROP VIEW v_tasks;
      CREATE VIEW v_tasks AS
        SELECT id, 'T-' || key_num AS key, title, description, status, domain, priority, project_id, source, reporter,
               assigned_role_id AS owner_role_id, labels_json, unread_count, needs_attention,
               created_at, updated_at, shipped_at, archived_at, origin_json
        FROM tasks;
    `,
  },
  { version: 7, name: "macros and issue reports", sql: M007_MACROS_ISSUES },
  { version: 8, name: "user activity history", sql: M008_USER_ACTIVITY },
  { version: 9, name: "background chat context", sql: "ALTER TABLE threads ADD COLUMN handoff_json TEXT" },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;
