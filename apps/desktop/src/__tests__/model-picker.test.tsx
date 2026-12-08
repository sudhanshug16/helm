import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DEFAULT_APPROVAL_POLICY, DIRECT_PROVIDER_MODELS, nowIso, PROVIDER_SUPPORTED_EFFORTS, ReasoningEffort,
  type AcpModelsResult, type AgentRole, type DecisionModelConfig,
} from "@helm/protocol";
import { AgentForm } from "../components/AgentForm";
import { effortsForModel, harnessDefaultLabel, ModelPicker, modelOptions, primeAcpModels, type AcpModelsState } from "../components/ModelPicker";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { ApprovalSettingsForm, useApprovalStore } from "../views/ApprovalSettings";

const initialHelm = useHelmStore.getInitialState();
const initialApprovals = useApprovalStore.getInitialState();
afterEach(() => {
  useHelmStore.setState(initialHelm, true);
  useApprovalStore.setState(initialApprovals, true);
});

const gemini: AcpModelsResult = {
  preset: "gemini-acp",
  models: [
    { id: "gemini-4-neon", name: "Gemini 4 Neon" },
    { id: "gemini-4-carbon", name: "Gemini 4 Carbon", efforts: ["low", "high"] },
    { id: "gemini-3-flash", name: "gemini-3-flash" },
  ],
  defaultModelId: "gemini-4-neon",
  efforts: ["none", "low", "medium", "high"],
  defaultEffort: "medium",
  fetchedAt: nowIso(),
  source: "acp_probe",
};
const acpState = (result?: AcpModelsResult, loading = false): AcpModelsState => ({ result, loading, refresh: () => {} });
const noop = () => {};
const options = (html: string) => [...html.matchAll(/<option[^>]*>([^<]*)<\/option>/g)].map((m) => m[1]);
const selected = (html: string) => html.match(/<option[^>]*selected=""[^>]*>([^<]*)<\/option>/)?.[1];

describe("ModelPicker", () => {
  test("ACP: dropdown by default with harness default (named), every probed model, and a custom escape hatch", () => {
    const html = renderToStaticMarkup(<ModelPicker provider="acp" value="default" onChange={noop} acp={acpState(gemini)} />);
    expect(html).toContain("<select");
    expect(html).not.toContain("Custom model id");
    expect(options(html)).toEqual([
      "Harness default (Gemini 4 Neon)", "Gemini 4 Neon · gemini-4-neon", "Gemini 4 Carbon · gemini-4-carbon", "gemini-3-flash", "Custom model…",
    ]);
    expect(selected(html)).toBe("Harness default (Gemini 4 Neon)");
    expect(html).toContain('aria-label="Refresh models"');
  });

  test("ACP: loading shows a spinner and still offers harness default + custom", () => {
    const html = renderToStaticMarkup(<ModelPicker provider="acp" value="" onChange={noop} acp={acpState(undefined, true)} />);
    expect(html).toContain("animate-spin");
    expect(options(html)).toEqual(["Harness default", "Custom model…"]);
  });

  test("ACP: a saved model the harness didn't list is kept as a (custom) option", () => {
    const html = renderToStaticMarkup(<ModelPicker provider="acp" value="my-finetune" name="model" onChange={noop} acp={acpState(gemini)} />);
    expect(options(html)).toContain("my-finetune (custom)");
    expect(selected(html)).toBe("my-finetune (custom)");
    expect(html).toContain('type="hidden" name="model" value="my-finetune"');
  });

  test("ACP: probe failure note is surfaced", () => {
    const failed: AcpModelsResult = { preset: "claude-acp", models: [], efforts: [], fetchedAt: nowIso(), source: "catalog", note: "needs you to sign in first" };
    const html = renderToStaticMarkup(<ModelPicker provider="acp" value="default" onChange={noop} acp={acpState(failed)} />);
    expect(html).toContain("needs you to sign in first");
    expect(options(html)).toEqual(["Harness default", "Custom model…"]);
  });

  test("API providers: curated catalog dropdown with custom escape hatch", () => {
    const html = renderToStaticMarkup(<ModelPicker provider="anthropic" value="claude-sonnet-5-5" onChange={noop} />);
    expect(options(html)).toEqual([...DIRECT_PROVIDER_MODELS.anthropic.map((m) => `${m.name} · ${m.id}`), "Custom model…"]);
    expect(selected(html)).toBe("Claude Sonnet 5.5 · claude-sonnet-5-5");
    expect(html).not.toContain("Refresh models");
  });

  test("API providers: unknown saved id opens the custom input pre-filled with Choose from list", () => {
    const html = renderToStaticMarkup(<ModelPicker provider="openai" value="gpt-legacy-tuned" required onChange={noop} />);
    expect(html).not.toContain("<select");
    expect(html).toContain('aria-label="Custom model id"');
    expect(html).toContain('value="gpt-legacy-tuned"');
    expect(html).toContain("Choose from list");
  });

  test("openai-compatible (empty catalog) starts in text mode without a list button", () => {
    const html = renderToStaticMarkup(<ModelPicker provider="openai-compatible" value="" required onChange={noop} />);
    expect(html).toContain('aria-label="Custom model id"');
    expect(html).not.toContain("Choose from list");
    expect(modelOptions("openai-compatible")).toEqual([]);
  });

  test("decision-model APIs list their catalog", () => {
    expect(modelOptions("openai-decisions").map((m) => m.id)).toEqual(["gpt-6-luna"]);
    expect(modelOptions("acp", gemini)).toBe(gemini.models);
    expect(harnessDefaultLabel(undefined)).toBe("Harness default");
    expect(harnessDefaultLabel({ ...gemini, defaultModelId: "unlisted" })).toBe("Harness default (unlisted)");
  });
});

describe("effortsForModel", () => {
  test("direct providers use PROVIDER_SUPPORTED_EFFORTS", () => {
    expect(effortsForModel("gemini", undefined)).toEqual(["none", "low", "medium", "high", "xhigh"]);
    expect(effortsForModel("openai", undefined)).toEqual([...PROVIDER_SUPPORTED_EFFORTS.openai]);
    expect(effortsForModel("openai-decisions", undefined)).toEqual([]);
  });

  test("ACP narrows to the harness (and per-model) efforts; unknown support offers everything", () => {
    expect(effortsForModel("acp", gemini)).toEqual(["none", "low", "medium", "high"]);
    expect(effortsForModel("acp", gemini, undefined, "gemini-4-carbon")).toEqual(["low", "high"]);
    expect(effortsForModel("acp", gemini, undefined, "gemini-3-flash")).toEqual(["none", "low", "medium", "high"]);
    expect(effortsForModel("acp", undefined)).toEqual([...ReasoningEffort.options]);
    expect(effortsForModel("acp", { ...gemini, efforts: [] })).toEqual([...ReasoningEffort.options]);
  });

  test("always keeps the current effort so editing never drops it", () => {
    expect(effortsForModel("gemini", undefined, "max")).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
    expect(effortsForModel("acp", gemini, "xhigh", "gemini-4-carbon")).toEqual(["low", "high", "xhigh"]);
  });
});

describe("AgentForm", () => {
  const role = (modelConfig: AgentRole["modelConfig"]): AgentRole => ({
    id: "agt_01JTESTAGENT00000000000001" as AgentRole["id"], slug: "coder", name: "Coder", description: "", kind: "permanent", defaultDomain: "engineering",
    systemInstructions: "Code.", modelConfig, allowedTools: ["helm.*"], allowedMcpServers: [],
    policyProfile: { name: "coder", defaults: {} as AgentRole["policyProfile"]["defaults"], rules: [] },
    autoArchiveSideChats: true, isDefaultPack: false, createdAt: nowIso(), updatedAt: nowIso(),
  });

  test("API provider mode renders the catalog dropdown and filters reasoning effort", () => {
    const html = renderToStaticMarkup(<AgentForm role={role({ provider: "gemini", model: "gemini-4-carbon", effort: "high" })} close={noop} />);
    expect(options(html)).toContain("Gemini 4 Carbon · gemini-4-carbon");
    expect(html).toContain('type="hidden" name="model" value="gemini-4-carbon"');
    expect(options(html)).toContain("Custom model…");
    // Gemini supports up to xhigh: no "Max" option.
    expect(options(html)).toContain("Xhigh");
    expect(options(html)).not.toContain("Max");
  });

  test("ACP mode replaces the free-text override with the harness model dropdown", () => {
    useHelmStore.setState({ mode: "live", callSystem: (async () => new Promise(() => {})) as unknown as HelmState["callSystem"] });
    primeAcpModels(gemini);
    const html = renderToStaticMarkup(<AgentForm role={role({ provider: "acp", model: "gemini-4-carbon", acpPreset: "gemini-acp", effort: "high" })} close={noop} />);
    expect(html).not.toContain("Model override");
    expect(options(html)).toContain("Harness default (Gemini 4 Neon)");
    expect(selected(html.slice(html.indexOf('aria-label="Model"')))).toBe("Gemini 4 Carbon · gemini-4-carbon");
    // Reasoning effort narrowed to what gemini-4-carbon supports (+ "Default").
    const effortSelect = html.slice(html.indexOf('name="effort"'));
    expect(options(effortSelect.slice(0, effortSelect.indexOf("</select>")))).toEqual(["Default", "Low", "High"]);
  });
});

describe("ApprovalSettings", () => {
  const render = (config: DecisionModelConfig) => {
    useHelmStore.setState({ mode: "live", callSystem: (async () => new Promise(() => {})) as unknown as HelmState["callSystem"] });
    return renderToStaticMarkup(<ApprovalSettingsForm config={config} recent={[]} />);
  };

  test("decision-model API backend uses the catalog dropdown", () => {
    const html = render({ ...DEFAULT_APPROVAL_POLICY, mode: "decision_model", provider: "gemini-decisions", model: "gemini-decision-1" });
    expect(html).toContain('aria-label="Model"');
    expect(options(html)).toContain("Gemini Decision 1 · gemini-decision-1");
    expect(options(html)).toContain("Custom model…");
  });

  test("standard LLM backend filters thinking / effort options", () => {
    const html = render({ ...DEFAULT_APPROVAL_POLICY, mode: "decision_model", provider: "gemini", model: "gemini-3-flash", effort: "none" });
    expect(selected(html.slice(html.indexOf('aria-label="Model"')))).toBe("Gemini 3 Flash · gemini-3-flash");
    expect(html).toContain("Thinking / effort");
    expect(options(html)).not.toContain("Max");
    expect(options(html)).toContain("Disabled");
  });

  test("openai-compatible backend keeps its custom id in the text input", () => {
    const html = render({ ...DEFAULT_APPROVAL_POLICY, mode: "decision_model", provider: "openai-compatible", model: "local-judge", baseUrl: "https://llm.local/v1" });
    expect(html).toContain('aria-label="Custom model id"');
    expect(html).toContain('value="local-judge"');
  });

  test("local ACP harness lists probed models and harness efforts", () => {
    primeAcpModels({ ...gemini, preset: "codex-acp", defaultModelId: "gpt-6-luna",
      models: [{ id: "gpt-6-luna", name: "GPT-6 Luna" }, { id: "gpt-6.2-sol", name: "GPT-6.2 Sol" }], efforts: ["low", "medium", "high"] });
    const html = render({ ...DEFAULT_APPROVAL_POLICY, mode: "decision_model", provider: "acp", model: "default", acpPreset: "codex-acp", effort: "none" });
    expect(options(html)).toContain("Harness default (GPT-6 Luna)");
    expect(options(html)).toContain("GPT-6.2 Sol · gpt-6.2-sol");
    const effortSelect = html.slice(html.indexOf("Thinking / effort"));
    expect(options(effortSelect.slice(0, effortSelect.indexOf("</select>")))).toEqual(["Disabled", "Low", "Medium", "High"]);
  });
});
