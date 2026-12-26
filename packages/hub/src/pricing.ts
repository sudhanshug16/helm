import type { HubProviderType } from "@helm/protocol";
import type { ProxyProvider } from "./context";

/**
 * Rough list prices (USD per 1M tokens, or per audio minute) used to
 * *estimate* spend for the dashboard and rolling USD budgets. Matching is
 * longest-prefix on the model id (provider prefixes like `anthropic/` or
 * `models/` are stripped first). Unknown models fall back to a per-provider
 * default. These are estimates, not invoices.
 */

interface TokenPrice {
  input: number;
  output: number;
}

const MODEL_PRICES: [prefix: string, price: TokenPrice][] = [
  // Claude (Anthropic & Claude subscription OAuth)
  ["claude-opus-4-6", { input: 5, output: 25 }],
  ["claude-opus-4.6", { input: 5, output: 25 }],
  ["claude-opus-4-5", { input: 5, output: 25 }],
  ["claude-opus-4.5", { input: 5, output: 25 }],
  ["claude-opus-4-1", { input: 15, output: 75 }],
  ["claude-opus-4-0", { input: 15, output: 75 }],
  ["claude-opus-4-2", { input: 15, output: 75 }],
  ["claude-opus-4", { input: 5, output: 25 }],
  ["claude-opus", { input: 5, output: 25 }],
  ["claude-sonnet-4-6", { input: 3, output: 15 }],
  ["claude-sonnet-4.6", { input: 3, output: 15 }],
  ["claude-sonnet-4-5", { input: 3, output: 15 }],
  ["claude-sonnet-4.5", { input: 3, output: 15 }],
  ["claude-sonnet-4", { input: 3, output: 15 }],
  ["claude-sonnet", { input: 3, output: 15 }],
  ["claude-3-7-sonnet", { input: 3, output: 15 }],
  ["claude-3-5-sonnet", { input: 3, output: 15 }],
  ["claude-haiku-4-5", { input: 1, output: 5 }],
  ["claude-haiku-4.5", { input: 1, output: 5 }],
  ["claude-haiku", { input: 1, output: 5 }],
  ["claude-3-5-haiku", { input: 0.8, output: 4 }],
  ["claude-3-haiku", { input: 0.25, output: 1.25 }],
  // OpenAI / Codex
  ["gpt-4o-mini", { input: 0.15, output: 0.6 }],
  ["gpt-4o", { input: 2.5, output: 10 }],
  ["gpt-4.1-nano", { input: 0.1, output: 0.4 }],
  ["gpt-4.1-mini", { input: 0.4, output: 1.6 }],
  ["gpt-4.1", { input: 2, output: 8 }],
  ["gpt-5.3-codex", { input: 1.75, output: 14 }],
  ["gpt-5.2-codex", { input: 1.75, output: 14 }],
  ["gpt-5.2", { input: 1.75, output: 14 }],
  ["gpt-5.1-codex-mini", { input: 0.25, output: 2 }],
  ["gpt-5.1-codex", { input: 1.25, output: 10 }],
  ["gpt-5.1", { input: 1.25, output: 10 }],
  ["gpt-5-codex", { input: 1.25, output: 10 }],
  ["gpt-5-pro", { input: 15, output: 120 }],
  ["gpt-5-nano", { input: 0.05, output: 0.4 }],
  ["gpt-5-mini", { input: 0.25, output: 2 }],
  ["gpt-5", { input: 1.25, output: 10 }],
  ["codex-mini", { input: 1.5, output: 6 }],
  ["o4-mini", { input: 1.1, output: 4.4 }],
  ["o3-mini", { input: 1.1, output: 4.4 }],
  ["o3-pro", { input: 20, output: 80 }],
  ["o3", { input: 2, output: 8 }],
  // Gemini / Antigravity
  ["gemini-3.1-pro", { input: 2, output: 12 }],
  ["gemini-3-pro", { input: 2, output: 12 }],
  ["gemini-3-flash", { input: 0.5, output: 3 }],
  ["gemini-3", { input: 1.25, output: 10 }],
  ["gemini-2.5-pro", { input: 1.25, output: 10 }],
  ["gemini-2.5-flash-lite", { input: 0.1, output: 0.4 }],
  ["gemini-2.5-flash", { input: 0.3, output: 2.5 }],
  ["gemini-2.0-flash", { input: 0.1, output: 0.4 }],
  // Open-weight / Groq
  ["llama-3.3-70b", { input: 0.59, output: 0.79 }],
  ["llama-3.1-8b", { input: 0.05, output: 0.08 }],
];

const FALLBACK_TOKEN_PRICE: TokenPrice = { input: 2, output: 10 };

const PROVIDER_DEFAULTS: Record<ProxyProvider | HubProviderType, TokenPrice> = {
  anthropic: { input: 3, output: 15 },
  claude: { input: 3, output: 15 },
  openai: { input: 2.5, output: 10 },
  codex: { input: 1.5, output: 12 },
  gemini: { input: 0.3, output: 2.5 },
  antigravity: { input: 1.25, output: 10 },
  openai_compatible: { input: 2, output: 10 },
  openrouter: { input: 1, output: 4 },
  sarvam: { input: 0, output: 0 },
  groq: { input: 0.5, output: 0.8 },
};

/** USD per audio minute for transcription models. */
const AUDIO_PER_MINUTE: [prefix: string, usdPerMinute: number][] = [
  ["whisper-large-v3-turbo", 0.04 / 60],
  ["whisper-large-v3", 0.111 / 60],
  ["distil-whisper", 0.02 / 60],
  ["whisper-1", 0.006],
  ["gpt-4o-mini-transcribe", 0.003],
  ["gpt-4o-transcribe", 0.006],
  ["saarika", 0.5 / 60],
  ["saaras", 0.5 / 60],
];

const normalizeModel = (model: string): string => {
  const slash = model.lastIndexOf("/");
  return (slash >= 0 ? model.slice(slash + 1) : model).toLowerCase();
};

function longestPrefix<T>(table: [string, T][], model: string): T | undefined {
  let best: [string, T] | undefined;
  for (const entry of table) {
    if (model.startsWith(entry[0]) && (!best || entry[0].length > best[0].length)) best = entry;
  }
  return best?.[1];
}

/** Cache reads bill at a fraction of the input rate (Anthropic, OpenAI and Gemini list ~0.1x). */
export const CACHE_READ_MULTIPLIER = 0.1;
/** Anthropic bills 5-minute cache writes at 1.25x input; other providers do not surcharge writes. */
export const ANTHROPIC_CACHE_WRITE_MULTIPLIER = 1.25;

export interface CostInput {
  provider: ProxyProvider | HubProviderType | (string & {});
  model: string;
  /** Total prompt tokens, *including* cache reads and cache writes. */
  inputTokens: number;
  outputTokens: number;
  audioSeconds: number;
  /** Prompt tokens served from cache (part of `inputTokens`). */
  cacheReadTokens?: number | undefined;
  /** Prompt tokens written to cache (part of `inputTokens`). */
  cacheWriteTokens?: number | undefined;
  /** Cost the upstream reported itself (OpenRouter `usage.cost`), preferred when present. */
  reportedCostUsd?: number | undefined;
}

const cacheWriteMultiplier = (provider: string, model: string): number =>
  provider === "anthropic" || provider === "claude" || model.startsWith("claude") ? ANTHROPIC_CACHE_WRITE_MULTIPLIER : 1;

const defaultPriceForProvider = (provider: string): TokenPrice =>
  (PROVIDER_DEFAULTS as Record<string, TokenPrice | undefined>)[provider] ?? FALLBACK_TOKEN_PRICE;

/** List-price token cost; `cached` false prices every input token at the full rate. */
function listTokenCost(input: CostInput, model: string, cached: boolean): number {
  if (input.inputTokens <= 0 && input.outputTokens <= 0) return 0;
  const price = longestPrefix(MODEL_PRICES, model) ?? defaultPriceForProvider(input.provider);
  const read = cached ? Math.max(0, input.cacheReadTokens ?? 0) : 0;
  const write = cached ? Math.max(0, input.cacheWriteTokens ?? 0) : 0;
  const uncached = Math.max(0, input.inputTokens - read - write);
  const inputCost =
    uncached * price.input + read * price.input * CACHE_READ_MULTIPLIER + write * price.input * cacheWriteMultiplier(input.provider, model);
  return (inputCost + input.outputTokens * price.output) / 1_000_000;
}

export function estimateCostUsd(input: CostInput): number {
  if (input.reportedCostUsd !== undefined && Number.isFinite(input.reportedCostUsd)) return round(input.reportedCostUsd);
  const model = normalizeModel(input.model);
  let cost = listTokenCost(input, model, true);
  if (input.audioSeconds > 0) {
    const perMinute = longestPrefix(AUDIO_PER_MINUTE, model) ?? 0.006;
    cost += (input.audioSeconds / 60) * perMinute;
  }
  return round(cost);
}

/**
 * Estimated USD the prompt cache saved versus sending every prompt token uncached
 * (list prices). Negative when cache-write surcharges outweighed the read discount.
 */
export function estimateCacheSavingsUsd(input: CostInput): number {
  if (!(input.cacheReadTokens ?? 0) && !(input.cacheWriteTokens ?? 0)) return 0;
  const model = normalizeModel(input.model);
  return round(listTokenCost(input, model, false) - listTokenCost(input, model, true));
}

const round = (n: number): number => Math.round(n * 1e8) / 1e8;
