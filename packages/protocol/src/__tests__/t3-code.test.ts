import { describe, expect, test } from "bun:test";
import { DaemonSystemMethods, mergeT3CodeConfig, T3_CODE_SETTING_KEY, T3CodeConfig, T3CodeConfigPatch } from "../index";

describe("T3CodeConfig protocol contract", () => {
  test("defaults to disabled with empty mappings", () => {
    const cfg = T3CodeConfig.parse({});
    expect(T3_CODE_SETTING_KEY).toBe("integration.t3_code");
    expect(cfg.enabled).toBe(false);
    expect(cfg.projectMappings).toEqual({});
    expect(cfg.waitByDefault).toBe(false);
    expect(cfg.waitTimeoutMs).toBe(180_000);
    expect(cfg.defaultProject).toBeUndefined();
    expect(cfg.binaryPath).toBeUndefined();
  });

  test("mergeT3CodeConfig applies patches and clears nullable overrides without clobbering siblings", () => {
    const base = T3CodeConfig.parse({
      enabled: true,
      defaultProject: "/repos/app",
      defaultProvider: "claudeAgent",
      defaultModel: "claude-opus-5-5",
      defaultWorktree: "origin/main",
      projectMappings: { eng: "/repos/app" },
    });
    const patch = T3CodeConfigPatch.parse({
      defaultModel: null,
      waitByDefault: true,
    });
    const merged = mergeT3CodeConfig(base, patch);
    expect(merged.enabled).toBe(true);
    expect(merged.defaultProject).toBe("/repos/app");
    expect(merged.defaultProvider).toBe("claudeAgent");
    expect(merged.defaultModel).toBeUndefined();
    expect(merged.defaultWorktree).toBe("origin/main");
    expect(merged.projectMappings).toEqual({ eng: "/repos/app" });
    expect(merged.waitByDefault).toBe(true);
  });

  test("DaemonSystemMethods validates integrations.t3_code.* inputs and outputs", () => {
    expect(DaemonSystemMethods["integrations.t3_code.get"].input.parse(undefined)).toEqual({ refresh: false });
    expect(DaemonSystemMethods["integrations.t3_code.set"].input.parse({ config: { enabled: true } })).toEqual({
      config: { enabled: true },
    });
    expect(DaemonSystemMethods["integrations.t3_code.test"].input.parse(undefined)).toEqual({});
    const out = DaemonSystemMethods["integrations.t3_code.get"].output.parse({
      config: {},
      detection: { available: false, error: "t3 CLI not found" },
    });
    expect(out.config.enabled).toBe(false);
    expect(out.detection.available).toBe(false);
  });
});
