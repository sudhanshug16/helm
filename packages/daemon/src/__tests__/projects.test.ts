import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DEFAULT_MAIN_AGENT_ID, projectThreadId } from "@helm/protocol";
import { shouldAutoTitle } from "../agents/chat-titler";
import { cleanupDirs, openStream, startDaemon, type TestDaemon } from "./helpers";

let t: TestDaemon;

beforeAll(async () => {
  t = await startDaemon();
});
afterAll(async () => {
  await t.stop();
  cleanupDirs();
});

const OWNER = { type: "owner" as const, id: "owner", name: "Owner" };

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

  test("project context chats load volatile project description + project Matters without changing stable prompt", async () => {
    const { core, runtime } = t.daemon;
    const role = core.getRole(core.getDefaultRoleId()!)!;
    const { project } = await t.rpc("projects.create", {
      name: "Payments",
      description: "Stripe checkout, invoicing, and ledger reconciliation.",
    });
    const { thread } = await t.rpc("projects.thread", { projectId: project.id });
    expect(thread.id).toBe(projectThreadId(project.id));
    expect(thread.projectId).toBe(project.id);

    // Create an older project-tagged Matter and 22 newer global Matters so the project Matter falls outside global top 20.
    const base = Date.parse("2026-06-01T00:00:00.000Z");
    const projectMatter = core.matters.create({
      title: "Stripe webhook secret rotation",
      summary: "Rotate webhook keys quarterly",
      evidence: { sourceKind: "user_ui", body: "Rotate every quarter", occurredAt: new Date(base).toISOString() },
      associations: [{ entityType: "project", entityId: project.id, state: "confirmed", origin: "explicit" }],
    });
    const recentProjectMatter = core.matters.create({
      title: "Payout cadence",
      summary: "Daily payouts at 09:00 UTC",
      evidence: { sourceKind: "user_ui", body: "Payouts run daily", occurredAt: new Date(base + 50 * 60_000).toISOString() },
      associations: [{ entityType: "project", entityId: project.id, state: "confirmed", origin: "explicit" }],
    });
    for (let i = 1; i <= 22; i++) {
      core.matters.create({
        title: `Global filler ${i}`,
        summary: `filler ${i}`,
        evidence: { sourceKind: "user_ui", body: `body ${i}`, occurredAt: new Date(base + i * 60_000).toISOString() },
      });
    }

    const before = runtime.systemPrompt(role, thread);
    expect(before.stable).toContain(`Working project: ${project.id}`);
    expect(before.stable).toContain("Project Context Chat");
    expect(before.stable).not.toContain("Stripe checkout, invoicing");
    expect(before.stable).not.toContain("Payments");

    expect(before.volatile).toContain(`## Active Project: Payments (${project.slug})`);
    expect(before.volatile).toContain("Stripe checkout, invoicing, and ledger reconciliation.");
    expect(before.volatile).toContain(`- [${projectMatter.id}] Stripe webhook secret rotation: Rotate webhook keys quarterly`);
    expect(before.volatile).toContain(`- [${recentProjectMatter.id}] Payout cadence: Daily payouts at 09:00 UTC`);

    // Deduplicated out of global <helm-memory>: recentProjectMatter appears only once in the whole volatile prompt.
    expect(before.volatile.split(recentProjectMatter.id)).toHaveLength(2);
    expect(before.volatile.split(projectMatter.id)).toHaveLength(2);

    // Editing project name/description updates volatile while keeping stable byte-for-byte identical.
    await t.rpc("projects.update", {
      id: project.id,
      name: "Payments & Billing",
      description: "Updated billing architecture and tax compliance.",
    });
    const refreshedThread = core.getThread(thread.id)!;
    const after = runtime.systemPrompt(role, refreshedThread);
    expect(after.stable).toBe(before.stable);
    expect(after.volatile).toContain(`## Active Project: Payments & Billing (${project.slug})`);
    expect(after.volatile).toContain("Updated billing architecture and tax compliance.");
    expect(after.volatile).not.toContain("Stripe checkout, invoicing");

    // Task threads belonging to a project also resolve project context.
    const projTask = core.createTask({ title: "Reconcile invoices", projectId: project.id });
    const taskThread = core.ensureTaskDispatchThread(projTask.id);
    const taskPrompt = runtime.systemPrompt(role, taskThread);
    expect(taskPrompt.stable).toContain(`Working project: ${project.id}`);
    expect(taskPrompt.volatile).toContain(`## Active Project: Payments & Billing (${project.slug})`);
  });

  test("project chat tools inherit projectId without hijacking the canonical project thread, and ChatTitler skips project chats", async () => {
    const { core, tools } = t.daemon;
    const { project } = await t.rpc("projects.create", { name: "Infra" });
    const { thread } = await t.rpc("projects.thread", { projectId: project.id });
    const ctx = { requester: OWNER, roleId: DEFAULT_MAIN_AGENT_ID as never, threadId: thread.id };

    // helm_task_create inherits projectId and NEVER links/hijacks the project chat (even with linkCurrentThread: true).
    const t1 = await tools.invoke("helm_task_create", { title: "Upgrade Postgres", linkCurrentThread: true }, ctx);
    expect(t1.status).toBe("ok");
    const task1 = (t1 as { status: "ok"; output: any }).output.task;
    expect(task1.projectId).toBe(project.id);
    expect(task1.threadId).toBeUndefined();
    expect(core.getThread(thread.id)!.taskId).toBeUndefined();

    // Explicit `project: "global"` overrides project chat inheritance.
    const t2 = await tools.invoke("helm_task_create", { title: "Global errand", project: "global" }, ctx);
    expect(t2.status).toBe("ok");
    expect((t2 as { status: "ok"; output: any }).output.task.projectId).toBeUndefined();

    // memory_remember auto-tags memories to the project chat's project.
    const mem = await tools.invoke(
      "memory_remember",
      { title: "DB failover", summary: "Use Patroni in us-east", text: "Failover uses Patroni in us-east" },
      ctx,
    );
    expect(mem.status).toBe("ok");
    const matterId = (mem as { status: "ok"; output: any }).output.matter.id;
    const detail = core.matters.require(matterId);
    expect(detail.associations).toEqual(
      expect.arrayContaining([expect.objectContaining({ entityType: "project", entityId: project.id, state: "confirmed" })]),
    );

    // helm_handoff inherits parent.projectId when project is omitted.
    const activeRun = core.startRun({ agentId: DEFAULT_MAIN_AGENT_ID, threadId: thread.id, targetPodId: core.podId });
    core.updateRunStatus(activeRun.id, "running");
    const handoff = await tools.invoke(
      "helm_handoff",
      { title: "Audit cluster", brief: "Check replica lag" },
      { ...ctx, runId: activeRun.id },
    );
    expect(handoff.status).toBe("ok");
    const childId = (handoff as { status: "ok"; output: any }).output.threadId;
    expect(core.getThread(childId)?.handoff?.projectId).toBe(project.id);
    core.cancelRun(activeRun.id);
    for (const run of core.listActiveRuns().filter((r) => r.threadId === childId)) {
      await t.daemon.runtime.waitForRun(run.id);
    }

    // ChatTitler never auto-titles project chats even if the title looks like a placeholder.
    expect(shouldAutoTitle({ ...thread, title: "New chat" }, "Plan our cluster migration")).toBe(false);
    expect(shouldAutoTitle(thread, "Plan our cluster migration")).toBe(false);
  });

  test("MemoryWriter auto-tags Matters extracted from a project context chat with project:<id>", async () => {
    const { core, memoryWriter, runtime } = t.daemon;
    const { project } = await t.rpc("projects.create", { name: "Mobile App" });
    const { thread } = await t.rpc("projects.thread", { projectId: project.id });
    core.replyToThread(thread.id, {
      authorType: "owner",
      authorId: "owner",
      authorName: "Owner",
      content: "We decided to target iOS 18 minimum for the Mobile App.",
    });

    const origComplete = runtime.complete.bind(runtime);
    (runtime as any).complete = async () => ({
      text: "",
      json: {
        decision: "remember",
        reason: "Project decision",
        operations: [
          {
            action: "create",
            title: "Minimum iOS version",
            summary: "Mobile App targets iOS 18 minimum",
            items: [1],
            justification: "Owner decided to target iOS 18 minimum for Mobile App.",
            associations: [],
            links: [],
          },
        ],
      },
      runId: "run_stub",
      threadId: thread.id,
      backend: "cloud",
      harness: "mock",
      model: "mock",
    });
    try {
      const outcome = await memoryWriter.flushThread(thread.id);
      expect(outcome.status).toBe("applied");
    } finally {
      (runtime as any).complete = origComplete;
    }

    const projMatters = core.matters.list({ entityType: "project", entityId: project.id }).items;
    expect(projMatters.some((m) => m.title === "Minimum iOS version")).toBe(true);
  });
});
