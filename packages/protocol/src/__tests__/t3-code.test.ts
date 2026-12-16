import { describe, expect, test } from "bun:test";
import { DaemonSystemMethods, mergeT3CodeConfig, T3_CODE_SETTING_KEY, T3CodeConfig, T3CodeConfigPatch, T3CodeConnectInput } from "../index";

describe("T3CodeConfig protocol contract", () => {
  test("defaults to disabled, MCP-backed, with empty mappings", () => {
    const cfg = T3CodeConfig.parse({});
    expect(T3_CODE_SETTING_KEY).toBe("integration.t3_code");
    expect(cfg).toEqual({ enabled: false, projectMappings: {} });
  });

  test("legacy CLI-era rows (binaryPath, baseDir, wait*) still parse, with the CLI keys stripped", () => {
    const legacy = {
      enabled: true, binaryPath: "/usr/local/bin/t3", baseDir: "/home/me/.t3", waitByDefault: true, waitTimeoutMs: 60_000,
      defaultProject: "/repos/app", projectMappings: { eng: "/repos/app" },
    };
    const parsed = T3CodeConfig.safeParse(legacy);
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ enabled: true, defaultProject: "/repos/app", projectMappings: { eng: "/repos/app" } });
    // A malformed server name never breaks the whole row.
    expect(T3CodeConfig.parse({ enabled: true, mcpServerName: "Not Valid!" }).mcpServerName).toBeUndefined();
  });

  test("mergeT3CodeConfig applies patches and clears nullable overrides without clobbering siblings", () => {
    const base = T3CodeConfig.parse({
      enabled: true, mcpServerName: "t3code_jalebi", defaultProject: "/repos/app", defaultProvider: "claudeAgent",
      defaultModel: "claude-opus-5-5", defaultWorktree: "origin/main", projectMappings: { eng: "/repos/app" },
    });
    const merged = mergeT3CodeConfig(base, T3CodeConfigPatch.parse({ defaultModel: null, delegationGuidance: "Delegate repo work." }));
    expect(merged).toEqual({
      enabled: true, mcpServerName: "t3code_jalebi", defaultProject: "/repos/app", defaultProvider: "claudeAgent",
      defaultWorktree: "origin/main", projectMappings: { eng: "/repos/app" }, delegationGuidance: "Delegate repo work.",
    });
    expect(mergeT3CodeConfig(merged, { mcpServerName: null }).mcpServerName).toBeUndefined();
  });

  test("DaemonSystemMethods validates integrations.t3_code.* inputs and outputs", () => {
    expect(DaemonSystemMethods["integrations.t3_code.get"].input.parse(undefined)).toEqual({ refresh: false });
    expect(DaemonSystemMethods["integrations.t3_code.set"].input.parse({ config: { enabled: true } })).toEqual({ config: { enabled: true } });
    expect("integrations.t3_code.test" in DaemonSystemMethods).toBe(false);
    expect(DaemonSystemMethods["integrations.t3_code.connect"].input.parse({ url: "https://t3.test/mcp", bearerToken: "tok" }))
      .toEqual({ serverName: "t3code", url: "https://t3.test/mcp", bearerToken: "tok" });
    expect(T3CodeConnectInput.safeParse({ serverName: "Bad Name" }).success).toBe(false);
    const out = DaemonSystemMethods["integrations.t3_code.get"].output.parse({ config: {}, status: { connected: false, error: "No T3 Code MCP server" } });
    expect(out.config.enabled).toBe(false);
    expect(out.status).toEqual({ connected: false, detectedServers: [], projects: [], environments: [], error: "No T3 Code MCP server" });
  });
});
