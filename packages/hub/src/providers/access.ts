import type { HubAccountAccess, HubAccountKind, HubProviderAccess, HubProviderType } from "@helm/protocol";
import { monthStart, nextMonthStart, type HubProvider, type HubStore, type HubUser, type RollingBudgetCheckResult } from "../db";
import { earliestReadyAtForModel, isRequestDependentLimitError } from "./pool";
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

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * True when an upstream vendor error payload mentions any Hub account identity (id, label, email,
 * org/workspace/project) or generic email / org-proj-acct id / billing / credit / plan /
 * subscription / organisation-settings / disabled-access wording.
 *
 * Used by BOTH HTTP error passthrough (400/404/413/422/request-dependent 429) and SSE stream
 * error filtering so request errors reach tools unchanged while account details never leak.
 */
export function mentionsAccountBehindHub(rawText: string, knownAccountTokens: readonly string[] = []): boolean {
  if (!rawText || !rawText.trim()) return false;

  // 1. Check every known Hub account identifier (id, label, email, vendor accountId, projectId, org).
  const lower = rawText.toLowerCase();
  for (const token of knownAccountTokens) {
    const clean = token.trim();
    if (clean.length < 3) continue;
    const cleanLower = clean.toLowerCase();
    if (!lower.includes(cleanLower)) continue;
    // Short/word-like tokens (e.g. a short admin label like "Sub" or "Dev") require non-alphanumeric boundaries
    // so they never collide with normal vendor error words like "max_tokens" or "subject".
    const looksStructuredId = /[@/_.:-]/.test(clean) || clean.length >= 10;
    if (looksStructuredId) return true;
    const bounded = new RegExp(`(?<![a-z0-9])${escapeRegExp(cleanLower)}(?![a-z0-9])`, "i");
    if (bounded.test(rawText)) return true;
  }

  // 2. Any email address or GCP service account.
  if (/\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/i.test(rawText)) return true;

  // 3. Any org-/proj-/acct-/ws-/acc-/tenant-/key-like identifier or GCP `projects/<id>` / `organizations/<id>`.
  if (
    /\b(?:org|proj|acct|ws|acc|workspace|tenant|cust|cus|team)[-_][a-z0-9][a-z0-9_-]{2,}\b/i.test(rawText) ||
    /\b(?:projects|organizations)\/[a-z0-9][a-z0-9_.:-]{2,}/i.test(rawText) ||
    /\b(?:sk-ant-|sk-proj-|sk-live-|AIza[0-9A-Za-z_-]{10})/i.test(rawText)
  ) {
    return true;
  }

  // 4. Billing, credit, plan, subscription, organisation/workspace settings, or disabled/suspended access.
  if (
    /\b(?:billing|credit\s+balance|out\s+of\s+credit|credits?\s+(?:depleted|exhausted|remaining|too\s+low|balance)|payment\s+(?:required|method|failed|issue)|invoice|unpaid|past\s+due|spend(?:ing)?\s+limit|hard\s+limit)\b/i.test(
      rawText,
    ) ||
    /\b(?:subscription|plan\s+(?:limit|tier|selection|type|upgrade|expired|inactive)|(?:free|pro|max|team|enterprise|business|personal)\s+plan|upgrade\s+your\s+plan)\b/i.test(
      rawText,
    ) ||
    /\b(?:organi[sz]ation(?:'s)?|workspace(?:'s)?|tenant(?:'s)?)\b[^.\n]{0,60}\b(?:settings?|policy|policies|compliance|suspended|disabled|blocked|restricted|limit|quota|billing|tier|access|admin|owner|member|hook|spend|denied)\b/i.test(
      rawText,
    ) ||
    /\b(?:organi[sz]ation|workspace|billing\s+account)\s+['"`]?[A-Za-z0-9]/i.test(rawText) ||
    /\b(?:account|access|user|key|project)\s+(?:has\s+been\s+|is\s+)?(?:suspended|disabled|banned|terminated|revoked|deactivated|locked|restricted|blocked)\b/i.test(
      rawText,
    ) ||
    /\b(?:ACCOUNT_DISABLED|BILLING_DISABLED|USER_SUSPENDED|ACCOUNT_SUSPENDED|PERMISSION_DENIED|IAM\s+denied|workspace_access_denied|workspace_owner_credits_depleted|workspace_member_credits_depleted|organization_spend_limit_exceeded|project_spend_limit_exceeded|api_key_spend_limit_exceeded|insufficient_quota|billing_hard_limit_reached|billing_not_active|credit_balance_too_low)\b/i.test(
      rawText,
    )
  ) {
    return true;
  }

  return false;
}

const PASSTHROUGH_REQUEST_ERROR_STATUSES = new Set([400, 404, 413, 422]);

/**
 * Single decision for HTTP vendor errors (>= 400):
 * - 400, 404, 413, 422, and request-dependent 429: pass back the vendor's exact status, JSON shape,
 *   type, code, param, details, and message UNCHANGED, UNLESS the text speaks about the account
 *   behind the Hub (`mentionsAccountBehindHub`) or is not valid JSON.
 * - 401, 402, 403, non-request-dependent 429, 5xx (and any redacted 4xx): plain Hub text in the
 *   vendor's error JSON shape with the right status and `Retry-After`.
 */
export function buildSafeVendorErrorResponse(params: {
  providerType: HubProviderType;
  providerLabel: string;
  upstreamStatus: number;
  rawBody: string;
  knownAccountTokens: readonly string[];
  headers?: Headers;
  retryAfterSec?: number | null;
  resetAt?: string | null;
  requestDependent429?: boolean;
  onRedacted?: (brief: string) => void;
}): Response {
  const {
    providerType,
    providerLabel: label,
    upstreamStatus,
    rawBody,
    knownAccountTokens,
    headers,
    retryAfterSec,
    resetAt,
    requestDependent429,
    onRedacted,
  } = params;

  const eligibleForPassthrough =
    PASSTHROUGH_REQUEST_ERROR_STATUSES.has(upstreamStatus) ||
    (upstreamStatus === 429 && (requestDependent429 ?? isRequestDependentLimitError(rawBody)));

  if (eligibleForPassthrough && rawBody.trim()) {
    let isValidJsonError = false;
    try {
      const parsed: unknown = JSON.parse(rawBody);
      isValidJsonError =
        isRecord(parsed) ||
        (Array.isArray(parsed) && parsed.length > 0 && isRecord(parsed[0]) && isRecord(parsed[0].error));
    } catch {
      isValidJsonError = false;
    }
    if (isValidJsonError && !mentionsAccountBehindHub(rawBody, knownAccountTokens)) {
      const outHeaders = headers ? new Headers(headers) : new Headers();
      outHeaders.set("content-type", "application/json; charset=utf-8");
      if (upstreamStatus === 429) outHeaders.set("x-should-retry", "false");
      return new Response(rawBody, { status: upstreamStatus, headers: outHeaders });
    }
  }

  const brief = briefVendorError(rawBody);
  if (brief) onRedacted?.(brief);

  const desc = describeVendorError(label, upstreamStatus, rawBody, {
    requestDependent429: upstreamStatus === 429 && (requestDependent429 ?? isRequestDependentLimitError(rawBody)),
  });
  return buildVendorErrorResponse({
    providerType,
    status: desc.status,
    kind: desc.kind,
    message: desc.message,
    retryAfterSec,
    resetAt,
    shouldRetry: desc.shouldRetry,
    headers,
  });
}

const SAFE_STREAM_REQUEST_ERROR_TYPES = new Set([
  "invalid_request_error",
  "not_found_error",
  "request_too_large",
  "context_length_exceeded",
  "invalid_prompt",
  "invalid_image_request",
  "invalid_audio_input",
  "model_not_found",
  "previous_response_not_found",
  "tool_collision",
  "content_policy_violation",
  "string_above_max_length",
  "invalid_encrypted_content",
  "invalid_argument",
  "not_found",
  "out_of_range",
]);

function inferStreamErrorHttpStatus(errObj: Record<string, unknown>, rawText: string): number {
  const numericCode = typeof errObj.code === "number" ? errObj.code : Number.NaN;
  if (Number.isFinite(numericCode) && numericCode >= 400 && numericCode < 600) return numericCode;
  const tag = String(errObj.code ?? errObj.type ?? errObj.status ?? "").trim().toLowerCase();
  if (tag === "authentication_error" || tag === "unauthenticated") return 401;
  if (tag === "permission_error" || tag === "permission_denied") return 403;
  if (tag === "not_found_error" || tag === "not_found" || tag === "model_not_found") return 404;
  if (tag === "request_too_large") return 413;
  if (tag === "rate_limit_error" || tag === "rate_limit_exceeded" || tag === "usage_limit_reached" || tag === "resource_exhausted") {
    return 429;
  }
  if (tag === "overloaded_error" || tag === "unavailable" || tag === "server_overloaded") return 503;
  if (SAFE_STREAM_REQUEST_ERROR_TYPES.has(tag)) return 400;
  if (isRequestDependentLimitError(rawText)) return 400;
  return 500;
}

function isSafeStreamRequestError(errObj: Record<string, unknown>, rawText: string, knownAccountTokens: readonly string[]): boolean {
  if (mentionsAccountBehindHub(rawText, knownAccountTokens)) return false;
  const numericCode = typeof errObj.code === "number" ? errObj.code : Number.NaN;
  if (Number.isFinite(numericCode)) {
    if (PASSTHROUGH_REQUEST_ERROR_STATUSES.has(numericCode)) return true;
    if (numericCode === 429 && isRequestDependentLimitError(rawText)) return true;
    if (numericCode >= 400) return false;
  }
  const typeStr = typeof errObj.type === "string" ? errObj.type.trim().toLowerCase() : "";
  const codeStr = typeof errObj.code === "string" ? errObj.code.trim().toLowerCase() : "";
  const statusStr = typeof errObj.status === "string" ? errObj.status.trim().toLowerCase() : "";
  if (
    SAFE_STREAM_REQUEST_ERROR_TYPES.has(typeStr) ||
    SAFE_STREAM_REQUEST_ERROR_TYPES.has(codeStr) ||
    SAFE_STREAM_REQUEST_ERROR_TYPES.has(statusStr)
  ) {
    return true;
  }
  if ((typeStr === "rate_limit_error" || codeStr === "rate_limit_exceeded" || statusStr === "resource_exhausted") && isRequestDependentLimitError(rawText)) {
    return true;
  }
  return false;
}

export interface StreamErrorSanitizeOptions {
  providerType: HubProviderType;
  providerLabel: string;
  knownAccountTokens: readonly string[];
  onAccountError?: (brief: string) => void;
}

/**
 * Sanitize an in-stream JSON error payload (Claude `error`, Codex `response.failed` / `error`,
 * Antigravity/Gemini `{ error: ... }`, OpenAI `{ error: ... }`).
 * Safe request errors pass through UNCHANGED; account/billing/org/busy/5xx errors are rewritten to
 * plain Hub text while keeping the vendor's event JSON shape.
 */
export function sanitizeVendorErrorJsonPayload(rawJson: string, opts: StreamErrorSanitizeOptions): string {
  const trimmed = rawJson.trim();
  if (!trimmed || trimmed === "[DONE]") return rawJson;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return rawJson;
  }
  if (!isRecord(parsed)) return rawJson;

  // 1. Codex Responses `response.failed` event (`{ type: "response.failed", response: { ..., error: {...} } }`)
  //    or buffered Codex failed response (`{ status: "failed", error: {...} }`).
  if (parsed.type === "response.failed" && isRecord(parsed.response) && isRecord(parsed.response.error)) {
    const errObj = parsed.response.error;
    const errText = JSON.stringify(errObj);
    if (isSafeStreamRequestError(errObj, errText, opts.knownAccountTokens)) return rawJson;
    const brief = briefVendorError(errText);
    if (brief) opts.onAccountError?.(brief);
    const httpStatus = inferStreamErrorHttpStatus(errObj, errText);
    const desc = describeVendorError(opts.providerLabel, httpStatus, errText);
    return JSON.stringify({
      ...parsed,
      response: {
        ...parsed.response,
        error: {
          code: desc.status === 429 ? "usage_limit_reached" : desc.kind,
          message: desc.message,
        },
      },
    });
  }
  if (parsed.status === "failed" && isRecord(parsed.error)) {
    const errObj = parsed.error;
    const errText = JSON.stringify(errObj);
    if (isSafeStreamRequestError(errObj, errText, opts.knownAccountTokens)) return rawJson;
    const brief = briefVendorError(errText);
    if (brief) opts.onAccountError?.(brief);
    const httpStatus = inferStreamErrorHttpStatus(errObj, errText);
    const desc = describeVendorError(opts.providerLabel, httpStatus, errText);
    return JSON.stringify({
      ...parsed,
      error: {
        code: desc.status === 429 ? "usage_limit_reached" : desc.kind,
        message: desc.message,
      },
    });
  }

  // 2. Top-level error object: Claude `{ type: "error", error: {...} }`, OpenAI/Codex `{ type: "error", error: {...} }`
  //    or `{ type: "error", code, message }`, Gemini/Antigravity `{ error: { code, status, message, details } }`.
  const isErrorEvent = parsed.type === "error" || isRecord(parsed.error);
  if (!isErrorEvent) return rawJson;

  const errObj = isRecord(parsed.error) ? parsed.error : parsed;
  if (isSafeStreamRequestError(errObj, trimmed, opts.knownAccountTokens)) return rawJson;

  const brief = briefVendorError(trimmed);
  if (brief) opts.onAccountError?.(brief);
  const httpStatus = inferStreamErrorHttpStatus(errObj, trimmed);
  const desc = describeVendorError(opts.providerLabel, httpStatus, trimmed);

  if (opts.providerType === "claude") {
    return JSON.stringify({ type: "error", error: { type: desc.kind, message: desc.message } });
  }
  if (opts.providerType === "antigravity") {
    return JSON.stringify({
      error: {
        code: desc.status,
        status: grpcStatusForHttp(desc.status),
        type: desc.kind,
        message: desc.message,
      },
    });
  }
  if (opts.providerType === "codex") {
    const code = desc.status === 429 ? "usage_limit_reached" : desc.kind;
    if (parsed.type === "error" && !isRecord(parsed.error)) {
      return JSON.stringify({ type: "error", code, message: desc.message });
    }
    return JSON.stringify({
      ...(parsed.type === "error" ? { type: "error" } : {}),
      error: { type: code, code, message: desc.message },
    });
  }
  return JSON.stringify({ error: { type: desc.kind, code: desc.kind, message: desc.message } });
}

/**
 * Sanitize one complete SSE event block (`event: ...\ndata: ...\n\n`).
 * Fast-paths normal token deltas with zero JSON parsing overhead.
 */
export function sanitizeVendorSseEvent(eventText: string, opts: StreamErrorSanitizeOptions): string {
  if (!eventText.includes("error") && !eventText.includes("response.failed")) return eventText;

  const trailingMatch = /(\r?\n\r?\n)$/.exec(eventText);
  const trailing = trailingMatch ? trailingMatch[1]! : "";
  const body = trailing ? eventText.slice(0, -trailing.length) : eventText;
  const lines = body.split(/\r?\n/);
  const otherLines: string[] = [];
  const dataLines: string[] = [];

  for (const line of lines) {
    if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
    else otherLines.push(line);
  }
  if (dataLines.length === 0) return eventText;

  const joined = dataLines.join("\n");
  const sanitized = sanitizeVendorErrorJsonPayload(joined, opts);
  if (sanitized === joined) return eventText;

  const outLines = [...otherLines, `data: ${sanitized}`];
  return `${outLines.join("\n")}${trailing || "\n\n"}`;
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
