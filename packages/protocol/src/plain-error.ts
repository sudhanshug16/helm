import type { AppSourceErrorKind } from "./apps-rpc";
import { redactText } from "./redact";

/**
 * Single shared plain-English error translator used by computer (daemon), desktop, and phone.
 *
 * Turns any technical error (HTTP 500, JSON-RPC, SQLite, stack traces, file paths, network
 * codes, disk full, truncated JSON) into calm, everyday words explaining what happened and
 * what the person can do, keeping the raw technical text strictly in `details` (behind a
 * collapsed "Details" button on screen).
 */

export interface PlainErrorResult {
  kind: AppSourceErrorKind;
  /** Short, plain-English message (what happened + what the person can do). */
  message: string;
  /** Optional raw technical detail, shown ONLY behind a "Details" toggle. */
  details?: string;
  schemaDiff?: string;
  canRetry: boolean;
  canFixWithHelm: boolean;
}

export interface PlainErrorOptions {
  /** Human-readable name of the connection, service, or app (e.g. "Suds & Fold"). */
  subject?: string;
  /** Pre-known error kind, when already classified upstream. */
  kind?: AppSourceErrorKind;
  /** Structured error code (e.g. "unauthorized", "forbidden", "timeout", "unavailable", "invalid_input"). */
  code?: string;
  /** Optional schema diff explanation (triggers `changed`). */
  schemaDiff?: string;
  /** Optional pre-existing technical details to preserve. */
  details?: string;
  /** Fallback message if no text is present. */
  fallback?: string;
  /** True when the error came from talking to the company server (Hub). */
  isHub?: boolean;
  /** Optional ISO timestamp of the last successful contact with the company server. */
  lastContactAt?: string | null;
}

/** Format an ISO timestamp as a short 24-hour clock time ("12:04"), or empty string if invalid. */
function shortClock(iso: string | null | undefined): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/**
 * Canonical single-sentence status when the company server isn't answering, used on desktop,
 * phone, and daemon so every surface speaks with one voice.
 */
export function formatCompanyServerDown(lastContactAt?: string | null): string {
  const clock = shortClock(lastContactAt);
  return clock
    ? `Your company's server isn't answering. Your own work goes on. Last contact ${clock}.`
    : "Your company's server isn't answering. Your own work goes on.";
}

function redactTechnicalDetails(text: string): string {
  let out = redactText(text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim());
  if (out.length > 600) out = `${out.slice(0, 597).trimEnd()}…`;
  return out;
}

/** True when a string contains technical jargon, error codes, stack traces, or filesystem paths. */
export function looksTechnicalError(raw: string): boolean {
  if (!raw) return false;
  return (
    /\bMCP\b|\btools\/(?:call|list)\b|\bHTTP\s*[45]\d\d\b|\bJSON-?RPC\b|\bjsonrpc\b|\bhub\s+(?:GET|POST|PUT|PATCH|DELETE)\s+\/\S+\s+failed\s*\(\d+\)/i.test(raw) ||
    /\{"error"\s*:/i.test(raw) ||
    /\bSQLITE_[A-Z_]+\b|\bPG::|\bORA-\d+|pg pool|database is locked/i.test(raw) ||
    /\bE(?:CONNREFUSED|CONNRESET|NOTFOUND|HOSTUNREACH|TIMEDOUT|PIPE|NOSPC|ISDIR|EXIST|ACCES|PERM|NOENT|ROFS|DQUOT)\b/.test(raw) ||
    /\b(?:NullPointer|IllegalState|IllegalArgument|Runtime|IO|SQL|Assertion|Unhandled)Exception\b|\b(?:TypeError|ReferenceError|SyntaxError|RangeError|EvalError|URIError)\b/i.test(raw) ||
    /\b\d{1,3}(?:\.\d{1,3}){3}:\d+\b/.test(raw) ||
    /\.(?:ts|tsx|js|jsx|mjs|cjs|java|py|go|rs|rb|php|cs|cpp|c):\d+/.test(raw) ||
    /(?:^|[\s(:`'"])\/(?:srv|var|usr|opt|home|etc|tmp|private|Users)\/\S+/.test(raw) ||
    /\bat\s+\S+\s*\([^)]+:\d+:\d+\)/.test(raw) ||
    /\bInternal Server Error\b|\bInternal error:/i.test(raw) ||
    /\bUnable to connect\. Is the computer able to access/i.test(raw) ||
    /\(\s*E[A-Z]{3,}\b/.test(raw) ||
    /^\s*[\[{][\s\S]*"(?:code|expected|path|error)"\s*:/.test(raw) ||
    /"code"\s*:\s*"(?:invalid_type|invalid_value|too_small|too_big|unrecognized_keys|invalid_union)"/.test(raw) ||
    /\bmissing credential\s+env:[A-Z0-9_]+/i.test(raw)
  );
}

/** Strip garbled prose suffixes and keep a plain-English error concise and redacted. */
function cleanPlainSentence(text: string, maxChars = 260): string {
  let out = redactText(text.replace(/\s*\(fields:\s*[^)]+\)\s*$/i, "").replace(/\s+/g, " ").trim());
  if (out.length > maxChars) out = `${out.slice(0, maxChars - 3).trimEnd()}…`;
  return out;
}

function extractRawMessage(err: unknown): string {
  if (typeof err === "string") return err.trim();
  if (err instanceof Error) return (err.message || err.name || "").trim();
  if (err && typeof err === "object") {
    const obj = err as { message?: unknown; error?: unknown };
    if (typeof obj.message === "string") return obj.message.trim();
    if (typeof obj.error === "string") return obj.error.trim();
  }
  return err == null ? "" : String(err).trim();
}

export function toPlainError(err: unknown, opts: PlainErrorOptions = {}): PlainErrorResult {
  const raw = extractRawMessage(err);
  const code = opts.code?.toLowerCase();
  const lower = raw.toLowerCase();
  const subject = opts.subject?.trim();
  const explicitDetails = opts.details ? redactTechnicalDetails(opts.details) : undefined;
  const rawDetails = raw ? redactTechnicalDetails(raw) : undefined;
  const detailsOf = (message: string): string | undefined => {
    if (explicitDetails && explicitDetails !== message) return explicitDetails;
    if (rawDetails && rawDetails !== message && looksTechnicalError(raw)) return rawDetails;
    return undefined;
  };

  // 1. Disk full / local filesystem write failures
  if (
    /\b(?:ENOSPC|SQLITE_FULL|EDQUOT)\b|no space left on device|database or disk is full|disk is full/i.test(raw)
  ) {
    const message = "This computer's disk is full. Free up some space and try again.";
    return {
      kind: "broken",
      message,
      ...(rawDetails && rawDetails !== message ? { details: rawDetails } : {}),
      canRetry: true,
      canFixWithHelm: false,
    };
  }
  if (
    /\b(?:EROFS|EACCES|EPERM|EISDIR|EEXIST)\b.*\b(?:mkdir|rename|open|write|unlink|chmod|stat)\b|\b(?:mkdir|rename|open|write|unlink)\b.*\b(?:EROFS|EACCES|EPERM|EISDIR|EEXIST)\b/i.test(raw) ||
    /\b(?:EISDIR|EROFS):/i.test(raw)
  ) {
    const message = "This computer's disk is full or couldn't save right now. Free up space or check permissions and try again.";
    return {
      kind: "broken",
      message,
      ...(rawDetails ? { details: rawDetails } : {}),
      canRetry: true,
      canFixWithHelm: false,
    };
  }

  // 2. Schema / field drift (`changed`)
  if (
    opts.schemaDiff ||
    opts.kind === "changed" ||
    (code === "invalid_input" && /schema changed|missing required argument|unknown argument|additional properties/.test(lower))
  ) {
    const keepRaw = raw && !looksTechnicalError(raw) && !opts.schemaDiff;
    const message = keepRaw
      ? cleanPlainSentence(raw)
      : subject
        ? `${subject} changed what it expects. This page needs an update.`
        : "This service changed what it expects. This page needs an update.";
    const rawSchemaDiff = opts.schemaDiff ?? (raw && looksTechnicalError(raw) ? raw.slice(0, 400) : undefined);
    const schemaDiff = rawSchemaDiff ? redactTechnicalDetails(rawSchemaDiff) : undefined;
    const details = explicitDetails ?? (rawDetails && rawDetails !== message ? rawDetails : schemaDiff);
    return {
      kind: "changed",
      message,
      ...(schemaDiff ? { schemaDiff } : {}),
      ...(details && details !== message ? { details } : {}),
      canRetry: false,
      canFixWithHelm: true,
    };
  }

  // 3. Not signed in (401 / OAuth required)
  if (
    opts.kind === "not_signed_in" ||
    code === "unauthorized" ||
    code === "unauthenticated" ||
    /\b401\b|oauth sign-in required|sign in required|unauthorized|token_expired|invalid_token/.test(lower)
  ) {
    const message = subject ? `Sign in to ${subject} to see this.` : "Sign in to see this.";
    const details = detailsOf(message);
    return {
      kind: "not_signed_in",
      message,
      ...(details ? { details } : {}),
      canRetry: true,
      canFixWithHelm: false,
    };
  }

  // 4. Not allowed (403 / permission denied)
  if (
    opts.kind === "not_allowed" ||
    code === "forbidden" ||
    /\b403\b|forbidden|not authorized|do not have permission|permission denied|not allowed/.test(lower)
  ) {
    const keepPlainHub = opts.isHub && raw && !looksTechnicalError(raw);
    const message = keepPlainHub
      ? cleanPlainSentence(raw)
      : subject
        ? `You don't have permission to view this in ${subject}. Ask your admin if you need access.`
        : "You don't have permission to view this. Ask your admin if you need access.";
    const details = detailsOf(message);
    return {
      kind: "not_allowed",
      message,
      ...(details ? { details } : {}),
      canRetry: false,
      canFixWithHelm: false,
    };
  }

  // 5. Too slow / timeout
  if (
    opts.kind === "too_slow" ||
    code === "timeout" ||
    /timed out|timeout|deadline passed|deadline exceeded|took too long/.test(lower)
  ) {
    const message = opts.isHub
      ? formatCompanyServerDown(opts.lastContactAt)
      : subject
        ? `${subject} took too long to answer. Try again in a moment.`
        : "This took too long to answer. Try again in a moment.";
    const details = detailsOf(message);
    return {
      kind: "too_slow",
      message,
      ...(details ? { details } : {}),
      canRetry: true,
      canFixWithHelm: false,
    };
  }

  // 6. Server away / unreachable / network / 502-504 / socket cut
  if (
    opts.kind === "server_away" ||
    code === "unavailable" ||
    /\b(502|503|504)\b|econnrefused|enotfound|ehostunreach|econnreset|etimedout|epipe|socket hang up|fetch failed|unable to connect|failed to fetch|network (?:error|request failed|failure|unreachable|timeout|down)|net::err_|service unavailable|unreachable|server exited|unexpected eof|connection (?:closed|reset|refused|dropped)/.test(lower)
  ) {
    const message = opts.isHub
      ? formatCompanyServerDown(opts.lastContactAt)
      : subject
        ? `Can't reach ${subject} right now. Check your connection or try again shortly.`
        : "Can't reach the service right now. Check your connection or try again shortly.";
    const details = detailsOf(message);
    return {
      kind: "server_away",
      message,
      ...(details ? { details } : {}),
      canRetry: true,
      canFixWithHelm: false,
    };
  }

  // 7. Cut-off JSON or unexpected answer shape
  if (
    /truncated json|unterminated|unexpected (?:end of json|token)|invalid json|malformed json|incomplete answer|unexpected shape|corrupt row/.test(lower)
  ) {
    const message = subject
      ? `${subject} sent an incomplete or unexpected answer. Try again in a moment.`
      : "The service sent an incomplete or unexpected answer. Try again in a moment.";
    return {
      kind: "broken",
      message,
      ...(rawDetails && rawDetails !== message ? { details: rawDetails } : explicitDetails ? { details: explicitDetails } : {}),
      canRetry: true,
      canFixWithHelm: true,
    };
  }

  // 8. Any other technical / HTTP 500 / JSON-RPC / SQL / stack-trace / path error
  if (looksTechnicalError(raw)) {
    const message = opts.isHub
      ? formatCompanyServerDown(opts.lastContactAt)
      : subject
        ? `${subject} ran into a problem and couldn't answer right now. Try again in a moment.`
        : "The service ran into a problem and couldn't answer right now. Try again in a moment.";
    return {
      kind: "broken",
      message,
      ...(rawDetails ? { details: rawDetails } : {}),
      canRetry: true,
      canFixWithHelm: true,
    };
  }

  // 9. Already plain English (or fallback)
  const fallback =
    opts.fallback ??
    (opts.isHub
      ? "Your company's server couldn't finish that right now. Your own work goes on."
      : subject
        ? `Something went wrong loading data from ${subject}. Try again in a moment.`
        : "Something went wrong. Try again.");
  const message = raw ? cleanPlainSentence(raw) : fallback;
  return {
    kind: opts.kind ?? "broken",
    message: message || fallback,
    ...(explicitDetails && explicitDetails !== message ? { details: explicitDetails } : {}),
    canRetry: true,
    canFixWithHelm: true,
  };
}

/** Convenience helper returning only the plain-English error sentence. */
export function plainErrorMessage(err: unknown, opts: PlainErrorOptions = {}): string {
  return toPlainError(err, opts).message;
}

export type AiFailureKind = "sign_in" | "missing_key" | "limit" | "model_unavailable";

export interface AiFailureInfo {
  kind: AiFailureKind;
  /** Short plain-English headline (e.g. "Sign in to Anthropic again"). */
  title: string;
  /** Plain-English explanation of what happened and what the person can do. */
  summary: string;
  /** Detected AI / provider name if mentioned in the error (e.g. "Anthropic", "Claude Code", "Codex"). */
  aiName?: string;
  /** Direct API provider id if applicable (for inline API key entry). */
  apiProvider?: "anthropic" | "openai" | "gemini" | "openrouter";
  /** Local AI app preset if applicable (for inline sign-in guidance). */
  harnessPreset?: "claude-acp" | "codex-acp" | "antigravity-acp" | "gemini-acp" | "opencode";
  /** Redacted raw technical detail, shown only behind a collapsed "Details" toggle. */
  details?: string;
}

function detectAiTarget(raw: string): Pick<AiFailureInfo, "aiName" | "apiProvider" | "harnessPreset"> {
  const lower = raw.toLowerCase();
  if (/\bclaude code\b|claude login|claude-acp/.test(lower)) return { aiName: "Claude Code", harnessPreset: "claude-acp" };
  if (/\bcodex\b|codex login|codex-acp/.test(lower)) return { aiName: "Codex", harnessPreset: "codex-acp" };
  if (/\bantigravity\b|\bagy\b|antigravity-acp/.test(lower)) return { aiName: "Antigravity", harnessPreset: "antigravity-acp" };
  if (/\bgemini cli\b|gemini-acp/.test(lower)) return { aiName: "Gemini CLI", harnessPreset: "gemini-acp" };
  if (/\bopencode\b/.test(lower)) return { aiName: "OpenCode", harnessPreset: "opencode" };
  if (/\banthropic\b|anthropic_api_key|\bclaude\b/.test(lower)) return { aiName: "Anthropic", apiProvider: "anthropic" };
  if (/\bopenrouter\b|openrouter_api_key/.test(lower)) return { aiName: "OpenRouter", apiProvider: "openrouter" };
  if (/\bopenai\b|openai_api_key|\bgpt-/.test(lower)) return { aiName: "OpenAI", apiProvider: "openai" };
  if (/\bgemini\b|gemini_api_key|google_api_key/.test(lower)) return { aiName: "Gemini", apiProvider: "gemini" };
  return {};
}

/**
 * Classify a failed AI turn's error when the cause is sign-in, API key, usage limit,
 * or model availability. Returns `undefined` for unrelated runtime errors.
 */
export function classifyAiFailure(error: string | undefined): AiFailureInfo | undefined {
  const raw = error?.trim();
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  const target = detectAiTarget(raw);
  const name = target.aiName;
  const details = redactTechnicalDetails(raw);

  // 1. Missing or invalid API key
  if (
    /missing credential|no api key|missing api key|api key (?:is )?(?:missing|required|not set)|invalid (?:x-)?api[- ]?key|api key not valid|env:(?:anthropic|openai|gemini|openrouter)_api_key/i.test(raw)
  ) {
    const title = name ? `Connect ${name}` : "Connect an AI";
    const summary = /invalid|not valid/i.test(raw)
      ? (name ? `Your ${name} API key was rejected. Enter a working key or switch to another AI.` : "Your API key was rejected. Enter a working key or switch to another AI.")
      : (name ? `No ${name} API key is set up yet on this computer.` : "No AI key is set up yet on this computer.");
    return { kind: "missing_key", title, summary, ...target, details };
  }

  // 2. Sign-in / OAuth / expired session (including HarnessLoginError wording)
  if (
    /\b401\b|unauthori[sz]ed|oauth|not logged in|is not signed in|please run \/login|run `?claude login|run `?codex login|not authenticated|login required|authentication required|authentication_error|failed to authenticate|providerautherror|invalid_grant|token (?:has )?expired|session expired|could not be refreshed|refresh token|sign in (?:first|again|to )/i.test(raw)
  ) {
    const title = name ? `Sign in to ${name} again` : "Sign in to your AI again";
    const summary = /expired/i.test(lower)
      ? (name ? `Your ${name} sign-in expired. Sign in again or use another AI for this message.` : "Your AI sign-in expired. Sign in again or use another AI for this message.")
      : (name ? `${name} isn't signed in on this computer. Sign in or use another AI for this message.` : "Your AI needs you to sign in again, or you can use another AI for this message.");
    return { kind: "sign_in", title, summary, ...target, details };
  }

  // 3. Usage / rate limit / budget / overloaded
  if (
    /\b429\b|\b529\b|rate[_ ]?limit|too many requests|quota|credit balance|usage limit|spending limit|budget|overloaded|capacity/i.test(raw)
  ) {
    const title = name ? `${name} is at its limit` : "This AI is at its limit";
    const summary = /overloaded|\b529\b|capacity/i.test(lower)
      ? (name ? `${name} is busy right now. Try again in a moment or use another AI for this message.` : "This AI is busy right now. Try again in a moment or use another AI for this message.")
      : (name ? `${name} hit its usage or rate limit. Try again shortly or use another AI for this message.` : "This AI hit its usage or rate limit. Try again shortly or use another AI for this message.");
    return { kind: "limit", title, summary, ...target, details };
  }

  // 4. Model not available / not found
  if (
    /model[_ ]not[_ ]found|model .+ (?:not found|does not exist|not available|is unavailable|not supported)|does not have access to model|unsupported model|cannot access model|unknown model/i.test(raw)
  ) {
    const title = "This AI model isn't available";
    const summary = name
      ? `${name} couldn't use the selected model. Pick another AI or model for this message.`
      : "The selected model isn't available right now. Pick another AI or model for this message.";
    return { kind: "model_unavailable", title, summary, ...target, details };
  }

  return undefined;
}
