import {
  ACP_DEFAULT_MODEL,
  INTERNAL_CLOUD_DEFAULT_MODELS,
  INTERNAL_MODEL_DEFAULT_CODEX_MODEL,
  InternalModelConfig,
  type InternalCloudProvider,
  type InternalModelMode,
  type ModelConfig,
} from "@helm/protocol";
import type { z } from "zod";

/** Why `AgentRuntime.complete()` failed. */
export type InternalCompleteFailure =
  /** No backend can run on this pod (or the configured one is missing and fallback found nothing). */
  | "unavailable"
  /** The model reached for a tool. */
  | "tool_use"
  /** The reply never parsed / validated against the schema (after one repair attempt). */
  | "malformed"
  /** Cancelled by the caller, the owner's Stop, or the timeout. */
  | "cancelled"
  | "timeout"
  /** The backend errored, refused, or cut the reply off. */
  | "failed";

export class InternalCompleteError extends Error {
  constructor(
    readonly reason: InternalCompleteFailure,
    message: string,
    readonly runId?: string,
  ) {
    super(message);
    this.name = "InternalCompleteError";
  }
}

/** One concrete backend attempt for an internal completion. */
export type InternalBackend =
  | { mode: "codex"; model: string; effort?: InternalModelConfig["effort"]; fast: boolean }
  | { mode: "acp"; model: string; effort?: InternalModelConfig["effort"]; acpPreset?: InternalModelConfig["acpPreset"]; acpCommand?: string; acpArgs?: string[] }
  | { mode: "cloud"; config: ModelConfig };

/** Default credential refs tried for a cloud provider when none is configured (secret first, then env). */
export const CLOUD_CREDENTIAL_REFS: Readonly<Record<InternalCloudProvider, string[]>> = {
  openai: ["secret:openai_api_key", "env:OPENAI_API_KEY"],
  anthropic: ["secret:anthropic_api_key", "env:ANTHROPIC_API_KEY"],
  gemini: ["secret:gemini_api_key", "env:GEMINI_API_KEY"],
  openrouter: ["secret:openrouter_api_key", "env:OPENROUTER_API_KEY"],
  "openai-compatible": ["secret:openai_compatible_api_key"],
};

/**
 * The internal-model view of an agent role's model (Studio keeps using the App Builder's model):
 * `codex-acp` without a custom command → native Codex, any other ACP → bare ACP, else cloud.
 */
export function internalModelFromRole(model: ModelConfig): InternalModelConfig {
  if (model.provider === "acp") {
    if (model.acpPreset === "codex-acp" && !model.acpCommand) {
      return InternalModelConfig.parse({
        mode: "codex",
        model: model.model === ACP_DEFAULT_MODEL ? INTERNAL_MODEL_DEFAULT_CODEX_MODEL : model.model,
        ...(model.effort ? { effort: model.effort } : {}),
        fast: model.fast ?? false,
        acpPreset: model.acpPreset,
        fallback: false,
      });
    }
    return InternalModelConfig.parse({
      mode: "acp",
      model: model.model,
      ...(model.effort ? { effort: model.effort } : {}),
      fast: model.fast ?? false,
      ...(model.acpPreset ? { acpPreset: model.acpPreset } : {}),
      ...(model.acpCommand ? { acpCommand: model.acpCommand } : {}),
      ...(model.acpArgs ? { acpArgs: model.acpArgs } : {}),
      fallback: false,
    });
  }
  return InternalModelConfig.parse({
    mode: "cloud",
    model: model.model,
    ...(model.effort ? { effort: model.effort } : {}),
    fast: model.fast ?? false,
    provider: model.provider,
    ...(model.maxTokens ? { maxTokens: model.maxTokens } : {}),
    ...(model.temperature !== undefined ? { temperature: model.temperature } : {}),
    ...(model.baseUrl ? { baseUrl: model.baseUrl } : {}),
    ...(model.apiKeyEnvOrRef ? { apiKeyEnvOrRef: model.apiKeyEnvOrRef } : {}),
    fallback: false,
  });
}

/** Fallback order after the configured mode. */
export const INTERNAL_FALLBACK_ORDER: Readonly<Record<InternalModelMode, InternalModelMode[]>> = {
  codex: ["cloud", "acp"],
  acp: ["codex", "cloud"],
  cloud: ["codex", "acp"],
};

/** Strip code fences / prose around the first JSON object or array in a model reply. */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const candidates: string[] = [trimmed];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  for (const [open, close] of [["{", "}"], ["[", "]"]] as const) {
    const start = trimmed.indexOf(open);
    const end = trimmed.lastIndexOf(close);
    if (start >= 0 && end > start) candidates.push(trimmed.slice(start, end + 1));
  }
  for (const c of candidates) {
    if (!c) continue;
    try {
      return JSON.parse(c) as unknown;
    } catch {
      // next candidate
    }
  }
  return undefined;
}

/** Parse + validate a reply against `schema`. */
export function parseStructured<T>(text: string, schema: z.ZodType<T>): { ok: true; value: T } | { ok: false; error: string } {
  const json = extractJson(text);
  if (json === undefined) return { ok: false, error: "the reply was not valid JSON" };
  const parsed = schema.safeParse(json);
  if (parsed.success) return { ok: true, value: parsed.data };
  const issues = parsed.error.issues.slice(0, 5).map((i) => `${i.path.length ? i.path.map(String).join(".") : "(root)"}: ${i.message}`);
  return { ok: false, error: issues.join("; ") };
}

/** The one repair turn: the original request, the bad reply, and what was wrong with it. */
export function repairPrompt(user: string, reply: string, error: string): string {
  return [
    user,
    "",
    "Your previous reply could not be used:",
    "```",
    reply.slice(0, 8000),
    "```",
    `Problem: ${error}`,
    "Reply again with only the corrected JSON, with no prose and no code fences.",
  ].join("\n");
}

export const cloudDefaultModel = (provider: InternalCloudProvider): string => INTERNAL_CLOUD_DEFAULT_MODELS[provider];
