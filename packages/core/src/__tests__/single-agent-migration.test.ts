import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_AGENT_SETTING_KEY, DEFAULT_MAIN_AGENT_ID, encodeHlc, GENESIS_HASH, newId, ulid, type OpLogEntry } from "@helm/protocol";
import { HelmCore } from "../core";
import { LATEST_SCHEMA_VERSION, MIGRATIONS } from "../db/schema";
import { hashOpEntry, SYNCED_TABLES } from "../oplog/sync";

const T0 = "2026-10-01T00:00:00.000Z";
const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();

const MAIN_ID = newId("agent");
const ORCH_ID = newId("agent");
const BUILDER_ID = newId("agent");
const RESEARCHER_ID = newId("agent");
const UNASSIGNED = "agt_00000000000000000000000000";
const CUSTOM_MODEL = { provider: "openai", model: "gpt-6-custom", apiKeyEnvOrRef: "env:OPENAI_API_KEY", effort: "low", podOverrides: { pod_x: { model: "gpt-6-mini" } } };

const ids = {
  mainThread: newId("thread"),
  orchMain: newId("thread"),
  builderMain: newId("thread"),
  researcherMain: newId("thread"),
  unownedTaskThread: newId("thread"),
  builderTaskThread: newId("thread"),
  builderSide: newId("thread"),
  taskA: newId("task"),
  taskB: newId("task"),
  run: newId("run"),
  rule: newId("rule"),
  decision: `dec_${ulid()}`,
  allowance: `alw_${ulid()}`,
  episode: newId("memory"),
  fact: newId("memory"),
  blockMain: newId("block"),
  blockBuilder: newId("block"),
};

/** Insert a row, filling every other NOT NULL column without a default. */
function insertRow(db: Database, table: string, values: Record<string, string | number>): void {
  const cols = db.query(`PRAGMA table_info(${table})`).all() as { name: string; notnull: number; dflt_value: unknown; type: string }[];
  const row: Record<string, string | number> = { ...values };
  for (const c of cols) {
    if (c.name in row || !c.notnull || c.dflt_value !== null) continue;
    row[c.name] = c.type.toUpperCase().includes("INT") || c.type.toUpperCase().includes("REAL") ? 1 : c.name.endsWith("_at") || c.name.startsWith("valid") ? at(4) : "x";
  }
  const names = Object.keys(row);
  db.run(`INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`, names.map((n) => row[n] as string | number));
}

/** Database file of a populated legacy multi-role pod at schema v13 (what Phase 2 left on disk). */
function buildLegacyV13(): Uint8Array {
  // In memory: every statement here commits on its own, and on a disk each commit waits for a sync (about 580 per file).
  const db = new Database(":memory:", { strict: true });
  for (const m of MIGRATIONS.filter((x) => x.version <= 13)) db.exec(m.sql);
  db.exec("PRAGMA user_version = 13");
  const role = (id: string, slug: string, name: string, created: number, model: object = { provider: "anthropic", model: "claude-sonnet-5-5" }) =>
    db.run(
      `INSERT INTO agent_roles (id, slug, name, description, kind, system_instructions, model_config_json, allowed_tools_json,
         allowed_mcp_servers_json, policy_profile_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'permanent', ?, ?, '["helm.*"]', '["github"]', '{"name":"standard","defaults":{},"rules":[]}', ?, ?)`,
      [id, slug, name, `${name} role`, `You are ${name}. Owner notes: ship small.`, JSON.stringify(model), at(created), at(created + 1)],
    );
  role(MAIN_ID, "main", "Main", 0, CUSTOM_MODEL);
  role(ORCH_ID, "orchestrator", "Orchestrator", 1);
  role(BUILDER_ID, "builder", "Builder", 2);
  role(RESEARCHER_ID, "researcher", "Researcher", 3);
  db.run("INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)", [DEFAULT_AGENT_SETTING_KEY, JSON.stringify(MAIN_ID), at(5)]);
  db.run("INSERT INTO settings (key, value_json, updated_at) VALUES ('workspace.dictation', ?, ?)", [JSON.stringify({ enabled: true, agentRoleId: BUILDER_ID }), at(5)]);

  const thread = (id: string, roleId: string, kind: string, title: string, updated: number, taskId: string | null = null) =>
    db.run("INSERT INTO threads (id, role_id, task_id, title, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [id, roleId, taskId, title, kind, at(0), at(updated)]);
  const task = (id: string, key: number, title: string, owner: string | null, assignees: string[], threadId: string) =>
    db.run(`INSERT INTO tasks (id, key_num, title, status, domain, priority, created_by, assigned_role_id, assignee_role_ids_json, thread_id, created_at, updated_at)
            VALUES (?, ?, ?, 'in_progress', 'code', 'normal', 'owner', ?, ?, ?, ?, ?)`,
      [id, key, title, owner, JSON.stringify(assignees), threadId, at(0), at(10)]);
  thread(ids.mainThread, MAIN_ID, "role_main", "Main", 50);
  thread(ids.orchMain, ORCH_ID, "role_main", "Orchestrator", 90);
  thread(ids.builderMain, BUILDER_ID, "role_main", "Builder", 70);
  thread(ids.researcherMain, RESEARCHER_ID, "role_main", "Researcher", 20);
  task(ids.taskA, 440, "Live chat fix", null, [], ids.unownedTaskThread);
  task(ids.taskB, 444, "Legacy role task", BUILDER_ID, [BUILDER_ID, RESEARCHER_ID], ids.builderTaskThread);
  thread(ids.unownedTaskThread, UNASSIGNED, "task_thread", "T-440: Live chat fix", 30, ids.taskA);
  thread(ids.builderTaskThread, BUILDER_ID, "task_thread", "T-444: Legacy role task", 40, ids.taskB);
  thread(ids.builderSide, BUILDER_ID, "side_chat", "Builder scratch", 10);
  for (const [tid, text] of [[ids.builderMain, "builder history"], [ids.orchMain, "orchestrator history"], [ids.unownedTaskThread, "task chat"]] as const) {
    db.run("INSERT INTO thread_messages (id, thread_id, author_type, author_id, content, created_at) VALUES (?, ?, 'user', 'owner', ?, ?)",
      [newId("message"), tid, text, at(1)]);
  }
  db.run(`INSERT INTO agent_runs (id, agent_id, thread_id, task_id, pod_id, status, model, created_at)
          VALUES (?, ?, ?, ?, 'pod_legacy', 'completed', 'claude-sonnet-5-5', ?)`, [ids.run, BUILDER_ID, ids.builderTaskThread, ids.taskB, at(2)]);
  db.run(`INSERT INTO event_routing_rules (id, name, source, match_pattern, target_role_id, action, priority)
          VALUES (?, 'GitHub to builder', 'github', '*', ?, 'create_task', 5)`, [ids.rule, BUILDER_ID]);
  db.run(`INSERT INTO decisions (id, task_id, role_id, requester_type, action_tool, action_digest, risk_class, summary, created_at)
          VALUES (?, ?, ?, 'agent', 'github.merge', 'd1', 'high', 'Merge it?', ?)`, [ids.decision, ids.taskB, BUILDER_ID, at(3)]);
  insertRow(db, "allowances", { id: ids.allowance, role_id: RESEARCHER_ID });
  insertRow(db, "memory_episodes", { id: ids.episode, role_id: BUILDER_ID, content: "builder remembered" });
  insertRow(db, "memory_facts", { id: ids.fact, scope_role_id: RESEARCHER_ID });
  db.run(`INSERT INTO working_memory_blocks (id, scope, scope_id, label, content, updated_by, updated_at) VALUES (?, 'role', ?, 'persona', 'main persona', 'owner', ?)`,
    [ids.blockMain, MAIN_ID, at(4)]);
  db.run(`INSERT INTO working_memory_blocks (id, scope, scope_id, label, content, updated_by, updated_at) VALUES (?, 'role', ?, 'persona', 'builder persona', 'owner', ?)`,
    [ids.blockBuilder, BUILDER_ID, at(6)]);
  // LWW docs as the op log left them: one full doc per replicated row (a later patch re-projects the whole doc).
  const existingTables = new Set(
    (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name),
  );
  for (const [table, pk] of Object.entries(SYNCED_TABLES)) {
    if (!existingTables.has(table)) continue;
    for (const row of db.query(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]) {
      const entityId = table === "settings" ? `setting:${row.key}` : String(row[pk]);
      db.run("INSERT INTO sync_entity_state (entity_id, tbl, doc_json, clocks_json, projected) VALUES (?, ?, ?, '{}', 1)", [entityId, table, JSON.stringify(row)]);
    }
  }
  const file = db.serialize();
  db.close();
  return file;
}

const LEGACY_V13 = buildLegacyV13();

function withLegacyCore(fn: (core: HelmCore, path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "helm-v14-"));
  const path = join(dir, "helm.db");
  try {
    writeFileSync(path, LEGACY_V13);
    const core = HelmCore.open(path);
    try {
      fn(core, path);
    } finally {
      core.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("v14: consolidate a legacy multi-role pod onto the one Helm agent", () => {
  test("only the canonical Helm row remains, carrying the owner's model config and instructions", () => {
    withLegacyCore((core) => {
      expect(core.db.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
      const rows = core.db.all<{ id: string; slug: string; name: string }>("SELECT id, slug, name FROM agent_roles");
      expect(rows).toEqual([{ id: DEFAULT_MAIN_AGENT_ID, slug: "helm", name: "Helm" }]);
      const helm = core.listRoles();
      expect(helm).toHaveLength(1);
      expect(helm[0]?.modelConfig).toMatchObject({ provider: "openai", model: "gpt-6-custom", effort: "low" });
      expect(helm[0]?.podOverrides).toEqual({ pod_x: { model: "gpt-6-mini" } } as never);
      expect(helm[0]?.systemInstructions).toContain("You are Main. Owner notes: ship small.");
      expect(helm[0]?.allowedMcpServers).toEqual(["*"]);
      expect(core.getDefaultRoleId()).toBe(DEFAULT_MAIN_AGENT_ID);
      expect(core.settings.get<string | null>(DEFAULT_AGENT_SETTING_KEY, null)).toBe(DEFAULT_MAIN_AGENT_ID);
    });
  });

  test("exactly one main thread; other legacy main chats survive as side chats with their history", () => {
    withLegacyCore((core) => {
      const threads = core.listThreads({ limit: 100 }).items;
      expect(threads).toHaveLength(7);
      const mains = threads.filter((t) => t.kind === "role_main");
      expect(mains.map((t) => t.id)).toEqual([ids.mainThread]); // the configured default's main chat wins
      for (const id of [ids.orchMain, ids.builderMain, ids.researcherMain]) expect(core.getThread(id)?.kind).toBe("side_chat");
      expect(core.listThreadMessages(ids.builderMain).items.map((m) => m.content)).toEqual(["builder history"]);
      expect(threads.every((t) => t.roleId === DEFAULT_MAIN_AGENT_ID)).toBe(true);
      expect(core.ensureRoleMainThread(DEFAULT_MAIN_AGENT_ID).id).toBe(ids.mainThread);
    });
  });

  test("task threads (unowned and legacy-role) are preserved and point at Helm", () => {
    withLegacyCore((core) => {
      for (const id of [ids.unownedTaskThread, ids.builderTaskThread]) {
        const thread = core.getThread(id);
        expect(thread).toMatchObject({ kind: "task_thread", roleId: DEFAULT_MAIN_AGENT_ID, status: "active" });
      }
      expect(core.getTask(ids.taskB).task).toMatchObject({ ownerRoleId: DEFAULT_MAIN_AGENT_ID, assigneeRoleIds: [DEFAULT_MAIN_AGENT_ID] });
      expect(core.getTask(ids.taskA).task.ownerRoleId).toBeUndefined();
    });
  });

  test("every role reference is rewritten to Helm", () => {
    withLegacyCore((core) => {
      const one = <T>(sql: string) => core.db.get<T>(sql) as T;
      expect(one<{ v: string }>(`SELECT agent_id AS v FROM agent_runs WHERE id = '${ids.run}'`).v).toBe(DEFAULT_MAIN_AGENT_ID);
      expect(one<{ v: string }>(`SELECT target_role_id AS v FROM event_routing_rules WHERE id = '${ids.rule}'`).v).toBe(DEFAULT_MAIN_AGENT_ID);
      expect(one<{ v: string }>(`SELECT role_id AS v FROM decisions WHERE id = '${ids.decision}'`).v).toBe(DEFAULT_MAIN_AGENT_ID);
      expect(one<{ v: string }>(`SELECT role_id AS v FROM allowances WHERE id = '${ids.allowance}'`).v).toBe(DEFAULT_MAIN_AGENT_ID);
      expect(one<{ v: string }>(`SELECT role_id AS v FROM memory_episodes WHERE id = '${ids.episode}'`).v).toBe(DEFAULT_MAIN_AGENT_ID);
      expect(one<{ v: string }>(`SELECT scope_role_id AS v FROM memory_facts WHERE id = '${ids.fact}'`).v).toBe(DEFAULT_MAIN_AGENT_ID);
      const blocks = core.db.all<{ id: string; scope_id: string; label: string }>("SELECT id, scope_id, label FROM working_memory_blocks ORDER BY label");
      expect(blocks).toEqual([
        { id: ids.blockMain, scope_id: DEFAULT_MAIN_AGENT_ID, label: "persona" },
        { id: ids.blockBuilder, scope_id: DEFAULT_MAIN_AGENT_ID, label: "persona (builder)" },
      ]);
      expect(core.settings.get<{ agentRoleId: string }>("workspace.dictation", { agentRoleId: "x" }).agentRoleId).toBe("");
      expect(core.listRuns({}).items.map((r) => r.agentId)).toEqual([DEFAULT_MAIN_AGENT_ID]);
    });
  });

  test("op-log docs match, so a later patch does not re-project legacy values", () => {
    withLegacyCore((core) => {
      core.markThreadRead(ids.builderMain);
      expect(core.getThread(ids.builderMain)).toMatchObject({ kind: "side_chat", roleId: DEFAULT_MAIN_AGENT_ID, title: "Builder" });
      core.markThreadRead(ids.builderTaskThread);
      expect(core.getThread(ids.builderTaskThread)?.roleId).toBe(DEFAULT_MAIN_AGENT_ID);
      expect(core.db.all("SELECT entity_id FROM sync_entity_state WHERE tbl = 'agent_roles'")).toEqual([{ entity_id: DEFAULT_MAIN_AGENT_ID }]);
    });
  });

  test("ops from a not-yet-upgraded pod cannot resurrect legacy roles or legacy role references", () => {
    withLegacyCore((core) => {
      const legacy = new HelmCore();
      try {
        // Forge a legacy pod's chain: a Builder role and a thread owned by it.
        const builder = newId("agent");
        const ops = [
          { entityId: builder, kind: "upsert", payload: { table: "agent_roles", fields: { id: builder, slug: "builder", name: "Builder", description: "", kind: "permanent", default_domain: "code", system_instructions: "x", model_config_json: "{}", allowed_tools_json: "[]", allowed_mcp_servers_json: "[]", policy_profile_json: "{}", auto_archive_side_chats: 1, is_default_pack: 0, created_at: at(100), updated_at: at(100), deleted_at: null } } },
          { entityId: ids.builderSide, kind: "patch", payload: { table: "threads", fields: { role_id: builder, title: "Builder scratch (edited)", updated_at: at(101) } } },
        ];
        let prevHash = GENESIS_HASH;
        const entries = ops.map((op, i) => {
          const e = { seq: i + 1, podId: legacy.podId, hlc: encodeHlc({ wallMs: Date.parse(at(100 + i)), counter: 0, podId: legacy.podId }), opId: newId("op"), ...op, prevHash, hash: "" } as unknown as OpLogEntry;
          e.hash = hashOpEntry(e);
          prevHash = e.hash;
          return e;
        });
        const result = core.applyRemoteOps(entries);
        expect(result.rejected).toEqual([]);
        expect(core.listRoles().map((r) => r.id)).toEqual([DEFAULT_MAIN_AGENT_ID]);
        expect(core.getThread(ids.builderSide)).toMatchObject({ title: "Builder scratch (edited)", roleId: DEFAULT_MAIN_AGENT_ID });
      } finally {
        legacy.close();
      }
    });
  });

  test("a fresh database is untouched, and re-opening a migrated one is a no-op", () => {
    const fresh = new HelmCore();
    expect(fresh.listRoles()).toEqual([]);
    fresh.close();
    const seeded = new HelmCore({ seedDefaults: true });
    expect(seeded.listRoles().map((r) => [r.id, r.slug])).toEqual([[DEFAULT_MAIN_AGENT_ID, "helm"]]);
    seeded.close();

    const dir = mkdtempSync(join(tmpdir(), "helm-v14-"));
    const path = join(dir, "helm.db");
    try {
      writeFileSync(path, LEGACY_V13);
      const first = HelmCore.open(path);
      const snapshot = first.db.all("SELECT id, kind, role_id FROM threads ORDER BY id");
      first.close();
      const again = HelmCore.open(path);
      again.db.migrate();
      expect(again.db.all("SELECT id, kind, role_id FROM threads ORDER BY id")).toEqual(snapshot);
      expect(again.listRoles()).toHaveLength(1);
      again.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
