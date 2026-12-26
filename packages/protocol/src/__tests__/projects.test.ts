import { describe, expect, test } from "bun:test";
import {
  DecisionRequest,
  defaultProjectColor,
  HelmStreamEvent,
  isCanonicalProjectThread,
  isIdOf,
  MemoryEpisode,
  MemoryFact,
  MemorySearchInput,
  newId,
  parseRpcParams,
  Project,
  PROJECT_COLORS,
  ProjectCreateInput,
  ProjectId,
  projectThreadId,
  ProjectUpdateInput,
  slugifyProjectName,
  streamTopicOf,
  Task,
  TaskCreateInput,
  TaskUpdateInput,
  Thread,
  ThreadSearchHit,
} from "../index";

const now = "2026-12-08T10:00:00.000Z";

describe("projects", () => {
  test("ids use the prj prefix", () => {
    const id = newId("project");
    expect(id.startsWith("prj_")).toBe(true);
    expect(ProjectId.safeParse(id).success).toBe(true);
    expect(isIdOf("project", id)).toBe(true);
    expect(ProjectId.safeParse(newId("task")).success).toBe(false);
  });

  test("project schema, create and update inputs", () => {
    const p = Project.parse({ id: newId("project"), slug: "core", name: "Core", color: "#7c8cff", createdAt: now, updatedAt: now });
    expect(p.description).toBe("");
    expect(p.archivedAt).toBeUndefined();
    expect(Project.safeParse({ ...p, slug: "Not A Slug" }).success).toBe(false);
    expect(Project.safeParse({ ...p, color: "blue" }).success).toBe(false);

    expect(ProjectCreateInput.parse({ name: "  Support  " }).name).toBe("Support");
    expect(ProjectCreateInput.safeParse({ name: "" }).success).toBe(false);
    expect(ProjectUpdateInput.safeParse({ id: p.id }).success).toBe(false);
    expect(ProjectUpdateInput.parse({ id: p.id, name: "Core platform" }).name).toBe("Core platform");
  });

  test("slugify and default colors are deterministic", () => {
    expect(slugifyProjectName("Client: ACME Corp!")).toBe("client-acme-corp");
    expect(slugifyProjectName("Café Növa")).toBe("cafe-nova");
    expect(slugifyProjectName("!!!")).toBe("project");
    expect(slugifyProjectName("x".repeat(80))).toHaveLength(48);
    expect(defaultProjectColor("Growth")).toBe(defaultProjectColor("Growth"));
    expect(PROJECT_COLORS).toContain(defaultProjectColor("BizOps") as (typeof PROJECT_COLORS)[number]);
  });
});

describe("project-scoped entities", () => {
  test("tasks are Global by default and keep the legacy domain default", () => {
    const input = TaskCreateInput.parse({ title: "Ship it" });
    expect(input.projectId).toBeUndefined();
    expect(input.domain).toBe("engineering");
    const projectId = newId("project");
    expect(TaskCreateInput.parse({ title: "Scoped", projectId }).projectId).toBe(projectId);
    // `null` on update moves a task back to Global.
    expect(TaskUpdateInput.parse({ projectId: null }).projectId).toBeNull();
    expect(TaskUpdateInput.parse({ projectId }).projectId).toBe(projectId);
    expect(TaskUpdateInput.safeParse({ projectId: "core" }).success).toBe(false);

    const task = Task.parse({
      id: newId("task"), key: "T-1", title: "t", status: "backlog", domain: "ops", priority: "normal", createdBy: "owner", createdAt: now, updatedAt: now,
    });
    expect(task.projectId).toBeUndefined();
  });

  test("decisions, facts, episodes and blocks accept a project", () => {
    const projectId = newId("project");
    const decision = DecisionRequest.parse({
      id: newId("decision"), projectId, roleId: newId("agent"), requesterType: "agent", requesterName: "b", actionTool: "github.merge_pr",
      actionTarget: "acme/api#1", actionDigest: "abcdef0123", riskClass: "code_merge", summary: "Merge", createdAt: now,
    });
    expect(decision.projectId).toBe(projectId);

    const fact = MemoryFact.parse({
      id: newId("memory"), entity: "acme", predicate: "tier", object: "gold", factType: "entity", confidence: 1, validFrom: now, ingestedAt: now,
      scopeProjectId: projectId,
    });
    expect(fact.scopeProjectId).toBe(projectId);

    expect(MemoryEpisode.parse({ id: newId("memory"), kind: "note", actor: "", content: "x", occurredAt: now, createdAt: now }).projectId).toBeUndefined();
  });

  test("memory search defaults: Global included, not all projects", () => {
    const parsed = MemorySearchInput.parse({ query: "acme" });
    expect(parsed).toMatchObject({ includeGlobal: true, includeAllProjects: false, limit: 20 });
    expect(parsed.projectId).toBeUndefined();
  });
});

describe("projects rpc & stream", () => {
  test("projects.* methods are registered with schemas", () => {
    expect(parseRpcParams("projects.list", undefined)).toEqual({ includeArchived: false });
    const id = newId("project");
    expect(parseRpcParams("projects.archive", { id })).toEqual({ id, archived: true });
    expect(() => parseRpcParams("projects.create", { name: "" })).toThrow();
  });

  test("list methods take optional project filters", () => {
    const projectId = newId("project");
    expect(parseRpcParams("tasks.list", { projectId }).projectId).toBe(projectId);
    expect(parseRpcParams("tasks.list", { projectId: null }).projectId).toBeNull();
    expect(parseRpcParams("decisions.list", { projectId }).projectId).toBe(projectId);
    expect(parseRpcParams("memory.search", { query: "q", projectId, includeAllProjects: true })).toMatchObject({ projectId, includeAllProjects: true });
    expect(parseRpcParams("memory.blocks.list", { projectId, includeGlobal: false })).toMatchObject({ projectId, includeGlobal: false });
    expect(parseRpcParams("memory.blocks.create", { label: "Brief" })).toEqual({ label: "Brief", content: "" });
  });

  test("project stream events", () => {
    const project = Project.parse({ id: newId("project"), slug: "growth", name: "Growth", color: "#4cb782", createdAt: now, updatedAt: now });
    for (const type of ["project.created", "project.updated", "project.archived"] as const) {
      const event = HelmStreamEvent.parse({ type, project });
      expect(streamTopicOf(event)).toBe("project");
    }
  });

  test("canonical project thread id, predicate, thread schemas, and RPCs", () => {
    const projectId = newId("project");
    const canonicalId = projectThreadId(projectId);
    expect(canonicalId).toBe(`thr_${projectId.slice("prj_".length)}`);
    expect(isCanonicalProjectThread({ id: canonicalId, projectId })).toBe(true);
    expect(isCanonicalProjectThread({ id: newId("thread"), projectId })).toBe(false);
    expect(isCanonicalProjectThread({ id: canonicalId, projectId: null })).toBe(false);
    expect(isCanonicalProjectThread({ id: canonicalId, projectId: "not_a_project" })).toBe(false);

    const thread = Thread.parse({
      id: canonicalId,
      roleId: newId("agent"),
      projectId,
      title: "Core",
      kind: "side_chat",
      createdAt: now,
      updatedAt: now,
    });
    expect(thread.projectId).toBe(projectId);

    const hit = ThreadSearchHit.parse({
      threadId: canonicalId,
      title: "Core",
      kind: "side_chat",
      projectId,
      updatedAt: now,
    });
    expect(hit.projectId).toBe(projectId);

    expect(parseRpcParams("projects.thread", { projectId })).toEqual({ projectId });
    expect(parseRpcParams("threads.list", { projectId }).projectId).toBe(projectId);
    expect(parseRpcParams("threads.create", { title: "Subchat", projectId })).toMatchObject({ projectId, kind: "side_chat" });

    const edgeId = newId("matterEdge");
    const matterId = newId("matter");
    expect(
      parseRpcParams("memory.matters.update", {
        id: matterId,
        expectedLockVersion: 1,
        addAssociations: [{ entityType: "project", entityId: projectId }],
        removeAssociationIds: [edgeId],
      }),
    ).toMatchObject({
      id: matterId,
      expectedLockVersion: 1,
      addAssociations: [{ entityType: "project", entityId: projectId, state: "confirmed" }],
      removeAssociationIds: [edgeId],
    });
  });
});
