export * from "./types";
export * from "./claude";
export * from "./codex";
export * from "./antigravity";
export * from "./openai-compat";

import { PROVIDER_TYPES, type ProviderProtocol, type ProviderType } from "./types";

export function isProviderType(value: string): value is ProviderType {
  return (PROVIDER_TYPES as readonly string[]).includes(value);
}

/** Map a Hub provider type to the wire protocol its `/p/<slug>` endpoint speaks. */
export function providerProtocol(type: ProviderType): ProviderProtocol {
  switch (type) {
    case "claude":
      return "anthropic";
    case "codex":
      return "openai-responses";
    case "antigravity":
      return "gemini";
    case "openai_compatible":
      return "openai";
  }
}

/** True for OAuth subscription providers (Claude, Codex, Antigravity) vs API-key OpenAI-compatible providers. */
export function isSubscriptionProvider(type: ProviderType): boolean {
  return type === "claude" || type === "codex" || type === "antigravity";
}

/**
 * True when an account's `expiresAt` timestamp is already expired or within `skewMs` (default 5 min) of expiring.
 * Returns `false` if `expiresAt` is absent or unparseable.
 */
export function isTokenExpiringSoon(
  expiresAt: string | number | Date | null | undefined,
  skewMs = 5 * 60_000,
  nowMs = Date.now(),
): boolean {
  if (expiresAt === null || expiresAt === undefined || expiresAt === "") return false;
  let expiryMs: number;
  if (expiresAt instanceof Date) {
    expiryMs = expiresAt.getTime();
  } else if (typeof expiresAt === "number") {
    expiryMs = expiresAt;
  } else {
    expiryMs = Date.parse(expiresAt);
  }
  if (!Number.isFinite(expiryMs)) return false;
  return expiryMs - skewMs <= nowMs;
}
