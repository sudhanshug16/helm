import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { DEFAULT_APPROVAL_POLICY, DecisionModelConfig, DecisionModelConfigPatch, type DecisionModelVerdictRecord } from "@helm/protocol";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import {
  ApprovalSettingsForm, approvalModeBadge, credentialHint, formatProbability, PROVIDER_GROUPS, providerOptionLabel, switchProvider, toPatch, useApprovalStore,
} from "../views/ApprovalSettings";
import { ApprovalModeButton, InboxView } from "../views/InboxView";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReactElement } from "react";

const initialHelm = useHelmStore.getInitialState();
const initialApprovals = useApprovalStore.getInitialState();
afterEach(() => {
  useHelmStore.setState(initialHelm, true);
  useApprovalStore.setState(initialApprovals, true);
});

describe("approval settings helpers", () => {
  test("defaults are open & automatic with gpt-6-luna on the OpenAI Decisions API", () => {
    expect(DEFAULT_APPROVAL_POLICY.mode).toBe("open");
    expect(approvalModeBadge(DEFAULT_APPROVAL_POLICY)).toEqual({ label: "Open · Auto", tone: "ok" });
    expect(approvalModeBadge({ ...DEFAULT_APPROVAL_POLICY, mode: "manual" }).label).toBe("Manual");
    expect(approvalModeBadge({ ...DEFAULT_APPROVAL_POLICY, mode: "decision_model" }).label).toBe("Decision Model · gpt-6-luna");
    expect(approvalModeBadge({ ...DEFAULT_APPROVAL_POLICY, mode: "decision_model", provider: "acp", model: "default" }).label).toBe("Decision Model · ACP");
  });

  test("providers are grouped: decision APIs, standard LLMs, local ACP", () => {
    expect(PROVIDER_GROUPS.map((g) => g.providers)).toEqual([
      ["openai-decisions", "gemini-decisions", "typesafe-jev"],
      ["openai", "openrouter", "openai-compatible", "anthropic", "gemini"],
      ["acp"],
    ]);
    expect(providerOptionLabel("openai-decisions")).toBe("OpenAI Decisions API (gpt-6-luna)");
    expect(providerOptionLabel("gemini-decisions")).toBe("Gemini Decisions API (gemini-decision-1)");
    expect(providerOptionLabel("typesafe-jev")).toBe("TypeSafe AI Jev (jev-latest)");
    expect(providerOptionLabel("openai")).toBe("OpenAI Responses (gpt-6-luna)");
    expect(credentialHint("typesafe-jev")).toBe("auto: secret:typesafe_api_key or env:TYPESAFE_API_KEY");
    expect(credentialHint("acp")).toBe("");
  });

  test("switching provider swaps default models and credentials, keeps custom ones", () => {
    const gem = switchProvider(DEFAULT_APPROVAL_POLICY, "gemini-decisions");
    expect(gem).toMatchObject({ provider: "gemini-decisions", model: "gemini-decision-1" });
    const jev = switchProvider({ ...gem, apiKeyEnvOrRef: "secret:gemini_api_key" }, "typesafe-jev");
    expect(jev.model).toBe("jev-latest");
    expect(jev.apiKeyEnvOrRef).toBeUndefined();
    const custom = switchProvider({ ...DEFAULT_APPROVAL_POLICY, model: "my-tuned-judge", apiKeyEnvOrRef: "env:MY_KEY" }, "openai");
    expect(custom).toMatchObject({ model: "my-tuned-judge", apiKeyEnvOrRef: "env:MY_KEY", effort: "none" });
    const acp = switchProvider(DEFAULT_APPROVAL_POLICY, "acp");
    expect(acp).toMatchObject({ provider: "acp", model: "default", acpPreset: "codex-acp" });
    expect(acp.apiKeyEnvOrRef).toBeUndefined();
    const back = switchProvider({ ...acp, acpCommand: "x", acpArgs: ["y"] }, "openai-decisions");
    expect(back.acpPreset).toBeUndefined();
    expect(back.acpCommand).toBeUndefined();
    expect(DecisionModelConfig.safeParse(back).success).toBe(true);
  });

  test("patches clear blank optional fields and validate", () => {
    const patch = toPatch({ ...DEFAULT_APPROVAL_POLICY, mode: "decision_model", baseUrl: "  ", apiKeyEnvOrRef: "secret:openai_api_key" });
    expect(patch).toMatchObject({ mode: "decision_model", baseUrl: null, apiKeyEnvOrRef: "secret:openai_api_key", acpPreset: null, acpCommand: null, acpArgs: null });
    expect(DecisionModelConfigPatch.safeParse(patch).success).toBe(true);
    expect(formatProbability(0.876)).toBe("88%");
    expect(formatProbability(undefined)).toBeUndefined();
  });
});

describe("approval settings view", () => {
  const render = (config: DecisionModelConfig) => {
    const recent: DecisionModelVerdictRecord[] = [{ id: "dmv_1", createdAt: "2026-12-08T10:00:00.000Z", roleName: "Coder", tool: "acp.execute", target: "rm -rf /", riskClass: "low_write",
        verdict: "deny", reason: "wipes the disk", provider: "openai-decisions", model: "gpt-6-luna", probability: 0.03, latencyMs: 84, fallbackUsed: false }];
    useHelmStore.setState({ callSystem: (async () => { throw new Error("offline"); }) as unknown as HelmState["callSystem"] });
    return renderToStaticMarkup(<ApprovalSettingsForm config={config} recent={recent} />);
  };

  test("open mode shows the three mode cards and no judge form", () => {
    const html = render(DEFAULT_APPROVAL_POLICY);
    expect(html).toContain("Open (Automatic)");
    expect(html).toContain("Decision Model");
    expect(html).toContain("Manual (Inbox)");
    expect(html).toContain("Open · Auto");
    expect(html).not.toContain("Decision prompt");
    expect(html).toContain("Recent verdicts");
    expect(html).toContain("rm -rf /");
    expect(html).toContain("3%");
  });

  test("decision-model APIs show threshold, credential helper, prompt, and dry run", () => {
    const html = render({ ...DEFAULT_APPROVAL_POLICY, mode: "decision_model" });
    expect(html).toContain("Allow threshold");
    expect(html).not.toContain("Thinking / effort");
    expect(html).toContain("Save to Secrets");
    expect(html).toContain("auto: secret:openai_api_key or env:OPENAI_API_KEY");
    expect(html).toContain("Reset to default");
    expect(html).toContain("Test YES/NO");
    expect(html).toContain("Writes &amp; commands (skip reads)");
    expect(html).toContain("Ask me in Inbox");
    expect(html).toContain("Decision Model APIs (fastest, ~50–150ms, zero output tokens)");
  });

  test("LLM and ACP backends show thinking effort (default Disabled); ACP needs no key", () => {
    const llm = render({ ...DEFAULT_APPROVAL_POLICY, mode: "decision_model", provider: "openai" });
    expect(llm).toContain("Thinking / effort");
    expect(llm).toMatch(/<option value="none" selected="">Disabled<\/option>/);
    const acp = render({ ...DEFAULT_APPROVAL_POLICY, mode: "decision_model", provider: "acp", model: "default", acpPreset: "claude-acp" });
    expect(acp).toContain("Harness");
    expect(acp).toContain("Codex (ACP)");
    expect(acp).toContain("Antigravity (ACP)");
    expect(acp).toContain("no MCP servers");
    expect(acp).not.toContain("Save to Secrets");
    expect(acp).not.toContain("/path/to/acp-agent");
    const customAcp = render({ ...DEFAULT_APPROVAL_POLICY, mode: "decision_model", provider: "acp", model: "default", acpPreset: "custom" });
    expect(customAcp).toContain("/path/to/acp-agent");
  });
});

describe("Inbox ↔ Settings → Approvals", () => {
  test("Inbox tabs are Decisions | Boundary proposals | Quiet Time — no Approvals tab", () => {
    const html = renderToStaticMarkup(<InboxView quietFocus={0} />);
    expect(html).toContain("Decisions");
    expect(html).toContain("Boundary proposals");
    expect(html).toContain("Quiet Time");
    expect(html).toContain("aria-pressed");
    expect(html).not.toContain(">Approvals<");
    expect(html).not.toContain("Open (Automatic)");
    const source = readFileSync(join(import.meta.dir, "..", "views/InboxView.tsx"), "utf8");
    expect(source).not.toContain('value: "approvals"');
    expect(source).not.toContain("<ApprovalSettings");
  });

  test("the header mode pill shows the mode and routes to Settings → Approvals", () => {
    const html = renderToStaticMarkup(<ApprovalModeButton config={DEFAULT_APPROVAL_POLICY} openSettings={() => {}} />);
    expect(html).toContain("Open · Auto");
    expect(html).toContain("Settings → Approvals");
    expect(renderToStaticMarkup(<ApprovalModeButton config={{ ...DEFAULT_APPROVAL_POLICY, mode: "manual" }} openSettings={() => {}} />)).toContain("Manual");

    const opened: string[] = [];
    const button = ApprovalModeButton({ config: DEFAULT_APPROVAL_POLICY, openSettings: (tab) => opened.push(tab) }) as ReactElement<{ onClick: () => void }>;
    button.props.onClick();
    expect(opened).toEqual(["approvals"]);

    useHelmStore.getState().navigate("inbox");
    ApprovalModeButton({ config: DEFAULT_APPROVAL_POLICY, openSettings: useHelmStore.getState().openSettings }).props.onClick();
    expect(useHelmStore.getState()).toMatchObject({ section: "settings", settingsTab: "approvals" });
  });
});
