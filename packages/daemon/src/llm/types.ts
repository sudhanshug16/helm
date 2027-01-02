import type { ModelConfig } from "@helm/protocol";
import { whenAgain } from "../hub/client";

/** Provider-neutral content blocks used by the agent loop. */
export type LlmBlock =
  | { type: "text"; text: string }
  /** Raster image in a user message; `data` is base64. */
  | { type: "image"; mimeType: string; data: string }
  | {
      type: "tool_use";
      id: string;
      name: string;
      input: Record<string, unknown>;
      /** Set when the streamed arguments were not valid JSON; the runtime returns an error result. */
      invalidInput?: string;
      /** Provider-specific data that must round-trip (e.g. Gemini thought signatures). */
      meta?: Record<string, unknown>;
    }
  | { type: "tool_result"; toolUseId: string; toolName: string; content: string; isError?: boolean }
  /** Provider-native block replayed verbatim to the same provider only (thinking, reasoning items, fallback markers). */
  | { type: "opaque"; provider: string; raw: unknown };

export interface LlmMessage {
  role: "user" | "assistant";
  content: LlmBlock[];
}

export interface LlmToolDef {
  name: string;
  description: string;
  /** JSON Schema (object) for the tool input. */
  inputSchema: Readonly<Record<string, unknown>>;
}

export type LlmStopReason = "end_turn" | "tool_use" | "max_tokens" | "refusal" | "stop_sequence" | "pause_turn" | "other";

export interface LlmUsage {
  /** Uncached input tokens. */
  inputTokens: number;
  outputTokens: number;
  /** Input tokens served from the prompt cache. */
  cacheReadTokens: number;
  /** Input tokens written to the prompt cache. */
  cacheWriteTokens: number;
  /** Provider-reported cost, when available (OpenRouter). */
  reportedCostUsd?: number;
}

export interface LlmRequest {
  config: ModelConfig;
  system: string;
  messages: LlmMessage[];
  tools: LlmToolDef[];
  signal?: AbortSignal;
  /** Helm thread id, sent to the connected Hub in `x-helm-chat` for account affinity (never sent to non-Hub endpoints). */
  chatId?: string;
  /** Called with each streamed text fragment. */
  onTextDelta?: (delta: string) => void;
  /**
   * Ask for a JSON reply matching `schema` (JSON Schema) where the provider supports structured output
   * (OpenAI Responses / chat-completions `json_schema`, Gemini JSON mode). Others ignore it; callers
   * still validate the reply.
   */
  responseFormat?: { name: string; schema: Record<string, unknown> };
}

export interface LlmResponse {
  content: LlmBlock[];
  stopReason: LlmStopReason;
  usage: LlmUsage;
  /** Model that actually served the request (may differ under fallbacks). */
  model: string;
}

export interface LlmResult extends LlmResponse {
  costUsd: number;
}

export interface ProviderContext {
  apiKey?: string;
  fetch: typeof fetch;
  /** Extra HTTP headers added by the router (e.g. `x-helm-chat` when routed to the connected Hub). */
  extraHeaders?: Record<string, string>;
}

export interface LlmProvider {
  readonly id: string;
  complete(req: LlmRequest, ctx: ProviderContext): Promise<LlmResponse>;
}

export class LlmError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly provider?: string,
    /** Plain-English Hub refusal (e.g. per-model-group busy with reset time) when returned directly by the Hub. */
    readonly hubMessage?: string,
  ) {
    super(message);
    this.name = "LlmError";
  }
}

export const emptyUsage = (): LlmUsage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });

/** Parse streamed tool arguments without throwing; invalid JSON is surfaced to the runtime. */
export function parseToolArgs(raw: string): { input: Record<string, unknown>; invalid?: string } {
  if (!raw.trim()) return { input: {} };
  try {
    const v = JSON.parse(raw) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) return { input: v as Record<string, unknown> };
    return { input: {}, invalid: raw };
  } catch {
    return { input: {}, invalid: raw };
  }
}

/** Throw a sanitized error for a non-2xx provider response (never echoes credentials). */
export async function throwHttpError(provider: string, res: Response): Promise<never> {
  let detail = "";
  let hubMessage: string | undefined;
  try {
    const text = await res.text();
    try {
      const j = JSON.parse(text) as {
        error?: { type?: string; message?: string; resetAt?: string | null; resets_at?: number } | string;
        message?: string;
      };
      detail = typeof j.error === "string" ? j.error : (j.error?.message ?? j.message ?? text);
      if (j.error && typeof j.error === "object" && typeof j.error.message === "string") {
        const isHubLimit =
          j.error.type === "hub_busy" ||
          j.error.type === "hub_budget_used" ||
          (j.error.type === "usage_limit_reached" && /on your Hub/i.test(j.error.message));
        if (isHubLimit) {
          const resetAt =
            typeof j.error.resetAt === "string"
              ? j.error.resetAt
              : typeof j.error.resets_at === "number" && Number.isFinite(j.error.resets_at)
                ? new Date(j.error.resets_at * 1000).toISOString()
                : undefined;
          hubMessage = `${j.error.message}${whenAgain(resetAt)}`;
        }
      }
    } catch {
      detail = text;
    }
  } catch {
    // ignore
  }
  throw new LlmError(`${provider} HTTP ${res.status}: ${detail.slice(0, 500)}`, res.status, provider, hubMessage);
}
