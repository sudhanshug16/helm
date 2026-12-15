import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { T3_CODE_SETTING_KEY } from "@helm/protocol";
import { BUILDER_ROLE, ORCHESTRATOR_ROLE } from "@helm/protocol/role-fixtures";
import type { ToolContext } from "../agents/tool-registry";
import { discoverLocalT3Projects, type T3CodeCommandRunner } from "../integrations/t3-code";
import { cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";

const names = ["status", "thread_list", "thread_show", "thread_start", "thread_send"].map((name) => `helm_t3_${name}`);
const owner: ToolContext = { requester: { type: "owner", id: "owner", name: "Owner" } };
const threadId = "thread:t3-demo";
const link = "https://app.t3.codes/threads/demo";
const prompt = "Read the repo.\nThen run the tests.\n$(this is plain text)";
const baseArgs = ["--base-dir", "/T3 data"];
const json = (value: unknown, exitCode = 0) => ({ exitCode, stdout: JSON.stringify(value), stderr: "" });

describe("optional T3 Code integration", () => {
  let t: TestDaemon;
  let calls: { binary: string; argv: string[]; stdin?: string; timeoutMs: number }[];
  let waitExit: number;
  let listExit: number;
  let showMessage: string;
  const runner: T3CodeCommandRunner = async (binary, argv, { stdin, timeoutMs }) => {
    calls.push({ binary, argv, stdin, timeoutMs });
    if (argv[0] === "--version") return { exitCode: 0, stdout: "t3 v0.1.16-nightly.20261208.5905\n", stderr: "" };
    if (argv[0] === "status") return json({
      service: { supported: true, installed: true, installedVersion: "0.1.16" },
      connect: { enabled: true }, lan: { enabled: false },
    });
    if (argv[1] === "list") return listExit
      ? { exitCode: listExit, stdout: "", stderr: "Project not found" }
      : json(Array.from({ length: 55 }, (_, index) => ({ threadId: `t3-${index}`, title: "Demo", createdAt: "today", unexpected: "omit" })));
    if (argv[1] === "show") return json({ thread: { threadId, link }, messages: [{ role: "assistant", text: showMessage }], error: null });
    if (argv[1] === "start" || argv[1] === "send") {
      if (!argv.includes("--wait")) return json({ threadId, link });
      if (waitExit === 1) return { exitCode: 1, stdout: '{"error":"provider failed"}', stderr: "Run failed" };
      return json({ threadId, status: waitExit === 2 ? "waiting" : "completed" }, waitExit);
    }
    throw new Error(`Unexpected argv: ${JSON.stringify(argv)}`);
  };

  beforeEach(async () => {
    calls = [];
    waitExit = 0;
    listExit = 0;
    showMessage = "Done.";
    t = await startDaemon({ t3CodeRunner: runner, env: { ...process.env, T3CODE_HOME: "/tmp/helm-nonexistent-t3-home" } });
  });

  afterEach(async () => {
    await t.stop();
    cleanupDirs();
  });

  function roles() {
    const { core } = t.daemon;
    return [
      core.upsertRole({ role: ORCHESTRATOR_ROLE }).role,
      core.upsertRole({ role: BUILDER_ROLE }).role,
      core.getRole(core.getDefaultRoleId()!)!,
    ];
  }

  test("disabled by default across agent and owner tool surfaces, prompts, and diagnostics", async () => {
    const { t3Code, tools, core } = t.daemon;
    expect(t3Code.getConfig().enabled).toBe(false);
    for (const role of roles()) {
      expect(tools.forRole(role).some((tool) => names.includes(tool.name))).toBe(false);
      const thread = core.createThread({ roleId: role.id });
      expect(t3Code.promptSection(role, thread)).toBeUndefined();
      for (const name of names) {
        expect(await tools.invoke(name, {}, { ...owner, roleId: role.id })).toMatchObject({
          status: "error", error: expect.stringContaining("T3 Code is disabled"),
        });
      }
    }
    expect((await t.rpc("tools.list")).tools.map((tool: { name: string }) => tool.name)).not.toContain("helm_t3_status");
    expect((await t.rpc("system.diagnostics")).issues).not.toContainEqual(expect.objectContaining({ target: "T3 Code" }));
    expect(calls).toHaveLength(0);
  });

  test("runtime and MCP expose the integration only after opt-in", async () => {
    const { t3Code, core } = t.daemon;
    const role = core.getRole(core.getDefaultRoleId()!)!;
    for (const enabled of [false, true]) {
      if (enabled) t3Code.setConfig({ enabled, defaultProject: "test-project" });
      const res = await fetch(`${t.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-helm-role": role.slug },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(res.status).toBe(200);
      const { result } = await res.json() as { result: { tools: { name: string }[] } };
      expect(result.tools.filter((tool) => names.includes(tool.name))).toHaveLength(enabled ? 5 : 0);

      const thread = core.createThread({ roleId: role.id });
      const index = t.llm.requests.length;
      await t.rpc("run.dispatch", { threadId: thread.id, content: "Check the repo." });
      const request = await until(() => t.llm.requests[index]);
      expect(request.system.includes("## T3 Code delegation")).toBe(enabled);
      expect(request.system.includes("test-project")).toBe(enabled);
      expect(request.tools?.filter((tool) => names.includes(tool.name))).toHaveLength(enabled ? 5 : 0);
    }
  });

  test("RPCs persist configuration, cache probes, and test unsaved settings", async () => {
    const binaryPath = process.execPath;
    const config = { enabled: true, binaryPath, baseDir: "/T3 data", defaultProject: "saved" };
    const saved = await t.rpc("integrations.t3_code.set", { config });
    expect(saved.config).toMatchObject(config);
    expect(saved.detection).toEqual({
      available: true, binaryPath, cliVersion: "0.1.16-nightly.20261208.5905",
      serviceSupported: true, serviceInstalled: true, serviceVersion: "0.1.16", connectEnabled: true, lanEnabled: false,
    });
    expect(calls.map((call) => call.argv)).toEqual([["--version"], ["status", ...baseArgs, "--json"]]);
    expect(await t.rpc("integrations.t3_code.get")).toEqual(saved);
    expect(calls).toHaveLength(2);
    expect(t.daemon.core.settings.get(T3_CODE_SETTING_KEY, null)).toEqual(saved.config);

    expect(await t.rpc("integrations.t3_code.test", { config: { baseDir: "/preview" }, project: "sample" }))
      .toMatchObject({ ok: true, sampleThreadCount: 55 });
    expect(calls.at(-1)?.argv).toEqual(["thread", "list", "--base-dir", "/preview", "--project", "sample", "--json"]);
    expect(await t.rpc("integrations.t3_code.test", { config: { defaultProject: null } }))
      .toEqual({ ok: true, detection: saved.detection });
    listExit = 1;
    expect(await t.rpc("integrations.t3_code.test")).toMatchObject({ ok: false, error: expect.stringContaining("Project not found") });
    expect(await t.rpc("integrations.t3_code.get")).toEqual(saved);

    t.daemon.t3Code.setConfig({ baseDir: "/changed" });
    await t.rpc("integrations.t3_code.get");
    expect(calls.at(-1)?.argv).toEqual(["status", "--base-dir", "/changed", "--json"]);
    await t.rpc("integrations.t3_code.get", { refresh: true });
    expect(calls.slice(-2).map((call) => call.argv)).toEqual([["--version"], ["status", "--base-dir", "/changed", "--json"]]);
  });

  test("resolves project precedence and adds delegation guidance when enabled", () => {
    const { core, t3Code, tools } = t.daemon;
    const [role] = roles();
    const project = core.createProject({ name: "Helm", slug: "helm" });
    const task = core.createTask({ title: "Run CI", projectId: project.id, origin: { source: "github", channelOrRepo: "Org/Helm" } });
    const ctx = { ...owner, taskId: task.id };
    const thread = core.createThread({ roleId: role!.id, taskId: task.id, kind: "task_thread" });
    t3Code.setConfig({
      enabled: true, defaultProject: "fallback",
      projectMappings: { [project.id]: "mapped-id", HELM: "mapped-slug", "org/helm": "mapped-repo" },
      defaultWorktree: "origin/main", defaultProvider: "codex", defaultModel: "gpt-6", delegationGuidance: "Run CI before handing back.",
    });
    expect(tools.forRole(role!).filter((tool) => names.includes(tool.name)).map((tool) => tool.name).sort()).toEqual([...names].sort());
    // Role globs no longer hide tools; the T3 tools appear whenever the integration is enabled.
    const restricted = { ...role!, allowedTools: ["helm.t3.thread.list"] };
    expect(tools.forRole(restricted).filter((tool) => names.includes(tool.name)).map((tool) => tool.name).sort()).toEqual([...names].sort());
    expect(t3Code.resolveProject("explicit", ctx)).toBe("explicit");
    expect(t3Code.resolveProject(undefined, ctx)).toBe("mapped-id");
    for (const text of ["## T3 Code delegation", "helm_t3_thread_start", "wait: true", "wait: false", "mapped-id", "origin/main", "codex", "gpt-6", "Run CI before handing back."]) {
      expect(t3Code.promptSection(role!, thread)).toContain(text);
    }
    t3Code.setConfig({ projectMappings: { HELM: "mapped-slug", "org/helm": "mapped-repo" } });
    expect(t3Code.resolveProject(undefined, ctx)).toBe("mapped-slug");
    t3Code.setConfig({ projectMappings: { "org/helm": "mapped-repo", "Org/Helm": "exact-repo" } });
    expect(t3Code.resolveProject(undefined, ctx)).toBe("exact-repo");
    t3Code.setConfig({ projectMappings: { "org/helm": "mapped-repo" } });
    expect(t3Code.resolveProject(undefined, ctx)).toBe("mapped-repo");
    t3Code.setConfig({ projectMappings: {} });
    expect(t3Code.resolveProject(undefined, ctx)).toBe("fallback");
    t3Code.setConfig({ defaultProject: null });
    expect(() => t3Code.resolveProject(undefined, ctx)).toThrow("Pass project or configure a default project");
  });

  test("invokes all five tools with documented argv and stdin, including paused and failed runs", async () => {
    const { core, t3Code, tools } = t.daemon;
    const task = core.createTask({ title: "Run CI" });
    const ctx = { ...owner, taskId: task.id };
    const call = (name: string, input = {}) => tools.invoke(`helm_t3_${name}`, input, ctx);
    t3Code.setConfig({
      enabled: true, binaryPath: process.execPath, baseDir: "/T3 data", defaultProject: "demo",
      defaultWorktree: "origin/main", defaultProvider: "codex", defaultModel: "gpt-6", waitByDefault: true, waitTimeoutMs: 60_000,
    });
    const start = { message: prompt, title: "Run CI", generateTitle: true, branch: "ci-fix", options: { reasoningEffort: "high", fast: true } };
    waitExit = 2;
    expect(await call("thread_start", start)).toMatchObject({ status: "ok", output: { threadId, link, status: "waiting_input" } });
    expect(calls[0]).toEqual({
      binary: process.execPath, stdin: prompt, timeoutMs: 60_000,
      argv: ["thread", "start", ...baseArgs, "--title", "Run CI", "--generate-title", "--provider", "codex", "--model", "gpt-6",
        "--option", "reasoningEffort=high", "--option", "fast=true", "--worktree", "origin/main", "--branch", "ci-fix", "--wait", "--json", "demo", "-"],
    });
    expect(calls[1]?.argv).toEqual(["thread", "show", ...baseArgs, "--messages", "0", "--json", threadId]);
    expect(core.getTask(task.id).breadcrumbs).toContainEqual(expect.objectContaining({
      kind: "note", actorId: "owner", payload: { integration: "t3_code", threadId, link, project: "demo", status: "waiting_input" },
    }));

    expect(await call("thread_send", { threadId, message: prompt })).toMatchObject({ status: "ok", output: { status: "waiting_input" } });
    expect(calls[2]).toMatchObject({ argv: ["thread", "send", ...baseArgs, "--wait", "--json", threadId, "-"], stdin: prompt });
    waitExit = 0;
    expect(await call("thread_send", { threadId, message: prompt })).toMatchObject({ status: "ok", output: { status: "completed", link } });
    expect(await call("thread_send", { threadId, message: prompt, wait: false })).toMatchObject({ status: "ok", output: { status: "queued", link } });
    expect(calls.at(-1)?.argv).toEqual(["thread", "send", ...baseArgs, "--json", threadId, "-"]);
    waitExit = 1;
    for (const [name, input] of [["thread_start", start], ["thread_send", { threadId, message: prompt }]] as const) {
      expect(await call(name, input)).toMatchObject({
        status: "error", error: expect.stringMatching(/exited with code 1: Run failed\n.*provider failed/),
      });
    }
    expect(await call("thread_show", { threadId, messages: 4 })).toMatchObject({ status: "ok", output: { messages: [{ text: showMessage }] } });
    expect(calls.at(-1)?.argv).toEqual(["thread", "show", ...baseArgs, "--messages", "4", "--json", threadId]);
    showMessage = "x".repeat(55_000);
    expect(await call("thread_show", { threadId })).toMatchObject({ status: "ok", output: { truncated: true } });
    const listing = await call("thread_list", { limit: 2, project: "/repo path" });
    expect(listing).toEqual({ status: "ok", output: [
      { threadId: "t3-0", title: "Demo", createdAt: "today" }, { threadId: "t3-1", title: "Demo", createdAt: "today" },
    ] });
    expect(calls.at(-1)?.argv).toEqual(["thread", "list", ...baseArgs, "--project", "/repo path", "--json"]);
    expect(await t3Code.listThreads({})).toHaveLength(20);
    expect(await t3Code.listThreads({ limit: 50 })).toHaveLength(50);
    expect(await call("status")).toMatchObject({ status: "ok", output: { available: true } });
    expect(calls.at(-1)?.argv).toEqual(["status", ...baseArgs, "--json"]);
  });

  test("diagnostics only warns when the integration is enabled and the CLI is unavailable", async () => {
    const binaryPath = "/nonexistent/helm-test/t3";
    t.daemon.t3Code.setConfig({ binaryPath });
    const t3Issues = async () => (await t.rpc("system.diagnostics")).issues.filter((issue: { target: string }) => issue.target === "T3 Code");
    expect(await t3Issues()).toEqual([]);
    expect(await t.rpc("integrations.t3_code.test")).toMatchObject({ ok: false, detection: { available: false } });
    t.daemon.t3Code.setConfig({ enabled: true });
    expect(await t3Issues()).toEqual([expect.objectContaining({ kind: "connector_unavailable", cause: expect.stringContaining(binaryPath) })]);
    t.daemon.t3Code.setConfig({ binaryPath: process.execPath });
    expect(await t3Issues()).toEqual([]);
    t.daemon.t3Code.setConfig({ enabled: false, binaryPath });
    expect(await t3Issues()).toEqual([]);
  });

  test("auto-discovers local T3 Code projects from statev2.sqlite and injects them into prompts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-t3-projects-"));
    try {
      mkdirSync(join(dir, "userdata"), { recursive: true });
      const db = new Database(join(dir, "userdata", "statev2.sqlite"));
      db.run("CREATE TABLE projection_projects (project_id TEXT, title TEXT, workspace_root TEXT, deleted_at TEXT)");
      db.run("INSERT INTO projection_projects VALUES ('p1', 'noscrubs', '/srv/noscrubs', NULL)");
      db.run("INSERT INTO projection_projects VALUES ('p2', 'No project', '/tmp/scratch', NULL)");
      db.run("INSERT INTO projection_projects VALUES ('p3', 'deleted', '/srv/old', '2026-01-01')");
      db.close();

      const { t3Code, core } = t.daemon;
      t3Code.setConfig({ enabled: true, binaryPath: process.execPath, baseDir: dir });
      const detected = await t3Code.detect(true);
      expect(detected.projects).toEqual([{ id: "p1", title: "noscrubs", workspaceRoot: "/srv/noscrubs" }]);
      expect(discoverLocalT3Projects(t3Code.getConfig(), process.env)).toEqual([{ id: "p1", title: "noscrubs", workspaceRoot: "/srv/noscrubs" }]);
      expect(t3Code.resolveProject("noscrubs")).toBe("/srv/noscrubs");
      expect(t3Code.resolveProject(undefined)).toBe("/srv/noscrubs");

      const role = core.getRole(core.getDefaultRoleId()!)!;
      const thread = core.ensureRoleMainThread(role.id);
      expect(t3Code.promptSection(role, thread)).toContain("Available T3 Code projects on this pod: noscrubs (/srv/noscrubs)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
