import {
  HUB_API_KEY_PROVIDER_TYPES,
  HubProviderConfigSchema,
  HubProviderSlugSchema,
  HubProviderTypeSchema,
  type HubProviderAccess,
  type HubProviderList,
  type ProviderQuotaSnapshot,
  type ProviderQuotaWindow,
} from "@helm/protocol";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { constantTimeEquals, isAdmin, requireUser, stoppedMeanwhile, type HubEnv } from "../auth";
import { getOAuthSessions, parseJsonBody, sameServer, type HubContext, type HubOAuthSession } from "../context";
import {
  newHubId,
  sanitizeProviderAccount,
  type HubProvider,
  type HubProviderAccount,
  type HubUser,
  type RollingBudgetCheckResult,
} from "../db";
import { estimateCacheSavingsUsd, estimateCostUsd } from "../pricing";
import {
  adaptAntigravityModelsResponse,
  adaptCodexModelsResponse,
  ANTIGRAVITY_FALLBACK_BASE_URL,
  bufferCodexSseResponse,
  buildAntigravityForwardRequest,
  buildClaudeApiKeyRequest,
  buildClaudeForwardRequest,
  buildCodexApiKeyRequest,
  buildCodexForwardRequest,
  buildOpenAiCompatForwardRequest,
  createAntigravitySseUnwrapStream,
  discoverAntigravityProject,
  exchangeAntigravityOAuth,
  exchangeClaudeOAuth,
  exchangeCodexOAuth,
  extractAntigravityThinkingLevel,
  fetchAntigravityAvailableModelIds,
  fetchAntigravityUsageStats,
  fetchClaudeUsageStats,
  fetchCodexUsageStats,
  isForeignReasoningError,
  isOutOfCreditError,
  isSubscriptionProvider,
  isTokenExpiringSoon,
  parseAntigravityActionModel,
  parseCallbackInput,
  parseClaudeRateLimitHeaders,
  parseCodexRateLimitHeaders,
  providerAccess,
  providerLabel,
  ProviderHttpError,
  refreshAntigravityToken,
  refreshClaudeToken,
  refreshCodexToken,
  resolveAntigravityModelCandidate,
  SingleflightRefreshLock,
  startAntigravityOAuth,
  startClaudeOAuth,
  startCodexOAuth,
  unwrapAntigravityJsonBody,
  userBudgetAccess,
  withoutEncryptedReasoning,
  type AntigravityAccountTrack,
  type AntigravityClientVariant,
  type QuotaSnapshot,
  type UpstreamForwardPlan,
} from "../providers";
import {
  accumulateUsage,
  allowedVendors,
  budgetExceededResponse,
  DEFAULT_UPSTREAM_BASES,
  headerServiceTier,
  inspectRequest,
  newUsageAccumulator,
  setBudgetHeaders,
  sseUsageTap,
  STRIPPED_RESPONSE_HEADERS,
  type UsageAccumulator,
} from "./proxy";

/**
 * Built-in native provider routes:
 *
 * - Explicit provider-in-URL proxy: `ALL /p/:slug` and `ALL /p/:slug/*`
 * - Public/member provider discovery: `GET /api/providers`
 * - Admin provider CRUD, OAuth login, account management, and live quota stats:
 *   `/api/admin/providers`, `/api/admin/providers/stats`, `/api/admin/providers/:id/...`
 */

const OAUTH_SESSION_TTL_MS = 15 * 60_000;
const DEFAULT_COOLDOWN_MS = 60_000;
/** A key without credit is tried again after this, as somebody may have paid. */
const OUT_OF_CREDIT_COOLDOWN_MS = 10 * 60_000;
const STATS_CACHE_TTL_MS = 60_000;

const CreateProviderBodySchema = z.object({
  slug: HubProviderSlugSchema,
  name: z.string().trim().min(1).max(120).optional(),
  type: HubProviderTypeSchema,
  enabled: z.boolean().default(true),
  config: HubProviderConfigSchema.optional(),
});

const PatchProviderBodySchema = z.object({
  slug: HubProviderSlugSchema.optional(),
  name: z.string().trim().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
  config: HubProviderConfigSchema.optional(),
});

const OAuthStartBodySchema = z.object({
  label: z.string().trim().max(120).optional(),
  clientVariant: z.enum(["consumer", "unified"]).optional(),
  redirectUri: z.url().optional(),
});

const OAuthCompleteBodySchema = z.object({
  sessionId: z.string().trim().min(1),
  callbackUrl: z.string().trim().optional(),
  code: z.string().trim().optional(),
  state: z.string().trim().optional(),
  label: z.string().trim().max(120).optional(),
});

const CreateKeyAccountBodySchema = z.object({
  label: z.string().trim().max(120).optional(),
  apiKey: z.string().trim().min(8).max(512).regex(/^\S+$/, "an API key has no spaces"),
});

const PatchAccountBodySchema = z.object({
  label: z.string().trim().max(120).optional(),
  disabled: z.boolean().optional(),
  clearCooldown: z.boolean().optional(),
});

/** Check whether `user.allowedProviders` permits access to a native `/p/:slug` provider. */
export function isProviderAllowedForUser(user: HubUser, provider: Pick<HubProvider, "slug" | "type">): boolean {
  if (user.allowedProviders.length === 0) return true;
  const accepted = new Set([
    "*",
    provider.slug,
    provider.type,
    `llm:${provider.slug}`,
    `llm/${provider.slug}`,
    `llm:${provider.type}`,
    `llm/${provider.type}`,
    `p:${provider.slug}`,
    `p/${provider.slug}`,
  ]);
  return user.allowedProviders.some((p) => accepted.has(p));
}

function getAntigravityVariant(provider: HubProvider, account?: HubProviderAccount): AntigravityClientVariant {
  if (account?.metadata.clientVariant === "unified" || provider.config.clientVariant === "unified") {
    return "unified";
  }
  return "consumer";
}

function getAntigravityTrack(account: HubProviderAccount): AntigravityAccountTrack | undefined {
  if (account.metadata.accountTrack === "business") return "business";
  if (account.metadata.accountTrack === "consumer") return "consumer";
  return undefined;
}

function getAntigravityOAuthCredentials(provider: HubProvider): { clientId?: string; clientSecret?: string } {
  return {
    ...(provider.config.oauthClientId ? { clientId: provider.config.oauthClientId } : {}),
    ...(provider.config.oauthClientSecret ? { clientSecret: provider.config.oauthClientSecret } : {}),
  };
}

/** Merge a newly observed quota snapshot (e.g. from passive response headers) without discarding cached fields. */
export function mergeQuotaSnapshot(
  existing: ProviderQuotaSnapshot | null,
  incoming: QuotaSnapshot,
): ProviderQuotaSnapshot {
  let windows: ProviderQuotaWindow[];
  if (incoming.source === "poll" && incoming.windows.length > 0) {
    windows = incoming.windows;
  } else {
    const merged = new Map<string, ProviderQuotaWindow>();
    for (const w of existing?.windows ?? []) merged.set(w.name, w);
    for (const w of incoming.windows) merged.set(w.name, { ...(merged.get(w.name) ?? {}), ...w });
    windows = [...merged.values()];
  }

  return {
    ...(incoming.planType ?? existing?.planType ? { planType: incoming.planType ?? existing?.planType } : {}),
    ...(incoming.status ?? existing?.status ? { status: incoming.status ?? existing?.status } : {}),
    windows,
    ...(incoming.credits || existing?.credits
      ? { credits: { ...(existing?.credits ?? {}), ...(incoming.credits ?? {}) } }
      : {}),
    ...(incoming.extraUsage || existing?.extraUsage
      ? { extraUsage: { ...(existing?.extraUsage ?? {}), ...(incoming.extraUsage ?? {}) } }
      : {}),
    fetchedAt: incoming.fetchedAt,
    source: incoming.source,
    ...(incoming.error ? { error: incoming.error } : {}),
  };
}

/** Compute an ISO cooldown deadline from an upstream HTTP 429 `Retry-After` header (default 60s). */
function computeCooldownUntil(headers: Headers, nowMs = Date.now()): string {
  const retryAfter = headers.get("retry-after")?.trim();
  let delayMs = DEFAULT_COOLDOWN_MS;
  if (retryAfter) {
    if (/^\d+(?:\.\d+)?$/.test(retryAfter)) {
      const secs = Number(retryAfter);
      if (Number.isFinite(secs) && secs > 0) {
        delayMs = Math.max(5_000, Math.min(3_600_000, Math.ceil(secs * 1000)));
      }
    } else {
      const targetMs = Date.parse(retryAfter);
      if (Number.isFinite(targetMs) && targetMs > nowMs) {
        delayMs = Math.max(5_000, Math.min(3_600_000, targetMs - nowMs));
      }
    }
  }
  return new Date(nowMs + delayMs).toISOString();
}

/** The conversation a request belongs to, as Claude Code and the Codex CLI name it. */
const sessionOf = (headers: Headers): string | undefined =>
  (headers.get("x-claude-code-session-id") ?? headers.get("session-id") ?? headers.get("session_id"))?.slice(0, 200) || undefined;

const MAX_REMEMBERED_SESSIONS = 5_000;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Parse an optional JSON body (treating empty body as `{}`). */
async function parseOptionalJsonBody<S extends z.ZodType>(
  c: Context,
  schema: S,
): Promise<{ ok: true; data: z.output<S> } | { ok: false; response: Response }> {
  const text = await c.req.text();
  const stopped = stoppedMeanwhile(c);
  if (stopped) return { ok: false, response: stopped };
  if (!text.trim()) {
    const parsed = schema.safeParse({});
    if (!parsed.success) return { ok: false, response: c.json({ error: "invalid request body", issues: parsed.error.issues }, 400) };
    return { ok: true, data: parsed.data };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, response: c.json({ error: "request body must be JSON" }, 400) };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, response: c.json({ error: "invalid request body", issues: parsed.error.issues }, 400) };
  }
  return { ok: true, data: parsed.data };
}

export function providerRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();
  const admin = ctx.auth.requireAdmin();
  const look = ctx.auth.requireAdmin({ changes: false });
  /** Per-HubServer singleflight refresh lock so concurrent requests never double-spend rotating refresh tokens. */
  const refreshLock = new SingleflightRefreshLock();
  /**
   * Account that served each conversation last. Staying with it keeps the vendor's prompt cache, and lets OpenAI read
   * the encrypted reasoning it sent back earlier.
   */
  const sessionAccounts = new Map<string, string>();
  const rememberSession = (key: string | undefined, accountId: string) => {
    if (!key) return;
    sessionAccounts.delete(key);
    sessionAccounts.set(key, accountId);
    if (sessionAccounts.size > MAX_REMEMBERED_SESSIONS) sessionAccounts.delete(sessionAccounts.keys().next().value!);
  };

  /**
   * Refuse a request in words the chat can show. The clients are told not to try again: Claude Code obeys
   * `x-should-retry`, and the Codex CLI stops only for `usage_limit_reached` (any other 429 makes it wait for the whole
   * `Retry-After` without a word).
   */
  function refuse(c: Context<HubEnv>, provider: HubProvider, access: HubProviderAccess, check?: RollingBudgetCheckResult): Response {
    c.header("x-should-retry", "false");
    const limit = access.state === "budget_used" || access.state === "busy";
    if (limit && provider.type === "codex") {
      return c.json({
        error: {
          type: "usage_limit_reached",
          message: access.message,
          ...(access.resetAt ? { resets_at: Math.floor(Date.parse(access.resetAt) / 1000) } : {}),
        },
      }, 429);
    }
    if (check && !check.allowed) return budgetExceededResponse(c, check);
    if (limit && access.resetAt) c.header("Retry-After", String(Math.max(1, Math.ceil((Date.parse(access.resetAt) - Date.now()) / 1000))));
    return c.json({ type: "error", error: { type: `hub_${access.state}`, message: access.message, resetAt: access.resetAt } }, limit ? 429 : 503);
  }

  // -- shared account refresh & quota polling helpers ------------------------

  async function refreshAccountTokens(
    provider: HubProvider,
    account: HubProviderAccount,
    opts: { force?: boolean; staleAccessToken?: string } = {},
  ): Promise<HubProviderAccount> {
    return refreshLock.run(account.id, async () => {
      const latest = ctx.store.getProviderAccount(account.id);
      if (!latest) throw new Error(`provider account '${account.id}' no longer exists`);

      // If a concurrent request already refreshed past the stale token, reuse it instead of spending the new rotating refresh token.
      const alreadyRotated = opts.staleAccessToken !== undefined && latest.accessToken !== opts.staleAccessToken;
      if ((alreadyRotated || !opts.force) && !isTokenExpiringSoon(latest.expiresAt)) {
        return latest;
      }
      if (!latest.refreshToken) {
        throw new Error("account has no refresh token");
      }

      try {
        const refreshed =
          provider.type === "claude"
            ? await refreshClaudeToken(latest.refreshToken, ctx.fetch)
            : provider.type === "codex"
              ? await refreshCodexToken(latest.refreshToken, ctx.fetch)
              : await refreshAntigravityToken(
                  latest.refreshToken,
                  {
                    clientVariant: getAntigravityVariant(provider, latest),
                    accountTrack: getAntigravityTrack(latest),
                    ...getAntigravityOAuthCredentials(provider),
                  },
                  ctx.fetch,
                );

        const updated = ctx.store.updateProviderAccountTokens(latest.id, {
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken ?? latest.refreshToken,
          idToken: refreshed.idToken ?? latest.idToken,
          expiresAt: refreshed.expiresAt ?? latest.expiresAt,
          email: refreshed.email ?? latest.email,
          accountId: refreshed.accountId ?? latest.accountId,
          planType: refreshed.planType ?? latest.planType,
          metadata: refreshed.metadata,
          clearError: true,
        });
        if (!updated) throw new Error(`provider account '${latest.id}' disappeared after refresh`);
        return updated;
      } catch (err) {
        const msg = `token refresh failed: ${errorMessage(err)}`;
        ctx.store.markProviderAccountError(latest.id, msg);
        throw err;
      }
    });
  }

  async function ensureAntigravityProject(account: HubProviderAccount): Promise<HubProviderAccount> {
    if (account.projectId) return account;
    const track = getAntigravityTrack(account);
    const info = await discoverAntigravityProject(
      account.accessToken,
      { accountTrack: track, pollIntervalMs: 100 },
      ctx.fetch,
    );
    const updated = ctx.store.updateProviderAccountTokens(account.id, {
      projectId: info.projectId,
      planType: info.planType ?? account.planType,
      metadata: {
        ...(info.currentTier ? { currentTier: info.currentTier } : {}),
        ...(info.paidTier ? { paidTier: info.paidTier } : {}),
      },
    });
    return updated ?? { ...account, projectId: info.projectId };
  }

  async function pollAccountQuota(
    provider: HubProvider,
    account: HubProviderAccount,
    opts: { force?: boolean; maxAgeMs?: number } = {},
  ): Promise<HubProviderAccount> {
    if (account.kind !== "subscription" || account.disabled) return account;
    const maxAgeMs = opts.maxAgeMs ?? STATS_CACHE_TTL_MS;
    if (!opts.force && account.quota && account.quotaUpdatedAt && !account.quota.error) {
      const age = Date.now() - Date.parse(account.quotaUpdatedAt);
      if (Number.isFinite(age) && age < maxAgeMs) return account;
    }

    let current = account;
    try {
      if (isTokenExpiringSoon(current.expiresAt) && current.refreshToken) {
        current = await refreshAccountTokens(provider, current, { staleAccessToken: current.accessToken });
      }

      const fetchSnapshot = async (acct: HubProviderAccount): Promise<QuotaSnapshot> => {
        if (provider.type === "claude") {
          return fetchClaudeUsageStats(acct.accessToken, ctx.fetch);
        }
        if (provider.type === "codex") {
          return fetchCodexUsageStats(acct.accessToken, acct.accountId ?? undefined, ctx.fetch);
        }
        const withProject = await ensureAntigravityProject(acct);
        current = withProject;
        const track = getAntigravityTrack(withProject);
        try {
          return await fetchAntigravityUsageStats(withProject.accessToken, withProject.projectId!, { accountTrack: track }, ctx.fetch);
        } catch (err) {
          if (err instanceof ProviderHttpError && err.status < 500 && err.status !== 429) throw err;
          return fetchAntigravityUsageStats(
            withProject.accessToken,
            withProject.projectId!,
            { accountTrack: track, baseUrl: ANTIGRAVITY_FALLBACK_BASE_URL },
            ctx.fetch,
          );
        }
      };

      let snapshot: QuotaSnapshot;
      try {
        snapshot = await fetchSnapshot(current);
      } catch (err) {
        if (err instanceof ProviderHttpError && err.status === 401 && current.refreshToken) {
          current = await refreshAccountTokens(provider, current, { force: true, staleAccessToken: current.accessToken });
          snapshot = await fetchSnapshot(current);
        } else {
          throw err;
        }
      }

      const merged = mergeQuotaSnapshot(current.quota, snapshot);
      return ctx.store.updateProviderAccountQuota(current.id, merged, merged.fetchedAt) ?? current;
    } catch (err) {
      const msg = errorMessage(err);
      const errorSnap: ProviderQuotaSnapshot = {
        ...(current.quota ?? { windows: [] }),
        fetchedAt: new Date().toISOString(),
        source: "poll",
        error: msg,
      };
      return ctx.store.updateProviderAccountQuota(current.id, errorSnap, errorSnap.fetchedAt) ?? current;
    }
  }

  // -- usage recording helper for `/p/:slug` ---------------------------------

  function recordNativeUsage(
    user: HubUser,
    provider: HubProvider,
    accountId: string | null,
    acc: UsageAccumulator,
    t: { statusCode: number; startedAt: number; ttftMs: number | null },
  ): void {
    try {
      const inputTokens = Math.round(acc.inputTokens);
      const outputTokens = Math.round(acc.outputTokens);
      const cacheReadTokens = Math.round(acc.cacheReadTokens);
      const cacheWriteTokens = Math.round(acc.cacheWriteTokens);
      const costInput = {
        provider: provider.type,
        model: acc.model,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        audioSeconds: acc.audioSeconds,
        reportedCostUsd: acc.reportedCostUsd,
      };
      ctx.store.logUsage({
        userId: user.id,
        kind: "llm",
        provider: provider.slug,
        accountId,
        model: acc.model,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        reasoningTokens: Math.round(acc.reasoningTokens),
        audioSeconds: acc.audioSeconds,
        estimatedCostUsd: estimateCostUsd(costInput),
        estimatedCacheSavingsUsd: estimateCacheSavingsUsd(costInput),
        serviceTier: acc.serviceTier,
        upstream: `native:${provider.type}`,
        statusCode: t.statusCode,
        latencyMs: Date.now() - t.startedAt,
        ttftMs: t.ttftMs,
      });
    } catch (err) {
      ctx.log(`failed to log native proxy usage for ${user.id}: ${errorMessage(err)}`);
    }
  }

  // -- explicit provider-in-URL proxy: `ALL /p/:slug` & `ALL /p/:slug/*` -----

  async function forwardNativeProvider(c: Context<HubEnv>): Promise<Response> {
    const user = requireUser(c);
    if (user instanceof Response) return user;

    const slug = c.req.param("slug") ?? "";
    const provider = slug ? ctx.store.getProviderBySlug(slug) : null;
    if (!provider) return c.json({ error: `provider '${slug}' not found` }, 404);
    if (!provider.enabled) return refuse(c, provider, providerAccess(ctx.store, user, provider));

    if (!isProviderAllowedForUser(user, provider)) {
      return c.json({ error: `provider '${provider.slug}' is not allowed for this user` }, 403);
    }

    const budgetCheck = ctx.store.checkUserRollingBudget(user);
    const budgetAccess = userBudgetAccess(ctx.store, user, budgetCheck);
    if (!budgetCheck.allowed || budgetAccess.state !== "ready") return refuse(c, provider, budgetAccess, budgetCheck);
    const access = providerAccess(ctx.store, user, provider);
    if (access.state !== "ready") return refuse(c, provider, access);

    const incoming = new URL(c.req.url);
    const rest = incoming.pathname.replace(/^\/p\/[^/]+/, "") || "/";
    const searchParams = new URLSearchParams(incoming.search);
    searchParams.delete("key");
    const search = searchParams.toString();

    const req = c.req.raw;
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const bodyBuf = hasBody ? await req.arrayBuffer() : null;
    let bodyBytes = bodyBuf ? new Uint8Array(bodyBuf) : null;
    const requested = await inspectRequest(provider.type, rest, req, bodyBuf);
    const stopped = stoppedMeanwhile(c);
    if (stopped) return stopped;
    const acc = newUsageAccumulator(requested.model, requested.serviceTier);
    const startedAt = Date.now();
    const upstreamTag = `native:${provider.type}`;

    const attachHubHeaders = (headers: Headers): Headers => {
      headers.set("x-helm-hub-provider", provider.slug);
      headers.set("x-helm-hub-upstream", upstreamTag);
      setBudgetHeaders(headers, budgetCheck.status);
      return headers;
    };

    const isModelDiscoveryRequest =
      (req.method.toUpperCase() === "GET" || req.method.toUpperCase() === "HEAD") &&
      /^\/(?:v1\/|v1beta\/|codex\/)?models(?:\/[^:]*)?$/i.test(rest.replace(/\/+$/, "") || "/");

    const finalizeResponse = async (
      upstream: Response,
      plan: UpstreamForwardPlan,
      accountId: string | null,
    ): Promise<Response> => {
      acc.serviceTier = headerServiceTier(upstream.headers) || acc.serviceTier;
      const outHeaders = new Headers(upstream.headers);
      for (const h of STRIPPED_RESPONSE_HEADERS) outHeaders.delete(h);
      attachHubHeaders(outHeaders);

      // 1. Live models catalog adaptation (Antigravity `:fetchAvailableModels` or Codex `/backend-api/codex/models`).
      if (plan.adaptAntigravityModelsList || plan.adaptCodexModelsList) {
        const ttftMs = Date.now() - startedAt;
        const text = await upstream.text();
        if (!isModelDiscoveryRequest) {
          recordNativeUsage(user, provider, accountId, acc, { statusCode: upstream.status, startedAt, ttftMs });
        }
        if (upstream.ok) {
          try {
            const parsed = JSON.parse(text);
            const adapted = plan.adaptAntigravityModelsList
              ? adaptAntigravityModelsResponse(parsed, plan.adaptAntigravityModelsList)
              : adaptCodexModelsResponse(parsed);
            outHeaders.set("content-type", "application/json; charset=utf-8");
            return new Response(JSON.stringify(adapted), { status: upstream.status, headers: outHeaders });
          } catch {
            // Fall through with original text if upstream returned unexpected payload.
          }
        }
        return new Response(text, { status: upstream.status, statusText: upstream.statusText, headers: outHeaders });
      }

      // 2. Codex non-streaming callers: buffer mandatory SSE back into a single JSON response.
      if (plan.bufferCodexSseToJson) {
        const buffered = await bufferCodexSseResponse(upstream);
        const ttftMs = Date.now() - startedAt;
        const text = await buffered.text();
        try {
          accumulateUsage(acc, JSON.parse(text));
        } catch {
          // non-JSON body
        }
        recordNativeUsage(user, provider, accountId, acc, { statusCode: buffered.status, startedAt, ttftMs });
        const bufferedHeaders = new Headers(buffered.headers);
        for (const h of STRIPPED_RESPONSE_HEADERS) bufferedHeaders.delete(h);
        bufferedHeaders.set("content-type", "application/json; charset=utf-8");
        attachHubHeaders(bufferedHeaders);
        return new Response(text, { status: buffered.status, statusText: buffered.statusText, headers: bufferedHeaders });
      }

      const contentType = (upstream.headers.get("content-type") ?? "").toLowerCase();

      // 3. Streaming SSE passthrough (with optional Antigravity `v1internal` envelope unwrapping).
      if (contentType.includes("text/event-stream") && upstream.body) {
        const sourceStream = plan.unwrapAntigravitySse ? createAntigravitySseUnwrapStream(upstream.body) : upstream.body;
        const decoder = new TextDecoder();
        const tap = sseUsageTap((v) => accumulateUsage(acc, v));
        const reader = sourceStream.getReader();
        let ttftMs: number | null = null;
        let logged = false;
        const finish = () => {
          if (logged) return;
          logged = true;
          tap.push(decoder.decode());
          tap.end();
          recordNativeUsage(user, provider, accountId, acc, { statusCode: upstream.status, startedAt, ttftMs });
        };
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            let chunk: Awaited<ReturnType<typeof reader.read>>;
            try {
              chunk = await reader.read();
            } catch (err) {
              finish();
              controller.error(err);
              return;
            }
            if (chunk.done) {
              finish();
              controller.close();
              return;
            }
            if (ttftMs === null) ttftMs = Date.now() - startedAt;
            controller.enqueue(chunk.value);
            tap.push(decoder.decode(chunk.value, { stream: true }));
          },
          cancel(reason) {
            finish();
            return reader.cancel(reason);
          },
        });
        outHeaders.set("cache-control", "no-cache");
        outHeaders.set("x-accel-buffering", "no");
        return new Response(stream, { status: upstream.status, statusText: upstream.statusText, headers: outHeaders });
      }

      // 4. Non-streaming JSON (with optional Antigravity `v1internal` envelope unwrapping).
      const ttftMs = Date.now() - startedAt;
      if (contentType.includes("json")) {
        let text = await upstream.text();
        if (plan.unwrapAntigravityJson) {
          text = unwrapAntigravityJsonBody(text);
        }
        try {
          accumulateUsage(acc, JSON.parse(text));
        } catch {
          // non-JSON body despite header
        }
        if (!isModelDiscoveryRequest) {
          recordNativeUsage(user, provider, accountId, acc, { statusCode: upstream.status, startedAt, ttftMs });
        }
        return new Response(text, { status: upstream.status, statusText: upstream.statusText, headers: outHeaders });
      }

      // 5. Any other binary/text payload: pass through untouched.
      if (!isModelDiscoveryRequest) {
        recordNativeUsage(user, provider, accountId, acc, { statusCode: upstream.status, startedAt, ttftMs });
      }
      return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: outHeaders });
    };

    // -- OpenAI-compatible API-key provider ----------------------------------
    if (provider.type === "openai_compatible") {
      if (!provider.config.baseUrl) {
        return c.json({ error: `provider '${provider.slug}' has no baseUrl configured` }, 503);
      }
      let plan: UpstreamForwardPlan;
      try {
        plan = buildOpenAiCompatForwardRequest({
          path: rest,
          search,
          method: req.method,
          incomingHeaders: req.headers,
          bodyBytes,
          config: {
            baseUrl: provider.config.baseUrl,
            apiKey: provider.config.apiKey,
            headers: provider.config.headers,
            models: provider.config.models,
          },
        });
      } catch (err) {
        return c.json({ error: errorMessage(err) }, 400);
      }

      let upstream: Response;
      try {
        upstream = await ctx.fetch(
          new Request(plan.url, { method: plan.method, headers: plan.headers, body: plan.body ?? undefined, redirect: "manual" }),
        );
      } catch (err) {
        ctx.log(`native openai_compatible request for '${provider.slug}' failed: ${errorMessage(err)}`);
        recordNativeUsage(user, provider, null, acc, { statusCode: 502, startedAt, ttftMs: null });
        return c.json({ error: "upstream request failed", type: "hub_upstream_unreachable" }, 502);
      }
      return finalizeResponse(upstream, plan, null);
    }

    // -- Codex optional explicit `config.models` override (default: live upstream `/backend-api/codex/models`) --
    if (provider.type === "codex" && req.method.toUpperCase() === "GET" && provider.config.models && provider.config.models.length > 0) {
      const probePlan = buildCodexForwardRequest({
        path: rest,
        search,
        method: req.method,
        incomingHeaders: req.headers,
        bodyBytes: null,
        accessToken: "",
        models: provider.config.models,
      });
      if (probePlan.syntheticResponse) {
        const headers = new Headers(probePlan.syntheticResponse.headers);
        attachHubHeaders(headers);
        return new Response(probePlan.syntheticResponse.body, {
          status: probePlan.syntheticResponse.status,
          headers,
        });
      }
    }

    // -- Providers with accounts: subscriptions, and API keys for `claude` / `codex` -----
    const session = sessionOf(req.headers);
    const sessionKey = session ? `${user.id}:${provider.id}:${session}` : undefined;
    const candidates = ctx.store.selectAvailableProviderAccounts(provider.id, new Date(), {
      access: user.accountAccess,
      firstKind: provider.config.firstKind,
      sessionAccountId: sessionKey ? sessionAccounts.get(sessionKey) : undefined,
    });
    const accountRefused = () => {
      c.header("x-should-retry", "false");
      return c.json({
        type: "error",
        error: { type: "hub_account_refused", message: `The Hub could not sign in to ${providerLabel(provider)}. Whoever runs the Hub has to check its account.` },
      }, 502);
    };

    const buildPlanForAccount = (
      account: HubProviderAccount,
      overrideBaseUrl?: string,
      overrideModel?: string,
    ): UpstreamForwardPlan => {
      if (account.kind === "api_key") {
        const vendor = provider.type === "claude" ? "anthropic" : "openai";
        const build = provider.type === "claude" ? buildClaudeApiKeyRequest : buildCodexApiKeyRequest;
        return build({
          path: rest,
          search,
          method: req.method,
          incomingHeaders: req.headers,
          bodyBytes,
          apiKey: account.accessToken,
          baseUrl: ctx.upstreamBases[vendor] ?? DEFAULT_UPSTREAM_BASES[vendor],
        });
      }
      if (provider.type === "claude") {
        return buildClaudeForwardRequest({
          path: rest,
          search,
          method: req.method,
          incomingHeaders: req.headers,
          bodyBytes,
          accessToken: account.accessToken,
        });
      }
      if (provider.type === "codex") {
        return buildCodexForwardRequest({
          path: rest,
          search,
          method: req.method,
          incomingHeaders: req.headers,
          bodyBytes,
          accessToken: account.accessToken,
          accountId: account.accountId ?? undefined,
          models: provider.config.models,
        });
      }
      return buildAntigravityForwardRequest({
        path: rest,
        search,
        method: req.method,
        incomingHeaders: req.headers,
        bodyBytes,
        accessToken: account.accessToken,
        projectId: account.projectId!,
        accountTrack: getAntigravityTrack(account),
        baseUrl: overrideBaseUrl,
        overrideModel,
      });
    };

    const agyRequestedModel = provider.type === "antigravity" ? parseAntigravityActionModel(rest) : undefined;
    const agyThinkingLevel = agyRequestedModel ? extractAntigravityThinkingLevel(bodyBytes) : undefined;

    const sendWithFallback = async (
      account: HubProviderAccount,
    ): Promise<{ upstream: Response; plan: UpstreamForwardPlan }> => {
      const send = (p: UpstreamForwardPlan) =>
        ctx.fetch(new Request(p.url, { method: p.method, headers: p.headers, body: p.body ?? undefined, redirect: "manual" }));

      if (provider.type !== "antigravity") {
        const primaryPlan = buildPlanForAccount(account);
        return { upstream: await send(primaryPlan), plan: primaryPlan };
      }

      // Dynamic zero-hardcoding model resolution for Antigravity: public Gemini API callers (e.g. `agy` with
      // `modelProvider: "gemini"`) send bare model names (`gemini-4-neon`) + `thinkingLevel: "HIGH"`, while
      // `v1internal` expects effort-suffixed IDs (`gemini-4-neon-high`, `gemini-3.8-flash-tiered`).
      const knownModels = (account.quota?.windows ?? []).map((w) => w.name).filter(Boolean);
      const initialModel =
        agyRequestedModel && knownModels.length > 0
          ? resolveAntigravityModelCandidate(agyRequestedModel, agyThinkingLevel, knownModels) ?? agyRequestedModel
          : agyRequestedModel;
      if (initialModel) acc.model = initialModel;

      const sendAgy = async (modelOverride?: string): Promise<{ upstream: Response; plan: UpstreamForwardPlan }> => {
        const primaryPlan = buildPlanForAccount(account, undefined, modelOverride);
        try {
          const res = await send(primaryPlan);
          if (res.status < 500) return { upstream: res, plan: primaryPlan };
          // Antigravity primary endpoint returned 5xx -> retry once on fallback host.
          await res.body?.cancel().catch(() => {});
          const fallbackPlan = buildPlanForAccount(account, ANTIGRAVITY_FALLBACK_BASE_URL, modelOverride);
          return { upstream: await send(fallbackPlan), plan: fallbackPlan };
        } catch {
          const fallbackPlan = buildPlanForAccount(account, ANTIGRAVITY_FALLBACK_BASE_URL, modelOverride);
          return { upstream: await send(fallbackPlan), plan: fallbackPlan };
        }
      };

      const first = await sendAgy(initialModel);
      if (first.upstream.status !== 404 || !agyRequestedModel) {
        return first;
      }

      // Reactive 404 self-heal: fetch live `:fetchAvailableModels` (zero caching) to find a suffixed match
      // for brand-new models or accounts without a prior quota snapshot.
      const liveModels = await fetchAntigravityAvailableModelIds(
        account.accessToken,
        account.projectId!,
        { accountTrack: getAntigravityTrack(account) },
        ctx.fetch,
      ).catch(() => []);
      const resolvedModel = resolveAntigravityModelCandidate(agyRequestedModel, agyThinkingLevel, liveModels);
      if (!resolvedModel || resolvedModel === initialModel) {
        return first;
      }
      await first.upstream.body?.cancel().catch(() => {});
      acc.model = resolvedModel;
      return sendAgy(resolvedModel);
    };

    let lastFetchErr: unknown;
    for (let i = 0; i < candidates.length; i++) {
      const hasMore = i < candidates.length - 1;
      let account = candidates[i]!;

      // Proactive token refresh before expiry.
      if (isTokenExpiringSoon(account.expiresAt) && account.refreshToken) {
        try {
          account = await refreshAccountTokens(provider, account, { staleAccessToken: account.accessToken });
        } catch (err) {
          ctx.log(`proactive token refresh failed for account ${account.id}: ${errorMessage(err)}`);
          lastFetchErr = err;
          if (hasMore) continue;
          recordNativeUsage(user, provider, account.id, acc, { statusCode: 502, startedAt, ttftMs: null });
          return accountRefused();
        }
      }

      // Antigravity accounts require a companion projectId.
      if (provider.type === "antigravity" && !account.projectId) {
        try {
          account = await ensureAntigravityProject(account);
        } catch (err) {
          ctx.store.markProviderAccountError(account.id, `project discovery failed: ${errorMessage(err)}`);
          lastFetchErr = err;
          if (hasMore) continue;
          recordNativeUsage(user, provider, account.id, acc, { statusCode: 503, startedAt, ttftMs: null });
          return c.json({ error: `antigravity project discovery failed: ${errorMessage(err)}` }, 503);
        }
      }

      // Validate request shape before touching upstream (bad client path/JSON should 400 immediately).
      try {
        buildPlanForAccount(account);
      } catch (err) {
        return c.json({ error: errorMessage(err) }, 400);
      }

      let upstream: Response;
      let plan: UpstreamForwardPlan;
      try {
        ({ upstream, plan } = await sendWithFallback(account));
      } catch (err) {
        ctx.log(`upstream request for '${provider.slug}' (${account.id}) failed: ${errorMessage(err)}`);
        ctx.store.markProviderAccountError(account.id, errorMessage(err));
        lastFetchErr = err;
        if (hasMore) continue;
        recordNativeUsage(user, provider, account.id, acc, { statusCode: 502, startedAt, ttftMs: null });
        return c.json({ error: "upstream request failed", type: "hub_upstream_unreachable" }, 502);
      }

      // 401 retry: atomically refresh once via SingleflightRefreshLock and retry the request.
      if (upstream.status === 401 && account.refreshToken) {
        await upstream.body?.cancel().catch(() => {});
        try {
          account = await refreshAccountTokens(provider, account, { force: true, staleAccessToken: account.accessToken });
          ({ upstream, plan } = await sendWithFallback(account));
        } catch (err) {
          ctx.log(`401 refresh retry failed for account ${account.id}: ${errorMessage(err)}`);
          lastFetchErr = err;
          if (hasMore) continue;
          recordNativeUsage(user, provider, account.id, acc, { statusCode: 502, startedAt, ttftMs: null });
          return accountRefused();
        }
      }

      if (upstream.status === 401) {
        await upstream.body?.cancel().catch(() => {});
        ctx.store.markProviderAccountError(account.id, "HTTP 401: the vendor refused this account");
        if (hasMore) continue;
        recordNativeUsage(user, provider, account.id, acc, { statusCode: 401, startedAt, ttftMs: null });
        return accountRefused();
      }

      if ((upstream.status === 400 || upstream.status === 402) && bodyBytes) {
        const text = await upstream.text();
        // An API key without credit is what a subscription at its limit is, but Anthropic does not answer 429 for it.
        if (provider.type === "claude" && isOutOfCreditError(upstream.status, text)) {
          ctx.store.markProviderAccountError(account.id, "Out of credit", new Date(Date.now() + OUT_OF_CREDIT_COOLDOWN_MS).toISOString());
          if (hasMore) continue;
          recordNativeUsage(user, provider, account.id, acc, { statusCode: upstream.status, startedAt, ttftMs: null });
          const now = providerAccess(ctx.store, user, provider);
          return now.state === "ready" ? accountRefused() : refuse(c, provider, now);
        }
        // Reasoning of another account or key, from before this conversation changed accounts: go on without it.
        const trimmed = provider.type === "codex" && isForeignReasoningError(text) ? withoutEncryptedReasoning(bodyBytes) : null;
        if (trimmed) {
          bodyBytes = trimmed as Uint8Array<ArrayBuffer>;
          try {
            ({ upstream, plan } = await sendWithFallback(account));
          } catch (err) {
            ctx.store.markProviderAccountError(account.id, errorMessage(err));
            recordNativeUsage(user, provider, account.id, acc, { statusCode: 502, startedAt, ttftMs: null });
            return c.json({ error: "upstream request failed", type: "hub_upstream_unreachable" }, 502);
          }
        } else upstream = new Response(text, { status: upstream.status, statusText: upstream.statusText, headers: upstream.headers });
      }

      // Passive rate-limit header capture (Claude / Codex subscriptions).
      const passiveQuota =
        account.kind === "api_key"
          ? null
          : provider.type === "claude"
          ? parseClaudeRateLimitHeaders(upstream.headers)
          : provider.type === "codex"
            ? parseCodexRateLimitHeaders(upstream.headers)
            : null;
      if (passiveQuota) {
        const merged = mergeQuotaSnapshot(account.quota, passiveQuota);
        const updated = ctx.store.updateProviderAccountQuota(account.id, merged, merged.fetchedAt);
        if (updated) account = updated;
      }

      // Multi-account failover on upstream 429: cooldown this account and try next candidate if one exists.
      if (upstream.status === 429) {
        const cooldownUntil = computeCooldownUntil(upstream.headers);
        ctx.store.markProviderAccountError(account.id, "HTTP 429 rate limited", cooldownUntil);
        if (hasMore) {
          await upstream.body?.cancel().catch(() => {});
          continue;
        }
        return finalizeResponse(upstream, plan, account.id);
      }

      if (upstream.status >= 200 && upstream.status < 400) {
        ctx.store.markProviderAccountUsed(account.id);
        rememberSession(sessionKey, account.id);
      } else if (upstream.status >= 500 || upstream.status === 403) {
        ctx.store.markProviderAccountError(account.id, `HTTP ${upstream.status}`);
      }

      return finalizeResponse(upstream, plan, account.id);
    }

    ctx.log(`all candidate accounts failed for '${provider.slug}': ${errorMessage(lastFetchErr)}`);
    return c.json({ error: "upstream request failed", type: "hub_upstream_unreachable" }, 502);
  }

  const proxyAuth = ctx.auth.requireAuth({ queryParam: "key" });
  app.all("/p/:slug", proxyAuth, (c) => forwardNativeProvider(c));
  app.all("/p/:slug/*", proxyAuth, (c) => forwardNativeProvider(c));

  // -- member & admin provider discovery -------------------------------------

  app.get("/api/providers", ctx.auth.requireAuth(), (c) => {
    const principal = c.get("principal");
    const admin = isAdmin(principal);
    const user = principal.kind === "user" ? principal.user : null;
    const budget = user ? userBudgetAccess(ctx.store, user, ctx.store.checkUserRollingBudget(user)) : null;
    // A paused provider stays in the list, so the computer can say that it is paused.
    const providers = ctx.store.listProviders().filter((p) => admin || (user && isProviderAllowedForUser(user, p)));
    return c.json({
      items: providers.map((p) => {
        const allowed = user && isProviderAllowedForUser(user, p);
        return {
          ...ctx.store.summarizeProvider(p, ctx.publicUrl, false),
          ...(allowed ? { access: budget?.state === "ready" ? providerAccess(ctx.store, user, p) : budget! } : {}),
        };
      }),
      vendors: user ? allowedVendors(ctx, user) : [],
    } satisfies HubProviderList);
  });

  // -- admin provider CRUD ---------------------------------------------------

  app.get("/api/admin/providers", admin, (c) => {
    c.header("Cache-Control", "no-store");
    const items = ctx.store.listProviders().map((p) => ctx.store.summarizeProvider(p, ctx.publicUrl, true));
    return c.json({ items });
  });

  /** Live/cached subscription quota stats for all providers & accounts (must be registered before `:id`). */
  app.get("/api/admin/providers/stats", admin, async (c) => {
    const refreshParam = c.req.query("refresh")?.trim().toLowerCase();
    const force = refreshParam === "1" || refreshParam === "true";
    const providers = ctx.store.listProviders();

    const items = await Promise.all(
      providers.map(async (provider) => {
        const accounts = ctx.store.listProviderAccounts(provider.id);
        const updatedAccounts = isSubscriptionProvider(provider.type)
          ? await Promise.all(accounts.map((acc) => pollAccountQuota(provider, acc, { force })))
          : accounts;
        return {
          providerId: provider.id,
          slug: provider.slug,
          name: provider.name,
          type: provider.type,
          enabled: provider.enabled,
          accounts: updatedAccounts.map(sanitizeProviderAccount),
        };
      }),
    );

    c.header("Cache-Control", "no-store");
    return c.json({ items });
  });

  app.get("/api/admin/providers/:id", admin, (c) => {
    const provider = ctx.store.getProvider(c.req.param("id"));
    if (!provider) return c.json({ error: "provider not found" }, 404);
    c.header("Cache-Control", "no-store");
    return c.json({ provider: ctx.store.summarizeProvider(provider, ctx.publicUrl, true) });
  });

  app.post("/api/admin/providers", admin, async (c) => {
    const body = await parseJsonBody(c, CreateProviderBodySchema);
    if (!body.ok) return body.response;
    const input = body.data;

    if (input.type === "openai_compatible") {
      if (!input.config?.baseUrl?.trim() || !input.config?.apiKey?.trim()) {
        return c.json({ error: "openai_compatible providers require config.baseUrl and config.apiKey" }, 400);
      }
    }
    if (ctx.store.getProviderBySlug(input.slug)) {
      return c.json({ error: `a provider with slug '${input.slug}' already exists` }, 409);
    }

    const created = ctx.store.createProvider({
      slug: input.slug,
      name: input.name || input.slug,
      type: input.type,
      enabled: input.enabled,
      config: input.config,
    });
    // The address is where people's prompts go from now on.
    ctx.auth.audit(c, "Added a provider", { detail: [created.slug, created.config.baseUrl].filter(Boolean).join(", ") });
    return c.json({ provider: ctx.store.summarizeProvider(created, ctx.publicUrl, true) }, 201);
  });

  app.patch("/api/admin/providers/:id", admin, async (c) => {
    const existing = ctx.store.getProvider(c.req.param("id"));
    if (!existing) return c.json({ error: "provider not found" }, 404);
    const body = await parseJsonBody(c, PatchProviderBodySchema);
    if (!body.ok) return body.response;
    const patch = body.data;

    if (patch.slug && patch.slug !== existing.slug && ctx.store.getProviderBySlug(patch.slug)) {
      return c.json({ error: `a provider with slug '${patch.slug}' already exists` }, 409);
    }

    let nextConfig = patch.config;
    if (nextConfig && existing.type === "openai_compatible" && nextConfig.apiKey === "") {
      // Treat blank apiKey on PATCH as "keep existing key" when one is already configured.
      if (existing.config.apiKey) {
        const { apiKey: _ignored, ...restCfg } = nextConfig;
        nextConfig = restCfg;
      } else {
        return c.json({ error: "openai_compatible providers require a non-empty config.apiKey" }, 400);
      }
    }
    if (nextConfig?.baseUrl && !sameServer(nextConfig.baseUrl, existing.config.baseUrl ?? "")) {
      if (existing.config.apiKey && !nextConfig.apiKey) {
        return c.json({ error: "Enter the API key for the new base URL. The saved key belongs to the old one and is not sent there." }, 400);
      }
      // Saved headers can hold a key as well.
      nextConfig = { headers: {}, ...nextConfig };
    }
    if (nextConfig && existing.type === "antigravity" && nextConfig.oauthClientSecret === "") {
      // Treat blank oauthClientSecret on PATCH as "keep existing secret".
      const { oauthClientSecret: _ignored, ...restCfg } = nextConfig;
      nextConfig = restCfg;
    }

    const updated = ctx.store.updateProvider(existing.id, {
      slug: patch.slug,
      name: patch.name,
      enabled: patch.enabled,
      config: nextConfig,
    });
    ctx.auth.audit(c, "Changed a provider", { detail: [updated?.slug, updated?.config.baseUrl, updated?.enabled ? "" : "off"].filter(Boolean).join(", ") });
    return c.json({ provider: updated ? ctx.store.summarizeProvider(updated, ctx.publicUrl, true) : null });
  });

  app.delete("/api/admin/providers/:id", admin, (c) => {
    const provider = ctx.store.getProvider(c.req.param("id"));
    if (!provider || !ctx.store.deleteProvider(provider.id)) return c.json({ error: "provider not found" }, 404);
    ctx.auth.audit(c, "Deleted a provider", { detail: provider.slug });
    return c.json({ ok: true });
  });

  // -- admin OAuth login & account management --------------------------------

  app.post("/api/admin/providers/:id/oauth/start", look, async (c) => {
    const provider = ctx.store.getProvider(c.req.param("id"));
    if (!provider) return c.json({ error: "provider not found" }, 404);
    if (!isSubscriptionProvider(provider.type)) {
      return c.json({ error: `provider type '${provider.type}' does not use OAuth` }, 400);
    }

    const body = await parseOptionalJsonBody(c, OAuthStartBodySchema);
    if (!body.ok) return body.response;
    const opts = body.data;

    let spec;
    try {
      spec =
        provider.type === "claude"
          ? startClaudeOAuth({ redirectUri: opts.redirectUri })
          : provider.type === "codex"
            ? startCodexOAuth({ redirectUri: opts.redirectUri })
            : startAntigravityOAuth({
                clientVariant: opts.clientVariant ?? (provider.config.clientVariant === "unified" ? "unified" : "consumer"),
                redirectUri: opts.redirectUri,
                ...getAntigravityOAuthCredentials(provider),
              });
    } catch (err) {
      return c.json({ error: errorMessage(err) }, 400);
    }

    const nowMs = Date.now();
    const sessionId = newHubId("oas");
    const session: HubOAuthSession = {
      sessionId,
      providerId: provider.id,
      providerSlug: provider.slug,
      providerType: provider.type,
      state: spec.state,
      codeVerifier: spec.codeVerifier,
      redirectUri: spec.redirectUri,
      callbackPort: spec.callbackPort,
      callbackPath: spec.callbackPath,
      authorizeUrl: spec.authorizeUrl,
      ...(opts.label ? { label: opts.label } : {}),
      ...(spec.metadata ? { metadata: spec.metadata } : {}),
      createdAt: nowMs,
      expiresAt: nowMs + OAUTH_SESSION_TTL_MS,
    };
    getOAuthSessions(ctx, nowMs).set(sessionId, session);

    c.header("Cache-Control", "no-store");
    return c.json({
      sessionId,
      state: spec.state,
      authorizeUrl: spec.authorizeUrl,
      redirectUri: spec.redirectUri,
      callbackPort: spec.callbackPort,
      callbackPath: spec.callbackPath,
      providerType: spec.providerType,
    });
  });

  app.post("/api/admin/providers/:id/oauth/complete", admin, async (c) => {
    const provider = ctx.store.getProvider(c.req.param("id"));
    if (!provider) return c.json({ error: "provider not found" }, 404);
    if (!isSubscriptionProvider(provider.type)) {
      return c.json({ error: `provider type '${provider.type}' does not use OAuth` }, 400);
    }

    const body = await parseJsonBody(c, OAuthCompleteBodySchema);
    if (!body.ok) return body.response;
    const input = body.data;

    const sessions = getOAuthSessions(ctx);
    const session = sessions.get(input.sessionId);
    if (!session || session.providerId !== provider.id) {
      return c.json({ error: "invalid or expired OAuth session" }, 400);
    }

    let parsedCallback;
    try {
      parsedCallback = parseCallbackInput({
        callbackUrl: input.callbackUrl,
        code: input.code,
        state: input.state,
      });
    } catch (err) {
      return c.json({ error: errorMessage(err) }, 400);
    }
    if (parsedCallback.error) {
      return c.json(
        { error: `OAuth callback returned error '${parsedCallback.error}'${parsedCallback.errorDescription ? `: ${parsedCallback.errorDescription}` : ""}` },
        400,
      );
    }
    if (!parsedCallback.state || !constantTimeEquals(parsedCallback.state, session.state)) {
      return c.json({ error: parsedCallback.state ? "OAuth state mismatch" : "missing OAuth state parameter" }, 400);
    }

    // Consume session once callback is validated so it cannot be replayed.
    sessions.delete(session.sessionId);

    let tokens;
    try {
      tokens =
        provider.type === "claude"
          ? await exchangeClaudeOAuth(parsedCallback, session, ctx.fetch)
          : provider.type === "codex"
            ? await exchangeCodexOAuth(parsedCallback, session, ctx.fetch)
            : await exchangeAntigravityOAuth(parsedCallback, session, ctx.fetch, {
                pollIntervalMs: 100,
                ...getAntigravityOAuthCredentials(provider),
              });
    } catch (err) {
      const status = err instanceof ProviderHttpError && err.status >= 400 && err.status < 500 ? 400 : 502;
      return c.json({ error: errorMessage(err) }, status);
    }

    const stored = ctx.store.upsertProviderAccount({
      providerId: provider.id,
      label: input.label || session.label || tokens.email || provider.slug,
      email: tokens.email ?? null,
      accountId: tokens.accountId ?? null,
      projectId: tokens.projectId ?? null,
      planType: tokens.planType ?? null,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken ?? null,
      idToken: tokens.idToken ?? null,
      expiresAt: tokens.expiresAt ?? null,
      metadata: tokens.metadata,
    });
    ctx.auth.audit(c, "Connected a provider account", { detail: `${provider.slug}, ${stored.label}` });

    // Best-effort initial quota snapshot; never fail login if quota poll errors.
    const finalAccount = await pollAccountQuota(provider, stored, { force: true }).catch(() => stored);

    c.header("Cache-Control", "no-store");
    return c.json({ account: sanitizeProviderAccount(finalAccount) }, 201);
  });

  /** Add a company API key. The answer never carries it, and no route gives it back later. */
  app.post("/api/admin/providers/:id/accounts", admin, async (c) => {
    const provider = ctx.store.getProvider(c.req.param("id"));
    if (!provider) return c.json({ error: "provider not found" }, 404);
    if (!HUB_API_KEY_PROVIDER_TYPES.includes(provider.type)) {
      return c.json({ error: `provider type '${provider.type}' takes no API keys here` }, 400);
    }
    const body = await parseJsonBody(c, CreateKeyAccountBodySchema);
    if (!body.ok) return body.response;
    const { apiKey, label } = body.data;
    if (provider.type === "claude" ? !/^sk-ant-api/.test(apiKey) : !apiKey.startsWith("sk-") || apiKey.startsWith("sk-ant-")) {
      return c.json({ error: provider.type === "claude" ? "an Anthropic API key starts with sk-ant-api" : "an OpenAI API key starts with sk-" }, 400);
    }
    const accounts = ctx.store.listProviderAccounts(provider.id);
    if (accounts.some((a) => a.kind === "api_key" && a.accessToken === apiKey)) return c.json({ error: "this API key was added before" }, 409);
    const stored = ctx.store.createProviderAccount({ providerId: provider.id, kind: "api_key", label: label || "API key", accessToken: apiKey });
    ctx.auth.audit(c, "Added a company API key", { detail: `${provider.slug}, ${stored.label}` });
    c.header("Cache-Control", "no-store");
    return c.json({ account: sanitizeProviderAccount(stored) }, 201);
  });

  app.post("/api/admin/providers/:id/accounts/:accountId/refresh", look, async (c) => {
    const provider = ctx.store.getProvider(c.req.param("id"));
    if (!provider) return c.json({ error: "provider not found" }, 404);
    if (!isSubscriptionProvider(provider.type)) {
      return c.json({ error: `provider type '${provider.type}' does not use OAuth tokens` }, 400);
    }
    const account = ctx.store.getProviderAccount(c.req.param("accountId"));
    if (!account || account.providerId !== provider.id) return c.json({ error: "account not found" }, 404);
    if (!account.refreshToken) return c.json({ error: "account has no refresh token" }, 400);

    try {
      const refreshed = await refreshAccountTokens(provider, account, { force: true, staleAccessToken: account.accessToken });
      c.header("Cache-Control", "no-store");
      return c.json({ account: sanitizeProviderAccount(refreshed) });
    } catch (err) {
      return c.json({ error: errorMessage(err) }, 502);
    }
  });

  app.patch("/api/admin/providers/:id/accounts/:accountId", admin, async (c) => {
    const provider = ctx.store.getProvider(c.req.param("id"));
    if (!provider) return c.json({ error: "provider not found" }, 404);
    const existing = ctx.store.getProviderAccount(c.req.param("accountId"));
    if (!existing || existing.providerId !== provider.id) return c.json({ error: "account not found" }, 404);

    const body = await parseJsonBody(c, PatchAccountBodySchema);
    if (!body.ok) return body.response;
    const { label, disabled, clearCooldown } = body.data;

    const updated = ctx.store.updateProviderAccount(existing.id, {
      label,
      disabled,
      ...(clearCooldown ? { cooldownUntil: null, lastError: null } : {}),
    });
    ctx.auth.audit(c, "Changed a provider account", { detail: `${provider.slug}, ${existing.label}` });
    return c.json({ account: updated ? sanitizeProviderAccount(updated) : null });
  });

  app.delete("/api/admin/providers/:id/accounts/:accountId", admin, (c) => {
    const provider = ctx.store.getProvider(c.req.param("id"));
    if (!provider) return c.json({ error: "provider not found" }, 404);
    const existing = ctx.store.getProviderAccount(c.req.param("accountId"));
    if (!existing || existing.providerId !== provider.id) return c.json({ error: "account not found" }, 404);
    ctx.store.deleteProviderAccount(existing.id);
    ctx.auth.audit(c, "Removed a provider account", { detail: `${provider.slug}, ${existing.label}` });
    return c.json({ ok: true });
  });

  app.post("/api/admin/providers/:id/stats/refresh", look, async (c) => {
    const provider = ctx.store.getProvider(c.req.param("id"));
    if (!provider) return c.json({ error: "provider not found" }, 404);
    const accounts = ctx.store.listProviderAccounts(provider.id);
    if (isSubscriptionProvider(provider.type)) {
      await Promise.all(accounts.filter((a) => !a.disabled).map((acc) => pollAccountQuota(provider, acc, { force: true })));
    }
    const refreshed = ctx.store.listProviderAccounts(provider.id);
    c.header("Cache-Control", "no-store");
    return c.json({
      providerId: provider.id,
      slug: provider.slug,
      accounts: refreshed.map(sanitizeProviderAccount),
    });
  });

  return app;
}
