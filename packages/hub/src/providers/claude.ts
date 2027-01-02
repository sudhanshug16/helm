import { assertMetered } from "./paths";
import {
  asFiniteNumber,
  clampPercent,
  cloneSanitizedHeaders,
  computePkceChallenge,
  decodeBodyToText,
  defaultFetch,
  expiresAtFromSeconds,
  generatePkcePair,
  generateState,
  isRecord,
  normalizeBodyBytes,
  parseCallbackInput,
  parseIsoOrEpochTimestamp,
  ProviderHttpError,
  readResponseErrorText,
  validateOAuthState,
  type BodyInput,
  type CallbackInput,
  type FetchLike,
  type HeadersInput,
  type OAuthAccountTokens,
  type OAuthStartSpec,
  type QuotaSnapshot,
  type QuotaWindow,
  type UpstreamForwardPlan,
} from "./types";

export const CLAUDE_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
export const CLAUDE_AUTHORIZE_URL = "https://claude.ai/oauth/authorize";
export const CLAUDE_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
export const CLAUDE_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const CLAUDE_API_BASE_URL = "https://api.anthropic.com";
export const CLAUDE_REDIRECT_URI = "http://localhost:54545/callback";
export const CLAUDE_CALLBACK_PORT = 54545;
export const CLAUDE_CALLBACK_PATH = "/callback";

export const CLAUDE_AUTHORIZE_SCOPE =
  "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";
export const CLAUDE_REFRESH_SCOPE =
  "user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";

export const CLAUDE_TOKEN_USER_AGENT = "axios/1.15.2";
export const CLAUDE_DEFAULT_USER_AGENT = "claude-cli/2.1.354 (external, cli)";
export const CLAUDE_USAGE_USER_AGENT = "claude-code/2.1.354";
export const CLAUDE_ANTHROPIC_VERSION = "2023-06-01";

const CLAUDE_OAUTH_BETA = "oauth-2025-04-20";
export const CLAUDE_REQUIRED_BETAS = [CLAUDE_OAUTH_BETA, "claude-code-20250219"] as const;
export const CLAUDE_BASELINE_BETAS = [
  "claude-code-20250219",
  "oauth-2025-04-20",
  "interleaved-thinking-2025-05-14",
  "context-management-2025-06-27",
  "prompt-caching-scope-2026-01-05",
  "extended-cache-ttl-2025-04-11",
] as const;

export const CLAUDE_CODE_SYSTEM_PROMPT = "You are Claude Code, Anthropic's official CLI for Claude.";

export interface StartClaudeOAuthOptions {
  redirectUri?: string;
  state?: string;
  codeVerifier?: string;
}

export interface ExchangeClaudeOAuthOptions {
  /** Override advisory `/api/oauth/profile` fetch (default: fetch when email or planType missing). */
  fetchProfile?: boolean;
  nowMs?: number;
}

export interface ClaudeProfileInfo {
  email?: string;
  accountUuid?: string;
  organizationUuid?: string;
  organizationName?: string;
  organizationType?: string;
  rateLimitTier?: string;
}

export interface ClaudeForwardRequestParams {
  path: string;
  search?: string;
  method: string;
  incomingHeaders?: HeadersInput;
  bodyBytes?: BodyInput;
  accessToken: string;
  sessionId?: string;
  baseUrl?: string;
}

/** Start a Claude OAuth PKCE S256 login flow (96-byte verifier, 32-byte state). */
export function startClaudeOAuth(opts: StartClaudeOAuthOptions = {}): OAuthStartSpec {
  const redirectUri = opts.redirectUri ?? CLAUDE_REDIRECT_URI;
  const pkce = opts.codeVerifier
    ? { codeVerifier: opts.codeVerifier, codeChallenge: computePkceChallenge(opts.codeVerifier) }
    : generatePkcePair(96);
  const state = opts.state ?? generateState(32);

  const url = new URL(CLAUDE_AUTHORIZE_URL);
  url.searchParams.set("code", "true");
  url.searchParams.set("client_id", CLAUDE_CLIENT_ID);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", CLAUDE_AUTHORIZE_SCOPE);
  url.searchParams.set("code_challenge", pkce.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);

  const parsedRedirect = new URL(redirectUri);
  const callbackPort = parsedRedirect.port ? Number(parsedRedirect.port) : CLAUDE_CALLBACK_PORT;
  const callbackPath = parsedRedirect.pathname || CLAUDE_CALLBACK_PATH;

  return {
    authorizeUrl: url.toString(),
    redirectUri,
    callbackPort,
    callbackPath,
    state,
    codeVerifier: pkce.codeVerifier,
    providerType: "claude",
  };
}

/** Advisory post-login profile lookup (`GET /api/oauth/profile`). */
export async function fetchClaudeProfile(
  accessToken: string,
  fetchFn: FetchLike = defaultFetch,
): Promise<ClaudeProfileInfo | null> {
  const req = new Request(CLAUDE_PROFILE_URL, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "anthropic-beta": "oauth-2025-04-20",
      "User-Agent": CLAUDE_USAGE_USER_AGENT,
      Accept: "application/json",
    },
  });
  const res = await fetchFn(req);
  if (!res.ok) return null;
  const data = (await res.json().catch(() => null)) as unknown;
  if (!isRecord(data)) return null;
  const account = isRecord(data.account) ? data.account : undefined;
  const org = isRecord(data.organization) ? data.organization : undefined;
  return {
    email:
      (typeof account?.email === "string" && account.email) ||
      (typeof account?.email_address === "string" && account.email_address) ||
      undefined,
    accountUuid: typeof account?.uuid === "string" ? account.uuid : undefined,
    organizationUuid: typeof org?.uuid === "string" ? org.uuid : undefined,
    organizationName: typeof org?.name === "string" ? org.name : undefined,
    organizationType: typeof org?.organization_type === "string" ? org.organization_type : undefined,
    rateLimitTier: typeof org?.rate_limit_tier === "string" ? org.rate_limit_tier : undefined,
  };
}

function parseClaudeTokenPayload(data: Record<string, unknown>, nowMs: number, fallbackRefreshToken?: string): OAuthAccountTokens {
  const accessToken = typeof data.access_token === "string" ? data.access_token.trim() : "";
  if (!accessToken) {
    throw new Error("Claude OAuth token response missing access_token");
  }
  const refreshToken =
    (typeof data.refresh_token === "string" && data.refresh_token.trim()) || fallbackRefreshToken || undefined;
  const account = isRecord(data.account) ? data.account : undefined;
  const org = isRecord(data.organization) ? data.organization : undefined;

  const email =
    (typeof account?.email_address === "string" && account.email_address) ||
    (typeof account?.email === "string" && account.email) ||
    undefined;
  const accountId = typeof account?.uuid === "string" ? account.uuid : undefined;
  const rateLimitTier = typeof org?.rate_limit_tier === "string" ? org.rate_limit_tier : undefined;
  const organizationType = typeof org?.organization_type === "string" ? org.organization_type : undefined;
  const planType = rateLimitTier ?? organizationType;

  const metadata: Record<string, unknown> = {};
  if (typeof data.token_type === "string") metadata.tokenType = data.token_type;
  if (typeof org?.uuid === "string") metadata.organizationUuid = org.uuid;
  if (typeof org?.name === "string") metadata.organizationName = org.name;
  if (organizationType) metadata.organizationType = organizationType;
  if (rateLimitTier) metadata.rateLimitTier = rateLimitTier;

  return {
    accessToken,
    refreshToken,
    expiresAt: expiresAtFromSeconds(data.expires_in, nowMs),
    email,
    accountId,
    planType,
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
  };
}

/**
 * Exchange a Claude OAuth authorization callback (`code#state`, redirect URL, or `{ code, state }`)
 * for access + rotating refresh tokens via `POST https://platform.claude.com/v1/oauth/token` (JSON).
 */
export async function exchangeClaudeOAuth(
  codeOrCallback: CallbackInput,
  session: Pick<OAuthStartSpec, "codeVerifier" | "state" | "redirectUri">,
  fetchFn: FetchLike = defaultFetch,
  opts: ExchangeClaudeOAuthOptions = {},
): Promise<OAuthAccountTokens> {
  const parsed = parseCallbackInput(codeOrCallback);
  validateOAuthState(parsed, session.state);
  const state = parsed.state ?? session.state;

  // Preserve exact JSON field order expected by Anthropic's OAuth token endpoint.
  const body = JSON.stringify({
    grant_type: "authorization_code",
    code: parsed.code,
    redirect_uri: session.redirectUri || CLAUDE_REDIRECT_URI,
    client_id: CLAUDE_CLIENT_ID,
    code_verifier: session.codeVerifier,
    state,
  });

  const req = new Request(CLAUDE_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/plain, */*",
      "User-Agent": CLAUDE_TOKEN_USER_AGENT,
    },
    body,
  });

  const res = await fetchFn(req);
  if (!res.ok) {
    const errBody = await readResponseErrorText(res);
    throw new ProviderHttpError("claude", res.status, `Claude OAuth token exchange failed (HTTP ${res.status}): ${errBody}`, errBody);
  }
  const raw = (await res.json()) as unknown;
  if (!isRecord(raw)) throw new Error("Claude OAuth token exchange returned non-object JSON");

  const tokens = parseClaudeTokenPayload(raw, opts.nowMs ?? Date.now());

  const shouldFetchProfile =
    opts.fetchProfile === true || (opts.fetchProfile !== false && (!tokens.email || !tokens.planType));
  if (shouldFetchProfile) {
    try {
      const profile = await fetchClaudeProfile(tokens.accessToken, fetchFn);
      if (profile) {
        tokens.email = tokens.email ?? profile.email;
        tokens.accountId = tokens.accountId ?? profile.accountUuid;
        tokens.planType = tokens.planType ?? profile.rateLimitTier ?? profile.organizationType;
        const meta: Record<string, unknown> = { ...(tokens.metadata ?? {}) };
        if (profile.organizationUuid && !meta.organizationUuid) meta.organizationUuid = profile.organizationUuid;
        if (profile.organizationName && !meta.organizationName) meta.organizationName = profile.organizationName;
        if (profile.organizationType && !meta.organizationType) meta.organizationType = profile.organizationType;
        if (profile.rateLimitTier && !meta.rateLimitTier) meta.rateLimitTier = profile.rateLimitTier;
        if (Object.keys(meta).length > 0) tokens.metadata = meta;
      }
    } catch {
      // Advisory only: never fail login if /api/oauth/profile is unreachable or rejected.
    }
  }

  return tokens;
}

/**
 * Refresh a Claude OAuth token via JSON POST.
 * Refresh tokens are single-use / rotating: callers MUST serialize per-account calls
 * with `SingleflightRefreshLock` and persist the returned `refreshToken` immediately.
 */
export async function refreshClaudeToken(
  refreshToken: string,
  fetchFn: FetchLike = defaultFetch,
  nowMs = Date.now(),
): Promise<OAuthAccountTokens> {
  const body = JSON.stringify({
    client_id: CLAUDE_CLIENT_ID,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    scope: CLAUDE_REFRESH_SCOPE,
  });

  const req = new Request(CLAUDE_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/plain, */*",
      "User-Agent": CLAUDE_TOKEN_USER_AGENT,
    },
    body,
  });

  const res = await fetchFn(req);
  if (!res.ok) {
    const errBody = await readResponseErrorText(res);
    throw new ProviderHttpError("claude", res.status, `Claude OAuth token refresh failed (HTTP ${res.status}): ${errBody}`, errBody);
  }
  const raw = (await res.json()) as unknown;
  if (!isRecord(raw)) throw new Error("Claude OAuth refresh returned non-object JSON");
  return parseClaudeTokenPayload(raw, nowMs, refreshToken);
}

function isNativeClaudeCodeUserAgent(ua: string | null): boolean {
  return !!ua && /^claude-(?:cli|code)\//i.test(ua.trim());
}

function mergeBetas(incoming: string | null, isNativeCC: boolean): string {
  const incomingList = (incoming ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const ordered: string[] = [];
  const seen = new Set<string>();
  const add = (beta: string) => {
    if (beta && !seen.has(beta)) {
      seen.add(beta);
      ordered.push(beta);
    }
  };

  if (isNativeCC && incomingList.length > 0) {
    for (const b of incomingList) add(b);
    for (const b of CLAUDE_REQUIRED_BETAS) add(b);
  } else {
    for (const b of CLAUDE_BASELINE_BETAS) add(b);
    for (const b of incomingList) add(b);
  }

  return ordered.join(",");
}

function hasClaudeCodeSystemPrompt(system: unknown): boolean {
  if (typeof system === "string") {
    return system.includes("You are Claude Code");
  }
  if (Array.isArray(system)) {
    return system.some((block) => isRecord(block) && typeof block.text === "string" && block.text.includes("You are Claude Code"));
  }
  return false;
}

function injectClaudeCodeSystemBlock(bodyText: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return bodyText;
  }
  if (!isRecord(parsed)) return bodyText;
  if (hasClaudeCodeSystemPrompt(parsed.system)) return bodyText;

  const ccBlock = { type: "text", text: CLAUDE_CODE_SYSTEM_PROMPT };
  let nextSystem: unknown[];
  if (parsed.system === undefined || parsed.system === null) {
    nextSystem = [ccBlock];
  } else if (typeof parsed.system === "string") {
    nextSystem = parsed.system.length > 0 ? [ccBlock, { type: "text", text: parsed.system }] : [ccBlock];
  } else if (Array.isArray(parsed.system)) {
    nextSystem = [ccBlock, ...parsed.system];
  } else {
    return bodyText;
  }

  return JSON.stringify({ ...parsed, system: nextSystem });
}

/** `/messages` and `/models` are served with and without `/v1`. Throws for anything a shared account may not be asked. */
function claudeApiPath(path: string, method: string): string {
  const absolute = (path.startsWith("/") ? path : `/${path}`).replace(/\/+$/, "");
  const full = /^\/(messages|models)(\/|$)/.test(absolute) ? `/v1${absolute}` : absolute;
  assertMetered("anthropic", method, full);
  return full;
}

const OUT_OF_CREDIT_ERROR_CODES = new Set([
  "insufficient_quota",
  "billing_hard_limit_reached",
  "billing_not_active",
  "credit_balance_too_low",
  "out_of_credit",
  "payment_required",
]);

/**
 * True when a vendor's structured billing status/type/code says an API-key account is out of credit:
 * HTTP 402, or a non-400 JSON error whose structured `type`/`code` is a known billing/quota code.
 * Never inspects free-text `message` (which may echo caller input) and never triggers on HTTP 400.
 */
export function isOutOfCreditError(status: number, text: string): boolean {
  if (status === 402) return true;
  if (status === 400) return false;
  if (!text || !text.trim()) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (!isRecord(parsed)) return false;
  const errObj = isRecord(parsed.error) ? parsed.error : undefined;
  const candidates = [parsed.type, parsed.code, errObj?.type, errObj?.code];
  return candidates.some((v) => typeof v === "string" && OUT_OF_CREDIT_ERROR_CODES.has(v.trim().toLowerCase()));
}

/** Anthropic refused a thinking block signature from another account/org after a conversation moved. */
export const isForeignThinkingError = (text: string): boolean =>
  /invalid.*signature.*thinking|signature.*in.*thinking.*block|thinking.*block.*signature|redacted_thinking.*(?:invalid|verif|corrupt)|invalid.*redacted_thinking/i.test(
    text,
  );

/** Remove `thinking` / `redacted_thinking` content blocks from assistant messages so a moved chat can continue on another account. */
export function withoutThinkingBlocks(body: Uint8Array): Uint8Array | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.messages)) return null;
  let changed = false;
  const messages = parsed.messages.map((msg) => {
    if (!isRecord(msg) || !Array.isArray(msg.content)) return msg;
    const filtered = msg.content.filter((block) => {
      if (isRecord(block) && (block.type === "thinking" || block.type === "redacted_thinking")) {
        changed = true;
        return false;
      }
      return true;
    });
    if (filtered.length === msg.content.length) return msg;
    return { ...msg, content: filtered.length > 0 ? filtered : [{ type: "text", text: "" }] };
  });
  return changed ? new TextEncoder().encode(JSON.stringify({ ...parsed, messages })) : null;
}

/**
 * The same request paid with an Anthropic API key. The caller's headers and body go through as they are, apart from
 * the beta that turns on subscription sign-in: nothing of what a subscription needs is added.
 */
export function buildClaudeApiKeyRequest(params: Omit<ClaudeForwardRequestParams, "accessToken" | "sessionId"> & { apiKey: string }): UpstreamForwardPlan {
  const path = claudeApiPath(params.path, params.method);
  const headers = cloneSanitizedHeaders(params.incomingHeaders);
  headers.set("x-api-key", params.apiKey);
  if (!headers.has("anthropic-version")) headers.set("anthropic-version", CLAUDE_ANTHROPIC_VERSION);
  const betas = (headers.get("anthropic-beta") ?? "").split(",").map((b) => b.trim()).filter((b) => b && b !== CLAUDE_OAUTH_BETA);
  if (betas.length) headers.set("anthropic-beta", betas.join(","));
  else headers.delete("anthropic-beta");
  const method = params.method.toUpperCase();
  return {
    url: `${(params.baseUrl ?? CLAUDE_API_BASE_URL).replace(/\/+$/, "")}${path}${params.search ? `?${params.search.replace(/^\?/, "")}` : ""}`,
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? null : normalizeBodyBytes(params.bodyBytes),
  };
}

/**
 * Build an upstream Anthropic Messages API request using a Claude OAuth Bearer token.
 * Native Claude Code clients pass their headers/body intact; non-CC callers receive
 * baseline Claude Code betas, CLI headers, and the minimal Claude Code system block.
 */
export function buildClaudeForwardRequest(params: ClaudeForwardRequestParams): UpstreamForwardPlan {
  const base = (params.baseUrl ?? CLAUDE_API_BASE_URL).replace(/\/+$/, "");
  const normalizedPath = claudeApiPath(params.path, params.method);

  const isMessagesEndpoint =
    normalizedPath === "/v1/messages" || normalizedPath === "/v1/messages/count_tokens";

  const query = new URLSearchParams(params.search?.startsWith("?") ? params.search.slice(1) : params.search ?? "");
  if (isMessagesEndpoint) {
    query.set("beta", "true");
  }
  const qs = query.toString();
  const url = `${base}${normalizedPath}${qs ? `?${qs}` : ""}`;

  const rawIncoming = new Headers(params.incomingHeaders);
  const incomingUa = rawIncoming.get("user-agent");
  const isNativeCC = isNativeClaudeCodeUserAgent(incomingUa);

  const headers = cloneSanitizedHeaders(params.incomingHeaders);
  headers.delete("x-api-key");
  headers.set("authorization", `Bearer ${params.accessToken}`);
  if (!headers.has("anthropic-version")) {
    headers.set("anthropic-version", CLAUDE_ANTHROPIC_VERSION);
  }
  headers.set("anthropic-beta", mergeBetas(rawIncoming.get("anthropic-beta"), isNativeCC));
  headers.set("user-agent", isNativeCC && incomingUa ? incomingUa : CLAUDE_DEFAULT_USER_AGENT);
  if (!headers.has("x-app")) headers.set("x-app", "cli");
  headers.set("anthropic-dangerous-direct-browser-access", "true");
  if (!headers.has("x-stainless-lang")) headers.set("x-stainless-lang", "js");
  if (!headers.has("x-stainless-runtime")) headers.set("x-stainless-runtime", "node");
  if (!headers.has("x-stainless-retry-count")) headers.set("x-stainless-retry-count", "0");
  if (!headers.has("x-stainless-timeout")) headers.set("x-stainless-timeout", "600");
  if (!headers.has("x-claude-code-session-id")) {
    headers.set("x-claude-code-session-id", params.sessionId ?? crypto.randomUUID());
  }

  const method = params.method.toUpperCase();
  let body: Uint8Array | string | null = null;
  if (method !== "GET" && method !== "HEAD") {
    if (!isNativeCC && normalizedPath === "/v1/messages") {
      const text = decodeBodyToText(params.bodyBytes);
      if (text !== null) {
        body = injectClaudeCodeSystemBlock(text);
        if (!headers.has("content-type")) headers.set("content-type", "application/json");
      }
    } else {
      body = normalizeBodyBytes(params.bodyBytes);
    }
  }

  return { url, method, headers, body };
}

const CLAUDE_WINDOW_META: Record<string, { name: string; label: string; windowSeconds?: number }> = {
  "5h": { name: "5h", label: "5-hour", windowSeconds: 5 * 3600 },
  five_hour: { name: "5h", label: "5-hour", windowSeconds: 5 * 3600 },
  "7d": { name: "7d", label: "7-day", windowSeconds: 7 * 86400 },
  seven_day: { name: "7d", label: "7-day", windowSeconds: 7 * 86400 },
  seven_day_opus: { name: "7d_opus", label: "7-day (Opus)", windowSeconds: 7 * 86400 },
  "7d_opus": { name: "7d_opus", label: "7-day (Opus)", windowSeconds: 7 * 86400 },
  seven_day_sonnet: { name: "7d_sonnet", label: "7-day (Sonnet)", windowSeconds: 7 * 86400 },
  "7d_sonnet": { name: "7d_sonnet", label: "7-day (Sonnet)", windowSeconds: 7 * 86400 },
};

/**
 * Parse passive Anthropic `anthropic-ratelimit-unified-*` response headers into a `QuotaSnapshot`.
 * Returns `null` when no unified rate-limit headers are present.
 */
export function parseClaudeRateLimitHeaders(headers: Headers, now = new Date()): QuotaSnapshot | null {
  const prefix = "anthropic-ratelimit-unified-";
  let foundAny = false;
  let overallStatus: string | undefined;
  let fallbackResetAt: string | undefined;

  const bucketData = new Map<string, { status?: string; utilization?: number; resetAt?: string }>();

  headers.forEach((rawValue, rawKey) => {
    const key = rawKey.toLowerCase();
    if (!key.startsWith(prefix)) return;
    foundAny = true;
    const suffix = key.slice(prefix.length);
    const value = rawValue.trim();

    if (suffix === "status") {
      overallStatus = value || undefined;
      return;
    }
    if (suffix === "reset") {
      fallbackResetAt = parseIsoOrEpochTimestamp(value);
      return;
    }

    const match = /^([a-z0-9_-]+)-(status|utilization|reset)$/.exec(suffix);
    if (!match) return;
    const bucketKey = match[1]!;
    const field = match[2]!;
    const entry = bucketData.get(bucketKey) ?? {};

    if (field === "status") {
      entry.status = value || undefined;
    } else if (field === "utilization") {
      const n = asFiniteNumber(value);
      if (n !== undefined) {
        // Anthropic unified headers report utilization as 0.0–1.0 fraction.
        entry.utilization = clampPercent(n <= 1 ? n * 100 : n);
      }
    } else if (field === "reset") {
      entry.resetAt = parseIsoOrEpochTimestamp(value);
    }

    bucketData.set(bucketKey, entry);
  });

  if (!foundAny) return null;

  const windows: QuotaWindow[] = [];
  for (const [key, entry] of bucketData.entries()) {
    const meta = CLAUDE_WINDOW_META[key];
    const usedPercent = entry.utilization;
    const remainingPercent = usedPercent !== undefined ? clampPercent(100 - usedPercent) : undefined;
    windows.push({
      name: meta?.name ?? key,
      label: meta?.label ?? key,
      usedPercent,
      remainingPercent,
      resetAt: entry.resetAt ?? fallbackResetAt,
      windowSeconds: meta?.windowSeconds,
      status: entry.status,
    });
  }

  return {
    status: overallStatus,
    windows,
    fetchedAt: now.toISOString(),
    source: "headers",
  };
}

/**
 * Actively poll Claude OAuth quota/usage (`GET https://api.anthropic.com/api/oauth/usage`).
 */
export async function fetchClaudeUsageStats(
  accessToken: string,
  fetchFn: FetchLike = defaultFetch,
  now = new Date(),
): Promise<QuotaSnapshot> {
  const req = new Request(CLAUDE_USAGE_URL, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "anthropic-beta": "oauth-2025-04-20",
      "User-Agent": CLAUDE_USAGE_USER_AGENT,
      Accept: "application/json",
    },
  });

  const res = await fetchFn(req);
  if (!res.ok) {
    const errBody = await readResponseErrorText(res);
    throw new ProviderHttpError("claude", res.status, `Claude usage poll failed (HTTP ${res.status}): ${errBody}`, errBody);
  }
  const raw = (await res.json()) as unknown;
  if (!isRecord(raw)) throw new Error("Claude usage response was not a JSON object");

  const windows: QuotaWindow[] = [];
  const preferredOrder = ["five_hour", "seven_day", "seven_day_sonnet", "seven_day_opus"];
  const keys = [...new Set([...preferredOrder, ...Object.keys(raw)])];

  for (const key of keys) {
    if (key === "extra_usage") continue;
    const val = raw[key];
    if (!isRecord(val)) continue;
    const util = asFiniteNumber(val.utilization);
    const resetAt = parseIsoOrEpochTimestamp(val.resets_at ?? val.reset_at);
    if (util === undefined && !resetAt) continue;

    const meta = CLAUDE_WINDOW_META[key];
    const usedPercent = util !== undefined ? clampPercent(util) : undefined;
    const remainingPercent = usedPercent !== undefined ? clampPercent(100 - usedPercent) : undefined;
    const status =
      usedPercent === undefined
        ? undefined
        : usedPercent >= 100
          ? "rejected"
          : usedPercent >= 80
            ? "allowed_warning"
            : "allowed";

    windows.push({
      name: meta?.name ?? key,
      label: meta?.label ?? key.replace(/_/g, " "),
      usedPercent,
      remainingPercent,
      resetAt,
      windowSeconds: meta?.windowSeconds,
      status,
    });
  }

  let extraUsage: QuotaSnapshot["extraUsage"];
  if (isRecord(raw.extra_usage)) {
    const eu = raw.extra_usage;
    extraUsage = {
      enabled: typeof eu.is_enabled === "boolean" ? eu.is_enabled : typeof eu.enabled === "boolean" ? eu.enabled : undefined,
      monthlyLimit: asFiniteNumber(eu.monthly_limit),
      usedCredits: asFiniteNumber(eu.used_credits),
      utilization: asFiniteNumber(eu.utilization),
    };
  }

  const maxUsed = windows.reduce((acc, w) => (w.usedPercent !== undefined ? Math.max(acc, w.usedPercent) : acc), -1);
  const status = maxUsed >= 100 ? "rejected" : maxUsed >= 80 ? "allowed_warning" : maxUsed >= 0 ? "allowed" : undefined;

  return {
    status,
    windows,
    extraUsage,
    fetchedAt: now.toISOString(),
    source: "poll",
  };
}
