import { describe, expect, test } from "bun:test";
import {
  APPROVAL_POLICY_SETTING_KEY,
  DaemonSystemMethods,
  DEFAULT_APPROVAL_POLICY,
  DEFAULT_DECISION_MODEL_PROMPT,
  DECISION_MODEL_DEFAULT_MODELS,
  DecisionModelConfig,
  mergeDecisionModelConfig,
  OPEN_RISK_VERDICTS,
  ReasoningEffort,
  RiskClass,
} from "../index";

describe("approval policy", () => {
  test("defaults are open & automatic with the openai-decisions judge preconfigured", () => {
    expect(APPROVAL_POLICY_SETTING_KEY).toBe("policy.approval");
    expect(DEFAULT_APPROVAL_POLICY).toMatchObject({
      mode: "open",
      scope: "writes_and_exec",
      provider: "openai-decisions",
      model: "gpt-6-luna",
      effort: "none",
      threshold: 0.5,
      fallback: "deny",
      timeoutMs: 15000,
      prompt: DEFAULT_DECISION_MODEL_PROMPT,
    });
    expect(DECISION_MODEL_DEFAULT_MODELS["gemini-decisions"]).toBe("gemini-decision-1");
    expect(DECISION_MODEL_DEFAULT_MODELS["typesafe-jev"]).toBe("jev-latest");
  });

  test("OPEN_RISK_VERDICTS allows every risk class", () => {
    for (const r of RiskClass.options) expect(OPEN_RISK_VERDICTS[r]).toBe("allow");
  });

  test("reasoning effort accepts none (thinking disabled)", () => {
    expect(ReasoningEffort.parse("none")).toBe("none");
  });

  test("config rejects raw keys and out-of-range thresholds", () => {
    expect(DecisionModelConfig.safeParse({ apiKeyEnvOrRef: "sk-raw" }).success).toBe(false);
    expect(DecisionModelConfig.safeParse({ threshold: 1 }).success).toBe(false);
    expect(DecisionModelConfig.parse({ apiKeyEnvOrRef: "secret:openai_api_key", threshold: 0.8 }).threshold).toBe(0.8);
  });

  test("mergeDecisionModelConfig only changes named keys and clears nulls", () => {
    const base = DecisionModelConfig.parse({ mode: "decision_model", provider: "openai", apiKeyEnvOrRef: "env:X", threshold: 0.7 });
    const merged = mergeDecisionModelConfig(base, { mode: "manual", apiKeyEnvOrRef: null });
    expect(merged.mode).toBe("manual");
    expect(merged.provider).toBe("openai");
    expect(merged.threshold).toBe(0.7);
    expect(merged.apiKeyEnvOrRef).toBeUndefined();
  });

  test("rpc schemas", () => {
    const test = DaemonSystemMethods["policy.approval.test"].input.parse({ tool: "acp.execute" });
    expect(test).toMatchObject({ tool: "acp.execute", target: "", args: {}, riskClass: "low_write" });
    expect(DaemonSystemMethods["policy.approval.set"].input.parse({ config: { mode: "manual" } }).config).toEqual({ mode: "manual" });
    expect(DaemonSystemMethods["policy.approval.get"].input.parse(undefined)).toEqual({});
  });
});
