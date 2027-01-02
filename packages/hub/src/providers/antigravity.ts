import {
  asFiniteNumber,
  clampPercent,
  computePkceChallenge,
  decodeBodyToText,
  defaultFetch,
  expiresAtFromSeconds,
  generatePkcePair,
  generateState,
  isRecord,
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

export const ANTIGRAVITY_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const ANTIGRAVITY_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const ANTIGRAVITY_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo?alt=json";
export const ANTIGRAVITY_REDIRECT_URI = "http://localhost:51121/oauth-callback";
export const ANTIGRAVITY_CALLBACK_PORT = 51121;
export const ANTIGRAVITY_CALLBACK_PATH = "/oauth-callback";

export const ANTIGRAVITY_BASE_URL = "https://daily-cloudcode-pa.googleapis.com";
export const ANTIGRAVITY_FALLBACK_BASE_URL = "https://cloudcode-pa.googleapis.com";
export const ANTIGRAVITY_USER_AGENT =
  "antigravity/hub/2.40.0 (aidev_client; os_type=darwin; arch=arm64; cl=1042482837)";

export const ANTIGRAVITY_CONSUMER_SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/aicode",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
].join(" ");

export const ANTIGRAVITY_BUSINESS_SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
].join(" ");

export const ANTIGRAVITY_UNIFIED_AUTHORIZE_SCOPE = "https://www.googleapis.com/auth/flexible-api";

export type AntigravityClientVariant = "consumer" | "unified";
export type AntigravityAccountTrack = "consumer" | "business";

export interface AntigravityOAuthClientSpec {
  clientId: string;
  clientSecret: string;
  authorizeScope: string;
}

/**
 * Built-in public desktop OAuth clients for Antigravity (matching CLIProxyAPI's
 * installed-app clients). Can be overridden per provider (`oauthClientId` /
 * `oauthClientSecret`) or via `HELM_HUB_ANTIGRAVITY_*` env vars.
 */
export const ANTIGRAVITY_CLIENTS: Record<AntigravityClientVariant, AntigravityOAuthClientSpec> = {
  consumer: {
    clientId: "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com",
    clientSecret: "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",
    authorizeScope: ANTIGRAVITY_CONSUMER_SCOPES,
  },
  unified: {
    clientId: "884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com",
    clientSecret: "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",
    authorizeScope: ANTIGRAVITY_UNIFIED_AUTHORIZE_SCOPE,
  },
};

export const ANTIGRAVITY_ENV_VARS: Record<
  AntigravityClientVariant,
  { clientIdEnv: string; clientSecretEnv: string; authorizeScope: string }
> = {
  consumer: {
    clientIdEnv: "HELM_HUB_ANTIGRAVITY_CLIENT_ID",
    clientSecretEnv: "HELM_HUB_ANTIGRAVITY_CLIENT_SECRET",
    authorizeScope: ANTIGRAVITY_CONSUMER_SCOPES,
  },
  unified: {
    clientIdEnv: "HELM_HUB_ANTIGRAVITY_UNIFIED_CLIENT_ID",
    clientSecretEnv: "HELM_HUB_ANTIGRAVITY_UNIFIED_CLIENT_SECRET",
    authorizeScope: ANTIGRAVITY_UNIFIED_AUTHORIZE_SCOPE,
  },
};

export interface AntigravityOAuthClientOptions {
  clientId?: string;
  clientSecret?: string;
  env?: Record<string, string | undefined>;
}

/**
 * Resolve Google OAuth client credentials for Antigravity:
 * 1. Explicit per-provider override (`oauthClientId` + `oauthClientSecret`)
 * 2. Hub env override (`HELM_HUB_ANTIGRAVITY_*`)
 * 3. Built-in public Antigravity desktop OAuth client (`ANTIGRAVITY_CLIENTS`)
 */
export function resolveAntigravityOAuthClient(
  clientVariant: AntigravityClientVariant = "consumer",
  opts: AntigravityOAuthClientOptions = {},
): AntigravityOAuthClientSpec {
  const spec = ANTIGRAVITY_ENV_VARS[clientVariant];
  const fallback = ANTIGRAVITY_CLIENTS[clientVariant];
  const env = opts.env ?? process.env;

  const overrideId = (opts.clientId?.trim() || env[spec.clientIdEnv]?.trim() || "").trim();
  const overrideSecret = (opts.clientSecret?.trim() || env[spec.clientSecretEnv]?.trim() || "").trim();

  if (overrideId || overrideSecret) {
    if (!overrideId || !overrideSecret) {
      throw new Error(
        `Antigravity (${clientVariant}) OAuth client override requires both client ID and client secret ` +
          `(${spec.clientIdEnv} + ${spec.clientSecretEnv} or oauthClientId + oauthClientSecret).`,
      );
    }
    return {
      clientId: overrideId,
      clientSecret: overrideSecret,
      authorizeScope: spec.authorizeScope,
    };
  }

  return fallback;
}

export interface StartAntigravityOAuthOptions extends AntigravityOAuthClientOptions {
  clientVariant?: AntigravityClientVariant;
  redirectUri?: string;
  state?: string;
  codeVerifier?: string;
}

export interface ExchangeAntigravityOAuthOptions extends AntigravityOAuthClientOptions {
  clientVariant?: AntigravityClientVariant;
  discoverProject?: boolean;
  baseUrl?: string;
  pollIntervalMs?: number;
  maxOnboardPolls?: number;
  nowMs?: number;
}

export interface RefreshAntigravityTokenOptions extends AntigravityOAuthClientOptions {
  clientVariant?: AntigravityClientVariant;
  accountTrack?: AntigravityAccountTrack;
  scope?: string;
  nowMs?: number;
}

export interface AntigravityUserInfo {
  email?: string;
  id?: string;
  name?: string;
}

export interface AntigravityProjectOptions {
  accountTrack?: AntigravityAccountTrack;
  baseUrl?: string;
  pollIntervalMs?: number;
  maxOnboardPolls?: number;
}

export interface AntigravityProjectInfo {
  projectId: string;
  currentTier?: string;
  paidTier?: string;
  planType?: string;
}

export interface AntigravityForwardRequestParams {
  path: string;
  search?: string;
  method: string;
  incomingHeaders?: HeadersInput;
  bodyBytes?: BodyInput;
  accessToken: string;
  projectId: string;
  accountTrack?: AntigravityAccountTrack;
  baseUrl?: string;
  requestId?: string;
  /** Optional dynamically resolved `v1internal` model ID (e.g. `gemini-4-neon-high`). */
  overrideModel?: string;
}

export interface AntigravityQuotaOptions {
  accountTrack?: AntigravityAccountTrack;
  baseUrl?: string;
  now?: Date;
  /** When true (background timer checks), stop after one failing 5xx request instead of falling back to a second call. */
  singleRequest?: boolean;
}

function buildAntigravityApiHeaders(accessToken: string, accountTrack?: AntigravityAccountTrack, accept = "application/json"): Headers {
  const headers = new Headers({
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    "User-Agent": ANTIGRAVITY_USER_AGENT,
    Accept: accept,
  });
  if (accountTrack) {
    headers.set("X-Aicode-Account-Track", accountTrack);
  }
  return headers;
}

/** Start a Google OAuth2 login flow for Antigravity (supports Consumer and Unified clients). */
export function startAntigravityOAuth(opts: StartAntigravityOAuthOptions = {}): OAuthStartSpec {
  const clientVariant: AntigravityClientVariant = opts.clientVariant ?? "consumer";
  const client = resolveAntigravityOAuthClient(clientVariant, opts);
  const redirectUri = opts.redirectUri ?? ANTIGRAVITY_REDIRECT_URI;
  const pkce = opts.codeVerifier
    ? { codeVerifier: opts.codeVerifier, codeChallenge: computePkceChallenge(opts.codeVerifier) }
    : generatePkcePair(64);
  const state = opts.state ?? generateState(32);

  const url = new URL(ANTIGRAVITY_AUTHORIZE_URL);
  url.searchParams.set("client_id", client.clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", client.authorizeScope);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", pkce.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");

  const parsedRedirect = new URL(redirectUri);
  const callbackPort = parsedRedirect.port ? Number(parsedRedirect.port) : ANTIGRAVITY_CALLBACK_PORT;
  const callbackPath = parsedRedirect.pathname || ANTIGRAVITY_CALLBACK_PATH;

  return {
    authorizeUrl: url.toString(),
    redirectUri,
    callbackPort,
    callbackPath,
    state,
    codeVerifier: pkce.codeVerifier,
    providerType: "antigravity",
    metadata: { clientVariant },
  };
}

/** Fetch Google userinfo (`email`, `id`, `name`) for an Antigravity access token. */
export async function fetchAntigravityUserInfo(
  accessToken: string,
  fetchFn: FetchLike = defaultFetch,
): Promise<AntigravityUserInfo | null> {
  const req = new Request(ANTIGRAVITY_USERINFO_URL, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    },
  });
  const res = await fetchFn(req);
  if (!res.ok) return null;
  const raw = (await res.json().catch(() => null)) as unknown;
  if (!isRecord(raw)) return null;
  return {
    email: typeof raw.email === "string" ? raw.email : undefined,
    id: (typeof raw.id === "string" && raw.id) || (typeof raw.sub === "string" && raw.sub) || undefined,
    name: typeof raw.name === "string" ? raw.name : undefined,
  };
}

function extractProjectIdField(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (isRecord(value) && typeof value.id === "string" && value.id.trim()) return value.id.trim();
  return undefined;
}

/**
 * Discover (or onboard) the user's Cloud Code companion `projectId` via
 * `v1internal:loadCodeAssist` and, when empty, `v1internal:onboardUser` + operation polling.
 */
export async function discoverAntigravityProject(
  accessToken: string,
  opts: AntigravityProjectOptions = {},
  fetchFn: FetchLike = defaultFetch,
): Promise<AntigravityProjectInfo> {
  const base = (opts.baseUrl ?? ANTIGRAVITY_BASE_URL).replace(/\/+$/, "");
  const headers = buildAntigravityApiHeaders(accessToken, opts.accountTrack);

  const loadReq = new Request(`${base}/v1internal:loadCodeAssist`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      metadata: { ideType: "ANTIGRAVITY" },
      mode: "FULL_ELIGIBILITY_CHECK",
    }),
  });

  const loadRes = await fetchFn(loadReq);
  if (!loadRes.ok) {
    const errBody = await readResponseErrorText(loadRes);
    throw new ProviderHttpError(
      "antigravity",
      loadRes.status,
      `Antigravity loadCodeAssist failed (HTTP ${loadRes.status}): ${errBody}`,
      errBody,
    );
  }

  const loadData = (await loadRes.json()) as unknown;
  if (!isRecord(loadData)) throw new Error("Antigravity loadCodeAssist returned non-object JSON");

  const currentTier = isRecord(loadData.currentTier) && typeof loadData.currentTier.id === "string"
    ? loadData.currentTier.id
    : undefined;
  const paidTier = isRecord(loadData.paidTier) && typeof loadData.paidTier.id === "string"
    ? loadData.paidTier.id
    : undefined;

  const existingProject = extractProjectIdField(loadData.cloudaicompanionProject);
  if (existingProject) {
    return {
      projectId: existingProject,
      currentTier,
      paidTier,
      planType: paidTier ?? currentTier,
    };
  }

  // Onboard when cloudaicompanionProject is missing.
  const allowedTiers = Array.isArray(loadData.allowedTiers) ? loadData.allowedTiers.filter(isRecord) : [];
  const defaultTier =
    allowedTiers.find((t) => t.isDefault === true && typeof t.id === "string")?.id ??
    allowedTiers.find((t) => typeof t.id === "string")?.id ??
    "legacy-tier";

  const onboardReq = new Request(`${base}/v1internal:onboardUser`, {
    method: "POST",
    headers: buildAntigravityApiHeaders(accessToken, opts.accountTrack),
    body: JSON.stringify({
      tierId: defaultTier,
      metadata: { ideType: "ANTIGRAVITY" },
    }),
  });

  const onboardRes = await fetchFn(onboardReq);
  if (!onboardRes.ok) {
    const errBody = await readResponseErrorText(onboardRes);
    throw new ProviderHttpError(
      "antigravity",
      onboardRes.status,
      `Antigravity onboardUser failed (HTTP ${onboardRes.status}): ${errBody}`,
      errBody,
    );
  }

  const initialOp = (await onboardRes.json()) as unknown;
  if (!isRecord(initialOp)) throw new Error("Antigravity onboardUser returned non-object JSON");
  let op: Record<string, unknown> = initialOp;

  const pollIntervalMs = opts.pollIntervalMs ?? 1000;
  const maxPolls = opts.maxOnboardPolls ?? 15;
  let polls = 0;

  while (op.done !== true && typeof op.name === "string" && op.name.trim() && polls < maxPolls) {
    polls += 1;
    if (pollIntervalMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
    const opName = op.name.replace(/^\/+/, "").replace(/^v1internal\//, "");
    const pollReq = new Request(`${base}/v1internal/${opName}`, {
      method: "GET",
      headers: buildAntigravityApiHeaders(accessToken, opts.accountTrack),
    });
    const pollRes = await fetchFn(pollReq);
    if (!pollRes.ok) {
      const errBody = await readResponseErrorText(pollRes);
      throw new ProviderHttpError(
        "antigravity",
        pollRes.status,
        `Antigravity onboardUser poll failed (HTTP ${pollRes.status}): ${errBody}`,
        errBody,
      );
    }
    const next = (await pollRes.json()) as unknown;
    if (!isRecord(next)) throw new Error("Antigravity onboardUser poll returned non-object JSON");
    op = next;
  }

  const responseObj = isRecord(op.response) ? op.response : undefined;
  const projectId =
    extractProjectIdField(responseObj?.cloudaicompanionProject) ??
    extractProjectIdField(op.cloudaicompanionProject);

  if (!projectId) {
    throw new Error("Antigravity onboarding completed without returning a cloudaicompanionProject");
  }

  return {
    projectId,
    currentTier: currentTier ?? (typeof defaultTier === "string" ? defaultTier : undefined),
    paidTier,
    planType: paidTier ?? currentTier ?? (typeof defaultTier === "string" ? defaultTier : undefined),
  };
}

async function postGoogleTokenForm(
  form: URLSearchParams,
  fetchFn: FetchLike,
  context: string,
): Promise<Record<string, unknown>> {
  const req = new Request(ANTIGRAVITY_TOKEN_URL, {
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
    throw new ProviderHttpError("antigravity", res.status, `Antigravity ${context} failed (HTTP ${res.status}): ${errBody}`, errBody);
  }
  const raw = (await res.json()) as unknown;
  if (!isRecord(raw)) throw new Error(`Antigravity ${context} returned non-object JSON`);
  return raw;
}

/**
 * Refresh an Antigravity Google OAuth2 token.
 * For `unified` tokens, requests explicit scopes and automatically falls back from
 * consumer scopes to business scopes (without `auth/aicode`) when org policy refuses.
 */
export async function refreshAntigravityToken(
  refreshToken: string,
  opts: RefreshAntigravityTokenOptions = {},
  fetchFn: FetchLike = defaultFetch,
): Promise<OAuthAccountTokens> {
  const clientVariant: AntigravityClientVariant = opts.clientVariant ?? "consumer";
  const client = resolveAntigravityOAuthClient(clientVariant, opts);
  const nowMs = opts.nowMs ?? Date.now();

  const requestRefresh = async (scope?: string) => {
    const form = new URLSearchParams();
    form.set("grant_type", "refresh_token");
    form.set("refresh_token", refreshToken);
    form.set("client_id", client.clientId);
    form.set("client_secret", client.clientSecret);
    if (scope) form.set("scope", scope);
    return postGoogleTokenForm(form, fetchFn, "token refresh");
  };

  let raw: Record<string, unknown>;
  let accountTrack: AntigravityAccountTrack | undefined = opts.accountTrack;

  if (clientVariant === "unified") {
    const requestedScope =
      opts.scope ?? (accountTrack === "business" ? ANTIGRAVITY_BUSINESS_SCOPES : ANTIGRAVITY_CONSUMER_SCOPES);
    try {
      raw = await requestRefresh(requestedScope);
      accountTrack = accountTrack ?? "consumer";
    } catch (err) {
      // Workspace orgs may reject `auth/aicode`: retry without it on business track.
      if (
        !opts.scope &&
        accountTrack !== "business" &&
        err instanceof ProviderHttpError &&
        (err.status === 400 || err.status === 403)
      ) {
        raw = await requestRefresh(ANTIGRAVITY_BUSINESS_SCOPES);
        accountTrack = "business";
      } else {
        throw err;
      }
    }
  } else {
    raw = await requestRefresh(opts.scope);
  }

  const accessToken = typeof raw.access_token === "string" ? raw.access_token.trim() : "";
  if (!accessToken) throw new Error("Antigravity token refresh response missing access_token");

  const nextRefresh =
    (typeof raw.refresh_token === "string" && raw.refresh_token.trim()) || refreshToken;
  const idToken = typeof raw.id_token === "string" && raw.id_token.trim() ? raw.id_token.trim() : undefined;

  const metadata: Record<string, unknown> = { clientVariant };
  if (accountTrack) metadata.accountTrack = accountTrack;
  if (typeof raw.scope === "string") metadata.scope = raw.scope;

  return {
    accessToken,
    refreshToken: nextRefresh,
    idToken,
    expiresAt: expiresAtFromSeconds(raw.expires_in, nowMs),
    metadata,
  };
}

/**
 * Exchange an Antigravity Google OAuth2 authorization callback for tokens,
 * perform Unified scope downscoping when applicable, fetch userinfo, and
 * discover/onboard the Cloud Code `projectId`.
 */
export async function exchangeAntigravityOAuth(
  codeOrCallback: CallbackInput,
  session: Pick<OAuthStartSpec, "codeVerifier" | "state" | "redirectUri" | "metadata">,
  fetchFn: FetchLike = defaultFetch,
  opts: ExchangeAntigravityOAuthOptions = {},
): Promise<OAuthAccountTokens> {
  const parsed = parseCallbackInput(codeOrCallback);
  validateOAuthState(parsed, session.state);

  const clientVariant: AntigravityClientVariant =
    opts.clientVariant ?? (session.metadata?.clientVariant === "unified" ? "unified" : "consumer");
  const client = resolveAntigravityOAuthClient(clientVariant, opts);
  const nowMs = opts.nowMs ?? Date.now();

  const form = new URLSearchParams();
  form.set("grant_type", "authorization_code");
  form.set("code", parsed.code);
  form.set("client_id", client.clientId);
  form.set("client_secret", client.clientSecret);
  form.set("redirect_uri", session.redirectUri || ANTIGRAVITY_REDIRECT_URI);
  if (session.codeVerifier) {
    form.set("code_verifier", session.codeVerifier);
  }

  const raw = await postGoogleTokenForm(form, fetchFn, "token exchange");
  let accessToken = typeof raw.access_token === "string" ? raw.access_token.trim() : "";
  if (!accessToken) throw new Error("Antigravity token exchange response missing access_token");
  let refreshToken =
    typeof raw.refresh_token === "string" && raw.refresh_token.trim() ? raw.refresh_token.trim() : undefined;
  let idToken = typeof raw.id_token === "string" && raw.id_token.trim() ? raw.id_token.trim() : undefined;
  let expiresAt = expiresAtFromSeconds(raw.expires_in, nowMs);
  let accountTrack: AntigravityAccountTrack | undefined;

  // Unified flexible-api client immediately exchanges refresh_token for operational scopes.
  if (clientVariant === "unified" && refreshToken) {
    const refreshed = await refreshAntigravityToken(
      refreshToken,
      {
        clientVariant: "unified",
        clientId: opts.clientId,
        clientSecret: opts.clientSecret,
        env: opts.env,
        nowMs,
      },
      fetchFn,
    );
    accessToken = refreshed.accessToken;
    refreshToken = refreshed.refreshToken ?? refreshToken;
    idToken = refreshed.idToken ?? idToken;
    expiresAt = refreshed.expiresAt ?? expiresAt;
    if (refreshed.metadata?.accountTrack === "consumer" || refreshed.metadata?.accountTrack === "business") {
      accountTrack = refreshed.metadata.accountTrack;
    }
  }

  let email: string | undefined;
  let accountId: string | undefined;
  try {
    const info = await fetchAntigravityUserInfo(accessToken, fetchFn);
    if (info) {
      email = info.email;
      accountId = info.id;
    }
  } catch {
    // Advisory userinfo lookup.
  }

  let projectId: string | undefined;
  let planType: string | undefined;
  const metadata: Record<string, unknown> = { clientVariant };
  if (accountTrack) metadata.accountTrack = accountTrack;

  if (opts.discoverProject !== false) {
    try {
      const project = await discoverAntigravityProject(
        accessToken,
        {
          accountTrack,
          baseUrl: opts.baseUrl,
          pollIntervalMs: opts.pollIntervalMs,
          maxOnboardPolls: opts.maxOnboardPolls,
        },
        fetchFn,
      );
      projectId = project.projectId;
      planType = project.planType;
      if (project.currentTier) metadata.currentTier = project.currentTier;
      if (project.paidTier) metadata.paidTier = project.paidTier;
    } catch {
      // Allow callers to retry project discovery separately if needed.
    }
  }

  return {
    accessToken,
    refreshToken,
    idToken,
    expiresAt,
    email,
    accountId,
    projectId,
    planType,
    metadata,
  };
}

function normalizeGeminiRequestBody(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw };
  if ("system_instruction" in out) {
    if (!("systemInstruction" in out)) {
      out.systemInstruction = out.system_instruction;
    }
    delete out.system_instruction;
  }
  if ("generation_config" in out) {
    if (!("generationConfig" in out)) {
      out.generationConfig = out.generation_config;
    }
    delete out.generation_config;
  }
  if ("safety_settings" in out) {
    if (!("safetySettings" in out)) {
      out.safetySettings = out.safety_settings;
    }
    delete out.safety_settings;
  }
  return out;
}

const GEMINI_ACTION_PATH_RE =
  /^\/(?:v1beta\/|v1\/)?models\/([^/:]+):(streamGenerateContent|generateContent|countTokens)$/;

/** Extract the requested model ID from a Gemini REST action path (or undefined for non-action paths). */
export function parseAntigravityActionModel(path: string): string | undefined {
  const normalizedPath = (path.startsWith("/") ? path : `/${path}`).replace(/\/+$/, "") || "/";
  const match = GEMINI_ACTION_PATH_RE.exec(normalizedPath);
  if (!match) return undefined;
  return decodeURIComponent(match[1]!).replace(/^models\//, "");
}

/** Extract normalized effort level (`low` | `medium` | `high` | `xhigh`) from a Gemini `thinkingConfig.thinkingLevel`. */
export function extractAntigravityThinkingLevel(bodyBytes?: BodyInput): string | undefined {
  const rawText = decodeBodyToText(bodyBytes);
  if (!rawText || !rawText.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const genCfg = isRecord(parsed.generationConfig)
    ? parsed.generationConfig
    : isRecord(parsed.generation_config)
      ? parsed.generation_config
      : undefined;
  if (!genCfg) return undefined;
  const thinkCfg = isRecord(genCfg.thinkingConfig)
    ? genCfg.thinkingConfig
    : isRecord(genCfg.thinking_config)
      ? genCfg.thinking_config
      : undefined;
  if (!thinkCfg) return undefined;
  const rawLevel =
    (typeof thinkCfg.thinkingLevel === "string" && thinkCfg.thinkingLevel) ||
    (typeof thinkCfg.thinking_level === "string" && thinkCfg.thinking_level) ||
    "";
  const normalized = rawLevel.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "minimal" || normalized === "none") return "low";
  if (normalized === "low" || normalized === "medium" || normalized === "high" || normalized === "xhigh") {
    return normalized;
  }
  return normalized;
}

/**
 * Dynamically resolve a public Gemini Developer API model name (e.g. `gemini-4-neon` + `thinkingLevel: "HIGH"`,
 * or `gemini-3.8-flash`) to the matching `v1internal` model ID (e.g. `gemini-4-neon-high`, `gemini-3.8-flash-tiered`)
 * with zero hardcoded model tables.
 */
export function resolveAntigravityModelCandidate(
  requestedModel: string,
  thinkingLevel?: string,
  availableModels?: readonly string[],
): string | undefined {
  const trimmed = requestedModel.trim();
  if (!trimmed) return undefined;
  const level = thinkingLevel?.trim().toLowerCase();
  const hasEffortSuffix = /(?:^|-)(?:low|medium|high|xhigh|tiered)$/i.test(trimmed);

  const candidates: string[] = [];
  if (level && !trimmed.toLowerCase().endsWith(`-${level}`)) {
    candidates.push(`${trimmed}-${level}`);
    candidates.push(`${trimmed}-tiered-${level}`);
  }
  if (!hasEffortSuffix) {
    candidates.push(`${trimmed}-tiered`);
    for (const fallbackLevel of ["high", "medium", "low", "xhigh"]) {
      if (fallbackLevel !== level) candidates.push(`${trimmed}-${fallbackLevel}`);
    }
  }

  if (availableModels && availableModels.length > 0) {
    const byLower = new Map<string, string>();
    for (const id of availableModels) {
      const clean = id.trim();
      if (clean) byLower.set(clean.toLowerCase(), clean);
    }
    if (byLower.has(trimmed.toLowerCase())) {
      return byLower.get(trimmed.toLowerCase());
    }
    for (const cand of candidates) {
      const hit = byLower.get(cand.toLowerCase());
      if (hit) return hit;
    }
    return undefined;
  }

  return level && !trimmed.toLowerCase().endsWith(`-${level}`) ? `${trimmed}-${level}` : undefined;
}

/** Fetch live `v1internal` model IDs directly from `v1internal:fetchAvailableModels` (zero caching). */
export async function fetchAntigravityAvailableModelIds(
  accessToken: string,
  projectId: string,
  opts: { accountTrack?: AntigravityAccountTrack; baseUrl?: string } = {},
  fetchFn: FetchLike = defaultFetch,
): Promise<string[]> {
  const base = (opts.baseUrl ?? ANTIGRAVITY_BASE_URL).replace(/\/+$/, "");
  const headers = buildAntigravityApiHeaders(accessToken, opts.accountTrack);
  const res = await fetchFn(
    new Request(`${base}/v1internal:fetchAvailableModels`, {
      method: "POST",
      headers,
      body: JSON.stringify({ project: projectId }),
    }),
  );
  if (!res.ok) return [];
  const raw = (await res.json().catch(() => null)) as unknown;
  if (isRecord(raw) && isRecord(raw.models)) {
    return Object.keys(raw.models).filter(Boolean);
  }
  if (isRecord(raw) && Array.isArray(raw.models)) {
    return raw.models
      .map((item) => {
        if (!isRecord(item)) return "";
        return (
          (typeof item.id === "string" && item.id) ||
          (typeof item.name === "string" && item.name.replace(/^models\//, "")) ||
          (typeof item.model === "string" && item.model) ||
          ""
        );
      })
      .filter(Boolean);
  }
  return [];
}

/**
 * Build an upstream Antigravity `v1internal` request from a standard Gemini REST path:
 * - `/v1beta/models/<model>:streamGenerateContent` (or `/models/<model>:...`)
 * - `/v1beta/models/<model>:generateContent`
 * - `/v1beta/models/<model>:countTokens`
 * - `/v1beta/models` or `/v1/models` (proxied to `:fetchAvailableModels`)
 */
export function buildAntigravityForwardRequest(params: AntigravityForwardRequestParams): UpstreamForwardPlan {
  const base = (params.baseUrl ?? ANTIGRAVITY_BASE_URL).replace(/\/+$/, "");
  const normalizedPath = (params.path.startsWith("/") ? params.path : `/${params.path}`).replace(/\/+$/, "") || "/";
  const method = params.method.toUpperCase();

  // Models catalog endpoint (`GET /v1beta/models`, `/v1/models`, `/models`) -> POST v1internal:fetchAvailableModels.
  if (
    method === "GET" &&
    (normalizedPath === "/v1beta/models" || normalizedPath === "/v1/models" || normalizedPath === "/models")
  ) {
    return {
      url: `${base}/v1internal:fetchAvailableModels`,
      method: "POST",
      headers: buildAntigravityApiHeaders(params.accessToken, params.accountTrack, "application/json"),
      body: JSON.stringify({ project: params.projectId }),
      adaptAntigravityModelsList: normalizedPath === "/v1/models" ? "openai" : "gemini",
    };
  }

  const match = GEMINI_ACTION_PATH_RE.exec(normalizedPath);
  if (!match) {
    throw new Error(`Unsupported Antigravity Gemini path: ${params.path}`);
  }

  const model = (params.overrideModel?.trim() || decodeURIComponent(match[1]!).replace(/^models\//, ""));
  const action = match[2]! as "streamGenerateContent" | "generateContent" | "countTokens";

  const isStream = action === "streamGenerateContent";
  const url = isStream
    ? `${base}/v1internal:streamGenerateContent?alt=sse`
    : `${base}/v1internal:${action}`;

  const rawText = decodeBodyToText(params.bodyBytes);
  let parsedBody: Record<string, unknown> = {};
  if (rawText && rawText.trim()) {
    let decoded: unknown;
    try {
      decoded = JSON.parse(rawText);
    } catch {
      throw new Error("Antigravity request body must be valid JSON");
    }
    if (!isRecord(decoded)) {
      throw new Error("Antigravity request body must be a JSON object");
    }
    parsedBody = decoded;
  }

  const normalizedRequest = normalizeGeminiRequestBody(parsedBody);
  const envelope = {
    project: params.projectId,
    requestId: params.requestId ?? `agent-${crypto.randomUUID()}`,
    request: normalizedRequest,
    model,
    userAgent: "antigravity",
    requestType: "agent",
  };

  return {
    url,
    method: "POST",
    headers: buildAntigravityApiHeaders(
      params.accessToken,
      params.accountTrack,
      isStream ? "text/event-stream" : "application/json",
    ),
    body: JSON.stringify(envelope),
    unwrapAntigravitySse: isStream,
    unwrapAntigravityJson: !isStream,
  };
}

/** Gemini / Antigravity refused a thought signature created by another account or project after a chat moved. */
export const isForeignThoughtSignatureError = (text: string): boolean =>
  /thought[_ ]?signature.*(?:invalid|corrupt|verif|mismatch|expired|decrypt)|invalid.*thought[_ ]?signature|unable to verify.*thought[_ ]?signature/i.test(
    text,
  );

/** Strip `thoughtSignature`/`thought_signature` and signed `thought` parts from Gemini `contents` so a moved chat can continue. */
export function withoutThoughtSignatures(body: Uint8Array): Uint8Array | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  let changed = false;

  const stripContents = (contents: unknown): unknown => {
    if (!Array.isArray(contents)) return contents;
    return contents.map((entry) => {
      if (!isRecord(entry) || !Array.isArray(entry.parts)) return entry;
      const nextParts: unknown[] = [];
      for (const part of entry.parts) {
        if (!isRecord(part)) {
          nextParts.push(part);
          continue;
        }
        const hasSig = "thoughtSignature" in part || "thought_signature" in part;
        if (part.thought === true) {
          changed = true;
          continue;
        }
        if (hasSig) {
          changed = true;
          const copy: Record<string, unknown> = { ...part };
          delete copy.thoughtSignature;
          delete copy.thought_signature;
          nextParts.push(copy);
        } else {
          nextParts.push(part);
        }
      }
      if (nextParts.length === 0) return { ...entry, parts: [{ text: "" }] };
      return { ...entry, parts: nextParts };
    });
  };

  const out: Record<string, unknown> = { ...parsed };
  if (Array.isArray(out.contents)) {
    out.contents = stripContents(out.contents);
  }
  if (isRecord(out.request) && Array.isArray(out.request.contents)) {
    out.request = { ...out.request, contents: stripContents(out.request.contents) };
  }
  return changed ? new TextEncoder().encode(JSON.stringify(out)) : null;
}

/**
 * Unwrap an Antigravity `v1internal` JSON envelope (`{ response: { candidates, usageMetadata, ... } }`)
 * back into standard Gemini JSON. Non-enveloped payloads (errors, countTokens, etc.) pass through unchanged.
 */
export function unwrapAntigravityJsonBody(text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  if (isRecord(parsed) && isRecord(parsed.response)) {
    return JSON.stringify(parsed.response);
  }
  return text;
}

/**
 * Transform an Antigravity `v1internal:streamGenerateContent?alt=sse` stream so every
 * SSE `data:` event unwraps `{ response: { ... } }` back into standard Gemini SSE payloads.
 */
export function createAntigravitySseUnwrapStream(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  let buffer = "";
  let pendingDataLines: string[] = [];
  let pendingOtherLines: string[] = [];

  const flushEvent = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (pendingDataLines.length === 0 && pendingOtherLines.length === 0) return;

    const outLines: string[] = [...pendingOtherLines];
    if (pendingDataLines.length > 0) {
      const joined = pendingDataLines.join("\n");
      const trimmed = joined.trim();
      const unwrapped = trimmed === "" || trimmed === "[DONE]" ? joined : unwrapAntigravityJsonBody(joined);
      outLines.push(`data: ${unwrapped}`);
    }
    pendingOtherLines = [];
    pendingDataLines = [];

    controller.enqueue(encoder.encode(`${outLines.join("\n")}\n\n`));
  };

  const processLine = (rawLine: string, controller: ReadableStreamDefaultController<Uint8Array>) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      flushEvent(controller);
    } else if (line.startsWith("data:")) {
      pendingDataLines.push(line.slice(5).replace(/^ /, ""));
    } else {
      pendingOtherLines.push(line);
    }
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          if (buffer.length > 0) {
            processLine(buffer, controller);
            buffer = "";
          }
          flushEvent(controller);
          controller.close();
          return;
        }

        buffer += decoder.decode(value, { stream: true });
        let emitted = false;
        let nlIdx = buffer.indexOf("\n");
        while (nlIdx >= 0) {
          const line = buffer.slice(0, nlIdx);
          buffer = buffer.slice(nlIdx + 1);
          const beforeSize = pendingDataLines.length + pendingOtherLines.length;
          processLine(line, controller);
          if (beforeSize > 0 && pendingDataLines.length === 0 && pendingOtherLines.length === 0) {
            emitted = true;
          }
          nlIdx = buffer.indexOf("\n");
        }
        if (emitted) return;
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/** Adapt an Antigravity `v1internal:fetchAvailableModels` response into Gemini or OpenAI models list format. */
export function adaptAntigravityModelsResponse(
  raw: unknown,
  format: "gemini" | "openai" = "gemini",
): Record<string, unknown> {
  const entries: Array<{ id: string; displayName?: string }> = [];
  if (isRecord(raw) && isRecord(raw.models)) {
    for (const [id, info] of Object.entries(raw.models)) {
      const displayName = isRecord(info) && typeof info.displayName === "string" ? info.displayName : undefined;
      entries.push({ id, displayName });
    }
  } else if (isRecord(raw) && Array.isArray(raw.models)) {
    for (const item of raw.models) {
      if (!isRecord(item)) continue;
      const id =
        (typeof item.id === "string" && item.id) ||
        (typeof item.name === "string" && item.name.replace(/^models\//, "")) ||
        undefined;
      if (!id) continue;
      const displayName = typeof item.displayName === "string" ? item.displayName : undefined;
      entries.push({ id, displayName });
    }
  }

  if (format === "openai") {
    return {
      object: "list",
      data: entries.map((e) => ({
        id: e.id,
        object: "model",
        created: 1735689600,
        owned_by: "google",
      })),
    };
  }

  return {
    models: entries.map((e) => ({
      name: e.id.startsWith("models/") ? e.id : `models/${e.id}`,
      displayName: e.displayName ?? e.id,
      supportedGenerationMethods: ["generateContent", "streamGenerateContent", "countTokens"],
    })),
  };
}

function quotaWindowFromFraction(
  name: string,
  label: string,
  remainingFraction: number | undefined,
  resetTime: unknown,
): QuotaWindow | null {
  const resetAt = parseIsoOrEpochTimestamp(resetTime);
  if (remainingFraction === undefined && !resetAt) return null;

  const remainingPercent =
    remainingFraction !== undefined ? clampPercent(remainingFraction <= 1 ? remainingFraction * 100 : remainingFraction) : undefined;
  const usedPercent = remainingPercent !== undefined ? clampPercent(100 - remainingPercent) : undefined;
  const status =
    remainingPercent === undefined
      ? undefined
      : remainingPercent <= 0
        ? "rejected"
        : remainingPercent <= 20
          ? "allowed_warning"
          : "allowed";

  return {
    name,
    label,
    usedPercent,
    remainingPercent,
    resetAt,
    status,
  };
}

function parseRetrieveUserQuotaBuckets(raw: unknown): QuotaWindow[] {
  if (!isRecord(raw) || !Array.isArray(raw.buckets)) return [];
  const windows: QuotaWindow[] = [];
  for (const item of raw.buckets) {
    if (!isRecord(item)) continue;
    const modelId = typeof item.modelId === "string" && item.modelId ? item.modelId : undefined;
    const tokenType = typeof item.tokenType === "string" && item.tokenType ? item.tokenType : undefined;
    const name = modelId ?? tokenType ?? "quota";
    const label = modelId && tokenType ? `${modelId} (${tokenType})` : name;
    const remainingFraction = asFiniteNumber(item.remainingFraction);
    const w = quotaWindowFromFraction(name, label, remainingFraction, item.resetTime);
    if (w) windows.push(w);
  }
  return windows;
}

function parseAvailableModelsQuota(raw: unknown): QuotaWindow[] {
  if (!isRecord(raw) || !isRecord(raw.models)) return [];
  const windows: QuotaWindow[] = [];
  for (const [modelId, info] of Object.entries(raw.models)) {
    if (!isRecord(info) || !isRecord(info.quotaInfo)) continue;
    const qi = info.quotaInfo;
    const label = typeof info.displayName === "string" && info.displayName ? info.displayName : modelId;
    const remainingFraction = asFiniteNumber(qi.remainingFraction);
    const w = quotaWindowFromFraction(modelId, label, remainingFraction, qi.resetTime);
    if (w) windows.push(w);
  }
  return windows;
}

/**
 * Actively poll Antigravity quota stats via `v1internal:retrieveUserQuotaSummary`,
 * falling back to `v1internal:fetchAvailableModels` when summary fails or returns no buckets.
 */
export async function fetchAntigravityUsageStats(
  accessToken: string,
  projectId: string,
  opts: AntigravityQuotaOptions = {},
  fetchFn: FetchLike = defaultFetch,
): Promise<QuotaSnapshot> {
  const base = (opts.baseUrl ?? ANTIGRAVITY_BASE_URL).replace(/\/+$/, "");
  const now = opts.now ?? new Date();
  const payload = JSON.stringify({ project: projectId });

  let windows: QuotaWindow[] = [];
  let firstError: unknown;

  try {
    const summaryReq = new Request(`${base}/v1internal:retrieveUserQuotaSummary`, {
      method: "POST",
      headers: buildAntigravityApiHeaders(accessToken, opts.accountTrack),
      body: payload,
    });
    const summaryRes = await fetchFn(summaryReq);
    if (summaryRes.ok) {
      const data = (await summaryRes.json()) as unknown;
      windows = parseRetrieveUserQuotaBuckets(data);
    } else {
      const errBody = await readResponseErrorText(summaryRes);
      firstError = new ProviderHttpError(
        "antigravity",
        summaryRes.status,
        `Antigravity retrieveUserQuotaSummary failed (HTTP ${summaryRes.status}): ${errBody}`,
        errBody,
      );
    }
  } catch (err) {
    firstError = err;
  }

  if (windows.length === 0) {
    if (opts.singleRequest && firstError) throw firstError;
    const modelsReq = new Request(`${base}/v1internal:fetchAvailableModels`, {
      method: "POST",
      headers: buildAntigravityApiHeaders(accessToken, opts.accountTrack),
      body: payload,
    });
    const modelsRes = await fetchFn(modelsReq);
    if (!modelsRes.ok) {
      if (firstError) throw firstError;
      const errBody = await readResponseErrorText(modelsRes);
      throw new ProviderHttpError(
        "antigravity",
        modelsRes.status,
        `Antigravity fetchAvailableModels failed (HTTP ${modelsRes.status}): ${errBody}`,
        errBody,
      );
    }
    const data = (await modelsRes.json()) as unknown;
    windows = parseAvailableModelsQuota(data);
  }

  const minRemaining = windows.reduce(
    (acc, w) => (w.remainingPercent !== undefined ? Math.min(acc, w.remainingPercent) : acc),
    101,
  );
  const status =
    minRemaining <= 0 ? "rejected" : minRemaining <= 20 ? "allowed_warning" : minRemaining <= 100 ? "allowed" : undefined;

  return {
    status,
    windows,
    fetchedAt: now.toISOString(),
    source: "poll",
  };
}
