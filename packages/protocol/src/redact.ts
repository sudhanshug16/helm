import { redactDiagText } from "./diag-log";

/**
 * Keys whose string values are credentials. Narrower than the diagnostic-log key
 * list on purpose: a debug report must keep prompts and transcripts readable,
 * while counts like `inputTokens` stay (numbers are never redacted).
 */
export const CHAT_DEBUG_SENSITIVE_KEY =
  /(^|[_-])?(access[_-]?token|refresh[_-]?token|id[_-]?token|bearer|token|secret|password|passwd|passphrase|authorization|api[_-]?key|apikey|cookie|credential|private[_-]?key|client[_-]?secret|session[_-]?key)s?$/i;

const DEBUG_MAX_DEPTH = 8;
const DEBUG_MAX_ARRAY = 200;
const DEBUG_MAX_KEYS = 100;
const DEBUG_MAX_STRING = 16_000;

const isAlreadyRedacted = (v: string) => /^\[redacted( \d+ chars)?\]$/.test(v);

const EXTRA_TEXT_RULES: [RegExp, string | ((m: string, ...g: string[]) => string)][] = [
  // `Cookie: a=b; c=d` / `Set-Cookie: …` headers.
  [/\b(set-cookie|cookie)[ \t]{0,16}:[ \t]{0,16}[^\r\n]+/gi, (_m, name: string) => `${name}: [redacted]`],
  // `"password": "…"` / `api_key: '…'` inside JSON-ish or YAML-ish text.
  // Lookbehind + bounded key affix keeps matching strictly O(N) on long runs of word/dash chars.
  [/(?<![A-Za-z0-9_-])(["']?)([A-Za-z0-9_-]{0,64}(?:password|passwd|secret|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key)[A-Za-z0-9_-]{0,64})\1([ \t]{0,16}[:=][ \t]{0,16})(["'])(?!\[redacted)[^"'\r\n]{1,4096}\4/gi,
    (_m, q: string, key: string, sep: string, vq: string) => `${q}${key}${q}${sep}${vq}[redacted]${vq}`],
  // AWS access key ids.
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted]"],
];

const PEM_BEGIN = "-----BEGIN ";
const PEM_END = "-----END ";
const PEM_SUFFIX = "PRIVATE KEY-----";

/** Linear-time PEM private key redactor (avoids O(N^2) backtracking on repeated unclosed headers). */
function redactPemPrivateKeys(text: string): string {
  if (!text.includes(PEM_SUFFIX)) return text;
  let out = "";
  let pos = 0;
  while (pos < text.length) {
    const start = text.indexOf(PEM_BEGIN, pos);
    if (start === -1) break;
    const labelStart = start + PEM_BEGIN.length;
    const suffixAt = text.indexOf(PEM_SUFFIX, labelStart);
    if (suffixAt === -1) break;
    if (suffixAt - labelStart <= 40 && /^[A-Z ]*$/.test(text.slice(labelStart, suffixAt))) {
      const bodyStart = suffixAt + PEM_SUFFIX.length;
      const endStart = text.indexOf(PEM_END, bodyStart);
      if (endStart === -1) break;
      const endLabelStart = endStart + PEM_END.length;
      const endSuffixAt = text.indexOf(PEM_SUFFIX, endLabelStart);
      if (endSuffixAt === -1) break;
      if (endSuffixAt - endLabelStart <= 40 && /^[A-Z ]*$/.test(text.slice(endLabelStart, endSuffixAt))) {
        out += text.slice(pos, start) + "[redacted private key]";
        pos = endSuffixAt + PEM_SUFFIX.length;
        continue;
      }
    }
    out += text.slice(pos, start + PEM_BEGIN.length);
    pos = start + PEM_BEGIN.length;
  }
  return pos === 0 ? text : out + text.slice(pos);
}

/** {@link redactDiagText} plus cookie headers, quoted credential assignments, AWS ids and PEM keys. */
export function redactChatDebugText(text: string): string {
  let out = redactPemPrivateKeys(text);
  for (const [pattern, replacement] of EXTRA_TEXT_RULES) {
    out = typeof replacement === "string" ? out.replace(pattern, replacement) : out.replace(pattern, replacement as (s: string, ...a: unknown[]) => string);
  }
  return redactDiagText(out);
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
