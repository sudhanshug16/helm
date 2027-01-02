import { redactDiagText } from "./diag-log";
import { cleanAddressesInText } from "./url-secrets";

/**
 * Keys whose string values are credentials. Narrower than the diagnostic-log key
 * list on purpose: a debug report must keep prompts and transcripts readable,
 * while counts like `inputTokens` stay (numbers are never redacted).
 */
export const CHAT_DEBUG_SENSITIVE_KEY =
  /(^|[_-])?(access[_-]?token|refresh[_-]?token|id[_-]?token|bearer|token|secret|password|passwd|passphrase|authorization|api[_-]?key|apikey|cookie|credential|private[_-]?key|client[_-]?secret|session[_-]?key)s?$/i;

/** Key names whose entire value is redacted when redacting structured log/error objects. */
export const SENSITIVE_KEY_RE =
  /(?:token|secret|password|passwd|passphrase|authorization|api[_-]?key|apikey|signature|cookie|credential|private[_-]?key)/i;

const DEBUG_MAX_DEPTH = 8;
const DEBUG_MAX_ARRAY = 200;
const DEBUG_MAX_KEYS = 100;
const DEBUG_MAX_STRING = 16_000;

const isAlreadyRedacted = (v: string) => /^\[redacted( \d+ chars)?\]$/.test(v);

const EXTRA_TEXT_RULES: [RegExp, string | ((m: string, ...g: string[]) => string)][] = [
  // `Cookie: a=b; c=d` / `Set-Cookie: …` headers.
  [/\b(set-cookie|cookie)[ \t]{0,16}:[ \t]{0,16}[^\r\n]+/gi, (_m, name: string) => `${name}: [redacted]`],
  // `"password": "…"` / `api_key: '…'` inside JSON-ish or YAML-ish text (also redacts when truncated before closing quote).
  // Lookbehind + bounded key affix keeps matching strictly O(N) on long runs of word/dash chars.
  [/(?<![A-Za-z0-9_-])(["']?)([A-Za-z0-9_-]{0,64}(?:password|passwd|secret|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key)[A-Za-z0-9_-]{0,64})\1([ \t]{0,16}[:=][ \t]{0,16})(["'])(?!\[redacted)[^"'\r\n]{1,4096}(\4|$)/gi,
    (_m, q: string, key: string, sep: string, vq: string, close: string) => `${q}${key}${q}${sep}${vq}[redacted]${close}`],
  // AWS access key ids (including unfinished keys truncated at the end of a cut string).
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted]"],
];

/**
 * Unfinished secrets cut right at the end of a truncated string (or snippet) still count as secrets:
 * redact them even when the suffix/closing delimiter was cut off.
 */
const TRUNCATED_TAIL_RULES: readonly [RegExp, string][] = [
  // Truncated Authorization headers (e.g. `Bearer tok` cut after 1+ chars)
  [/\b(Bearer|Basic)[ \t]{1,16}(?!\[redacted)[A-Za-z0-9._~+/=-]+$/i, "$1 [redacted]"],
  // Truncated JWT (cut mid-header, mid-payload, or before signature)
  [/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_.-]*$/, "[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{12,}$/, "[redacted]"],
  // Truncated provider / platform / AWS keys at end of string
  [/\bsk-(?:ant-|proj-|live-|test-|svcacct-|or-v1-)?[A-Za-z0-9_-]{3,}$/, "sk-[redacted]"],
  [/\b(hk[a-z]?_)[A-Za-z0-9_-]{3,}$/, "$1[redacted]"],
  [/\b(?:hhk|pk|ghp|gho|ghu|ghs|ghr|gsk|xoxb|xoxp|xoxd|xoxa|xoxr|xapp|pat|npm|pypi)_[A-Za-z0-9_-]{3,}$/, "[redacted]"],
  [/\bgithub_pat_[A-Za-z0-9_]{3,}$/, "[redacted]"],
  [/\b(?:xox[a-z]|xapp)-[A-Za-z0-9%+/=_-]{3,}$/, "[redacted]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{4,}$/, "[redacted]"],
  [/\bAIza[0-9A-Za-z_-]{4,}$/, "[redacted]"],
  // Truncated inline secret assignment at end of string (short value or unclosed quote)
  [/(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{0,48}(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret|password|passwd|token|authorization)["']?[ \t]{0,8}[:=][ \t]{0,8}["']?)(?!\[redacted)[^\s"',}&;)\r\n]+$/i, "$1[redacted]"],
];

const PEM_BEGIN = "-----BEGIN ";
const PEM_END = "-----END ";
const PEM_SUFFIX = "PRIVATE KEY-----";
const TRUNCATED_PEM_HEADER_RE = /-----BEGIN [A-Z ]{0,40}PRIVATE(?: KEY)?-*$/;

/**
 * Linear-time PEM private key redactor (avoids O(N^2) backtracking on repeated unclosed headers).
 * An unfinished PEM private key (header without closing `-----END ... PRIVATE KEY-----`, e.g. after
 * truncation) counts as a secret and is redacted through the end of the text.
 */
function redactPemPrivateKeys(text: string): string {
  if (!text.includes(PEM_BEGIN)) return text;
  let out = "";
  let pos = 0;
  while (pos < text.length) {
    const start = text.indexOf(PEM_BEGIN, pos);
    if (start === -1) break;
    const labelStart = start + PEM_BEGIN.length;
    const suffixAt = text.indexOf(PEM_SUFFIX, labelStart);
    if (suffixAt !== -1 && suffixAt - labelStart <= 40 && /^[A-Z ]*$/.test(text.slice(labelStart, suffixAt))) {
      const bodyStart = suffixAt + PEM_SUFFIX.length;
      const endStart = text.indexOf(PEM_END, bodyStart);
      if (endStart !== -1) {
        const endLabelStart = endStart + PEM_END.length;
        const endSuffixAt = text.indexOf(PEM_SUFFIX, endLabelStart);
        if (endSuffixAt !== -1 && endSuffixAt - endLabelStart <= 40 && /^[A-Z ]*$/.test(text.slice(endLabelStart, endSuffixAt))) {
          out += text.slice(pos, start) + "[redacted private key]";
          pos = endSuffixAt + PEM_SUFFIX.length;
          continue;
        }
      }
      // Unclosed PEM private key (e.g. cut before the END footer): redact to the end.
      return out + text.slice(pos, start) + "[redacted private key]";
    }
    // Truncated `-----BEGIN ... PRIVATE...` header right at the cut.
    if (TRUNCATED_PEM_HEADER_RE.test(text.slice(start))) {
      return out + text.slice(pos, start) + "[redacted private key]";
    }
    out += text.slice(pos, start + PEM_BEGIN.length);
    pos = start + PEM_BEGIN.length;
  }
  return pos === 0 ? text : out + text.slice(pos);
}

function redactTruncatedTail(text: string): string {
  let out = text;
  for (const [re, replacement] of TRUNCATED_TAIL_RULES) {
    out = out.replace(re, replacement);
  }
  return out;
}

/**
 * Shared text redaction rules for everything Helm shows, stores, logs, or sends as details:
 * keys, tokens, Basic/Bearer, JWT, URL credentials & key-like query/fragment values, inline secrets,
 * PEM private keys, and local home folders.
 */
const SECRET_TEXT_PATTERNS: readonly [RegExp, string, string?][] = [
  // Authorization headers
  [/\bBearer[ \t]{1,16}[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [redacted]"],
  [/\bBasic[ \t]{1,16}[A-Za-z0-9+/=]{6,}/gi, "Basic [redacted]"],
  [/\b(set-cookie|cookie)[ \t]{0,16}:[ \t]{0,16}[^\r\n]+/gi, "$1: [redacted]"],

  // JWT tokens (header.payload.signature)
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g, "[redacted]", "eyJ"],

  // Provider / platform / Helm API keys
  [/\bsk-(?:ant-|proj-|live-|test-|svcacct-|or-v1-)?[A-Za-z0-9_-]{8,}/g, "sk-[redacted]", "sk-"],
  [/\b(hk[a-z]?_)[A-Za-z0-9_-]{6,}/g, "$1[redacted]", "hk"],
  [/\b(?:hhk|pk|ghp|gho|ghu|ghs|ghr|gsk|xoxb|xoxp|xoxd|xoxa|xoxr|xapp|pat|npm|pypi)_[A-Za-z0-9_-]{8,}/g, "[redacted]", "_"],
  [/\bgithub_pat_[A-Za-z0-9_]{12,}/g, "[redacted]", "github_pat_"],
  [/\b(?:xox[a-z]|xapp)-[A-Za-z0-9%+/=_-]{6,}/g, "[redacted]", "x"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted]"],
  [/\bAIza[0-9A-Za-z_-]{16,}/g, "[redacted]", "AIza"],

  // Key-like inline assignments in logs/JSON/prose (bounded key affix keeps matching strictly O(N))
  [
    /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{0,48}(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret|password|passwd|token|authorization)["']?[ \t]{0,8}[:=][ \t]{0,8}["']?(?:(?:Bearer|Basic)[ \t]{1,16})?)(?!\[redacted|(?:Bearer|Basic)\b)[^\s"',}&;)]{6,}/gi,
    "$1[redacted]",
  ],

  // Local home folder paths (macOS, Linux, Windows)
  [/(^|[\s(:`'"=,/])\/Users\/(?!<user>|Shared\b)[^/\s"'`<>:)]+/g, "$1~", "/Users/"],
  [/(^|[\s(:`'"=,/])\/home\/(?!<user>)[^/\s"'`<>:)]+/g, "$1~", "/home/"],
  [/(^|[\s(:`'"=,])[A-Za-z]:\\Users\\(?!<user>|Public\b)[^\\\s"'`<>:)]+/gi, "$1~", "\\Users\\"],
];

/**
 * Single shared redaction function for everything Helm shows, stores, logs, or sends as details:
 * API keys, tokens, Basic/Bearer headers, JWTs, key-like query/fragment values, inline secrets,
 * PEM private keys, and local user home folders.
 */
export function redactText(text: string): string {
  if (!text) return text;
  let out = redactPemPrivateKeys(text);
  // Single canonical URL cleaner shared with apps, Company Setup, and MCP export.
  if (out.includes("://")) {
    out = cleanAddressesInText(out);
  }
  for (const [re, replacement, hint] of SECRET_TEXT_PATTERNS) {
    if (hint && !out.includes(hint)) continue;
    out = out.replace(re, replacement);
  }
  return redactTruncatedTail(out);
}

/** Alias kept for clarity at call sites that specifically talk about secret redaction. */
export const redactSecrets = redactText;

/** Recursively redact strings and sensitive object keys in structured data (logs, reports, details). */
export function redactValue<T>(value: T, maxDepth = 8): T {
  const seen = new WeakSet<object>();
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === "string") return redactText(v);
    if (v === null || typeof v !== "object" || depth <= 0) return v;
    if (seen.has(v)) return "[circular]";
    seen.add(v);
    if (Array.isArray(v)) {
      return v.map((item) => walk(item, depth - 1));
    }
    if (v instanceof Error) {
      return redactText(v.message || v.name);
    }
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k) && typeof val !== "number" && typeof val !== "boolean" && val !== null) {
        out[k] = "[redacted]";
      } else {
        out[k] = walk(val, depth - 1);
      }
    }
    return out;
  };
  return walk(value, maxDepth) as T;
}

/** {@link redactDiagText} plus cookie headers, quoted credential assignments, AWS ids and PEM keys. */
export function redactChatDebugText(text: string): string {
  let out = redactPemPrivateKeys(text);
  for (const [pattern, replacement] of EXTRA_TEXT_RULES) {
    out = typeof replacement === "string" ? out.replace(pattern, replacement) : out.replace(pattern, replacement as (s: string, ...a: unknown[]) => string);
  }
  return redactTruncatedTail(redactDiagText(out));
}

/**
 * Deep-redact any value for a chat debug report: token / key / JWT / cookie / password patterns in
 * every string (via the shared diagnostic redactor), credential-named keys, and bounded size.
 * Idempotent.
 */
export function redactChatDebugValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    const clean = redactChatDebugText(value);
    return clean.length > DEBUG_MAX_STRING ? `${clean.slice(0, DEBUG_MAX_STRING)}… [${clean.length - DEBUG_MAX_STRING} more chars]` : clean;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function" || typeof value === "symbol") return undefined;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return { name: value.name, message: redactChatDebugValue(value.message, depth + 1) };
  if (depth >= DEBUG_MAX_DEPTH) return "[truncated]";
  if (Array.isArray(value)) {
    const items = value.slice(0, DEBUG_MAX_ARRAY).map((item) => redactChatDebugValue(item, depth + 1));
    if (value.length > DEBUG_MAX_ARRAY) items.push(`[${value.length - DEBUG_MAX_ARRAY} more]`);
    return items;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>);
    for (const [key, item] of entries.slice(0, DEBUG_MAX_KEYS)) {
      if (item === undefined) continue;
      if (CHAT_DEBUG_SENSITIVE_KEY.test(key) && typeof item !== "number" && typeof item !== "boolean" && item !== null) {
        out[key] = typeof item === "string" ? (!item.length || isAlreadyRedacted(item) ? item : `[redacted ${item.length} chars]`) : "[redacted]";
      } else {
        out[key] = redactChatDebugValue(item, depth + 1);
      }
    }
    if (entries.length > DEBUG_MAX_KEYS) out["…"] = `${entries.length - DEBUG_MAX_KEYS} more keys`;
    return out;
  }
  return String(value);
}
