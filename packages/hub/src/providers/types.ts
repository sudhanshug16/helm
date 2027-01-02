import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export type ProviderType = "claude" | "codex" | "antigravity" | "openai_compatible";

export type FetchLike = (input: Request) => Promise<Response>;

export const defaultFetch: FetchLike = (req) => fetch(req);

export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
}

export interface OAuthStartSpec {
  authorizeUrl: string;
  redirectUri: string;
  callbackPort: number;
  callbackPath: string;
  state: string;
  codeVerifier: string;
  providerType: ProviderType;
  metadata?: Record<string, unknown>;
}

export interface OAuthAccountTokens {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  expiresAt?: string;
  email?: string;
  accountId?: string;
  projectId?: string;
  planType?: string;
  metadata?: Record<string, unknown>;
}

export interface QuotaWindow {
  name: string;
  label?: string;
  usedPercent?: number;
  remainingPercent?: number;
  resetAt?: string;
  windowSeconds?: number;
  status?: string;
}

export interface QuotaSnapshot {
  planType?: string;
  status?: string;
  windows: QuotaWindow[];
  credits?: {
    hasCredits?: boolean;
    unlimited?: boolean;
    balance?: string | number;
  };
  extraUsage?: {
    enabled?: boolean;
    monthlyLimit?: number;
    usedCredits?: number;
    utilization?: number;
  };
  fetchedAt: string;
  source: "poll" | "headers";
  error?: string;
}

export interface UpstreamForwardPlan {
  url: string;
  method: string;
  headers: Headers;
  body?: Uint8Array | string | null;
  unwrapAntigravitySse?: boolean;
  unwrapAntigravityJson?: boolean;
  bufferCodexSseToJson?: boolean;
  /** The Hub asked for the usage event and the client did not (`askForUsage`). */
  hideUsage?: boolean;
  /** When set, upstream returns `:fetchAvailableModels` which should be adapted to Gemini or OpenAI model-list JSON. */
  adaptAntigravityModelsList?: "gemini" | "openai";
  /** When set, upstream returns ChatGPT Codex `/backend-api/codex/models` which should be adapted to OpenAI model-list JSON. */
  adaptCodexModelsList?: "openai";
  /** Optional local synthetic response (e.g. explicit admin-configured `models` override) that avoids an upstream roundtrip. */
  syntheticResponse?: Response;
}

export type BodyInput = Uint8Array | ArrayBuffer | string | null | undefined;
export type HeadersInput = ConstructorParameters<typeof Headers>[0];

export interface ParsedCallbackInput {
  code: string;
  state?: string;
  error?: string;
  errorDescription?: string;
}

export type CallbackInput =
  | string
  | {
      callbackUrl?: string;
      code?: string;
      state?: string;
      error?: string;
      errorDescription?: string;
    };

/** Structured error thrown when an upstream OAuth or quota endpoint returns a non-2xx HTTP status. */
export class ProviderHttpError extends Error {
  readonly status: number;
  readonly body: string;
  readonly provider: ProviderType;

  constructor(provider: ProviderType, status: number, message: string, body = "") {
    super(message);
    this.name = "ProviderHttpError";
    this.provider = provider;
    this.status = status;
    this.body = body;
  }
}

/** RFC 4648 base64url encoding without padding. */
export function base64UrlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decode base64url (with or without padding) into a UTF-8 string. */
export function base64UrlDecodeUtf8(input: string): string {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + "=".repeat(padLen), "base64").toString("utf8");
}

/** Compute an S256 PKCE code challenge from an existing code verifier. */
export function computePkceChallenge(codeVerifier: string): string {
  return base64UrlEncode(createHash("sha256").update(codeVerifier, "utf8").digest());
}

/**
 * Generate a PKCE S256 verifier + challenge pair.
 * Default 96 random bytes encodes to 128 base64url chars (RFC 7636 max, required by Claude).
 */
export function generatePkcePair(verifierBytes = 96): PkcePair {
  const codeVerifier = base64UrlEncode(randomBytes(verifierBytes));
  return {
    codeVerifier,
    codeChallenge: computePkceChallenge(codeVerifier),
    codeChallengeMethod: "S256",
  };
}

/** Generate a cryptographically random base64url OAuth state token (default 32 bytes). */
export function generateState(byteLength = 32): string {
  return base64UrlEncode(randomBytes(byteLength));
}

function splitCodeHashState(raw: string): { code: string; state?: string } {
  const hashIdx = raw.indexOf("#");
  if (hashIdx === -1) return { code: raw.trim() };
  const code = raw.slice(0, hashIdx).trim();
  const state = raw.slice(hashIdx + 1).trim();
  return state ? { code, state } : { code };
}

function mergeCallbackState(current: string | undefined, next: string | undefined): string | undefined {
  if (!next) return current;
  if (current && current !== next) {
    throw new Error("OAuth state mismatch: conflicting state values in callback input");
  }
  return next;
}

function parseCallbackString(raw: string): ParsedCallbackInput {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Empty OAuth callback input");

  // Full redirect URL: http://localhost:54545/callback?code=...&state=...
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error("Invalid OAuth callback URL");
    }
    const error = parsed.searchParams.get("error")?.trim() || undefined;
    const errorDescription = parsed.searchParams.get("error_description")?.trim() || undefined;
    const rawCode = parsed.searchParams.get("code")?.trim() || "";
    const queryState = parsed.searchParams.get("state")?.trim() || undefined;
    if (error && !rawCode) {
      return { code: "", state: queryState, error, errorDescription };
    }
    if (rawCode) {
      const split = splitCodeHashState(rawCode);
      const state = mergeCallbackState(queryState, split.state);
      return { code: split.code, state, error, errorDescription };
    }
    throw new Error("OAuth callback URL is missing 'code' query parameter");
  }

  // Query string snippet: ?code=...&state=... or code=...&state=...
  if (trimmed.startsWith("?") || (trimmed.includes("=") && (trimmed.includes("code=") || trimmed.includes("error=")))) {
    const params = new URLSearchParams(trimmed.startsWith("?") ? trimmed.slice(1) : trimmed);
    const error = params.get("error")?.trim() || undefined;
    const errorDescription = params.get("error_description")?.trim() || undefined;
    const rawCode = params.get("code")?.trim() || "";
    const queryState = params.get("state")?.trim() || undefined;
    if (error && !rawCode) {
      return { code: "", state: queryState, error, errorDescription };
    }
    if (rawCode) {
      const split = splitCodeHashState(rawCode);
      const state = mergeCallbackState(queryState, split.state);
      return { code: split.code, state, error, errorDescription };
    }
  }

  // Raw `code#state` (Claude manual paste) or bare `code`.
  const split = splitCodeHashState(trimmed);
  if (!split.code) throw new Error("Missing authorization code in OAuth callback input");
  return { code: split.code, state: split.state };
}

/**
 * Parse OAuth callback input from:
 * - a full redirect URL (`http://localhost:.../callback?code=...&state=...`),
 * - a query string (`?code=...&state=...`),
 * - a manual `code#state` paste or bare `code`, or
 * - an object `{ callbackUrl?, code?, state?, error?, errorDescription? }`.
 */
export function parseCallbackInput(input: CallbackInput): ParsedCallbackInput {
  if (typeof input === "string") return parseCallbackString(input);

  let fromUrl: ParsedCallbackInput | undefined;
  if (input.callbackUrl && input.callbackUrl.trim()) {
    fromUrl = parseCallbackString(input.callbackUrl);
  }

  let code = fromUrl?.code ?? "";
  let state = fromUrl?.state;
  const error = input.error?.trim() || fromUrl?.error;
  const errorDescription = input.errorDescription?.trim() || fromUrl?.errorDescription;

  if (input.code && input.code.trim()) {
    const raw = input.code.trim();
    if (/^https?:\/\//i.test(raw) || raw.startsWith("?")) {
      const parsed = parseCallbackString(raw);
      code = parsed.code;
      state = mergeCallbackState(state, parsed.state);
    } else {
      const split = splitCodeHashState(raw);
      code = split.code;
      state = mergeCallbackState(state, split.state);
    }
  }

  const explicitState = input.state?.trim() || undefined;
  state = mergeCallbackState(state, explicitState);

  if (error && !code) {
    return { code: "", state, error, errorDescription };
  }
  if (!code) {
    throw new Error("Missing authorization code in OAuth callback input");
  }
  return { code, state, error, errorDescription };
}

/**
 * Per-account singleflight async lock so concurrent requests hitting an expired
 * rotating refresh token (Claude / Codex) execute the refresh ONCE and share
 * the resulting promise instead of racing and double-spending a single-use token.
 */
export class SingleflightRefreshLock {
  private readonly inflight = new Map<string, Promise<unknown>>();

  run<T>(accountKey: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(accountKey);
    if (existing) return existing as Promise<T>;

    const promise = Promise.resolve()
      .then(fn)
      .finally(() => {
        if (this.inflight.get(accountKey) === promise) {
          this.inflight.delete(accountKey);
        }
      });

    this.inflight.set(accountKey, promise);
    return promise;
  }

  get size(): number {
    return this.inflight.size;
  }
}

/** Client headers never forwarded upstream (hub credentials, hop-by-hop, and caller vendor identity headers). */
export const STRIPPED_REQUEST_HEADERS: readonly string[] = [
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "api-subscription-key",
  "x-management-key",
  "x-helm-chat",
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "keep-alive",
  "cookie",
  "accept-encoding",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "upgrade",
];

/**
 * Incoming vendor account, organization, workspace, and project headers stripped for all four
 * provider types (`claude`, `codex`, `antigravity`, `openai_compatible`) before the Hub attaches
 * the chosen pool account's own identity headers.
 */
export const STRIPPED_VENDOR_IDENTITY_HEADERS: readonly string[] = [
  // OpenAI / Codex / OpenAI-compatible
  "openai-organization",
  "openai-project",
  "openai-account",
  "x-openai-organization",
  "x-openai-project",
  // Anthropic / Claude
  "anthropic-organization",
  "anthropic-organization-id",
  "anthropic-workspace-id",
  "anthropic-account-id",
  "x-anthropic-organization",
  "x-anthropic-organization-id",
  "x-anthropic-workspace-id",
  "x-anthropic-account-id",
  // Google / Gemini / Antigravity
  "x-goog-user-project",
  "x-goog-project-id",
  "x-goog-quota-user",
  "x-cloud-project",
  "x-aicode-account-track",
  // Generic account / organization / workspace / project selectors
  "x-organization-id",
  "x-account-id",
  "x-workspace-id",
  "x-project-id",
];

/** Incoming vendor identity header prefixes stripped for all provider types before pool headers are set. */
export const STRIPPED_VENDOR_IDENTITY_PREFIXES: readonly string[] = [
  "chatgpt-",
];

/** Strip all hub credential, hop-by-hop, and caller vendor account/org/project headers in place. */
export function stripIncomingRequestHeaders(headers: Headers): Headers {
  for (const name of STRIPPED_REQUEST_HEADERS) headers.delete(name);
  for (const name of STRIPPED_VENDOR_IDENTITY_HEADERS) headers.delete(name);
  for (const name of [...headers.keys()]) {
    const lower = name.toLowerCase();
    if (STRIPPED_VENDOR_IDENTITY_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
      headers.delete(name);
    }
  }
  return headers;
}

/** Clone incoming headers while stripping client auth, hop-by-hop, and vendor account/org/project headers. */
export function cloneSanitizedHeaders(incoming?: HeadersInput): Headers {
  return stripIncomingRequestHeaders(new Headers(incoming));
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export function asFiniteNumber(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const parsed = Number(v);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

export function clampPercent(value: number): number {
  const clamped = Math.min(100, Math.max(0, value));
  return Math.round(clamped * 100) / 100;
}

export function parseIsoOrEpochTimestamp(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) {
        const ms = n > 1e12 ? n : n * 1000;
        return new Date(ms).toISOString();
      }
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return undefined;
}

export function expiresAtFromSeconds(expiresIn: unknown, nowMs = Date.now()): string | undefined {
  const sec = asFiniteNumber(expiresIn);
  if (sec === undefined || sec <= 0) return undefined;
  return new Date(nowMs + sec * 1000).toISOString();
}

export function decodeBodyToText(body: BodyInput): string | null {
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  return new TextDecoder().decode(new Uint8Array(body));
}

export function normalizeBodyBytes(body: BodyInput): Uint8Array | string | null {
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return body;
  return new Uint8Array(body);
}

function constantTimeStateEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export function validateOAuthState(parsed: ParsedCallbackInput, expectedState?: string): void {
  if (parsed.error) {
    const detail = parsed.errorDescription ? `: ${parsed.errorDescription}` : "";
    throw new Error(`OAuth callback error (${parsed.error})${detail}`);
  }
  if (expectedState) {
    if (!parsed.state) {
      throw new Error("Missing OAuth state in callback input");
    }
    if (!constantTimeStateEquals(parsed.state, expectedState)) {
      throw new Error("OAuth state mismatch");
    }
  }
}

export async function readResponseErrorText(res: Response): Promise<string> {
  try {
    const text = await res.text();
    return text.trim().slice(0, 500);
  } catch {
    return "";
  }
}
