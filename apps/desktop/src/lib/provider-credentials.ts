import { splitArgs } from "./shell-args";

/** Secret name + env var the daemon looks for when neither a credential ref nor a base URL is set (mirrors `LlmRouter`). */
const PROVIDER_CREDENTIALS: Readonly<Record<string, { secret: string; env: string }>> = {
  openai: { secret: "openai_api_key", env: "OPENAI_API_KEY" },
  gemini: { secret: "gemini_api_key", env: "GEMINI_API_KEY" },
  openrouter: { secret: "openrouter_api_key", env: "OPENROUTER_API_KEY" },
  anthropic: { secret: "anthropic_api_key", env: "ANTHROPIC_API_KEY" },
};

/** Placeholder describing where the key comes from when the credential field is blank. An address of its own gets only a key named here. */
export function credentialHint(provider: string, baseUrl?: string): string {
  const c = baseUrl?.trim() ? undefined : PROVIDER_CREDENTIALS[provider];
  return c ? `auto: secret:${c.secret} or env:${c.env}` : "env:VAR or secret:name";
}

/**
 * Parse the free-typed custom ACP arguments field. Never throws: an unclosed
 * quote (common mid-typing) comes back as `error`; blank text means no args.
 */
export function parseAcpArgsDraft(text: string): { args?: string[]; error?: string } {
  if (!text.trim()) return {};
  try {
    const args = splitArgs(text);
    return args.length ? { args } : {};
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}
