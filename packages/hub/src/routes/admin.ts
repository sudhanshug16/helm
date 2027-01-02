import { cleanDeviceName, ClientProofSchema, hashPhoneProof, HubAccountAccessSchema, HubIdentitySchema, HubRoleSchema, isPooledProviderType, type HubDevice, type HubPooledProviderType } from "@helm/protocol";
import { Hono } from "hono";
import { z } from "zod";
import {
  deleteAccount,
  DEVICE_INVITE_TTL_MS,
  disableAccount,
  enableAccount,
  INVITE_TTL_MS,
  makeInvite,
  resetAccount,
  signOutDevice,
} from "../accounts";
import { effectiveAppRole, isAdmin, isEditor, issueApiKey, requireKeyId, requireOwnDevice, requireUser, type HubEnv } from "../auth";
import { monthStart, type HubApiKey, type HubUser } from "../db";
import {
  getCompanyProfile,
  gitOrgRepoUrl,
  gitUserRepoUrl,
  HUB_VERSION,
  hubId,
  intParam,
  parseJsonBody,
  PROXY_PROVIDERS,
  sanitizeCompanyIcon,
  setCompanyProfile,
  type HubContext,
} from "../context";
import { getCurrentSetupDoc } from "../setup-git";
import { startCloudPod } from "../cloud-start";
import { redactAccountDetailsForViewer } from "../providers/access";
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
  accountAccess: HubAccountAccessSchema.default("any"),
  monthlyTokenLimit: LimitSchema.default(null),
  limit5hUsd: UsdLimitSchema.default(null),
  limitWeeklyUsd: UsdLimitSchema.default(null),
  limitMonthlyUsd: UsdLimitSchema.default(null),
});

const PatchUserSchema = z.strictObject({
  name: z.string().trim().min(1).max(120).optional(),
  role: HubRoleSchema.optional(),
  allowedProviders: ProvidersSchema.optional(),
  accountAccess: HubAccountAccessSchema.optional(),
  monthlyTokenLimit: LimitSchema.optional(),
  limit5hUsd: UsdLimitSchema.optional(),
  limitWeeklyUsd: UsdLimitSchema.optional(),
  limitMonthlyUsd: UsdLimitSchema.optional(),
  storageQuotaBytes: z.number().int().positive().nullable().optional(),
  trustedAppAuthor: z.boolean().optional(),
});

/** Every key is one device's, and says which. */
const DeviceSchema = z.strictObject({
  label: z.string().transform((v) => cleanDeviceName(v)).pipe(z.string().min(1).max(80)),
  kind: z.enum(["phone", "computer"]).optional(),
  clientId: z.string().trim().min(1).max(120).optional(),
  clientProof: ClientProofSchema.optional(),
});

const CurrentDevicePatchSchema = z.strictObject({
  label: z.string().transform((v) => cleanDeviceName(v)).pipe(z.string().min(1).max(80)).optional(),
  kind: z.enum(["phone", "computer"]).optional(),
  clientId: z.string().trim().min(1).max(120).optional(),
  clientProof: ClientProofSchema.optional(),
  auto: z.boolean().optional(),
}).refine((v) => v.label !== undefined || v.kind !== undefined || v.clientId !== undefined || v.clientProof !== undefined, {
  message: "provide at least one field to update",
});

export const publicKey = (k: HubApiKey, podId?: string | null, createdByLabel?: string | null): HubDevice => {
  const effectiveDeviceKind = k.kind === "cloud" ? null : (k.deviceKind ?? (podId ? "computer" : null));
  const cleanCreator = createdByLabel ? cleanDeviceName(createdByLabel) : "";
  return {
    id: k.id,
    label: k.label,
    kind: k.kind,
    ...(effectiveDeviceKind !== null ? { deviceKind: effectiveDeviceKind } : { deviceKind: null }),
    ...(podId ? { podId } : { podId: null }),
    ...(k.clientId ? { clientId: k.clientId } : { clientId: null }),
    ...(k.clientProofHash ? { clientProofHash: k.clientProofHash } : { clientProofHash: null }),
    ...(cleanCreator ? { createdByLabel: cleanCreator } : { createdByLabel: null }),
    prefix: k.prefix,
    createdAt: k.createdAt,
    lastUsedAt: k.lastUsedAt,
  };
};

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

  app.get("/api/me", ctx.auth.requireAuth(), (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    startCloudPod(ctx, user, { timezone: c.req.header("x-helm-timezone"), countryCode: c.req.header("cf-ipcountry") });
    const budget = ctx.store.userBudgetStatus(user);
    const storedPod = ctx.store.syncCloud.getCloudPodByUser(user.id);
    const regions = ctx.store.syncCloud.listAvailableRegions();
    const cloudPod = storedPod ? ctx.store.syncCloud.sanitizeCloudPod(storedPod, ctx.publicUrl) : null;
    const preferredRegion = ctx.store.syncCloud.getUserPreferredRegion(user.id);
    const principal = c.get("principal");
    const appRole = effectiveAppRole(principal);
    const effectiveRole = isAdmin(principal)
      ? "admin"
      : isEditor(principal)
        ? "editor"
        : user.role === "person"
          ? "person"
          : "member";
    const company = getCompanyProfile(ctx);
    const identity = HubIdentitySchema.parse({
      hubId: hubId(ctx),
      userId: user.id,
      email: user.email,
      name: user.name,
      role: effectiveRole,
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
      ...(company.configured ? { companyName: company.name } : {}),
      ...(company.icon ? { companyIcon: company.icon } : {}),
    });
    return c.json(
      redactAccountDetailsForViewer(
        {
          ...identity,
          appRole,
          user: userView(user),
          limits: budget,
        },
        isAdmin(principal),
      ),
    );
  });

  // -- the caller's own devices and log --------------------------------------

  app.get("/api/me/keys", ctx.auth.requireAuth(), (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    c.header("Cache-Control", "no-store");
    const mine = requireKeyId(c);
    const peerPods = ctx.store.syncCloud.meshPeerPodsByKeyId(user.id);
    const allUserKeys = ctx.store.listKeys(user.id);
    const labelsById = new Map(allUserKeys.map((k) => [k.id, k.label]));
    return c.json({
      keys: allUserKeys
        .filter((k) => k.revokedAt === null)
        .map((k) => ({
          ...publicKey(k, peerPods.get(k.id) ?? null, k.createdByKeyId ? (labelsById.get(k.createdByKeyId) ?? null) : null),
          current: k.id === mine,
        })),
    });
  });

  /** A key for a tool or a device that can't open an invite link. */
  app.post("/api/me/keys", ctx.auth.requireAuth(), async (c) => {
    const user = requireOwnDevice(c);
    if (user instanceof Response) return user;
    const callerId = requireKeyId(c);
    const caller = ctx.store.getApiKey(callerId);
    if (!caller || caller.revokedAt !== null) return c.json({ error: "key not found" }, 401);
    const peerPods = ctx.store.syncCloud.meshPeerPodsByKeyId(user.id);
    const callerKind = caller.deviceKind ?? (peerPods.has(caller.id) ? "computer" : null);
    if (callerKind === "phone") {
      return c.json({ error: "A phone cannot create keys for other devices." }, 403);
    }
    const body = await parseJsonBody(c, DeviceSchema);
    if (!body.ok) return body.response;
    // Never pre-stamp `deviceKind: "computer"` via `/api/me/keys`: computers are identified when Helm connects
    // and announces its own podId, and a key made by another key can never claim more than its maker.
    if (body.data.kind === "computer") {
      return c.json({ error: "Computers are identified when Helm connects, not when a key is made." }, 403);
    }
    // `clientId` / `clientProof` count only as told by the device holding that key, never planted by another caller.
    const { record, key } = issueApiKey(ctx.store, user.id, body.data.label, "device", {
      ...(body.data.kind ? { deviceKind: body.data.kind } : {}),
      createdByKeyId: caller.id,
    });
    ctx.auth.audit(c, "Made a key for a device", { user, detail: record.label });
    c.header("Cache-Control", "no-store");
    return c.json({ apiKey: { ...publicKey(record, null, caller.label), key } }, 201);
  });

  /** Self-report device kind/name/clientId/proof for the calling device's own key (e.g. a phone updating on start). */
  app.patch("/api/me/keys/current", ctx.auth.requireAuth(), async (c) => {
    const user = requireOwnDevice(c);
    if (user instanceof Response) return user;
    const body = await parseJsonBody(c, CurrentDevicePatchSchema);
    if (!body.ok) return body.response;
    const keyId = requireKeyId(c);
    const existing = ctx.store.getApiKey(keyId);
    if (!existing || existing.revokedAt !== null) return c.json({ error: "key not found" }, 404);

    const peerPods = ctx.store.syncCloud.meshPeerPodsByKeyId(user.id);
    const effectiveKind = existing.deviceKind ?? (peerPods.has(existing.id) ? "computer" : null);
    if (body.data.kind !== undefined) {
      if (effectiveKind !== null && body.data.kind !== effectiveKind) {
        return c.json({ error: "A device key cannot change its device kind." }, 403);
      }
      if (effectiveKind === null && body.data.kind !== "phone") {
        return c.json({ error: "Computers are identified when Helm connects, not by a self-claim." }, 403);
      }
    }

    if (body.data.clientId !== undefined) {
      if (existing.clientId !== null && existing.clientId !== body.data.clientId) {
        return c.json({ error: "Device id is already set and cannot be changed." }, 409);
      }
      if (ctx.store.hasOtherActiveKeyWithClientId(user.id, body.data.clientId, existing.id)) {
        return c.json({ error: "Another active device already uses this device id." }, 409);
      }
    }

    let nextProofHash: string | undefined;
    if (body.data.clientProof !== undefined) {
      nextProofHash = hashPhoneProof(body.data.clientProof);
      if (existing.clientProofHash !== null && existing.clientProofHash !== nextProofHash) {
        return c.json({ error: "Device proof is already set and cannot be changed." }, 409);
      }
    }

    const updated = ctx.store.updateApiKeyDeviceInfo(keyId, {
      ...(body.data.label ? { label: body.data.label } : {}),
      ...(body.data.kind === "phone" ? { deviceKind: "phone" } : {}),
      ...(body.data.clientId ? { clientId: body.data.clientId } : {}),
      ...(nextProofHash ? { clientProofHash: nextProofHash } : {}),
      ...(body.data.auto !== undefined ? { auto: body.data.auto } : {}),
    });
    if (!updated) return c.json({ error: "key not found" }, 404);
    return c.json({ key: { ...publicKey(updated, peerPods.get(updated.id) ?? null), current: true } });
  });

  app.patch("/api/me/keys/:keyId", ctx.auth.requireAuth(), async (c) => {
    const user = requireOwnDevice(c);
    if (user instanceof Response) return user;
    const existing = ctx.store.getApiKey(c.req.param("keyId"));
    if (!existing || existing.userId !== user.id) return c.json({ error: "key not found" }, 404);
    if (existing.revokedAt !== null) return c.json({ error: "cannot rename a revoked key" }, 409);
    const body = await parseJsonBody(c, DeviceSchema);
    if (!body.ok) return body.response;
    const peerPods = ctx.store.syncCloud.meshPeerPodsByKeyId(user.id);
    return c.json({ key: publicKey(ctx.store.updateApiKeyLabel(existing.id, body.data.label)!, peerPods.get(existing.id) ?? null) });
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
    const callerId = requireKeyId(c);
    const caller = ctx.store.getApiKey(callerId);
    if (!caller || caller.revokedAt !== null) return c.json({ error: "key not found" }, 401);
    if (caller.deviceKind === "phone") {
      return c.json({ error: "A phone cannot create invite links for other devices." }, 403);
    }
    c.header("Cache-Control", "no-store");
    const invite = makeInvite(ctx, user.id, DEVICE_INVITE_TTL_MS, callerId);
    ctx.auth.audit(c, "Made an invite for another device", { user });
    return c.json({ invite }, 201);
  });

  /** What was done to the caller's account, by them, an admin or the Hub. */
  app.get("/api/me/audit", ctx.auth.requireAuth(), (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    return c.json({ entries: ctx.store.listAudit(Math.max(1, intParam(c.req.query("limit"), 50, 500)), user.id) });
  });

  /** Who is this key? Works for the bootstrap admin key too (dashboard uses it). */
  app.get("/api/session", ctx.auth.requireAuth(), (c) => {
    const p = c.get("principal");
    const appRole = effectiveAppRole(p);
    return c.json({
      kind: p.kind,
      authKind: p.kind,
      role: p.kind === "admin" ? "admin" : (p.cloud ? "person" : p.user.role),
      appRole,
      isAdmin: isAdmin(p),
      isEditor: isEditor(p),
      user: p.kind === "user" ? userView(p.user) : null,
      company: getCompanyProfile(ctx),
      hubVersion: HUB_VERSION,
      gitOrgRepoUrl: gitOrgRepoUrl(ctx),
    });
  });

  // -- company name & picture ------------------------------------------------

  app.get("/api/company", ctx.auth.requireAuth(), (c) => {
    return c.json(getCompanyProfile(ctx));
  });

  app.put("/api/company", admin, async (c) => {
    const CompanyBodySchema = z.object({
      name: z.string().trim().min(1, "Enter your company name.").max(120),
      icon: z.string().max(90_000).optional(),
    });
    const body = await parseJsonBody(c, CompanyBodySchema);
    if (!body.ok) return body.response;
    if (body.data.icon !== undefined && body.data.icon.trim() !== "" && !sanitizeCompanyIcon(body.data.icon)) {
      return c.json({ error: "Use a small PNG, JPEG, or WebP picture (under 64 KB) or a short icon." }, 400);
    }
    const profile = setCompanyProfile(ctx, { name: body.data.name, icon: body.data.icon });
    ctx.auth.audit(c, "Updated company profile", { detail: profile.name });
    return c.json(profile);
  });

  // -- users ------------------------------------------------------------------

  app.post("/api/admin/users", admin, async (c) => {
    const body = await parseJsonBody(c, CreateUserSchema);
    if (!body.ok) return body.response;
    const input = body.data;
    if (ctx.store.getUserByEmail(input.email)) return c.json({ error: "a user with that email already exists" }, 409);
    const user = ctx.store.createUser({ ...input, name: input.name || (input.email.split("@")[0] ?? input.email) });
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
    const providersById = new Map(ctx.store.listProviders().map((p) => [p.id, p]));
    const joinedAddresses: Record<string, HubPooledProviderType> = {};
    for (const addr of ctx.store.listProviderAddresses()) {
      const prov = providersById.get(addr.providerId);
      if (prov && isPooledProviderType(prov.type)) {
        joinedAddresses[addr.slug] = prov.type;
      }
    }
    const labelsById = new Map(keys.map((k) => [k.id, k.label]));
    const users = ctx.store.listUsers().map((u) => {
      const peerPods = ctx.store.syncCloud.meshPeerPodsByKeyId(u.id);
      return {
        ...userView(u),
        keys: keys
          .filter((k) => k.userId === u.id && k.revokedAt === null)
          .map((k) => publicKey(k, peerPods.get(k.id) ?? null, k.createdByKeyId ? (labelsById.get(k.createdByKeyId) ?? null) : null)),
        invite: ctx.store.getInvite(u.id),
        usage: ctx.store.usageTotals(since, u.id),
      };
    });
    return c.json({ users, since, joinedAddresses });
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

  /** Shared catalogue apps owned by a user (for admin offboarding takeover; never private personal apps). */
  app.get("/api/admin/users/:id/apps", admin, (c) => {
    const id = c.req.param("id");
    const apps = ctx.store.listHubAppsByOwner(id);
    return c.json({ userId: id, apps });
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
    const setupState = getCurrentSetupDoc(ctx);
    const hasCompanyTool = setupState.doc.items.some((item) => item.kind === "connection");
    const waitingApprovals = ctx.store.listHubAppApprovals({ status: "waiting", limit: 20 });
    const deviceKeys = ctx.store.listKeys().filter((k) => k.kind === "device" && k.lastUsedAt);
    const joinedUserIds = new Set(deviceKeys.map((k) => k.userId));
    const peopleNotJoined = users
      .filter((u) => !u.disabled && !joinedUserIds.has(u.id))
      .map((u) => ({ id: u.id, name: u.name, email: u.email }));
    const openIssueItems = ctx.store.listIssues({ status: "open", limit: 10 }).map((i) => ({
      id: i.id,
      title: i.title,
      severity: i.severity,
      createdAt: i.createdAt,
    }));
    return c.json({
      hubVersion: HUB_VERSION,
      generatedAt: new Date(now).toISOString(),
      startupIssues: ctx.startupIssues,
      company: getCompanyProfile(ctx),
      setup: {
        release: setupState.release?.number ?? 0,
        itemCount: setupState.doc.items.length,
        hasCompanyTool,
      },
      pendingApprovals: waitingApprovals.map((a) => ({
        id: a.id,
        hubAppId: a.appId,
        name: a.name,
        authorName: a.authorName,
        submittedAt: a.createdAt,
      })),
      peopleNotJoined,
      openIssueItems,
      users: {
        total: users.length,
        active: users.filter((u) => !u.disabled).length,
        admins: users.filter((u) => u.role === "admin").length,
        editors: users.filter((u) => u.role === "editor").length,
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
      events: { waiting: ctx.store.countWaitingEvents() },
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
