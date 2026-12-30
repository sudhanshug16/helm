import { afterEach, describe, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import { DEFAULT_FLAGSHIP_MODEL, HUB_TEMPLATE_APPLIED_KEY, HubConfigSchema, HubMasterTemplateSchema, McpServerConfig, type HubMasterTemplateInput } from "@helm/protocol";
import { editBlock, oldBlock, oldFact } from "../../../core/src/__tests__/old-memory";
import { WebAppsStore } from "../browser/web-apps";
import { DictationService } from "../dictation/service";
import {
  applyHubMasterTemplate, evaluateTemplateChecklist, exportHubMasterTemplate, exportMcpServer, fetchHubTemplate, normalizeTemplateUrl, publishHubTemplate, templateSecretRef,
  type HubTemplateDeps,
} from "../hub/template";
import { applyMemoryPlan } from "../memory/writer";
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

  test("dry run validates routing rules against Helm; bad rules surface as checklist errors without blocking the rest", async () => {
    const { core, deps } = setup();
    const template = tpl({
      routingRules: [
        { id: "ok", name: "Alerts", source: "webhook", pattern: "**" },
        { id: "bad-src", name: "Bad source", source: "carrier-pigeon", pattern: "**" },
      ],
    });
    const dry = await applyHubMasterTemplate(template, deps, { dryRun: true });
    expect(dry).toMatchObject({ dryRun: true, addedRoutingRules: 1 });
    expect(dry.checklist.filter((i) => i.kind === "error").map((i) => i.refId)).toEqual(["rule:bad-src"]);
    expect(core.settings.get(HUB_TEMPLATE_APPLIED_KEY, null)).toBeNull();

    const real = await applyHubMasterTemplate(template, deps);
    expect(real).toMatchObject({ addedRoutingRules: 1 });
    expect(core.listRoutingRules().rules.find((r) => r.name === "Alerts")?.targetRoleId).toBe(core.getDefaultRoleId());
    const state = core.settings.get<{ appliedIds: string[] }>(HUB_TEMPLATE_APPLIED_KEY, { appliedIds: [] });
    expect(state.appliedIds).toContain("rule:ok");
    expect(state.appliedIds).not.toContain("rule:bad-src"); // failed items are retried on the next sync
  });

  test("dictation caps and fill-only-unset defaults are respected; legacy template agents are ignored", async () => {
    const { core, deps } = setup();
    deps.dictation.setConfig({ dictionary: Array.from({ length: 199 }, (_, i) => `w${i}`), polishModel: "user-model" });
    const parsed = HubMasterTemplateSchema.parse({
      agents: [{ slug: "lead", name: "Lead", systemPrompt: "Lead.", setAsDefault: true }],
      dictation: { dictionaryWords: ["alpha", "beta"], defaultPolishModel: "org-model", defaultProvider: "not-a-provider", snippets: [] },
    });
    expect(parsed).not.toHaveProperty("agents");
    const result = await applyHubMasterTemplate(parsed, deps);
    expect(core.roles.getBySlug("lead")).toBeUndefined();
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
    expect(parsed).toMatchObject({ name: "X", version: "1.0.0", routingRules: [] });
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
  core.upsertRoutingRule({ rule: { name: "#support", source: "slack", matchPattern: "#support:**", targetRoleId: main.id, action: "wake_role", priority: 5 } });
  core.upsertRoutingRule({ rule: { name: "GitHub PRs", source: "github", matchPattern: "**", targetRoleId: main.id, action: "wake_role" } });

  // The real MCP manager only accepts references; the export must also survive hand-edited / legacy raw values.
  const mcpServers = [
    McpServerConfig.parse({ id: "tracker", name: "Tracker", transport: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer ${secret:tracker_token}", "X-Workspace": "acme" } }),
    McpServerConfig.parse({ id: "gh", name: "GitHub", transport: "http", url: "https://api.example.com/mcp?api_key=sk-ant-api03-SUPERSECRETVALUE", headers: { Authorization: `Bearer ${RAW_SECRETS[0]}`, Cookie: "raw-cookie-session-value" } }),
    McpServerConfig.parse({ id: "db", name: "Local DB", transport: "stdio", command: "db-mcp", args: ["--readonly", "--token", "xoxb-1234567890-abcdefghij", "--api-key=lin_api_0123456789abcdefghij"], env: { DB_PASSWORD: "hunter2-db-password", LOG_LEVEL: "debug", LINEAR_KEY: "secret:linear_key" } }),
    McpServerConfig.parse({ id: "notion", name: "Notion", transport: "http", url: "https://mcp.notion.example/mcp", oauth: { enabled: true, scopes: ["read"] } }),
    McpServerConfig.parse({ id: "off", name: "Disabled", transport: "http", url: "https://off.example.com", enabled: false }),
  ];
  // Rules and notes from an older Helm, and memories of the owner's own.
  oldFact(core, "acme-api", "deploys_on", "Tuesdays and Thursdays", { fact_type: "rule" });
  oldFact(core, "owner", "likes", "tea", { fact_type: "preference" });
  oldBlock(core, "Acme glossary", "ACV = annual contract value");
  oldBlock(core, "Empty", "   ");
  core.carryOverMemory();
  core.matters.create({ title: "Salary talk", summary: "In March", evidence: { sourceKind: "user_ui", body: "In March" } });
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

    // Non-catch-all routing rules export without role slugs (Helm is one assistant).
    expect(template).not.toHaveProperty("agents");
    expect(template.routingRules).toEqual([
      { id: "support", name: "#support", source: "slack", pattern: "#support:**", priority: 5 },
      { id: "github-prs", name: "GitHub PRs", source: "github", pattern: "**" },
    ]);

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
    expect(result.counts).toMatchObject({ webApps: 2, routingRules: 2, mcpServers: 4, requiredSecrets: 5, memoryFacts: 1, workingBlocks: 1, dictionaryWords: 2, snippets: 1, onboardingSteps: 8 });
    const serialized = JSON.stringify(result);
    for (const raw of [...RAW_SECRETS, "debug", "acme\""]) expect(serialized).not.toContain(raw);
  });

  test("section flags limit what is exported", () => {
    const { exportDeps } = seedAuthorPod();
    const { template, counts } = exportHubMasterTemplate(exportDeps, {
      include: { webApps: false, routingRules: false, mcpServers: false, memory: false, proxyLlm: false, onboardingSteps: false },
    });
    expect(template).toMatchObject({ webApps: [], routingRules: [], mcpServers: [], memory: { facts: [], workingBlocks: [] }, onboardingSteps: [] });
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
    expect(result).toMatchObject({ addedWebApps: 2, addedRoutingRules: 2, addedMcpServers: 4, addedMemoryItems: 2, addedDictionaryWords: 2, addedSnippets: 1 });
    expect(fresh.deps.mcp.get("gh")?.headers).toEqual({ Authorization: "Bearer ${secret:gh_authorization}", Cookie: "secret:gh_cookie" });
    expect(fresh.deps.mcp.get("db")?.env).toEqual({ DB_PASSWORD: "secret:db_db_password", LINEAR_KEY: "secret:linear_key" });
    expect(fresh.deps.mcp.get("notion")?.oauth).toMatchObject({ enabled: true, scopes: ["read"] });
    // Applying the same template again adds nothing.
    const again = await applyHubMasterTemplate(template, fresh.deps);
    expect(again).toMatchObject({ addedWebApps: 0, addedRoutingRules: 0, addedMcpServers: 0 });
    // What came from a template goes into the next one, until the owner archives it.
    const next = () => exportHubMasterTemplate({ ...exportDeps, core: fresh.core }).template.memory;
    expect(next()).toEqual({
      facts: [{ id: "acme-api-deploys-on", content: "acme-api deploys on Tuesdays and Thursdays" }],
      workingBlocks: [{ id: "acme-glossary", title: "Acme glossary", content: "ACV = annual contract value" }],
    });
    fresh.core.matters.archive({ id: fresh.core.matters.list().items.find((m) => m.title === "Acme glossary")!.id });
    expect(next().workingBlocks).toEqual([]);
  });

  test("one person's computers add a template's facts and notes once, also what an older Helm added", async () => {
    const memory = { facts: [{ id: "a", content: "Reviews first." }, { id: "b", content: "Deploys on Tuesdays." }], workingBlocks: [{ id: "g", title: "Glossary", content: "ACV" }] };
    const titles = (core: HelmCore) => core.matters.list().items.map((m) => `${m.title}: ${m.summary}`).sort();
    const [a, b, c] = [setup(), setup(), setup()];
    await applyHubMasterTemplate(tpl({ memory }), a.deps);
    await applyHubMasterTemplate(tpl({ memory }), b.deps);
    a.core.pullFrom(b.core);
    b.core.pullFrom(a.core);
    expect(titles(a.core)).toEqual(["Glossary: ACV", "Team knowledge: Deploys on Tuesdays.", "Team knowledge: Reviews first."]);
    expect(titles(b.core)).toEqual(titles(a.core));

    oldFact(c.core, "workspace", "template.a", "Reviews first.", { fact_type: "rule" });
    oldBlock(c.core, "Glossary", "ACV");
    c.core.carryOverMemory();
    expect(await applyHubMasterTemplate(tpl({ memory }), c.deps)).toMatchObject({ addedMemoryItems: 1 });
    expect(titles(c.core)).toEqual(["Glossary: ACV", "Team knowledge: Deploys on Tuesdays.", "workspace: template.a: Reviews first."]);
  });

  test("a guide in a template is a skill, and the next template has the skill's text", async () => {
    const guide = { id: "pay", title: "guide:payments", content: "# Payments\nStep 1" };
    const memory = { workingBlocks: [guide, { id: "own", title: "guide:own", content: "From the team" }] };
    const { core, deps } = setup();
    core.skills.upsert({ slug: "own", body: "Mine" });
    const exported = () => exportHubMasterTemplate({ core, webApps: deps.webApps, mcp: { list: () => [] }, dictation: deps.dictation }).template.memory.workingBlocks;
    expect(await applyHubMasterTemplate(tpl({ memory }), deps)).toMatchObject({ addedMemoryItems: 2 });
    expect(core.skills.getBySlug("payments")).toMatchObject({ title: "Payments", body: guide.content });
    expect(core.skills.getBySlug("own")?.body).toBe("Mine");
    expect(core.matters.list().items.map((m) => `${m.title}: ${m.summary}`)).toEqual(["guide:own: From the team"]);
    expect(await applyHubMasterTemplate(tpl({ memory }), deps)).toMatchObject({ addedMemoryItems: 0 });
    expect(exported()).toEqual([{ id: "own", title: "guide:own", content: "From the team" }, { id: "guide-payments", title: "guide:payments", content: guide.content }]);

    // One an older Helm stored, and edited since.
    const old = setup();
    oldBlock(old.core, "guide:payments", guide.content);
    old.core.carryOverMemory();
    old.core.skills.upsert({ slug: "payments", body: "# Payments\nStep 1 and 2" });
    const again = () => exportHubMasterTemplate({ core: old.core, webApps: old.deps.webApps, mcp: { list: () => [] }, dictation: old.deps.dictation }).template.memory.workingBlocks;
    expect(again()).toEqual([{ id: "guide-payments", title: "guide:payments", content: "# Payments\nStep 1 and 2" }]);
    old.core.skills.archive(old.core.skills.getBySlug("payments")!.id);
    expect(again()).toEqual([]);
  });

  test("one person's computers that applied different versions of a template have each fact once", async () => {
    const facts = [{ id: "a", content: "Reviews." }, { id: "b", content: "Deploys Tuesday." }, { id: "c", content: "Third." }];
    const [a, b] = [setup(), setup()];
    await applyHubMasterTemplate(tpl({ memory: { facts: facts.slice(0, 2) } }), a.deps);
    await applyHubMasterTemplate(tpl({ memory: { facts } }), b.deps);
    a.core.pullFrom(b.core);
    b.core.pullFrom(a.core);
    for (const { core, deps } of [a, b]) {
      expect(core.matters.list().items.map((m) => `${m.title}: ${m.summary}`).sort()).toEqual(["Team knowledge: Deploys Tuesday.", "Team knowledge: Reviews.", "Team knowledge: Third."]);
      expect(exportHubMasterTemplate({ core, webApps: deps.webApps, mcp: { list: () => [] }, dictation: deps.dictation }).template.memory.facts).toEqual(facts);
    }
  });

  test("a template has the texts that were stored, never what the Memory Writer or a person made of their Matters", async () => {
    const { core, deps } = setup();
    oldFact(core, "deploys", "day", "Thursday", { fact_type: "rule" });
    oldFact(core, "travel", "class", "economy", { fact_type: "rule" });
    const glossary = oldBlock(core, "Glossary", "# ACV\n= annual contract value");
    core.carryOverMemory();
    await applyHubMasterTemplate(tpl({ memory: { facts: [{ id: "f", content: "Reviews first." }], workingBlocks: [{ id: "n", title: "Hours", content: "9 to 5" }] } }), deps);
    const memory = () => exportHubMasterTemplate({ core, webApps: deps.webApps, mcp: { list: () => [] }, dictation: deps.dictation }).template.memory;
    const stored = memory();
    expect(stored).toEqual({
      facts: [
        { id: "deploys-day", content: "deploys day Thursday", tags: ["deploys"] },
        { id: "travel-class", content: "travel class economy", tags: ["travel"] },
        { id: "f", content: "Reviews first." },
      ],
      workingBlocks: [{ id: "glossary", title: "Glossary", content: "# ACV\n= annual contract value" }, { id: "n", title: "Hours", content: "9 to 5" }],
    });

    const all = core.matters.list().items;
    applyMemoryPlan(core, {
      decision: "remember", reason: "",
      operations: all.map((m) => ({ action: "append" as const, matterId: m.id, title: `Private ${m.title}`, summary: "private: in hospital", items: [1], justification: "said so", associations: [], links: [] })),
    }, new Map(all.map((m) => [m.id as string, { lockVersion: m.lockVersion, matter: m }])), {
      items: [{ kind: "thread_message", id: "msg_1", author: "Owner", authorType: "owner", text: "private: I am in hospital on Thursday", occurredAt: "2026-12-01T00:00:00.000Z" }],
      sourceFacts: [],
    });
    const matter = (title: string) => core.matters.list().items.find((m) => m.title === `Private ${title}`)!;
    expect(matter("Hours").summary).toBe("private: in hospital");
    const hours = matter("Hours");
    core.matters.update({ id: hours.id, expectedLockVersion: hours.lockVersion, summary: "private too", note: { sourceKind: "user_ui", body: "private note" } });
    expect(memory()).toEqual(stored);

    // Archiving takes one out. A text an older Helm edited since counts, until that one is archived.
    core.matters.archive({ id: matter("travel").id });
    core.matters.archive({ id: matter("Team knowledge").id });
    expect(memory().facts).toEqual([stored.facts[0]!]);
    editBlock(core, glossary, "Edited there");
    core.carryOverMemory();
    expect(memory().workingBlocks[0]?.content).toBe("Edited there");
    core.matters.archive({ id: core.matters.list().items.find((m) => m.summary === "Edited there")!.id });
    expect(memory().workingBlocks.map((b) => b.id)).toEqual(["n"]);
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
