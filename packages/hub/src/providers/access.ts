import type { HubAccountAccess, HubAccountKind, HubProviderAccess, HubProviderType } from "@helm/protocol";
import { monthStart, nextMonthStart, type HubProvider, type HubStore, type HubUser, type RollingBudgetCheckResult } from "../db";
import { earliestReadyAtForModel } from "./pool";

/**
 * Whether a user may use a provider right now, and why not in words a chat can show. The proxy refuses with it and
 * `GET /api/providers` reports it, so a computer knows the reason without having to try.
 */

const LABEL: Record<HubProviderType, string> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", openai_compatible: "" };
export const providerLabel = (provider: Pick<HubProvider, "type" | "name">): string => LABEL[provider.type] || provider.name;

export const accountKindAllowed = (access: HubAccountAccess, kind: HubAccountKind): boolean => access === "any" || access === kind;

export const READY: HubProviderAccess = { state: "ready", message: "", resetAt: null };

const usd = (n: number): string => `$${n.toFixed(2)}`;
const WINDOW = { "5h": "5-hour", "7d": "weekly", monthly_usd: "monthly" } as const;

export const budgetMessage = (check: Extract<RollingBudgetCheckResult, { allowed: false }>): string =>
  `Your ${WINDOW[check.window]} budget on the Hub is used up (${usd(check.spentUsd)} of ${usd(check.limitUsd)}).`;

/** What stops every provider for this user: a used up money or token budget. */
export function userBudgetAccess(store: HubStore, user: HubUser, check: RollingBudgetCheckResult, now = new Date()): HubProviderAccess {
  if (!check.allowed) return { state: "budget_used", message: budgetMessage(check), resetAt: check.resetAt };
  if (user.monthlyTokenLimit !== null && store.tokensUsedSince(user.id, monthStart(now)) >= user.monthlyTokenLimit) {
    return {
      state: "budget_used",
      message: "Your monthly token limit on the Hub is used up.",
      resetAt: nextMonthStart(now),
    };
  }
  return READY;
}

/** The provider itself, apart from the user's budget. Checks per-model-group limits when `model` is given. */
export function providerAccess(store: HubStore, user: HubUser, provider: HubProvider, now = new Date(), model?: string): HubProviderAccess {
  const label = providerLabel(provider);
  if (!provider.enabled) return { state: "paused", message: `${label} is paused on your Hub.`, resetAt: null };

  const noAccount = (message: string): HubProviderAccess => ({ state: "no_account", message, resetAt: null });
  if (provider.type === "openai_compatible") {
    if (!accountKindAllowed(user.accountAccess, "api_key")) return noAccount(`You may not use the Hub's API keys, and ${label} has nothing else.`);
    return READY;
  }
  const all = store.listProviderAccounts(provider.id);
  if (!all.length) return noAccount(`${label} on your Hub has no account yet.`);
  const mine = all.filter((a) => accountKindAllowed(user.accountAccess, a.kind));
  if (!mine.length) return noAccount(`${label} on your Hub has no ${user.accountAccess === "api_key" ? "API key" : "subscription"} for you.`);
  const enabled = mine.filter((a) => !a.disabled);
  if (!enabled.length) return { state: "paused", message: `Every ${label} account on your Hub is paused.`, resetAt: null };
  const limitsByAccount = store.listProviderAccountLimits(provider.id, now);
  const earliest = earliestReadyAtForModel(enabled, limitsByAccount, provider.type, user.accountAccess, model, now.getTime());
  if (earliest) return { state: "busy", message: `Every ${label} account on your Hub has reached its limit.`, resetAt: earliest };
  return READY;
}
