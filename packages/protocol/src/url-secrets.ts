/**
 * Single canonical URL secret inspection & cleaning module shared across
 * apps, Company Setup, MCP export, error details, and logs.
 *
 * Policy:
 * - User info (`user:pass@`) is NEVER allowed in an address.
 * - Fragments (`#...`) are NEVER allowed in a tool/connection address.
 * - Query parameters are allowed ONLY for a short explicit allowlist of harmless
 *   names (and never when a value itself looks like a secret/token).
 * - Pure TypeScript with zero `node:` imports.
 */

export const HARMLESS_URL_QUERY_PARAMS: ReadonlySet<string> = new Set([
  "v",
  "version",
  "api_version",
  "api-version",
  "format",
  "lang",
  "locale",
  "region",
  "env",
  "mode",
  "type",
  "view",
  "tab",
  "page",
  "limit",
  "offset",
  "sort",
  "order",
  "filter",
  "q",
  "query",
  "search",
  "id",
  "workspace",
  "project",
  "org",
  "team",
  "channel",
  "branch",
  "ref",
  "path",
  "scope",
  "scopes",
  "read_only",
  "readonly",
]);

const URL_CREDENTIAL_VALUE_PATTERNS: readonly RegExp[] = [
  /\b(?:sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{8,}|pk_live_[A-Za-z0-9]{10,}|rk_live_[A-Za-z0-9]{10,})\b/,
  /\bhka?_[A-Za-z0-9_-]{8,}\b/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b|\bgithub_pat_[A-Za-z0-9_]{16,}\b/,
  /\b(?:xox[baprs]|xapp)-[A-Za-z0-9-]{8,}\b/,
  /\bglpat-[A-Za-z0-9_-]{10,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{6,})?\b/,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}\b/i,
];

function looksLikeCredentialValue(value: string): boolean {
  return URL_CREDENTIAL_VALUE_PATTERNS.some((re) => re.test(value));
}

export interface CleanAddressResult {
  cleanedUrl: string;
  hadSecrets: boolean;
  reasons: string[];
  /** True when credentials were embedded inside the host/path itself so the URL cannot be safely kept. */
  uncleanable: boolean;
}

/**
 * Inspect and clean a single HTTP(S) address: strips user info (`user:pass@`),
 * fragments (`#...`), and every query parameter outside `HARMLESS_URL_QUERY_PARAMS`
 * (or whose value looks like a token/secret).
 */
export function cleanAddressSecrets(rawUrl: string): CleanAddressResult {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { cleanedUrl: rawUrl, hadSecrets: false, reasons: [], uncleanable: false };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { cleanedUrl: rawUrl, hadSecrets: false, reasons: [], uncleanable: false };
  }

  const reasons: string[] = [];
  let uncleanable = false;

  if (parsed.username || parsed.password) {
    parsed.username = "";
    parsed.password = "";
    reasons.push("sign-in credentials in the address");
  }

  for (const key of [...parsed.searchParams.keys()]) {
    const val = parsed.searchParams.get(key) ?? "";
    const lower = key.trim().toLowerCase();
    if (!HARMLESS_URL_QUERY_PARAMS.has(lower) || looksLikeCredentialValue(val)) {
      parsed.searchParams.delete(key);
      reasons.push(`query parameter "${key}"`);
    }
  }

  if (parsed.hash) {
    parsed.hash = "";
    reasons.push("a fragment (#...)");
  }

  if (looksLikeCredentialValue(parsed.host) || looksLikeCredentialValue(parsed.pathname)) {
    reasons.push("an embedded key in the address path");
    uncleanable = true;
  }

  const hadSecrets = reasons.length > 0;
  return {
    cleanedUrl: hadSecrets ? parsed.toString() : rawUrl,
    hadSecrets,
    reasons,
    uncleanable,
  };
}

/**
 * Return a plain-English refusal message (telling the person to sign in on their
 * own computer instead) when `rawUrl` contains user info, fragments, or disallowed
 * query parameters. Returns `null` when the address is clean.
 */
export function refuseAddressSecrets(rawUrl: string, label: string): string | null {
  const res = cleanAddressSecrets(rawUrl);
  if (!res.hadSecrets) return null;
  return `Remove ${res.reasons.join(", ")} from ${label} — sign in on your own computer instead.`;
}

const URL_IN_TEXT_RE = /https?:\/\/[^\s"'<>)\]}]+/gi;

/**
 * Find every HTTP(S) address in arbitrary text and return plain-English refusal
 * messages for any address containing userinfo, fragments, or disallowed query parameters.
 */
export function findAddressSecretsInText(text: string, label: string): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(URL_IN_TEXT_RE)) {
    const candidate = match[0].replace(/[.,;:!?]+$/, "");
    const err = refuseAddressSecrets(candidate, label);
    if (err && !seen.has(err)) {
      seen.add(err);
      errors.push(err);
    }
  }
  return errors;
}

/**
 * Clean every HTTP(S) address inside arbitrary text (error details, logs) using
 * the exact same rules as apps and setup.
 */
export function cleanAddressesInText(text: string): string {
  return text.replace(URL_IN_TEXT_RE, (match) => {
    const trailing = /[.,;:!?]+$/.exec(match)?.[0] ?? "";
    const core = trailing ? match.slice(0, -trailing.length) : match;
    const res = cleanAddressSecrets(core);
    if (!res.hadSecrets) return match;
    if (res.uncleanable) return `[redacted-url]${trailing}`;
    return `${res.cleanedUrl}${trailing}`;
  });
}
