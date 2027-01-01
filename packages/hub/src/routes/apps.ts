import { AppDocSchema, HubAppIdSchema, sha256Hex } from "@helm/protocol";
import { Hono, type Context } from "hono";
import { z } from "zod";
import {
  APP_REPO_LIMITS,
  AppConflictError,
  AppForbiddenError,
  AppNotFoundError,
  AppValidationError,
  shareAppLocked,
} from "../apps-git";
import { effectiveAppRole, isAdmin, isEditor, principalUser, requireUser, type HubEnv } from "../auth";
import { gitAppRepoUrl, intParam, parseJsonBody, type HubContext } from "../context";
import { nowIso } from "../db";
import { ensureEverybodyAppInSetupLocked, getCurrentSetupDoc, removeAppFromSetupLocked } from "../setup-git";

/**
 * Hub Apps catalogue, release downloads (with HTTP ETag & immutable caching, no git on user pods),
 * sharing, installs, withdraw, recall (`must go`), locks, and offboarding ownership transfer.
 */

export function matchesIfNoneMatch(req: Request, etag: string): boolean {
  const header = req.headers.get("if-none-match");
  if (!header) return false;
  const norm = (t: string) => t.trim().replace(/^W\//, "");
  const target = norm(etag);
  return header
    .split(",")
    .map((part) => norm(part))
    .some((part) => part === "*" || part === target);
}

const ShareBodySchema = z.object({
  hubAppId: HubAppIdSchema.optional(),
  name: z.string().trim().min(1).max(120),
  about: z.string().trim().max(500).default(""),
  icon: z.string().trim().max(40).default(""),
  audience: z.enum(["everybody", "opt_in"]).default("opt_in"),
  words: z.string().trim().max(500).default(""),
  doc: AppDocSchema,
  screenshots: z.array(z.string().max(APP_REPO_LIMITS.maxScreenshotChars)).max(APP_REPO_LIMITS.maxScreenshots).optional(),
});

const InstallBodySchema = z.object({
  release: z.number().int().positive().optional(),
});

const SyncInstallsBodySchema = z.object({
  installed: z
    .array(
      z.object({
        hubAppId: HubAppIdSchema,
        release: z.number().int().nonnegative().default(1),
      }),
    )
    .max(500),
});

const WithdrawBodySchema = z.object({
  reason: z.string().trim().max(500).default("Withdrawn by maintainer."),
});

const RecallBodySchema = z.object({
  reason: z.string().trim().min(1).max(500),
  partIds: z.array(z.string().trim().min(1).max(80)).max(100).optional(),
});

const LocksBodySchema = z.object({
  locks: z.array(z.string().trim().min(1).max(200)).max(200),
});

const TransferBodySchema = z.object({
  newOwnerId: z.string().trim().min(1).max(120).optional(),
});

const RollbackAppBodySchema = z.object({
  release: z.number().int().positive(),
  words: z.string().trim().max(500).optional(),
});

export function appRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();

  // -- catalogue -------------------------------------------------------------

  app.get("/api/apps", ctx.auth.requireAuth(), (c) => {
    const principal = c.get("principal");
    const role = effectiveAppRole(principal);
    const adminView = isAdmin(principal);
    const user = principalUser(principal);
    const limit = Math.max(1, intParam(c.req.query("limit"), 200, 1000));
    const offset = intParam(c.req.query("offset"), 0);

    const fp = ctx.store.hubAppsCatalogFingerprint({ includeHidden: adminView, userId: user?.id ?? null });
    const etag = `"apps-cat:${sha256Hex(`${fp}|${limit}|${offset}`).slice(0, 24)}"`;
    c.header("ETag", etag);
    c.header("Cache-Control", "private, no-cache");
    if (matchesIfNoneMatch(c.req.raw, etag)) return c.body(null, 304);

    const records = ctx.store.listHubApps({ includeHidden: adminView, limit, offset });
    const installsByApp = new Map(
      (user ? ctx.store.listUserHubInstalls(user.id) : []).map((i) => [i.appId, i]),
    );
    const recalls = user ? ctx.store.listRecalledAppsForUser(user.id) : [];
    const { doc: setupDoc } = getCurrentSetupDoc(ctx);
    const appsInSetup = new Set(setupDoc.items.filter((i) => i.kind === "app").map((i) => i.id));
    const userDisabledById = new Map(ctx.store.listUsers().map((u) => [u.id, u.disabled]));

    const items = records.map((r) => {
      const inst = installsByApp.get(r.id);
      const ownerDisabled = r.ownerId ? (userDisabledById.get(r.ownerId) ?? true) : false;
      return {
        hubAppId: r.id,
        name: r.name,
        about: r.about,
        icon: r.icon,
        ownerId: r.ownerId,
        ownerName: r.ownerName,
        ownerDisabled,
        state: r.state,
        recalled: r.recalled,
        stateReason: r.stateReason,
        ...(r.state === "withdrawn" && r.stateReason ? { withdrawnReason: r.stateReason } : {}),
        inSetup: appsInSetup.has(r.id),
        release: r.release,
        audience: r.audience,
        locks: r.locks,
        recalls: r.recalls,
        gitUrl: gitAppRepoUrl(ctx, r.id),
        ...(inst ? { installedRelease: inst.release } : {}),
        ...(adminView ? { installCount: ctx.store.countHubAppInstalls(r.id) } : {}),
        updatedAt: r.updatedAt,
      };
    });

    return c.json({ items, role, recalls });
  });

  // -- single app metadata ---------------------------------------------------

  app.get("/api/apps/:id", ctx.auth.requireAuth(), (c) => {
    const id = c.req.param("id");
    const principal = c.get("principal");
    const adminView = isAdmin(principal);
    const user = principalUser(principal);
    const record = ctx.store.getHubApp(id);
    if (!record) return c.json({ error: "App not found." }, 404);
    if ((record.state === "waiting" || record.recalled) && !adminView) {
      return c.json({ error: "This app is not available." }, 403);
    }

    const etag = `"app:${record.id}:r${record.release}:${record.latestHash ?? "none"}:${record.updatedAt}"`;
    c.header("ETag", etag);
    c.header("Cache-Control", "private, no-cache");
    if (matchesIfNoneMatch(c.req.raw, etag)) return c.body(null, 304);

    const installed = user ? ctx.store.listUserHubInstalls(user.id).find((i) => i.appId === record.id) : undefined;
    return c.json({
      hubAppId: record.id,
      name: record.name,
      about: record.about,
      icon: record.icon,
      ownerId: record.ownerId,
      ownerName: record.ownerName,
      state: record.state,
      recalled: record.recalled,
      stateReason: record.stateReason,
      release: record.release,
      audience: record.audience,
      latestCommit: record.latestCommit,
      latestHash: record.latestHash,
      locks: record.locks,
      recalls: record.recalls,
      gitUrl: gitAppRepoUrl(ctx, record.id),
      ...(installed ? { installedRelease: installed.release } : {}),
      ...(adminView ? { installCount: ctx.store.countHubAppInstalls(record.id) } : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    });
  });

  // -- list releases (metadata only; never loads doc_json) -------------------

  app.get("/api/apps/:id/releases", ctx.auth.requireAuth(), (c) => {
    const id = c.req.param("id");
    const principal = c.get("principal");
    const record = ctx.store.getHubApp(id);
    if (!record) return c.json({ error: "App not found." }, 404);
    if ((record.state === "waiting" || record.recalled) && !isAdmin(principal)) {
      return c.json({ error: "This app is not available." }, 403);
    }

    const limit = Math.max(1, intParam(c.req.query("limit"), 50, 200));
    const offset = intParam(c.req.query("offset"), 0);
    const etag = `"app-rels:${record.id}:r${record.release}:${record.latestHash ?? "none"}:${limit}:${offset}"`;
    c.header("ETag", etag);
    c.header("Cache-Control", "private, no-cache");
    if (matchesIfNoneMatch(c.req.raw, etag)) return c.body(null, 304);

    const releases = ctx.store.listHubAppReleases(record.id, { limit, offset });
    return c.json({ hubAppId: record.id, latestRelease: record.release, releases });
  });

  // -- download immutable release JSON (ETag + 304 without touching doc_json) -

  app.get("/api/apps/:id/releases/:ref", ctx.auth.requireAuth(), (c) => {
    const id = c.req.param("id");
    const ref = c.req.param("ref");
    const principal = c.get("principal");
    const record = ctx.store.getHubApp(id);
    if (!record) return c.json({ error: "App not found." }, 404);
    if ((record.state === "waiting" || record.recalled) && !isAdmin(principal)) {
      return c.json({ error: "This app is not available." }, 403);
    }

    const isLatest = ref === "latest";
    const num = isLatest ? record.release : Number.parseInt(ref, 10);
    if (!Number.isFinite(num) || num <= 0) return c.json({ error: "Release not found." }, 404);

    const meta = ctx.store.getHubAppReleaseMeta(record.id, num);
    if (!meta) return c.json({ error: "Release not found." }, 404);

    const etag = `"app-rel:${record.id}:r${meta.number}:${meta.hash}"`;
    c.header("ETag", etag);
    c.header("Cache-Control", isLatest ? "private, no-cache" : "private, max-age=31536000, immutable");
    if (matchesIfNoneMatch(c.req.raw, etag)) return c.body(null, 304);

    const full = ctx.store.getHubAppReleaseWithDoc(record.id, num);
    if (!full) return c.json({ error: "Release document not found." }, 404);

    return c.json({
      hubAppId: record.id,
      name: record.name,
      about: record.about,
      icon: record.icon,
      audience: record.audience,
      state: record.state,
      recalled: record.recalled,
      stateReason: record.stateReason,
      release: full.number,
      commit: full.commitSha,
      hash: full.hash,
      words: full.words,
      authorId: full.authorId,
      authorName: full.authorName,
      approvedBy: full.approvedBy,
      at: full.at,
      locks: record.locks,
      recalls: record.recalls,
      doc: JSON.parse(full.docJson) as unknown,
    });
  });

  // -- share from Helm -------------------------------------------------------

  const handleShare = async (c: Context<HubEnv>, pathId?: string) => {
    const body = await parseJsonBody(c, ShareBodySchema);
    if (!body.ok) return body.response;
    const principal = c.get("principal");
    const authorUser = principalUser(principal);
    const hubAppId = pathId ?? body.data.hubAppId;
    if (pathId && !HubAppIdSchema.safeParse(pathId).success) {
      return c.json({ error: `Invalid app id "${pathId}".` }, 400);
    }

    try {
      const result = await shareAppLocked(ctx, {
        hubAppId,
        name: body.data.name,
        about: body.data.about,
        icon: body.data.icon,
        audience: body.data.audience,
        words: body.data.words,
        doc: body.data.doc,
        screenshots: body.data.screenshots,
        principal,
        authorUser,
      });
      if (result.state === "live") {
        // One truth: a live app for "everybody" is automatically part of Company Setup;
        // switching an app to "opt_in" removes it from Company Setup if present.
        if (body.data.audience === "everybody") {
          await ensureEverybodyAppInSetupLocked(ctx, {
            hubAppId: result.hubAppId,
            name: body.data.name,
            about: body.data.about,
            icon: body.data.icon,
            principal,
            authorUser,
          }).catch((err) => ctx.log(`sync everybody app to setup failed: ${err instanceof Error ? err.message : String(err)}`));
        } else {
          await removeAppFromSetupLocked(ctx, {
            hubAppId: result.hubAppId,
            words: `Moved "${body.data.name}" to optional company apps.`,
            principal,
            authorUser,
          }).catch((err) => ctx.log(`remove opt_in app from setup failed: ${err instanceof Error ? err.message : String(err)}`));
        }
      }
      if (isEditor(principal) || result.state === "live") {
        ctx.auth.audit(c, `Released app ${body.data.name} (r${result.release})`, {
          user: authorUser,
          detail: `${result.hubAppId} · ${body.data.audience}`,
        });
      }
      return c.json(result, 201);
    } catch (err) {
      if (err instanceof AppValidationError) return c.json({ error: err.message, issues: err.issues }, 400);
      if (err instanceof AppForbiddenError) return c.json({ error: err.message }, 403);
      if (err instanceof AppConflictError) return c.json({ error: err.message }, 409);
      if (err instanceof AppNotFoundError) return c.json({ error: err.message }, 404);
      throw err;
    }
  };

  app.post("/api/apps/share", ctx.auth.requireAuth(), (c) => handleShare(c));
  app.post("/api/apps/:id/share", ctx.auth.requireAuth(), (c) => handleShare(c, c.req.param("id")));

  // -- installs --------------------------------------------------------------

  app.post("/api/apps/sync-installs", ctx.auth.requireAuth(), async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const body = await parseJsonBody(c, SyncInstallsBodySchema);
    if (!body.ok) return body.response;
    const installs = ctx.store.syncUserHubInstalls(
      user.id,
      body.data.installed.map((i) => ({ appId: i.hubAppId, release: i.release })),
    );
    return c.json({ ok: true, count: installs.length });
  });

  app.post("/api/apps/:id/install", ctx.auth.requireAuth(), async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const id = c.req.param("id");
    const record = ctx.store.getHubApp(id);
    if (!record) return c.json({ error: "App not found." }, 404);
    if (record.state !== "live" || record.recalled) {
      return c.json({ error: "This app is not available to install." }, 403);
    }
    let release = record.release;
    const rawText = await c.req.text();
    if (rawText.trim()) {
      let raw: unknown;
      try {
        raw = JSON.parse(rawText);
      } catch {
        return c.json({ error: "request body must be JSON" }, 400);
      }
      const parsed = InstallBodySchema.safeParse(raw);
      if (!parsed.success) return c.json({ error: "invalid request body", issues: parsed.error.issues }, 400);
      if (parsed.data.release !== undefined) {
        if (!ctx.store.getHubAppReleaseMeta(record.id, parsed.data.release)) {
          return c.json({ error: `Release ${parsed.data.release} does not exist.` }, 404);
        }
        release = parsed.data.release;
      }
    }
    const install = ctx.store.upsertHubInstall(record.id, user.id, release);
    return c.json({ ok: true, install });
  });

  app.delete("/api/apps/:id/install", ctx.auth.requireAuth(), (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const removed = ctx.store.deleteHubInstall(c.req.param("id"), user.id);
    return c.json({ ok: true, removed });
  });

  // -- withdraw (editor or admin) --------------------------------------------

  app.post("/api/apps/:id/withdraw", ctx.auth.requireEditor(), async (c) => {
    const id = c.req.param("id");
    const record = ctx.store.getHubApp(id);
    if (!record) return c.json({ error: "App not found." }, 404);
    const body = await parseJsonBody(c, WithdrawBodySchema);
    if (!body.ok) return body.response;
    const updated = ctx.store.updateHubAppState(id, "withdrawn", { recalled: false, reason: body.data.reason });
    const principal = c.get("principal");
    await removeAppFromSetupLocked(ctx, {
      hubAppId: id,
      words: `Turned off "${record.name}": ${body.data.reason}`,
      principal,
      authorUser: principalUser(principal),
    }).catch((err) => ctx.log(`remove withdrawn app from setup failed: ${err instanceof Error ? err.message : String(err)}`));
    ctx.auth.audit(c, `Withdrew app ${record.name}`, { detail: `${id}: ${body.data.reason}` });
    return c.json({ ok: true, app: updated });
  });

  // -- recall ("must go", admin only) ----------------------------------------

  app.post("/api/apps/:id/recall", ctx.auth.requireAdmin(), async (c) => {
    const id = c.req.param("id");
    const record = ctx.store.getHubApp(id);
    if (!record) return c.json({ error: "App not found." }, 404);
    const body = await parseJsonBody(c, RecallBodySchema);
    if (!body.ok) return body.response;

    if (body.data.partIds && body.data.partIds.length > 0) {
      const at = nowIso();
      const existing = new Map(record.recalls.map((r) => [r.targetId, r]));
      for (const targetId of body.data.partIds) {
        existing.set(targetId, { targetId, reason: body.data.reason, at });
      }
      const updated = ctx.store.updateHubAppRecalls(id, [...existing.values()]);
      ctx.auth.audit(c, `Recalled parts of app ${record.name}`, {
        detail: `${id} (${body.data.partIds.join(", ")}): ${body.data.reason}`,
      });
      return c.json({ ok: true, mode: "parts", app: updated });
    }

    const updated = ctx.store.updateHubAppState(id, "withdrawn", { recalled: true, reason: body.data.reason });
    const principal = c.get("principal");
    await removeAppFromSetupLocked(ctx, {
      hubAppId: id,
      words: `Removed "${record.name}" from everybody: ${body.data.reason}`,
      principal,
      authorUser: principalUser(principal),
    }).catch((err) => ctx.log(`remove recalled app from setup failed: ${err instanceof Error ? err.message : String(err)}`));
    ctx.auth.audit(c, `Recalled app ${record.name}`, { detail: `${id}: ${body.data.reason}` });
    return c.json({ ok: true, mode: "app", app: updated });
  });

  // -- locks (admin only) ----------------------------------------------------

  app.put("/api/apps/:id/locks", ctx.auth.requireAdmin(), async (c) => {
    const id = c.req.param("id");
    const record = ctx.store.getHubApp(id);
    if (!record) return c.json({ error: "App not found." }, 404);
    const body = await parseJsonBody(c, LocksBodySchema);
    if (!body.ok) return body.response;
    const updated = ctx.store.updateHubAppLocks(id, body.data.locks);
    ctx.auth.audit(c, `Updated locks on app ${record.name}`, { detail: `${id}: ${body.data.locks.join(", ") || "none"}` });
    return c.json({ ok: true, app: updated });
  });

  // -- rollback app to a prior release (editor/admin, creates fast-forward r<N+1>)

  app.post("/api/apps/:id/rollback", ctx.auth.requireEditor(), async (c) => {
    const id = c.req.param("id");
    const record = ctx.store.getHubApp(id);
    if (!record) return c.json({ error: "App not found." }, 404);
    const body = await parseJsonBody(c, RollbackAppBodySchema);
    if (!body.ok) return body.response;
    const target = ctx.store.getHubAppReleaseWithDoc(id, body.data.release);
    if (!target) return c.json({ error: `Release ${body.data.release} was not found.` }, 404);

    const principal = c.get("principal");
    const authorUser = principalUser(principal);
    try {
      const result = await shareAppLocked(ctx, {
        hubAppId: id,
        name: record.name,
        about: record.about,
        icon: record.icon,
        audience: record.audience,
        words: body.data.words || `Rolled back to release ${body.data.release}.`,
        doc: AppDocSchema.parse(JSON.parse(target.docJson)),
        principal,
        authorUser,
      });
      ctx.auth.audit(c, `Rolled back app ${record.name} to r${body.data.release} (as r${result.release})`, {
        user: authorUser,
        detail: id,
      });
      return c.json({ ok: true, rolledBackTo: body.data.release, ...result });
    } catch (err) {
      if (err instanceof AppValidationError) return c.json({ error: err.message, issues: err.issues }, 400);
      if (err instanceof AppForbiddenError) return c.json({ error: err.message }, 403);
      if (err instanceof AppConflictError) return c.json({ error: err.message }, 409);
      throw err;
    }
  });

  // -- offboarding ownership transfer / takeover (admin only; shared catalogue apps only)

  const handleTransfer = async (c: Context<HubEnv>) => {
    const id = c.req.param("id");
    if (!id) return c.json({ error: "App not found." }, 404);
    const record = ctx.store.getHubApp(id);
    if (!record) return c.json({ error: "App not found." }, 404);
    const rawText = await c.req.text();
    let newOwnerId: string | undefined;
    if (rawText.trim()) {
      let raw: unknown;
      try {
        raw = JSON.parse(rawText);
      } catch {
        return c.json({ error: "request body must be JSON" }, 400);
      }
      const parsed = TransferBodySchema.safeParse(raw);
      if (!parsed.success) return c.json({ error: "invalid request body", issues: parsed.error.issues }, 400);
      newOwnerId = parsed.data.newOwnerId;
    }
    if (!newOwnerId) {
      const caller = principalUser(c.get("principal"));
      if (!caller) return c.json({ error: "Specify newOwnerId when using the server's admin key." }, 400);
      newOwnerId = caller.id;
    }
    const newOwner = ctx.store.getUser(newOwnerId);
    if (!newOwner) return c.json({ error: "Target user not found." }, 404);
    if (newOwner.disabled) return c.json({ error: "Cannot transfer an app to a disabled account." }, 409);

    const updated = ctx.store.transferHubAppOwner(id, newOwner.id, newOwner.name);
    ctx.auth.audit(c, `Transferred app ${record.name}`, {
      user: newOwner,
      detail: `${id} -> ${newOwner.email}`,
    });
    return c.json({ ok: true, app: updated });
  };

  app.post("/api/apps/:id/transfer", ctx.auth.requireAdmin(), handleTransfer);
  app.post("/api/apps/:id/takeover", ctx.auth.requireAdmin(), handleTransfer);

  return app;
}
