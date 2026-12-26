import type { HubProviderType } from "@helm/protocol";
import type { Context } from "hono";
import type { z } from "zod";
import type { HubAuth } from "./auth";
import type { HubStore, HubUser } from "./db";

export const HUB_VERSION = "0.1.0";

export type FetchLike = (input: Request) => Promise<Response>;

/** Upstream providers the proxy can forward to. */
export const PROXY_PROVIDERS = ["anthropic", "openai", "gemini", "openrouter", "sarvam", "groq"] as const;
export type ProxyProvider = (typeof PROXY_PROVIDERS)[number];

export const isProxyProvider = (value: string): value is ProxyProvider => (PROXY_PROVIDERS as readonly string[]).includes(value);

/** LLM providers delegated to CLIProxyAPI when `HELM_HUB_CLIPROXY_PROVIDERS` is not set. */
export const DEFAULT_CLIPROXY_PROVIDERS: readonly ProxyProvider[] = ["anthropic", "openai", "gemini"];

/**
 * Optional CLIProxyAPI (`router-for-me/CLIProxyAPI`) upstream. When `url` is
 * set, `/proxy/llm/<provider>/*` calls for the listed providers go to
 * `${url}<suffix>` with `apiKey` instead of the vendor API with a vendor key.
 * Hub auth, `allowedProviders`, quotas, and metering are unchanged.
 */
export interface CliProxyConfig {
  /** Base URL, e.g. `http://cliproxyapi:8317` (`HELM_HUB_CLIPROXY_URL`). */
  url?: string;
  /** A client key from CLIProxyAPI's `api-keys` list (`HELM_HUB_CLIPROXY_KEY`). */
  apiKey?: string;
  /** Plaintext management key, only used for `/v0/management` status checks (`HELM_HUB_CLIPROXY_MANAGEMENT_KEY`). */
  managementKey?: string;
  /** LLM providers to delegate (`HELM_HUB_CLIPROXY_PROVIDERS`, comma-separated); default anthropic, openai, gemini. */
  providers?: ProxyProvider[];
}

/** `CliProxyConfig` after env fallback + normalisation. `url` is undefined when delegation is off. */
export interface ResolvedCliProxy {
  url: string | undefined;
  apiKey: string | undefined;
  managementKey: string | undefined;
  providers: ProxyProvider[];
}

/** In-memory pending admin OAuth login session for connecting a native provider account. */
export interface HubOAuthSession {
  sessionId: string;
  providerId: string;
  providerSlug: string;
  providerType: HubProviderType;
  state: string;
  codeVerifier: string;
  redirectUri: string;
  callbackPort: number;
  callbackPath: string;
  authorizeUrl: string;
  label?: string;
  metadata?: Record<string, unknown>;
  createdAt: number;
  expiresAt: number;
}

/** Shared state every route module receives. */
export interface HubContext {
  store: HubStore;
  auth: HubAuth;
  dataDir: string;
  reposDir: string;
  /** Public base URL (no trailing slash) used in webhook / git URLs; mutable so `listen()` can fill it in. */
  publicUrl: string;
  orgHookToken: string;
  upstreamKeys: Partial<Record<ProxyProvider, string>>;
  upstreamBases: Partial<Record<ProxyProvider, string>>;
  cliProxy: ResolvedCliProxy;
  fetch: FetchLike;
  /** Whether non-admin users may push to `org/shared.git`. */
  orgRepoWritable: boolean;
  /** Max accepted webhook body, bytes. */
  maxWebhookBytes: number;
  /** Max accepted clip video upload (`POST /api/clips`), bytes. */
  maxClipBytes: number;
  log: (message: string) => void;
  /** Pending admin OAuth sessions keyed by `sessionId`. Lazily created via `getOAuthSessions(ctx)`. */
  oauthSessions?: Map<string, HubOAuthSession>;
}

/** Return (and lazily initialize) the in-memory OAuth session map on `ctx`, pruning expired entries. */
export function getOAuthSessions(ctx: HubContext, nowMs: number = Date.now()): Map<string, HubOAuthSession> {
  if (!ctx.oauthSessions) ctx.oauthSessions = new Map();
  for (const [id, session] of ctx.oauthSessions) {
    if (session.expiresAt <= nowMs) ctx.oauthSessions.delete(id);
  }
  return ctx.oauthSessions;
}

/** True when `/proxy/<kind>/<provider>` should go to CLIProxyAPI instead of the vendor API. Dictation always stays direct. */
export const delegatesToCliProxy = (ctx: HubContext, kind: "llm" | "dictation", provider: ProxyProvider): boolean =>
  kind === "llm" && ctx.cliProxy.url !== undefined && ctx.cliProxy.providers.includes(provider);

export const webhookBaseUrl =(ctx: HubContext, user: HubUser): string => `${ctx.publicUrl}/hooks/${user.webhookToken}`;
export const orgWebhookBaseUrl = (ctx: HubContext): string => `${ctx.publicUrl}/hooks/org/${ctx.orgHookToken}`;
export const gitUserRepoUrl = (ctx: HubContext, userId: string): string => `${ctx.publicUrl}/git/users/${userId}.git`;
export const gitOrgRepoUrl = (ctx: HubContext): string => `${ctx.publicUrl}/git/org/shared.git`;

/** Parse a JSON request body against `schema`, or produce a 400 response. */
export async function parseJsonBody<S extends z.ZodType>(
  c: Context,
  schema: S,
): Promise<{ ok: true; data: z.output<S> } | { ok: false; response: Response }> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return { ok: false, response: c.json({ error: "request body must be JSON" }, 400) };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, response: c.json({ error: "invalid request body", issues: parsed.error.issues }, 400) };
  }
  return { ok: true, data: parsed.data };
}

/** Parse a non-negative integer query param with a default and an optional cap. */
export function intParam(value: string | undefined, fallback: number, max?: number): number {
  const n = value === undefined ? Number.NaN : Number.parseInt(value, 10);
  const v = Number.isFinite(n) && n >= 0 ? n : fallback;
  return max === undefined ? v : Math.min(v, max);
}
