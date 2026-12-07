import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ORCHESTRATOR_ROLE } from "@helm/protocol";
import { cleanupDirs, openStream, startDaemon, type TestDaemon } from "./helpers";

let t: TestDaemon;

beforeAll(async () => {
  t = await startDaemon();
});
afterAll(async () => {
  await t.stop();
  cleanupDirs();
});

/** Call a canonical tool (same surface as /mcp and agents) and unwrap its output. */
async function tool<T = any>(name: string, args: Record<string, unknown> = {}, asRole?: string): Promise<T> {
  const r = await t.rpc("tools.call", { name, arguments: args, ...(asRole ? { asRole } : {}) });
  if (r.status !== "ok") throw new Error(`${name}: ${JSON.stringify(r)}`);
  return r.output as T;
}

describe("projects over the daemon", () => {
  test("projects.* RPCs broadcast project stream events", async () => {
    const s = await openStream(t.url);
    s.send({ kind: "subscribe", topics: ["project"] });
    expect((await t.rpc("projects.list")).projects).toEqual([]);

    const { project } = await t.rpc("projects.create", { name: "Support" });
    expect((await s.waitEvent("project.created", (e) => e.project.id === project.id)).project.slug).toBe("support");
    await t.rpc("projects.update", { id: project.id, name: "Customer Support" });
    expect((await s.waitEvent("project.updated", (e) => e.project.name === "Customer Support")).project.id).toBe(project.id);
    await t.rpc("projects.archive", { id: project.id });
    expect((await s.waitEvent("project.archived")).project.archivedAt).toBeDefined();
    expect((await t.rpc("projects.list")).projects).toEqual([]);
    expect((await t.rpc("projects.list", { includeArchived: true })).projects).toHaveLength(1);
    s.close();
  });

  test("agent tools create projects, scope tasks and memory, and still read across projects", async () => {
    const { project: core } = await tool("helm_project_create", { name: "Core" });
    const { project: growth } = await tool("helm_project_create", { name: "Growth" });
    expect((await tool("helm_project_list")).projects.map((p: { slug: string }) => p.slug)).toEqual(["core", "growth"]);

    const { task } = await tool("helm_task_create", { title: "Speed up CI", project: "core" });
    expect(task.projectId).toBe(core.id);
    const { task: global } = await tool("helm_task_create", { title: "Pay invoices" });
    expect(global.projectId).toBeUndefined();
    expect((await tool("helm_task_list", { project: "core" })).tasks.map((x: { id: string }) => x.id)).toEqual([task.id]);
    expect((await tool("helm_task_list", { project: "global" })).tasks.map((x: { id: string }) => x.id)).toContain(global.id);
    const moved = await tool("helm_task_update", { task: task.key, patch: { project: "growth" } });
    expect(moved.task.projectId).toBe(growth.id);
    const back = await tool("helm_task_update", { task: task.key, patch: { project: null } });
    expect(back.task.projectId).toBeUndefined();

    await tool("helm_memory_fact_upsert", { entity: "ci budget", predicate: "limit", object: "core caps CI at 10 minutes", project: "core" });
    await tool("helm_memory_fact_upsert", { entity: "ci budget", predicate: "limit", object: "growth has no CI", project: growth.id });
    await tool("helm_memory_fact_upsert", { entity: "ci budget", predicate: "limit", object: "global CI budget is shared" });

    const objects = (r: { hits: { fact: { object: string } }[] }) => r.hits.map((h) => h.fact.object).sort();
    expect(objects(await tool("helm_memory_search", { query: "ci budget", project: "core" }))).toEqual([
      "core caps CI at 10 minutes", "global CI budget is shared",
    ]);
    // Tools are never walled off: no project (or includeAllProjects) reads every project + Global.
    const all = ["core caps CI at 10 minutes", "global CI budget is shared", "growth has no CI"];
    expect(objects(await tool("helm_memory_search", { query: "ci budget" }))).toEqual(all);
    expect(objects(await tool("helm_memory_search", { query: "ci budget", project: "core", includeAllProjects: true }))).toEqual(all);

    await tool("helm_memory_block_write", { scope: "project", scopeId: "core", label: "Brief", content: "Core owns CI." });
    const blocks = await tool("helm_memory_blocks", { project: "core", includeGlobal: false });
    expect(blocks.blocks).toMatchObject([{ scope: "project", scopeId: core.id, label: "Brief", content: "Core owns CI." }]);
    const created = await t.rpc("memory.blocks.create", { label: "Roadmap", projectId: growth.id, content: "Q1 funnels" });
    expect(created).toMatchObject({ created: true, block: { scope: "project", scopeId: growth.id } });
  });

  test("project tools are allowed by role policy (helm.*) and decisions inherit the task's project", async () => {
    const role = t.daemon.core.upsertRole({ role: ORCHESTRATOR_ROLE }).role;
    const { projects } = await tool("helm_project_list", {}, role.id);
    const core = projects.find((p: { slug: string }) => p.slug === "core");
    const task = t.daemon.core.createTask({ title: "Merge the CI fix", projectId: core.id });
    const decision = t.daemon.core.requestDecision({
      roleId: role.id, requesterType: "agent", requesterName: "Orchestrator", actionTool: "github.merge_pr", summary: "Merge CI fix", taskId: task.id,
    }).decision;
    expect(decision.projectId).toBe(core.id);
    const { items } = await t.rpc("decisions.list", { projectId: core.id });
    expect(items.map((d: { id: string }) => d.id)).toEqual([decision.id]);
    expect((await tool("helm_decision_list", { project: "core" })).items.map((d: { id: string }) => d.id)).toEqual([decision.id]);
  });
});
