import { HubIdentitySchema, HubRoleSchema } from "@helm/protocol";
import { Hono } from "hono";
import { z } from "zod";
import {
  ApiKeyError,
  DUPLICATE_API_KEY_ERROR,
  generateWebhookToken,
  isAdmin,
  issueApiKey,
  isUniqueKeyHashError,
  prepareApiKey,
  requireUser,
  type HubEnv,
  type PreparedApiKey,
} from "../auth";
import { monthStart, type HubApiKey, type HubUser } from "../db";
import {
  gitOrgRepoUrl,
  gitUserRepoUrl,
  HUB_VERSION,
  intParam,
  orgWebhookBaseUrl,
  parseJsonBody,
  PROXY_PROVIDERS,
  webhookBaseUrl,
  type HubContext,
} from "../context";
import { toQueuedEvent } from "./events";
import { ensureUserCloudPod } from "./cloud";
import { ensureBareRepo, userRepoPath } from "./git";

/** Users, API keys, fleet overview (admin) and `GET /api/me` (any user). */

const ProvidersSchema = z.array(z.string().trim().min(1).max(64)).max(32);
const LimitSchema = z.number().int().nonnegative().nullable();
const UsdLimitSchema = z.number().finite().nonnegative().nullable();

const CreateUserSchema = z.object({
  email: z.string().trim().toLowerCase().min(3).max(254).regex(/^[^\s@]+@[^\s@]+$/, "invalid email"),
  name: z.string().trim().max(120).optional(),
  role: HubRoleSchema.default("member"),
  allowedProviders: ProvidersSchema.default([]),
  monthlyTokenLimit: LimitSchema.default(null),
  limit5hUsd: UsdLimitSchema.default(null),
  limitWeeklyUsd: UsdLimitSchema.default(null),
  limitMonthlyUsd: UsdLimitSchema.default(null),
  keyLabel: z.string().trim().max(80).default("initial"),
  key: z.string().optional(),
});

const PatchUserSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  role: HubRoleSchema.optional(),
  allowedProviders: ProvidersSchema.optional(),
  monthlyTokenLimit: LimitSchema.optional(),
  limit5hUsd: UsdLimitSchema.optional(),
  limitWeeklyUsd: UsdLimitSchema.optional(),
  limitMonthlyUsd: UsdLimitSchema.optional(),
  storageQuotaBytes: z.number().int().positive().nullable().optional(),
  disabled: z.boolean().optional(),
  /** Issue a new webhook token (invalidates the old webhook URL). */
  rotateWebhookToken: z.boolean().optional(),
});

const IssueKeySchema = z.object({
  label: z.string().trim().max(80).default(""),
  key: z.string().optional(),
});

const RenameKeySchema = z.object({
  label: z.string().trim().max(80),
});

const publicKey = (k: HubApiKey) => ({
  id: k.id,
  label: k.label,
  prefix: k.prefix,
  createdAt: k.createdAt,
  lastUsedAt: k.lastUsedAt,
  revokedAt: k.revokedAt,
});

export function adminRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();
  const admin = ctx.auth.requireAdmin();

  const userView = (u: HubUser) => ({
    ...u,
    webhookBaseUrl: webhookBaseUrl(ctx, u),
    gitUserRepoUrl: gitUserRepoUrl(ctx, u.id),
    storageQuotaBytes: ctx.store.syncCloud.getUserStorageQuotaBytes(u.id),
    storageUsedBytes: ctx.store.syncCloud.getUserStorageUsedBytes(u.id),
  });

  // -- identity ---------------------------------------------------------------

  app.get("/api/me", ctx.auth.requireAuth(), async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const budget = ctx.store.userBudgetStatus(user);
    let storedPod = ctx.store.syncCloud.getCloudPodByUser(user.id);
    const regions = ctx.store.syncCloud.listAvailableRegions();
    // Auto-provision a Cloud Pod seamlessly when requested (`?ensureCloudPod=1`) or on login if hosts exist and user has none yet.
    const wantEnsure = c.req.query("ensureCloudPod") === "1" || c.req.header("x-helm-ensure-cloud-pod") === "1";
    if (!storedPod && wantEnsure && regions.some((r) => r.availableSlots > 0)) {
      try {
        const ensured = await ensureUserCloudPod(ctx, user, {
          timezone: c.req.header("x-helm-timezone") ?? undefined,
          countryCode: c.req.header("cf-ipcountry") ?? undefined,
        });
        storedPod = ensured.pod;
      } catch (err) {
        ctx.log(`auto-provision cloud pod skipped for ${user.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const cloudPod = storedPod ? ctx.store.syncCloud.sanitizeCloudPod(storedPod, ctx.publicUrl) : null;
    const preferredRegion = ctx.store.syncCloud.getUserPreferredRegion(user.id);
    const identity = HubIdentitySchema.parse({
      userId: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      webhookToken: user.webhookToken,
      webhookBaseUrl: webhookBaseUrl(ctx, user),
      gitUserRepoUrl: gitUserRepoUrl(ctx, user.id),
      gitOrgRepoUrl: gitOrgRepoUrl(ctx),
      allowedProviders: user.allowedProviders,
      monthlyTokenLimit: user.monthlyTokenLimit,
      limit5hUsd: user.limit5hUsd,
      limitWeeklyUsd: user.limitWeeklyUsd,
      limitMonthlyUsd: user.limitMonthlyUsd,
      budget,
      preferredRegion,
      cloudPod,
      availableRegions: regions,
      hubVersion: HUB_VERSION,
    });
    return c.json({
      ...identity,
      user: userView(user),
      limits: budget,
    });
  });

  app.get("/api/me/limits", ctx.auth.requireAuth(), (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    c.header("Cache-Control", "no-store");
    return c.json({ limits: ctx.store.userBudgetStatus(user) });
  });

  // -- self-service user API keys ---------------------------------------------

  app.get("/api/me/keys", ctx.auth.requireAuth(), (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    c.header("Cache-Control", "no-store");
    const keys = ctx.store
      .listKeys(user.id)
      .filter((k) => k.revokedAt === null)
      .map(publicKey);
    return c.json({ keys });
  });

  app.post("/api/me/keys", ctx.auth.requireAuth(), async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const body = await parseJsonBody(c, IssueKeySchema);
    if (!body.ok) return body.response;
    try {
      const { record, key } = issueApiKey(ctx.store, user.id, body.data.label, body.data.key, {
        isAdminKey: (candidate) => ctx.auth.isAdminKey(candidate),
      });
      return c.json({ apiKey: { ...publicKey(record), key } }, 201);
    } catch (err) {
      if (err instanceof ApiKeyError) return c.json({ error: err.message }, err.status);
      throw err;
    }
  });

  app.patch("/api/me/keys/:keyId", ctx.auth.requireAuth(), async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const existing = ctx.store.getApiKey(c.req.param("keyId"));
    if (!existing || existing.userId !== user.id) return c.json({ error: "key not found" }, 404);
    if (existing.revokedAt !== null) return c.json({ error: "cannot rename a revoked key" }, 409);
    const body = await parseJsonBody(c, RenameKeySchema);
    if (!body.ok) return body.response;
    const updated = ctx.store.updateApiKeyLabel(existing.id, body.data.label);
    const pub = updated ? publicKey(updated) : null;
    return c.json({ key: pub, apiKey: pub });
  });

  app.delete("/api/me/keys/:keyId", ctx.auth.requireAuth(), (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const existing = ctx.store.getApiKey(c.req.param("keyId"));
    if (!existing || existing.userId !== user.id) return c.json({ error: "key not found" }, 404);
    const key = ctx.store.revokeKey(existing.id);
    return c.json({ ok: true, key: key ? publicKey(key) : null });
  });

  /** Who is this key? Works for the bootstrap admin key too (dashboard uses it). */
  app.get("/api/session", ctx.auth.requireAuth(), (c) => {
    const p = c.get("principal");
    return c.json({
      kind: p.kind,
      authKind: p.kind,
      role: p.kind === "admin" ? "admin" : p.user.role,
      isAdmin: isAdmin(p),
      user: p.kind === "user" ? userView(p.user) : null,
      hubVersion: HUB_VERSION,
      orgWebhookBaseUrl: isAdmin(p) ? orgWebhookBaseUrl(ctx) : undefined,
      gitOrgRepoUrl: gitOrgRepoUrl(ctx),
    });
  });

  // -- users ------------------------------------------------------------------

  app.post("/api/admin/users", admin, async (c) => {
    const body = await parseJsonBody(c, CreateUserSchema);
    if (!body.ok) return body.response;
    const input = body.data;
    if (ctx.store.getUserByEmail(input.email)) return c.json({ error: "a user with that email already exists" }, 409);
    let prepared: PreparedApiKey;
    try {
      prepared = prepareApiKey(ctx.store, input.key, { isAdminKey: (candidate) => ctx.auth.isAdminKey(candidate) });
    } catch (err) {
      if (err instanceof ApiKeyError) return c.json({ error: err.message }, err.status);
      throw err;
    }
    let user: HubUser;
    let record: HubApiKey;
    try {
      const created = ctx.store.raw.transaction(() => {
        const u = ctx.store.createUser({
          email: input.email,
          name: input.name || (input.email.split("@")[0] ?? input.email),
          role: input.role,
          webhookToken: generateWebhookToken(),
          allowedProviders: input.allowedProviders,
          monthlyTokenLimit: input.monthlyTokenLimit,
          limit5hUsd: input.limit5hUsd,
          limitWeeklyUsd: input.limitWeeklyUsd,
          limitMonthlyUsd: input.limitMonthlyUsd,
        });
        const rec = ctx.store.insertApiKey({
          userId: u.id,
          label: input.keyLabel,
          prefix: prepared.prefix,
          hash: prepared.hash,
        });
        return { user: u, record: rec };
      })();
      user = created.user;
      record = created.record;
    } catch (err) {
      if (isUniqueKeyHashError(err)) return c.json({ error: DUPLICATE_API_KEY_ERROR }, 409);
      throw err;
    }
    const key = prepared.key;
    try {
      ensureBareRepo(userRepoPath(ctx, user.id));
    } catch (err) {
      ctx.log(`could not initialise git repo for ${user.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return c.json(
      {
        user: userView(user),
        apiKey: { ...publicKey(record), key },
        webhookBaseUrl: webhookBaseUrl(ctx, user),
        gitUserRepoUrl: gitUserRepoUrl(ctx, user.id),
        gitOrgRepoUrl: gitOrgRepoUrl(ctx),
      },
      201,
    );
  });

  app.get("/api/admin/users", admin, (c) => {
    const since = monthStart();
    const keys = ctx.store.listKeys();
    const users = ctx.store.listUsers().map((u) => ({
      ...userView(u),
      keys: keys.filter((k) => k.userId === u.id && k.revokedAt === null).map(publicKey),
      usage: ctx.store.usageTotals(since, u.id),
    }));
    return c.json({ users, since });
  });

  app.patch("/api/admin/users/:id", admin, async (c) => {
    const id = c.req.param("id");
    if (!ctx.store.getUser(id)) return c.json({ error: "user not found" }, 404);
    const body = await parseJsonBody(c, PatchUserSchema);
    if (!body.ok) return body.response;
    const { rotateWebhookToken, storageQuotaBytes, ...rest } = body.data;
    const patch = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) as Partial<HubUser>;
    if (rotateWebhookToken) patch.webhookToken = generateWebhookToken();
    if (storageQuotaBytes !== undefined) ctx.store.syncCloud.setUserStorageQuotaBytes(id, storageQuotaBytes);
    const user = ctx.store.updateUser(id, patch);
    return c.json({ user: user ? userView(user) : null });
  });

  // -- keys -------------------------------------------------------------------

  app.post("/api/admin/users/:id/keys", admin, async (c) => {
    const user = ctx.store.getUser(c.req.param("id"));
    if (!user) return c.json({ error: "user not found" }, 404);
    const body = await parseJsonBody(c, IssueKeySchema);
    if (!body.ok) return body.response;
    try {
      const { record, key } = issueApiKey(ctx.store, user.id, body.data.label, body.data.key, {
        isAdminKey: (candidate) => ctx.auth.isAdminKey(candidate),
      });
      return c.json({ apiKey: { ...publicKey(record), key } }, 201);
    } catch (err) {
      if (err instanceof ApiKeyError) return c.json({ error: err.message }, err.status);
      throw err;
    }
  });

  app.patch("/api/admin/keys/:keyId", admin, async (c) => {
    const existing = ctx.store.getApiKey(c.req.param("keyId"));
    if (!existing) return c.json({ error: "key not found" }, 404);
    if (existing.revokedAt !== null) return c.json({ error: "cannot rename a revoked key" }, 409);
    const body = await parseJsonBody(c, RenameKeySchema);
    if (!body.ok) return body.response;
    const updated = ctx.store.updateApiKeyLabel(existing.id, body.data.label);
    const pub = updated ? publicKey(updated) : null;
    return c.json({ key: pub, apiKey: pub });
  });

  app.delete("/api/admin/keys/:keyId", admin, (c) => {
    const existing = ctx.store.getApiKey(c.req.param("keyId"));
    if (!existing) return c.json({ error: "key not found" }, 404);
    const key = ctx.store.revokeKey(existing.id);
    return c.json({ ok: true, key: key ? publicKey(key) : null });
  });

  // -- overview ---------------------------------------------------------------

  app.get("/api/admin/overview", admin, (c) => {
    const now = Date.now();
    const day = new Date(now - 24 * 3600_000).toISOString();
    const week = new Date(now - 7 * 24 * 3600_000).toISOString();
    const month = monthStart();
    const users = ctx.store.listUsers();
    const names = new Map(users.map((u) => [u.id, u.name]));
    const runs7d = ctx.store.runStats(week);
    const runs24h = ctx.store.runStats(day);
    const recentLimit = intParam(c.req.query("limit"), 20, 100);
    return c.json({
      hubVersion: HUB_VERSION,
      generatedAt: new Date(now).toISOString(),
      users: {
        total: users.length,
        active: users.filter((u) => !u.disabled).length,
        admins: users.filter((u) => u.role === "admin").length,
        disabled: users.filter((u) => u.disabled).length,
      },
      automations: {
        activeLast7d: runs7d.activeAutomations,
        summaries: ctx.store.automationSummaries(week, 50),
      },
      runs: {
        total: runs7d.total,
        last24h: runs24h.sinceCount,
        last7d: runs7d.sinceCount,
        errorsLast7d: runs7d.errorsSince,
        nPlusOneRunsLast7d: runs7d.nPlusOneRunsSince,
        recent: ctx.store.listRuns({ limit: recentLimit }),
      },
      nPlusOneWarnings: runs7d.nPlusOneWarningsSince,
      issues: ctx.store.issueCounts(),
      openIssues: ctx.store.issueCounts().open,
      usage: {
        since: month,
        totals: ctx.store.usageTotals(month),
        byUser: ctx.store.usageBy("user_id", month).map((r) => ({ ...r, userId: r.key, userName: names.get(r.key) ?? r.key })),
        byProvider: ctx.store.usageBy("provider", month).map((r) => ({ ...r, provider: r.key })),
      },
      events: {
        total: ctx.store.countEvents(),
        recent: ctx.store.recentEvents(null, recentLimit).map((e) => ({ ...toQueuedEvent(e), userId: e.userId, claims: e.claims })),
      },
      orgWebhookBaseUrl: orgWebhookBaseUrl(ctx),
      gitOrgRepoUrl: gitOrgRepoUrl(ctx),
      /** Providers with a direct vendor key configured for `/proxy/llm/*` and `/proxy/dictation/*`. */
      directProviders: PROXY_PROVIDERS.filter((p) => ctx.upstreamKeys[p] !== undefined),
    });
  });

  /** Bird's-eye overview of every user's tokens, USD spend, live rolling 5h/weekly budgets, and provider breakdown. */
  app.get("/api/admin/usage/overview", admin, (c) => {
    const rawDays = Number.parseInt(c.req.query("days") ?? "", 10);
    const days = Number.isFinite(rawDays) && rawDays >= 1 ? Math.min(rawDays, 3650) : 30;
    c.header("Cache-Control", "no-store");
    return c.json(ctx.store.birdseyeUsageOverview({ days }));
  });

  return app;
}
