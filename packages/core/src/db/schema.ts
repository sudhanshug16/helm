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

import { DEFAULT_AGENT_SETTING_KEY, DEFAULT_MAIN_AGENT_ID } from "@helm/protocol";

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
  -- Kept for op-log compatibility; nothing reads or writes trigger_event_id any more.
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

-- Unused since schema v21 (replaced by triggers); kept so old op-log history still replays.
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
 * v7 — script run history, per-script key/value state, and issue reports
 * (historical shape; v13 renames the tables to `automation_*`). All three are
 * pod-local (never replicated through the op log): runs and issues sync to
 * Helm Hub through their own reporting path.
 */
const M007_SCRIPT_RUNS_ISSUES = /* sql */ `
CREATE TABLE IF NOT EXISTS macro_runs (
  run_id TEXT PRIMARY KEY,
  macro_id TEXT NOT NULL,
  macro_name TEXT NOT NULL,
  trigger_kind TEXT NOT NULL,
  -- Kept for op-log compatibility; nothing reads or writes trigger_event_id any more.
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

/**
 * Unified memory ("Matters"): one remembered thing per Matter with immutable evidence events,
 * immutable event links, soft-ended entity associations and retractable Matter links. Replicated
 * except `memory_writer_cursors` (each pod's Memory Writer only processes its own runs).
 */
const M010_MATTERS = /* sql */ `
CREATE TABLE IF NOT EXISTS matters (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  first_occurred_at TEXT NOT NULL,
  last_occurred_at TEXT NOT NULL,
  lock_version INTEGER NOT NULL DEFAULT 0,
  search_revision INTEGER NOT NULL DEFAULT 0,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_matters_recent ON matters(last_occurred_at DESC) WHERE archived_at IS NULL;

CREATE TABLE IF NOT EXISTS matter_events (
  id TEXT PRIMARY KEY,
  source_kind TEXT NOT NULL,                  -- thread_message | event | explicit_remember | user_ui | migration
  source_key TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  occurred_at TEXT NOT NULL,
  decision TEXT NOT NULL DEFAULT 'remember', -- remember | ignore
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_matter_events_source ON matter_events(source_kind, source_key);

CREATE TABLE IF NOT EXISTS matter_event_links (
  id TEXT PRIMARY KEY,
  matter_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  action TEXT NOT NULL,                       -- create | append
  role TEXT NOT NULL DEFAULT 'primary',       -- primary | related
  justification TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_matter_event_links_matter ON matter_event_links(matter_id, created_at);
CREATE INDEX IF NOT EXISTS idx_matter_event_links_event ON matter_event_links(event_id);

CREATE TABLE IF NOT EXISTS matter_associations (
  id TEXT PRIMARY KEY,
  matter_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'confirmed',    -- confirmed | tentative
  origin TEXT NOT NULL DEFAULT 'explicit',    -- source_fact | model_inference | explicit
  ended_at TEXT,
  ended_reason TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_matter_associations_entity ON matter_associations(entity_type, entity_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_matter_associations_matter ON matter_associations(matter_id);

CREATE TABLE IF NOT EXISTS matter_links (
  id TEXT PRIMARY KEY,
  from_matter_id TEXT NOT NULL,
  to_matter_id TEXT NOT NULL,
  kind TEXT NOT NULL,                         -- same_matter | related
  justification TEXT NOT NULL DEFAULT '',
  ended_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_matter_links_from ON matter_links(from_matter_id);
CREATE INDEX IF NOT EXISTS idx_matter_links_to ON matter_links(to_matter_id);

-- Pod-local: the Memory Writer's per-thread high-water mark.
CREATE TABLE IF NOT EXISTS memory_writer_cursors (
  thread_id TEXT PRIMARY KEY,
  last_message_id TEXT NOT NULL,
  last_processed_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS matters_fts USING fts5(
  title, summary,
  content = 'matters',
  content_rowid = 'rowid',
  tokenize = 'porter unicode61'
);
CREATE TRIGGER IF NOT EXISTS matters_ai AFTER INSERT ON matters BEGIN
  INSERT INTO matters_fts(rowid, title, summary) VALUES (new.rowid, new.title, new.summary);
END;
CREATE TRIGGER IF NOT EXISTS matters_ad AFTER DELETE ON matters BEGIN
  INSERT INTO matters_fts(matters_fts, rowid, title, summary) VALUES ('delete', old.rowid, old.title, old.summary);
END;
CREATE TRIGGER IF NOT EXISTS matters_au AFTER UPDATE OF title, summary ON matters BEGIN
  INSERT INTO matters_fts(matters_fts, rowid, title, summary) VALUES ('delete', old.rowid, old.title, old.summary);
  INSERT INTO matters_fts(rowid, title, summary) VALUES (new.rowid, new.title, new.summary);
END;

CREATE VIRTUAL TABLE IF NOT EXISTS matter_events_fts USING fts5(
  body,
  content = 'matter_events',
  content_rowid = 'rowid',
  tokenize = 'porter unicode61'
);
CREATE TRIGGER IF NOT EXISTS matter_events_ai AFTER INSERT ON matter_events BEGIN
  INSERT INTO matter_events_fts(rowid, body) VALUES (new.rowid, new.body);
END;
CREATE TRIGGER IF NOT EXISTS matter_events_ad AFTER DELETE ON matter_events BEGIN
  INSERT INTO matter_events_fts(matter_events_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
END;
CREATE TRIGGER IF NOT EXISTS matter_events_au AFTER UPDATE OF body ON matter_events BEGIN
  INSERT INTO matter_events_fts(matter_events_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
  INSERT INTO matter_events_fts(rowid, body) VALUES (new.rowid, new.body);
END;
`;

const M011_SKILLS = /* sql */ `
-- First-class skills: on-demand runbooks for the one Helm agent (replaces guide:* working-memory
-- blocks). Ids derive from the immutable slug, so UNIQUE(slug) never blocks op-log projection.
CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  builtin INTEGER NOT NULL DEFAULT 0,
  scope_tools_json TEXT,
  default_effort TEXT,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skills_active ON skills(archived_at, slug);
`;

const M012_HABITS_AUTHZ = /* sql */ `
-- User Habits: narrowly scoped standing preferences about high-impact actions (replicated).
CREATE TABLE IF NOT EXISTS user_habits (
  id TEXT PRIMARY KEY,
  action_key TEXT NOT NULL,
  target_pattern TEXT NOT NULL DEFAULT '*',
  context_summary TEXT NOT NULL DEFAULT '',
  stance TEXT NOT NULL CHECK (stance IN ('allow', 'always_ask')),
  evidence_count INTEGER NOT NULL DEFAULT 0,
  evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  last_confirmed_at TEXT,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_habits_action ON user_habits(action_key, archived_at);

-- Pod-local audit of high-impact authorization outcomes (never replicated).
CREATE TABLE IF NOT EXISTS authz_verdicts (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  thread_id TEXT,
  tool_name TEXT NOT NULL,
  action_key TEXT NOT NULL DEFAULT '',
  target TEXT NOT NULL DEFAULT '',
  impact_tier TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('allow', 'needs_confirmation', 'deny')),
  source TEXT NOT NULL CHECK (source IN ('normal_tier', 'habit', 'chat_explicit', 'judge_block', 'owner_veto')),
  reason TEXT NOT NULL DEFAULT '',
  habit_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_authz_verdicts_thread ON authz_verdicts(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_authz_verdicts_action ON authz_verdicts(action_key, created_at);
`;

/**
 * v13 — Apps & Automations naming: the pod-local script run history and
 * key/value state move to `automation_runs` / `automation_kv`, issue reports
 * reference `automation_id`, and recorded activity for the Apps section uses
 * kind `app` / section `apps`.
 */
const M013_AUTOMATIONS = /* sql */ `
ALTER TABLE macro_runs RENAME TO automation_runs;
ALTER TABLE automation_runs RENAME COLUMN macro_id TO automation_id;
ALTER TABLE automation_runs RENAME COLUMN macro_name TO automation_name;
DROP INDEX IF EXISTS idx_macro_runs_macro;
DROP INDEX IF EXISTS idx_macro_runs_started;
CREATE INDEX IF NOT EXISTS idx_automation_runs_automation ON automation_runs(automation_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_automation_runs_started ON automation_runs(started_at DESC);

ALTER TABLE macro_kv RENAME TO automation_kv;
ALTER TABLE automation_kv RENAME COLUMN macro_id TO automation_id;

ALTER TABLE issue_reports RENAME COLUMN macro_id TO automation_id;
UPDATE issue_reports SET kind = 'automation_bug' WHERE kind = 'macro_bug';

UPDATE user_activity SET kind = 'app' WHERE kind = 'macro';
UPDATE user_activity SET section = 'apps' WHERE section = 'macros';
`;

/**
 * v14 — Helm is one agent. Consolidates a legacy multi-role pod (Orchestrator,
 * Builder, Researcher, `main`, ...) onto the single canonical Helm agent
 * (`DEFAULT_MAIN_AGENT_ID`, slug `helm`):
 *
 * - The canonical row takes the owner's real configuration (model / provider /
 *   instructions / tools / policy) from the configured default agent, else the
 *   existing canonical row, else the legacy `main` / `orchestrator` role, else
 *   the oldest live role. MCP access becomes all servers (`*`): there are no
 *   per-agent pickers any more.
 * - Exactly one `role_main` thread survives (the default agent's, else the
 *   canonical one's, else the most recently active); every other legacy main
 *   chat becomes a `side_chat`, so no conversation is lost.
 * - Every role reference (threads, runs, tasks, decisions, allowances, memory,
 *   working-memory blocks, routing rules, routed events, the default-agent
 *   setting, dictation's voice target) is rewritten to the canonical id.
 * - Every other `agent_roles` row is deleted.
 * - The op-log LWW docs (`sync_entity_state`) are rewritten to match, so a
 *   later patch to a migrated row does not re-project a legacy value.
 *
 * A no-op on a fresh database (no `agent_roles` rows) and idempotent.
 */
const HELM = `'${DEFAULT_MAIN_AGENT_ID}'`;
const M014_SINGLE_AGENT = /* sql */ `
CREATE TEMP TABLE m14_source AS
  SELECT r.id, r.slug FROM agent_roles r
  ORDER BY
    CASE
      WHEN r.deleted_at IS NULL AND r.id = (SELECT json_extract(value_json, '$') FROM settings WHERE key = '${DEFAULT_AGENT_SETTING_KEY}') THEN 0
      WHEN r.deleted_at IS NULL AND r.id = ${HELM} THEN 1
      WHEN r.deleted_at IS NULL AND r.slug IN ('helm', 'main') THEN 2
      WHEN r.deleted_at IS NULL AND r.slug = 'orchestrator' THEN 3
      WHEN r.deleted_at IS NULL AND r.kind = 'permanent' THEN 4
      WHEN r.deleted_at IS NULL THEN 5
      WHEN r.id = ${HELM} THEN 6
      ELSE 7
    END,
    r.created_at, r.id
  LIMIT 1;

-- The canonical Helm row, carrying the owner's configuration.
INSERT INTO agent_roles (id, slug, name, description, kind, default_domain, system_instructions, model_config_json,
  allowed_tools_json, allowed_mcp_servers_json, policy_profile_json, auto_archive_side_chats, is_default_pack,
  created_at, updated_at, deleted_at)
SELECT ${HELM}, 'helm', 'Helm', r.description, 'permanent', r.default_domain, r.system_instructions, r.model_config_json,
  r.allowed_tools_json, '["*"]', r.policy_profile_json, r.auto_archive_side_chats, 0,
  r.created_at, r.updated_at, NULL
FROM agent_roles r JOIN m14_source s ON s.id = r.id
WHERE true
ON CONFLICT(id) DO UPDATE SET
  slug = 'helm', name = 'Helm', kind = 'permanent', is_default_pack = 0, deleted_at = NULL,
  allowed_mcp_servers_json = '["*"]',
  description = excluded.description, default_domain = excluded.default_domain,
  system_instructions = excluded.system_instructions, model_config_json = excluded.model_config_json,
  allowed_tools_json = excluded.allowed_tools_json, policy_profile_json = excluded.policy_profile_json,
  auto_archive_side_chats = excluded.auto_archive_side_chats,
  updated_at = max(agent_roles.updated_at, excluded.updated_at);

-- One main chat; other legacy main chats become side chats.
CREATE TEMP TABLE m14_main AS
  SELECT t.id FROM threads t
  WHERE t.kind = 'role_main' AND EXISTS (SELECT 1 FROM agent_roles WHERE id = ${HELM})
  ORDER BY
    CASE WHEN t.role_id = (SELECT id FROM m14_source) THEN 0 WHEN t.role_id = ${HELM} THEN 1 ELSE 2 END,
    CASE WHEN t.status = 'active' THEN 0 ELSE 1 END,
    t.updated_at DESC, t.id
  LIMIT 1;
CREATE TEMP TABLE m14_demoted AS
  SELECT id FROM threads WHERE kind = 'role_main' AND id NOT IN (SELECT id FROM m14_main) AND EXISTS (SELECT 1 FROM m14_main);
UPDATE threads SET kind = 'side_chat' WHERE id IN (SELECT id FROM m14_demoted);
UPDATE sync_entity_state SET doc_json = json_set(doc_json, '$.kind', 'side_chat')
  WHERE tbl = 'threads' AND entity_id IN (SELECT id FROM m14_demoted) AND json_extract(doc_json, '$.kind') IS NOT NULL;

-- Role-scoped working-memory blocks: one block per label keeps its label (the
-- default agent's, else Helm's, else the latest); the rest get a role suffix.
CREATE TEMP TABLE m14_block_keep AS
  SELECT id FROM (
    SELECT w.id, row_number() OVER (PARTITION BY w.label ORDER BY
      CASE WHEN w.scope_id = (SELECT id FROM m14_source) THEN 0 WHEN w.scope_id = ${HELM} THEN 1 ELSE 2 END,
      w.updated_at DESC, w.id) AS n
    FROM working_memory_blocks w WHERE w.scope = 'role'
  ) WHERE n = 1;
UPDATE working_memory_blocks
  SET label = label || ' (' || coalesce((SELECT slug FROM agent_roles r WHERE r.id = working_memory_blocks.scope_id), 'legacy') || ')'
  WHERE scope = 'role' AND id NOT IN (SELECT id FROM m14_block_keep)
    AND EXISTS (SELECT 1 FROM agent_roles WHERE id = ${HELM});

-- Rewrite every role reference (only once the canonical row exists).
CREATE TEMP TABLE m14_go AS SELECT 1 AS ok WHERE EXISTS (SELECT 1 FROM agent_roles WHERE id = ${HELM});
UPDATE threads SET role_id = ${HELM} WHERE role_id <> ${HELM} AND EXISTS (SELECT 1 FROM m14_go);
UPDATE agent_runs SET agent_id = ${HELM} WHERE agent_id <> ${HELM} AND EXISTS (SELECT 1 FROM m14_go);
UPDATE tasks SET assigned_role_id = ${HELM} WHERE assigned_role_id IS NOT NULL AND assigned_role_id <> ${HELM} AND EXISTS (SELECT 1 FROM m14_go);
UPDATE tasks SET assignee_role_ids_json = '["' || ${HELM} || '"]'
  WHERE assignee_role_ids_json NOT IN ('[]', '["' || ${HELM} || '"]') AND EXISTS (SELECT 1 FROM m14_go);
UPDATE decisions SET role_id = ${HELM} WHERE role_id <> ${HELM} AND EXISTS (SELECT 1 FROM m14_go);
UPDATE allowances SET role_id = ${HELM} WHERE role_id IS NOT NULL AND role_id <> ${HELM} AND EXISTS (SELECT 1 FROM m14_go);
UPDATE memory_episodes SET role_id = ${HELM} WHERE role_id IS NOT NULL AND role_id <> ${HELM} AND EXISTS (SELECT 1 FROM m14_go);
UPDATE memory_facts SET scope_role_id = ${HELM} WHERE scope_role_id IS NOT NULL AND scope_role_id <> ${HELM} AND EXISTS (SELECT 1 FROM m14_go);
UPDATE working_memory_blocks SET scope_id = ${HELM} WHERE scope = 'role' AND scope_id <> ${HELM} AND EXISTS (SELECT 1 FROM m14_go);
UPDATE event_routing_rules SET target_role_id = ${HELM} WHERE target_role_id <> ${HELM} AND EXISTS (SELECT 1 FROM m14_go);
UPDATE event_inbox SET routed_role_id = ${HELM} WHERE routed_role_id IS NOT NULL AND routed_role_id <> ${HELM} AND EXISTS (SELECT 1 FROM m14_go);
UPDATE settings SET value_json = json_quote(${HELM})
  WHERE key = '${DEFAULT_AGENT_SETTING_KEY}' AND EXISTS (SELECT 1 FROM m14_go);
UPDATE settings SET value_json = json_set(value_json, '$.agentRoleId', '')
  WHERE key = 'workspace.dictation' AND json_valid(value_json) AND json_type(value_json, '$.agentRoleId') = 'text';

-- Same rewrites in the op-log LWW docs.
UPDATE sync_entity_state SET doc_json = json_set(doc_json, '$.role_id', ${HELM})
  WHERE tbl IN ('threads', 'decisions', 'allowances', 'memory_episodes') AND json_type(doc_json, '$.role_id') = 'text'
    AND json_extract(doc_json, '$.role_id') <> ${HELM} AND EXISTS (SELECT 1 FROM m14_go);
UPDATE sync_entity_state SET doc_json = json_set(doc_json, '$.agent_id', ${HELM})
  WHERE tbl = 'agent_runs' AND json_type(doc_json, '$.agent_id') = 'text' AND EXISTS (SELECT 1 FROM m14_go);
UPDATE sync_entity_state SET doc_json = json_set(doc_json, '$.assigned_role_id', ${HELM})
  WHERE tbl = 'tasks' AND json_type(doc_json, '$.assigned_role_id') = 'text' AND EXISTS (SELECT 1 FROM m14_go);
UPDATE sync_entity_state SET doc_json = json_set(doc_json, '$.assignee_role_ids_json', '["' || ${HELM} || '"]')
  WHERE tbl = 'tasks' AND json_type(doc_json, '$.assignee_role_ids_json') = 'text'
    AND json_extract(doc_json, '$.assignee_role_ids_json') <> '[]' AND EXISTS (SELECT 1 FROM m14_go);
UPDATE sync_entity_state SET doc_json = json_set(doc_json, '$.scope_role_id', ${HELM})
  WHERE tbl = 'memory_facts' AND json_type(doc_json, '$.scope_role_id') = 'text' AND EXISTS (SELECT 1 FROM m14_go);
UPDATE sync_entity_state SET doc_json = json_set(doc_json, '$.scope_id', ${HELM},
    '$.label', (SELECT label FROM working_memory_blocks w WHERE w.id = sync_entity_state.entity_id))
  WHERE tbl = 'working_memory_blocks' AND json_extract(doc_json, '$.scope') = 'role'
    AND entity_id IN (SELECT id FROM working_memory_blocks) AND EXISTS (SELECT 1 FROM m14_go);
UPDATE sync_entity_state SET doc_json = json_set(doc_json, '$.target_role_id', ${HELM})
  WHERE tbl = 'event_routing_rules' AND json_type(doc_json, '$.target_role_id') = 'text' AND EXISTS (SELECT 1 FROM m14_go);
UPDATE sync_entity_state SET doc_json = json_set(doc_json, '$.value_json', json_quote(${HELM}))
  WHERE tbl = 'settings' AND json_extract(doc_json, '$.key') = '${DEFAULT_AGENT_SETTING_KEY}' AND EXISTS (SELECT 1 FROM m14_go);
UPDATE sync_entity_state SET doc_json = json_set(doc_json, '$.value_json', (SELECT value_json FROM settings WHERE key = 'workspace.dictation'))
  WHERE tbl = 'settings' AND json_extract(doc_json, '$.key') = 'workspace.dictation' AND EXISTS (SELECT 1 FROM settings WHERE key = 'workspace.dictation');

-- Only Helm remains.
DELETE FROM agent_roles WHERE id <> ${HELM} AND EXISTS (SELECT 1 FROM m14_go);
DELETE FROM sync_entity_state WHERE tbl = 'agent_roles' AND entity_id <> ${HELM} AND EXISTS (SELECT 1 FROM m14_go);
INSERT INTO sync_entity_state (entity_id, tbl, doc_json, clocks_json, deleted_hlc, projected)
  SELECT id, 'agent_roles', '{}', '{}', NULL, 1 FROM agent_roles WHERE id = ${HELM}
  ON CONFLICT(entity_id) DO NOTHING;
UPDATE sync_entity_state SET deleted_hlc = NULL, projected = 1, doc_json = (
    SELECT json_object('id', id, 'slug', slug, 'name', name, 'description', description, 'kind', kind,
      'default_domain', default_domain, 'system_instructions', system_instructions, 'model_config_json', model_config_json,
      'allowed_tools_json', allowed_tools_json, 'allowed_mcp_servers_json', allowed_mcp_servers_json,
      'policy_profile_json', policy_profile_json, 'auto_archive_side_chats', auto_archive_side_chats,
      'is_default_pack', is_default_pack, 'created_at', created_at, 'updated_at', updated_at, 'deleted_at', deleted_at)
    FROM agent_roles WHERE id = ${HELM})
  WHERE entity_id = ${HELM} AND EXISTS (SELECT 1 FROM agent_roles WHERE id = ${HELM});

DROP TABLE m14_source;
DROP TABLE m14_main;
DROP TABLE m14_demoted;
DROP TABLE m14_go;
DROP TABLE m14_block_keep;
`;

/**
 * v15 — pod-local watches over T3 Code MCP runs. Only the pod holding the MCP connection polls
 * `t3_thread_wait`, so this table is deliberately NOT replicated (no oplog / sync registration).
 */
const M015_T3_MCP_WATCHES = `
CREATE TABLE t3_mcp_watches (
  id TEXT PRIMARY KEY,
  server_name TEXT NOT NULL,
  t3_thread_id TEXT NOT NULL,
  t3_run_id TEXT,
  environment_id TEXT,
  link TEXT,
  helm_thread_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'watching' CHECK (status IN ('watching','completed','failed','cancelled','timed_out')),
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX idx_t3_mcp_watches_status ON t3_mcp_watches(status);
`;

/**
 * v16 — live T3 Code status on watches: the raw T3 status / workState and the T3 thread title,
 * plus a per-Helm-thread index so Desktop can show "T3 running" on chats and tasks.
 */
const M016_T3_WATCH_STATUS = `
ALTER TABLE t3_mcp_watches ADD COLUMN t3_status TEXT;
ALTER TABLE t3_mcp_watches ADD COLUMN title TEXT;
CREATE INDEX IF NOT EXISTS idx_t3_mcp_watches_helm_thread ON t3_mcp_watches(helm_thread_id, updated_at DESC);
`;

/**
 * v17 — project context chats (`threads.project_id`) + generic chat links (`thread_links`, replicated)
 * and pod-local watcher/dedupe state (`thread_link_watch_state`, NOT replicated).
 */
const M017_PROJECTS_AND_THREAD_LINKS = `
ALTER TABLE threads ADD COLUMN project_id TEXT;
CREATE INDEX IF NOT EXISTS idx_threads_project ON threads(project_id, status, updated_at);

CREATE TABLE IF NOT EXISTS thread_links (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  external_id TEXT NOT NULL,
  url TEXT,
  title TEXT NOT NULL DEFAULT '',
  status TEXT,
  meta_json TEXT NOT NULL DEFAULT '{}',
  watch_enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL DEFAULT 'owner',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  removed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_thread_links_thread ON thread_links(thread_id, updated_at DESC) WHERE removed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_thread_links_kind_ext ON thread_links(kind, external_id) WHERE removed_at IS NULL;

CREATE TABLE IF NOT EXISTS thread_link_watch_state (
  link_id TEXT PRIMARY KEY,
  cursor TEXT,
  seen_ids_json TEXT NOT NULL DEFAULT '[]',
  last_checked_at TEXT,
  last_error TEXT
);
`;

/**
 * v18 — track the originating pod (`pod_id`) on both `thread_messages` and `task_messages`.
 * Derived locally during op projection from the op's HLC pod id (never put inside `op_log`
 * payload fields, so peers still on v17 accept new message ops without schema errors), and
 * backfilled for existing rows from `op_log.pod_id` (falling back to `agent_runs.pod_id`).
 */
const M018_MESSAGE_POD_ID = `
ALTER TABLE thread_messages ADD COLUMN pod_id TEXT;
ALTER TABLE task_messages ADD COLUMN pod_id TEXT;
UPDATE thread_messages
  SET pod_id = COALESCE(
    (SELECT o.pod_id FROM op_log o WHERE o.entity_id = thread_messages.id ORDER BY o.seq ASC LIMIT 1),
    (SELECT r.pod_id FROM agent_runs r WHERE r.id = thread_messages.run_id)
  )
WHERE pod_id IS NULL;
UPDATE task_messages
  SET pod_id = COALESCE(
    (SELECT o.pod_id FROM op_log o WHERE o.entity_id = task_messages.id ORDER BY o.seq ASC LIMIT 1),
    (SELECT r.pod_id FROM agent_runs r WHERE r.id = task_messages.run_id)
  )
WHERE pod_id IS NULL;
`;

/**
 * v19 — chats where a message cut a turn short. The partial reply was stored below that message, as if it answered it:
 * it takes its place right before it. Calls that were cut off with their run were stored as failed.
 * Queued runs also name the messages that wait for them from now on.
 * `json_each` gives the calls in their order. An `ORDER BY` inside the aggregate needs SQLite 3.44; macOS 15 has 3.43.
 */
const M019_INTERRUPTED_TURNS = "ALTER TABLE agent_runs ADD COLUMN waiting_json TEXT;\n" + (["thread_messages", "task_messages"] as const).map((table) => /* sql */ `
UPDATE ${table} SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', late.at, '-0.001 seconds')
FROM (
  SELECT m.id, MIN((SELECT MAX(w.created_at) FROM ${table} w
      WHERE w.thread_id = m.thread_id AND w.created_at > r.created_at AND w.created_at <= later.created_at
        AND NOT EXISTS (SELECT 1 FROM agent_runs own WHERE own.id = w.run_id AND own.thread_id = w.thread_id))) AS at
  FROM ${table} m
  JOIN agent_runs r ON r.id = m.run_id AND r.thread_id = m.thread_id
  JOIN agent_runs later ON later.thread_id = r.thread_id AND later.id <> r.id
    AND later.created_at > r.created_at AND later.created_at <= m.created_at
  WHERE m.author_type = 'agent' AND r.status = 'cancelled' AND r.summary = 'Interrupted by a steering message'
  GROUP BY m.id
) AS late
WHERE late.id = ${table}.id AND late.at <= ${table}.created_at;

UPDATE ${table} SET tool_calls_json = (
  SELECT json_group_array(json(CASE
    WHEN json_extract(c.value, '$.status') = 'failed' AND (
      json_extract(c.value, '$.error') = 'Cancelled: the run was stopped before this call finished.'
      OR (json_extract(c.value, '$.error') IS NULL AND json_extract(c.value, '$.output') IS NULL AND json_extract(c.value, '$.finishedAt') >= r.finished_at)
    ) THEN json_remove(json_set(c.value, '$.status', 'stopped'), '$.error')
    ELSE c.value END))
  FROM json_each(${table}.tool_calls_json) c)
FROM agent_runs r
WHERE r.id = ${table}.run_id AND r.status = 'cancelled' AND ${table}.tool_calls_json LIKE '%"status":"failed"%';
`).join("");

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
  { version: 7, name: "script runs and issue reports", sql: M007_SCRIPT_RUNS_ISSUES },
  { version: 8, name: "user activity history", sql: M008_USER_ACTIVITY },
  { version: 9, name: "background chat context", sql: "ALTER TABLE threads ADD COLUMN handoff_json TEXT" },
  { version: 10, name: "unified memory matters", sql: M010_MATTERS },
  { version: 11, name: "first-class skills", sql: M011_SKILLS },
  { version: 12, name: "user habits and authorization audit", sql: M012_HABITS_AUTHZ },
  { version: 13, name: "apps and automations naming", sql: M013_AUTOMATIONS },
  { version: 14, name: "single canonical Helm agent", sql: M014_SINGLE_AGENT },
  { version: 15, name: "pod-local T3 Code MCP run watches", sql: M015_T3_MCP_WATCHES },
  { version: 16, name: "T3 Code watch status and title", sql: M016_T3_WATCH_STATUS },
  { version: 17, name: "project context chats and generic thread links", sql: M017_PROJECTS_AND_THREAD_LINKS },
  { version: 18, name: "message origin pod id", sql: M018_MESSAGE_POD_ID },
  { version: 19, name: "replies of interrupted turns", sql: M019_INTERRUPTED_TURNS },
  {
    version: 20,
    name: "runs that move and chats kept on one computer",
    sql: `
      ALTER TABLE agent_runs ADD COLUMN epoch INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE agent_runs ADD COLUMN stays INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE agent_runs ADD COLUMN stalls INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE threads ADD COLUMN pinned_pod_id TEXT;
    `,
  },
  {
    version: 21,
    name: "triggers",
    sql: `
      CREATE TABLE triggers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        when_json TEXT NOT NULL,
        say TEXT NOT NULL DEFAULT '',
        thread_id TEXT NOT NULL,
        home_pod_id TEXT NOT NULL,
        since TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT
      );
      ALTER TABLE agent_runs ADD COLUMN trigger_id TEXT;
      ALTER TABLE agent_runs ADD COLUMN due_at TEXT;
      ALTER TABLE agent_runs ADD COLUMN topic TEXT;
      CREATE INDEX idx_agent_runs_trigger ON agent_runs(trigger_id, created_at);
      ALTER TABLE threads ADD COLUMN first_pod_id TEXT;
      DROP TABLE IF EXISTS event_inbox;
    `,
  },
  {
    version: 22,
    name: "message order and inline chat uis",
    sql: `
      ALTER TABLE thread_messages ADD COLUMN order_json TEXT;
      ALTER TABLE task_messages ADD COLUMN order_json TEXT;

      CREATE TABLE IF NOT EXISTS chat_uis (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        run_id TEXT,
        tool_call_id TEXT,
        title TEXT NOT NULL,
        fallback TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chat_uis_thread ON chat_uis(thread_id, created_at, id);
      CREATE INDEX IF NOT EXISTS idx_chat_uis_run ON chat_uis(run_id) WHERE run_id IS NOT NULL;
    `,
  },
  {
    version: 23,
    name: "clean plain-text message search index",
    sql: `
      CREATE TABLE IF NOT EXISTS message_search (
        message_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        plain_text TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_message_search_recent ON message_search(created_at DESC, message_id DESC);
      CREATE INDEX IF NOT EXISTS idx_message_search_thread ON message_search(thread_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS message_search_fts USING fts5(
        plain_text,
        content = 'message_search',
        content_rowid = 'rowid',
        tokenize = 'unicode61 remove_diacritics 0'
      );
      CREATE TRIGGER IF NOT EXISTS message_search_ai AFTER INSERT ON message_search BEGIN
        INSERT INTO message_search_fts(rowid, plain_text) VALUES (new.rowid, new.plain_text);
      END;
      CREATE TRIGGER IF NOT EXISTS message_search_ad AFTER DELETE ON message_search BEGIN
        INSERT INTO message_search_fts(message_search_fts, rowid, plain_text) VALUES ('delete', old.rowid, old.plain_text);
      END;
      CREATE TRIGGER IF NOT EXISTS message_search_au AFTER UPDATE OF plain_text ON message_search BEGIN
        INSERT INTO message_search_fts(message_search_fts, rowid, plain_text) VALUES ('delete', old.rowid, old.plain_text);
        INSERT INTO message_search_fts(rowid, plain_text) VALUES (new.rowid, new.plain_text);
      END;
    `,
  },
  {
    version: 24,
    name: "apps, version history, conflict answers, and company setup items",
    sql: /* sql */ `
      CREATE TABLE IF NOT EXISTS apps (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        icon TEXT NOT NULL DEFAULT '',
        about TEXT NOT NULL DEFAULT '',
        head_version_id TEXT,
        published_version_id TEXT,
        published_at TEXT,
        origin_json TEXT,
        conflicts_json TEXT NOT NULL DEFAULT '[]',
        slot_bindings_json TEXT NOT NULL DEFAULT '{}',
        news_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_apps_active ON apps(updated_at DESC) WHERE deleted_at IS NULL;

      CREATE TABLE IF NOT EXISTS app_versions (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL,
        parent_id TEXT,
        parent2_id TEXT,
        at TEXT NOT NULL,
        by TEXT NOT NULL CHECK (by IN ('me', 'helm', 'company')),
        words TEXT NOT NULL DEFAULT '',
        origin_json TEXT,
        doc_hash TEXT NOT NULL,
        doc_json TEXT,
        is_base INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_app_versions_app ON app_versions(app_id, at DESC);
      CREATE INDEX IF NOT EXISTS idx_app_versions_hash ON app_versions(app_id, doc_hash);

      CREATE TABLE IF NOT EXISTS conflict_answers (
        id TEXT PRIMARY KEY,
        item_kind TEXT NOT NULL,
        item_id TEXT NOT NULL,
        field TEXT NOT NULL,
        theirs_hash TEXT NOT NULL,
        answer_json TEXT NOT NULL,
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_conflict_answers_item ON conflict_answers(item_kind, item_id);

      CREATE TABLE IF NOT EXISTS setup_items (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        item_id TEXT NOT NULL,
        base_json TEXT NOT NULL,
        release INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'on' CHECK (state IN ('on', 'removed_here', 'removed_upstream', 'conflict')),
        conflict_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_setup_items_kind_state ON setup_items(kind, state);
    `,
  },
  {
    version: 25,
    name: "message edit history (edited_at and previous_versions_json)",
    sql: /* sql */ `
      ALTER TABLE thread_messages ADD COLUMN edited_at TEXT;
      ALTER TABLE thread_messages ADD COLUMN previous_versions_json TEXT;
      ALTER TABLE task_messages ADD COLUMN edited_at TEXT;
      ALTER TABLE task_messages ADD COLUMN previous_versions_json TEXT;
    `,
  },
  {
    version: 26,
    name: "outside-event origin tracking on tasks, messages, and triggers",
    sql: /* sql */ `
      ALTER TABLE tasks ADD COLUMN from_outside INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE thread_messages ADD COLUMN from_outside INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE task_messages ADD COLUMN from_outside INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE triggers ADD COLUMN from_outside INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 27,
    name: "tried computer+AI pairs on agent runs",
    sql: /* sql */ `
      ALTER TABLE agent_runs ADD COLUMN tried_json TEXT;
    `,
  },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;
