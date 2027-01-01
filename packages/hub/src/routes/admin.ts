import { HubIdentitySchema, HubRoleSchema, type HubDevice } from "@helm/protocol";
import { Hono } from "hono";
import { z } from "zod";
import {
  acceptInvite,
  deleteAccount,
  DEVICE_INVITE_TTL_MS,
  disableAccount,
  enableAccount,
  INVITE_TTL_MS,
  makeInvite,
  openInvite,
  resetAccount,
  signOutDevice,
} from "../accounts";
import { isAdmin, issueApiKey, requireKeyId, requireOwnDevice, requireUser, type HubEnv } from "../auth";
import { monthStart, type HubApiKey, type HubUser } from "../db";
import {
  gitOrgRepoUrl,
  gitUserRepoUrl,
  HUB_VERSION,
  intParam,
  parseJsonBody,
  PROXY_PROVIDERS,
  type HubContext,
} from "../context";
import { INVITE_PAGE_CSP, renderInvitePage } from "../invite-page";
import { ensureUserCloudPod } from "./cloud";
import { ensureBareRepo, userRepoPath } from "./git";
import { withoutContent } from "./telemetry";

/** Accounts: users and their devices, invites, the audit log, the overview (admin) and `GET /api/me` (any user). */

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
});

const PatchUserSchema = z.strictObject({
  name: z.string().trim().min(1).max(120).optional(),
  role: HubRoleSchema.optional(),
  allowedProviders: ProvidersSchema.optional(),
  monthlyTokenLimit: LimitSchema.optional(),
  limit5hUsd: UsdLimitSchema.optional(),
  limitWeeklyUsd: UsdLimitSchema.optional(),
  limitMonthlyUsd: UsdLimitSchema.optional(),
  storageQuotaBytes: z.number().int().positive().nullable().optional(),
});

/** Every key is one device's, and says which. */
const DeviceSchema = z.strictObject({ label: z.string().trim().min(1).max(80) });
const InviteTokenSchema = z.object({ token: z.string().min(20).max(200) });
const AcceptInviteSchema = InviteTokenSchema.extend({ deviceName: z.string().trim().min(1).max(80) });

const publicKey = (k: HubApiKey): HubDevice => ({
  id: k.id,
  label: k.label,
  kind: k.kind,
  prefix: k.prefix,
  createdAt: k.createdAt,
  lastUsedAt: k.lastUsedAt,
});

export function adminRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();
  const admin = ctx.auth.requireAdmin();

  const userView = (u: HubUser) => ({
    ...u,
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
      role: isAdmin(c.get("principal")) ? "admin" : "member",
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

  // -- the caller's own devices and log --------------------------------------

  app.get("/api/me/keys", ctx.auth.requireAuth(), (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    c.header("Cache-Control", "no-store");
    const mine = requireKeyId(c);
    return c.json({ keys: ctx.store.activeKeys(user.id).map((k) => ({ ...publicKey(k), current: k.id === mine })) });
  });

  /** A key for a tool or a device that can't open an invite link. */
  app.post("/api/me/keys", ctx.auth.requireAuth(), async (c) => {
    const user = requireOwnDevice(c);
    if (user instanceof Response) return user;
    const body = await parseJsonBody(c, DeviceSchema);
    if (!body.ok) return body.response;
    const { record, key } = issueApiKey(ctx.store, user.id, body.data.label);
    ctx.auth.audit(c, "Made a key for a device", { user, detail: record.label });
    c.header("Cache-Control", "no-store");
    return c.json({ apiKey: { ...publicKey(record), key } }, 201);
  });

  app.patch("/api/me/keys/:keyId", ctx.auth.requireAuth(), async (c) => {
    const user = requireOwnDevice(c);
    if (user instanceof Response) return user;
    const existing = ctx.store.getApiKey(c.req.param("keyId"));
    if (!existing || existing.userId !== user.id) return c.json({ error: "key not found" }, 404);
    if (existing.revokedAt !== null) return c.json({ error: "cannot rename a revoked key" }, 409);
    const body = await parseJsonBody(c, DeviceSchema);
    if (!body.ok) return body.response;
    return c.json({ key: publicKey(ctx.store.updateApiKeyLabel(existing.id, body.data.label)!) });
  });

  app.delete("/api/me/keys/:keyId", ctx.auth.requireAuth(), (c) => {
    const user = requireOwnDevice(c);
    if (user instanceof Response) return user;
    const existing = ctx.store.getApiKey(c.req.param("keyId"));
    if (!existing || existing.userId !== user.id) return c.json({ error: "key not found" }, 404);
    if (existing.revokedAt === null) {
      signOutDevice(ctx, existing, "person");
      ctx.auth.audit(c, "Signed out a device", { user, detail: existing.label });
    }
    return c.json({ ok: true });
  });

  /** A one-time link for another of the caller's devices. */
  app.post("/api/me/invites", ctx.auth.requireAuth(), (c) => {
    const user = requireOwnDevice(c);
    if (user instanceof Response) return user;
    c.header("Cache-Control", "no-store");
    const invite = makeInvite(ctx, user.id, DEVICE_INVITE_TTL_MS, requireKeyId(c));
    ctx.auth.audit(c, "Made an invite for another device", { user });
    return c.json({ invite }, 201);
  });

  /** What was done to the caller's account, by them, an admin or the Hub. */
  app.get("/api/me/audit", ctx.auth.requireAuth(), (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    return c.json({ entries: ctx.store.listAudit(Math.max(1, intParam(c.req.query("limit"), 50, 500)), user.id) });
  });

  // -- opening an invite (nobody is signed in yet) ----------------------------

  app.get("/invite", (c) => {
    c.header("Cache-Control", "no-store");
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Content-Security-Policy", INVITE_PAGE_CSP);
    return c.html(renderInvitePage());
  });

  app.post("/api/invites/read", async (c) => {
    const body = await parseJsonBody(c, InviteTokenSchema);
    if (!body.ok) return body.response;
    const opened = openInvite(ctx, body.data.token);
    if ("error" in opened) return c.json(opened, 410);
    return c.json({ email: opened.user.email, name: opened.user.name, expiresAt: opened.invite.expiresAt });
  });

  app.post("/api/invites/accept", async (c) => {
    const body = await parseJsonBody(c, AcceptInviteSchema);
    if (!body.ok) return body.response;
    c.header("Cache-Control", "no-store");
    const accepted = acceptInvite(ctx, body.data.token, body.data.deviceName);
    if ("error" in accepted) return c.json(accepted, 410);
    return c.json({ hubUrl: ctx.publicUrl, email: accepted.user.email, name: accepted.user.name, apiKey: { ...publicKey(accepted.record), key: accepted.key } }, 201);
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
      gitOrgRepoUrl: gitOrgRepoUrl(ctx),
    });
  });

  // -- users ------------------------------------------------------------------

  app.post("/api/admin/users", admin, async (c) => {
    const body = await parseJsonBody(c, CreateUserSchema);
    if (!body.ok) return body.response;
    const input = body.data;
    if (ctx.store.getUserByEmail(input.email)) return c.json({ error: "a user with that email already exists" }, 409);
    const user = ctx.store.createUser({ ...input, name: input.name || (input.email.split("@")[0] ?? input.email) });
    try {
      ensureBareRepo(userRepoPath(ctx, user.id));
    } catch (err) {
      ctx.log(`could not initialise git repo for ${user.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
    ctx.auth.audit(c, "Made the account and an invite", { user, detail: user.role });
    c.header("Cache-Control", "no-store");
    return c.json(
      {
        user: userView(user),
        invite: makeInvite(ctx, user.id, INVITE_TTL_MS),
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
      invite: ctx.store.getInvite(u.id),
      usage: ctx.store.usageTotals(since, u.id),
    }));
    return c.json({ users, since });
  });

  app.patch("/api/admin/users/:id", admin, async (c) => {
    const id = c.req.param("id");
    if (!ctx.store.getUser(id)) return c.json({ error: "user not found" }, 404);
    const body = await parseJsonBody(c, PatchUserSchema);
    if (!body.ok) return body.response;
    const { storageQuotaBytes, ...rest } = body.data;
    const patch = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) as Partial<HubUser>;
    if (storageQuotaBytes !== undefined) ctx.store.syncCloud.setUserStorageQuotaBytes(id, storageQuotaBytes);
    const user = ctx.store.updateUser(id, patch);
    ctx.auth.audit(c, "Changed the account", { user, detail: Object.entries(body.data).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(" ") || "all" : v ?? "none"}`).join(", ") });
    return c.json({ user: user ? userView(user) : null });
  });

  /** Every device is signed out and there is a new invite. For somebody who lost their devices or their invite. */
  app.post("/api/admin/users/:id/reset", admin, async (c) => {
    const user = ctx.store.getUser(c.req.param("id"));
    if (!user) return c.json({ error: "user not found" }, 404);
    if (user.disabled) return c.json({ error: "This account is disabled. Enable it, which also makes an invite." }, 409);
    const devices = ctx.store.activeKeys(user.id).length;
    // Before the invite exists: what follows can wait for a cloud host.
    ctx.auth.audit(c, "Reset the account: signed out every device and made a new invite", { user, detail: devices === 1 ? "1 key" : `${devices} keys` });
    c.header("Cache-Control", "no-store");
    return c.json(await resetAccount(ctx, user.id));
  });

  app.post("/api/admin/users/:id/disable", admin, async (c) => {
    const user = ctx.store.getUser(c.req.param("id"));
    if (!user) return c.json({ error: "user not found" }, 404);
    if (user.disabled) return c.json({ error: "This account is disabled already." }, 409);
    ctx.auth.audit(c, "Disabled the account", { user });
    return c.json(await disableAccount(ctx, user.id));
  });

  app.post("/api/admin/users/:id/enable", admin, (c) => {
    const user = ctx.store.getUser(c.req.param("id"));
    if (!user) return c.json({ error: "user not found" }, 404);
    if (!user.disabled) return c.json({ error: "This account is not disabled." }, 409);
    if (ctx.deletingAccounts.has(user.id)) return c.json({ error: "This account is being deleted right now, and part of its data may be gone. If that does not work out, for example because a cloud host does not answer, you can enable it then." }, 409);
    ctx.auth.audit(c, "Enabled the account again and made an invite", { user });
    c.header("Cache-Control", "no-store");
    return c.json(enableAccount(ctx, user.id));
  });

  /** At once, with all data. There is no way back. */
  app.delete("/api/admin/users/:id", admin, async (c) => {
    const user = ctx.store.getUser(c.req.param("id"));
    if (!user) return c.json({ error: "user not found" }, 404);
    ctx.auth.audit(c, "Asked to delete the account and its data at once", { user });
    try {
      await deleteAccount(ctx, user.id);
    } catch (err) {
      return c.json({ error: `The account is stopped, but not everything could be deleted: ${err instanceof Error ? err.message : String(err)} The Hub tries again every minute.` }, 502);
    }
    ctx.auth.audit(c, "Deleted the account and its data", { user });
    return c.json({ ok: true });
  });

  app.get("/api/admin/audit", admin, (c) =>
    c.json({ entries: ctx.store.listAudit(Math.max(1, intParam(c.req.query("limit"), 100, 1000)), c.req.query("userId") || undefined) }));

  // An admin sees which devices a user has and can sign one out. A key they never see, and they can't make one.
  app.delete("/api/admin/keys/:keyId", admin, (c) => {
    const existing = ctx.store.getApiKey(c.req.param("keyId"));
    if (!existing) return c.json({ error: "key not found" }, 404);
    if (existing.revokedAt === null) {
      signOutDevice(ctx, existing, "admin");
      ctx.auth.audit(c, "Signed out a device", { user: ctx.store.getUser(existing.userId), detail: existing.label });
    }
    return c.json({ ok: true });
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
        recent: ctx.store.listRuns({ limit: recentLimit }).map(withoutContent),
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
      events: { total: ctx.store.countEvents() },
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
