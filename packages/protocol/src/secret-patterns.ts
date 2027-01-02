/**
 * Single canonical table of secret patterns shared by every redaction function in Helm
 * (`redactText`, `redactSecrets`, `redactDiagText`, `redactChatDebugText`).
 *
 * Includes:
 * - PEM private keys (complete, unclosed, or truncated mid-header at the end of a cut string)
 * - Helm's own tokens (`helm_`, `hp_`, `hmt_`, `hk_`, `hka_`, `hhk_`)
 * - Provider / platform tokens (`sk-`, `pk_`, `ghp_`, `github_pat_`, `glpat-`, `xox*-`, `xapp-`, `AIza`, `AKIA`/`ASIA`, `npm_`, `pypi_`, `pat_`, `gsk_`)
 * - Authorization / Cookie headers, JWTs, quoted & unquoted inline credential assignments
 * - Truncated-at-end variants for every secret kind (including `scheme://user:pass` cut before `@`)
 */

const REDACTED = "[redacted]";

/**
 * True for `helm_`-prefixed values that look like credentials rather than identifiers. Helm tool names,
 * settings keys and tags are lowercase snake_case words (`helm_thread_send`, `helm_hub_info`,
 * `helm_point_context`); tokens carry random material: uppercase letters (base64 / base64url), a long
 * segment mixing letters and digits or made of digits (hex, ULIDs), or one very long segment.
 */
export function isHelmSecret(value: string): boolean {
  if (!value.startsWith("helm_")) return false;
  const body = value.slice(5);
  return body.length >= 6 && looksRandom(body);
}

export function looksRandom(body: string): boolean {
  if (/[A-Z]/.test(body)) return true;
  return body.split(/[_-]/).some((seg) =>
    seg.length >= 24 || (seg.length >= 6 && /\d/.test(seg) && /[a-z]/.test(seg)) || (seg.length >= 8 && /^\d+$/.test(seg)));
}

/** An ordinary word of a sentence, such as "follow" or "expired". Keys have digits, signs or capitals inside. */
const PLAIN_WORD = /^[A-Za-z]?[a-z]{0,19}(?:['\u2019-][a-z]{1,12})?[.!?:]?$/;

/**
 * What follows `Basic` or `Bearer`: a credential, or the next word of a sentence ("Basic information",
 * "Basic JavaScript", "Bearer bonds")? A Basic one is readable text in base64, which words are not.
 */
function looksCredential(scheme: string, value: string): boolean {
  if (value.length >= 24) return true;
  if (/^bearer$/i.test(scheme)) return value.length >= 10 || !PLAIN_WORD.test(value);
  if (value.endsWith("=")) return true;
  if (PLAIN_WORD.test(value) || !/^[A-Za-z0-9+/]{6,}$/.test(value)) return false;
  return /^[\x20-\x7e]+$/.test(atob(value.slice(0, value.length - (value.length % 4 === 1 ? 1 : 0))));
}

/**
 * `name: value` without quotes: in "Error with token: expired" or "Forgot password: follow the link" the
 * value is a word. A plain word alone behind a password stays hidden, since people do choose those.
 */
function hideAssigned(match: string, name: string, offset: number, whole: string): string {
  const value = match.slice(name.length);
  const sentence = /[:=][ \t]+$/.test(name) && PLAIN_WORD.test(value);
  if (sentence && (!/passw(?:or)?d["']?[ \t]*[:=][ \t]+$/i.test(name) || /^[ \t]+[A-Za-z]/.test(whole.slice(offset + match.length)))) return match;
  return `${name}${REDACTED}`;
}

const PEM_BEGIN = "-----BEGIN ";
const PEM_END = "-----END ";
const PEM_SUFFIX = "PRIVATE KEY-----";
const TRUNCATED_PEM_HEADER_RE = /-----BEGIN [A-Z ]{0,40}PRIVATE(?: KEY)?-*$/;

/**
 * Linear-time PEM private key redactor (avoids O(N^2) backtracking on repeated unclosed headers).
 * An unfinished PEM private key (header without closing `-----END ... PRIVATE KEY-----`, e.g. after
 * truncation) counts as a secret and is redacted through the end of the text.
 */
export function redactPemPrivateKeys(text: string): string {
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
    if (TRUNCATED_PEM_HEADER_RE.test(text.slice(start))) {
      return out + text.slice(pos, start) + "[redacted private key]";
    }
    out += text.slice(pos, start + PEM_BEGIN.length);
    pos = start + PEM_BEGIN.length;
  }
  return pos === 0 ? text : out + text.slice(pos);
}

type SecretRule = [RegExp, string | ((match: string, ...groups: string[]) => string), string?];

/**
 * Single canonical mid-string secret pattern table used by every redaction function.
 */
const CANONICAL_SECRET_RULES: readonly SecretRule[] = [
  // Authorization & Cookie headers
  [/\b(Bearer|Basic)[ \t]{1,16}([A-Za-z0-9._~+/=-]{6,})/gi, (m, scheme: string, value: string) => (looksCredential(scheme, value) ? `${scheme} ${REDACTED}` : m)],
  [/\b(set-cookie|cookie)[ \t]{0,16}:[ \t]{0,16}[^\r\n]+/gi, (_m, name: string) => `${name}: ${REDACTED}`],

  // JWT tokens (header.payload.signature)
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, REDACTED, "eyJ"],

  // Helm's own tokens: phone (`hp_`), mesh (`hmt_`), Hub keys (`hk_`, `hka_`, `hhk_`), pod/owner (`helm_`)
  [/\b(hp_|hmt_|hhk_|hk[a-z]?_)[A-Za-z0-9_-]{6,}/g, (m, prefix: string) => {
    if (prefix === "hk_" || prefix === "hka_") return looksRandom(m.slice(prefix.length)) ? REDACTED : m;
    return REDACTED;
  }, "_"],
  [/\bhelm_[A-Za-z0-9_-]{6,}/g, (m) => (isHelmSecret(m) ? REDACTED : m), "helm_"],

  // Provider / platform API keys
  [/\bsk-(?:ant-|proj-|live-|test-|svcacct-|or-v1-)?[A-Za-z0-9_-]{8,}/g, `sk-${REDACTED}`, "sk-"],
  [/\bpk_(?:live_|test_)?[A-Za-z0-9_-]{8,}/g, REDACTED, "pk_"],
  [/\b(?:(?:sk|rk)_(?:live|test)_|whsec_)[A-Za-z0-9+/=]{8,}/g, REDACTED, "_"],
  [/\bglpat-[A-Za-z0-9_-]{8,}/g, REDACTED, "glpat-"],
  [/\bgithub_pat_[A-Za-z0-9_]{8,}/g, REDACTED, "github_pat_"],
  [/\b(?:ghp|gho|ghu|ghs|ghr|gsk|xoxb|xoxp|xoxd|xoxa|xoxr|xapp|pat|npm|pypi)_[A-Za-z0-9_-]{8,}/g, (m) => {
    // `npm_config_registry`, `pat_answers`, `gsk_settings` are names.
    if (/^(?:gsk|npm|pypi|pat)_/.test(m)) return looksRandom(m.slice(m.indexOf("_") + 1)) ? REDACTED : m;
    return REDACTED;
  }, "_"],
  [/\bxoxd-[A-Za-z0-9%+/=_-]+/g, REDACTED, "xoxd-"],
  [/\b(?:xox[a-z]|xapp)-[A-Za-z0-9%+/=_-]{6,}/g, REDACTED, "x"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{12,}/g, REDACTED, "AIza"],

  // Quoted JSON/YAML assignments (also redacts when truncated before closing quote)
  [
    /(?<![A-Za-z0-9_-])(["']?)([A-Za-z0-9_-]{0,64}(?:password|passwd|secret|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key)[A-Za-z0-9_-]{0,64})\1([ \t]{0,16}[:=][ \t]{0,16})(["'])(?!\[redacted)[^"'\r\n]{1,4096}(\4|$)/gi,
    (_m, q: string, key: string, sep: string, vq: string, close: string) => `${q}${key}${q}${sep}${vq}${REDACTED}${close}`,
  ],

  // Unquoted inline credential assignments (`password: SECRET`, `api_key=SECRET`, `token: SECRET`)
  [
    /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{0,48}(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret|password|passwd|token|authorization|signature)["']?[ \t]{0,8}[:=][ \t]{0,8}["']?(?:(?:Bearer|Basic)[ \t]{1,16})?)(?!\[redacted|(?:Bearer|Basic)\b)[^\s"',}&;)\r\n]{6,}/gi,
    hideAssigned as never,
  ],
];

/**
 * Unfinished secrets cut right at the end of a truncated string (e.g. a 6,000-char preview)
 * still count as secrets: redact them even when the suffix or closing delimiter was cut off.
 */
const TRUNCATED_SECRET_TAIL_RULES: readonly SecretRule[] = [
  // Truncated URL credentials cut BEFORE or RIGHT AT `@` (e.g. `https://alice:SUPERSECRET_PA` or `https://alice:SECRET@`; preserves port numbers like `:4242`)
  [/\b([a-z][a-z0-9+.-]{1,20}:\/\/[^\s"'<>`/?#@:[]{1,64}):(?!\d{1,5}$)[^\s"'<>`/?#@]+@?$/i, `$1:${REDACTED}`, "://"],
  // Truncated Authorization headers
  [/\b(Bearer|Basic)[ \t]{1,16}(?!\[redacted)([A-Za-z0-9._~+/=-]+)$/i, (m, scheme: string, value: string) => (looksCredential(scheme, value) ? `${scheme} ${REDACTED}` : m)],
  // Truncated JWT (cut mid-header, mid-payload, or before signature)
  [/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_.-]*$/, REDACTED, "eyJ"],
  [/\beyJ[A-Za-z0-9_-]{12,}$/, REDACTED, "eyJ"],
  // Truncated Helm tokens at end of string
  [/\b(?:hp_|hmt_|hhk_)[A-Za-z0-9_-]{3,}$/, REDACTED, "_"],
  [/\bhk[a-z]?_[A-Za-z0-9_-]{3,}$/, (m) => (looksRandom(m.slice(m.indexOf("_") + 1)) ? REDACTED : m), "hk"],
  [/\bhelm_[A-Za-z0-9_-]{4,}$/, (m) => (looksRandom(m.slice(5)) ? REDACTED : m), "helm_"],
  // Truncated provider / platform / AWS keys at end of string
  [/\bsk-(?:ant-|proj-|live-|test-|svcacct-|or-v1-)?[A-Za-z0-9_-]{3,}$/, `sk-${REDACTED}`, "sk-"],
  [/\bpk_(?:live_|test_)?[A-Za-z0-9_-]{3,}$/, REDACTED, "pk_"],
  [/\b(?:(?:sk|rk)_(?:live|test)_|whsec_)[A-Za-z0-9+/=]{3,}$/, REDACTED, "_"],
  [/\bglpat-[A-Za-z0-9_-]{3,}$/, REDACTED, "glpat-"],
  [/\bgithub_pat_[A-Za-z0-9_]{3,}$/, REDACTED, "github_pat_"],
  [/\b(?:ghp|gho|ghu|ghs|ghr|xoxb|xoxp|xoxd|xoxa|xoxr|xapp)_[A-Za-z0-9_-]{3,}$/, REDACTED, "_"],
  [/\b(?:gsk|pat|npm|pypi)_[A-Za-z0-9_-]{3,}$/, (m) => (looksRandom(m.slice(m.indexOf("_") + 1)) ? REDACTED : m), "_"],
  [/\b(?:xox[a-z]|xapp)-[A-Za-z0-9%+/=_-]{3,}$/, REDACTED, "x"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{4,}$/, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{4,}$/, REDACTED, "AIza"],
  // Truncated inline secret assignment at end of string (short value or unclosed quote)
  [
    /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{0,48}(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret|password|passwd|token|authorization|signature)["']?[ \t]{0,8}[:=][ \t]{0,8}["']?(?:(?:Bearer|Basic)[ \t]{1,16})?)(?!\[redacted|(?:Bearer|Basic)\b)[^\s"',}&;)\r\n]+$/i,
    hideAssigned as never,
  ],
];

function runRules(text: string, rules: readonly SecretRule[]): string {
  let out = text;
  for (const [pattern, replacement, hint] of rules) {
    if (hint && !out.includes(hint)) continue;
    out = typeof replacement === "string"
      ? out.replace(pattern, replacement)
      : out.replace(pattern, replacement as (substring: string, ...args: unknown[]) => string);
  }
  return out;
}

/** Runs the single canonical secret table (PEM keys, mid-string secrets, and truncated-at-end secrets). */
export function applyCanonicalSecretRules(text: string): string {
  if (!text) return text;
  const afterPem = redactPemPrivateKeys(text);
  const afterMain = runRules(afterPem, CANONICAL_SECRET_RULES);
  return runRules(afterMain, TRUNCATED_SECRET_TAIL_RULES);
}
