import { redactDiagText } from "./diag-log";
import { applyCanonicalSecretRules } from "./secret-patterns";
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

const HOME_DIR_PATTERNS: readonly [RegExp, string, string][] = [
  [/(^|[\s(:`'"=,/])\/Users\/(?!<user>|Shared\b)[^/\s"'`<>:)]+/g, "$1~", "/Users/"],
  [/(^|[\s(:`'"=,/])\/home\/(?!<user>)[^/\s"'`<>:)]+/g, "$1~", "/home/"],
  [/(^|[\s(:`'"=,])[A-Za-z]:\\Users\\(?!<user>|Public\b)[^\\\s"'`<>:)]+/gi, "$1~", "\\Users\\"],
];

/**
 * Single shared redaction function for everything Helm shows, stores, logs, or sends as details:
 * URL credentials & key-like query/fragment values, the single canonical secret table (API keys,
 * Helm tokens, Basic/Bearer, JWTs, Cookie headers, inline secrets, PEM private keys, and truncated
 * secrets at the cut), and local user home folders.
 */
export function redactText(text: string): string {
  if (!text) return text;
  let out = text;
  // Single canonical URL cleaner shared with apps, Company Setup, and MCP export.
  if (out.includes("://")) {
    out = cleanAddressesInText(out);
  }
  out = applyCanonicalSecretRules(out);
  for (const [re, replacement, hint] of HOME_DIR_PATTERNS) {
    if (!out.includes(hint)) continue;
    out = out.replace(re, replacement);
  }
  return out;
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

/** Shared diagnostic/chat-debug redaction (delegates to {@link redactDiagText}, using the single canonical secret table). */
export function redactChatDebugText(text: string): string {
  return redactDiagText(text);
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
