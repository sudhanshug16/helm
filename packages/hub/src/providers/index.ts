export * from "./types";
export * from "./claude";
export * from "./codex";
export * from "./antigravity";
export * from "./openai-compat";
export * from "./access";
export * from "./paths";
export * from "./pool";

import type { ProviderType } from "./types";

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
