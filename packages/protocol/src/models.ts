import { z } from "zod";
import { AcpPreset } from "./acp";
import { ReasoningEffort, type ModelProvider } from "./agents";
import type { DecisionModelProvider } from "./approval";
import { Timestamp } from "./common";

/**
 * Model discovery: what a provider or local ACP harness can run, so the UI
 * offers a dropdown instead of a free-text model id (with a custom escape hatch).
 */

/** One selectable model. `efforts` narrows the reasoning efforts it supports, when known. */
export const AcpModelOption = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  efforts: z.array(ReasoningEffort).optional(),
});
export type AcpModelOption = z.infer<typeof AcpModelOption>;

/** Result of `acp.models`: models + reasoning efforts a local ACP harness advertises on `session/new`. */
export const AcpModelsResult = z.object({
  preset: AcpPreset,
  models: z.array(AcpModelOption),
  defaultModelId: z.string().optional(),
  efforts: z.array(ReasoningEffort).default([]),
  defaultEffort: ReasoningEffort.optional(),
  fetchedAt: Timestamp,
  /** acp_probe: freshly probed · cached: a recent probe · catalog: probing failed (see `note`). */
  source: z.enum(["acp_probe", "catalog", "cached"]),
  note: z.string().optional(),
});
export type AcpModelsResult = z.infer<typeof AcpModelsResult>;

/** Every non-ACP provider that takes a model id: direct API providers plus decision-model APIs. */
export type DirectModelProvider = Exclude<ModelProvider | DecisionModelProvider, "acp">;

const m = (id: string, name: string, description?: string): AcpModelOption => ({ id, name, ...(description ? { description } : {}) });

/** Curated fallback catalog for direct API and decision-model providers (newest / flagship first). */
export const DIRECT_PROVIDER_MODELS: Readonly<Record<DirectModelProvider, readonly AcpModelOption[]>> = {
  anthropic: [
    m("claude-opus-5-5", "Claude Opus 5.5"),
    m("claude-sonnet-5-5", "Claude Sonnet 5.5"),
    m("claude-haiku-5-5", "Claude Haiku 5.5"),
    m("claude-fable-5-2", "Claude Fable 5.2"),
  ],
  openai: [
    m("gpt-6.2-sol", "GPT-6.2 Sol"),
    m("gpt-6.2-astra", "GPT-6.2 Astra"),
    m("gpt-6.1-terra", "GPT-6.1 Terra"),
    m("gpt-6-luna", "GPT-6 Luna"),
  ],
  gemini: [
    m("gemini-4-neon", "Gemini 4 Neon"),
    m("gemini-4-carbon", "Gemini 4 Carbon"),
    m("gemini-4-hydrogen", "Gemini 4 Hydrogen"),
    m("gemini-3-flash", "Gemini 3 Flash"),
  ],
  openrouter: [
    m("anthropic/claude-opus-5-5", "Claude Opus 5.5 (Anthropic)"),
    m("openai/gpt-6.2-sol", "GPT-6.2 Sol (OpenAI)"),
    m("openai/gpt-6-luna", "GPT-6 Luna (OpenAI)"),
    m("google/gemini-4-neon", "Gemini 4 Neon (Google)"),
  ],
  "openai-compatible": [],
  "openai-decisions": [m("gpt-6-luna", "GPT-6 Luna")],
  "gemini-decisions": [m("gemini-decision-1", "Gemini Decision 1")],
  "typesafe-jev": [m("jev-latest", "Jev (latest)")],
};

const ALL_EFFORTS: readonly ReasoningEffort[] = ReasoningEffort.options;

/**
 * Reasoning efforts each direct provider accepts. Decision-model APIs return a
 * calibrated probability and take no effort (they use a threshold instead).
 */
export const PROVIDER_SUPPORTED_EFFORTS: Readonly<Record<DirectModelProvider, readonly ReasoningEffort[]>> = {
  openai: ALL_EFFORTS,
  anthropic: ALL_EFFORTS,
  gemini: ["none", "low", "medium", "high", "xhigh"],
  openrouter: ALL_EFFORTS,
  "openai-compatible": ALL_EFFORTS,
  "openai-decisions": [],
  "gemini-decisions": [],
  "typesafe-jev": [],
};

/** Flagship / fast Codex models `codex-acp` accepts via `session/set_config_option` even when its bundled list predates them. */
export const CODEX_KNOWN_MODELS: readonly AcpModelOption[] = DIRECT_PROVIDER_MODELS.openai;
