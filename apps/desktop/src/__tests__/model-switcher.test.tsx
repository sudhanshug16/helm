import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { ACP_DEFAULT_ALLOWED_TOOLS, ACP_DEFAULT_MODEL, ACP_DEFAULT_POLICY_RULES, newId, nowIso, type AgentId, type AgentRole, type ModelConfig } from "@helm/protocol";
import { ORCHESTRATOR_ROLE } from "@helm/protocol/role-fixtures";
import { AgentDrawer } from "../components/AgentDrawer";
import { primeAcpModels } from "../components/ModelPicker";
import { buildSwitchedRoleTemplate, ModelSwitcher, modelTriggerLabel } from "../components/ModelSwitcher";
import { useHelmStore, type HelmState } from "../store/useHelmStore";

const serverState = useHelmStore.getInitialState();
const initial: HelmState = { ...serverState };
afterEach(() => {
  Object.assign(serverState, initial);
  useHelmStore.setState(initial, true);
});

function renderState(patch: Partial<HelmState>) {
  Object.assign(serverState, patch);
  useHelmStore.setState(patch);
}

function makeRole(modelConfig: ModelConfig, extra: Partial<AgentRole> = {}): AgentRole {
  return {
    ...ORCHESTRATOR_ROLE,
    id: newId("agent") as AgentId,
    modelConfig,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    ...extra,
  };
}

describe("modelTriggerLabel", () => {
  test("formats ACP harnesses, API providers, custom binaries, and effort compactly", () => {
    expect(modelTriggerLabel({ provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: "antigravity-acp" })).toBe("Antigravity");
    expect(modelTriggerLabel({ provider: "acp", model: "gemini-4-neon", acpPreset: "antigravity-acp" })).toBe("Antigravity · gemini-4-neon");
    expect(modelTriggerLabel({ provider: "acp", model: "claude-opus-5-5", acpPreset: "claude-acp", effort: "high" })).toBe("Claude Code · claude-opus-5-5 · High");
    expect(modelTriggerLabel({ provider: "acp", model: ACP_DEFAULT_MODEL, acpCommand: "/opt/bin/my-agent" })).toBe("my-agent");
    expect(modelTriggerLabel({ provider: "anthropic", model: "claude-sonnet-4-6", effort: "medium" })).toBe("Anthropic · claude-sonnet-4-6 · Medium");
  });
});

describe("buildSwitchedRoleTemplate", () => {
  test("clears stale pod command overrides when changing ACP harnesses while keeping acpCwd", () => {
    const role = makeRole(
      { provider: "acp", model: "gemini-4-neon", acpPreset: "antigravity-acp", acpCwd: "/srv/work" },
      {
        podOverrides: {
          pod_a: { acpCommand: "/usr/local/bin/agy", acpArgs: ["--acp"], acpCwd: "/srv/pod-a" },
          pod_b: { acpCommand: "/usr/local/bin/agy" },
        },
      },
    );
    const sameHarness = buildSwitchedRoleTemplate(role, { provider: "acp", model: "claude-opus-5-5", acpPreset: "antigravity-acp", acpCwd: "/srv/work" });
    expect(sameHarness.podOverrides).toEqual(role.podOverrides);

    const switchedHarness = buildSwitchedRoleTemplate(role, { provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: "claude-acp", acpCwd: "/srv/work" });
    expect(switchedHarness.modelConfig).toMatchObject({ provider: "acp", acpPreset: "claude-acp", acpCwd: "/srv/work" });
    expect(switchedHarness.podOverrides).toEqual({ pod_a: { acpCwd: "/srv/pod-a" } });
  });

  test("adds ACP default tools and policy rules when moving an API agent onto an ACP harness", () => {
    const apiRole = makeRole(
      { provider: "anthropic", model: "claude-sonnet-4-6" },
      { allowedTools: ["helm.*", "memory.*"], policyProfile: { name: "custom", defaults: ORCHESTRATOR_ROLE.policyProfile.defaults, rules: [] } },
    );
    const next = buildSwitchedRoleTemplate(apiRole, { provider: "acp", model: "sonnet", acpPreset: "claude-acp" });
    for (const tool of ACP_DEFAULT_ALLOWED_TOOLS) expect(next.allowedTools).toContain(tool);
    for (const rule of ACP_DEFAULT_POLICY_RULES) expect(next.policyProfile.rules.some((r) => r.id === rule.id)).toBe(true);
    expect(next.modelConfig).toEqual({ provider: "acp", model: "sonnet", acpPreset: "claude-acp" });
  });

  test("moves an ACP agent cleanly onto a direct API provider", () => {
    const acpRole = makeRole({ provider: "acp", model: "gemini-4-neon", acpPreset: "antigravity-acp", acpCwd: "/srv/work" });
    const next = buildSwitchedRoleTemplate(acpRole, { provider: "openai", model: "gpt-5.4", effort: "high" });
    expect(next.modelConfig).toEqual({ provider: "openai", model: "gpt-5.4", effort: "high" });
  });
});

describe("ModelSwitcher UI", () => {
  test("renders compact trigger when closed and full ACP harness/model/effort chooser when open", () => {
    primeAcpModels({
      preset: "antigravity-acp",
      models: [
        { id: "gemini-4-neon", name: "Gemini 4 Neon" },
        { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
      ],
      defaultModelId: "gemini-4-neon",
      efforts: ["low", "medium", "high"],
      fetchedAt: nowIso(),
      source: "acp_probe",
    });
    const role = makeRole({ provider: "acp", model: "gemini-4-neon", acpPreset: "antigravity-acp", effort: "medium" });

    const closed = renderToStaticMarkup(<ModelSwitcher role={role} />);
    expect(closed).toContain("Antigravity · gemini-4-neon · Medium");
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).not.toContain("Claude Opus 5.5");

    const open = renderToStaticMarkup(<ModelSwitcher role={role} defaultOpen />);
    expect(open).toContain('aria-expanded="true"');
    expect(open).toContain("Gemini 4 Neon");
    expect(open).toContain("Claude Opus 5.5");
    expect(open).toContain("Claude Code");
    expect(open).toContain("Reasoning effort");
    expect(open).toContain("High");
  });

  test("renders API provider catalog when the agent uses a direct API provider", () => {
    const role = makeRole({ provider: "anthropic", model: "claude-sonnet-4-6" });
    const open = renderToStaticMarkup(<ModelSwitcher role={role} defaultOpen />);
    expect(open).toContain("Anthropic");
    expect(open).toContain("OpenAI");
    expect(open).toContain("claude-sonnet-4-6");
    expect(open).toContain("Reasoning effort");
  });

  test("AgentDrawer includes the inline model switcher in its composer", () => {
    const role = makeRole({ provider: "acp", model: "gemini-4-neon", acpPreset: "antigravity-acp" });
    renderState({ roles: [role], agentDrawerRoleId: role.id, threads: [], browserTabs: [], webApps: [] });
    const html = renderToStaticMarkup(<AgentDrawer />);
    expect(html).toContain("data-model-switcher");
    expect(html).toContain("Antigravity · gemini-4-neon");
  });

  test("uses shallow store selectors and no idle animations", () => {
    const source = readFileSync(join(import.meta.dir, "..", "components/ModelSwitcher.tsx"), "utf8");
    expect(source).not.toMatch(/useHelmStore\(\s*\)/);
    expect(source).not.toContain("animate-pulse");
    expect(source).not.toContain("animate-bounce");
  });
});
