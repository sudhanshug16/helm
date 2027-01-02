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
  const sample = rawBody && rawBody.length > MAX_VENDOR_ERROR_INSPECT_BYTES ? rawBody.slice(0, MAX_VENDOR_ERROR_INSPECT_BYTES) : (rawBody ?? "");
  const lower = sample.toLowerCase();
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

/** Maximum number of characters inspected by any error regex or member allow-list filter (64 KB). */
export const MAX_VENDOR_ERROR_INSPECT_BYTES = 64 * 1024;

function isTokenWordChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 97 && code <= 122) || // a-z
    code === 45 || // -
    code === 95 // _
  );
}

/** Linear O(N) token boundary check; treats `-` and `_` as word characters so `max` never matches `max_tokens` and `pro` never matches `gemini-2.5-pro`. */
function containsBoundedToken(lowerText: string, lowerToken: string): boolean {
  let pos = lowerText.indexOf(lowerToken);
  while (pos !== -1) {
    const leftOk = pos === 0 || !isTokenWordChar(lowerText.charCodeAt(pos - 1));
    const end = pos + lowerToken.length;
    const rightOk = end === lowerText.length || !isTokenWordChar(lowerText.charCodeAt(end));
    if (leftOk && rightOk) return true;
    pos = lowerText.indexOf(lowerToken, pos + 1);
  }
  return false;
}

function isEmailLocalChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 46 || // .
    code === 95 || // _
    code === 37 || // %
    code === 43 || // +
    code === 45 // -
  );
}

function isEmailDomainChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 46 || // .
    code === 45 // -
  );
}

/** Strictly O(N) zero-regex email scanner (immune to quadratic ReDoS on hyphenated/dotted payloads). */
function containsEmailAddress(text: string): boolean {
  let idx = text.indexOf("@");
  while (idx !== -1) {
    let l = idx;
    while (l > 0 && idx - l < 64 && isEmailLocalChar(text.charCodeAt(l - 1))) l--;
    let r = idx + 1;
    while (r < text.length && r - (idx + 1) < 253 && isEmailDomainChar(text.charCodeAt(r))) r++;
    if (l < idx && r > idx + 3) {
      const domain = text.slice(idx + 1, r);
      const lastDot = domain.lastIndexOf(".");
      if (lastDot > 0 && domain.length - lastDot - 1 >= 2 && domain.length - lastDot - 1 <= 24) {
        let tldOk = true;
        for (let i = lastDot + 1; i < domain.length; i++) {
          const ch = domain.charCodeAt(i);
          if (!((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122))) {
            tldOk = false;
            break;
          }
        }
        if (tldOk) return true;
      }
    }
    idx = text.indexOf("@", idx + 1);
  }
  return false;
}

/**
 * Second-belt check: true when a vendor error payload mentions any real Hub account identity
 * (email, vendor account/org/workspace/project id, numeric project number, Codex org id/title) or
 * generic email / org-proj-acct id / tier / billing / credit / plan / subscription / org-settings /
 * disabled-access wording.
 *
 * Inspects at most the first 64 KB with strictly linear, non-backtracking scans (< 5 ms even on 5 MB).
 */
export function mentionsAccountBehindHub(rawText: string, knownAccountTokens: readonly string[] = []): boolean {
  if (!rawText || !rawText.trim()) return false;
  const sample = rawText.length > MAX_VENDOR_ERROR_INSPECT_BYTES ? rawText.slice(0, MAX_VENDOR_ERROR_INSPECT_BYTES) : rawText;

  // 1. Check every vendor-known Hub account identifier (email, account_id, project_id, org uuid/name/list).
  if (knownAccountTokens.length > 0) {
    const lower = sample.toLowerCase();
    for (const token of knownAccountTokens) {
      const clean = token.trim();
      if (clean.length < 3) continue;
      const cleanLower = clean.toLowerCase();
      if (!lower.includes(cleanLower)) continue;
      const looksStructuredId = /[@/.]/.test(clean) || clean.length >= 12;
      if (looksStructuredId) return true;
      if (containsBoundedToken(lower, cleanLower)) return true;
    }
  }

  // 2. Any email address or GCP service account (O(N), zero regex).
  if (sample.includes("@") && containsEmailAddress(sample)) return true;

  // 3. Any org-/proj-/acct-/ws-/acc-/tenant-/key-like identifier, GCP project path, or numeric GCP project number.
  if (
    /\b(?:org|proj|acct|ws|acc|workspace|tenant|cust|cus|team)[-_][a-z0-9][a-z0-9_-]{2,64}\b/i.test(sample) ||
    /\b(?:projects|organizations)\/[a-z0-9][a-z0-9_.:-]{2,64}/i.test(sample) ||
    /\b(?:project(?:_number|_id)?[\s:#'"`]{1,4}\d{6,20}|consumer\s+['"`]?project)/i.test(sample) ||
    // A project, account or customer that is named at all: `project acme-prod`, `account 9a8b7c6d-…`, `for project acme`.
    /\b(?:project|account|customer|tenant)\s{1,3}['"`(]?(?=[a-z0-9_-]{0,40}[0-9-])[a-z0-9][a-z0-9_-]{2,64}/i.test(sample) ||
    /\b(?:for|in|on|of|from|by)\s{1,3}(?:project|account|customer)\s{1,3}['"`(]?[a-z0-9]/i.test(sample) ||
    /\b(?:sk-[a-z0-9_-]{6,64}|AIza[0-9A-Za-z_-]{10,64})/i.test(sample)
  ) {
    return true;
  }

  // 4. Billing, credit, plan, tier, verification, settings URLs, org/workspace settings, or disabled access.
  if (
    /\b(?:billing|credit\s+balance|out\s+of\s+credit|credits?\s+(?:depleted|exhausted|remaining|too\s+low|balance)|payment\s+(?:required|method|failed|issue)|invoice|unpaid|past\s+due|spend(?:ing)?\s+limit|hard\s+limit)\b/i.test(
      sample,
    ) ||
    /\b(?:subscription|plan\s+(?:limit|tier|selection|type|upgrade|expired|inactive)|(?:free|pro|max|team|enterprise|business|personal)\s+plan|upgrade\s+your\s+plan|usage\s+tier\s+\d{1,4}|current\s+tier\b|tier\s+\d{1,4}\b)\b/i.test(
      sample,
    ) ||
    /\b(?:your\s+(?:current\s+|personal\s+|openai\s+|anthropic\s+|claude\s+|google\s+|chatgpt\s+)?account\b|account\s+(?:limits?|verification|must\s+be\s+verified|not\s+(?:verified|eligible))|oauth\s+token)\b/i.test(
      sample,
    ) ||
    /\/settings\/(?:organization|limits|billing|plan)\b/i.test(sample) ||
    /\b(?:organi[sz]ation(?:'s)?|workspace(?:'s)?|tenant(?:'s)?)\b[^.\n]{0,60}\b(?:settings?|policy|policies|compliance|suspended|disabled|blocked|restricted|limit|quota|billing|tier|access|admin|owner|member|hook|spend|denied)\b/i.test(
      sample,
    ) ||
    /\b(?:organi[sz]ation|workspace|billing\s+account)\s+['"`]?[A-Za-z0-9]/i.test(sample) ||
    /\b(?:account|access|user|key|project)\s+(?:has\s+been\s+|is\s+)?(?:suspended|disabled|banned|terminated|revoked|deactivated|locked|restricted|blocked)\b/i.test(
      sample,
    ) ||
    /\b(?:ACCOUNT_DISABLED|BILLING_DISABLED|USER_SUSPENDED|ACCOUNT_SUSPENDED|PERMISSION_DENIED|IAM\s+denied|workspace_access_denied|workspace_owner_credits_depleted|workspace_member_credits_depleted|organization_spend_limit_exceeded|project_spend_limit_exceeded|api_key_spend_limit_exceeded|insufficient_quota|billing_hard_limit_reached|billing_not_active|credit_balance_too_low)\b/i.test(
      sample,
    )
  ) {
    return true;
  }

  return false;
}

const PASSTHROUGH_REQUEST_ERROR_STATUSES = new Set([400, 404, 413, 422]);

const KNOWN_VENDOR_ERROR_TYPES = new Set([
  "invalid_request_error",
  "not_found_error",
  "request_too_large",
  "unprocessable_entity_error",
  "rate_limit_error",
  "overloaded_error",
  "api_error",
  "server_error",
]);

const KNOWN_VENDOR_ERROR_CODES = new Set([
  "context_length_exceeded",
  "previous_response_not_found",
  "invalid_encrypted_content",
  "invalid_prompt",
  "invalid_image_request",
  "invalid_audio_input",
  "model_not_found",
  "tool_collision",
  "content_policy_violation",
  "string_above_max_length",
  "invalid_value",
  "missing_required_parameter",
  "unknown_parameter",
  "unsupported_parameter",
  "unsupported_value",
  "invalid_type",
  "invalid_json_format",
  "item_not_found",
  "max_tokens_exceeded",
  "rate_limit_exceeded",
  "usage_limit_reached",
  "server_overloaded",
]);

const SAFE_PARAM_RE = /^[a-zA-Z0-9_.\[\]-]{1,80}$/;

/**
 * Member allow-list of real vendor request-error sentences that CLI tools act on or that help the
 * caller fix their own prompt/request. Each pattern matches ONLY the vendor's real sentence (no
 * nested or overlapping quantifiers, bounded input <= 4 KB) so surrounding account/org text never
 * passes through.
 */
const ALLOWED_VENDOR_ERROR_SENTENCES: readonly RegExp[] = [
  // 1. Too long / context / max_tokens
  /\bprompt is too long:\s*\d{1,12}\s+tokens\s*>\s*\d{1,12}\s+maximum/i,
  /\binput length and `?max_tokens`? exceed context limit:\s*\d{1,12}\s*\+\s*\d{1,12}\s*>\s*\d{1,12}(?:,\s*decrease input length or `?max_tokens`? and try again)?/i,
  /\bmax_tokens:\s*\d{1,12}\s*>\s*\d{1,12},\s*which is the maximum allowed number of output tokens for [a-zA-Z0-9._:/-]{1,80}\.?/i,
  /\bRequest exceeds the maximum size\.?/i,
  /\bRequest size exceeds maximum allowed\.?/i,
  /\bYour input exceeds the context window of this model\.(?:\s*Please adjust your input and try again\.)?/i,
  /\bThe context window for this model has been exceeded\.?/i,
  /\bThis model's maximum context length is \d{1,12} tokens\.(?:\s*However, (?:your messages|you requested) [0-9,]{1,16} tokens[^.\n]{0,120}\.)?/i,
  /\bInput tokens exceed the configured limit of \d{1,12} tokens\.?/i,
  /\bExpected a string with maximum length \d{1,12}, but got a string with length \d{1,12} instead\.?/i,
  /\bThe input token count(?:\s*\(\d{1,12}\))?\s+exceeds the maximum number of tokens allowed(?:\s*\(\d{1,12}\))?(?:\s+for model [a-zA-Z0-9._:/-]{1,80})?\.?/i,
  /\bRequest payload size exceeds the limit:\s*\d{1,16}\s+bytes\.?/i,
  /\brequest payload exceeds maximum size\.?/i,
  /\bcontext window exceeds limit\.?/i,
  /\b(?:prompt|input|request|conversation) is too long\.?/i,

  // 2. Image, PDF, and media limits
  /(?:\bmessages\.\d{1,6}(?:\.[a-zA-Z0-9_]{1,32}){1,8}:\s*)?Could not process (?:image|PDF)\.?/i,
  /(?:\bmessages\.\d{1,6}(?:\.[a-zA-Z0-9_]{1,32}){1,8}:\s*)?image exceeds \d{1,12} (?:MB|bytes|pixels) maximum(?::\s*\d{1,12} (?:MB|bytes|pixels) > \d{1,12} (?:MB|bytes|pixels))?\.?/i,
  /(?:\bmessages\.\d{1,6}(?:\.[a-zA-Z0-9_]{1,32}){1,8}:\s*)?(?:PDF|document) (?:has too many pages|exceeds \d{1,8} pages|is password[- ]protected|exceeds maximum size)(?:[^.\n]{0,80})\.?/i,
  /\bAt most \d{1,6} (?:images|PDFs|documents) are allowed per request\.?/i,
  // Claude Code makes the images smaller when it reads "base64.data: At least one of the image dimensions …".
  /(?:\bmessages\.\d{1,6}(?:\.[a-zA-Z0-9_]{1,32}){1,8}:\s*)?(?:At least one of the )?image dimensions exceed max allowed size(?:[^.\n]{0,80})\.?/i,
  /\bInvalid (?:image data|audio input)\.?/i,
  /\bUnsupported (?:image|audio)(?:\s+(?:format|type))?\.?/i,
  /\bUnable to process input image\.?/i,

  // 3. Thinking blocks, signatures, and encrypted content
  /(?:\bmessages\.\d{1,6}\.content\.\d{1,6}:\s*)?`?thinking`? or `?redacted_thinking`? blocks in the latest assistant message cannot be modified\.?/i,
  /(?:\bmessages\.\d{1,6}\.content\.\d{1,6}:\s*)?Invalid `?signature`? in `?thinking`? block\.?/i,
  /(?:\bmessages\.\d{1,6}\.content\.\d{1,6}:\s*)?Expected `?thinking`? or `?redacted_thinking`?, but found `?[^`\n]{1,32}`?\.?/i,
  /\b`?(?:thinking\.)?budget_tokens`? must be (?:less than `?max_tokens`?|at least \d{1,8})(?:[^.\n]{0,60})\.?/i,
  /\bFunction call is missing a thought_signature in functionCall parts\.?/i,
  /\b(?:Invalid|Corrupted) thought_signature(?:[^.\n]{0,80})\.?/i,
  /\bInvalid encrypted content\.?/i,
  /\bThe encrypted content for item [a-zA-Z0-9_-]{1,80} could not be verified\.?/i,

  // 4. Tool-use pairs, previous response, and schema / field validation
  /(?:\bmessages\.\d{1,6}\.content\.\d{1,6}:\s*)?`?tool_use`? ids? were found without `?tool_result`? blocks immediately after:\s*[a-zA-Z0-9_, -]{1,200}\.?/i,
  /(?:\bmessages\.\d{1,6}\.content\.\d{1,6}:\s*)?unexpected `?tool_use_id`? found in `?tool_result`? blocks:\s*[a-zA-Z0-9_, -]{1,200}\.?/i,
  /\bmessages\.\d{1,6}(?:\.[a-zA-Z0-9_]{1,32}){1,8}:\s*(?:Field required|Extra inputs are not permitted|Input should be [^.\n]{1,100}|String should match pattern [^.\n]{1,100}|Value error, [^.\n]{1,100}|List should have at least \d{1,6} items?|all messages must have non-empty content[^.\n]{0,60}|roles must alternate[^.\n]{0,60})\.?/i,
  /\btools\.\d{1,6}(?:\.[a-zA-Z0-9_]{1,32}){0,8}:\s*(?:Field required|Extra inputs are not permitted|Input should be [^.\n]{1,100}|Tool names must be unique|Invalid [^.\n]{1,100})\.?/i,
  /\bPrevious response with id '[a-zA-Z0-9_-]{1,80}' not found\.?/i,
  /\bNo tool call found for function call output with call_id [a-zA-Z0-9_-]{1,80}\.?/i,
  /\bNo tool output found for function call [a-zA-Z0-9_-]{1,80}\.?/i,
  /\bDuplicate (?:tool|function) name(?::\s*[a-zA-Z0-9_.-]{1,80})?\.?/i,
  /\bMissing required parameter:\s*'[a-zA-Z0-9_.\[\]-]{1,80}'\.?/i,
  /\bUnknown parameter:\s*'[a-zA-Z0-9_.\[\]-]{1,80}'\.?/i,
  /\bUnsupported parameter:\s*'[a-zA-Z0-9_.\[\]-]{1,80}'(?:\s+is not supported with this model)?\.?/i,
  /\bInvalid (?:value|schema) for (?:function |response_format )?'[a-zA-Z0-9_.\[\]-]{1,80}':\s*[^.\n]{1,120}\.?/i,
  /\bInvalid prompt\.?/i,
  /\bYour request was rejected as a result of our safety system\.?/i,
  /\bUnsupported schema construct in responseSchema\.?/i,
  /\bPlease ensure that function call turn comes immediately after a user turn or after a function response turn\.?/i,
  /\bPlease ensure that the number of function response parts is equal to the number of function call parts of the function call turn\.?/i,
  /\bInvalid value at '[a-zA-Z0-9_.\[\]-]{1,80}'(?:\s*\([A-Z_]{1,32}\))?,\s*[^.\n]{1,120}\.?/i,
  /\bAt least one message is required\.?/i,

  // 5. Unknown or unsupported model
  /^model:\s*[a-zA-Z0-9._:/-]{1,80}$/,
  /\bThe model `[a-zA-Z0-9._:/-]{1,80}` does not exist\.?/i,
  /\bThe model '[a-zA-Z0-9._:/-]{1,80}' does not exist\.?/i,
  /\bModel [a-zA-Z0-9._:/-]{1,80} is not supported\.?/i,
  /\bmodels\/[a-zA-Z0-9._:/-]{1,80} is not found for API version [a-zA-Z0-9._-]{1,32}(?:,\s*or is not supported for [a-zA-Z0-9_]{1,40})?\.?/i,
];

function extractAllowedVendorMessage(rawMessage: string): string | null {
  const trimmed = rawMessage.trim();
  if (!trimmed) return null;
  const sample = trimmed.length > 4096 ? trimmed.slice(0, 4096) : trimmed;
  for (const re of ALLOWED_VENDOR_ERROR_SENTENCES) {
    const m = re.exec(sample);
    if (m && m[0]) return m[0].trim();
  }
  return null;
}

function sanitizeBadRequestDetails(details: unknown, knownAccountTokens: readonly string[]): unknown[] | undefined {
  if (!Array.isArray(details)) return undefined;
  const out: unknown[] = [];
  for (const item of details) {
    if (out.length >= 8) break;
    if (!isRecord(item)) continue;
    if (item["@type"] !== "type.googleapis.com/google.rpc.BadRequest") continue;
    const cleanEntry: Record<string, unknown> = { "@type": "type.googleapis.com/google.rpc.BadRequest" };
    if (Array.isArray(item.fieldViolations)) {
      const cleanViolations: Array<{ field?: string; description?: string }> = [];
      for (const v of item.fieldViolations) {
        if (cleanViolations.length >= 16) break;
        if (!isRecord(v)) continue;
        const field = typeof v.field === "string" && SAFE_PARAM_RE.test(v.field.trim()) ? v.field.trim() : undefined;
        const rawDesc = typeof v.description === "string" ? v.description.trim() : "";
        let description: string | undefined;
        if (
          rawDesc &&
          rawDesc.length <= 200 &&
          !/https?:\/\//i.test(rawDesc) &&
          !mentionsAccountBehindHub(rawDesc, knownAccountTokens)
        ) {
          description = rawDesc;
        }
        if (field || description) {
          cleanViolations.push({
            ...(field ? { field } : {}),
            ...(description ? { description } : {}),
          });
        }
      }
      if (cleanViolations.length > 0) cleanEntry.fieldViolations = cleanViolations;
    }
    out.push(cleanEntry);
  }
  return out.length > 0 ? out : undefined;
}

const SAFE_STREAM_REQUEST_ERROR_TYPES = new Set([
  "invalid_request_error",
  "not_found_error",
  "request_too_large",
  "unprocessable_entity_error",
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

export interface StreamErrorSanitizeOptions {
  providerType: HubProviderType;
  providerLabel: string;
  knownAccountTokens: readonly string[];
  viewerIsAdmin?: boolean;
  onAccountError?: (brief: string) => void;
}

interface FilterVendorErrorOptions extends StreamErrorSanitizeOptions {
  httpStatus?: number;
  requestDependent429?: boolean;
}

function buildFilteredVendorErrorPayload(
  errObj: Record<string, unknown>,
  rawErrText: string,
  envelope: "top" | "codex_flat" | "codex_failed_inner",
  hasTopTypeError: boolean,
  opts: FilterVendorErrorOptions,
): { status: number; payload: unknown; shouldRetry?: boolean } {
  const effectiveStatus = opts.httpStatus ?? inferStreamErrorHttpStatus(errObj, rawErrText);
  const reqDep429 = effectiveStatus === 429 && (opts.requestDependent429 ?? isRequestDependentLimitError(rawErrText));
  const eligible = PASSTHROUGH_REQUEST_ERROR_STATUSES.has(effectiveStatus) || reqDep429;

  const rawType = typeof errObj.type === "string" ? errObj.type.trim() : "";
  const rawCode = typeof errObj.code === "string" ? errObj.code.trim() : "";
  const rawParam = typeof errObj.param === "string" ? errObj.param.trim() : "";
  const rawMsg = typeof errObj.message === "string" ? errObj.message : "";

  const knownType = KNOWN_VENDOR_ERROR_TYPES.has(rawType) ? rawType : undefined;
  const knownCode = KNOWN_VENDOR_ERROR_CODES.has(rawCode) ? rawCode : undefined;
  const safeParam = SAFE_PARAM_RE.test(rawParam) ? rawParam : undefined;

  if (eligible) {
    const matchedSentence = extractAllowedVendorMessage(rawMsg);
    if (matchedSentence) {
      let candidate: Record<string, unknown>;
      if (envelope === "codex_failed_inner") {
        candidate = {
          ...(knownCode ? { code: knownCode } : {}),
          message: matchedSentence,
          ...(safeParam ? { param: safeParam } : {}),
        };
      } else if (envelope === "codex_flat") {
        candidate = {
          type: "error",
          ...(knownCode ? { code: knownCode } : {}),
          message: matchedSentence,
        };
      } else if (opts.providerType === "claude") {
        candidate = {
          type: "error",
          error: {
            type: knownType ?? (effectiveStatus === 404 ? "not_found_error" : effectiveStatus === 413 ? "request_too_large" : "invalid_request_error"),
            ...(knownCode ? { code: knownCode } : {}),
            message: matchedSentence,
          },
        };
      } else if (opts.providerType === "antigravity") {
        const cleanDetails = sanitizeBadRequestDetails(errObj.details, opts.knownAccountTokens);
        const grpcStatus =
          typeof errObj.status === "string" && ["INVALID_ARGUMENT", "NOT_FOUND", "OUT_OF_RANGE", "FAILED_PRECONDITION"].includes(errObj.status)
            ? errObj.status
            : grpcStatusForHttp(effectiveStatus);
        candidate = {
          error: {
            code: effectiveStatus,
            status: grpcStatus,
            message: matchedSentence,
            ...(cleanDetails ? { details: cleanDetails } : {}),
          },
        };
      } else {
        candidate = {
          ...(hasTopTypeError ? { type: "error" } : {}),
          error: {
            ...(knownType ? { type: knownType } : {}),
            ...(knownCode ? { code: knownCode } : {}),
            message: matchedSentence,
            ...(safeParam ? { param: safeParam } : {}),
          },
        };
      }

      // Second belt: verify the reconstructed response itself contains zero account identities/markers.
      const serialized = JSON.stringify(candidate);
      if (!mentionsAccountBehindHub(serialized, opts.knownAccountTokens)) {
        if (matchedSentence !== rawMsg.trim() && mentionsAccountBehindHub(rawErrText, opts.knownAccountTokens)) {
          const brief = briefVendorError(rawErrText);
          if (brief) opts.onAccountError?.(brief);
        }
        return {
          status: effectiveStatus,
          payload: candidate,
          shouldRetry: effectiveStatus === 429 ? false : undefined,
        };
      }
    }
  }

  // Fallback: plain Hub text, preserving known safe vendor `type` / `code` when eligible.
  const brief = briefVendorError(rawErrText);
  if (brief) opts.onAccountError?.(brief);
  const desc = describeVendorError(opts.providerLabel, effectiveStatus, rawErrText, { requestDependent429: reqDep429 });
  const fallbackType = eligible && knownType ? knownType : desc.kind;
  const fallbackCode = eligible && knownCode ? knownCode : desc.status === 429 ? "usage_limit_reached" : desc.kind;

  if (envelope === "codex_failed_inner") {
    return {
      status: desc.status,
      payload: { code: fallbackCode, message: desc.message },
      shouldRetry: desc.shouldRetry,
    };
  }
  if (envelope === "codex_flat") {
    return {
      status: desc.status,
      payload: { type: "error", code: fallbackCode, message: desc.message },
      shouldRetry: desc.shouldRetry,
    };
  }
  if (opts.providerType === "claude") {
    return {
      status: desc.status,
      payload: { type: "error", error: { type: fallbackType, message: desc.message } },
      shouldRetry: desc.shouldRetry,
    };
  }
  if (opts.providerType === "antigravity") {
    return {
      status: desc.status,
      payload: {
        error: {
          code: desc.status,
          status: grpcStatusForHttp(desc.status),
          type: fallbackType,
          message: desc.message,
        },
      },
      shouldRetry: desc.shouldRetry,
    };
  }
  if (opts.providerType === "codex") {
    return {
      status: desc.status,
      payload: {
        ...(hasTopTypeError ? { type: "error" } : {}),
        error: { type: fallbackType, code: fallbackCode, message: desc.message },
      },
      shouldRetry: desc.shouldRetry,
    };
  }
  return {
    status: desc.status,
    payload: { error: { type: fallbackType, code: fallbackCode, message: desc.message } },
    shouldRetry: desc.shouldRetry,
  };
}

/**
 * ONE unified filter for every JSON vendor error payload across the entire Hub:
 * - HTTP 400/404/413/422/429/5xx error bodies
 * - Google JSON arrays (`[{ error: ... }]`) on HTTP 4xx, HTTP 200, or SSE
 * - HTTP 200 JSON bodies containing an error object (`{ error }`, `{ status: "failed", error }`)
 * - SSE stream error events (Claude `error`, Codex `response.failed` / `error`, Antigravity chunks)
 *
 * Rules:
 * - Admins get 400/404/413/422 and request-dependent 429 UNCHANGED, always, also in streams.
 * - Members pass through an anchored allow-list + clean structural reconstruction + second-belt
 *   account check; everything else becomes plain Hub text while keeping known safe `type` / `code`.
 */
export function filterVendorErrorJson(
  rawJson: string,
  opts: FilterVendorErrorOptions,
): { isError: boolean; text: string; status: number; shouldRetry?: boolean } {
  const defaultStatus = opts.httpStatus ?? 200;
  const trimmed = rawJson.trim();
  if (!trimmed || trimmed === "[DONE]") {
    return { isError: false, text: rawJson, status: defaultStatus };
  }

  const isHttpError = opts.httpStatus !== undefined && opts.httpStatus >= 400;

  // Admin fast-path for HTTP 400/404/413/422 and request-dependent 429: exact vendor body unchanged.
  if (opts.viewerIsAdmin && isHttpError) {
    const reqDep429 = opts.httpStatus === 429 && (opts.requestDependent429 ?? isRequestDependentLimitError(rawJson));
    if (PASSTHROUGH_REQUEST_ERROR_STATUSES.has(opts.httpStatus!) || reqDep429) {
      if (mentionsAccountBehindHub(rawJson, opts.knownAccountTokens)) {
        const brief = briefVendorError(rawJson.slice(0, MAX_VENDOR_ERROR_INSPECT_BYTES));
        if (brief) opts.onAccountError?.(brief);
      }
      return {
        isError: true,
        text: rawJson,
        status: opts.httpStatus!,
        shouldRetry: opts.httpStatus === 429 ? false : undefined,
      };
    }
  }

  // Oversized guard (> 64 KB) for members: never parse or regex-scan multi-MB error bodies.
  if (!opts.viewerIsAdmin && rawJson.length > MAX_VENDOR_ERROR_INSPECT_BYTES) {
    if (isHttpError) {
      const head = rawJson.slice(0, 2048);
      const brief = briefVendorError(head);
      if (brief) opts.onAccountError?.(brief);
      const reqDep429 = opts.httpStatus === 429 && (opts.requestDependent429 ?? isRequestDependentLimitError(head));
      const desc = describeVendorError(opts.providerLabel, opts.httpStatus!, head, { requestDependent429: reqDep429 });
      const resPayload = buildFilteredVendorErrorPayload({}, head, "top", false, { ...opts, httpStatus: opts.httpStatus, requestDependent429: reqDep429 });
      return { isError: true, text: JSON.stringify(resPayload.payload), status: desc.status, shouldRetry: desc.shouldRetry };
    }
    // For HTTP 200 / SSE payloads > 64 KB, only treat as an error if the opening envelope starts with an error object.
    const head = trimmed.slice(0, 1024);
    const looksLikeErrorEnvelope =
      /^(?:\[\s*)?\{\s*"(?:error|type)"\s*:\s*(?:\{|"(?:error|response\.failed)")/.test(head) ||
      /^\{\s*"status"\s*:\s*"failed"/.test(head);
    if (!looksLikeErrorEnvelope) {
      return { isError: false, text: rawJson, status: defaultStatus };
    }
    const resPayload = buildFilteredVendorErrorPayload({}, head, "top", false, { ...opts, httpStatus: 500 });
    return { isError: true, text: JSON.stringify(resPayload.payload), status: resPayload.status, shouldRetry: resPayload.shouldRetry };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    if (!isHttpError) return { isError: false, text: rawJson, status: defaultStatus };
    const reqDep429 = opts.httpStatus === 429 && (opts.requestDependent429 ?? isRequestDependentLimitError(rawJson));
    const fallback = buildFilteredVendorErrorPayload({}, rawJson, "top", false, { ...opts, requestDependent429: reqDep429 });
    return { isError: true, text: JSON.stringify(fallback.payload), status: fallback.status, shouldRetry: fallback.shouldRetry };
  }

  // 1. Google / Antigravity JSON array error: `[{ error: ... }]`
  if (Array.isArray(parsed)) {
    const hasErrorItem = parsed.some((item) => isRecord(item) && isRecord(item.error));
    if (!hasErrorItem) {
      if (!isHttpError) return { isError: false, text: rawJson, status: defaultStatus };
      const fallback = buildFilteredVendorErrorPayload({}, trimmed, "top", false, opts);
      return { isError: true, text: JSON.stringify(fallback.payload), status: fallback.status, shouldRetry: fallback.shouldRetry };
    }
    if (opts.viewerIsAdmin) {
      const firstErr = parsed.find((item) => isRecord(item) && isRecord(item.error)) as Record<string, unknown>;
      const errObj = firstErr.error as Record<string, unknown>;
      const inferred = opts.httpStatus ?? inferStreamErrorHttpStatus(errObj, trimmed);
      const reqDep429 = inferred === 429 && (opts.requestDependent429 ?? isRequestDependentLimitError(trimmed));
      if (PASSTHROUGH_REQUEST_ERROR_STATUSES.has(inferred) || reqDep429) {
        if (mentionsAccountBehindHub(trimmed, opts.knownAccountTokens)) {
          const brief = briefVendorError(trimmed);
          if (brief) opts.onAccountError?.(brief);
        }
        return { isError: true, text: rawJson, status: inferred, shouldRetry: inferred === 429 ? false : undefined };
      }
    }
    let finalStatus = opts.httpStatus ?? 200;
    let shouldRetry: boolean | undefined;
    const mapped = parsed.map((item) => {
      if (!isRecord(item) || !isRecord(item.error)) return item;
      const errText = JSON.stringify(item.error);
      const res = buildFilteredVendorErrorPayload(item.error, errText, "top", false, opts);
      finalStatus = res.status;
      if (res.shouldRetry !== undefined) shouldRetry = res.shouldRetry;
      return res.payload;
    });
    return { isError: true, text: JSON.stringify(mapped), status: finalStatus, shouldRetry };
  }

  if (!isRecord(parsed)) {
    if (!isHttpError) return { isError: false, text: rawJson, status: defaultStatus };
    const fallback = buildFilteredVendorErrorPayload({}, trimmed, "top", false, opts);
    return { isError: true, text: JSON.stringify(fallback.payload), status: fallback.status, shouldRetry: fallback.shouldRetry };
  }

  // 2. Codex Responses `response.failed` event (`{ type: "response.failed", response: { ..., error: {...} } }`)
  if (parsed.type === "response.failed" && isRecord(parsed.response) && isRecord(parsed.response.error)) {
    const errObj = parsed.response.error;
    const errText = JSON.stringify(errObj);
    if (opts.viewerIsAdmin) {
      const inferred = opts.httpStatus ?? inferStreamErrorHttpStatus(errObj, errText);
      const reqDep429 = inferred === 429 && isRequestDependentLimitError(errText);
      if (PASSTHROUGH_REQUEST_ERROR_STATUSES.has(inferred) || reqDep429) {
        if (mentionsAccountBehindHub(errText, opts.knownAccountTokens)) {
          const brief = briefVendorError(errText);
          if (brief) opts.onAccountError?.(brief);
        }
        return { isError: true, text: rawJson, status: inferred };
      }
    }
    const res = buildFilteredVendorErrorPayload(errObj, errText, "codex_failed_inner", false, opts);
    return {
      isError: true,
      text: JSON.stringify({ ...parsed, response: { ...parsed.response, error: res.payload } }),
      status: res.status,
      shouldRetry: res.shouldRetry,
    };
  }

  // 3. Codex buffered failed response (`{ status: "failed", error: {...} }`)
  if (parsed.status === "failed" && isRecord(parsed.error)) {
    const errObj = parsed.error;
    const errText = JSON.stringify(errObj);
    if (opts.viewerIsAdmin) {
      const inferred = opts.httpStatus ?? inferStreamErrorHttpStatus(errObj, errText);
      const reqDep429 = inferred === 429 && isRequestDependentLimitError(errText);
      if (PASSTHROUGH_REQUEST_ERROR_STATUSES.has(inferred) || reqDep429) {
        if (mentionsAccountBehindHub(errText, opts.knownAccountTokens)) {
          const brief = briefVendorError(errText);
          if (brief) opts.onAccountError?.(brief);
        }
        return { isError: true, text: rawJson, status: inferred };
      }
    }
    const res = buildFilteredVendorErrorPayload(errObj, errText, "codex_failed_inner", false, opts);
    return {
      isError: true,
      text: JSON.stringify({ ...parsed, error: res.payload }),
      status: res.status,
      shouldRetry: res.shouldRetry,
    };
  }

  // 4. Top-level error object (Claude, Codex, Antigravity/Gemini, OpenAI-compat)
  const isErrorObj = parsed.type === "error" || isRecord(parsed.error);
  if (!isErrorObj) {
    if (!isHttpError) return { isError: false, text: rawJson, status: defaultStatus };
    const fallback = buildFilteredVendorErrorPayload(parsed, trimmed, "top", false, opts);
    return { isError: true, text: JSON.stringify(fallback.payload), status: fallback.status, shouldRetry: fallback.shouldRetry };
  }

  const errObj = isRecord(parsed.error) ? parsed.error : parsed;
  if (opts.viewerIsAdmin) {
    const inferred = opts.httpStatus ?? inferStreamErrorHttpStatus(errObj, trimmed);
    const reqDep429 = inferred === 429 && (opts.requestDependent429 ?? isRequestDependentLimitError(trimmed));
    if (PASSTHROUGH_REQUEST_ERROR_STATUSES.has(inferred) || reqDep429) {
      if (mentionsAccountBehindHub(trimmed, opts.knownAccountTokens)) {
        const brief = briefVendorError(trimmed);
        if (brief) opts.onAccountError?.(brief);
      }
      return { isError: true, text: rawJson, status: inferred, shouldRetry: inferred === 429 ? false : undefined };
    }
  }

  const envelope = opts.providerType === "codex" && parsed.type === "error" && !isRecord(parsed.error) ? "codex_flat" : "top";
  const res = buildFilteredVendorErrorPayload(errObj, trimmed, envelope, parsed.type === "error", opts);
  return {
    isError: true,
    text: JSON.stringify(res.payload),
    status: res.status,
    shouldRetry: res.shouldRetry,
  };
}

/**
 * Single HTTP exit for vendor errors (>= 400): delegates to `filterVendorErrorJson` so HTTP 4xx,
 * Google JSON arrays, HTTP 200 error bodies, and SSE streams all share one rule.
 */
export function buildSafeVendorErrorResponse(params: {
  providerType: HubProviderType;
  providerLabel: string;
  upstreamStatus: number;
  rawBody: string;
  knownAccountTokens: readonly string[];
  viewerIsAdmin?: boolean;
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
    viewerIsAdmin,
    headers,
    retryAfterSec,
    resetAt,
    requestDependent429,
    onRedacted,
  } = params;

  const filtered = filterVendorErrorJson(rawBody, {
    providerType,
    providerLabel: label,
    knownAccountTokens,
    viewerIsAdmin,
    httpStatus: upstreamStatus,
    requestDependent429,
    onAccountError: onRedacted,
  });

  if (filtered.isError) {
    const outHeaders = headers ? new Headers(headers) : new Headers();
    outHeaders.set("content-type", "application/json; charset=utf-8");
    if (filtered.shouldRetry === false) outHeaders.set("x-should-retry", "false");
    let retrySec: number | undefined;
    if (typeof retryAfterSec === "number" && Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
      retrySec = Math.max(1, Math.ceil(retryAfterSec));
    } else if (resetAt) {
      const resetMs = Date.parse(resetAt);
      if (Number.isFinite(resetMs) && resetMs > Date.now()) {
        retrySec = Math.max(1, Math.ceil((resetMs - Date.now()) / 1000));
      }
    }
    if (retrySec !== undefined) outHeaders.set("Retry-After", String(retrySec));
    return new Response(filtered.text, { status: filtered.status, headers: outHeaders });
  }

  const desc = describeVendorError(label, upstreamStatus, rawBody, {
    requestDependent429: upstreamStatus === 429 && (requestDependent429 ?? isRequestDependentLimitError(rawBody)),
  });
  const brief = briefVendorError(rawBody.slice(0, 2048));
  if (brief) onRedacted?.(brief);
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

/**
 * Sanitize an in-stream or HTTP 200 JSON error payload via the unified `filterVendorErrorJson`.
 */
export function sanitizeVendorErrorJsonPayload(rawJson: string, opts: StreamErrorSanitizeOptions): string {
  return filterVendorErrorJson(rawJson, opts).text;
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
  const sanitized = filterVendorErrorJson(joined, opts).text;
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
