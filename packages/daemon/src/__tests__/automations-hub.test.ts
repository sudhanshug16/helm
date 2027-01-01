import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import { HUB_SETTING_KEY, McpServerConfig, helmAgentTemplate, newId, type HubIdentity, type HubQueuedEvent, type HubWebhookId, type AutomationManifestInput } from "@helm/protocol";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appsAndAutomationsPromptSection, serverGuardFor } from "../agents/automation-tools";
import { mcpAccessDeniedMessage, mcpServerInventory } from "../agents/mcp-access";
import { DictationService } from "../dictation/service";
import { HubClient, redactSecrets, TokenBucket, topicMatches } from "../hub/client";
import { AutomationCronRunner } from "../automations/cron";
import { findNPlusOneCalls, lintAutomationCode } from "../automations/lint";
import { AutomationRunner } from "../automations/runner";
import { AutomationStore, defaultGitAsyncRunner, type GitResult } from "../automations/store";
import { SecretStore } from "../secrets";
import type { McpCallOptions, McpCallResult } from "../tools/mcp-client";
import { cleanupDirs, startDaemon } from "./helpers";

const HELM_ROLE = helmAgentTemplate();

const tmpDirs: string[] = [];
const cores: HelmCore[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "helm-automations-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const c of cores.splice(0)) c.close();
});
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  cleanupDirs();
});

function newCore(): HelmCore {
  const core = new HelmCore({});
  cores.push(core);
  return core;
}

const hasGit = Bun.spawnSync(["git", "--version"]).exitCode === 0;

function manifest(over: Partial<AutomationManifestInput> = {}): AutomationManifestInput {
  return { id: "demo", name: "Demo", kind: "headless", ...over };
}

/* -------------------------------------------------------------------------- */
/* Fake MCP                                                                     */
/* -------------------------------------------------------------------------- */

type ToolImpl = (args: Record<string, unknown>, opts: McpCallOptions) => McpCallResult | Promise<McpCallResult>;

/** The backend's `Mcp::Budget.from`: `_meta.budget.remainingCalls` counts THIS call; below 1 (or rows/timeout below 1) is refused. */
function budgetRefusal(meta: Record<string, unknown> | undefined): string | null {
  const b = (meta?.budget ?? {}) as Record<string, unknown>;
  const present = (v: unknown) => v !== undefined && v !== null;
  const rows = Math.min(...[b.maxRows, b.remainingRows].filter(present).map((v) => Math.trunc(Number(v))));
  if (rows < 1) return "Row budget exhausted";
  if (present(b.remainingCalls) && Math.trunc(Number(b.remainingCalls)) < 1) return "Call budget exhausted";
  if (present(b.timeoutMs) && Math.trunc(Number(b.timeoutMs)) < 1) return "Deadline passed";
  return null;
}

function fakeMcp(tools: Record<string, ToolImpl>) {
  const calls: { server: string; tool: string; args: Record<string, unknown>; opts: McpCallOptions }[] = [];
  return {
    calls,
    get: (id: string) => (id === "db" || id === "crm" ? { id } : undefined),
    async callTool(server: string, tool: string, args: Record<string, unknown> = {}, opts: McpCallOptions = {}): Promise<McpCallResult> {
      calls.push({ server, tool, args, opts });
      const refused = budgetRefusal(opts.meta as Record<string, unknown> | undefined);
      if (refused) return { content: [{ type: "text", text: JSON.stringify({ error: refused }) }], structuredContent: { error: refused }, isError: true };
      const impl = tools[`${server}:${tool}`];
      if (!impl) return { content: [{ type: "text", text: `unknown tool ${tool}` }], isError: true };
      return impl(args, opts);
    },
  };
}

const json = (value: unknown, meta?: Record<string, unknown>): McpCallResult => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
  ...(meta ? { _meta: meta } : {}),
});

function runnerSetup(tools: Record<string, ToolImpl>) {
  const core = newCore();
  const store = new AutomationStore({ dataDir: tmp() });
  const mcp = fakeMcp(tools);
  const notes: unknown[] = [];
  const reports: unknown[] = [];
  const runner = new AutomationRunner({
    store,
    core,
    mcp,
    notify: (n) => notes.push(n),
    hub: { userId: () => "usr_1", deviceId: () => "dev_test", reportAutomationRun: (r) => reports.push(r) },
  });
  return { core, store, mcp, runner, notes, reports };
}

/* -------------------------------------------------------------------------- */
/* Agent MCP access + UI automation guidance                                         */
/* -------------------------------------------------------------------------- */

describe("agent MCP access", () => {
  const servers = [
    McpServerConfig.parse({ id: "noscrubs", name: "NoScrubs", transport: "http", url: "https://api.noscrubs.test/mcp", oauth: { enabled: true } }),
    McpServerConfig.parse({ id: "crm", name: "CRM", transport: "http", url: "https://crm.test/mcp" }),
    McpServerConfig.parse({ id: "local", transport: "stdio", command: "local-mcp" }),
    McpServerConfig.parse({ id: "off", transport: "stdio", command: "off-mcp", enabled: false }),
  ];

  test("Helm defaults allow every MCP server via \"*\"", () => {
    expect(helmAgentTemplate().allowedMcpServers).toEqual(["*"]);
    const core = newCore();
    const main = core.upsertRole({ role: helmAgentTemplate() }).role;
    const guard = serverGuardFor(core, { roleId: main.id, requester: { type: "owner", id: "owner", name: "Owner" } } as never)!;
    expect(["noscrubs", "crm", "anything-else"].every((id) => guard(id))).toBe(true);
  });

  test("inventory reports OAuth status and per-agent access; disabled servers are omitted", () => {
    const status = (id: string) => (id === "noscrubs" ? { state: "authorized" as const } : undefined);
    const inv = mcpServerInventory(servers, status, { allowedMcpServers: ["noscrubs"] });
    expect(inv).toEqual([
      { id: "noscrubs", name: "NoScrubs", transport: "http", auth: "authorized", oauthState: "authorized", access: "allowed" },
      { id: "crm", name: "CRM", transport: "http", auth: "static auth", access: "not_allowed" },
      { id: "local", name: "local", transport: "stdio", auth: "static auth", access: "not_allowed" },
    ]);
    expect(mcpServerInventory(servers, () => ({ state: "expired" }))[0]).toMatchObject({ auth: "sign-in required", oauthState: "expired", access: "owner" });
  });

  test("prompt section lists live MCP servers with auth + access", () => {
    const mcp = mcpServerInventory(servers, () => undefined, { allowedMcpServers: ["crm"] });
    const prompt = appsAndAutomationsPromptSection({ mcpServers: mcp });
    expect(prompt).toContain("- noscrubs (NoScrubs, http): auth sign-in required [disconnected]; agent access not in allowedMcpServers — ask owner to enable in Edit Agent → MCP servers");
    expect(prompt).toContain("- crm (CRM, http): auth static auth; agent access allowed");
    expect(appsAndAutomationsPromptSection()).toContain("None enabled");
  });

  test("denied MCP servers fail with an actionable agent-access message (run, render, and ctx.mcp.call)", async () => {
    const { core, store, runner } = runnerSetup({ "crm:list": () => json([{ id: "a" }]) });
    const scoped = core.upsertRole({ role: { ...HELM_ROLE, slug: "scoped", name: "Scoped", allowedMcpServers: ["db"] } }).role;
    const ctx = { roleId: scoped.id, requester: { type: "owner", id: "owner", name: "Owner" } } as never;
    const expected = mcpAccessDeniedMessage(scoped.slug, ["crm"]);
    expect(expected).toBe('MCP server(s) not allowed for agent @helm: crm. Grant access in Edit Agent → MCP servers (or allow "*").');

    store.save({ manifest: manifest({ id: "req", requiredMcps: ["crm"] }), code: "export async function run(ctx) { return 1 }" });
    expect((await runner.run("req", { allowServer: serverGuardFor(core, ctx) })).error).toBe(expected);

    store.save({ manifest: manifest({ id: "dyn", kind: "ui" }), code: `export async function render(ctx) { return { title: "Dyn", blocks: [{ type: "table", columns: [], rows: await ctx.mcp.call("crm", "list") }] } }` });
    const denied = await runner.renderUi("dyn", {}, { allowServer: serverGuardFor(core, ctx) });
    expect(denied.error).toContain(expected);
    expect(denied.spec).toBeUndefined();
    const owner = await runner.renderUi("dyn");
    expect(owner.error ?? null).toBeNull();
    expect(owner.spec?.blocks[0]).toMatchObject({ type: "table", rows: [{ id: "a" }] });
  });
});

/* -------------------------------------------------------------------------- */
/* AutomationStore + lint                                                            */
/* -------------------------------------------------------------------------- */

describe("automation lint", () => {
  test("flags mcp.call inside loops and iterators but not straight-line calls", () => {
    const code = `
export async function run(ctx) {
  const users = await ctx.mcp.call("db", "list_users", {});
  for (const u of users) {
    await ctx.mcp.call("db", "get_orders", { id: u.id });
  }
  await Promise.all(users.map((u) => ctx.mcp.call("crm", "lookup", { id: u.id })));
  // ctx.mcp.call inside a comment: for (x of y) { mcp.call() }
  const s = "for (;;) { mcp.call('x') }";
  return users.length;
}`;
    const warnings = findNPlusOneCalls(code);
    expect(warnings.map((w) => w.line)).toEqual([5, 7]);
    expect(warnings[0]!.message).toContain("N+1");
  });

  test("syntax errors fail; forbidden globals warn", () => {
    expect(lintAutomationCode("export async function run(ctx) { return (").ok).toBe(false);
    const res = lintAutomationCode("export async function run(ctx) { return fetch('https://x') }");
    expect(res.ok).toBe(true);
    expect(res.warnings.some((w) => w.kind === "forbidden_global")).toBe(true);
  });
});

describe("AutomationStore", () => {
  test("save / list / get / toggle / delete with git commits", () => {
    const dir = tmp();
    const store = new AutomationStore({ dataDir: dir });
    const saved = store.save({
      manifest: manifest({ triggers: [{ kind: "cron", expression: "*/5 * * * *" }] }),
      code: `export async function run(ctx) {\n  for (const id of ctx.input.ids) await ctx.mcp.call("db", "get", { id });\n}\n`,
    });
    expect(saved.source.manifest).toMatchObject({ id: "demo", scope: "personal", enabled: true, entryFile: "index.ts" });
    expect(saved.source.repoPath).toBe("automations/personal/demo");
    expect(saved.warnings.some((w) => w.kind === "n_plus_one")).toBe(true);
    expect(readFileSync(join(dir, "workspace/automations/personal/demo/index.ts"), "utf8")).toContain("mcp.call");
    expect(store.list().map((s) => s.manifest.id)).toEqual(["demo"]);
    expect(store.get("demo")?.code).toContain("export async function run");

    expect(() => store.save({ manifest: manifest({ id: "broken" }), code: "export function run( {" })).toThrow(/syntax/);
    expect(store.get("broken")).toBeUndefined();

    expect(store.toggle("demo", false).enabled).toBe(false);
    expect(store.get("demo")?.manifest.enabled).toBe(false);

    if (hasGit) {
      const log = Bun.spawnSync(["git", "log", "--format=%s"], { cwd: join(dir, "workspace") }).stdout.toString();
      expect(log).toContain("feat(automation): save demo");
      expect(log).toContain("feat(automation): disable demo");
    }

    expect(store.delete("demo")).toBe(true);
    expect(store.get("demo")).toBeUndefined();
    expect(store.delete("demo")).toBe(false);
  });

  test("adopts the pre-rename workspace layout once (directory, manifests, ignore file, git history)", () => {
    const dir = tmp();
    const ws = join(dir, "workspace");
    // Lay out a workspace the way pre-rename pods wrote it.
    mkdirSync(join(ws, "macros/personal/demo"), { recursive: true });
    mkdirSync(join(ws, "macros/shared/team-board"), { recursive: true });
    writeFileSync(join(ws, "macros/personal/demo/macro.json"), JSON.stringify({ id: "demo", name: "Demo", kind: "headless" }));
    writeFileSync(join(ws, "macros/personal/demo/index.ts"), "export async function run() { return 1 }\n");
    writeFileSync(join(ws, "macros/shared/team-board/macro.json"), JSON.stringify({ id: "team-board", name: "Team board", kind: "ui" }));
    writeFileSync(join(ws, "macros/shared/team-board/index.ts"), "export function render() { return { title: 'x', blocks: [] } }\n");
    writeFileSync(join(ws, ".gitignore"), "macros/shared/\n");
    if (hasGit) {
      for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "old layout"]]) {
        Bun.spawnSync(["git", ...args], { cwd: ws });
      }
    }

    const store = new AutomationStore({ dataDir: dir });
    expect(existsSync(join(ws, "macros"))).toBe(false);
    expect(existsSync(join(ws, "automations/personal/demo/automation.json"))).toBe(true);
    expect(existsSync(join(ws, "automations/personal/demo/macro.json"))).toBe(false);
    expect(store.list().map((s) => [s.manifest.id, s.manifest.scope])).toEqual([["demo", "personal"], ["team-board", "shared"]]);
    expect(store.get("demo")?.repoPath).toBe("automations/personal/demo");
    expect(readFileSync(join(ws, ".gitignore"), "utf8").split("\n")).toEqual(expect.arrayContaining(["automations/shared/"]));
    expect(readFileSync(join(ws, ".gitignore"), "utf8")).not.toContain("macros/");
    if (hasGit) {
      const log = Bun.spawnSync(["git", "log", "--format=%s"], { cwd: ws }).stdout.toString();
      expect(log).toContain("chore(automations): adopt Apps & Automations workspace layout");
      expect(Bun.spawnSync(["git", "status", "--porcelain"], { cwd: ws }).stdout.toString().trim()).toBe("");
      expect(Bun.spawnSync(["git", "ls-files"], { cwd: ws }).stdout.toString()).not.toContain("macro");
    }

    // Idempotent: a second start changes nothing.
    const again = new AutomationStore({ dataDir: dir });
    expect(again.list().map((s) => s.manifest.id)).toEqual(["demo", "team-board"]);
  });

  test("works without git (degrades gracefully)", () => {
    const store = new AutomationStore({ dataDir: tmp(), git: () => ({ ok: false, code: 127, stdout: "", stderr: "git: not found" }) });
    store.save({ manifest: manifest(), code: "export async function run() { return 1 }" });
    expect(store.get("demo")?.manifest.id).toBe("demo");
  });

  test.skipIf(!hasGit)("syncWithHub pushes to remotes without persisting credentials", async () => {
    const remotes = tmp();
    const userRepo = join(remotes, "user.git");
    const orgRepo = join(remotes, "org.git");
    for (const r of [userRepo, orgRepo]) {
      mkdirSync(r);
      Bun.spawnSync(["git", "init", "-q", "--bare", "-b", "main"], { cwd: r });
    }
    const dir = tmp();
    const store = new AutomationStore({ dataDir: dir, configSnapshot: () => ({ podName: "test" }) });
    store.save({ manifest: manifest(), code: "export async function run() { return 1 }" });
    const identity = {
      hubId: "hub_1", userId: "usr_1", email: "a@b.c", name: "A", role: "admin", gitUserRepoUrl: `file://${userRepo}`, gitOrgRepoUrl: `file://${orgRepo}`, allowedProviders: [],
    } satisfies HubIdentity;
    const config = { url: "https://hub", apiKeyRef: "secret:hub_api_key", enabled: true, agentMode: "own_first" as const, proxyDictation: false,
      syncIntervalSec: 30, eventPollIntervalSec: 10, maxEventsPerBatch: 10, maxEventsPerMinute: 30 };
    const res = await store.syncWithHub(config, "hk_supersecretkey123", identity);
    expect(res).toMatchObject({ ok: true, personal: { pushed: true }, shared: { pushed: true } });
    expect(existsSync(join(dir, "workspace/config/helm-config.json"))).toBe(true);
    const remoteLog = Bun.spawnSync(["git", "log", "--format=%s", "main"], { cwd: userRepo }).stdout.toString();
    expect(remoteLog).toContain("feat(automation): save demo");

    const pub = await store.publishToShared("demo", { config, apiKey: "hk_supersecretkey123", identity });
    expect(pub).toMatchObject({ pushed: true, manifest: { scope: "shared" } });
    expect(store.get("demo")?.manifest.scope).toBe("shared");
    const orgLog = Bun.spawnSync(["git", "log", "--format=%s", "main"], { cwd: orgRepo }).stdout.toString();
    expect(orgLog).toContain("feat(automation): publish demo");

    // A member's changes to what the team shares stay on their computer, and publishing says so before it moves anything.
    const member = { config, apiKey: "hk_supersecretkey123", identity: { ...identity, role: "member" as const } };
    store.save({ manifest: { ...manifest(), id: "mine" }, code: "export async function run() { return 1 }" });
    await expect(store.publishToShared("mine", member)).rejects.toThrow("Only a Hub admin");
    expect(store.get("mine")?.manifest.scope).toBe("personal");
    store.toggle("demo", false);
    expect(await store.syncWithHub(config, member.apiKey, member.identity)).toMatchObject({ ok: true, shared: { pulled: true, pushed: false } });
    expect(Bun.spawnSync(["git", "show", "main:demo/automation.json"], { cwd: orgRepo }).stdout.toString()).toContain('"enabled": true');

    for (const cfg of [join(dir, "workspace/.git/config"), join(dir, "workspace/automations/shared/.git/config")]) {
      expect(readFileSync(cfg, "utf8")).not.toContain("hk_supersecretkey123");
      expect(readFileSync(cfg, "utf8")).not.toContain("extraHeader");
    }
  });

  test.skipIf(!hasGit)("syncWithHub runs remote git off the event loop, bounded, and serialized", async () => {
    const remoteCalls: string[][] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const slowRemote = async (args: string[]): Promise<GitResult> => {
      remoteCalls.push(args);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 150));
      inFlight--;
      // Empty remote: ls-remote prints nothing; push "fails" so nothing touches a real network.
      return args.includes("ls-remote") ? { ok: true, code: 0, stdout: "", stderr: "" } : { ok: false, code: 1, stdout: "", stderr: "offline" };
    };
    const store = new AutomationStore({ dataDir: tmp(), gitAsync: slowRemote });
    store.save({ manifest: manifest(), code: "export async function run() { return 1 }" });
    const identity = {
      hubId: "hub_1", userId: "usr_1", email: "a@b.c", name: "A", role: "admin", gitUserRepoUrl: "https://hub/git/user.git", gitOrgRepoUrl: "https://hub/git/org.git", allowedProviders: [],
    } satisfies HubIdentity;
    const config = { url: "https://hub", apiKeyRef: "secret:hub_api_key", enabled: true, agentMode: "own_first" as const, proxyDictation: false,
      syncIntervalSec: 30, eventPollIntervalSec: 10, maxEventsPerBatch: 10, maxEventsPerMinute: 30 };

    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    const first = store.syncWithHub(config, "hk_supersecretkey123", identity);
    const second = store.syncWithHub(config, "hk_supersecretkey123", identity);
    await new Promise((r) => setTimeout(r, 50));
    expect(ticks).toBeGreaterThan(0); // the event loop kept running while git was in flight
    const [a, b] = await Promise.all([first, second]);
    clearInterval(timer);
    expect(a.ok).toBe(false);
    expect(a.personal).toMatchObject({ pulled: true, pushed: false, error: "offline" });
    // The shared clone has no commits yet, so there is nothing to push.
    expect(b.shared).toMatchObject({ pulled: true, pushed: true });
    expect(maxInFlight).toBe(1); // concurrent syncs never overlap on the same repos
    // Per sync: personal ls-remote + push, shared ls-remote.
    expect(remoteCalls.length).toBe(6);
    for (const args of remoteCalls) {
      expect(args.join(" ")).toContain("http.lowSpeedLimit=1");
      expect(args.join(" ")).toContain("http.lowSpeedTime=20");
      expect(args.join(" ")).not.toContain("hk_supersecretkey123");
    }
  });

  test("defaultGitAsyncRunner kills a hung git and reports a timeout", async () => {
    const dir = tmp();
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const marker = join(dir, "still-alive");
    writeFileSync(join(bin, "git"), `#!/bin/sh\nsleep 3\ntouch "${marker}"\n`, { mode: 0o755 });
    const prevPath = process.env.PATH;
    process.env.PATH = `${bin}:${prevPath ?? ""}`;
    try {
      let ticks = 0;
      const timer = setInterval(() => ticks++, 10);
      const started = Date.now();
      const res = await defaultGitAsyncRunner(["ls-remote", "https://hub/git/x.git"], dir, {}, 200);
      clearInterval(timer);
      expect(res).toEqual({ ok: false, code: -1, stdout: "", stderr: "git timed out" });
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(ticks).toBeGreaterThan(5);
    } finally {
      process.env.PATH = prevPath;
    }
    await new Promise((r) => setTimeout(r, 3_300));
    expect(existsSync(marker)).toBe(false); // the child was killed, not left running
  }, 10_000);

  test.skipIf(!hasGit)("first sync on a new computer pulls automations when remote tracks .gitignore, and repairs already-stuck computers", async () => {
    const remotes = tmp();
    const userRepo = join(remotes, "user.git");
    const orgRepo = join(remotes, "org.git");
    for (const r of [userRepo, orgRepo]) {
      mkdirSync(r);
      Bun.spawnSync(["git", "init", "-q", "--bare", "-b", "main"], { cwd: r });
    }
    const identity = {
      hubId: "hub_1", userId: "usr_1", email: "a@b.c", name: "A", role: "admin",
      gitUserRepoUrl: `file://${userRepo}`, gitOrgRepoUrl: `file://${orgRepo}`, allowedProviders: [],
    } satisfies HubIdentity;
    const config = {
      url: "https://hub", apiKeyRef: "secret:hub_api_key", enabled: true, agentMode: "own_first" as const, proxyDictation: false,
      syncIntervalSec: 30, eventPollIntervalSec: 10, maxEventsPerBatch: 10, maxEventsPerMinute: 30,
    };

    // Computer 1 seeds the Hub with a tracked .gitignore, personal automation, and shared automation.
    const first = new AutomationStore({ dataDir: tmp(), configSnapshot: () => ({ podName: "first" }) });
    first.save({ manifest: manifest({ id: "nightly" }), code: "export async function run() { return 'from-first' }\n" });
    first.save({ manifest: manifest({ id: "team-job" }), code: "export async function run() { return 'shared-job' }\n" });
    expect(await first.publishToShared("team-job", { config, apiKey: "hk_test123456", identity })).toMatchObject({ pushed: true });
    expect(await first.syncWithHub(config, "hk_test123456", identity)).toMatchObject({ ok: true, personal: { pulled: true, pushed: true } });
    // Confirm the remote actually tracks .gitignore (what triggered the v0.2.25 bug).
    expect(Bun.spawnSync(["git", "ls-tree", "--name-only", "main"], { cwd: userRepo }).stdout.toString().split("\n")).toContain(".gitignore");

    // 1) Brand-new Computer 2: helmd created workspace/ and untracked .gitignore before first sync.
    const secondDir = tmp();
    const notices2: string[] = [];
    const second = new AutomationStore({ dataDir: secondDir, configSnapshot: () => ({ podName: "second" }), onNotice: (m) => notices2.push(m) });
    expect(existsSync(join(secondDir, "workspace/.gitignore"))).toBe(true);
    const res2 = await second.syncWithHub(config, "hk_test123456", identity);
    expect(res2).toMatchObject({ ok: true, personal: { pulled: true, pushed: true }, shared: { pulled: true } });
    expect(notices2).toEqual([]); // untouched Helm .gitignore gave way silently
    expect(second.get("nightly")?.code).toContain("from-first");
    expect(second.get("team-job")?.manifest.scope).toBe("shared");
    expect(readFileSync(join(secondDir, "workspace/.gitignore"), "utf8")).toContain("automations/shared/");

    // 2) Already-stuck Computer 3 (v0.2.25 state): local commit with config/helm-config.json AND untracked .gitignore.
    const stuckDir = tmp();
    const stuck = new AutomationStore({ dataDir: stuckDir, configSnapshot: () => ({ podName: "stuck" }) });
    stuck.exportConfig(); // creates the unrelated local commit while .gitignore stays untracked
    expect(Bun.spawnSync(["git", "status", "--porcelain"], { cwd: join(stuckDir, "workspace") }).stdout.toString()).toContain("?? .gitignore");
    const res3 = await stuck.syncWithHub(config, "hk_test123456", identity);
    expect(res3).toMatchObject({ ok: true, personal: { pulled: true, pushed: true }, shared: { pulled: true } });
    expect(stuck.get("nightly")?.code).toContain("from-first");
    expect(stuck.get("team-job")?.manifest.scope).toBe("shared");
    expect(Bun.spawnSync(["git", "status", "--porcelain"], { cwd: join(stuckDir, "workspace") }).stdout.toString().trim()).toBe("");
  }, 20_000);

  test.skipIf(!hasGit)("first sync never loses user-made files or custom .gitignore entries, keeps or merges both, and tells the person", async () => {
    const remotes = tmp();
    const userRepo = join(remotes, "user.git");
    const orgRepo = join(remotes, "org.git");
    for (const r of [userRepo, orgRepo]) {
      mkdirSync(r);
      Bun.spawnSync(["git", "init", "-q", "--bare", "-b", "main"], { cwd: r });
    }
    const identity = {
      hubId: "hub_1", userId: "usr_1", email: "a@b.c", name: "A", role: "admin",
      gitUserRepoUrl: `file://${userRepo}`, gitOrgRepoUrl: `file://${orgRepo}`, allowedProviders: [],
    } satisfies HubIdentity;
    const config = {
      url: "https://hub", apiKeyRef: "secret:hub_api_key", enabled: true, agentMode: "own_first" as const, proxyDictation: false,
      syncIntervalSec: 30, eventPollIntervalSec: 10, maxEventsPerBatch: 10, maxEventsPerMinute: 30,
    };

    // Seed remote with .gitignore (with a remote entry), README.md, personal automation, and shared README.
    const seed = tmp();
    const git = (cwd: string, ...args: string[]) => {
      const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    };
    const seedUser = join(seed, "user-work");
    mkdirSync(join(seedUser, "automations/personal/demo"), { recursive: true });
    writeFileSync(join(seedUser, ".gitignore"), "automations/shared/\n*.remote-ignore\n");
    writeFileSync(join(seedUser, "README.md"), "hub readme\n");
    writeFileSync(join(seedUser, "automations/personal/demo/automation.json"), JSON.stringify({ id: "demo", name: "Demo", kind: "headless" }));
    writeFileSync(join(seedUser, "automations/personal/demo/index.ts"), "export async function run() { return 'hub' }\n");
    git(seedUser, "init", "-q", "-b", "main");
    git(seedUser, "add", "-A");
    git(seedUser, "commit", "-q", "-m", "seed user");
    git(seedUser, "push", "-q", `file://${userRepo}`, "HEAD:refs/heads/main");

    const seedOrg = join(seed, "org-work");
    mkdirSync(seedOrg, { recursive: true });
    writeFileSync(join(seedOrg, "SHARED.md"), "hub shared\n");
    git(seedOrg, "init", "-q", "-b", "main");
    git(seedOrg, "add", "-A");
    git(seedOrg, "commit", "-q", "-m", "seed org");
    git(seedOrg, "push", "-q", `file://${orgRepo}`, "HEAD:refs/heads/main");

    // New Mac where the person customized .gitignore, dropped a colliding file, a non-colliding file, and a colliding shared file.
    const newDir = tmp();
    const notices: string[] = [];
    const store = new AutomationStore({ dataDir: newDir, configSnapshot: () => ({ podName: "mac" }), onNotice: (m) => notices.push(m) });
    writeFileSync(join(newDir, "workspace/.gitignore"), "automations/shared/\nmy-scratch/\n");
    writeFileSync(join(newDir, "workspace/README.md"), "my local readme\n");
    writeFileSync(join(newDir, "workspace/my-notes.txt"), "keep untouched\n");
    writeFileSync(join(newDir, "workspace/automations/shared/SHARED.md"), "my local shared note\n");

    const res = await store.syncWithHub(config, "hk_test123456", identity);
    expect(res.ok).toBe(true);
    // Custom .gitignore entries were merged with remote's entries, keeping automations/shared/.
    const ignoreLines = readFileSync(join(newDir, "workspace/.gitignore"), "utf8").split("\n");
    expect(ignoreLines).toEqual(expect.arrayContaining(["automations/shared/", "*.remote-ignore", "my-scratch/"]));
    // Both copies of README.md and SHARED.md are kept; non-colliding my-notes.txt stays intact.
    expect(readFileSync(join(newDir, "workspace/README.md"), "utf8")).toBe("hub readme\n");
    expect(readFileSync(join(newDir, "workspace/README.local.md"), "utf8")).toBe("my local readme\n");
    expect(readFileSync(join(newDir, "workspace/my-notes.txt"), "utf8")).toBe("keep untouched\n");
    expect(readFileSync(join(newDir, "workspace/automations/shared/SHARED.md"), "utf8")).toBe("hub shared\n");
    expect(readFileSync(join(newDir, "workspace/automations/shared/SHARED.local.md"), "utf8")).toBe("my local shared note\n");
    expect(store.get("demo")?.code).toContain("hub");
    // The person was told about every kept / merged file.
    expect(notices).toEqual(expect.arrayContaining([
      expect.stringContaining("README.md"),
      expect.stringContaining("README.local.md"),
      expect.stringContaining(".gitignore"),
      expect.stringContaining("SHARED.local.md"),
    ]));
    expect(res.notices).toEqual(notices);

    // Also test a committed conflict on unrelated histories (person saved `demo` locally before first sync).
    const committedDir = tmp();
    const noticesCommitted: string[] = [];
    const storeCommitted = new AutomationStore({ dataDir: committedDir, configSnapshot: () => ({ podName: "mac2" }), onNotice: (m) => noticesCommitted.push(m) });
    storeCommitted.save({ manifest: manifest({ id: "demo" }), code: "export async function run() { return 'local-draft' }\n" });
    const resCommitted = await storeCommitted.syncWithHub(config, "hk_test123456", identity);
    expect(resCommitted.ok).toBe(true);
    expect(readFileSync(join(committedDir, "workspace/automations/personal/demo/index.ts"), "utf8")).toContain("hub");
    expect(readFileSync(join(committedDir, "workspace/automations/personal/demo/index.local.ts"), "utf8")).toContain("local-draft");
    expect(noticesCommitted.some((m) => m.includes("index.local.ts"))).toBe(true);
  }, 20_000);
});

/* -------------------------------------------------------------------------- */
/* AutomationRunner                                                                  */
/* -------------------------------------------------------------------------- */

describe("AutomationRunner", () => {
  test("headless run propagates _meta.helm both ways and records telemetry", async () => {
    const { store, runner, mcp, core, reports } = runnerSetup({
      "db:list_orders": () => json([{ id: 1 }, { id: 2 }, { id: 3 }], { helm: { sqlCount: 2 } }),
      "db:stats": () => json({ total: 3 }, { helm: { sqlCount: 1, rowsReturned: 10 } }),
    });
    store.save({
      manifest: manifest({ requiredMcps: ["db"] }),
      code: `
        export async function run(ctx: any) {
          const orders = await ctx.mcp.call("db", "list_orders", { status: "open" });
          const stats = await ctx.mcp.call("db", "stats");
          ctx.log("orders", orders.length);
          console.log("via console");
          return { count: orders.length, total: stats.total, input: ctx.input.x };
        }`,
    });
    const run = await runner.run("demo", { input: { x: 7 } });
    expect(run.status).toBe("ok");
    expect(run.resultJson).toEqual({ count: 3, total: 3, input: 7 });
    expect(run.telemetry).toMatchObject({ mcpCalls: 2, sqlCount: 3, rowsReturned: 13, callsByTool: { "db:list_orders": 1, "db:stats": 1 } });
    expect(run.logs.map((l) => l.message)).toEqual(["orders 3", "via console"]);
    const meta = mcp.calls[0]!.opts.meta as { helm: Record<string, unknown> };
    expect(meta.helm).toMatchObject({ automationId: "demo", runId: run.runId, userId: "usr_1", deviceId: "dev_test" });
    expect((meta.helm.budget as { maxRows: number }).maxRows).toBe(5000);
    expect(core.automationRuns.get(run.runId)?.status).toBe("ok");
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ runId: run.runId, deviceId: "dev_test", userId: "usr_1", mcpCalls: 2, sqlCount: 3 });
  });

  test("client-side N+1 warns past maxCallsPerTool, server _meta N+1 is recorded", async () => {
    const { store, runner } = runnerSetup({
      "db:get": (args) => json({ id: args.id }),
      "db:list": () => json([], { helm: { sqlCount: 40, nPlusOneSuspected: true, nPlusOneDetail: "orders.customer loaded per row" } }),
    });
    store.save({
      manifest: manifest({ budget: { maxCallsPerTool: 2, maxMcpCalls: 10 } }),
      code: `export async function run(ctx) {
        await ctx.mcp.call("db", "list");
        for (const id of [1, 2, 3, 4]) await ctx.mcp.call("db", "get", { id });
        return "done";
      }`,
    });
    const run = await runner.run("demo");
    expect(run.status).toBe("ok");
    const warnings = run.telemetry.nPlusOneWarnings;
    expect(warnings).toHaveLength(2);
    expect(warnings.find((w) => w.source === "server_meta")).toMatchObject({ serverId: "db", tool: "list", count: 40 });
    expect(warnings.find((w) => w.source === "client_loop")).toMatchObject({ serverId: "db", tool: "get", count: 4 });
    expect(run.telemetry.sqlCount).toBe(40);
  });

  test("blockOnNPlusOne hard-stops the loop with budget_exceeded", async () => {
    const { store, runner, mcp } = runnerSetup({ "db:get": (args) => json({ id: args.id }) });
    store.save({
      manifest: manifest({ budget: { maxCallsPerTool: 2, blockOnNPlusOne: true } }),
      code: `export async function run(ctx) {
        for (const id of [1, 2, 3, 4, 5]) {
          try { await ctx.mcp.call("db", "get", { id }); } catch (e) { /* swallowing must not help */ }
        }
        return "unreachable";
      }`,
    });
    const run = await runner.run("demo");
    expect(run.status).toBe("budget_exceeded");
    expect(run.error).toContain("N+1 blocked");
    expect(mcp.calls).toHaveLength(2);
    expect(run.resultJson).toBeUndefined();
  });

  test("maxMcpCalls and maxRowsReturned budgets end the run", async () => {
    const { store, runner, mcp } = runnerSetup({
      "db:a": () => json({ ok: true }),
      "db:b": () => json({ ok: true }),
      "db:c": () => json({ ok: true }),
      "db:rows": () => json({ items: Array.from({ length: 30 }, (_, i) => ({ i })) }),
    });
    store.save({
      manifest: manifest({ budget: { maxMcpCalls: 2 } }),
      code: `export async function run(ctx) { await ctx.mcp.call("db","a"); await ctx.mcp.call("db","b"); await ctx.mcp.call("db","c"); }`,
    });
    const run = await runner.run("demo");
    expect(run.status).toBe("budget_exceeded");
    expect(run.error).toContain("maxMcpCalls");
    expect(mcp.calls).toHaveLength(2);
    // remainingCalls counts the call it rides on: the last allowed call sends 1 (the backend refuses 0) and no third call is sent.
    const sent = mcp.calls.map((c) => c.opts.meta as { budget: { remainingCalls: number }; helm: { remainingCalls: number } });
    expect(sent.map((m) => m.budget.remainingCalls)).toEqual([2, 1]);
    expect(sent.map((m) => m.helm.remainingCalls)).toEqual([2, 1]);

    mcp.calls.length = 0;
    store.save({
      manifest: manifest({ id: "last", budget: { maxMcpCalls: 2 } }),
      code: `export async function run(ctx) { await ctx.mcp.call("db","a"); return (await ctx.mcp.call("db","b")).ok }`,
    });
    const last = await runner.run("last");
    expect(last.status).toBe("ok");
    expect(last.resultJson).toBe(true);
    expect(mcp.calls.map((c) => (c.opts.meta as { budget: { remainingCalls: number } }).budget.remainingCalls)).toEqual([2, 1]);

    store.save({
      manifest: manifest({ id: "rows", budget: { maxRowsReturned: 20 } }),
      code: `export async function run(ctx) { return (await ctx.mcp.call("db","rows")).items.length }`,
    });
    const rows = await runner.run("rows");
    expect(rows.status).toBe("budget_exceeded");
    expect(rows.error).toContain("maxRowsReturned");
    expect(rows.telemetry.rowsReturned).toBe(30);
  });

  test("maxDurationMs aborts slow runs", async () => {
    const { store, runner } = runnerSetup({ "db:slow": (_a, opts) => new Promise((resolve, reject) => {
      const t = setTimeout(() => resolve(json({})), 5_000);
      opts.signal?.addEventListener("abort", () => { clearTimeout(t); reject(new Error("aborted")); });
    }) });
    store.save({ manifest: manifest({ budget: { maxDurationMs: 50 } }), code: `export async function run(ctx) { await ctx.mcp.call("db", "slow") }` });
    const run = await runner.run("demo");
    expect(run.status).toBe("budget_exceeded");
    expect(run.error).toContain("maxDurationMs");
  });

  test("sandbox shadows process / fetch / Bun, CommonJS exports work, missing MCP fails fast", async () => {
    const { store, runner } = runnerSetup({});
    store.save({
      manifest: manifest(),
      code: `module.exports = { run: async () => [typeof process, typeof fetch, typeof Bun, typeof globalThis, typeof self] };`,
    });
    const run = await runner.run("demo");
    expect(run.status).toBe("ok");
    expect(run.resultJson).toEqual(["undefined", "undefined", "undefined", "undefined", "undefined"]);

    // Bun folds \`typeof require\` at transpile time, so check that calling it is blocked instead.
    store.save({ manifest: manifest({ id: "req" }), code: `exports.run = async () => require("node:fs").readFileSync("/etc/hostname", "utf8");` });
    const req = await runner.run("req");
    expect(req.status).toBe("error");

    store.save({ manifest: manifest({ id: "needs", requiredMcps: ["nope"] }), code: "export async function run() {}" });
    const needs = await runner.run("needs");
    expect(needs.status).toBe("error");
    expect(needs.error).toContain("nope");
  });

  test("ctx.kv persists across runs and ctx.notify reaches the daemon hook", async () => {
    const { store, runner, core, notes } = runnerSetup({});
    store.save({
      manifest: manifest(),
      code: `export async function run(ctx) {
        const n = (await ctx.kv.get("count", 0)) + 1;
        await ctx.kv.set("count", n);
        if (n === 2) await ctx.notify({ title: "second run", body: "hi" });
        return n;
      }`,
    });
    expect((await runner.run("demo")).resultJson).toBe(1);
    expect((await runner.run("demo")).resultJson).toBe(2);
    expect(core.automationKv.get("demo", "count")).toBe(2);
    expect(notes).toEqual([expect.objectContaining({ automationId: "demo", title: "second run", body: "hi" })]);
  });

  test("render() returns a structured spec and onAction() updates it", async () => {
    const { store, runner, core } = runnerSetup({ "crm:list": () => json([{ id: "a", name: "Acme" }]) });
    store.save({
      manifest: manifest({ id: "dash", kind: "ui" }),
      code: `
        export async function render(ctx) {
          const rows = await ctx.mcp.call("crm", "list");
          const clicks = await ctx.kv.get("clicks", 0);
          return { title: "Accounts", blocks: [
            { type: "metrics", items: [{ label: "Clicks", value: clicks }] },
            { type: "table", columns: [{ key: "name", label: "Name" }], rows, rowActions: [{ id: "ping", label: "Ping", action: "ping" }] },
          ] };
        }
        export async function onAction(action, payload, ctx) {
          if (action === "ping") await ctx.kv.set("clicks", (await ctx.kv.get("clicks", 0)) + 1);
          return { toast: "Pinged " + payload.id };
        }`,
    });
    const first = await runner.renderUi("dash");
    expect(first.mode).toBe("structured");
    expect(first.error ?? null).toBeNull();
    expect(first.spec?.blocks[1]).toMatchObject({ type: "table", rows: [{ id: "a", name: "Acme" }], rowIdKey: "id" });
    const after = await runner.runUiAction("dash", "ping", { id: "a" });
    expect(after.error ?? null).toBeNull();
    expect(after.spec?.toast).toEqual({ message: "Pinged a" });
    expect(after.spec?.blocks[0]).toMatchObject({ items: [{ value: 1 }] });
    expect(core.automationRuns.list({ automationId: "dash" }).map((r) => r.triggerKind).sort()).toEqual(["ui_action", "ui_render"]);

    store.save({
      manifest: manifest({ id: "sbx", kind: "ui", uiMode: "sandbox" }),
      code: `export async function render(ctx) { return { initialData: { n: 1 } } }`,
      uiCode: "<!doctype html><html><body>hello</body></html>",
    });
    const sbx = await runner.renderUi("sbx");
    expect(sbx).toMatchObject({ mode: "sandbox", html: "<!doctype html><html><body>hello</body></html>", initialData: { n: 1 } });
  });

  test("cron runner fires matching automations once per minute", async () => {
    const { store, runner } = runnerSetup({});
    store.save({ manifest: manifest({ triggers: [{ kind: "cron", expression: "*/5 * * * *", timezone: "UTC" }, { kind: "cron", expression: "* * * * *", timezone: "UTC" }] }), code: "export async function run() { return 1 }" });
    store.save({ manifest: manifest({ id: "off", enabled: false, triggers: [{ kind: "cron", expression: "* * * * *" }] }), code: "export async function run() {}" });
    const ran: string[] = [];
    const cron = new AutomationCronRunner({ list: () => store.list(), run: async (s) => { ran.push(s.manifest.id); return runner.runSource(s, { trigger: { kind: "cron" } }); } });
    const at = new Date("2026-12-11T10:05:20Z");
    expect(await cron.tick(at)).toEqual(["demo"]);
    expect(await cron.tick(new Date("2026-12-11T10:05:50Z"))).toEqual([]);
    expect(await cron.tick(new Date("2026-12-11T10:06:01Z"))).toEqual(["demo"]);
    expect(ran).toEqual(["demo", "demo"]);
  });
});

/* -------------------------------------------------------------------------- */
/* Cron automations blocked by a missing MCP server                             */
/* -------------------------------------------------------------------------- */

describe("cron automation with a missing required MCP server", () => {
  const TICK_MS = 5 * 60_000;
  const CODE = "export async function run() { return 1 }";
  const server = (id: string) => ({ id, transport: "stdio", command: "unused" });

  /** A real daemon on a fake clock; `ticks(n)` fires n consecutive 5-minute cron ticks through its own wiring. */
  async function blockedDaemon(dataDir = tmp(), time = { now: Date.parse("2026-01-01T00:00:00Z") }) {
    const t = await startDaemon({ coreOptions: { clock: () => new Date(time.now) }, config: { dataDir, dbPath: join(dataDir, "helm.db") } });
    return {
      t,
      dataDir,
      time,
      save: (requiredMcps: string[]) => t.daemon.automationStore.save({
        manifest: manifest({ triggers: [{ kind: "cron", expression: "*/5 * * * *", timezone: "UTC" }], requiredMcps }),
        code: CODE,
      }),
      async ticks(n: number) {
        for (let i = 0; i < n; i++) {
          time.now += TICK_MS;
          expect(await t.daemon.automationCron.tick()).toEqual(["demo"]);
        }
      },
      rows: () => t.daemon.core.automationRuns.list({ automationId: "demo", limit: 500 }),
    };
  }

  test("288 blocked ticks store one error run, and the list still shows the error", async () => {
    const d = await blockedDaemon();
    try {
      d.save(["crm"]);
      await d.ticks(288);
      const rows = d.rows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        status: "error", triggerKind: "cron", startedAt: "2026-01-01T00:05:00.000Z",
        error: "required MCP server(s) not registered on this pod (test-pod): crm",
      });
      const list = await d.t.rpc("automations.list");
      expect(list.items[0]).toMatchObject({ lastRunStatus: "error", lastRunAt: "2026-01-01T00:05:00.000Z", recentErrorCount: 1 });
    } finally {
      await d.t.stop();
    }
  });

  test("records again only when the set of missing servers changes, and resumes once they are registered", async () => {
    const d = await blockedDaemon();
    try {
      d.save(["crm", "db"]);
      await d.ticks(3);
      d.save(["db", "crm"]); // same set, other order
      await d.ticks(3);
      expect(d.rows().map((r) => r.error)).toEqual([expect.stringContaining(": crm, db")]);

      d.t.daemon.mcpClients.register(server("crm"));
      await d.ticks(3);
      expect(d.rows().map((r) => r.error)).toEqual([expect.stringMatching(/: db$/), expect.stringContaining(": crm, db")]);

      d.t.daemon.mcpClients.register(server("db"));
      await d.ticks(2);
      expect(d.rows().map((r) => r.status)).toEqual(["ok", "ok", "error", "error"]);

      // Blocked again after a success is a new state change.
      d.t.daemon.mcpClients.remove("db");
      await d.ticks(3);
      expect(d.rows().map((r) => r.status)).toEqual(["error", "ok", "ok", "error", "error"]);
    } finally {
      await d.t.stop();
    }
  });

  test("a daemon restart does not record the same reason again", async () => {
    const first = await blockedDaemon();
    try {
      first.save(["crm"]);
      await first.ticks(2);
      expect(first.rows()).toHaveLength(1);
    } finally {
      await first.t.stop();
    }
    const second = await blockedDaemon(first.dataDir, first.time);
    try {
      await second.ticks(3);
      expect(second.rows()).toHaveLength(1);
      second.t.daemon.mcpClients.register(server("crm"));
      await second.ticks(1);
      expect(second.rows().map((r) => r.status)).toEqual(["ok", "error"]);
    } finally {
      await second.t.stop();
    }
  });

  test("manual and webhook runs still check and record the error every time", async () => {
    const d = await blockedDaemon();
    try {
      d.save(["crm"]);
      await d.ticks(2);
      for (let i = 0; i < 2; i++) {
        d.time.now += 1_000;
        const { run } = await d.t.rpc("automations.run", { id: "demo" });
        expect(run).toMatchObject({ status: "error", triggerKind: "manual", error: expect.stringContaining("crm") });
      }
      d.time.now += 1_000;
      const hook = await d.t.daemon.automationRunner.run("demo", { trigger: { kind: "webhook", eventId: "evt_1" } });
      expect(hook).toMatchObject({ status: "error", triggerKind: "webhook" });
      expect(d.rows()).toHaveLength(4);
      await d.ticks(2); // the newest row already gives this reason
      expect(d.rows()).toHaveLength(4);
    } finally {
      await d.t.stop();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* HubClient                                                                    */
/* -------------------------------------------------------------------------- */

const IDENTITY: HubIdentity = {
  hubId: "hub_1", userId: "usr_1", email: "dev@example.com", name: "Dev", role: "member",
  gitUserRepoUrl: "", gitOrgRepoUrl: "", allowedProviders: ["anthropic", "openai"],
};

function queued(seq: number, topic: string): HubQueuedEvent {
  return { seq, id: `evt_${seq}`, topic, source: "github", webhookId: newId("hubWebhook") as HubWebhookId, payload: { n: seq }, headers: {}, receivedAt: "2026-12-11T00:00:00Z" };
}

function fakeHub(events: HubQueuedEvent[], claims: Record<string, boolean> = {}) {
  const requests: { method: string; path: string; body?: any; auth?: string | null }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const auth = new Headers(init?.headers).get("authorization");
    requests.push({ method: init?.method ?? "GET", path: url.pathname + url.search, body, auth });
    if (auth !== "Bearer hk_test_key_123") return new Response("nope", { status: 401 });
    if (url.pathname === "/api/me") return Response.json(IDENTITY);
    if (url.pathname === "/api/webhooks") return Response.json({ webhooks: [{ id: newId("hubWebhook"), name: "CI", kind: "generic", url: "https://hub.test/webhooks/x", enabled: true, defaultTopic: "ci", createdAt: "2026-12-11T00:00:00Z", updatedAt: "2026-12-11T00:00:00Z" }] });
    if (url.pathname === "/api/events/poll") {
      const after = Number(url.searchParams.get("afterSeq"));
      const limit = Number(url.searchParams.get("limit"));
      return Response.json({ events: events.filter((e) => e.seq > after).slice(0, limit) });
    }
    const claim = /^\/api\/events\/([^/]+)\/claim$/.exec(url.pathname);
    if (claim) return Response.json({ claimed: claims[`${claim[1]} ${body.handler}`] ?? true });
    return Response.json({ ok: true });
  }) as typeof fetch;
  return { requests, fetchImpl };
}

function hubSetup(events: HubQueuedEvent[] = [], opts: { claims?: Record<string, boolean>; automations?: ReturnType<typeof manifestOut>[] } = {}) {
  const core = newCore();
  const secrets = new SecretStore(undefined, { HUB_KEY: "hk_test_key_123" });
  const hub = fakeHub(events, opts.claims);
  let now = 1_000_000;
  const ran: { automationId: string; eventId: string }[] = [];
  const client = new HubClient({
    core,
    secrets,
    fetch: hub.fetchImpl,
    now: () => now,
    listAutomations: () => opts.automations ?? [],
    runWebhookAutomation: async (m, e) => {
      ran.push({ automationId: m.id, eventId: e.id });
    },
  });
  return { core, client, hub, ran, advance: (ms: number) => (now += ms) };
}

function manifestOut(id: string, topicPattern: string, updatedAt?: string) {
  return { ...(updatedAt && { updatedAt }), id, name: id, description: "", kind: "headless" as const, scope: "personal" as const, version: "1.0.0", enabled: true,
    triggers: [{ kind: "webhook" as const, topicPattern }], requiredMcps: [],
    budget: { maxMcpCalls: 20, maxCallsPerTool: 5, maxDurationMs: 30_000, maxRowsReturned: 5_000, blockOnNPlusOne: false },
    entryFile: "index.ts", tags: [] };
}

describe("HubClient", () => {
  test("topic globs: * one segment, ** many, exact", () => {
    expect(topicMatches("github.pull_request.*", "github.pull_request.opened")).toBe(true);
    expect(topicMatches("github.*", "github.pull_request.opened")).toBe(false);
    expect(topicMatches("github.**", "github.pull_request.opened")).toBe(true);
    expect(topicMatches("**", "anything.at.all")).toBe(true);
    expect(topicMatches("github.pull_*.opened", "github.pull_request.opened")).toBe(true);
    expect(topicMatches("stripe.charge.failed", "stripe.charge.failed")).toBe(true);
    expect(topicMatches("stripe.charge.failed", "stripe.charge.succeeded")).toBe(false);
  });

  test("token bucket refills evenly", () => {
    let t = 0;
    const b = new TokenBucket(6, () => t);
    for (let i = 0; i < 6; i++) expect(b.take()).toBe(true);
    expect(b.take()).toBe(false);
    t += 10_000;
    expect(b.available()).toBe(1);
  });

  test("configure + /api/me + test connection; deviceId is local and stable", async () => {
    const { client, core, hub } = hubSetup();
    expect(client.getStatus()).toMatchObject({ configured: false, connected: false });
    const deviceId = client.deviceId();
    expect(deviceId).toMatch(/^dev_/);
    const status = await client.configure({ url: "https://hub.test/", apiKeyRef: "env:HUB_KEY", enabled: true });
    expect(status).toMatchObject({ configured: true, connected: true, identity: { userId: "usr_1" }, config: { deviceId } });
    expect(core.settings.get<Record<string, unknown>>(HUB_SETTING_KEY, {})).not.toHaveProperty("deviceId");
    expect(hub.requests.at(-1)).toMatchObject({ path: "/api/me", auth: "Bearer hk_test_key_123" });

    const bad = await client.testConnection({ apiKeyRef: "env:MISSING" });
    expect(bad).toMatchObject({ ok: false, error: expect.stringContaining("env:MISSING") });
    const good = await client.testConnection();
    expect(good).toMatchObject({ ok: true, identity: { email: "dev@example.com" } });
    expect(good.latencyMs).toBeGreaterThanOrEqual(0);
  });

  test("a saved key is never sent to another Hub's address", async () => {
    const { client, hub } = hubSetup();
    await client.configure({ url: "https://hub.test", apiKeyRef: "env:HUB_KEY", enabled: true });
    hub.requests.length = 0;
    const typed = { url: "https://typed.example", enabled: true };
    expect(await client.testConnection(typed)).toMatchObject({ ok: false, error: expect.stringContaining("Enter the API key for typed.example") });
    await expect(client.configure(typed)).rejects.toThrow("belongs to hub.test");
    // Nor by way of an empty address.
    await client.configure({ url: "", enabled: false });
    await expect(client.configure(typed)).rejects.toThrow("Enter the API key for typed.example");
    expect(hub.requests).toEqual([]);
    expect(client.getConfig().url).toBe("");

    // With a key of its own it is used, and the same Hub needs none.
    expect(await client.testConnection({ ...typed, apiKeyRef: "env:HUB_KEY" })).toMatchObject({ ok: true });
    await client.configure({ url: "https://hub.test", apiKeyRef: "env:HUB_KEY", enabled: true });
    expect(await client.configure({ url: "https://hub.test/" })).toMatchObject({ connected: true });
  });

  test("event poll: glob match, each automation once per event, ack, and per-minute throttling", async () => {
    const events = [
      queued(1, "github.pull_request.opened"),
      queued(2, "stripe.charge.failed"),
      queued(3, "github.pull_request.closed"),
      queued(4, "github.issue.opened"),
      queued(5, "github.pull_request.opened"),
    ];
    const { client, hub, ran, advance, core } = hubSetup(events, {
      claims: { "evt_3 pr": false },
      automations: [manifestOut("pr", "github.pull_request.*"), manifestOut("all-gh", "github.**"), manifestOut("made-later", "github.**", "2026-12-12T00:00:00Z")],
    });
    await client.configure({ url: "https://hub.test", apiKeyRef: "env:HUB_KEY", enabled: true, maxEventsPerMinute: 3, maxEventsPerBatch: 10 });

    expect(await client.pollEvents()).toBe(3);
    // made-later is newer than every event, so it runs on none.
    // evt_1 → pr (claimed) + all-gh; evt_2 → nothing; evt_3 → another computer has pr, all-gh runs.
    expect(ran).toEqual([
      { automationId: "pr", eventId: "evt_1" },
      { automationId: "all-gh", eventId: "evt_1" },
      { automationId: "all-gh", eventId: "evt_3" },
    ]);
    expect(hub.requests.find((r) => r.path.startsWith("/api/events/poll"))?.path).toContain("limit=3");
    expect(hub.requests.filter((r) => r.path.endsWith("/claim")).map((r) => `${r.path.split("/")[3]} ${r.body.handler}`)).toEqual(["evt_1 pr", "evt_1 all-gh", "evt_3 pr", "evt_3 all-gh"]);
    expect(hub.requests.find((r) => r.path === "/api/events/ack")?.body).toMatchObject({ lastSeq: 3, deviceId: client.deviceId() });
    expect(core.settings.get("local.hub.lastEventSeq", 0)).toBe(3);

    // Bucket drained: a wake-up burst does not process more until tokens refill.
    expect(await client.pollEvents()).toBe(0);
    advance(20_000);
    expect(await client.pollEvents()).toBe(1);
    advance(60_000);
    expect(await client.pollEvents()).toBe(1);
    expect(client.getStatus().queuedEventsProcessed).toBe(5);
    expect(ran.map((r) => r.eventId)).toEqual(["evt_1", "evt_1", "evt_3", "evt_4", "evt_5", "evt_5"]);
  });

  test("dictation proxy override", async () => {
    const { client } = hubSetup();
    await client.configure({ url: "https://hub.test", apiKeyRef: "env:HUB_KEY", enabled: true });
    expect(client.getDictationProxyOverride("sarvam")).toBeUndefined();
    await client.configure({ proxyDictation: true });
    expect(client.getDictationProxyOverride("sarvam")).toEqual({ baseUrl: "https://hub.test/proxy/dictation/sarvam", apiKey: "hk_test_key_123" });
    expect(client.getDictationProxyOverride("groq")).toEqual({ baseUrl: "https://hub.test/proxy/dictation/groq/v1", apiKey: "hk_test_key_123" });
    expect(topicMatches("noscrubs/scrubber.deactivated", "noscrubs.scrubber.deactivated")).toBe(true);
    expect(topicMatches("noscrubs/*", "noscrubs.scrubber")).toBe(true);
  });

  test("DictationService sends Groq transcription through the hub proxy", async () => {
    const urls: { url: string; auth: string | null }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      urls.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") });
      return Response.json({ text: "hello world" });
    }) as typeof fetch;
    const core = newCore();
    const dictation = new DictationService({
      core, secrets: new SecretStore(undefined, {}), env: {}, fetch: fetchImpl, retryDelayMs: 1,
      getHubProxyOverride: (p) => ({ baseUrl: `https://hub.test/proxy/dictation/${p}`, apiKey: "hk_test_key_123" }),
    });
    expect(dictation.getStatus().providers.find((p) => p.id === "groq")?.available).toBe(true);
    const res = await dictation.transcribe({ audioBase64: Buffer.from("abc").toString("base64"), provider: "groq", rawOnly: true });
    expect(res.rawText).toBe("hello world");
    expect(urls[0]).toEqual({ url: "https://hub.test/proxy/dictation/groq/audio/transcriptions", auth: "Bearer hk_test_key_123" });
  });

  test("issues are redacted, stored, and synced when connected", async () => {
    const { client, core, hub } = hubSetup();
    const offline = await client.createIssue({ kind: "helm_bug", severity: "low", title: "offline", description: "token sk-abcdefghijklmnop" });
    expect(offline.syncedToHub).toBe(false);
    expect(offline.description).not.toContain("abcdefghijklmnop");
    await client.configure({ url: "https://hub.test", apiKeyRef: "env:HUB_KEY", enabled: true });
    const issue = await client.createIssue({
      kind: "backend_n_plus_one", severity: "high", title: "orders N+1", description: "Authorization: Bearer abcdef0123456789xyz",
      mcpServerId: "db", mcpTool: "list_orders",
      attachments: [{ name: "log.txt", content: "key=hk_live_abcdef123456 and sk-ant-0123456789abcdef" }],
    });
    expect(issue.syncedToHub).toBe(true);
    expect(core.issues.get(offline.id)?.syncedToHub).toBe(true);
    const uploaded = hub.requests.filter((r) => r.path === "/api/issues").map((r) => JSON.stringify(r.body));
    expect(uploaded).toHaveLength(2);
    for (const body of uploaded) {
      expect(body).not.toContain("abcdef0123456789xyz");
      expect(body).not.toContain("hk_live_abcdef123456");
      expect(body).not.toContain("0123456789abcdef\"");
    }
    expect(redactSecrets("Bearer abcdefghijkl sk-abcdefghijkl hk_abcdefgh")).toBe("Bearer [redacted] sk-[redacted] hk_[redacted]");
  });

  test("automation git sync logs once when it begins to fail and once when it works again", async () => {
    const core = newCore();
    const secrets = new SecretStore(undefined, { HUB_KEY: "hk_test_key_123" });
    const hub = fakeHub([]);
    const logs: { level: string; msg: string }[] = [];
    const notices: string[] = [];
    let failing = true;
    const logger = {
      debug: () => {},
      info: (msg: string) => logs.push({ level: "info", msg }),
      warn: (msg: string) => logs.push({ level: "warn", msg }),
      error: (msg: string) => logs.push({ level: "error", msg }),
    };
    const client = new HubClient({
      core,
      secrets,
      fetch: hub.fetchImpl,
      logger: logger as never,
      syncAutomations: async () => failing
        ? { ok: false, personal: { pulled: false, pushed: false, error: "merge failed" }, shared: { pulled: true, pushed: false } }
        : { ok: true, personal: { pulled: true, pushed: true }, shared: { pulled: true, pushed: false }, notices: ["Kept local copy"] },
      onSyncNotice: (m) => notices.push(m),
    });
    await client.configure({ url: "https://hub.test", apiKeyRef: "env:HUB_KEY", enabled: true });

    // Repeated 30s failures only log once.
    await client.syncNow();
    await client.syncNow();
    await client.syncNow();
    expect(logs.filter((l) => l.msg.includes("hub automation git sync"))).toEqual([
      { level: "warn", msg: "hub automation git sync incomplete" },
    ]);

    // Recovery logs once and forwards sync notices.
    failing = false;
    await client.syncNow();
    await client.syncNow();
    expect(logs.filter((l) => l.msg === "hub automation git sync recovered")).toHaveLength(1);
    expect(notices).toEqual(["Kept local copy", "Kept local copy"]);

    // Failing again later logs one new warning line.
    failing = true;
    await client.syncNow();
    await client.syncNow();
    expect(logs.filter((l) => l.msg === "hub automation git sync incomplete")).toHaveLength(2);
  });
});

/* -------------------------------------------------------------------------- */
/* Daemon RPC + agent tools                                                     */
/* -------------------------------------------------------------------------- */

describe("daemon RPC", () => {
  test("automations.*, issues.*, hub.* and helm_report_issue / helm_hub_info", async () => {
    const t = await startDaemon();
    try {
      const saved = await t.rpc("automations.save", {
        manifest: { id: "hello", name: "Hello", kind: "headless" },
        code: "export async function run(ctx) { await ctx.kv.set('k', ctx.input.n); return { n: ctx.input.n } }",
      });
      expect(saved.source.manifest).toMatchObject({ id: "hello", scope: "personal" });
      const bad = await t.rpcRaw("automations.save", { manifest: { id: "bad", name: "Bad", kind: "headless" }, code: "export function run( {" });
      expect(bad.body).toMatchObject({ ok: false, error: { code: "bad_request" } });

      const run = await t.rpc("automations.run", { id: "hello", input: { n: 5 } });
      expect(run.run).toMatchObject({ status: "ok", resultJson: { n: 5 }, triggerKind: "manual" });
      const list = await t.rpc("automations.list");
      expect(list.items).toEqual([expect.objectContaining({ manifest: expect.objectContaining({ id: "hello" }), lastRunStatus: "ok" })]);
      expect((await t.rpc("automations.get", { id: "hello" })).source.code).toContain("ctx.kv.set");
      expect((await t.rpc("automations.runs", { automationId: "hello" })).items).toHaveLength(1);
      expect((await t.rpc("automations.toggle", { id: "hello", enabled: false })).manifest.enabled).toBe(false);

      await t.rpc("automations.save", {
        manifest: { id: "ui-demo", name: "UI", kind: "ui" },
        code: `export function render(ctx) { return { title: "T" + (ctx.params.p ?? ""), blocks: [{ type: "markdown", content: "hi" }] } }
               export function onAction(a, payload) { return { title: "acted " + a, blocks: [] } }`,
      });
      const ui = await t.rpc("automations.renderUi", { id: "ui-demo", params: { p: "!" } });
      expect(ui).toMatchObject({ mode: "structured", spec: { title: "T!" } });
      const acted = await t.rpc("automations.runUiAction", { id: "ui-demo", action: "go", payload: {} });
      expect(acted.spec.title).toBe("acted go");

      expect((await t.rpc("automations.publish", { id: "hello" })).manifest.scope).toBe("shared");
      const del = await t.rpcRaw("automations.delete", { id: "hello" });
      expect(del.body).toMatchObject({ ok: false, error: { code: "forbidden" } });
      expect(await t.rpc("automations.delete", { id: "ui-demo" })).toEqual({ deleted: true });

      const created = await t.rpc("issues.create", { kind: "slow_tool", severity: "medium", title: "slow", description: "Bearer abcdefghijklmnop" });
      expect(created.issue).toMatchObject({ status: "open", syncedToHub: false, description: "Bearer [redacted]" });
      expect((await t.rpc("issues.updateStatus", { id: created.issue.id, status: "resolved" })).issue.status).toBe("resolved");
      expect((await t.rpc("issues.list", { status: ["resolved"] })).items).toHaveLength(1);

      const reported = await t.rpc("tools.call", {
        name: "helm_report_issue",
        arguments: { kind: "backend_n_plus_one", severity: "high", title: "N+1 in list_orders", description: "uses sk-proj-abcdefghijklmnopqrst", mcpServerId: "db" },
      });
      expect(reported.status).toBe("ok");
      expect(JSON.stringify(reported.output)).not.toContain("abcdefghijklmnopqrst");

      const status = await t.rpc("hub.status");
      expect(status).toMatchObject({ configured: false, connected: false, config: { enabled: false } });
      const tested = await t.rpc("hub.test", { config: { url: "" } });
      expect(tested).toMatchObject({ ok: false, identity: null });
      const configured = await t.rpc("hub.configure", { config: { maxEventsPerMinute: 12 } });
      expect(configured.config.maxEventsPerMinute).toBe(12);
      expect(await t.rpc("hub.syncNow")).toMatchObject({ eventsProcessed: 0 });

      const info = await t.rpc("tools.call", { name: "helm_hub_info", arguments: {} });
      expect(info.output).toMatchObject({ connected: false, webhooks: [], mcpServers: [] });
    } finally {
      await t.stop();
    }
  });

  test("a connected Hub tells the agent about the owner's webhooks", async () => {
    const hub = fakeHub([]);
    const passthrough = globalThis.fetch;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).startsWith("https://hub.test") ? hub.fetchImpl(input, init) : passthrough(input, init)) as typeof fetch;
    const t = await startDaemon({ fetch: fetchImpl, env: { HUB_KEY: "hk_test_key_123", ANTHROPIC_API_KEY: "own-key" } });
    try {
      await t.rpc("hub.configure", { config: { url: "https://hub.test", apiKeyRef: "env:HUB_KEY", enabled: true } });
      expect((await t.rpc("hub.status")).connected).toBe(true);
      const info = await t.rpc("tools.call", { name: "helm_hub_info", arguments: {} });
      expect(info.output.webhooks).toEqual([{ name: "CI", kind: "generic", url: "https://hub.test/webhooks/x", enabled: true, topic: "ci" }]);
      const thread = t.daemon.core.ensureRoleMainThread(t.daemon.core.getDefaultRoleId()!);
      t.daemon.core.replyToThread(thread.id, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "hi" });
      t.daemon.core.startRun({ agentId: t.daemon.core.getDefaultRoleId()!, threadId: thread.id });
      for (let i = 0; i < 100 && t.llm.requests.length === 0; i++) await Bun.sleep(10);
      const system = t.llm.requests[0]?.system ?? "";
      expect(system).toContain("## Apps & Automations (Anti-N+1 Guidelines)");
      expect(system).toContain("the owner's own webhooks");
    } finally {
      await t.stop();
    }
  });

  test("agents see MCP inventory in the prompt, get clear access errors, and verify UI automations with helm_automation_render", async () => {
    const t = await startDaemon();
    try {
      await t.rpc("mcp.servers.register", { id: "noscrubs", name: "NoScrubs", transport: "http", url: "https://api.noscrubs.test/mcp", oauth: { enabled: true } });
      const mainId = t.daemon.core.getDefaultRoleId()!;
      const main = t.daemon.core.getRole(mainId)!;
      expect(main.allowedMcpServers).toEqual(["*"]);

      // Main sees the server (sign-in required) and may call it.
      const info = await t.rpc("tools.call", { name: "helm_hub_info", arguments: {}, asRole: mainId });
      expect(info.output.mcpServers).toEqual([
        { id: "noscrubs", name: "NoScrubs", transport: "http", auth: "sign-in required", oauthState: "disconnected", access: "allowed" },
      ]);

      const thread = t.daemon.core.ensureRoleMainThread(mainId);
      t.daemon.core.replyToThread(thread.id, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "build me an orders dashboard" });
      t.daemon.core.startRun({ agentId: mainId, threadId: thread.id });
      for (let i = 0; i < 100 && t.llm.requests.length === 0; i++) await Bun.sleep(10);
      const system = t.llm.requests[0]?.system ?? "";
      expect(system).toContain("## Apps & Automations");
      expect(system).toContain("- noscrubs (NoScrubs, http): auth sign-in required [disconnected]; agent access allowed");
      expect(t.daemon.tools.forRole(main).map((x) => x.name)).toEqual(expect.arrayContaining(["mcp_list_tools", "mcp_call", "helm_automation_render"]));

      // Helm narrowed to no servers gets a direct diagnosis, not an auth error.
      const scoped = t.daemon.core.upsertRole({ role: { ...helmAgentTemplate(), allowedMcpServers: [] } }).role;
      const listed = await t.rpc("tools.call", { name: "mcp_list_tools", arguments: {}, asRole: scoped.id });
      expect(listed.output.servers.noscrubs).toEqual({ error: "not_allowed_for_agent", message: mcpAccessDeniedMessage("helm", ["noscrubs"]) });
      const called = await t.rpc("tools.call", { name: "mcp_call", arguments: { server: "noscrubs", tool: "orders_list" }, asRole: scoped.id });
      expect(called).toMatchObject({ status: "error", error: mcpAccessDeniedMessage("helm", ["noscrubs"]) });
      t.daemon.core.upsertRole({ role: helmAgentTemplate() });

      // helm_automation_render: live render with real rows, honoring allowedMcpServers.
      (t.daemon.mcpClients as unknown as { callTool: () => Promise<McpCallResult> }).callTool = async () => json([{ id: "o1", total: 42 }]);
      await t.rpc("tools.call", {
        name: "helm_automation_save",
        asRole: mainId,
        arguments: {
          manifest: { id: "orders", name: "Orders", kind: "ui", uiMode: "structured", requiredMcps: ["noscrubs"] },
          code: `export async function render(ctx) {
            const rows = await ctx.mcp.call("noscrubs", "orders_list", { limit: ctx.input.limit ?? 10 });
            return { title: "Orders", blocks: [{ type: "table", columns: [{ key: "id", label: "Order" }], rows }] };
          }`,
        },
      });
      const rendered = await t.rpc("tools.call", { name: "helm_automation_render", arguments: { id: "orders", params: { limit: 5 } }, asRole: mainId });
      expect(rendered.status).toBe("ok");
      expect(rendered.output).toMatchObject({ mode: "structured", error: null, spec: { title: "Orders", blocks: [{ type: "table", rows: [{ id: "o1", total: 42 }] }] } });
      expect(rendered.output.telemetry.mcpCalls).toBe(1);
      expect(rendered.output.runId).toBeTruthy();

      t.daemon.core.upsertRole({ role: { ...helmAgentTemplate(), allowedMcpServers: [] } });
      const blocked = await t.rpc("tools.call", { name: "helm_automation_render", arguments: { id: "orders" }, asRole: scoped.id });
      expect(blocked.output.error).toBe(mcpAccessDeniedMessage("helm", ["noscrubs"]));
    } finally {
      await t.stop();
    }
  });
});
