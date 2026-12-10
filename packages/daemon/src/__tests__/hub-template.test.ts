import { afterEach, describe, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import { DEFAULT_FLAGSHIP_MODEL, HUB_TEMPLATE_APPLIED_KEY, HubMasterTemplateSchema, type HubMasterTemplateInput } from "@helm/protocol";
import { WebAppsStore } from "../browser/web-apps";
import { DictationService } from "../dictation/service";
import { applyHubMasterTemplate, evaluateTemplateChecklist, fetchHubTemplate, normalizeTemplateUrl, templateSecretRef, type HubTemplateDeps } from "../hub/template";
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
