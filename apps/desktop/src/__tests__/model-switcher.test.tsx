import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ACP_DEFAULT_ALLOWED_TOOLS, ACP_DEFAULT_MODEL, newId, nowIso, type AgentId, type AgentRole, type ModelConfig, helmAgentTemplate } from "@helm/protocol";
import { primeAcpModels } from "../components/ModelPicker";
import { buildSwitchedRoleTemplate, ModelSwitcher, modelTriggerLabel } from "../components/ModelSwitcher";
import { credentialHint } from "../lib/provider-credentials";
import { field, installDom, press, type, type TestDom } from "./helpers/dom";
import { fakeTransport, storeHarness } from "./helpers/store";

const HELM_ROLE = helmAgentTemplate();

storeHarness();

function makeRole(modelConfig: ModelConfig, extra: Partial<AgentRole> = {}): AgentRole {
  return {
    ...HELM_ROLE,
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

  test("adds ACP default tools when moving an API agent onto an ACP harness", () => {
    const apiRole = makeRole(
      { provider: "anthropic", model: "claude-sonnet-4-6" },
      { allowedTools: ["helm.*", "memory.*"] },
    );
    const next = buildSwitchedRoleTemplate(apiRole, { provider: "acp", model: "sonnet", acpPreset: "claude-acp" });
    for (const tool of ACP_DEFAULT_ALLOWED_TOOLS) expect(next.allowedTools).toContain(tool);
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
});

describe("ModelSwitcher where another vendor stands in", () => {
  let dom: TestDom;
  beforeAll(async () => { dom = await installDom(); });
  afterEach(() => dom.cleanup());
  afterAll(() => dom.restore());

  test("shows the model that answers, and the saved one it stands in for", async () => {
    const role = makeRole({ provider: "anthropic", model: "claude-opus-5-5" });
    const shown = async (role: AgentRole, model: ModelConfig | null) => {
      const calls = fakeTransport({ "agents.stand_in": () => ({ model }) });
      const { container } = await dom.mount(<ModelSwitcher role={role} defaultOpen />);
      const text = [container.querySelector("button[aria-haspopup]")!.textContent, container.querySelector('[role="status"]')?.textContent];
      await dom.cleanup();
      return { text, asked: calls.filter((c) => c.method === "agents.stand_in").map((c) => c.params) };
    };
    expect(await shown(role, { provider: "openai", model: "gpt-6.2-sol" })).toEqual({
      text: ["OpenAI · gpt-6.2-sol", "OpenAI · gpt-6.2-sol answers for now: nothing here can use Anthropic · claude-opus-5-5, the saved model. Pick one yourself to keep it."],
      asked: [{ id: role.id }],
    });
    expect((await shown(role, null)).text).toEqual(["Anthropic · claude-opus-5-5", undefined]);
    expect((await shown(makeRole({ provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset: "claude-acp" }), null)).asked).toEqual([]);
  });
});

describe("ModelSwitcher and a typed base URL", () => {
  let dom: TestDom;
  beforeAll(async () => { dom = await installDom(); });
  afterEach(() => dom.cleanup());
  afterAll(() => dom.restore());

  /** Open the switcher, optionally type another address, pick a model by hand, and return the saved model config. */
  async function pick(modelConfig: ModelConfig, baseUrl?: string): Promise<ModelConfig> {
    const role = makeRole(modelConfig);
    const calls = fakeTransport({ "agents.upsert": (params: { role: object }) => ({ role: { ...role, ...params.role } }) });
    const { container } = await dom.mount(<ModelSwitcher role={role} defaultOpen />);
    if (baseUrl) await type(field(container, "Base URL"), baseUrl);
    await type(field(container, "Custom model id"), "other-model");
    await press(field(container, "Custom model id"), "Enter");
    await dom.cleanup();
    return (calls.find((c) => c.method === "agents.upsert")!.params as { role: { modelConfig: ModelConfig } }).role.modelConfig;
  }

  test("the key of the old address does not go to the new one", async () => {
    const saved = { provider: "openai-compatible", model: "m", baseUrl: "https://old.example/v1", apiKeyEnvOrRef: "secret:old_key" } as ModelConfig;
    expect(await pick(saved)).toMatchObject({ baseUrl: "https://old.example/v1", apiKeyEnvOrRef: "secret:old_key", model: "other-model" });
    const moved = await pick(saved, "https://typed.example/v1");
    expect(moved.baseUrl).toBe("https://typed.example/v1");
    expect(moved.apiKeyEnvOrRef).toBeUndefined();
  });

  test("the credential hint promises the vendor's key only for the vendor's address", () => {
    expect(credentialHint("openai")).toContain("openai_api_key");
    expect(credentialHint("openai", "https://typed.example/v1")).toBe("env:VAR or secret:name");
    expect(credentialHint("openai-compatible", "https://typed.example/v1")).toBe("env:VAR or secret:name");
  });
});
