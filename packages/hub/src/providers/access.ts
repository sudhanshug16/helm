import type { HubAccountAccess, HubAccountKind, HubProviderAccess, HubProviderType } from "@helm/protocol";
import { monthStart, nextMonthStart, type HubProvider, type HubStore, type HubUser, type RollingBudgetCheckResult } from "../db";
import { earliestReadyAtForModel } from "./pool";
import { isRecord } from "./types";

/**
 * Whether a user may use a provider right now, and why not in words a chat can show. The proxy refuses with it and
 * `GET /api/providers` reports it, so a computer knows the reason without having to try.
 */

const LABEL: Record<HubProviderType, string> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", openai_compatible: "" };
export const providerLabel = (provider: Pick<HubProvider, "type" | "name">): string => LABEL[provider.type] || provider.name;

export const accountKindAllowed = (access: HubAccountAccess, kind: HubAccountKind): boolean => access === "any" || access === kind;

export const READY: HubProviderAccess = { state: "ready", message: "", resetAt: null };

// ---------------------------------------------------------------------------
// R11-F1: Single canonical rule for what a non-admin member may see of accounts
// ---------------------------------------------------------------------------

/** Fields that identify or count individual pool accounts and must NEVER reach a non-admin member. */
const MEMBER_REDACTED_ACCOUNT_KEYS = new Set([
  "accounts",
  "accountCount",
  "activeAccountCount",
  "byAccount",
  "accountId",
  "accountLabel",
  "accountEmail",
]);

/**
 * Single decision point for what a caller may see about Hub provider accounts.
 * - Admins see everything (already secret-free).
 * - Non-admin members see NOTHING of individual accounts: no account id, label, email, list,
 *   per-account breakdown, or account count.
 * Every member-reachable response carrying usage, analytics, logs, limits, errors, or provider
 * state passes through this function.
 */
export function redactAccountDetailsForViewer<T>(value: T, viewerIsAdmin: boolean): T {
  if (viewerIsAdmin || value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactAccountDetailsForViewer(item, false)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (MEMBER_REDACTED_ACCOUNT_KEYS.has(k)) continue;
    out[k] = redactAccountDetailsForViewer(v, false);
  }
  return out as T;
}

// ---------------------------------------------------------------------------
// R11-F2: Single exit for all errors from upstream AI vendors
// ---------------------------------------------------------------------------

/** Extract a concise, control-char-free summary of a raw upstream error for the admin page / server log only. */
export function briefVendorError(rawText: string | undefined, maxLen = 300): string {
  if (!rawText) return "";
  let candidate = rawText;
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (isRecord(parsed)) {
      const errObj = isRecord(parsed.error) ? parsed.error : undefined;
      if (typeof errObj?.message === "string" && errObj.message.trim()) {
        candidate = errObj.message;
      } else if (typeof parsed.message === "string" && parsed.message.trim()) {
        candidate = parsed.message;
      }
    }
  } catch {
    // non-JSON body
  }
  const cleaned = candidate.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function grpcStatusForHttp(status: number): string {
  if (status === 400 || status === 413 || status === 422) return "INVALID_ARGUMENT";
  if (status === 401) return "UNAUTHENTICATED";
  if (status === 403) return "PERMISSION_DENIED";
  if (status === 404) return "NOT_FOUND";
  if (status === 429) return "RESOURCE_EXHAUSTED";
  if (status === 503 || status === 529) return "UNAVAILABLE";
  if (status === 504) return "DEADLINE_EXCEEDED";
  return "INTERNAL";
}

export interface VendorErrorExitParams {
  providerType: HubProviderType;
  status: number;
  kind: string;
  message: string;
  resetAt?: string | null;
  retryAfterSec?: number | null;
  shouldRetry?: boolean;
  headers?: Headers;
}

/**
 * Single exit for every error returned to a member from an AI vendor.
 * Never returns raw upstream text; preserves the HTTP status, `Retry-After`, `x-should-retry`,
 * and each vendor's expected error JSON shape (Claude, Codex, Antigravity/Gemini, OpenAI-compat).
 */
export function buildVendorErrorResponse(params: VendorErrorExitParams): Response {
  const { providerType, status, kind, message, resetAt, retryAfterSec, shouldRetry } = params;
  const headers = params.headers ? new Headers(params.headers) : new Headers();
  headers.set("content-type", "application/json; charset=utf-8");

  if (shouldRetry === false) {
    headers.set("x-should-retry", "false");
  }

  let retrySec: number | undefined;
  if (typeof retryAfterSec === "number" && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    retrySec = Math.max(1, Math.ceil(retryAfterSec));
  } else if (resetAt) {
    const resetMs = Date.parse(resetAt);
    if (Number.isFinite(resetMs) && resetMs > Date.now()) {
      retrySec = Math.max(1, Math.ceil((resetMs - Date.now()) / 1000));
    }
  }
  if (retrySec !== undefined) {
    headers.set("Retry-After", String(retrySec));
  }

  let payload: unknown;
  if (providerType === "codex") {
    const isRateLimit =
      status === 429 &&
      (kind === "usage_limit_reached" || kind === "hub_busy" || kind === "hub_budget_used" || kind === "rate_limit_error");
    if (isRateLimit) {
      const resetMs = resetAt ? Date.parse(resetAt) : Number.NaN;
      payload = {
        error: {
          type: "usage_limit_reached",
          code: "rate_limit_exceeded",
          message,
          ...(Number.isFinite(resetMs) ? { resets_at: Math.floor(resetMs / 1000) } : {}),
        },
      };
    } else {
      payload = {
        error: {
          type: kind,
          code: kind,
          message,
          ...(resetAt ? { resetAt } : {}),
        },
      };
    }
  } else if (providerType === "antigravity") {
    payload = {
      error: {
        code: status,
        status: grpcStatusForHttp(status),
        type: kind,
        message,
        ...(resetAt ? { resetAt } : {}),
      },
    };
  } else if (providerType === "claude") {
    payload = {
      type: "error",
      error: {
        type: kind,
        message,
        ...(resetAt ? { resetAt } : {}),
      },
    };
  } else {
    payload = {
      error: {
        type: kind,
        code: kind,
        message,
        ...(resetAt ? { resetAt } : {}),
      },
    };
  }

  return new Response(JSON.stringify(payload), { status, headers });
}

/** Classify a raw upstream HTTP error (>= 400) into plain Hub wording without ever echoing vendor body text. */
export function describeVendorError(
  label: string,
  upstreamStatus: number,
  rawBody?: string,
  opts: { requestDependent429?: boolean } = {},
): { status: number; kind: string; message: string; shouldRetry?: boolean } {
  const lower = (rawBody ?? "").toLowerCase();
  const mentionsSize =
    /\b(?:request_too_large|context_length_exceeded|string_above_max_length)\b/.test(lower) ||
    /\b(?:request|prompt|input|message|payload)\s+(?:is\s+)?too\s+(?:large|long|big)\b/.test(lower) ||
    /\b(?:maximum|max)\s+context\s+length\b/.test(lower);
  const mentionsModel =
    /\b(?:model_not_found|invalid_model|unsupported_model)\b/.test(lower) ||
    /\b(?:unknown|invalid|unsupported|unrecognized)\s+model\b/.test(lower) ||
    /\bmodel\b[^.\n]{0,80}\b(?:not\s+found|does\s+not\s+exist|is\s+not\s+(?:supported|valid|available))\b/.test(lower);

  if (upstreamStatus === 401 || upstreamStatus === 403) {
    return {
      status: 502,
      kind: "hub_account_refused",
      message: `The Hub could not sign in to ${label}. Whoever runs the Hub has to check its account.`,
      shouldRetry: false,
    };
  }
  if (upstreamStatus === 402) {
    return {
      status: 502,
      kind: "hub_account_refused",
      message: `The Hub's ${label} account is out of credit. Whoever runs the Hub has to check it.`,
      shouldRetry: false,
    };
  }
  if (upstreamStatus === 429) {
    if (opts.requestDependent429) {
      return {
        status: 429,
        kind: "invalid_request_error",
        message: mentionsSize
          ? `That request is too large for ${label}.`
          : mentionsModel
            ? `${label} does not recognize that model.`
            : `${label} could not accept that request.`,
        shouldRetry: false,
      };
    }
    return {
      status: 429,
      kind: "rate_limit_error",
      message: `${label} is busy right now. Try again shortly.`,
    };
  }
  if (upstreamStatus === 404) {
    return {
      status: 404,
      kind: "not_found_error",
      message: `${label} does not recognize that model or endpoint.`,
      shouldRetry: false,
    };
  }
  if (upstreamStatus === 413) {
    return {
      status: 413,
      kind: "invalid_request_error",
      message: `That request is too large for ${label}.`,
      shouldRetry: false,
    };
  }
  if (upstreamStatus === 400 || upstreamStatus === 422) {
    return {
      status: upstreamStatus,
      kind: "invalid_request_error",
      message: mentionsSize
        ? `That request is too large for ${label}.`
        : mentionsModel
          ? `${label} does not recognize that model.`
          : `${label} could not accept that request. Check the prompt, model, or parameters and try again.`,
      shouldRetry: false,
    };
  }
  if (upstreamStatus >= 500) {
    return {
      status: upstreamStatus,
      kind: upstreamStatus === 529 ? "overloaded_error" : "api_error",
      message: `${label} ran into a temporary error. Try again shortly.`,
    };
  }
  return {
    status: upstreamStatus,
    kind: "invalid_request_error",
    message: `${label} could not accept that request.`,
    shouldRetry: false,
  };
}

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
