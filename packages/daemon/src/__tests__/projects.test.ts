import { helmAgentTemplate } from "@helm/protocol";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cleanupDirs, openStream, startDaemon, type TestDaemon } from "./helpers";

const HELM_ROLE = helmAgentTemplate();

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

    await tool("memory_remember", { title: "CI budget (core)", summary: "core caps CI at 10 minutes", text: "Core caps CI at 10 minutes", project: "core" });
    await tool("memory_remember", { title: "CI budget (growth)", summary: "growth has no CI", text: "Growth has no CI budget", project: growth.id });
    await tool("memory_remember", { title: "CI budget", summary: "global CI budget is shared", text: "The global CI budget is shared" });

    const summaries = (r: { matters: { summary: string }[] }) => r.matters.map((m) => m.summary).sort();
    expect(summaries(await tool("memory_search", { query: "ci budget", project: "core" }))).toEqual(["core caps CI at 10 minutes"]);
    // Without a project filter, every Matter is searchable.
    expect(summaries(await tool("memory_search", { query: "ci budget" }))).toEqual(["core caps CI at 10 minutes", "global CI budget is shared", "growth has no CI"]);
    const scoped = await tool("memory_search", { entityType: "project", entityId: growth.id });
    expect(scoped.matters).toMatchObject([{ title: "CI budget (growth)", associations: [`project:${growth.id}`] }]);

    const created = await t.rpc("memory.blocks.create", { label: "Roadmap", projectId: growth.id, content: "Q1 funnels" });
    expect(created).toMatchObject({ created: true, block: { scope: "project", scopeId: growth.id } });
  });

  test("project tools are allowed by role policy (helm.*) and decisions inherit the task's project", async () => {
    const role = t.daemon.core.upsertRole({ role: HELM_ROLE }).role;
    const { projects } = await tool("helm_project_list", {}, role.id);
    const core = projects.find((p: { slug: string }) => p.slug === "core");
    const task = t.daemon.core.createTask({ title: "Merge the CI fix", projectId: core.id });
    const decision = t.daemon.core.requestDecision({
      roleId: role.id, requesterType: "agent", requesterName: "Orchestrator", actionTool: "github.merge_pr", summary: "Merge CI fix", taskId: task.id,
    }).decision;
    expect(decision.projectId).toBe(core.id);
    const { items } = await t.rpc("decisions.list", { projectId: core.id });
    expect(items.map((d: { id: string }) => d.id)).toEqual([decision.id]);
  });
});
