import { describe, expect, test } from "bun:test";
import {
  DaemonSystemMethods, HelmStreamEvent, mergeT3CodeConfig, newId, streamTopicOf, T3_CODE_SETTING_KEY, T3CodeConfig, T3CodeConfigPatch,
  T3CodeConnectInput, T3CodeWatch, T3WatchUpdatedEvent,
} from "../index";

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

  const watchFixture = () => ({
    id: "t3w_01",
    serverName: "t3code",
    t3ThreadId: "t3-thread-1",
    t3RunId: "run-1",
    link: "https://t3.example/threads/t3-thread-1",
    title: "Fix login",
    helmThreadId: newId("thread"),
    taskId: newId("task"),
    status: "watching" as const,
    t3Status: "waiting_for_children",
    createdAt: "2026-12-22T10:00:00.000Z",
    updatedAt: "2026-12-22T10:01:00.000Z",
  });

  test("T3CodeWatch validates linked T3 threads and rejects bad ids / statuses", () => {
    const watch = watchFixture();
    expect(T3CodeWatch.parse(watch)).toEqual(watch);
    const { taskId: _t, t3RunId: _r, link: _l, title: _ti, t3Status: _s, ...minimal } = watch;
    expect(T3CodeWatch.parse({ ...minimal, status: "completed" }).status).toBe("completed");
    expect(T3CodeWatch.safeParse({ ...watch, status: "running" }).success).toBe(false);
    expect(T3CodeWatch.safeParse({ ...watch, helmThreadId: "task_nope" }).success).toBe(false);
    expect(T3CodeWatch.safeParse({ ...watch, taskId: "thr_nope" }).success).toBe(false);
    expect(T3CodeWatch.safeParse({ ...watch, t3ThreadId: "" }).success).toBe(false);
    expect(T3CodeWatch.safeParse({ ...watch, createdAt: "yesterday" }).success).toBe(false);
  });

  test("integrations.t3_code.watches.list defaults, filters, and caps the limit", () => {
    const m = DaemonSystemMethods["integrations.t3_code.watches.list"];
    expect(m.input.parse(undefined)).toEqual({ activeOnly: false, limit: 100 });
    const helmThreadId = newId("thread");
    expect(m.input.parse({ helmThreadId, activeOnly: true })).toEqual({ helmThreadId, activeOnly: true, limit: 100 });
    expect(m.input.safeParse({ limit: 500 }).success).toBe(false);
    expect(m.input.safeParse({ taskId: "nope" }).success).toBe(false);
    expect(m.output.parse({ items: [watchFixture()] }).items).toHaveLength(1);
  });

  test("t3.watch.updated is a HelmStreamEvent on the `t3` topic", () => {
    const event = { type: "t3.watch.updated", watch: watchFixture() };
    expect(T3WatchUpdatedEvent.parse(event)).toEqual(event as never);
    const parsed = HelmStreamEvent.parse(event);
    expect(parsed.type).toBe("t3.watch.updated");
    expect(streamTopicOf(parsed)).toBe("t3");
    expect(HelmStreamEvent.safeParse({ type: "t3.watch.updated", watch: { ...watchFixture(), status: "bogus" } }).success).toBe(false);
  });
});
