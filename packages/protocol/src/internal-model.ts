import { z } from "zod";
import { AcpPreset } from "./acp";
import { ReasoningEffort } from "./agents";

/**
 * Helm's internal / background model (synced setting `agents.internalModel`):
 * what `AgentRuntime.complete()` uses for one-shot internal work (Memory Writer,
 * Habit Learner, Authorization Judge, Studio suggestions). Never a chat model.
 *
 * - `codex` (default): the shared `codex app-server` with `gpt-6-luna`, low effort, priority tier.
 * - `acp`: a warm, bare ACP session (preset or custom command).
 * - `cloud`: a direct API provider/model (honors the Helm Hub LLM proxy when enabled).
 */
export const INTERNAL_MODEL_SETTING_KEY = "agents.internalModel";

export const InternalModelMode = z.enum(["codex", "acp", "cloud"]);
export type InternalModelMode = z.infer<typeof InternalModelMode>;

/** Direct API providers usable for `cloud` internal calls. */
export const InternalCloudProvider = z.enum(["openai", "anthropic", "gemini", "openrouter", "openai-compatible"]);
export type InternalCloudProvider = z.infer<typeof InternalCloudProvider>;

export const INTERNAL_MODEL_DEFAULT_CODEX_MODEL = "gpt-6-luna";

/** Default model per cloud provider (fast, cheap tiers). */
export const INTERNAL_CLOUD_DEFAULT_MODELS: Readonly<Record<InternalCloudProvider, string>> = {
  openai: "gpt-6-luna",
  anthropic: "claude-haiku-5-5",
  gemini: "gemini-3-flash",
  openrouter: "openai/gpt-6-luna",
  "openai-compatible": "gpt-6-luna",
};

const ApiKeyRef = z.string().regex(/^(env|secret):[\w./-]+$/, "use env:VAR or secret:ref, never a raw key");

export const InternalModelConfig = z.object({
  mode: InternalModelMode.default("codex"),
  /** Model id for the selected mode (`default` keeps an ACP harness's own model). */
  model: z.string().min(1).default(INTERNAL_MODEL_DEFAULT_CODEX_MODEL),
  /** Reasoning effort (absent = the backend's own default). The shipped default is `low`. */
  effort: ReasoningEffort.optional(),
  /** Priority / fast service tier where the backend supports it. */
  fast: z.boolean().default(true),
  /** Output cap / sampling for `cloud` (ignored by local harnesses). */
  maxTokens: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
  /* ---- `acp` ---- */
  acpPreset: AcpPreset.optional(),
  acpCommand: z.string().min(1).optional(),
  acpArgs: z.array(z.string()).optional(),
  /* ---- `cloud` ---- */
  provider: InternalCloudProvider.optional(),
  baseUrl: z.url().optional(),
  apiKeyEnvOrRef: ApiKeyRef.optional(),
  /** Try the other backends available on this pod when the configured one is not (e.g. `codex` not on PATH). */
  fallback: z.boolean().default(true),
});
export type InternalModelConfig = z.infer<typeof InternalModelConfig>;

/** Partial patch (absent keys stay absent; `null` clears an optional field). */
export const InternalModelConfigPatch = z.object({
  mode: InternalModelMode.optional(),
  model: z.string().min(1).optional(),
  effort: ReasoningEffort.nullish(),
  fast: z.boolean().optional(),
  maxTokens: z.number().int().positive().nullish(),
  temperature: z.number().min(0).max(2).nullish(),
  acpPreset: AcpPreset.nullish(),
  acpCommand: z.string().min(1).nullish(),
  acpArgs: z.array(z.string()).nullish(),
  provider: InternalCloudProvider.nullish(),
  baseUrl: z.url().nullish(),
  apiKeyEnvOrRef: ApiKeyRef.nullish(),
  fallback: z.boolean().optional(),
});
export type InternalModelConfigPatch = z.infer<typeof InternalModelConfigPatch>;

/** Shipped default: Codex app-server, `gpt-6-luna`, low effort, priority tier, fallback on. */
export const DEFAULT_INTERNAL_MODEL: InternalModelConfig = InternalModelConfig.parse({ effort: "low" });

/** Merge a patch into a config (`null` clears optional fields). */
export function mergeInternalModelConfig(base: InternalModelConfig, patch: InternalModelConfigPatch): InternalModelConfig {
  const merged: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v === null) delete merged[k];
    else merged[k] = v;
  }
  return InternalModelConfig.parse(merged);
}

/** Purposes with a dedicated hidden `system_internal` thread (any other string is allowed too). */
export const INTERNAL_PURPOSES = ["memory_writer", "habit_learner", "authz_judge", "studio_suggest", "chat_title"] as const;
export type InternalPurpose = (typeof INTERNAL_PURPOSES)[number] | (string & {});
