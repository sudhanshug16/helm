import type { LlmUsage } from "./types";

/** USD per million tokens. */
export interface Price {
  input: number;
  output: number;
  /** Prompt-cache read price. Defaults to 10% of input. */
  cacheRead?: number;
  /** Prompt-cache write price. Defaults to 125% of input. */
  cacheWrite?: number;
}

/**
 * List prices (USD / MTok). Anthropic rows are first-party API rates as of
 * 2026-12; OpenAI / Gemini rows are published list prices at time of writing.
 * Override or extend at runtime with `HELM_MODEL_PRICING` (JSON object keyed
 * by model id) or `LlmRouter.setPricing`.
 */
export const DEFAULT_PRICING: Record<string, Price> = {
  // Anthropic
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-mythos-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-fable-5-1": { input: 10, output: 50, cacheRead: 0.25 },
  "claude-mythos-5-1": { input: 10, output: 50, cacheRead: 0.25 },
  "claude-fable-5": { input: 10, output: 50 },
  "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-opus-4-7": { input: 5, output: 25 },
  "claude-opus-4-6": { input: 5, output: 25 },
  "claude-sonnet-5-6": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-sonnet-4-6": { input: 3, output: 15 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-haiku-4-5": { input: 1, output: 5 },
  // OpenAI
  "gpt-6-luna": { input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.1 },
  "gpt-5.2": { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 1.75 },
  "gpt-5.1": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
  "gpt-5": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
  "gpt-5-mini": { input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0.25 },
  "gpt-5-nano": { input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite: 0.05 },
  "gpt-4.1": { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 },
  o3: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 },
  "o4-mini": { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 1.1 },
  // Google
  "gemini-3-pro": { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2 },
  "gemini-2.5-pro": { input: 1.25, output: 10, cacheRead: 0.31, cacheWrite: 1.25 },
  "gemini-2.5-flash": { input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite: 0.3 },
  "gemini-2.5-flash-lite": { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0.1 },
  // Deterministic test provider
  "mock-model": { input: 1, output: 2 },
};

/** Normalize vendor-prefixed / date-suffixed ids: `anthropic/claude-opus-5-5` → `claude-opus-5-5`. */
const normalize = (model: string): string => model.toLowerCase().replace(/^.*\//, "").replace(/^models\//, "");

/** Exact match first, then the longest table key that prefixes the model id. */
export function lookupPrice(model: string, table: Record<string, Price> = DEFAULT_PRICING): Price | undefined {
  const id = normalize(model);
  if (table[id]) return table[id];
  let best: string | undefined;
  for (const key of Object.keys(table)) {
    if (id.startsWith(key) && (!best || key.length > best.length)) best = key;
  }
  return best ? table[best] : undefined;
}

/** USD cost of one call's usage. Unknown models cost 0 unless the provider reported a cost. */
export function estimateCostUsd(model: string, usage: LlmUsage, table?: Record<string, Price>): number {
  if (usage.reportedCostUsd !== undefined) return usage.reportedCostUsd;
  const p = lookupPrice(model, table);
  if (!p) return 0;
  const cacheRead = p.cacheRead ?? p.input * 0.1;
  const cacheWrite = p.cacheWrite ?? p.input * 1.25;
  const usd =
    (usage.inputTokens * p.input +
      usage.outputTokens * p.output +
      usage.cacheReadTokens * cacheRead +
      usage.cacheWriteTokens * cacheWrite) /
    1_000_000;
  return Math.round(usd * 1e8) / 1e8;
}
