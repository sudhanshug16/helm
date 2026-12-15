import { afterEach, describe, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import { DEFAULT_FLAGSHIP_MODEL, HUB_TEMPLATE_APPLIED_KEY, HubConfigSchema, HubMasterTemplateSchema, McpServerConfig, type HubMasterTemplateInput } from "@helm/protocol";
import { WebAppsStore } from "../browser/web-apps";
import { DictationService } from "../dictation/service";
import {
  applyHubMasterTemplate, evaluateTemplateChecklist, exportHubMasterTemplate, exportMcpServer, fetchHubTemplate, normalizeTemplateUrl, publishHubTemplate, templateSecretRef,
  type HubTemplateDeps,
} from "../hub/template";
import { SecretStore } from "../secrets";
import { McpClientManager } from "../tools/mcp-client";

const cores: HelmCore[] = [];
afterEach(() => {
  for (const c of cores.splice(0)) c.close();
});

function setup(opts: { which?: (cmd: string) => string | null } = {}) {
  const core = new HelmCore({});
  cores.push(core);
  core.ensureDefaultMainAgent({ modelConfig: DEFAULT_FLAGSHIP_MODEL });
  const secrets = new SecretStore(undefined, {});
  const deps: HubTemplateDeps = {
    core,
    webApps: new WebAppsStore(core),
    mcp: new McpClientManager(secrets),
    secrets,
    dictation: new DictationService({ core, secrets, env: {} }),
    which: opts.which ?? (() => null),
  };
  return { core, secrets, deps };
}

const tpl = (input: HubMasterTemplateInput) => HubMasterTemplateSchema.parse(input);

describe("Hub Master Template engine", () => {
  test("schema defaults, URL normalization, and secret reference wiring", () => {
    expect(tpl({})).toMatchObject({ version: "1.0.0", name: "Workspace Template", webApps: [], dictation: { dictionaryWords: [], snippets: [] } });
    expect(HubMasterTemplateSchema.safeParse({ mcpServers: [{ id: "x", name: "X", transport: "http" }] }).success).toBe(false);
    expect(normalizeTemplateUrl("https://Example.COM/app/")).toBe(normalizeTemplateUrl("https://example.com/app"));
    expect(templateSecretRef({ key: "tok", prefix: "Bearer " })).toBe("Bearer ${secret:tok}");
    expect(templateSecretRef({ key: "tok" })).toBe("secret:tok");

    const secrets = new SecretStore(undefined, { ENV_TOKEN: "from-env" });
    expect(secrets.resolveMaybe("Bearer ${secret:tok}")).toBeUndefined();
    secrets.set("tok", "abc");
    expect(secrets.has("tok")).toBe(true);
    expect(secrets.resolveRecord({ a: "Bearer ${secret:tok}", b: "Token ${env:ENV_TOKEN}", c: "secret:tok", d: "plain" }))
      .toEqual({ a: "Bearer abc", b: "Token from-env", c: "abc", d: "plain" });
    // Raw credentials are still rejected; embedded references are accepted.
    const mcp = new McpClientManager(secrets);
    expect(() => mcp.register({ id: "raw", transport: "http", url: "https://x.test", headers: { Authorization: "Bearer raw-token" } })).toThrow("reference");
    expect(mcp.register({ id: "ok", transport: "http", url: "https://x.test", headers: { Authorization: "Bearer ${secret:tok}" } }).headers)
      .toEqual({ Authorization: "Bearer ${secret:tok}" });
  });

  test("dry run resolves rules to agents it would create; bad rules surface as checklist errors without blocking the rest", async () => {
    const { core, deps } = setup();
    const template = tpl({
      agents: [{ slug: "ops", name: "Ops", systemPrompt: "Run ops.", provider: "nope", model: "x" }],
      routingRules: [
        { id: "ok", name: "Alerts → Ops", source: "webhook", pattern: "**", targetAgentSlug: "ops" },
        { id: "ghost", name: "Ghost", source: "slack", pattern: "**", targetAgentSlug: "ghost" },
        { id: "bad-src", name: "Bad source", source: "carrier-pigeon", pattern: "**", targetAgentSlug: "ops" },
      ],
    });
    const dry = await applyHubMasterTemplate(template, deps, { dryRun: true });
    expect(dry).toMatchObject({ dryRun: true, addedAgents: 1, addedRoutingRules: 1 });
    expect(dry.checklist.filter((i) => i.kind === "error").map((i) => i.refId)).toEqual(["rule:ghost", "rule:bad-src"]);
    expect(core.roles.getBySlug("ops")).toBeUndefined();
    expect(core.settings.get(HUB_TEMPLATE_APPLIED_KEY, null)).toBeNull();

    const real = await applyHubMasterTemplate(template, deps);
    expect(real).toMatchObject({ addedAgents: 1, addedRoutingRules: 1 });
    // An unknown provider falls back to the default agent's model instead of failing.
    expect(core.roles.getBySlug("ops")?.modelConfig).toMatchObject({ provider: DEFAULT_FLAGSHIP_MODEL.provider, model: DEFAULT_FLAGSHIP_MODEL.model });
    const state = core.settings.get<{ appliedIds: string[] }>(HUB_TEMPLATE_APPLIED_KEY, { appliedIds: [] });
    expect(state.appliedIds).toContain("rule:ok");
    expect(state.appliedIds).not.toContain("rule:ghost"); // failed items are retried on the next sync
  });

  test("setAsDefault never overrides a default the user picked; dictation caps and fill-only-unset defaults", async () => {
    const { core, deps } = setup();
    const mine = core.upsertRole({ role: { ...core.roles.get(core.getDefaultRoleId()!)!, slug: "mine", name: "Mine" } }).role;
    core.setDefaultAgent(mine.id);
    deps.dictation.setConfig({ dictionary: Array.from({ length: 199 }, (_, i) => `w${i}`), polishModel: "user-model" });
    const result = await applyHubMasterTemplate(tpl({
      agents: [{ slug: "lead", name: "Lead", systemPrompt: "Lead.", setAsDefault: true }],
      dictation: { dictionaryWords: ["alpha", "beta"], defaultPolishModel: "org-model", defaultProvider: "not-a-provider", snippets: [] },
    }), deps);
    expect(core.getDefaultRoleId()).toBe(mine.id);
    expect(result.addedDictionaryWords).toBe(1);
    expect(deps.dictation.getConfig()).toMatchObject({ polishModel: "user-model", provider: "auto" });
    expect(deps.dictation.getConfig().dictionary).toHaveLength(200);
  });

  test("checklist: steps without a verifiable ref are manual; harness detection is injectable", () => {
    const { deps } = setup({ which: (cmd) => (cmd === "present" ? "/bin/present" : null) });
    const items = evaluateTemplateChecklist(tpl({
      recommendedHarnesses: [{ id: "p", name: "Present", command: "present", installHint: "n/a" }, { id: "m", name: "Missing", command: "missing", installHint: "get it" }],
      onboardingSteps: [{ id: "custom", title: "Read the handbook", kind: "custom" }, { id: "sec", title: "Secret", kind: "secret" }],
    }), deps);
    expect(items.map((i) => [i.id, i.done])).toEqual([["custom", false], ["sec", false], ["harness:p", true], ["harness:m", false]]);
    expect(items.find((i) => i.id === "harness:m")?.detail).toBe("get it");
  });

  test("fetchHubTemplate parses the hub response and returns null when none is published", async () => {
    expect(await fetchHubTemplate({ requestJson: async <T,>() => ({ template: null }) as T })).toBeNull();
    const parsed = await fetchHubTemplate({ requestJson: async <T,>() => ({ template: { name: "X", extra: 1 } }) as T });
    expect(parsed).toMatchObject({ name: "X", version: "1.0.0", agents: [] });
  });
});

/** Raw credential values seeded on the "author" pod; none of them may ever appear in an export. */
const RAW_SECRETS = [
  "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
  "sk-ant-api03-SUPERSECRETVALUE",
  "hunter2-db-password",
  "xoxb-1234567890-abcdefghij",
  "lin_api_0123456789abcdefghij",
  "raw-cookie-session-value",
  "qp-token-value-123",
];

function seedAuthorPod() {
  const { core, secrets, deps } = setup();
  deps.webApps.upsertApp({ id: "chat", name: "Team Chat", url: "https://chat.example.com/app?token=qp-token-value-123&tab=home", showInDock: true, silentNotifications: true });
  deps.webApps.upsertApp({ id: "docs", name: "Docs", url: "https://docs.example.com/" });
  const main = core.roles.get(core.getDefaultRoleId()!)!;
  const triage = core.upsertRole({ role: { ...main, slug: "triage", name: "Triage", description: "Routes inbound work", systemInstructions: "You triage requests.", allowedMcpServers: ["tracker"] } }).role;
  const local = core.upsertRole({ role: { ...main, slug: "local-bot", name: "Local", systemInstructions: "Local.", modelConfig: { provider: "acp", model: "x", acpCommand: "my-agent" } as never } }).role;
  core.setDefaultAgent(triage.id);
  core.upsertRoutingRule({ rule: { name: "#support → Triage", source: "slack", matchPattern: "#support:**", targetRoleId: triage.id, action: "wake_role", priority: 5 } });
  core.upsertRoutingRule({ rule: { name: "Everything → Main", source: "github", matchPattern: "**", targetRoleId: main.id, action: "wake_role" } });
  expect(local.slug).toBe("local-bot");

  // The real MCP manager only accepts references; the export must also survive hand-edited / legacy raw values.
  const mcpServers = [
    McpServerConfig.parse({ id: "tracker", name: "Tracker", transport: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer ${secret:tracker_token}", "X-Workspace": "acme" } }),
    McpServerConfig.parse({ id: "gh", name: "GitHub", transport: "http", url: "https://api.example.com/mcp?api_key=sk-ant-api03-SUPERSECRETVALUE", headers: { Authorization: `Bearer ${RAW_SECRETS[0]}`, Cookie: "raw-cookie-session-value" } }),
    McpServerConfig.parse({ id: "db", name: "Local DB", transport: "stdio", command: "db-mcp", args: ["--readonly", "--token", "xoxb-1234567890-abcdefghij", "--api-key=lin_api_0123456789abcdefghij"], env: { DB_PASSWORD: "hunter2-db-password", LOG_LEVEL: "debug", LINEAR_KEY: "secret:linear_key" } }),
    McpServerConfig.parse({ id: "notion", name: "Notion", transport: "http", url: "https://mcp.notion.example/mcp", oauth: { enabled: true, scopes: ["read"] } }),
    McpServerConfig.parse({ id: "off", name: "Disabled", transport: "http", url: "https://off.example.com", enabled: false }),
  ];
  core.memory.upsertFact({ entity: "acme-api", predicate: "deploys_on", object: "Tuesdays and Thursdays", factType: "rule" });
  core.memory.upsertFact({ entity: "owner", predicate: "likes", object: "tea", factType: "preference" });
  core.memory.createWorkingBlock({ label: "Acme glossary", content: "ACV = annual contract value" });
  core.memory.createWorkingBlock({ label: "Empty", content: "   " });
  deps.dictation.setConfig({ provider: "groq", polishProvider: "anthropic", polishModel: "claude-haiku-5-5", dictionary: ["Helm", "Kubernetes"], snippets: [{ trigger: "my standup", replacement: "Yesterday / Today" }] });
  const hub = { getConfig: () => HubConfigSchema.parse({ proxyLlm: true, proxyDictation: true }) };
  return { core, secrets, deps, exportDeps: { core, webApps: deps.webApps, mcp: { list: () => mcpServers }, dictation: deps.dictation, hub } };
}

describe("Hub Master Template export (snapshot this pod)", () => {
  test("exports every section as a schema-valid template and never leaks credential values", () => {
    const { exportDeps } = seedAuthorPod();
    const result = exportHubMasterTemplate(exportDeps, { name: "Acme Onboarding", version: "2.0.0" });
    const { template } = result;
    expect(HubMasterTemplateSchema.parse(template)).toEqual(template);
    expect(template).toMatchObject({ name: "Acme Onboarding", version: "2.0.0", proxyLlm: true, dictation: { proxyViaHub: true } });

    // Web apps keep their settings; credential query params are dropped.
    expect(template.webApps).toEqual([
      { id: "chat", name: "Team Chat", url: "https://chat.example.com/app?tab=home", showInTray: true, silentNotifications: true },
      { id: "docs", name: "Docs", url: "https://docs.example.com/" },
    ]);

    // Only custom agents (stock Main skipped); machine-local ACP model config is not exported.
    expect(template.agents.map((a) => a.slug)).toEqual(["triage", "local-bot"]);
    expect(template.agents[0]).toMatchObject({ name: "Triage", description: "Routes inbound work", systemPrompt: "You triage requests.", allowedMcpServers: ["tracker"], setAsDefault: true });
    expect(template.agents[1]).not.toHaveProperty("provider");
    // Rules only when they target an exported agent.
    expect(template.routingRules).toEqual([{ id: "support-triage", name: "#support → Triage", source: "slack", pattern: "#support:**", targetAgentSlug: "triage", priority: 5 }]);

    const byId = Object.fromEntries(template.mcpServers.map((s) => [s.id, s]));
    expect(Object.keys(byId)).toEqual(["tracker", "gh", "db", "notion"]);
    expect(byId.tracker).toEqual({
      id: "tracker", name: "Tracker", transport: "http", url: "https://mcp.example.com/mcp",
      requiredSecrets: [{ key: "tracker_token", label: "Authorization header for tracker", target: "header", name: "Authorization", prefix: "Bearer " }],
    });
    expect(byId.gh!.url).toBe("https://api.example.com/mcp");
    expect(byId.gh!.requiredSecrets).toEqual([
      expect.objectContaining({ key: "gh_authorization", target: "header", name: "Authorization", prefix: "Bearer " }),
      expect.objectContaining({ key: "gh_cookie", target: "header", name: "Cookie" }),
    ]);
    expect(byId.db).toMatchObject({ transport: "stdio", command: "db-mcp", args: ["--readonly", "--token"] });
    expect(byId.db!.requiredSecrets?.map((s) => [s.key, s.name])).toEqual([["db_db_password", "DB_PASSWORD"], ["linear_key", "LINEAR_KEY"]]);
    expect(byId.notion).toMatchObject({ oauth: { enabled: true, scopes: ["read"] } });

    expect(template.memory.facts).toEqual([{ id: "acme-api-deploys-on", content: "acme-api deploys on Tuesdays and Thursdays", tags: ["acme-api"] }]);
    expect(template.memory.workingBlocks).toEqual([{ id: "acme-glossary", title: "Acme glossary", content: "ACV = annual contract value" }]);
    expect(template.dictation).toMatchObject({
      defaultProvider: "groq", defaultPolishProvider: "anthropic", defaultPolishModel: "claude-haiku-5-5",
      dictionaryWords: ["Helm", "Kubernetes"], snippets: [{ trigger: "my standup", expansion: "Yesterday / Today" }],
    });
    expect(template.onboardingSteps.map((s) => [s.kind, s.refId])).toEqual([
      ["web_app", "chat"], ["web_app", "docs"], ["secret", "tracker_token"], ["secret", "gh_authorization"], ["secret", "gh_cookie"],
      ["secret", "db_db_password"], ["secret", "linear_key"], ["mcp", "notion"],
    ]);

    // web app token + gh api_key + gh Authorization + gh Cookie + db --token value + db --api-key + DB_PASSWORD
    expect(result.redactedSecrets).toBe(7);
    expect(result.counts).toMatchObject({ webApps: 2, agents: 2, routingRules: 1, mcpServers: 4, requiredSecrets: 5, memoryFacts: 1, workingBlocks: 1, dictionaryWords: 2, snippets: 1, onboardingSteps: 8 });
    const serialized = JSON.stringify(result);
    for (const raw of [...RAW_SECRETS, "debug", "acme\""]) expect(serialized).not.toContain(raw);
  });

  test("section flags limit what is exported", () => {
    const { exportDeps } = seedAuthorPod();
    const { template, counts } = exportHubMasterTemplate(exportDeps, {
      include: { webApps: false, agents: false, mcpServers: false, memory: false, proxyLlm: false, onboardingSteps: false },
    });
    expect(template).toMatchObject({ webApps: [], agents: [], routingRules: [], mcpServers: [], memory: { facts: [], workingBlocks: [] }, onboardingSteps: [] });
    expect(template).not.toHaveProperty("proxyLlm");
    expect(template.dictation.dictionaryWords).toEqual(["Helm", "Kubernetes"]);
    expect(counts.dictionaryWords).toBe(2);
    const proxyOnly = exportHubMasterTemplate(exportDeps, { include: { dictation: false } }).template.dictation;
    expect(proxyOnly).toEqual({ proxyViaHub: true, dictionaryWords: [], snippets: [] });
  });

  test("round-trip: an exported template applies cleanly to a fresh pod", async () => {
    const { exportDeps } = seedAuthorPod();
    const { template } = exportHubMasterTemplate(exportDeps);
    const fresh = setup();
    const result = await applyHubMasterTemplate(template, fresh.deps);
    expect(result.checklist.filter((i) => i.kind === "error")).toEqual([]);
    expect(result).toMatchObject({ addedWebApps: 2, addedAgents: 2, addedRoutingRules: 1, addedMcpServers: 4, addedMemoryItems: 2, addedDictionaryWords: 2, addedSnippets: 1 });
    expect(fresh.core.roles.getBySlug("triage")?.systemInstructions).toBe("You triage requests.");
    expect(fresh.deps.mcp.get("gh")?.headers).toEqual({ Authorization: "Bearer ${secret:gh_authorization}", Cookie: "secret:gh_cookie" });
    expect(fresh.deps.mcp.get("db")?.env).toEqual({ DB_PASSWORD: "secret:db_db_password", LINEAR_KEY: "secret:linear_key" });
    expect(fresh.deps.mcp.get("notion")?.oauth).toMatchObject({ enabled: true, scopes: ["read"] });
    // A re-export of the fresh pod is stable (same sections, nothing new to add).
    const again = await applyHubMasterTemplate(template, fresh.deps);
    expect(again).toMatchObject({ addedWebApps: 0, addedAgents: 0, addedMcpServers: 0 });
  });

  test("exportMcpServer drops servers without a usable endpoint", () => {
    expect(exportMcpServer(McpServerConfig.parse({ id: "x", transport: "http", url: "https://sk-ant-api03-HOSTSECRETxx.example.com/" }))).toBeNull();
    expect(exportMcpServer(McpServerConfig.parse({ id: "y", transport: "http", url: "https://e.example.com/ghp_abcdefghijklmnopqrstuvwxyz0123/mcp" }))).toBeNull();
  });

  test("publishHubTemplate PUTs to the admin endpoint without the server-stamped updatedAt", async () => {
    const calls: { path: string; init?: { method?: string; body?: unknown } }[] = [];
    const stored = await publishHubTemplate({
      requestJson: async <T,>(path: string, init?: { method?: string; body?: unknown }) => {
        calls.push({ path, init });
        return { template: { ...(init?.body as object), updatedAt: "2026-12-15T00:00:00.000Z" } } as T;
      },
    }, tpl({ name: "Acme", updatedAt: "old" }));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ path: "/api/admin/template", init: { method: "PUT", body: { name: "Acme" } } });
    expect(calls[0]!.init!.body).not.toHaveProperty("updatedAt");
    expect(stored).toMatchObject({ name: "Acme", updatedAt: "2026-12-15T00:00:00.000Z" });
  });
});
