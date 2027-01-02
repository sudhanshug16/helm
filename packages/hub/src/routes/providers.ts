import {
  HUB_API_KEY_PROVIDER_TYPES,
  HubProviderConfigSchema,
  HubProviderSlugSchema,
  HubProviderTypeSchema,
  isPooledProviderType,
  type HubProviderAccess,
  type HubProviderList,
  type ProviderQuotaSnapshot,
  type ProviderQuotaWindow,
} from "@helm/protocol";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { constantTimeEquals, isAdmin, requireUser, stoppedMeanwhile, type HubEnv } from "../auth";
import { getOAuthSessions, parseJsonBody, sameServer, type FetchLike, type HubContext, type HubOAuthSession } from "../context";
import {
  newHubId,
  summarizeProviderAccount,
  type HubProvider,
  type HubProviderAccount,
  type HubUser,
  type RollingBudgetCheckResult,
} from "../db";
import { estimateCacheSavingsUsd, estimateCostUsd } from "../pricing";
import {
  accountQuotaStatus,
  adaptAntigravityModelsResponse,
  adaptCodexModelsResponse,
  ANTIGRAVITY_FALLBACK_BASE_URL,
  briefVendorError,
  bufferCodexSseResponse,
  buildAntigravityForwardRequest,
  buildClaudeApiKeyRequest,
  buildClaudeForwardRequest,
  buildCodexApiKeyRequest,
  buildCodexForwardRequest,
  buildOpenAiCompatForwardRequest,
  buildSafeVendorErrorResponse,
  buildVendorErrorResponse,
  choosePoolAccounts,
  createAntigravitySseUnwrapStream,
  describeVendorError,
  discoverAntigravityProject,
  exchangeAntigravityOAuth,
  exchangeClaudeOAuth,
  exchangeCodexOAuth,
  extractAntigravityThinkingLevel,
  extractChatKey,
  fetchAntigravityAvailableModelIds,
  fetchAntigravityUsageStats,
  fetchClaudeUsageStats,
  fetchCodexUsageStats,
  isForeignReasoningError,
  isForeignThinkingError,
  isForeignThoughtSignatureError,
  isOutOfCreditError,
  isRequestDependentLimitError,
  isSubscriptionProvider,
  isTokenExpiringSoon,
  modelGroupFor,
  parseAntigravityActionModel,
  parseCallbackInput,
  parseClaudeRateLimitHeaders,
  parseCodexRateLimitHeaders,
  parseRestDecision,
  PoolRuntimeTracker,
  providerAccess,
  providerLabel,
  ProviderHttpError,
  quotaShowsRoomForGroup,
  redactAccountDetailsForViewer,
  refreshAntigravityToken,
  refreshClaudeToken,
  refreshCodexToken,
  resolveAntigravityModelCandidate,
  REST_RECHECK_INTERVAL_MS,
  sanitizeVendorErrorJsonPayload,
  sanitizeVendorSseEvent,
  shouldRecheckLongRest,
  SingleflightRefreshLock,
  startAntigravityOAuth,
  startClaudeOAuth,
  startCodexOAuth,
  unwrapAntigravityJsonBody,
  userBudgetAccess,
  withoutEncryptedReasoning,
  withoutThinkingBlocks,
  withoutThoughtSignatures,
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
  meteredStream,
  newUsageAccumulator,
  setBudgetHeaders,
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
/** A key without credit is tried again after this, as somebody may have paid. */
const OUT_OF_CREDIT_COOLDOWN_MS = 10 * 60_000;
const STATS_CACHE_TTL_MS = 60_000;
const CHAT_PRUNE_INTERVAL_MS = 3_600_000;
/** Hard per-request caps against upstream 5xx / failover amplification (R8-F4, R11-F5). */
const MAX_ACCOUNTS_PER_REQUEST = 3;
const MAX_VENDOR_CALLS_PER_REQUEST = 6;

class VendorCallBudgetExhaustedError extends Error {
  constructor() {
    super("vendor call budget exhausted");
    this.name = "VendorCallBudgetExhaustedError";
  }
}

const CreateProviderBodySchema = z.object({
  slug: HubProviderSlugSchema.optional(),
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
  oauthClientId: z.string().trim().min(1).optional(),
  oauthClientSecret: z.string().trim().min(1).optional(),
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
    `/p/${provider.slug}`,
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

function getAntigravityOAuthCredentials(
  provider: HubProvider,
  account?: HubProviderAccount,
  override?: { clientId?: string; clientSecret?: string },
): { clientId?: string; clientSecret?: string } {
  const acctId = typeof account?.metadata.oauthClientId === "string" && account.metadata.oauthClientId.trim()
    ? account.metadata.oauthClientId.trim()
    : undefined;
  const acctSecret = typeof account?.metadata.oauthClientSecret === "string" && account.metadata.oauthClientSecret.trim()
    ? account.metadata.oauthClientSecret.trim()
    : undefined;
  const clientId = override?.clientId?.trim() || acctId || provider.config.oauthClientId || undefined;
  const clientSecret = override?.clientSecret?.trim() || acctSecret || provider.config.oauthClientSecret || undefined;
  return {
    ...(clientId ? { clientId } : {}),
    ...(clientSecret ? { clientSecret } : {}),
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
  /** Live concurrency, recent new-chat assignments, and turn rotation per HubServer. */
  const poolTracker = new PoolRuntimeTracker();
  /** Shared singleflight in-flight quota polls per account (one at a time per account). */
  const inflightQuotaPolls = new Map<string, Promise<HubProviderAccount>>();
  /** Per-account rate limit for background checks (never more than 1 per minute per account). */
  const lastBackgroundPollMs = new Map<string, number>();
  /** Per-account rate limit for long-rest (> 15 min) quota rechecks (1 per 15 minutes per account). */
  const lastRestRecheckMs = new Map<string, number>();
  /** Accounts that entered a rest longer than 15 minutes (`accountId -> restEndMs`). */
  const longRestUntilMs = new Map<string, number>();
  let lastChatPruneMs = 0;

  const summarizeProvider = (provider: HubProvider, includeAccounts = false) =>
    ctx.store.summarizeProvider(provider, ctx.publicUrl, includeAccounts, new Date(), poolTracker.inUseSnapshot());

  const summarizeAccount = (providerId: string, account: HubProviderAccount, now = new Date()) => {
    const recentChats = ctx.store.countRecentChatsByAccount(providerId, new Date(now.getTime() - 24 * 3_600_000).toISOString());
    const limits = ctx.store.listAccountLimits(account.id, now).map(({ group, until }) => ({ group, until }));
    return summarizeProviderAccount(account, {
      chats: recentChats.get(account.id) ?? 0,
      limits,
      inUse: poolTracker.getInUse(account.id),
    });
  };

  /** End rests whenever fresh quota numbers show room again for the affected account or model group. */
  function reconcileRestsFromQuota(provider: HubProvider, account: HubProviderAccount, quota: ProviderQuotaSnapshot, nowMs = Date.now()): HubProviderAccount {
    if (quota.error || quota.windows.length === 0) return account;
    let current = account;
    if (
      current.cooldownUntil &&
      Date.parse(current.cooldownUntil) > nowMs &&
      quotaShowsRoomForGroup(provider.type, quota, "all", nowMs)
    ) {
      const clearErr = current.lastError?.includes("429") || current.lastError === "Out of credit";
      const cleared = ctx.store.updateProviderAccount(current.id, {
        cooldownUntil: null,
        lastError: clearErr ? null : current.lastError,
      });
      if (cleared) current = cleared;
    }
    const activeLimits = ctx.store.listAccountLimits(current.id, new Date(nowMs));
    for (const lim of activeLimits) {
      if (quotaShowsRoomForGroup(provider.type, quota, lim.group, nowMs)) {
        ctx.store.clearAccountLimit(current.id, lim.group);
      }
    }
    const remainingLimits = ctx.store.listAccountLimits(current.id, new Date(nowMs));
    const hasCooldown = Boolean(current.cooldownUntil && Date.parse(current.cooldownUntil) > nowMs);
    if (!hasCooldown && remainingLimits.length === 0) {
      longRestUntilMs.delete(current.id);
    }
    return current;
  }

  function triggerBackgroundQuotaPoll(
    provider: HubProvider,
    accountId: string,
    opts: { reason?: "stale" | "rest"; nowMs?: number } = {},
  ): boolean {
    if (!isSubscriptionProvider(provider.type) || inflightQuotaPolls.has(accountId)) return false;
    const nowMs = opts.nowMs ?? Date.now();
    const prevBg = lastBackgroundPollMs.get(accountId);
    if (prevBg !== undefined && nowMs - prevBg < STATS_CACHE_TTL_MS) return false;
    if (opts.reason === "rest") {
      const prevRest = lastRestRecheckMs.get(accountId);
      if (prevRest !== undefined && nowMs - prevRest < REST_RECHECK_INTERVAL_MS) return false;
    }
    const latest = ctx.store.getProviderAccount(accountId);
    if (!latest || latest.disabled || latest.kind !== "subscription") return false;
    lastBackgroundPollMs.set(accountId, nowMs);
    if (opts.reason === "rest") lastRestRecheckMs.set(accountId, nowMs);
    void pollAccountQuota(provider, latest, {
      force: opts.reason === "rest",
      maxAgeMs: STATS_CACHE_TTL_MS,
      background: true,
    }).catch(() => undefined);
    return true;
  }

  function recheckRestingAccountsForProvider(
    provider: HubProvider,
    nowMs = Date.now(),
    maxCount = Number.POSITIVE_INFINITY,
  ): number {
    if (!isSubscriptionProvider(provider.type) || !provider.enabled) return 0;
    const accounts = ctx.store.listProviderAccounts(provider.id);
    const limitsByAccount = ctx.store.listProviderAccountLimits(provider.id, new Date(nowMs));
    let started = 0;
    for (const acc of accounts) {
      if (started >= maxCount) break;
      const knownLongUntil = longRestUntilMs.get(acc.id);
      if (knownLongUntil !== undefined && knownLongUntil <= nowMs) {
        longRestUntilMs.delete(acc.id);
      }
      if (!shouldRecheckLongRest(acc, limitsByAccount.get(acc.id), nowMs, lastRestRecheckMs.get(acc.id), longRestUntilMs.get(acc.id))) {
        continue;
      }
      if (triggerBackgroundQuotaPoll(provider, acc.id, { reason: "rest", nowMs })) {
        started++;
      }
    }
    return started;
  }

  function refreshStaleQuotasForProvider(provider: HubProvider, nowMs = Date.now()): number {
    if (!isSubscriptionProvider(provider.type) || !provider.enabled) return 0;
    const enabledSubs = ctx.store
      .listProviderAccounts(provider.id)
      .filter((a) => !a.disabled && a.kind === "subscription");
    if (enabledSubs.length < 2) return 0;
    let started = 0;
    for (const acc of enabledSubs) {
      if (accountQuotaStatus(acc, provider.type, undefined, nowMs).needsRefresh) {
        if (triggerBackgroundQuotaPoll(provider, acc.id, { reason: "stale", nowMs })) started++;
      }
    }
    return started;
  }

  ctx.recheckRestingAccounts = (nowMs = Date.now()) => {
    for (const provider of ctx.store.listProviders()) {
      if (!provider.enabled || !isSubscriptionProvider(provider.type)) continue;
      recheckRestingAccountsForProvider(provider, nowMs, Number.POSITIVE_INFINITY);
    }
  };

  /** Timer-driven background checks (stale quota refresh + >15m rest recheck); never triggered by proxy requests (R11-F5). */
  ctx.runBackgroundPoolChecks = (nowMs = Date.now()) => {
    for (const provider of ctx.store.listProviders()) {
      if (!provider.enabled || !isSubscriptionProvider(provider.type)) continue;
      recheckRestingAccountsForProvider(provider, nowMs, Number.POSITIVE_INFINITY);
      refreshStaleQuotasForProvider(provider, nowMs);
    }
  };

  function maybePruneChats(now: Date): void {
    const nowMs = now.getTime();
    if (nowMs - lastChatPruneMs < CHAT_PRUNE_INTERVAL_MS) return;
    lastChatPruneMs = nowMs;
    try {
      ctx.store.pruneChatAccounts(now);
      ctx.store.pruneExpiredAccountLimits(now);
    } catch {
      // non-fatal background maintenance
    }
  }

  /**
   * Refuse a request in words the chat can show, keeping each vendor's error shape (R11-F2).
   * Claude Code obeys `x-should-retry`, Codex CLI stops on `usage_limit_reached`, and Antigravity
   * receives Google's `{ error: { code, status, type, message, resetAt } }` shape.
   */
  function refuse(
    c: Context<HubEnv>,
    provider: HubProvider,
    access: HubProviderAccess,
    check?: RollingBudgetCheckResult,
    extraHeaders?: Headers,
  ): Response {
    if (check && !check.allowed) {
      c.header("x-should-retry", "false");
      if (provider.type === "codex") {
        return buildVendorErrorResponse({
          providerType: provider.type,
          status: 429,
          kind: "usage_limit_reached",
          message: access.message,
          resetAt: access.resetAt,
          shouldRetry: false,
          headers: extraHeaders,
        });
      }
      return budgetExceededResponse(c, check);
    }
    const limit = access.state === "budget_used" || access.state === "busy";
    return buildVendorErrorResponse({
      providerType: provider.type,
      status: limit ? 429 : 503,
      kind: `hub_${access.state}`,
      message: access.message,
      resetAt: limit ? access.resetAt : null,
      shouldRetry: false,
      headers: extraHeaders,
    });
  }

  // -- shared account refresh & quota polling helpers ------------------------

  async function refreshAccountTokens(
    provider: HubProvider,
    account: HubProviderAccount,
    opts: { force?: boolean; staleAccessToken?: string; fetchFn?: FetchLike } = {},
  ): Promise<HubProviderAccount> {
    const fetchFn = opts.fetchFn ?? ctx.fetch;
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
            ? await refreshClaudeToken(latest.refreshToken, fetchFn)
            : provider.type === "codex"
              ? await refreshCodexToken(latest.refreshToken, fetchFn)
              : await refreshAntigravityToken(
                  latest.refreshToken,
                  {
                    clientVariant: getAntigravityVariant(provider, latest),
                    accountTrack: getAntigravityTrack(latest),
                    ...getAntigravityOAuthCredentials(provider, latest),
                  },
                  fetchFn,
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
        if (!(err instanceof VendorCallBudgetExhaustedError)) {
          const msg = `token refresh failed: ${errorMessage(err)}`;
          ctx.store.markProviderAccountError(latest.id, msg);
        }
        throw err;
      }
    });
  }

  async function ensureAntigravityProject(account: HubProviderAccount, fetchFn: FetchLike = ctx.fetch): Promise<HubProviderAccount> {
    if (account.projectId) return account;
    const track = getAntigravityTrack(account);
    const info = await discoverAntigravityProject(
      account.accessToken,
      { accountTrack: track, pollIntervalMs: 100 },
      fetchFn,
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
    opts: { force?: boolean; maxAgeMs?: number; background?: boolean } = {},
  ): Promise<HubProviderAccount> {
    if (account.kind !== "subscription" || account.disabled) return account;
    const existing = inflightQuotaPolls.get(account.id);
    if (existing) return existing;

    const maxAgeMs = opts.maxAgeMs ?? STATS_CACHE_TTL_MS;
    if (!opts.force && account.quota && account.quotaUpdatedAt && !account.quota.error) {
      const age = Date.now() - Date.parse(account.quotaUpdatedAt);
      if (Number.isFinite(age) && age < maxAgeMs) return account;
    }

    const run = (async (): Promise<HubProviderAccount> => {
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
            return await fetchAntigravityUsageStats(
              withProject.accessToken,
              withProject.projectId!,
              { accountTrack: track, singleRequest: Boolean(opts.background) },
              ctx.fetch,
            );
          } catch (err) {
            if (opts.background) throw err;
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
        const updated = ctx.store.updateProviderAccountQuota(current.id, merged, merged.fetchedAt) ?? current;
        return reconcileRestsFromQuota(provider, updated, merged);
      } catch (err) {
        const msg = errorMessage(err);
        const errorSnap: ProviderQuotaSnapshot = {
          ...(current.quota ?? { windows: [] }),
          fetchedAt: new Date().toISOString(),
          source: "poll",
          error: msg,
        };
        return ctx.store.updateProviderAccountQuota(current.id, errorSnap, errorSnap.fetchedAt) ?? current;
      } finally {
        lastBackgroundPollMs.set(account.id, Date.now());
      }
    })().finally(() => {
      if (inflightQuotaPolls.get(account.id) === run) inflightQuotaPolls.delete(account.id);
    });

    inflightQuotaPolls.set(account.id, run);
    return run;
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
    const provider = slug ? ctx.store.resolveProviderByAddress(slug) : null;
    if (!provider) return c.json({ error: `provider '${slug}' not found` }, 404);
    if (!provider.enabled) return refuse(c, provider, providerAccess(ctx.store, user, provider));

    if (!isProviderAllowedForUser(user, provider)) {
      return c.json({ error: `provider '${provider.slug}' is not allowed for this user` }, 403);
    }

    const budgetCheck = ctx.store.checkUserRollingBudget(user);
    const budgetAccess = userBudgetAccess(ctx.store, user, budgetCheck);
    if (!budgetCheck.allowed || budgetAccess.state !== "ready") return refuse(c, provider, budgetAccess, budgetCheck);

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
    const agyRequestedModel = provider.type === "antigravity" ? parseAntigravityActionModel(rest) : undefined;
    const requestedModel = agyRequestedModel || requested.model || undefined;

    const nowDate = new Date();
    const access = providerAccess(ctx.store, user, provider, nowDate, requestedModel);
    if (access.state !== "ready") return refuse(c, provider, access);

    const acc = newUsageAccumulator(requested.model, requested.serviceTier);
    const startedAt = Date.now();
    const upstreamTag = `native:${provider.type}`;
    let usageRecorded = false;
    const recordUsageOnce = (
      accountId: string | null,
      t: { statusCode: number; startedAt: number; ttftMs: number | null },
    ): void => {
      if (usageRecorded) return;
      usageRecorded = true;
      recordNativeUsage(user, provider, accountId, acc, t);
    };

    const attachHubHeaders = (headers: Headers): Headers => {
      headers.set("x-helm-hub-provider", provider.slug);
      headers.set("x-helm-hub-upstream", upstreamTag);
      setBudgetHeaders(headers, budgetCheck.status);
      return headers;
    };

    const hubErrorHeaders = (): Headers => attachHubHeaders(new Headers());

    const methodUpper = req.method.toUpperCase();
    const cleanRest = rest.replace(/\/+$/, "") || "/";
    const isModelDiscoveryRequest =
      (methodUpper === "GET" || methodUpper === "HEAD") &&
      /^\/(?:v1\/|v1beta\/|codex\/)?models(?:\/[^:]*)?$/i.test(cleanRest);
    const isTokenCountRequest =
      methodUpper === "POST" &&
      (/^\/(?:v1\/)?messages\/count_tokens$/i.test(cleanRest) ||
        /:counttokens$/i.test(cleanRest) ||
        /^\/(?:v1\/|codex\/)?responses\/input_tokens$/i.test(cleanRest));
    /** Utility calls that do not bill inference tokens never count for balance or chat affinity (R11-F7). */
    const isZeroCostUtility = isModelDiscoveryRequest || isTokenCountRequest;

    const finalizeResponse = async (
      upstream: Response,
      plan: UpstreamForwardPlan,
      accountId: string | null,
      releaseInUse?: () => void,
    ): Promise<Response> => {
      let handedToStream = false;
      try {
        acc.serviceTier = headerServiceTier(upstream.headers) || acc.serviceTier;
        const outHeaders = new Headers(upstream.headers);
        for (const h of STRIPPED_RESPONSE_HEADERS) outHeaders.delete(h);
        attachHubHeaders(outHeaders);

        // Single vendor error exit:
        // - 400, 404, 413, 422, and request-dependent 429 pass back the vendor's exact JSON shape,
        //   status, type, code, param, details, and message UNCHANGED unless it mentions any account
        //   detail behind the Hub.
        // - 401, 402, 403, non-request-dependent 429, 5xx (and any account-leaking 4xx): plain Hub text
        //   in the vendor's shape; original kept on the admin page / server log.
        if (upstream.status >= 400) {
          const ttftMs = Date.now() - startedAt;
          const rawErr = await upstream.text().catch(() => "");
          ctx.log(`upstream ${provider.slug} returned HTTP ${upstream.status}: ${briefVendorError(rawErr)}`);
          if (!isModelDiscoveryRequest) {
            recordUsageOnce(accountId, { statusCode: upstream.status, startedAt, ttftMs });
          }
          const retryHdr = upstream.headers.get("retry-after")?.trim();
          const retrySec = retryHdr && /^\d+(?:\.\d+)?$/.test(retryHdr) ? Number(retryHdr) : undefined;
          const knownAccountTokens = ctx.store.listAllAccountIdentityTokens();
          return buildSafeVendorErrorResponse({
            providerType: provider.type,
            providerLabel: providerLabel(provider),
            upstreamStatus: upstream.status,
            rawBody: rawErr,
            knownAccountTokens,
            retryAfterSec: retrySec,
            headers: outHeaders,
            onRedacted: (brief) => {
              if (accountId && brief) {
                ctx.store.markProviderAccountError(accountId, `HTTP ${upstream.status}: ${brief}`);
              }
            },
          });
        }

        const streamKnownTokens = ctx.store.listAllAccountIdentityTokens();
        const streamSanitizeOpts = {
          providerType: provider.type,
          providerLabel: providerLabel(provider),
          knownAccountTokens: streamKnownTokens,
          onAccountError: (brief: string) => {
            ctx.log(`upstream ${provider.slug} stream error redacted: ${brief}`);
            if (accountId && brief) {
              ctx.store.markProviderAccountError(accountId, `Stream error: ${brief}`);
            }
          },
        };

        // 1. Live models catalog adaptation (Antigravity `:fetchAvailableModels` or Codex `/backend-api/codex/models`).
        if (plan.adaptAntigravityModelsList || plan.adaptCodexModelsList) {
          const ttftMs = Date.now() - startedAt;
          const text = await upstream.text();
          if (!isModelDiscoveryRequest) {
            recordUsageOnce(accountId, { statusCode: upstream.status, startedAt, ttftMs });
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
          let text = await buffered.text();
          try {
            accumulateUsage(acc, JSON.parse(text));
          } catch {
            // non-JSON body
          }
          text = sanitizeVendorErrorJsonPayload(text, streamSanitizeOpts);
          recordUsageOnce(accountId, { statusCode: buffered.status, startedAt, ttftMs });
          const bufferedHeaders = new Headers(buffered.headers);
          for (const h of STRIPPED_RESPONSE_HEADERS) bufferedHeaders.delete(h);
          bufferedHeaders.set("content-type", "application/json; charset=utf-8");
          attachHubHeaders(bufferedHeaders);
          return new Response(text, { status: buffered.status, statusText: buffered.statusText, headers: bufferedHeaders });
        }

        const contentType = (upstream.headers.get("content-type") ?? "").toLowerCase();

        // 3. Streaming SSE passthrough (with optional Antigravity `v1internal` envelope unwrapping + stream error filter).
        if (contentType.includes("text/event-stream") && upstream.body) {
          const sourceStream = plan.unwrapAntigravitySse ? createAntigravitySseUnwrapStream(upstream.body) : upstream.body;
          let ttftMs: number | null = null;
          handedToStream = true;
          const stream = meteredStream(sourceStream, acc, {
            finishAnswersMs: ctx.finishAnswersMs,
            hideUsage: plan.hideUsage,
            sanitizeSseEvent: (ev) => sanitizeVendorSseEvent(ev, streamSanitizeOpts),
            onFirstByte: () => { ttftMs = Date.now() - startedAt; },
            onCancel: () => { releaseInUse?.(); },
            onEnd: () => {
              releaseInUse?.();
              recordUsageOnce(accountId, { statusCode: upstream.status, startedAt, ttftMs });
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
          if (text.includes('"error"')) {
            text = sanitizeVendorErrorJsonPayload(text, streamSanitizeOpts);
          }
          if (!isModelDiscoveryRequest) {
            recordUsageOnce(accountId, { statusCode: upstream.status, startedAt, ttftMs });
          }
          return new Response(text, { status: upstream.status, statusText: upstream.statusText, headers: outHeaders });
        }

        // 5. Any other binary/text payload: pass through untouched.
        if (!isModelDiscoveryRequest) {
          recordUsageOnce(accountId, { statusCode: upstream.status, startedAt, ttftMs });
        }
        return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: outHeaders });
      } finally {
        if (!handedToStream) releaseInUse?.();
      }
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
        recordUsageOnce(null, { statusCode: 502, startedAt, ttftMs: null });
        return buildVendorErrorResponse({
          providerType: provider.type,
          status: 502,
          kind: "hub_upstream_unreachable",
          message: `${providerLabel(provider)} could not be reached. Try again shortly.`,
          headers: hubErrorHeaders(),
        });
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
    maybePruneChats(nowDate);
    const chatModelGroup = modelGroupFor(provider.type, requestedModel);
    const chatKey = isZeroCostUtility
      ? undefined
      : extractChatKey(req.headers, bodyBytes, user.id, provider.id, chatModelGroup);
    const chatReservationKey = chatKey ? `${user.id}:${provider.id}:${chatKey.chatHash}` : undefined;
    const affinityRow = chatKey ? ctx.store.getChatAccount(user.id, provider.id, chatKey.chatHash, nowDate) : null;
    const reservedAccountId = !affinityRow && chatReservationKey ? poolTracker.getReservedChatAccount(chatReservationKey) : undefined;
    const affinityAccountId = affinityRow?.accountId ?? reservedAccountId;

    const nowMs = nowDate.getTime();
    const allAccounts = ctx.store.listProviderAccounts(provider.id);
    const limitsByAccount = ctx.store.listProviderAccountLimits(provider.id, nowDate);
    const selection = choosePoolAccounts({
      providerType: provider.type,
      accounts: allAccounts,
      limitsByAccount,
      access: user.accountAccess,
      firstKind: provider.config.firstKind,
      model: requestedModel,
      affinityAccountId,
      inUseCounts: poolTracker.inUseSnapshot(),
      recentAssignments: poolTracker.recentSnapshot(nowMs),
      turnCursor: poolTracker.getCursor(provider.id),
      nowMs,
    });
    const candidates = selection.candidates;
    if (candidates.length === 0) {
      return refuse(c, provider, providerAccess(ctx.store, user, provider, nowDate, requestedModel), undefined, hubErrorHeaders());
    }

    // Reserve the chosen account synchronously before any `await` so concurrent first requests of the
    // same new chat (title + answer, or subagents) all land on one account.
    let activeReservation = chatReservationKey ? poolTracker.reserveChat(chatReservationKey, candidates[0]!.id) : undefined;
    const isNewChatAssignment = Boolean(
      chatKey &&
        !affinityRow &&
        (activeReservation?.isFirst || candidates[0]?.id !== reservedAccountId),
    );

    const accountRefused = (message?: string) =>
      buildVendorErrorResponse({
        providerType: provider.type,
        status: 502,
        kind: "hub_account_refused",
        message: message ?? `The Hub could not sign in to ${providerLabel(provider)}. Whoever runs the Hub has to check its account.`,
        shouldRetry: false,
        headers: hubErrorHeaders(),
      });

    const accountSetupFailed = () =>
      buildVendorErrorResponse({
        providerType: provider.type,
        status: 503,
        kind: "hub_account_unavailable",
        message: `The Hub could not set up ${providerLabel(provider)}. Whoever runs the Hub has to check its account.`,
        shouldRetry: false,
        headers: hubErrorHeaders(),
      });

    const upstreamUnreachable = () =>
      buildVendorErrorResponse({
        providerType: provider.type,
        status: 502,
        kind: "hub_upstream_unreachable",
        message: `${providerLabel(provider)} could not be reached. Try again shortly.`,
        headers: hubErrorHeaders(),
      });

    // Single per-request upstream call budget (R8-F4, R11-F5): at most 6 vendor calls in all,
    // including token refresh, Antigravity project discovery, fallback host, and 404 model lookup.
    // Background quota/rest checks run strictly on the Hub's timer, never triggered by requests.
    let vendorCalls = 0;
    const hasCallBudget = (needed = 1): boolean => vendorCalls + needed <= MAX_VENDOR_CALLS_PER_REQUEST;
    const budgetedFetch: FetchLike = (input, init) => {
      if (vendorCalls >= MAX_VENDOR_CALLS_PER_REQUEST) throw new VendorCallBudgetExhaustedError();
      vendorCalls++;
      return ctx.fetch(input, init);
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

    const agyThinkingLevel = agyRequestedModel ? extractAntigravityThinkingLevel(bodyBytes) : undefined;

    const sendWithFallback = async (
      account: HubProviderAccount,
    ): Promise<{ upstream: Response; plan: UpstreamForwardPlan }> => {
      const send = (p: UpstreamForwardPlan) =>
        budgetedFetch(new Request(p.url, { method: p.method, headers: p.headers, body: p.body ?? undefined, redirect: "manual" }));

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
          if (res.status < 500 || !hasCallBudget(1)) return { upstream: res, plan: primaryPlan };
          // Antigravity primary endpoint returned 5xx -> retry once on fallback host if call budget permits.
          await res.body?.cancel().catch(() => {});
          const fallbackPlan = buildPlanForAccount(account, ANTIGRAVITY_FALLBACK_BASE_URL, modelOverride);
          return { upstream: await send(fallbackPlan), plan: fallbackPlan };
        } catch (err) {
          if (err instanceof VendorCallBudgetExhaustedError || !hasCallBudget(1)) throw err;
          const fallbackPlan = buildPlanForAccount(account, ANTIGRAVITY_FALLBACK_BASE_URL, modelOverride);
          return { upstream: await send(fallbackPlan), plan: fallbackPlan };
        }
      };

      const first = await sendAgy(initialModel);
      if (first.upstream.status !== 404 || !agyRequestedModel || !hasCallBudget(2)) {
        return first;
      }

      // Reactive 404 self-heal: fetch live `:fetchAvailableModels` (zero caching) to find a suffixed match
      // for brand-new models or accounts without a prior quota snapshot.
      const liveModels = await fetchAntigravityAvailableModelIds(
        account.accessToken,
        account.projectId!,
        { accountTrack: getAntigravityTrack(account) },
        budgetedFetch,
      ).catch(() => []);
      const resolvedModel = resolveAntigravityModelCandidate(agyRequestedModel, agyThinkingLevel, liveModels);
      if (!resolvedModel || resolvedModel === initialModel || !hasCallBudget(1)) {
        return first;
      }
      await first.upstream.body?.cancel().catch(() => {});
      acc.model = resolvedModel;
      return sendAgy(resolvedModel);
    };

    const triedAccountIds = new Set<string>();
    let accountsTried = 0;
    let lastFetchErr: unknown;
    let lastAttempt: { accountId: string; statusCode: number; resetAt?: string | null } | null = null;
    let reservationFailed = true;
    try {
      for (let i = 0; i < candidates.length; i++) {
        if (accountsTried >= MAX_ACCOUNTS_PER_REQUEST || !hasCallBudget(1)) break;
        const candidate = candidates[i]!;
        if (triedAccountIds.has(candidate.id)) continue;
        triedAccountIds.add(candidate.id);

        // When failing over to a backup candidate, give up the failed account's reservation and reserve the new one.
        if (i > 0 && chatReservationKey) {
          activeReservation?.release(true);
          activeReservation = poolTracker.reserveChat(chatReservationKey, candidate.id);
        }

        // Re-read account in case it was disabled or deleted while an earlier attempt ran.
        const freshAccount = ctx.store.getProviderAccount(candidate.id);
        if (!freshAccount || freshAccount.disabled) {
          activeReservation?.release(true);
          if (i < candidates.length - 1) continue;
          if (lastAttempt && !isModelDiscoveryRequest) {
            recordUsageOnce(lastAttempt.accountId, {
              statusCode: lastAttempt.statusCode,
              startedAt,
              ttftMs: Date.now() - startedAt,
            });
          }
          const nowAccess = providerAccess(ctx.store, user, provider, new Date(), requestedModel);
          if (nowAccess.state !== "ready") return refuse(c, provider, nowAccess, undefined, hubErrorHeaders());
          if (lastAttempt) {
            const desc = describeVendorError(providerLabel(provider), lastAttempt.statusCode);
            return buildVendorErrorResponse({
              providerType: provider.type,
              status: desc.status,
              kind: desc.kind,
              message: desc.message,
              resetAt: lastAttempt.resetAt ?? null,
              shouldRetry: desc.shouldRetry,
              headers: hubErrorHeaders(),
            });
          }
          return accountSetupFailed();
        }
        let account = freshAccount;
        accountsTried++;
        const canFailover = (): boolean =>
          accountsTried < MAX_ACCOUNTS_PER_REQUEST && hasCallBudget(1) && i < candidates.length - 1;

        const isAccountStillLive = (id: string): HubProviderAccount | null => {
          const cur = ctx.store.getProviderAccount(id);
          return cur && !cur.disabled ? cur : null;
        };

        const releaseInUse = poolTracker.acquire(account.id);
        const onClientAbort = () => releaseInUse();
        req.signal.addEventListener("abort", onClientAbort, { once: true });
        let handedOff = false;

        try {
          // Proactive token refresh before expiry.
          if (isTokenExpiringSoon(account.expiresAt) && account.refreshToken) {
            try {
              account = await refreshAccountTokens(provider, account, {
                staleAccessToken: account.accessToken,
                fetchFn: budgetedFetch,
              });
            } catch (err) {
              ctx.log(`proactive token refresh failed for account ${account.id}: ${errorMessage(err)}`);
              lastFetchErr = err;
              lastAttempt = { accountId: account.id, statusCode: 502 };
              activeReservation?.release(true);
              if (canFailover()) continue;
              if (!isModelDiscoveryRequest) recordUsageOnce(account.id, { statusCode: 502, startedAt, ttftMs: null });
              return accountRefused();
            }
            const afterRefresh = isAccountStillLive(account.id);
            if (!afterRefresh) {
              lastAttempt = { accountId: account.id, statusCode: 503 };
              activeReservation?.release(true);
              if (canFailover()) continue;
              if (!isModelDiscoveryRequest) recordUsageOnce(account.id, { statusCode: 503, startedAt, ttftMs: null });
              const nowAccess = providerAccess(ctx.store, user, provider, new Date(), requestedModel);
              return nowAccess.state !== "ready" ? refuse(c, provider, nowAccess, undefined, hubErrorHeaders()) : accountSetupFailed();
            }
            account = afterRefresh;
          }

          // Antigravity accounts require a companion projectId.
          if (provider.type === "antigravity" && !account.projectId) {
            try {
              account = await ensureAntigravityProject(account, budgetedFetch);
            } catch (err) {
              if (!(err instanceof VendorCallBudgetExhaustedError)) {
                ctx.log(`antigravity project discovery failed for account ${account.id}: ${errorMessage(err)}`);
                ctx.store.markProviderAccountError(account.id, `project discovery failed: ${briefVendorError(errorMessage(err))}`);
              }
              lastFetchErr = err;
              lastAttempt = { accountId: account.id, statusCode: 503 };
              activeReservation?.release(true);
              if (canFailover()) continue;
              if (!isModelDiscoveryRequest) recordUsageOnce(account.id, { statusCode: 503, startedAt, ttftMs: null });
              return accountSetupFailed();
            }
            const afterProject = isAccountStillLive(account.id);
            if (!afterProject) {
              lastAttempt = { accountId: account.id, statusCode: 503 };
              activeReservation?.release(true);
              if (canFailover()) continue;
              if (!isModelDiscoveryRequest) recordUsageOnce(account.id, { statusCode: 503, startedAt, ttftMs: null });
              const nowAccess = providerAccess(ctx.store, user, provider, new Date(), requestedModel);
              return nowAccess.state !== "ready" ? refuse(c, provider, nowAccess, undefined, hubErrorHeaders()) : accountSetupFailed();
            }
            account = afterProject;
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
            if (!(err instanceof VendorCallBudgetExhaustedError)) {
              ctx.store.markProviderAccountError(account.id, briefVendorError(errorMessage(err)) || errorMessage(err));
            }
            lastFetchErr = err;
            lastAttempt = { accountId: account.id, statusCode: 502 };
            activeReservation?.release(true);
            if (canFailover()) continue;
            if (!isModelDiscoveryRequest) recordUsageOnce(account.id, { statusCode: 502, startedAt, ttftMs: null });
            return upstreamUnreachable();
          }

          // Evaluate upstream status in a bounded loop so a post-400 foreign-signature retry still goes
          // through the exact same sanitized 401/402/403/429/5xx handlers (R11-F2).
          let did401Refresh = false;
          let didForeignStrip = false;
          let failOverToNextAccount = false;

          while (true) {
            lastAttempt = { accountId: account.id, statusCode: upstream.status };

            // 401 retry: atomically refresh once via SingleflightRefreshLock and retry the request.
            if (upstream.status === 401 && !did401Refresh && account.refreshToken && hasCallBudget(2)) {
              did401Refresh = true;
              await upstream.body?.cancel().catch(() => {});
              try {
                account = await refreshAccountTokens(provider, account, {
                  force: true,
                  staleAccessToken: account.accessToken,
                  fetchFn: budgetedFetch,
                });
              } catch (err) {
                ctx.log(`401 refresh retry failed for account ${account.id}: ${errorMessage(err)}`);
                lastFetchErr = err;
                lastAttempt = { accountId: account.id, statusCode: 502 };
                activeReservation?.release(true);
                if (canFailover()) {
                  failOverToNextAccount = true;
                  break;
                }
                if (!isModelDiscoveryRequest) recordUsageOnce(account.id, { statusCode: 502, startedAt, ttftMs: null });
                return accountRefused();
              }
              const after401Refresh = isAccountStillLive(account.id);
              if (!after401Refresh) {
                lastAttempt = { accountId: account.id, statusCode: 503 };
                activeReservation?.release(true);
                if (canFailover()) {
                  failOverToNextAccount = true;
                  break;
                }
                if (!isModelDiscoveryRequest) recordUsageOnce(account.id, { statusCode: 503, startedAt, ttftMs: null });
                const nowAccess = providerAccess(ctx.store, user, provider, new Date(), requestedModel);
                return nowAccess.state !== "ready" ? refuse(c, provider, nowAccess, undefined, hubErrorHeaders()) : accountSetupFailed();
              }
              account = after401Refresh;
              try {
                ({ upstream, plan } = await sendWithFallback(account));
              } catch (err) {
                ctx.log(`401 retry send failed for account ${account.id}: ${errorMessage(err)}`);
                if (!(err instanceof VendorCallBudgetExhaustedError)) {
                  ctx.store.markProviderAccountError(account.id, briefVendorError(errorMessage(err)) || errorMessage(err));
                }
                lastFetchErr = err;
                lastAttempt = { accountId: account.id, statusCode: 502 };
                activeReservation?.release(true);
                if (canFailover()) {
                  failOverToNextAccount = true;
                  break;
                }
                if (!isModelDiscoveryRequest) recordUsageOnce(account.id, { statusCode: 502, startedAt, ttftMs: null });
                return accountRefused();
              }
              continue;
            }

            if (upstream.status === 401) {
              const raw401 = await upstream.text().catch(() => "");
              const brief = briefVendorError(raw401);
              ctx.store.markProviderAccountError(
                account.id,
                brief ? `HTTP 401: ${brief}` : "HTTP 401: the vendor refused this account",
              );
              activeReservation?.release(true);
              if (canFailover()) {
                failOverToNextAccount = true;
                break;
              }
              if (!isModelDiscoveryRequest) recordUsageOnce(account.id, { statusCode: 401, startedAt, ttftMs: Date.now() - startedAt });
              return accountRefused();
            }

            // HTTP 400: NEVER treated as out-of-credit and NEVER retried on another account (R11-F3).
            // Only strips foreign reasoning/thinking/thought signatures once on the SAME account.
            if (upstream.status === 400) {
              const text = await upstream.text().catch(() => "");
              const trimmed =
                !didForeignStrip && bodyBytes && hasCallBudget(1) && provider.type === "codex" && isForeignReasoningError(text)
                  ? withoutEncryptedReasoning(bodyBytes)
                  : !didForeignStrip && bodyBytes && hasCallBudget(1) && provider.type === "claude" && isForeignThinkingError(text)
                    ? withoutThinkingBlocks(bodyBytes)
                    : !didForeignStrip && bodyBytes && hasCallBudget(1) && provider.type === "antigravity" && isForeignThoughtSignatureError(text)
                      ? withoutThoughtSignatures(bodyBytes)
                      : null;
              if (trimmed) {
                didForeignStrip = true;
                const stillLive = isAccountStillLive(account.id);
                if (!stillLive) {
                  lastAttempt = { accountId: account.id, statusCode: 503 };
                  activeReservation?.release(true);
                  if (canFailover()) {
                    failOverToNextAccount = true;
                    break;
                  }
                  if (!isModelDiscoveryRequest) recordUsageOnce(account.id, { statusCode: 503, startedAt, ttftMs: Date.now() - startedAt });
                  const nowAccess = providerAccess(ctx.store, user, provider, new Date(), requestedModel);
                  return nowAccess.state !== "ready" ? refuse(c, provider, nowAccess, undefined, hubErrorHeaders()) : accountSetupFailed();
                }
                account = stillLive;
                bodyBytes = trimmed as Uint8Array<ArrayBuffer>;
                try {
                  ({ upstream, plan } = await sendWithFallback(account));
                } catch (err) {
                  if (!(err instanceof VendorCallBudgetExhaustedError)) {
                    ctx.store.markProviderAccountError(account.id, briefVendorError(errorMessage(err)) || errorMessage(err));
                  }
                  lastFetchErr = err;
                  lastAttempt = { accountId: account.id, statusCode: 502 };
                  activeReservation?.release(true);
                  if (canFailover()) {
                    failOverToNextAccount = true;
                    break;
                  }
                  if (!isModelDiscoveryRequest) recordUsageOnce(account.id, { statusCode: 502, startedAt, ttftMs: null });
                  return upstreamUnreachable();
                }
                continue;
              }
              reservationFailed = false;
              upstream = new Response(text, { status: 400, statusText: upstream.statusText, headers: upstream.headers });
              req.signal.removeEventListener("abort", onClientAbort);
              handedOff = true;
              return await finalizeResponse(upstream, plan, account.id, releaseInUse);
            }

            // HTTP 402: structured out-of-credit for API-key accounts only (R11-F3).
            if (upstream.status === 402) {
              const text = await upstream.text().catch(() => "");
              const brief = briefVendorError(text);
              if (account.kind === "api_key") {
                const untilIso = new Date(Date.now() + OUT_OF_CREDIT_COOLDOWN_MS).toISOString();
                ctx.store.markProviderAccountError(account.id, "Out of credit", untilIso);
                lastAttempt = { accountId: account.id, statusCode: 402, resetAt: untilIso };
              } else {
                ctx.store.markProviderAccountError(account.id, brief ? `HTTP 402: ${brief}` : "HTTP 402");
              }
              activeReservation?.release(true);
              if (canFailover()) {
                failOverToNextAccount = true;
                break;
              }
              if (!isModelDiscoveryRequest) recordUsageOnce(account.id, { statusCode: 402, startedAt, ttftMs: Date.now() - startedAt });
              const nowAccess = providerAccess(ctx.store, user, provider, new Date(), requestedModel);
              return nowAccess.state === "ready"
                ? accountRefused(
                    account.kind === "api_key"
                      ? `The Hub's ${providerLabel(provider)} account is out of credit. Whoever runs the Hub has to check it.`
                      : undefined,
                  )
                : refuse(c, provider, nowAccess, undefined, hubErrorHeaders());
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
              if (updated) account = reconcileRestsFromQuota(provider, updated, merged);
            }

            // Multi-account failover on upstream 429: rest this account (whole account or model group) and try next candidate.
            if (upstream.status === 429) {
              const bodyText = await upstream.text().catch(() => "");
              const brief = briefVendorError(bodyText);

              // Structured out-of-credit on API-key accounts (e.g. OpenAI 429 insufficient_quota) (R11-F3).
              if (account.kind === "api_key" && isOutOfCreditError(429, bodyText)) {
                const untilIso = new Date(Date.now() + OUT_OF_CREDIT_COOLDOWN_MS).toISOString();
                ctx.store.markProviderAccountError(account.id, "Out of credit", untilIso);
                lastAttempt = { accountId: account.id, statusCode: 429, resetAt: untilIso };
                activeReservation?.release(true);
                if (canFailover()) {
                  failOverToNextAccount = true;
                  break;
                }
                if (!isModelDiscoveryRequest) recordUsageOnce(account.id, { statusCode: 429, startedAt, ttftMs: Date.now() - startedAt });
                const nowAccess = providerAccess(ctx.store, user, provider, new Date(), requestedModel);
                return nowAccess.state === "ready"
                  ? accountRefused(`The Hub's ${providerLabel(provider)} account is out of credit. Whoever runs the Hub has to check it.`)
                  : refuse(c, provider, nowAccess, undefined, hubErrorHeaders());
              }

              // Request-dependent 429 (prompt too long, unknown model) NEVER rests an account or fails over.
              if (isRequestDependentLimitError(bodyText)) {
                upstream = new Response(bodyText, { status: 429, statusText: upstream.statusText, headers: upstream.headers });
                req.signal.removeEventListener("abort", onClientAbort);
                handedOff = true;
                return await finalizeResponse(upstream, plan, account.id, releaseInUse);
              }

              const restNowMs = Date.now();
              const restDecision = parseRestDecision({
                providerType: provider.type,
                model: requestedModel,
                headers: upstream.headers,
                bodyText,
                passiveQuota,
                storedQuota: account.quota,
                nowMs: restNowMs,
              });
              const restReason = brief ? `HTTP 429: ${brief}` : "HTTP 429 rate limited";
              if (restDecision.scope === "group" && restDecision.group) {
                ctx.store.setAccountLimit(account.id, restDecision.group, restDecision.until, restReason);
              } else {
                ctx.store.markProviderAccountError(account.id, restReason, restDecision.until);
              }
              const restUntilMs = Date.parse(restDecision.until);
              if (Number.isFinite(restUntilMs) && restUntilMs - restNowMs > REST_RECHECK_INTERVAL_MS) {
                lastRestRecheckMs.set(account.id, restNowMs);
                const prevUntil = longRestUntilMs.get(account.id) ?? 0;
                if (restUntilMs > prevUntil) longRestUntilMs.set(account.id, restUntilMs);
              }
              lastAttempt = { accountId: account.id, statusCode: 429, resetAt: restDecision.until };
              activeReservation?.release(true);
              if (canFailover()) {
                failOverToNextAccount = true;
                break;
              }
              if (!isModelDiscoveryRequest) recordUsageOnce(account.id, { statusCode: 429, startedAt, ttftMs: Date.now() - startedAt });
              const nowAccess = providerAccess(ctx.store, user, provider, new Date(), requestedModel);
              if (nowAccess.state === "busy") {
                return refuse(c, provider, nowAccess, undefined, hubErrorHeaders());
              }
              // Even when another account is still ready (e.g. 3-account cap reached), never leak raw vendor 429 body (R11-F2).
              return buildVendorErrorResponse({
                providerType: provider.type,
                status: 429,
                kind: "rate_limit_error",
                message: `${providerLabel(provider)} is busy right now. Try again shortly.`,
                resetAt: restDecision.until,
                headers: hubErrorHeaders(),
              });
            }

            // Failover on 403 or 5xx before any byte reaches the client; never return raw vendor body (R11-F2).
            if (upstream.status === 403 || upstream.status >= 500) {
              const rawErr = await upstream.text().catch(() => "");
              const brief = briefVendorError(rawErr);
              ctx.store.markProviderAccountError(
                account.id,
                brief ? `HTTP ${upstream.status}: ${brief}` : `HTTP ${upstream.status}`,
              );
              activeReservation?.release(true);
              if (canFailover()) {
                failOverToNextAccount = true;
                break;
              }
              if (!isModelDiscoveryRequest) {
                recordUsageOnce(account.id, { statusCode: upstream.status, startedAt, ttftMs: Date.now() - startedAt });
              }
              const retryHdr = upstream.headers.get("retry-after")?.trim();
              const retrySec = retryHdr && /^\d+(?:\.\d+)?$/.test(retryHdr) ? Number(retryHdr) : undefined;
              const desc = describeVendorError(providerLabel(provider), upstream.status, rawErr);
              return buildVendorErrorResponse({
                providerType: provider.type,
                status: desc.status,
                kind: desc.kind,
                message: desc.message,
                retryAfterSec: retrySec,
                shouldRetry: desc.shouldRetry,
                headers: hubErrorHeaders(),
              });
            }

            if (upstream.status >= 200 && upstream.status < 400) {
              reservationFailed = false;
              if (!isZeroCostUtility) {
                if (isNewChatAssignment) {
                  poolTracker.recordNewAssignment(provider.id, account.id, Date.now(), user.id);
                } else if (!chatKey) {
                  poolTracker.advanceCursor(provider.id);
                }
                ctx.store.markProviderAccountUsed(account.id);
                if (chatKey) {
                  ctx.store.setChatAccount(user.id, provider.id, chatKey.chatHash, account.id, new Date());
                }
              }
            }

            req.signal.removeEventListener("abort", onClientAbort);
            handedOff = true;
            return await finalizeResponse(upstream, plan, account.id, releaseInUse);
          }

          if (failOverToNextAccount) continue;
        } finally {
          req.signal.removeEventListener("abort", onClientAbort);
          if (!handedOff) releaseInUse();
        }
      }
    } finally {
      activeReservation?.release(reservationFailed);
    }

    ctx.log(`all candidate accounts failed for '${provider.slug}': ${errorMessage(lastFetchErr)}`);
    if (!isModelDiscoveryRequest) {
      recordUsageOnce(lastAttempt?.accountId ?? null, {
        statusCode: lastAttempt?.statusCode ?? 502,
        startedAt,
        ttftMs: null,
      });
    }
    return upstreamUnreachable();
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
    const payload = {
      items: providers.map((p) => {
        const allowed = user && isProviderAllowedForUser(user, p);
        return redactAccountDetailsForViewer(
          {
            ...summarizeProvider(p, false),
            ...(allowed ? { access: budget?.state === "ready" ? providerAccess(ctx.store, user, p) : budget! } : {}),
          },
          admin,
        );
      }),
      vendors: user ? allowedVendors(ctx, user) : [],
    } satisfies HubProviderList;
    return c.json(redactAccountDetailsForViewer(payload, admin));
  });

  // -- admin provider CRUD ---------------------------------------------------

  app.get("/api/admin/providers", admin, (c) => {
    c.header("Cache-Control", "no-store");
    const items = ctx.store.listProviders().map((p) => summarizeProvider(p, true));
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
        const now = new Date();
        return {
          providerId: provider.id,
          slug: provider.slug,
          name: provider.name,
          type: provider.type,
          enabled: provider.enabled,
          accounts: updatedAccounts.map((acc) => summarizeAccount(provider.id, acc, now)),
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
    return c.json({ provider: summarizeProvider(provider, true) });
  });

  app.post("/api/admin/providers", admin, async (c) => {
    const body = await parseJsonBody(c, CreateProviderBodySchema);
    if (!body.ok) return body.response;
    const input = body.data;

    if (isPooledProviderType(input.type)) {
      const { provider, created } = ctx.store.ensurePooledProvider(input.type, {
        enabled: input.enabled,
        config: input.config,
      });
      if (created) {
        ctx.auth.audit(c, "Added a provider", { detail: provider.slug });
      }
      return c.json({ provider: summarizeProvider(provider, true) }, created ? 201 : 200);
    }

    if (!input.slug) {
      return c.json({ error: "openai_compatible providers require slug" }, 400);
    }
    if (!input.config?.baseUrl?.trim() || !input.config?.apiKey?.trim()) {
      return c.json({ error: "openai_compatible providers require config.baseUrl and config.apiKey" }, 400);
    }
    const slugBlocked = ctx.store.reservedSlugReason(input.slug);
    if (slugBlocked) {
      return c.json({ error: slugBlocked }, 409);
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
    return c.json({ provider: summarizeProvider(created, true) }, 201);
  });

  app.patch("/api/admin/providers/:id", admin, async (c) => {
    const existing = ctx.store.getProvider(c.req.param("id"));
    if (!existing) return c.json({ error: "provider not found" }, 404);
    const body = await parseJsonBody(c, PatchProviderBodySchema);
    if (!body.ok) return body.response;
    const patch = body.data;

    if (isPooledProviderType(existing.type)) {
      if (patch.slug !== undefined && patch.slug !== existing.slug) {
        return c.json({ error: `slug cannot be changed for '${existing.type}'` }, 400);
      }
      if (patch.name !== undefined && patch.name !== existing.name) {
        return c.json({ error: `name cannot be changed for '${existing.type}'` }, 400);
      }
    } else if (patch.slug && patch.slug !== existing.slug) {
      const slugBlocked = ctx.store.reservedSlugReason(patch.slug, existing.id);
      if (slugBlocked) return c.json({ error: slugBlocked }, 409);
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
    return c.json({ provider: updated ? summarizeProvider(updated, true) : null });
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
    const agyOAuthCreds =
      provider.type === "antigravity"
        ? getAntigravityOAuthCredentials(provider, undefined, {
            clientId: opts.oauthClientId,
            clientSecret: opts.oauthClientSecret,
          })
        : {};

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
                ...agyOAuthCreds,
              });
    } catch (err) {
      return c.json({ error: errorMessage(err) }, 400);
    }

    const sessionMeta: Record<string, unknown> = { ...(spec.metadata ?? {}) };
    if (provider.type === "antigravity") {
      if (agyOAuthCreds.clientId) sessionMeta.oauthClientId = agyOAuthCreds.clientId;
      if (agyOAuthCreds.clientSecret) sessionMeta.oauthClientSecret = agyOAuthCreds.clientSecret;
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
      ...(Object.keys(sessionMeta).length > 0 ? { metadata: sessionMeta } : {}),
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

    const sessionOAuthCreds =
      provider.type === "antigravity"
        ? getAntigravityOAuthCredentials(provider, undefined, {
            clientId: typeof session.metadata?.oauthClientId === "string" ? session.metadata.oauthClientId : undefined,
            clientSecret: typeof session.metadata?.oauthClientSecret === "string" ? session.metadata.oauthClientSecret : undefined,
          })
        : {};

    let tokens;
    try {
      tokens =
        provider.type === "claude"
          ? await exchangeClaudeOAuth(parsedCallback, session, ctx.fetch)
          : provider.type === "codex"
            ? await exchangeCodexOAuth(parsedCallback, session, ctx.fetch)
            : await exchangeAntigravityOAuth(parsedCallback, session, ctx.fetch, {
                pollIntervalMs: 100,
                ...sessionOAuthCreds,
              });
    } catch (err) {
      const status = err instanceof ProviderHttpError && err.status >= 400 && err.status < 500 ? 400 : 502;
      return c.json({ error: errorMessage(err) }, status);
    }

    const accountMetadata: Record<string, unknown> = { ...(tokens.metadata ?? {}) };
    if (provider.type === "antigravity") {
      if (sessionOAuthCreds.clientId) accountMetadata.oauthClientId = sessionOAuthCreds.clientId;
      if (sessionOAuthCreds.clientSecret) accountMetadata.oauthClientSecret = sessionOAuthCreds.clientSecret;
    }

    const { account: stored, renewed } = ctx.store.upsertProviderAccountWithStatus({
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
      metadata: accountMetadata,
    });
    ctx.auth.audit(c, "Connected a provider account", { detail: `${provider.slug}, ${stored.label}` });

    // Best-effort initial quota snapshot; never fail login if quota poll errors.
    const finalAccount = await pollAccountQuota(provider, stored, { force: true }).catch(() => stored);

    c.header("Cache-Control", "no-store");
    return c.json({ account: summarizeAccount(provider.id, finalAccount), renewed }, 201);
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
    return c.json({ account: summarizeAccount(provider.id, stored) }, 201);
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
      return c.json({ account: summarizeAccount(provider.id, refreshed) });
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
    if (clearCooldown) {
      ctx.store.clearAllAccountLimits(existing.id);
      longRestUntilMs.delete(existing.id);
      lastRestRecheckMs.delete(existing.id);
    }
    ctx.auth.audit(c, "Changed a provider account", { detail: `${provider.slug}, ${existing.label}` });
    return c.json({ account: updated ? summarizeAccount(provider.id, updated) : null });
  });

  app.delete("/api/admin/providers/:id/accounts/:accountId", admin, (c) => {
    const provider = ctx.store.getProvider(c.req.param("id"));
    if (!provider) return c.json({ error: "provider not found" }, 404);
    const existing = ctx.store.getProviderAccount(c.req.param("accountId"));
    if (!existing || existing.providerId !== provider.id) return c.json({ error: "account not found" }, 404);
    ctx.store.deleteProviderAccount(existing.id);
    poolTracker.forgetAccount(existing.id);
    longRestUntilMs.delete(existing.id);
    lastRestRecheckMs.delete(existing.id);
    lastBackgroundPollMs.delete(existing.id);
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
    const now = new Date();
    c.header("Cache-Control", "no-store");
    return c.json({
      providerId: provider.id,
      slug: provider.slug,
      accounts: refreshed.map((acc) => summarizeAccount(provider.id, acc, now)),
    });
  });

  return app;
}
