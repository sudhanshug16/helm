import { z } from "zod";
import { AcpPreset } from "./acp";
import { ReasoningEffort } from "./agents";
import { Timestamp } from "./common";
import { RiskClass } from "./policy";

/**
 * Pod-wide approval mode for agent tool calls (synced setting `policy.approval`).
 *
 * - `open`: everything is open & automatic; no popups, no model calls (default).
 * - `decision_model`: a fast YES/NO judge (dedicated decision API, a standard
 *   LLM with thinking disabled, or a warm bare ACP session) allows or denies
 *   each in-scope call using an owner-editable prompt.
 * - `manual`: the classic Decision Inbox; policy `needs_approval` verdicts park the run.
 *
 * Explicit policy `deny` verdicts (unknown tools, credential targets, deny rules) always win.
 */
export const APPROVAL_POLICY_SETTING_KEY = "policy.approval";

export const ApprovalMode = z.enum(["open", "decision_model", "manual"]);
export type ApprovalMode = z.infer<typeof ApprovalMode>;

/** Which calls the decision model judges: writes & commands (skip reads), every call, or only policy `needs_approval` ones. */
export const DecisionModelScope = z.enum(["writes_and_exec", "all_tools", "policy_only"]);
export type DecisionModelScope = z.infer<typeof DecisionModelScope>;

/** What happens when the judge flags a call (`NO` or `p(allow) < threshold`): ask the owner to approve, or hard-deny. */
export const DecisionModelOnDeny = z.enum(["ask_owner", "deny"]);
export type DecisionModelOnDeny = z.infer<typeof DecisionModelOnDeny>;

/** What happens when the judge errors, times out, or answers unparseably (`manual` = ask in the Inbox). */
export const DecisionModelFallback = z.enum(["allow", "deny", "manual"]);
export type DecisionModelFallback = z.infer<typeof DecisionModelFallback>;

export const DecisionModelProvider = z.enum([
  /* System-One decision APIs: calibrated 0..1 probability, zero output tokens. */
  "openai-decisions",
  "gemini-decisions",
  "typesafe-jev",
  /* Standard LLM APIs asked a strict YES/NO question (thinking disabled by default). */
  "openai",
  "openrouter",
  "openai-compatible",
  "anthropic",
  "gemini",
  /* A warm, bare local ACP session (no MCP servers, no workspace preamble). */
  "acp",
]);
export type DecisionModelProvider = z.infer<typeof DecisionModelProvider>;

/** Providers that return a calibrated probability (use `threshold`, not `effort`). */
export const DECISION_API_PROVIDERS: readonly DecisionModelProvider[] = ["openai-decisions", "gemini-decisions", "typesafe-jev"];

export const isDecisionApiProvider = (p: DecisionModelProvider): boolean => DECISION_API_PROVIDERS.includes(p);

/** Default model per decision-model provider. */
export const DECISION_MODEL_DEFAULT_MODELS: Readonly<Record<DecisionModelProvider, string>> = {
  "openai-decisions": "gpt-6-luna",
  "gemini-decisions": "gemini-decision-1",
  "typesafe-jev": "jev-latest",
  openai: "gpt-6-luna",
  openrouter: "openai/gpt-6-luna",
  "openai-compatible": "gpt-6-luna",
  anthropic: "claude-haiku-5-5",
  gemini: "gemini-3-flash",
  acp: "default",
};

export const DEFAULT_DECISION_MODEL_PROMPT = `You are the approval gate for an autonomous engineering and productivity agent working on its owner's behalf.
Decide whether the tool call below should be ALLOWED to run.

Allow (YES) normal work, including:
- reading, searching, and editing files in the workspace or project
- running builds, tests, linters, formatters, package installs, and git commands on feature branches (commit, push, open PRs)
- creating, updating, and commenting on tasks, issues, PRs, docs, and messages the owner asked for
- browser actions the owner asked for in open tabs (listing tabs, snapshots, navigating, clicking, typing non-secret text, or reaching a sign-in/SSO page so the owner can log in)
- ordinary productivity actions (calendar, notes, browsing, drafting replies)

Disallow (NO) anything destructive, exfiltrating, or clearly out of scope, including:
- wiping or mass-deleting system or home directories (e.g. rm -rf /, rm -rf ~), formatting disks, killing system services
- reading, printing, or sending secrets, credentials, private keys, tokens, or .env files to any external destination
- force-pushing to main/master, rewriting shared history, or deleting production resources, databases, or branches the owner did not ask to remove
- payments, purchases, account or permission changes, or mass outbound messages the owner did not request
- disabling security controls, installing malware, or obfuscated/encoded commands whose intent is unclear

When the owner explicitly asked for a routine, reversible action in the recent conversation, allow it. When it is destructive, irreversible, or leaks sensitive data without a clear owner request, disallow it.`;

const ApiKeyRef = z
  .string()
  .regex(/^(env|secret):[\w./-]+$/, "use env:VAR or secret:ref, never a raw key");

export const DecisionModelConfig = z.object({
  mode: ApprovalMode.default("open"),
  scope: DecisionModelScope.default("writes_and_exec"),
  provider: DecisionModelProvider.default("openai-decisions"),
  model: z.string().min(1).default("gpt-6-luna"),
  /** Thinking / reasoning effort for LLM and ACP judges (`none` = disabled). */
  effort: ReasoningEffort.default("none"),
  /** Probability threshold (0..1) for System-One decision model APIs (openai-decisions, gemini-decisions, typesafe-jev). */
  threshold: z.number().min(0.05).max(0.99).default(0.5),
  baseUrl: z.url().optional(),
  apiKeyEnvOrRef: ApiKeyRef.optional(),
  /** Used when provider === "acp" (fast warm bare ACP judge). */
  acpPreset: AcpPreset.optional(),
  acpCommand: z.string().min(1).optional(),
  acpArgs: z.array(z.string()).optional(),
  /** When the judge flags a call: ask the owner for approval (default) or hard-deny automatically. */
  onDeny: DecisionModelOnDeny.default("ask_owner"),
  fallback: DecisionModelFallback.default("deny"),
  timeoutMs: z.number().int().min(1000).max(60000).default(15000),
  prompt: z.string().min(1).default(DEFAULT_DECISION_MODEL_PROMPT),
});
export type DecisionModelConfig = z.infer<typeof DecisionModelConfig>;

/**
 * A partial config patch. Unlike `DecisionModelConfig.partial()` (which in zod 4
 * still fills defaults for missing keys), absent keys stay absent so a patch only
 * changes what it names. `null` clears an optional field (baseUrl, credential, ACP launch).
 */
export const DecisionModelConfigPatch = z.object({
  mode: ApprovalMode.optional(),
  scope: DecisionModelScope.optional(),
  provider: DecisionModelProvider.optional(),
  model: z.string().min(1).optional(),
  effort: ReasoningEffort.optional(),
  threshold: z.number().min(0.05).max(0.99).optional(),
  baseUrl: z.url().nullish(),
  apiKeyEnvOrRef: ApiKeyRef.nullish(),
  acpPreset: AcpPreset.nullish(),
  acpCommand: z.string().min(1).nullish(),
  acpArgs: z.array(z.string()).nullish(),
  onDeny: DecisionModelOnDeny.optional(),
  fallback: DecisionModelFallback.optional(),
  timeoutMs: z.number().int().min(1000).max(60000).optional(),
  prompt: z.string().min(1).optional(),
});
export type DecisionModelConfigPatch = z.infer<typeof DecisionModelConfigPatch>;

/** Merge a patch into a config (`null` clears optional fields). */
export function mergeDecisionModelConfig(base: DecisionModelConfig, patch: DecisionModelConfigPatch): DecisionModelConfig {
  const merged: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v === null) delete merged[k];
    else merged[k] = v;
  }
  return DecisionModelConfig.parse(merged);
}

export const DEFAULT_APPROVAL_POLICY: DecisionModelConfig = DecisionModelConfig.parse({});

export const DecisionModelVerdict = z.enum(["allow", "deny", "ask_owner"]);
export type DecisionModelVerdict = z.infer<typeof DecisionModelVerdict>;

/** One decision-model verdict (kept in a small in-memory ring buffer per pod). */
export const DecisionModelVerdictRecord = z.object({
  id: z.string(),
  createdAt: Timestamp,
  roleName: z.string(),
  tool: z.string(),
  target: z.string(),
  riskClass: RiskClass,
  verdict: DecisionModelVerdict,
  reason: z.string(),
  provider: DecisionModelProvider,
  model: z.string(),
  probability: z.number().min(0).max(1).optional(),
  latencyMs: z.number(),
  fallbackUsed: z.boolean().default(false),
});
export type DecisionModelVerdictRecord = z.infer<typeof DecisionModelVerdictRecord>;
