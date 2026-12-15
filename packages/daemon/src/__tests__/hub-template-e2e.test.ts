import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HubMasterTemplateInput, HubTemplateChecklistItem } from "@helm/protocol";
// A real Helm Hub, imported by path so the daemon keeps no package dependency on @helm/hub.
import { createHubServer, type HubServer } from "../../../hub/src/server";
import { TEMPLATE_FACT_ENTITY } from "../hub/template";
import { cleanupDirs, startDaemon, type TestDaemon } from "./helpers";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  cleanupDirs();
});

const TEMPLATE: HubMasterTemplateInput = {
  version: "2.1.0",
  name: "Acme Onboarding",
  description: "Starter bundle for every Acme pod",
  webApps: [
    { id: "chat", name: "Team Chat", url: "https://chat.example.com/app", showInTray: true, silentNotifications: true },
    { id: "docs", name: "Docs", url: "https://DOCS.example.com/" },
  ],
  agents: [
    { slug: "triage", name: "Triage", description: "Routes inbound work", systemPrompt: "You triage requests.", setAsDefault: true },
    { slug: "reviewer", name: "Reviewer", systemPrompt: "You review pull requests.", provider: "anthropic", model: "claude-sonnet-5-5", allowedMcpServers: ["tracker"] },
  ],
  routingRules: [{ id: "prs", name: "PRs → Reviewer", source: "github", pattern: "acme/**", targetAgentSlug: "reviewer", priority: 7 }],
  mcpServers: [
    {
      id: "tracker", name: "Tracker", transport: "http", url: "https://mcp.example.com/mcp",
      requiredSecrets: [{ key: "tracker_token", label: "Tracker API token", hint: "Settings → API", target: "header", name: "Authorization", prefix: "Bearer " }],
    },
    {
      id: "local-db", name: "Local DB", transport: "stdio", command: "db-mcp", args: ["--readonly"],
      requiredSecrets: [{ key: "db_password", label: "Database password", target: "env", name: "DB_PASSWORD" }],
    },
  ],
  recommendedHarnesses: [
    { id: "git", name: "Git", command: "git", installHint: "Install git" },
    { id: "fancy", name: "Fancy CLI", command: "fancy-cli", installHint: "brew install fancy-cli", required: true },
  ],
  memory: {
    facts: [
      { id: "deploys", content: "Deploys happen Tuesdays and Thursdays.", tags: ["ops"] },
      { id: "reviews", content: "Every PR needs one approving review." },
    ],
    workingBlocks: [{ id: "glossary", title: "Acme glossary", content: "ACV = annual contract value" }],
  },
  dictation: {
    defaultProvider: "groq",
    defaultPolishProvider: "anthropic",
    defaultPolishModel: "claude-haiku-5-5",
    proxyViaHub: true,
    dictionaryWords: ["Helm", "Kubernetes", "Terraform", "helm"],
    snippets: [{ trigger: "my standup", expansion: "Yesterday / Today / Blockers" }],
  },
  pinnedSharedAutomations: ["deploy-alert"],
  onboardingSteps: [
    { id: "chat-login", title: "Sign in to Team Chat", kind: "web_app", refId: "chat" },
    { id: "tracker-token", title: "Add your Tracker token", kind: "secret", refId: "tracker_token" },
    { id: "tracker-mcp", title: "Tracker MCP ready", kind: "mcp", refId: "tracker" },
    { id: "fancy", title: "Install Fancy CLI", kind: "harness", refId: "fancy" },
    { id: "mic", title: "Allow microphone access", kind: "permission" },
  ],
};

async function hubCall(hub: HubServer, method: string, path: string, key: string | undefined, body?: unknown) {
  const res = await fetch(`${hub.ctx.publicUrl}${path}`, {
    method,
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
}

async function until<T>(fn: () => T | undefined | false, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await Bun.sleep(20);
  }
}

const byId = (items: HubTemplateChecklistItem[], id: string) => items.find((i) => i.id === id);

describe("Helm Hub ↔ daemon (live end-to-end)", () => {
  test("master template apply + idempotency, live checklist, webhook → automation → telemetry, and issue upload", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "helm-hub-e2e-"));
    dirs.push(dataDir);
    const hub = createHubServer({ dataDir, env: {}, log: () => {} });
    hub.listen(0);
    let t: TestDaemon | undefined;
    try {
      // -- Hub: a member + an org Master Template published by the admin.
      const created = await hubCall(hub, "POST", "/api/admin/users", hub.adminKey, { email: "dev@acme.test", name: "Dev" });
      expect(created.status).toBe(201);
      const memberKey = created.json.apiKey.key as string;
      const webhookToken = created.json.user.webhookToken as string;
      const userId = created.json.user.id as string;
      expect((await hubCall(hub, "PUT", "/api/admin/template", memberKey, TEMPLATE)).status).toBe(403);
      expect((await hubCall(hub, "PUT", "/api/admin/template", hub.adminKey, TEMPLATE)).status).toBe(200);

      // -- Daemon with pre-existing user state the template must respect.
      t = await startDaemon({ env: { HUB_KEY: memberKey }, which: (cmd) => (cmd === "git" ? "/usr/bin/git" : null) });
      const d = t;
      const core = d.daemon.core;
      await d.rpc("browser.apps.upsert", { app: { id: "my-docs", name: "My Docs", url: "https://docs.example.com" } });
      await d.rpc("dictation.set", { config: { dictionary: ["kubernetes"] } });

      // Not connected yet: get reports the error instead of throwing; apply refuses.
      const offline = await d.rpc("hub.template.get");
      expect(offline).toMatchObject({ template: null, appliedVersion: null, checklist: [], error: expect.stringContaining("not connected") });
      expect((await d.rpcRaw("hub.template.apply", {})).body).toMatchObject({ ok: false, error: { code: "unavailable" } });

      const status = await d.rpc("hub.configure", { config: { url: hub.ctx.publicUrl, apiKeyRef: "env:HUB_KEY", enabled: true } });
      expect(status).toMatchObject({ connected: true, identity: { email: "dev@acme.test" } });

      // -- Live checklist before applying anything.
      const before = await d.rpc("hub.template.get");
      expect(before).toMatchObject({ template: { name: "Acme Onboarding", version: "2.1.0" }, appliedVersion: null, error: null });
      const c0 = before.checklist as HubTemplateChecklistItem[];
      expect(byId(c0, "chat-login")).toMatchObject({ done: false, kind: "web_app" });
      expect(byId(c0, "tracker-token")).toMatchObject({ done: false, kind: "secret", refId: "tracker_token", detail: expect.stringContaining("Settings → API") });
      expect(byId(c0, "tracker-mcp")).toMatchObject({ done: false, detail: expect.stringContaining("register") });
      expect(byId(c0, "fancy")).toMatchObject({ done: false, detail: "brew install fancy-cli" });
      expect(byId(c0, "mic")).toMatchObject({ done: false, kind: "permission" });
      // Auto-generated rows: the db secret and the git harness (tracker_token / fancy are covered by explicit steps).
      expect(byId(c0, "secret:db_password")).toMatchObject({ done: false, kind: "secret", refId: "db_password" });
      expect(byId(c0, "harness:git")).toMatchObject({ done: true, kind: "harness" });
      expect(byId(c0, "secret:tracker_token")).toBeUndefined();
      expect(byId(c0, "harness:fancy")).toBeUndefined();
      expect(byId(c0, "automation:deploy-alert")).toMatchObject({ done: false, kind: "automation" });

      // -- Dry run: counts only, nothing written.
      const expected = {
        appliedVersion: "2.1.0", addedWebApps: 1, addedAgents: 2, addedRoutingRules: 1, addedMcpServers: 2,
        addedMemoryItems: 3, addedDictionaryWords: 2, addedSnippets: 1,
      };
      const dry = (await d.rpc("hub.template.apply", { dryRun: true })).result;
      expect(dry).toMatchObject({ ...expected, dryRun: true });
      expect(core.roles.getBySlug("triage")).toBeUndefined();
      expect((await d.rpc("browser.apps.list")).apps.map((a: { id: string }) => a.id)).toEqual(["my-docs"]);
      expect((await d.rpc("mcp.servers.list")).servers).toEqual([]);
      expect((await d.rpc("hub.template.get")).appliedVersion).toBeNull();

      // -- Apply for real.
      const first = (await d.rpc("hub.template.apply", {})).result;
      expect(first).toMatchObject({ ...expected, dryRun: false });
      expect(first.skippedExisting).toBe(3); // docs (same URL), kubernetes, helm (dupe)
      expect(first.checklist.some((i: HubTemplateChecklistItem) => i.kind === "error")).toBe(false);

      const apps = (await d.rpc("browser.apps.list")).apps;
      expect(apps.map((a: { id: string }) => a.id).sort()).toEqual(["chat", "my-docs"]);
      expect(apps.find((a: { id: string }) => a.id === "chat")).toMatchObject({ showInDock: true, silentNotifications: true });

      const triage = core.roles.getBySlug("triage")!;
      const reviewer = core.roles.getBySlug("reviewer")!;
      expect(triage).toMatchObject({ name: "Triage", systemInstructions: "You triage requests.", kind: "permanent" });
      expect(reviewer.modelConfig).toMatchObject({ provider: "anthropic", model: "claude-sonnet-5-5" });
      expect(reviewer.allowedMcpServers).toEqual(["tracker"]);
      expect(core.getDefaultRoleId()).toBe(triage.id);
      expect(core.listRoutingRules().rules.find((r) => r.name === "PRs → Reviewer")).toMatchObject({
        source: "github", matchPattern: "acme/**", targetRoleId: reviewer.id, priority: 7, enabled: true,
      });

      const servers = (await d.rpc("mcp.servers.list")).servers as { id: string; headers: Record<string, string>; env: Record<string, string>; args: string[]; registeredBy: string }[];
      const tracker = servers.find((s) => s.id === "tracker")!;
      expect(tracker).toMatchObject({ headers: { Authorization: "Bearer ${secret:tracker_token}" }, registeredBy: "hub-template" });
      expect(servers.find((s) => s.id === "local-db")).toMatchObject({ env: { DB_PASSWORD: "secret:db_password" }, args: ["--readonly"] });

      expect(core.memory.getCurrentFacts({ entity: TEMPLATE_FACT_ENTITY }).map((f) => f.object).sort()).toEqual([
        "Deploys happen Tuesdays and Thursdays.", "Every PR needs one approving review.",
      ]);
      expect(core.memory.getWorkingBlock({ scope: "global", scopeId: "global", label: "Acme glossary" })?.content).toBe("ACV = annual contract value");

      const dict = (await d.rpc("dictation.get")).config;
      expect(dict.dictionary).toEqual(["kubernetes", "Helm", "Terraform"]);
      expect(dict.snippets).toEqual([{ trigger: "my standup", replacement: "Yesterday / Today / Blockers" }]);
      expect(dict).toMatchObject({ provider: "groq", polishProvider: "anthropic", polishModel: "claude-haiku-5-5" });
      expect((await d.rpc("hub.status")).config).toMatchObject({ proxyDictation: true, proxyLlm: true });
      expect((await d.rpc("hub.template.get")).appliedVersion).toBe("2.1.0");

      // -- User customizations and deletions survive a re-sync.
      core.upsertRole({ id: triage.id, role: { ...triage, name: "My Triage", systemInstructions: "Custom prompt" } });
      await d.rpc("browser.apps.delete", { id: "chat" });
      await d.rpc("dictation.set", { config: { dictionary: ["kubernetes", "Helm"], provider: "auto" } });
      await d.rpc("mcp.servers.remove", { id: "local-db" });
      await d.rpc("hub.configure", { config: { proxyDictation: false, proxyLlm: false } });

      const second = (await d.rpc("hub.template.apply", {})).result;
      expect(second).toMatchObject({
        addedWebApps: 0, addedAgents: 0, addedRoutingRules: 0, addedMcpServers: 0, addedMemoryItems: 0, addedDictionaryWords: 0, addedSnippets: 0,
      });
      expect(second.skippedExisting).toBeGreaterThan(first.skippedExisting);
      expect(core.roles.getBySlug("triage")).toMatchObject({ name: "My Triage", systemInstructions: "Custom prompt" });
      expect(core.roles.list().filter((r) => r.slug === "triage" || r.slug === "reviewer")).toHaveLength(2);
      expect((await d.rpc("browser.apps.list")).apps.map((a: { id: string }) => a.id)).toEqual(["my-docs"]);
      expect((await d.rpc("dictation.get")).config).toMatchObject({ dictionary: ["kubernetes", "Helm"], provider: "auto" });
      expect((await d.rpc("mcp.servers.list")).servers.map((s: { id: string }) => s.id)).toEqual(["tracker"]);
      expect((await d.rpc("hub.status")).config).toMatchObject({ proxyDictation: false, proxyLlm: false });
      expect(core.listRoutingRules().rules.filter((r) => r.name === "PRs → Reviewer")).toHaveLength(1);
      expect(core.memory.getCurrentFacts({ entity: TEMPLATE_FACT_ENTITY })).toHaveLength(2);
      expect(core.getDefaultRoleId()).toBe(triage.id);

      // -- Live checklist turns green as the user stores secrets (the raw value never leaves the secret store).
      await d.rpc("secrets.set", { name: "tracker_token", value: "trk_live_value" });
      const after = (await d.rpc("hub.template.get")).checklist as HubTemplateChecklistItem[];
      expect(byId(after, "tracker-token")).toMatchObject({ done: true, detail: "Saved as secret:tracker_token" });
      expect(byId(after, "tracker-mcp")).toMatchObject({ done: true });
      expect(byId(after, "chat-login")).toMatchObject({ done: false }); // the user removed it
      expect(byId(after, "secret:db_password")).toMatchObject({ done: false });
      expect(JSON.stringify(after)).not.toContain("trk_live_value");
      expect(JSON.stringify((await d.rpc("mcp.servers.list")).servers)).not.toContain("trk_live_value");
      expect(d.daemon.secrets.resolveRecord(tracker.headers)).toEqual({ Authorization: "Bearer trk_live_value" });

      // -- Webhook → hub queue → HubClient.pollEvents() → deterministic automation run → telemetry on the hub.
      await d.rpc("automations.save", {
        manifest: { id: "build-watch", name: "Build Watch", kind: "headless", triggers: [{ kind: "webhook", topicPattern: "ci.build.*" }] },
        code: "export async function run(ctx) { await ctx.kv.set('last', ctx.event.payload.branch); return { branch: ctx.event.payload.branch, topic: ctx.event.topic } }",
      });
      const hook = await fetch(`${hub.ctx.publicUrl}/hooks/${webhookToken}/ci/build/failed`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ branch: "main" }),
      });
      expect(hook.status).toBeLessThan(300);
      expect(await d.daemon.hubClient.pollEvents()).toBe(1);
      const runs = (await d.rpc("automations.runs", { automationId: "build-watch" })).items;
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ status: "ok", triggerKind: "webhook", resultJson: { branch: "main", topic: "ci.build.failed" } });
      const reported = await until(() => hub.store.listRuns({ limit: 10 }).find((r) => r.runId === runs[0].runId));
      expect(reported).toMatchObject({ automationId: "build-watch", status: "ok", triggerKind: "webhook", userId });
      expect(await d.daemon.hubClient.pollEvents()).toBe(0); // acked

      // -- helm_report_issue: redacted locally, uploaded to the hub.
      const issue = await d.rpc("tools.call", {
        name: "helm_report_issue",
        arguments: { kind: "slow_tool", severity: "medium", title: "Tracker search is slow", description: "token sk-abcdefghijklmnopqrst took 9s", mcpServerId: "tracker" },
      });
      expect(issue.status).toBe("ok");
      const uploaded = await until(() => hub.store.listIssues({ limit: 10 }).find((i) => i.title === "Tracker search is slow"));
      expect(uploaded).toMatchObject({ kind: "slow_tool", mcpServerId: "tracker", userId });
      expect(uploaded.description).not.toContain("abcdefghijklmnopqrst");

      // An org without a template answers null (and apply reports not_found).
      expect((await hubCall(hub, "DELETE", "/api/admin/template", hub.adminKey)).json).toMatchObject({ deleted: true });
      expect(await d.rpc("hub.template.get")).toMatchObject({ template: null, checklist: [], appliedVersion: "2.1.0" });
      expect((await d.rpcRaw("hub.template.apply", {})).body).toMatchObject({ ok: false, error: { code: "not_found" } });
    } finally {
      await t?.stop();
      await hub.close();
    }
  }, 30_000);
  test("snapshot this pod → publish to the Hub (admins only) → another pod applies it", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "helm-hub-e2e-"));
    dirs.push(dataDir);
    const hub = createHubServer({ dataDir, env: {}, log: () => {} });
    hub.listen(0);
    let author: TestDaemon | undefined;
    let member: TestDaemon | undefined;
    try {
      const lead = await hubCall(hub, "POST", "/api/admin/users", hub.adminKey, { email: "lead@acme.test", role: "admin" });
      const dev = await hubCall(hub, "POST", "/api/admin/users", hub.adminKey, { email: "dev@acme.test" });
      author = await startDaemon({ env: { HUB_KEY: lead.json.apiKey.key } });
      await author.rpc("hub.configure", { config: { url: hub.ctx.publicUrl, apiKeyRef: "env:HUB_KEY", enabled: true, proxyDictation: true } });
      await author.rpc("browser.apps.upsert", { app: { id: "chat", name: "Team Chat", url: "https://chat.example.com" } });
      await author.rpc("dictation.set", { config: { dictionary: ["Terraform"] } });
      author.daemon.mcpClients.register({ id: "tracker", name: "Tracker", transport: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer ${secret:tracker_token}" } });

      const exported = await author.rpc("hub.template.export", { name: "Acme Snapshot", version: "3.0.0" });
      expect(exported.template).toMatchObject({ name: "Acme Snapshot", version: "3.0.0", webApps: [{ id: "chat" }], dictation: { dictionaryWords: ["Terraform"], proxyViaHub: true } });
      expect(exported.template.mcpServers[0].requiredSecrets[0]).toMatchObject({ key: "tracker_token", prefix: "Bearer " });
      expect(exported.counts).toMatchObject({ webApps: 1, mcpServers: 1, requiredSecrets: 1 });

      const published = await author.rpc("hub.template.publish", { template: exported.template });
      expect(published.template).toMatchObject({ name: "Acme Snapshot", version: "3.0.0" });
      expect(Date.parse(published.template.updatedAt)).toBeGreaterThan(0);
      expect((await hubCall(hub, "GET", "/api/template", dev.json.apiKey.key)).json.template).toEqual(published.template);

      // Members can snapshot (to copy JSON) but the hub refuses their publish.
      member = await startDaemon({ env: { HUB_KEY: dev.json.apiKey.key } });
      await member.rpc("hub.configure", { config: { url: hub.ctx.publicUrl, apiKeyRef: "env:HUB_KEY", enabled: true } });
      const denied = await member.rpcRaw("hub.template.publish", { template: exported.template });
      expect(denied.body).toMatchObject({ ok: false });
      expect(JSON.stringify(denied.body)).toContain("403");

      const applied = await member.rpc("hub.template.apply", {});
      expect(applied.result).toMatchObject({ appliedVersion: "3.0.0", addedWebApps: 1, addedMcpServers: 1, addedDictionaryWords: 1 });
    } finally {
      await author?.stop();
      await member?.stop();
      await hub.close();
    }
  }, 30_000);
});
