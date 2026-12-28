import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isCanonicalProjectThread, newId, projectThreadId, type HelmStreamEvent, type ProjectId } from "@helm/protocol";
import { HelmCore } from "../core";
import { createRpcHandlers, dispatchRpc } from "../rpc";
import { LATEST_SCHEMA_VERSION, MIGRATIONS } from "../db/schema";
import { replicatedSnapshot, seedDecision, syncPair } from "./helpers";

const cores: HelmCore[] = [];
const dirs: string[] = [];
const core = (opts: ConstructorParameters<typeof HelmCore>[0] = {}) => {
  const c = new HelmCore(opts);
  cores.push(c);
  return c;
};
afterEach(() => {
  for (const c of cores.splice(0)) {
    try { c.close(); } catch { /* already closed */ }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const columns = (db: Database, table: string) =>
  (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name).sort();

/**
 * Take a database file back to v1 as far as the migrations need: drop the columns and tables that would
 * collide with them and reset user_version. Some later tables stay, so this is not a pristine v1 file.
 */
function downgradeToV1(path: string): void {
  const db = new Database(path);
  db.exec("PRAGMA synchronous = OFF"); // a throwaway fixture: do not wait for the disk after every statement
  db.exec(`
    DROP VIEW IF EXISTS v_tasks; DROP VIEW IF EXISTS v_current_facts; DROP VIEW IF EXISTS v_episodes;
    DROP VIEW IF EXISTS v_decisions; DROP VIEW IF EXISTS v_projects;
    DROP INDEX IF EXISTS idx_tasks_project; DROP INDEX IF EXISTS idx_decisions_project;
    DROP INDEX IF EXISTS idx_memory_facts_project; DROP INDEX IF EXISTS idx_memory_episodes_project;
    DROP INDEX IF EXISTS idx_threads_project;
    ALTER TABLE threads DROP COLUMN project_id;
    ALTER TABLE threads DROP COLUMN handoff_json;
    ALTER TABLE tasks DROP COLUMN origin_json;
    ALTER TABLE event_routing_rules DROP COLUMN project_id;
    ALTER TABLE tasks DROP COLUMN project_id;
    ALTER TABLE decisions DROP COLUMN project_id;
    ALTER TABLE memory_facts DROP COLUMN scope_project_id;
    ALTER TABLE memory_episodes DROP COLUMN project_id;
    ALTER TABLE task_messages DROP COLUMN tool_calls_json;
    ALTER TABLE task_messages DROP COLUMN pod_id;
    ALTER TABLE thread_messages DROP COLUMN pod_id;
    DROP TABLE IF EXISTS projects;
    DROP TABLE IF EXISTS allowance_uses;
    DROP TABLE IF EXISTS local_connector_status;
    DROP TABLE IF EXISTS automation_runs;
    DROP TABLE IF EXISTS automation_kv;
    DROP TABLE IF EXISTS issue_reports;
    DROP TABLE IF EXISTS t3_mcp_watches;
    DROP TABLE IF EXISTS thread_links;
    DROP TABLE IF EXISTS thread_link_watch_state;
  `);
  db.exec(MIGRATIONS[0]!.sql); // recreates the v1 views (everything else is IF NOT EXISTS)
  db.exec("PRAGMA user_version = 1");
  // Sanity: these tables have their v1 columns again.
  const pristine = new Database(":memory:");
  pristine.exec(MIGRATIONS[0]!.sql);
  for (const table of ["tasks", "event_routing_rules", "decisions", "memory_facts", "memory_episodes", "working_memory_blocks"]) {
    expect(columns(db, table)).toEqual(columns(pristine, table));
  }
  expect(db.query("SELECT name FROM sqlite_master WHERE name = 'projects'").get()).toBeNull();
  pristine.close();
  db.close();
}

describe("migration v1 → latest", () => {
  test("a populated v1 database migrates in place, keeping every row Global", async () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-projects-"));
    dirs.push(dir);
    const path = join(dir, "helm.sqlite");

    const v1 = new HelmCore({ path });
    const task = v1.createTask({ title: "Imported checkout bug", description: "legacy row", domain: "ops" });
    v1.postTaskMessage(task.id, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "checkout flakes on staging" });
    v1.memory.recordEpisode({ content: "checkout flakes on staging", taskId: task.id });
    v1.memory.upsertFact({ entity: "acme", predicate: "plan", object: "enterprise" });
    v1.memory.ensureWorkingBlock({ scope: "global", scopeId: "global", label: "Conventions", content: "Small PRs" });
    seedDecision(v1, { roleId: newId("agent"), actionTool: "github.merge_pr", summary: "Merge", taskId: task.id });
    const podId = v1.podId;
    const opsBefore = v1.oplog.count();
    v1.close();
    downgradeToV1(path);

    const migrated = core({ path });
    expect(migrated.db.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(columns(migrated.db.raw, "v_tasks")).toContain("origin_json");
    expect(migrated.podId).toBe(podId);
    // Legacy memory → Matters: the fact entity and the non-guide block (matter + event + link each).
    expect(migrated.oplog.count()).toBe(opsBefore + 6);
    expect(migrated.oplog.verifyChain().ok).toBe(true);
    expect(migrated.matters.list().items.map((m) => m.title).sort()).toEqual(["Conventions", "acme"]);

    // Rows preserved, all Global; zero projects auto-seeded.
    expect(migrated.listProjects({ includeArchived: true })).toEqual([]);
    const kept = migrated.getTask(task.id).task;
    expect(kept).toMatchObject({ title: "Imported checkout bug", domain: "ops" });
    expect(kept.projectId).toBeUndefined();
    expect(migrated.listTaskMessages(task.id)[0]?.podId).toBe(podId);
    expect(kept.origin).toBeUndefined();
    expect(migrated.listDecisions().items[0]?.projectId).toBeUndefined();
    expect(migrated.memory.getCurrentFacts()[0]).toMatchObject({ entity: "acme", object: "enterprise" });
    expect(migrated.memory.getCurrentFacts()[0]?.scopeProjectId).toBeUndefined();
    expect(migrated.memory.listWorkingBlocks().blocks.map((b) => b.label)).toEqual(["Conventions"]);

    // FTS triggers and views still work on old and new rows.
    const old = await migrated.memory.searchEpisodes("checkout");
    expect(old.map((h) => h.episode.content)).toContain("checkout flakes on staging");
    const p = migrated.createProject({ name: "Core" });
    migrated.updateTask(task.id, { projectId: p.id });
    migrated.memory.recordEpisode({ content: "checkout fixed in core", taskId: task.id });
    const scoped = await migrated.memory.searchEpisodes("checkout", { projectId: p.id, includeGlobal: false });
    expect(scoped.map((h) => h.episode.content)).toEqual(["checkout fixed in core"]);
    const rows = migrated.memory.queryReadOnlySql("SELECT key, project_id FROM v_tasks").rows;
    expect(rows).toEqual([{ key: kept.key, project_id: p.id }]);
    expect(migrated.memory.queryReadOnlySql("SELECT name FROM v_projects").rows).toEqual([{ name: "Core" }]);

    // Re-opening is idempotent.
    migrated.close();
    const again = core({ path });
    expect(again.db.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(again.getTask(task.id).task.projectId).toBe(p.id);
  });
});

describe("ProjectRepository", () => {
  test("fresh pods start with zero projects", () => {
    expect(core().listProjects({ includeArchived: true })).toEqual([]);
    expect(core({ seedDefaults: true }).listProjects({ includeArchived: true })).toEqual([]);
  });

  test("create, slug generation, update, archive and restore", () => {
    const c = core();
    const events: HelmStreamEvent[] = [];
    c.subscribe((e) => events.push(e));

    const growth = c.createProject({ name: "Growth", description: "Funnels" });
    expect(growth).toMatchObject({ slug: "growth", name: "Growth", description: "Funnels" });
    expect(growth.color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(c.createProject({ name: "Growth" }).slug).toBe("growth-2");
    expect(() => c.createProject({ name: "Other", slug: "growth" })).toThrow(/slug already in use/);
    const client = c.createProject({ name: "Client: ACME", color: "#eb5757", slug: "acme" });
    expect(client).toMatchObject({ slug: "acme", color: "#eb5757" });
    expect(c.getProject("acme")?.id).toBe(client.id);

    const renamed = c.updateProject({ id: growth.id, name: "Growth & Marketing", color: "#4cb782" });
    expect(renamed).toMatchObject({ name: "Growth & Marketing", slug: "growth", color: "#4cb782" });
    expect(() => c.updateProject({ id: growth.id, slug: "acme" })).toThrow(/slug already in use/);

    const archived = c.archiveProject(client.id);
    expect(archived.archivedAt).toBeDefined();
    expect(c.listProjects().map((p) => p.id)).not.toContain(client.id);
    expect(c.listProjects({ includeArchived: true }).map((p) => p.id)).toContain(client.id);
    expect(c.archiveProject(client.id, false).archivedAt).toBeUndefined();

    expect(events.map((e) => e.type)).toEqual([
      "project.created", "project.created", "project.created", "project.updated", "project.archived", "project.updated",
    ]);
    expect(() => c.archiveProject(newId("project"))).toThrow(/project not found/);
  });

  test("projects.* RPCs round-trip through dispatchRpc", async () => {
    const c = core();
    const handlers = createRpcHandlers(c);
    const created = await dispatchRpc(handlers, { id: "1", method: "projects.create", params: { name: "Support" } });
    expect(created.ok).toBe(true);
    const project = (created as { result: { project: { id: ProjectId } } }).result.project;
    const listed = await dispatchRpc(handlers, { id: "2", method: "projects.list" });
    expect((listed as { result: { projects: unknown[] } }).result.projects).toHaveLength(1);
    const archived = await dispatchRpc(handlers, { id: "3", method: "projects.archive", params: { id: project.id } });
    expect((archived as { result: { project: { archivedAt?: string } } }).result.project.archivedAt).toBeDefined();
    const bad = await dispatchRpc(handlers, { id: "4", method: "projects.update", params: { id: project.id, color: "red" } });
    expect(bad.ok).toBe(false);
  });
});

describe("project-scoped work", () => {
  test("tasks default to Global, can be assigned, moved and filtered", () => {
    const c = core();
    const core1 = c.createProject({ name: "Core" });
    const ops = c.createProject({ name: "Ops" });
    const global = c.createTask({ title: "Global task" });
    const scoped = c.createTask({ title: "Core task", projectId: core1.id });
    expect(global.projectId).toBeUndefined();
    expect(scoped.projectId).toBe(core1.id);
    expect(() => c.createTask({ title: "Ghost", projectId: newId("project") })).toThrow(/project not found/);

    expect(c.listTasks().items).toHaveLength(2);
    expect(c.listTasks({ projectId: core1.id }).items.map((t) => t.id)).toEqual([scoped.id]);
    expect(c.listTasks({ projectId: null }).items.map((t) => t.id)).toEqual([global.id]);

    const moved = c.updateTask(scoped.key, { projectId: ops.id });
    expect(moved.projectId).toBe(ops.id);
    expect(c.getTask(moved.id).breadcrumbs.at(-1)?.label).toBe("Project Core → Ops");
    const back = c.updateTask(scoped.id, { projectId: null });
    expect(back.projectId).toBeUndefined();
    expect(c.getTask(back.id).breadcrumbs.at(-1)?.label).toBe("Project Ops → Global");
  });

  test("decisions filter by their project and by their task's project", () => {
    const c = core();
    const p = c.createProject({ name: "Core" });
    const other = c.createProject({ name: "Support" });
    const task = c.createTask({ title: "Merge PR", projectId: p.id });
    const role = newId("agent");
    const base = { roleId: role, summary: "Approve" };
    const inherited = seedDecision(c, { ...base, actionTool: "github.merge_pr", taskId: task.id });
    const explicit = seedDecision(c, { ...base, actionTool: "slack.post", projectId: other.id });
    const global = seedDecision(c, { ...base, actionTool: "email.send" });
    expect(c.listDecisions({ projectId: p.id }).items.map((d) => d.id)).toEqual([inherited.id]);
    expect(c.listDecisions({ projectId: other.id }).items.map((d) => d.id)).toEqual([explicit.id]);
    expect(c.listDecisions({ projectId: null }).items.map((d) => d.id)).toEqual([global.id]);
    expect(c.listDecisions().items).toHaveLength(3);

    // A Global decision on a task that later joins a project follows the task.
    const later = c.createTask({ title: "Later" });
    const linked = seedDecision(c, { ...base, actionTool: "github.deploy", taskId: later.id });
    c.updateTask(later.id, { projectId: other.id });
    expect(c.listDecisions({ projectId: other.id }).items.map((d) => d.id).sort()).toEqual([explicit.id, linked.id].sort());
    expect(c.listDecisions({ projectId: null }).items.map((d) => d.id)).toEqual([global.id]);
  });
});

describe("project-scoped memory", () => {
  function seeded() {
    const c = core();
    const a = c.createProject({ name: "Alpha" });
    const b = c.createProject({ name: "Beta" });
    c.memory.upsertFact({ entity: "deploy policy", predicate: "rule", object: "deploy on tuesdays globally" });
    c.memory.upsertFact({ entity: "deploy policy", predicate: "rule", object: "alpha deploys continuously", scopeProjectId: a.id });
    c.memory.upsertFact({ entity: "deploy policy", predicate: "rule", object: "beta deploys monthly", scopeProjectId: b.id });
    return { c, a, b };
  }
  const objects = (hits: { fact: { object: string } }[]) => hits.map((h) => h.fact.object).sort();

  test("facts are Global by default and project facts never supersede Global ones", () => {
    const { c, a } = seeded();
    const current = c.memory.getCurrentFacts({ entity: "deploy policy" });
    expect(current).toHaveLength(3);
    expect(current.filter((f) => !f.scopeProjectId)).toHaveLength(1);
    // Superseding within a project stays within that project.
    const r = c.memory.upsertFact({ entity: "deploy policy", predicate: "rule", object: "alpha deploys hourly", scopeProjectId: a.id });
    expect(r.superseded?.object).toBe("alpha deploys continuously");
    expect(objects(c.memory.getCurrentFacts({ entity: "deploy policy" }).map((fact) => ({ fact })))).toEqual([
      "alpha deploys hourly", "beta deploys monthly", "deploy on tuesdays globally",
    ]);
  });

  test("search: project + Global by default, project-only, and cross-project for tools", async () => {
    const { c, a } = seeded();
    const q = "deploy policy";
    expect(objects((await c.memory.searchMemory({ query: q, projectId: a.id })).hits)).toEqual([
      "alpha deploys continuously", "deploy on tuesdays globally",
    ]);
    expect(objects((await c.memory.searchMemory({ query: q, projectId: a.id, includeGlobal: false })).hits)).toEqual(["alpha deploys continuously"]);
    const everything = ["alpha deploys continuously", "beta deploys monthly", "deploy on tuesdays globally"];
    expect(objects((await c.memory.searchMemory({ query: q })).hits)).toEqual(everything);
    expect(objects((await c.memory.searchMemory({ query: q, projectId: a.id, includeAllProjects: true })).hits)).toEqual(everything);

    // Same contract over RPC (defaults applied by the protocol schema).
    const handlers = createRpcHandlers(c);
    const res = await dispatchRpc(handlers, { id: "s", method: "memory.search", params: { query: q, projectId: a.id } });
    expect(objects((res as { result: { hits: { fact: { object: string } }[] } }).result.hits)).toEqual([
      "alpha deploys continuously", "deploy on tuesdays globally",
    ]);
  });

  test("episodes inherit the task's project", async () => {
    const { c, a } = seeded();
    const task = c.createTask({ title: "Alpha launch", projectId: a.id });
    c.memory.recordEpisode({ content: "launch checklist ready", taskId: task.id });
    c.memory.recordEpisode({ content: "launch retro for everyone" });
    const [episode] = c.memory.getTimeline({ taskId: task.id });
    expect(episode?.projectId).toBe(a.id);
    const scoped = await c.memory.searchEpisodes("launch", { projectId: a.id, includeGlobal: false });
    expect(scoped.map((h) => h.episode.content)).toEqual(["launch checklist ready"]);
    const withGlobal = await c.memory.searchEpisodes("launch", { projectId: a.id });
    expect(withGlobal.map((h) => h.episode.content).sort()).toEqual(["launch checklist ready", "launch retro for everyone"]);
  });

  test("working blocks: create Global or project blocks, scoped listing, context pinning", () => {
    const { c, a, b } = seeded();
    const global = c.memory.createWorkingBlock({ label: "Conventions", content: "Small PRs" });
    const alpha = c.memory.createWorkingBlock({ label: "Brief", content: "Alpha brief", projectId: a.id });
    c.memory.createWorkingBlock({ label: "Brief", content: "Beta brief", projectId: b.id });
    c.memory.ensureWorkingBlock({ scope: "role", scopeId: "agt_x", label: "Persona" });
    expect(global.block.scope).toBe("global");
    expect(alpha.block).toMatchObject({ scope: "project", scopeId: a.id, label: "Brief" });
    expect(c.memory.createWorkingBlock({ label: "Brief", projectId: a.id })).toMatchObject({ created: false, block: { id: alpha.block.id } });
    expect(() => c.memory.createWorkingBlock({ label: "X", projectId: newId("project") })).toThrow(/project not found/);

    const labels = (blocks: { label: string; content: string; scope: string }[]) => blocks.map((x) => `${x.scope}:${x.label}:${x.content}`).sort();
    expect(c.memory.listWorkingBlocks().blocks).toHaveLength(4);
    expect(labels(c.memory.listWorkingBlocks({ projectId: a.id }).blocks)).toEqual([
      "global:Conventions:Small PRs", "project:Brief:Alpha brief", "role:Persona:",
    ]);
    expect(labels(c.memory.listWorkingBlocks({ projectId: a.id, includeGlobal: false }).blocks)).toEqual(["project:Brief:Alpha brief"]);
    expect(c.memory.listWorkingBlocks({ projectId: a.id, includeAllProjects: true }).blocks).toHaveLength(4);

    const task = c.createTask({ title: "Alpha work", projectId: a.id });
    expect(labels(c.memory.getContextBlocks({ taskId: task.id }))).toEqual(["global:Conventions:Small PRs", "project:Brief:Alpha brief"]);
    expect(labels(c.memory.getContextBlocks({}))).toEqual(["global:Conventions:Small PRs"]);
  });
});

describe("replication", () => {
  test("projects and project assignments converge across two pods", () => {
    const a = core();
    const b = core();
    const seenOnB: HelmStreamEvent[] = [];
    b.subscribe((e) => seenOnB.push(e));

    const p = a.createProject({ name: "Core", color: "#7c8cff" });
    const task = a.createTask({ title: "Replicated task", projectId: p.id });
    a.memory.upsertFact({ entity: "core", predicate: "owner", object: "sam", scopeProjectId: p.id });
    a.memory.createWorkingBlock({ label: "Brief", content: "Core brief", projectId: p.id });
    syncPair(a, b);

    expect(b.listProjects()).toEqual(a.listProjects());
    expect(b.getTask(task.id).task.projectId).toBe(p.id);
    expect(b.memory.getCurrentFacts({ projectId: p.id, includeGlobal: false })[0]?.object).toBe("sam");
    expect(b.memory.listWorkingBlocks({ projectId: p.id, includeGlobal: false }).blocks[0]?.content).toBe("Core brief");
    expect(seenOnB.filter((e) => e.type.startsWith("project.")).map((e) => e.type)).toEqual(["project.created"]);

    // Edits on B flow back; concurrent field edits resolve by HLC (last writer wins).
    b.updateProject({ id: p.id, name: "Core Platform" });
    b.updateTask(task.id, { projectId: null });
    const support = b.createProject({ name: "Support" });
    a.archiveProject(p.id);
    syncPair(a, b);
    for (const pod of [a, b]) {
      const synced = pod.getProject(p.id)!;
      expect(synced.name).toBe("Core Platform");
      expect(synced.archivedAt).toBeDefined();
      expect(pod.getTask(task.id).task.projectId).toBeUndefined();
      expect(pod.listProjects().map((x) => x.id)).toEqual([support.id]);
    }
    expect(replicatedSnapshot(a)).toEqual(replicatedSnapshot(b));
    expect(seenOnB.some((e) => e.type === "project.archived")).toBe(true);
  });
});

describe("project context chats, matters associations & task label/PR search", () => {
  test("ensureProjectThread creates deterministic canonical chat, unarchives, guards linkTask & bulk archive, and syncs title + memoryRev", async () => {
    const c = core({ seedDefaults: true });
    const events: HelmStreamEvent[] = [];
    c.subscribe((e) => events.push(e));
    const handlers = createRpcHandlers(c);

    const project = c.createProject({ name: "Core", description: "Initial scope" });
    const res = await dispatchRpc(handlers, { id: "1", method: "projects.thread", params: { projectId: project.id } });
    expect(res.ok).toBe(true);
    const thread = (res as { result: { thread: ReturnType<HelmCore["ensureProjectThread"]> } }).result.thread;
    expect(thread.id).toBe(projectThreadId(project.id));
    expect(thread.kind).toBe("side_chat");
    expect(thread.projectId).toBe(project.id);
    expect(thread.title).toBe("Core");
    expect(isCanonicalProjectThread(thread)).toBe(true);
    expect(events.some((e) => e.type === "thread.created" && e.thread.id === thread.id)).toBe(true);

    // Idempotent second call does not emit thread.created again.
    events.length = 0;
    expect(c.ensureProjectThread(project.id).id).toBe(thread.id);
    expect(events).toEqual([]);

    // Guard linkTask against canonical project threads.
    const task = c.createTask({ title: "Track work", projectId: project.id });
    expect(() => c.linkThreadToTask(thread.id, task.id)).toThrow(/canonical chat/);

    // Guard bulk archive against canonical project threads, while allowing ordinary project side chats.
    const side = c.createThread({ title: "Scratch", projectId: project.id });
    expect(c.listThreads({ projectId: project.id }).items.map((t) => t.id).sort()).toEqual([side.id, thread.id].sort());
    const archived = c.bulkUpdateThreads([thread.id, side.id], "archive");
    expect(archived.map((t) => t.id)).toEqual([side.id]);
    expect(c.getThread(thread.id)?.status).toBe("active");

    // If explicitly archived, ensureProjectThread restores it and emits thread.updated.
    c.archiveThread(thread.id);
    expect(c.getThread(thread.id)?.status).toBe("archived");
    events.length = 0;
    const restored = c.ensureProjectThread(project.id);
    expect(restored.status).toBe("active");
    expect(events.some((e) => e.type === "thread.updated" && e.thread.id === thread.id)).toBe(true);

    // Branch inherits projectId, and search returns projectId.
    const msg = c.replyToThread(thread.id, { authorType: "owner", authorId: "owner", content: "Discuss billing migration" });
    const forked = c.branchThread(thread.id, msg.id);
    expect(forked.projectId).toBe(project.id);
    expect(isCanonicalProjectThread(forked)).toBe(false);
    const hits = c.searchThreads({ query: "billing migration" }).items;
    expect(hits.find((h) => h.threadId === thread.id)?.projectId).toBe(project.id);

    // updateProject bumps memoryRev on name/description changes and retitles canonical project thread.
    const revBefore = c.memory.memoryRev;
    c.updateProject({ id: project.id, color: "#4cb782" });
    expect(c.memory.memoryRev).toBe(revBefore);
    c.updateProject({ id: project.id, description: "Updated scope" });
    expect(c.memory.memoryRev).toBeGreaterThan(revBefore);
    const revAfterDesc = c.memory.memoryRev;
    events.length = 0;
    c.updateProject({ id: project.id, name: "Core Platform" });
    expect(c.memory.memoryRev).toBeGreaterThan(revAfterDesc);
    expect(c.getThread(thread.id)?.title).toBe("Core Platform");
    expect(events.some((e) => e.type === "thread.updated" && e.thread.id === thread.id && e.thread.title === "Core Platform")).toBe(true);
  });

  test("offline pods opening the same project chat converge on one canonical thread and bump memoryRev on remote project edits", () => {
    const a = core({ seedDefaults: true });
    const b = core({ seedDefaults: true });
    const p = a.createProject({ name: "Payments", description: "v1" });
    syncPair(a, b);

    const ta = a.ensureProjectThread(p.id);
    const tb = b.ensureProjectThread(p.id);
    expect(ta.id).toBe(tb.id);
    a.replyToThread(ta.id, { authorType: "owner", authorId: "owner", content: "from A" });
    b.replyToThread(tb.id, { authorType: "owner", authorId: "owner", content: "from B" });
    syncPair(a, b);

    expect(a.listThreadMessages(ta.id).items.map((m) => m.content).sort()).toEqual(["from A", "from B"]);
    expect(b.listThreadMessages(tb.id).items.map((m) => m.content).sort()).toEqual(["from A", "from B"]);

    const revBefore = b.memory.memoryRev;
    a.updateProject({ id: p.id, description: "v2" });
    syncPair(a, b);
    expect(b.memory.memoryRev).toBeGreaterThan(revBefore);
    expect(replicatedSnapshot(a)).toEqual(replicatedSnapshot(b));
  });

  test("memory.matters.update adds and removes entity associations with optimistic locking and ownership check", async () => {
    const c = core();
    const handlers = createRpcHandlers(c);
    const p1 = c.createProject({ name: "Alpha" });
    const p2 = c.createProject({ name: "Beta" });

    const created = await dispatchRpc(handlers, {
      id: "1",
      method: "memory.matters.create",
      params: { title: "Stripe webhook secret", summary: "Rotated monthly", associations: [{ entityType: "project", entityId: p1.id }] },
    });
    expect(created.ok).toBe(true);
    const m0 = (created as { result: { matter: ReturnType<HelmCore["matters"]["require"]> } }).result.matter;
    expect(m0.associations).toHaveLength(1);
    const p1EdgeId = m0.associations[0]!.id;

    // Add p2 and remove p1 in one atomic update.
    const updated = await dispatchRpc(handlers, {
      id: "2",
      method: "memory.matters.update",
      params: {
        id: m0.id,
        expectedLockVersion: m0.lockVersion,
        addAssociations: [{ entityType: "project", entityId: p2.id }],
        removeAssociationIds: [p1EdgeId],
      },
    });
    expect(updated.ok).toBe(true);
    const m1 = (updated as { result: { matter: ReturnType<HelmCore["matters"]["require"]> } }).result.matter;
    expect(m1.lockVersion).toBe(m0.lockVersion + 1);
    expect(m1.associations.map((a) => `${a.entityType}:${a.entityId}`)).toEqual([`project:${p2.id}`]);

    // Stale lockVersion fails with conflict.
    const stale = await dispatchRpc(handlers, {
      id: "3",
      method: "memory.matters.update",
      params: { id: m0.id, expectedLockVersion: m0.lockVersion, addAssociations: [{ entityType: "project", entityId: p1.id }] },
    });
    expect(stale).toMatchObject({ ok: false, error: { code: "conflict" } });

    // Cannot remove another matter's association.
    const other = c.matters.create({
      title: "Other",
      evidence: { sourceKind: "user_ui", sourceKey: "owner", body: "other" },
      associations: [{ entityType: "project", entityId: p1.id, origin: "explicit" }],
    });
    const wrongOwner = await dispatchRpc(handlers, {
      id: "4",
      method: "memory.matters.update",
      params: { id: m1.id, expectedLockVersion: m1.lockVersion, removeAssociationIds: [other.associations[0]!.id] },
    });
    expect(wrongOwner).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  test("tasks.list({ query }) and tasks.search match labels and PR metadata", () => {
    const c = core();
    const task = c.createTask({ title: "Fix checkout", labels: ["billing", "p0-urgent"] });
    c.updateTask(task.id, {
      pr: {
        repo: "acme/payments",
        number: 5307,
        url: "https://github.com/acme/payments/pull/5307",
        headSha: "abcdef1234",
        ciStatus: "passed",
        codexClean: true,
        hasUxChanges: false,
        screenshotsAttached: false,
        deployStatus: "none",
      },
    });
    const unrelated = c.createTask({ title: "Docs cleanup", labels: ["docs"] });

    expect(c.listTasks({ query: "5307" }).items.map((t) => t.id)).toEqual([task.id]);
    expect(c.listTasks({ query: "acme/payments" }).items.map((t) => t.id)).toEqual([task.id]);
    expect(c.listTasks({ query: "p0-urgent" }).items.map((t) => t.id)).toEqual([task.id]);
    expect(c.searchTasks("5307").map((t) => t.id)).toEqual([task.id]);
    expect(c.searchTasks("billing").map((t) => t.id)).toEqual([task.id]);
    expect(c.listTasks({ query: "docs" }).items.map((t) => t.id)).toEqual([unrelated.id]);
  });
});
