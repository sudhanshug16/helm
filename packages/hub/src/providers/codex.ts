import { assertMetered } from "./paths";
import {
  asFiniteNumber,
  base64UrlDecodeUtf8,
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

export const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const CODEX_AUTHORIZE_URL = "https://auth.openai.com/oauth/authorize";
export const CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token";
export const CODEX_REDIRECT_URI = "http://localhost:1455/auth/callback";
export const CODEX_CALLBACK_PORT = 1455;
export const CODEX_CALLBACK_PATH = "/auth/callback";
export const CODEX_AUTHORIZE_SCOPE = "openid email profile offline_access";
export const CODEX_REFRESH_SCOPE = "openid profile email";
export const CODEX_UPSTREAM_URL = "https://chatgpt.com/backend-api/codex/responses";
export const CODEX_MODELS_URL = "https://chatgpt.com/backend-api/codex/models";
export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

export const CODEX_DEFAULT_CLIENT_VERSION = "0.154.0";
export const CODEX_DEFAULT_ORIGINATOR = "codex-tui";
export const CODEX_DEFAULT_USER_AGENT =
  `codex-tui/${CODEX_DEFAULT_CLIENT_VERSION} (Mac OS 26.5.2; arm64) iTerm.app/3.6.11 (codex-tui; ${CODEX_DEFAULT_CLIENT_VERSION})`;
export const CODEX_USAGE_USER_AGENT = "codex-cli";

export const CODEX_UNSUPPORTED_REQUEST_KEYS = [
  "previous_response_id",
  "max_completion_tokens",
  "max_tokens",
  "temperature",
  "top_p",
  "truncation",
  "user",
  "prompt_cache_options",
  "prompt_cache_retention",
] as const;

export const CODEX_DEFAULT_MODELS = [
  "gpt-5.3-codex",
  "gpt-5.2-codex",
  "gpt-5.2",
  "gpt-5.1-codex",
  "gpt-5.1-codex-mini",
  "gpt-5.1",
  "gpt-5-codex",
  "gpt-5",
  "o3",
  "o4-mini",
] as const;

export interface StartCodexOAuthOptions {
  redirectUri?: string;
  state?: string;
  codeVerifier?: string;
}

export interface CodexIdTokenClaims {
  accountId?: string;
  planType: string;
  email?: string;
  userId?: string;
  organizations?: unknown[];
  rawClaims: Record<string, unknown>;
}

export interface CodexForwardRequestParams {
  path: string;
  search?: string;
  method: string;
  incomingHeaders?: HeadersInput;
  bodyBytes?: BodyInput;
  accessToken: string;
  accountId?: string;
  upstreamUrl?: string;
  modelsUrl?: string;
  models?: readonly string[];
}

export interface NormalizedCodexBody {
  body: Record<string, unknown>;
  downstreamWantsStream: boolean;
  model?: string;
}

/** Start an OpenAI ChatGPT / Codex OAuth PKCE S256 login flow. */
export function startCodexOAuth(opts: StartCodexOAuthOptions = {}): OAuthStartSpec {
  const redirectUri = opts.redirectUri ?? CODEX_REDIRECT_URI;
  const pkce = opts.codeVerifier
    ? { codeVerifier: opts.codeVerifier, codeChallenge: computePkceChallenge(opts.codeVerifier) }
    : generatePkcePair(64);
  const state = opts.state ?? generateState(32);

  const url = new URL(CODEX_AUTHORIZE_URL);
  url.searchParams.set("client_id", CODEX_CLIENT_ID);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", CODEX_AUTHORIZE_SCOPE);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", pkce.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("prompt", "login");
  url.searchParams.set("id_token_add_organizations", "true");
  url.searchParams.set("codex_cli_simplified_flow", "true");

  const parsedRedirect = new URL(redirectUri);
  const callbackPort = parsedRedirect.port ? Number(parsedRedirect.port) : CODEX_CALLBACK_PORT;
  const callbackPath = parsedRedirect.pathname || CODEX_CALLBACK_PATH;

  return {
    authorizeUrl: url.toString(),
    redirectUri,
    callbackPort,
    callbackPath,
    state,
    codeVerifier: pkce.codeVerifier,
    providerType: "codex",
  };
}

/** Decode a ChatGPT / OpenAI OAuth `id_token` (or JWT `access_token`) payload without signature verification. */
export function parseCodexIdTokenJwt(idToken: string | undefined | null): CodexIdTokenClaims | null {
  if (!idToken) return null;
  const parts = idToken.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  let claims: unknown;
  try {
    claims = JSON.parse(base64UrlDecodeUtf8(parts[1]));
  } catch {
    return null;
  }
  if (!isRecord(claims)) return null;

  const auth = isRecord(claims["https://api.openai.com/auth"])
    ? (claims["https://api.openai.com/auth"] as Record<string, unknown>)
    : undefined;
  const accountId =
    (typeof auth?.chatgpt_account_id === "string" && auth.chatgpt_account_id) || undefined;
  const planType =
    (typeof auth?.chatgpt_plan_type === "string" && auth.chatgpt_plan_type) || "free";
  const email = (typeof claims.email === "string" && claims.email) || undefined;
  const userId =
    (typeof auth?.chatgpt_user_id === "string" && auth.chatgpt_user_id) ||
    (typeof claims.sub === "string" && claims.sub) ||
    undefined;
  const organizations = Array.isArray(auth?.organizations) ? auth.organizations : undefined;

  return {
    accountId,
    planType,
    email,
    userId,
    organizations,
    rawClaims: claims,
  };
}

function parseCodexTokenResponse(
  data: Record<string, unknown>,
  nowMs: number,
  fallbackRefreshToken?: string,
): OAuthAccountTokens {
  const accessToken = typeof data.access_token === "string" ? data.access_token.trim() : "";
  if (!accessToken) {
    throw new Error("Codex OAuth token response missing access_token");
  }
  const refreshToken =
    (typeof data.refresh_token === "string" && data.refresh_token.trim()) || fallbackRefreshToken || undefined;
  const idToken = typeof data.id_token === "string" && data.id_token.trim() ? data.id_token.trim() : undefined;

  const claims = parseCodexIdTokenJwt(idToken) ?? parseCodexIdTokenJwt(accessToken);
  const metadata: Record<string, unknown> = {};
  if (typeof data.token_type === "string") metadata.tokenType = data.token_type;
  if (claims?.userId) metadata.userId = claims.userId;
  if (claims?.organizations) metadata.organizations = claims.organizations;

  return {
    accessToken,
    refreshToken,
    idToken,
    expiresAt: expiresAtFromSeconds(data.expires_in, nowMs),
    email: claims?.email,
    accountId: claims?.accountId,
    planType: claims?.planType,
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
  };
}

/** Exchange a Codex OAuth callback for tokens via form-urlencoded POST. */
export async function exchangeCodexOAuth(
  codeOrCallback: CallbackInput,
  session: Pick<OAuthStartSpec, "codeVerifier" | "state" | "redirectUri">,
  fetchFn: FetchLike = defaultFetch,
  nowMs = Date.now(),
): Promise<OAuthAccountTokens> {
  const parsed = parseCallbackInput(codeOrCallback);
  validateOAuthState(parsed, session.state);

  const form = new URLSearchParams();
  form.set("grant_type", "authorization_code");
  form.set("client_id", CODEX_CLIENT_ID);
  form.set("code", parsed.code);
  form.set("redirect_uri", session.redirectUri || CODEX_REDIRECT_URI);
  form.set("code_verifier", session.codeVerifier);

  const req = new Request(CODEX_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: form.toString(),
  });

  const res = await fetchFn(req);
  if (!res.ok) {
    const errBody = await readResponseErrorText(res);
    throw new ProviderHttpError("codex", res.status, `Codex OAuth token exchange failed (HTTP ${res.status}): ${errBody}`, errBody);
  }
  const raw = (await res.json()) as unknown;
  if (!isRecord(raw)) throw new Error("Codex OAuth token exchange returned non-object JSON");
  return parseCodexTokenResponse(raw, nowMs);
}

/**
 * Refresh a Codex OAuth token via form-urlencoded POST.
 * Refresh tokens rotate: callers MUST serialize per-account refreshes with `SingleflightRefreshLock`.
 */
export async function refreshCodexToken(
  refreshToken: string,
  fetchFn: FetchLike = defaultFetch,
  nowMs = Date.now(),
): Promise<OAuthAccountTokens> {
  const form = new URLSearchParams();
  form.set("client_id", CODEX_CLIENT_ID);
  form.set("grant_type", "refresh_token");
  form.set("refresh_token", refreshToken);
  form.set("scope", CODEX_REFRESH_SCOPE);

  const req = new Request(CODEX_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: form.toString(),
  });

  const res = await fetchFn(req);
  if (!res.ok) {
    const errBody = await readResponseErrorText(res);
    throw new ProviderHttpError("codex", res.status, `Codex OAuth token refresh failed (HTTP ${res.status}): ${errBody}`, errBody);
  }
  const raw = (await res.json()) as unknown;
  if (!isRecord(raw)) throw new Error("Codex OAuth refresh returned non-object JSON");
  return parseCodexTokenResponse(raw, nowMs, refreshToken);
}

/** Build a synthetic OpenAI `/v1/models` JSON response (used only when an explicit model list is configured). */
export function buildCodexModelsResponse(models: readonly string[] = CODEX_DEFAULT_MODELS): Response {
  const data = models.map((id) => ({
    id,
    object: "model",
    created: 1735689600,
    owned_by: "openai",
  }));
  return new Response(JSON.stringify({ object: "list", data }), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/**
 * Adapt a live ChatGPT Codex `/backend-api/codex/models` response into standard OpenAI
 * `{ object: "list", data: [...] }` JSON. If upstream already returns an OpenAI list,
 * it is returned untouched.
 */
export function adaptCodexModelsResponse(raw: unknown): Record<string, unknown> {
  if (isRecord(raw) && raw.object === "list" && Array.isArray(raw.data)) {
    return raw;
  }
  const source = isRecord(raw) && Array.isArray(raw.models)
    ? raw.models
    : isRecord(raw) && Array.isArray(raw.data)
      ? raw.data
      : [];
  const seen = new Set<string>();
  const data: Array<Record<string, unknown>> = [];
  for (const entry of source) {
    if (!isRecord(entry)) continue;
    const id =
      (typeof entry.slug === "string" && entry.slug.trim()) ||
      (typeof entry.id === "string" && entry.id.trim()) ||
      (typeof entry.name === "string" && entry.name.trim()) ||
      "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    data.push({
      id,
      object: "model",
      created: typeof entry.created === "number" ? entry.created : 1735689600,
      owned_by: typeof entry.owned_by === "string" && entry.owned_by ? entry.owned_by : "openai",
    });
  }
  return { object: "list", data };
}

/**
 * Normalize an OpenAI Responses API JSON body to satisfy ChatGPT Codex backend constraints:
 * - force `store: false` and `stream: true`
 * - ensure `instructions` is a string (`""` if missing)
 * - wrap string `input` into a user message array
 * - rewrite `role: "system"` -> `"developer"` inside `input[]`
 * - copy `max_tokens` -> `max_output_tokens` if unset, and strip unsupported keys
 */
export function normalizeCodexRequestBody(raw: Record<string, unknown>): NormalizedCodexBody {
  const downstreamWantsStream = raw.stream === true;
  const body: Record<string, unknown> = { ...raw };

  if (body.max_tokens !== undefined && body.max_output_tokens === undefined) {
    body.max_output_tokens = body.max_tokens;
  }

  for (const key of CODEX_UNSUPPORTED_REQUEST_KEYS) {
    delete body[key];
  }

  body.store = false;
  body.stream = true;

  if (typeof body.instructions !== "string") {
    body.instructions = "";
  }

  if (typeof body.input === "string") {
    body.input = [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: body.input }],
      },
    ];
  } else if (Array.isArray(body.input)) {
    body.input = body.input.map((item) => {
      if (isRecord(item) && item.role === "system") {
        return { ...item, role: "developer" };
      }
      return item;
    });
  }

  const model = typeof body.model === "string" ? body.model : undefined;
  return { body, downstreamWantsStream, model };
}

/**
 * Build an upstream ChatGPT Codex request:
 * - `GET /v1/models`, `/models`, `/codex/models`: forwarded LIVE to `https://chatgpt.com/backend-api/codex/models`
 *   with zero caching and no static model filter (unless an explicit `params.models` override is configured).
 *   Callers that send `client_version` (native Codex CLI) or hit `/codex/models` receive the exact raw ChatGPT JSON;
 *   generic OpenAI SDK callers receive the live catalog adapted to OpenAI `{ object: "list", data: [...] }`.
 * - `POST /v1/responses` (and aliases): forwarded live to `https://chatgpt.com/backend-api/codex/responses`
 *   with any model string passed straight through untouched.
 */
export function buildCodexForwardRequest(params: CodexForwardRequestParams): UpstreamForwardPlan {
  const normalizedPath = (params.path.startsWith("/") ? params.path : `/${params.path}`).replace(/\/+$/, "") || "/";
  const method = params.method.toUpperCase();
  codexApiPath(params.path, method, params.bodyBytes);
  const isModelsEndpoint =
    method === "GET" &&
    (normalizedPath === "/v1/models" || normalizedPath === "/models" || normalizedPath === "/codex/models");

  if (isModelsEndpoint && params.models && params.models.length > 0) {
    return {
      url: params.modelsUrl ?? CODEX_MODELS_URL,
      method,
      headers: new Headers(),
      body: null,
      syntheticResponse: buildCodexModelsResponse(params.models),
    };
  }

  const rawIncoming = new Headers(params.incomingHeaders);
  const headers = cloneSanitizedHeaders(params.incomingHeaders);
  headers.set("authorization", `Bearer ${params.accessToken}`);
  if (params.accountId) {
    headers.set("chatgpt-account-id", params.accountId);
  }
  headers.set("originator", rawIncoming.get("originator")?.trim() || CODEX_DEFAULT_ORIGINATOR);
  headers.set("user-agent", rawIncoming.get("user-agent")?.trim() || CODEX_DEFAULT_USER_AGENT);

  if (isModelsEndpoint) {
    const query = new URLSearchParams(params.search?.startsWith("?") ? params.search.slice(1) : params.search ?? "");
    const callerSuppliedClientVersion = query.has("client_version");
    if (!callerSuppliedClientVersion) {
      query.set("client_version", CODEX_DEFAULT_CLIENT_VERSION);
    }
    const baseModelsUrl = (params.modelsUrl ?? CODEX_MODELS_URL).replace(/\/+$/, "");
    const qs = query.toString();
    const targetUrl = qs ? `${baseModelsUrl}?${qs}` : baseModelsUrl;
    headers.set("accept", "application/json");
    const wantRawCodexPayload = callerSuppliedClientVersion || normalizedPath === "/codex/models";
    return {
      url: targetUrl,
      method,
      headers,
      body: null,
      ...(wantRawCodexPayload ? {} : { adaptCodexModelsList: "openai" as const }),
    };
  }

  const baseUpstream = (params.upstreamUrl ?? CODEX_UPSTREAM_URL).replace(/\/+$/, "");
  let targetUrl = baseUpstream;
  if (
    normalizedPath !== "/v1/responses" &&
    normalizedPath !== "/responses" &&
    normalizedPath !== "/codex/responses" &&
    normalizedPath !== "/"
  ) {
    const suffix = normalizedPath
      .replace(/^\/v1\/responses/, "")
      .replace(/^\/responses/, "")
      .replace(/^\/codex\/responses/, "");
    targetUrl = `${baseUpstream}${suffix}`;
  }

  if (params.search) {
    const qs = params.search.startsWith("?") ? params.search.slice(1) : params.search;
    if (qs) targetUrl = `${targetUrl}${targetUrl.includes("?") ? "&" : "?"}${qs}`;
  }

  headers.set("accept", "text/event-stream");
  if (method !== "GET" && method !== "HEAD") {
    headers.set("content-type", "application/json");
  }

  let body: Uint8Array | string | null = null;
  let bufferCodexSseToJson = false;

  if (method !== "GET" && method !== "HEAD") {
    const text = decodeBodyToText(params.bodyBytes);
    if (text !== null) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
      if (isRecord(parsed)) {
        const normalized = normalizeCodexRequestBody(parsed);
        body = JSON.stringify(normalized.body);
        bufferCodexSseToJson = !normalized.downstreamWantsStream;
      } else {
        body = normalizeBodyBytes(params.bodyBytes);
      }
    }
  }

  return {
    url: targetUrl,
    method,
    headers,
    body,
    bufferCodexSseToJson,
  };
}

export const OPENAI_API_BASE_URL = "https://api.openai.com";

/** The public API's path behind every spelling the clients use (`/responses`, `/codex/responses`, nothing). Throws for anything a shared account may not be asked. */
function codexApiPath(path: string, method: string, body: BodyInput | undefined): string {
  const full = `/v1${(path.startsWith("/") ? path : `/${path}`).replace(/\/+$/, "").replace(/^\/(v1|codex)(?=\/|$)/, "") || "/responses"}`;
  if (!/^\/v1\/(responses|models)/.test(full)) throw new Error(`${full} is not available with a Codex provider`);
  assertMetered("openai", method, full, body);
  return full;
}

/**
 * The same request paid with an OpenAI API key, sent to the public API. The body goes through as it is, and nothing
 * that names a ChatGPT account or only its backend knows is sent.
 */
export function buildCodexApiKeyRequest(params: {
  path: string;
  search?: string;
  method: string;
  incomingHeaders?: HeadersInput;
  bodyBytes?: BodyInput;
  apiKey: string;
  baseUrl?: string;
}): UpstreamForwardPlan {
  const path = codexApiPath(params.path, params.method, params.bodyBytes);
  const headers = cloneSanitizedHeaders(params.incomingHeaders);
  for (const name of [...headers.keys()]) if (name.startsWith("chatgpt-")) headers.delete(name);
  headers.set("authorization", `Bearer ${params.apiKey}`);
  const query = new URLSearchParams(params.search ?? "");
  // The Codex CLI asks for ChatGPT's own model list with it; the public API does not know it.
  query.delete("client_version");
  const method = params.method.toUpperCase();
  return {
    url: `${(params.baseUrl ?? OPENAI_API_BASE_URL).replace(/\/+$/, "")}${path}${query.size ? `?${query}` : ""}`,
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? null : normalizeBodyBytes(params.bodyBytes),
  };
}

/** OpenAI refused reasoning that another account or key encrypted. */
export const isForeignReasoningError = (text: string): boolean => /invalid_encrypted_content|encrypted content .*(could not be|verified|decrypt)/i.test(text);

/** The request without earlier encrypted reasoning, which only the account that made it can read; the conversation stays. */
export function withoutEncryptedReasoning(body: Uint8Array): Uint8Array | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.input)) return null;
  const input = parsed.input.filter((item) => !(isRecord(item) && item.type === "reasoning"));
  return input.length === parsed.input.length ? null : new TextEncoder().encode(JSON.stringify({ ...parsed, input }));
}

const STRIPPED_BUFFERED_HEADERS = [
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "content-type",
];

/**
 * Buffer a Codex Responses SSE stream into a single JSON `Response` containing the
 * final `response.completed` `.response` object for callers that requested `stream: false`.
 */
export async function bufferCodexSseResponse(upstreamResponse: Response): Promise<Response> {
  const contentType = (upstreamResponse.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("text/event-stream")) {
    return upstreamResponse;
  }

  const rawText = await upstreamResponse.text();
  const lines = rawText.split(/\r?\n/);

  let completedResponse: unknown;
  let terminalResponse: unknown;
  let lastErrorEvent: unknown;
  let dataLines: string[] = [];

  const flush = () => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join("\n").trim();
    dataLines = [];
    if (!payload || payload === "[DONE]") return;

    let event: unknown;
    try {
      event = JSON.parse(payload);
    } catch {
      return;
    }
    if (!isRecord(event)) return;

    const type = typeof event.type === "string" ? event.type : "";
    if ((type === "response.completed" || type === "response.done") && isRecord(event.response)) {
      completedResponse = event.response;
    } else if ((type === "response.incomplete" || type === "response.failed") && isRecord(event.response)) {
      terminalResponse = event.response;
    } else if (type === "error") {
      lastErrorEvent = event;
    } else if (isRecord(event.response) && !terminalResponse) {
      terminalResponse = event.response;
    }
  };

  for (const line of lines) {
    if (line === "") {
      flush();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ /, ""));
    }
  }
  flush();

  const outHeaders = new Headers(upstreamResponse.headers);
  for (const h of STRIPPED_BUFFERED_HEADERS) outHeaders.delete(h);
  outHeaders.set("content-type", "application/json; charset=utf-8");

  const finalObj = completedResponse ?? terminalResponse;
  if (finalObj !== undefined) {
    return new Response(JSON.stringify(finalObj), {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: outHeaders,
    });
  }

  if (lastErrorEvent !== undefined) {
    const status = upstreamResponse.status >= 400 ? upstreamResponse.status : 502;
    return new Response(JSON.stringify(lastErrorEvent), {
      status,
      headers: outHeaders,
    });
  }

  return new Response(
    JSON.stringify({ error: { message: "Codex upstream SSE stream ended without a completed response" } }),
    {
      status: upstreamResponse.status >= 400 ? upstreamResponse.status : 502,
      headers: outHeaders,
    },
  );
}

function formatWindowLabel(name: string, windowSeconds?: number): string {
  if (windowSeconds === 5 * 3600) return name === "primary" ? "5-hour" : `${name} (5-hour)`;
  if (windowSeconds === 7 * 86400) return name === "secondary" ? "7-day" : `${name} (7-day)`;
  if (name === "primary") return "Primary";
  if (name === "secondary") return "Secondary";
  return name.replace(/[_-]+/g, " ");
}

/**
 * Parse passive `x-codex-*` rate-limit and credit headers from a Codex `/responses` HTTP reply.
 * Returns `null` when no `x-codex-*` headers are present.
 */
export function parseCodexRateLimitHeaders(headers: Headers, now = new Date()): QuotaSnapshot | null {
  const prefix = "x-codex-";
  let foundAny = false;
  let planType: string | undefined;
  let activeLimit: string | undefined;

  const credits: NonNullable<QuotaSnapshot["credits"]> = {};
  let hasCreditFields = false;

  const buckets = new Map<
    string,
    { usedPercent?: number; windowSeconds?: number; resetAt?: string; resetAfterSeconds?: number }
  >();

  headers.forEach((rawValue, rawKey) => {
    const key = rawKey.toLowerCase();
    if (!key.startsWith(prefix)) return;
    foundAny = true;
    const suffix = key.slice(prefix.length);
    const value = rawValue.trim();

    if (suffix === "plan-type") {
      planType = value || undefined;
      return;
    }
    if (suffix === "active-limit") {
      activeLimit = value || undefined;
      return;
    }
    if (suffix === "credits-has-credits") {
      credits.hasCredits = value.toLowerCase() === "true";
      hasCreditFields = true;
      return;
    }
    if (suffix === "credits-unlimited") {
      credits.unlimited = value.toLowerCase() === "true";
      hasCreditFields = true;
      return;
    }
    if (suffix === "credits-balance") {
      const numeric = asFiniteNumber(value);
      credits.balance = numeric !== undefined ? numeric : value;
      hasCreditFields = true;
      return;
    }

    const match = /^(.+)-(used-percent|window-minutes|reset-at|reset-after-seconds)$/.exec(suffix);
    if (!match) return;
    const bucketName = match[1]!;
    const field = match[2]!;
    const entry = buckets.get(bucketName) ?? {};

    if (field === "used-percent") {
      const n = asFiniteNumber(value);
      if (n !== undefined) entry.usedPercent = clampPercent(n);
    } else if (field === "window-minutes") {
      const mins = asFiniteNumber(value);
      if (mins !== undefined && mins > 0) entry.windowSeconds = Math.round(mins * 60);
    } else if (field === "reset-at") {
      entry.resetAt = parseIsoOrEpochTimestamp(value);
    } else if (field === "reset-after-seconds") {
      const sec = asFiniteNumber(value);
      if (sec !== undefined && sec >= 0) entry.resetAfterSeconds = sec;
    }

    buckets.set(bucketName, entry);
  });

  if (!foundAny) return null;

  const nowMs = now.getTime();
  const windows: QuotaWindow[] = [];
  for (const [name, entry] of buckets.entries()) {
    const usedPercent = entry.usedPercent;
    const remainingPercent = usedPercent !== undefined ? clampPercent(100 - usedPercent) : undefined;
    const resetAt =
      entry.resetAt ??
      (entry.resetAfterSeconds !== undefined ? new Date(nowMs + entry.resetAfterSeconds * 1000).toISOString() : undefined);
    const status =
      usedPercent === undefined
        ? undefined
        : usedPercent >= 100
          ? "rejected"
          : usedPercent >= 80
            ? "allowed_warning"
            : "allowed";

    windows.push({
      name,
      label: formatWindowLabel(name, entry.windowSeconds),
      usedPercent,
      remainingPercent,
      resetAt,
      windowSeconds: entry.windowSeconds,
      status,
    });
  }

  const maxUsed = windows.reduce((acc, w) => (w.usedPercent !== undefined ? Math.max(acc, w.usedPercent) : acc), -1);
  const status =
    activeLimit ?? (maxUsed >= 100 ? "rejected" : maxUsed >= 80 ? "allowed_warning" : maxUsed >= 0 ? "allowed" : undefined);

  return {
    planType,
    status,
    windows,
    credits: hasCreditFields ? credits : undefined,
    fetchedAt: now.toISOString(),
    source: "headers",
  };
}

function parseCodexUsageWindow(
  raw: unknown,
  name: string,
  nowMs: number,
  customLabel?: string,
): QuotaWindow | null {
  if (!isRecord(raw)) return null;
  const used = asFiniteNumber(raw.used_percent);
  const windowSeconds = asFiniteNumber(raw.limit_window_seconds);
  const resetAfterSeconds = asFiniteNumber(raw.reset_after_seconds);
  const resetAt =
    parseIsoOrEpochTimestamp(raw.reset_at) ??
    (resetAfterSeconds !== undefined ? new Date(nowMs + resetAfterSeconds * 1000).toISOString() : undefined);

  if (used === undefined && !resetAt && windowSeconds === undefined) return null;

  const usedPercent = used !== undefined ? clampPercent(used) : undefined;
  const remainingPercent = usedPercent !== undefined ? clampPercent(100 - usedPercent) : undefined;
  const status =
    usedPercent === undefined
      ? undefined
      : usedPercent >= 100
        ? "rejected"
        : usedPercent >= 80
          ? "allowed_warning"
          : "allowed";

  return {
    name,
    label: customLabel ?? formatWindowLabel(name, windowSeconds),
    usedPercent,
    remainingPercent,
    resetAt,
    windowSeconds,
    status,
  };
}

/**
 * Actively poll Codex / ChatGPT quota & credits (`GET https://chatgpt.com/backend-api/wham/usage`).
 */
export async function fetchCodexUsageStats(
  accessToken: string,
  accountId?: string,
  fetchFn: FetchLike = defaultFetch,
  now = new Date(),
): Promise<QuotaSnapshot> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    "User-Agent": CODEX_USAGE_USER_AGENT,
    Accept: "application/json",
  };
  if (accountId) {
    headers["Chatgpt-Account-Id"] = accountId;
  }

  const req = new Request(CODEX_USAGE_URL, { method: "GET", headers });
  const res = await fetchFn(req);
  if (!res.ok) {
    const errBody = await readResponseErrorText(res);
    throw new ProviderHttpError("codex", res.status, `Codex usage poll failed (HTTP ${res.status}): ${errBody}`, errBody);
  }
  const raw = (await res.json()) as unknown;
  if (!isRecord(raw)) throw new Error("Codex usage response was not a JSON object");

  const nowMs = now.getTime();
  const windows: QuotaWindow[] = [];

  const rateLimit = isRecord(raw.rate_limit) ? raw.rate_limit : undefined;
  if (rateLimit) {
    const primary = parseCodexUsageWindow(rateLimit.primary_window, "primary", nowMs);
    if (primary) windows.push(primary);
    const secondary = parseCodexUsageWindow(rateLimit.secondary_window, "secondary", nowMs);
    if (secondary) windows.push(secondary);
  }

  if (Array.isArray(raw.additional_rate_limits)) {
    for (const item of raw.additional_rate_limits) {
      if (!isRecord(item)) continue;
      const limitId =
        (typeof item.metered_feature === "string" && item.metered_feature) ||
        (typeof item.limit_name === "string" && item.limit_name.toLowerCase().replace(/\s+/g, "_")) ||
        "additional";
      const labelBase =
        (typeof item.limit_name === "string" && item.limit_name) || limitId;
      const subRl = isRecord(item.rate_limit) ? item.rate_limit : item;
      const p = parseCodexUsageWindow(subRl.primary_window, `${limitId}_primary`, nowMs, `${labelBase} (primary)`);
      if (p) windows.push(p);
      const s = parseCodexUsageWindow(subRl.secondary_window, `${limitId}_secondary`, nowMs, `${labelBase} (secondary)`);
      if (s) windows.push(s);
    }
  }

  let credits: QuotaSnapshot["credits"];
  if (isRecord(raw.credits)) {
    const c = raw.credits;
    const rawBal = c.balance;
    const balance =
      typeof rawBal === "number" || typeof rawBal === "string" ? rawBal : undefined;
    credits = {
      hasCredits: typeof c.has_credits === "boolean" ? c.has_credits : undefined,
      unlimited: typeof c.unlimited === "boolean" ? c.unlimited : undefined,
      balance,
    };
  }

  const planType = typeof raw.plan_type === "string" ? raw.plan_type : undefined;
  let status: string | undefined;
  if (rateLimit?.limit_reached === true || rateLimit?.allowed === false) {
    status = "rejected";
  } else if (rateLimit?.allowed === true) {
    const maxUsed = windows.reduce((acc, w) => (w.usedPercent !== undefined ? Math.max(acc, w.usedPercent) : acc), -1);
    status = maxUsed >= 80 ? "allowed_warning" : "allowed";
  }

  return {
    planType,
    status,
    windows,
    credits,
    fetchedAt: now.toISOString(),
    source: "poll",
  };
}
