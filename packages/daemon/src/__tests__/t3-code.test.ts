import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { T3_CODE_SETTING_KEY } from "@helm/protocol";
import { parseT3Environments, parseT3Projects } from "../integrations/t3-code";
import type { McpCallResult } from "../tools/mcp-client";
import { cleanupDirs, startDaemon, type TestDaemon } from "./helpers";

const text = (value: unknown): McpCallResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

const PROJECTS = {
  projects: [
    { id: "p-app", title: "app", workspaceRoot: "/repos/app", deletedAt: null },
    { id: "p-web", title: "web", workspaceRoot: "/repos/web" },
    { id: "p-old", title: "old", workspaceRoot: "/repos/old", deletedAt: "2026-01-01T00:00:00Z" },
  ],
  nextCursor: 2,
};
const LINKS = {
  environmentId: "env-self",
  links: [{ environmentId: "env-mbp", label: "sudhanshu-mbp", status: "expired", access: "full-access" }],
};

describe("first-party T3 Code (MCP-only) integration", () => {
  let t: TestDaemon;
  let calls: { server: string; tool: string }[];
  let offline: boolean;

  beforeEach(async () => {
    calls = [];
    offline = false;
    t = await startDaemon();
    (t.daemon.mcpClients as unknown as { callTool: (s: string, tool: string) => Promise<McpCallResult> }).callTool = async (server, tool) => {
      calls.push({ server, tool });
      if (offline) throw new Error("connect ECONNREFUSED 100.75.158.99:3773");
      if (tool === "t3_project_list") return text(PROJECTS);
      if (tool === "t3_environment_links") return text(LINKS);
      throw new Error(`unexpected tool ${tool}`);
    };
  });

  afterEach(async () => {
    await t.stop();
    cleanupDirs();
  });

  test("registers zero helm_t3_* tools; no local CLI surface remains", () => {
    const names = t.daemon.tools.list().map((tool) => tool.name);
    expect(names.filter((name) => name.startsWith("helm_t3_"))).toEqual([]);
    expect(names.some((name) => name.includes("t3"))).toBe(false);
  });

  test("legacy CLI-era settings rows (binaryPath, baseDir, wait*) load cleanly", async () => {
    t.daemon.core.settings.set(T3_CODE_SETTING_KEY, {
      enabled: true, binaryPath: "/opt/t3/bin/t3", baseDir: "/T3 data", waitByDefault: true, waitTimeoutMs: 90_000, defaultProject: "/repos/app",
    });
    expect(t.daemon.t3Code.getConfig()).toEqual({ enabled: true, defaultProject: "/repos/app", projectMappings: {} });
    const got = await t.rpc("integrations.t3_code.get");
    expect(got.config).toEqual({ enabled: true, defaultProject: "/repos/app", projectMappings: {} });
    expect(got.status.connected).toBe(false);
    expect(got.status.error).toContain("No T3 Code MCP server is connected");
  });

  test("status discovers projects and linked machines over MCP from an auto-detected server", async () => {
    await t.rpc("mcp.servers.register", { id: "t3code_jalebi", name: "T3 Code", transport: "http", url: "https://user:pw@t3.test/mcp?x=1" });
    const { config, status } = await t.rpc("integrations.t3_code.get", { refresh: true });
    expect(config.enabled).toBe(false);
    expect(status).toEqual({
      connected: true, serverName: "t3code_jalebi", serverUrl: "https://t3.test/mcp",
      detectedServers: [{ id: "t3code_jalebi", name: "T3 Code", url: "https://user:pw@t3.test/mcp?x=1", transport: "http", enabled: true }],
      projects: [{ id: "p-app", title: "app", workspaceRoot: "/repos/app" }, { id: "p-web", title: "web", workspaceRoot: "/repos/web" }],
      environments: [{ id: "env-mbp", name: "sudhanshu-mbp", status: "expired" }],
    });
    expect(calls.map((c) => c.tool).sort()).toEqual(["t3_environment_links", "t3_project_list"]);
    // Cached until refresh.
    await t.rpc("integrations.t3_code.get");
    expect(calls).toHaveLength(2);
  });

  test("offline / auth errors surface gracefully instead of throwing", async () => {
    await t.rpc("mcp.servers.register", { id: "t3code", transport: "http", url: "https://t3.test/mcp" });
    t.daemon.t3Code.setConfig({ enabled: true });
    offline = true;
    const { status } = await t.rpc("integrations.t3_code.get", { refresh: true });
    expect(status).toMatchObject({ connected: false, serverName: "t3code", projects: [], environments: [] });
    expect(status.error).toContain("ECONNREFUSED");
    const issues = (await t.rpc("system.diagnostics")).issues.filter((i: { target: string }) => i.target === "T3 Code");
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toContain("t3code");
  });

  test("a configured server that isn't registered is reported, not crashed on", async () => {
    t.daemon.t3Code.setConfig({ enabled: true, mcpServerName: "t3code_gone" });
    const { status } = await t.rpc("integrations.t3_code.get", { refresh: true });
    expect(status.connected).toBe(false);
    expect(status.error).toContain("'t3code_gone' is not registered");
  });

  test("inline connect registers an HTTP MCP server with a stored bearer token and enables T3 Code", async () => {
    const out = await t.rpc("integrations.t3_code.connect", { serverName: "t3code_jalebi", url: "https://t3.test/mcp", bearerToken: "Bearer sekret-123" });
    expect(out.config).toEqual({ enabled: true, mcpServerName: "t3code_jalebi", projectMappings: {} });
    expect(out.server).toMatchObject({ id: "t3code_jalebi", name: "T3 Code", transport: "http", url: "https://t3.test/mcp", enabled: true });
    expect(out.server.headers.Authorization).toBe("Bearer ${secret:mcp_t3code_jalebi_token}");
    expect(JSON.stringify(out)).not.toContain("sekret-123");
    expect(t.daemon.secrets.resolveRef("secret:mcp_t3code_jalebi_token")).toBe("sekret-123");
    expect(t.daemon.mcpClients.get("t3code_jalebi")?.url).toBe("https://t3.test/mcp");
    expect(out.status).toMatchObject({ connected: true, serverName: "t3code_jalebi" });
    expect(out.status.projects).toHaveLength(2);
  });

  test("connect adopts an already-registered server by name, and rejects unknown names without a URL", async () => {
    await t.rpc("mcp.servers.register", { id: "t3code_jalebi", transport: "http", url: "https://t3.test/mcp", enabled: false });
    const out = await t.rpc("integrations.t3_code.connect", { serverName: "t3code_jalebi" });
    expect(out.config).toMatchObject({ enabled: true, mcpServerName: "t3code_jalebi" });
    expect(t.daemon.mcpClients.get("t3code_jalebi")?.enabled).toBe(true);
    const bad = await t.rpcRaw("integrations.t3_code.connect", { serverName: "nope" });
    expect(JSON.stringify(bad.body)).toContain("No MCP server 'nope' is registered");
  });

  test("the configured server is preferred over other detected T3 servers", async () => {
    await t.rpc("mcp.servers.register", { id: "t3code", transport: "http", url: "https://a.test/mcp" });
    await t.rpc("mcp.servers.register", { id: "t3code_jalebi", transport: "http", url: "https://b.test/mcp" });
    t.daemon.t3Code.setConfig({ enabled: true, mcpServerName: "t3code_jalebi" });
    const { status } = await t.rpc("integrations.t3_code.get", { refresh: true });
    expect(status.serverName).toBe("t3code_jalebi");
    expect(status.detectedServers.map((s: { id: string }) => s.id)).toEqual(["t3code_jalebi", "t3code"]);
    expect(calls.every((c) => c.server === "t3code_jalebi")).toBe(true);
  });

  test("promptSection is MCP-only and carries the delegation defaults", async () => {
    const { core, t3Code } = t.daemon;
    const role = core.getRole(core.getDefaultRoleId()!)!;
    const thread = core.createThread({ roleId: role.id });
    await t.rpc("integrations.t3_code.connect", { serverName: "t3code_jalebi", url: "https://t3.test/mcp" });
    t3Code.setConfig({
      defaultProject: "/repos/app", projectMappings: { eng: "/repos/web" }, defaultWorktree: "origin/main",
      defaultProvider: "claudeAgent", defaultModel: "claude-opus-5-5", delegationGuidance: "Keep customer replies in Helm.",
    });
    const prompt = t3Code.promptSection(role, thread)!;
    expect(prompt.startsWith("## T3 Code delegation")).toBe(true);
    for (const expected of [
      "t3code_jalebi", "mcp_call", "t3_project_list", "t3_environment_links", "t3_thread_launch", "t3_thread_send", "t3_thread_read",
      "T3McpWatcher", "do not poll t3_thread_wait", "T3 Code project for this thread: /repos/app", "eng → /repos/web",
      "Default worktree base for t3_thread_launch: origin/main", "Default provider: claudeAgent", "Default model: claude-opus-5-5",
      "Keep customer replies in Helm.", "app (projectId: p-app, root: /repos/app)", "web (projectId: p-web, root: /repos/web)",
      "no need for mcp_list_tools",
      't3_thread_launch { title, projectId, message?, workspaceStrategy?: { type: "worktree" | "root" | "existing_worktree", baseRef?, startFromOrigin? }, environmentId? }',
      't3_thread_send { threadId, message, mode?: "auto" | "queue" | "steer" | "restart", environmentId? }',
      't3_thread_read { threadId, view?: "messages" | "activity", limit?, environmentId? }',
      "t3_thread_interrupt { threadId, environmentId? }", "t3_project_list { environmentId? }", "t3_environment_links {}",
    ]) expect(prompt).toContain(expected);
    expect(prompt).not.toContain("helm_t3_");
    expect(prompt).not.toMatch(/\bt3 CLI\b|local t3/i);
  });
});

describe("T3 Code project list freshness", () => {
  afterEach(() => cleanupDirs());

  test("a warmed status (what daemon start() fires in the background) makes the first prompt name projects with ids", async () => {
    const t = await startDaemon();
    try {
      (t.daemon.mcpClients as unknown as { callTool: (s: string, tool: string) => Promise<McpCallResult> }).callTool = async (_s, tool) =>
        tool === "t3_project_list" ? text(PROJECTS) : text(LINKS);
      await t.rpc("mcp.servers.register", { id: "t3code", transport: "http", url: "https://t3.test/mcp" });
      // The server registers after startup here, so run the same warm-up start() fires.
      await t.daemon.t3Code.status();
      const { core } = t.daemon;
      const role = core.getRole(core.getDefaultRoleId()!)!;
      const prompt = t.daemon.t3Code.promptSection(role, core.createThread({ roleId: role.id }))!;
      expect(prompt).toContain("Known T3 Code projects: app (projectId: p-app, root: /repos/app)");
    } finally {
      await t.stop();
    }
  });

  test("an agent's own mcp_call t3_project_list refreshes the known projects", async () => {
    const t = await startDaemon();
    try {
      (t.daemon.mcpClients as unknown as { callTool: (s: string, tool: string) => Promise<McpCallResult> }).callTool = async (_s, tool) =>
        tool === "t3_project_list" ? text({ projects: [{ id: "p-new", title: "fresh", workspaceRoot: "/repos/fresh" }] }) : text(LINKS);
      await t.rpc("mcp.servers.register", { id: "t3code", transport: "http", url: "https://t3.test/mcp" });
      const { core, t3Code, tools } = t.daemon;
      const role = core.getRole(core.getDefaultRoleId()!)!;
      const thread = core.createThread({ roleId: role.id });
      expect(t3Code.promptSection(role, thread)).not.toContain("p-new");
      await tools.invoke("mcp_call", { server: "t3code", tool: "t3_project_list", arguments: {} }, { threadId: thread.id } as never);
      expect(t3Code.promptSection(role, thread)).toContain("fresh (projectId: p-new, root: /repos/fresh)");
    } finally {
      await t.stop();
    }
  });
});

describe("T3 MCP payload parsing", () => {
  test("projects skip deleted / archived entries and fall back to path leaf titles", () => {
    expect(parseT3Projects({ projects: [{ id: "a", workspaceRoot: "/x/repo" }, { id: "b", title: "B", archivedAt: "now" }, "junk", { title: "no id" }] }))
      .toEqual([{ id: "a", title: "repo", workspaceRoot: "/x/repo" }]);
    expect(parseT3Projects(undefined)).toEqual([]);
  });

  test("environment links mark the current machine", () => {
    expect(parseT3Environments({ environmentId: "e1", links: [{ environmentId: "e1", label: "here" }, { environmentId: "e2" }] }))
      .toEqual([{ id: "e1", name: "here", current: true }, { id: "e2", name: "e2" }]);
  });
});
