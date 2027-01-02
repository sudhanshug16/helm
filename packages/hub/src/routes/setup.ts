import { setupCommandsFromItems } from "@helm/protocol";
import { Hono } from "hono";
import { z } from "zod";
import { effectiveAppRole, isAdmin, principalUser, type HubEnv } from "../auth";
import { extractRequestId, getCompanyProfile, gitSetupRepoUrl, intParam, parseJsonBody, type HubContext } from "../context";
import {
  AppConflictError,
  AppForbiddenError,
  AppNotFoundError,
  AppValidationError,
  type SetupDiff,
  SetupItemSchema,
  SetupMergeConflictError,
  SetupRemovalConfirmError,
  diffSetupDocs,
  filterSetupForRole,
  filterSetupVisibleToEditor,
  getCurrentSetupDoc,
  giveSetupItemLocked,
  isAccidentalBulkWipe,
  isAdminOnlySetupItem,
  projectSetupHistoryForRole,
  releaseSetupLocked,
  rollbackSetupLocked,
  setupItemKey,
  stripSetupItemSecrets,
  validateSetupDoc,
} from "../setup-git";
import { matchesIfNoneMatch } from "./apps";

/**
 * Company Setup API (`/api/setup/*`): immutable versioned setup releases backed by `/git/setup.git`,
 * "Give this to everybody" with automatic secret stripping, removal confirmation & per-role preview,
 * and one-click rollback to any prior release.
 */

const PreviewBodySchema = z.union([
  z.object({ doc: z.unknown() }),
  z.object({ item: SetupItemSchema }),
]);

const ReleaseBodySchema = z.object({
  doc: z.unknown(),
  baseRelease: z.number().int().nonnegative().optional(),
  requestId: z.string().trim().min(1).max(160).optional(),
  words: z.string().trim().max(500).optional(),
  confirmRemovals: z.boolean().optional(),
});

const GiveBodySchema = z.object({
  kind: SetupItemSchema.shape.kind,
  id: SetupItemSchema.shape.id,
  label: SetupItemSchema.shape.label,
  who: SetupItemSchema.shape.who.optional(),
  must: z.boolean().optional(),
  locked: z.array(z.string().trim().min(1).max(160)).max(50).optional(),
  data: z.record(z.string(), z.unknown()),
  requestId: z.string().trim().min(1).max(160).optional(),
  words: z.string().trim().max(500).optional(),
});

const RollbackBodySchema = z.object({
  release: z.number().int().positive(),
  requestId: z.string().trim().min(1).max(160).optional(),
  words: z.string().trim().max(500).optional(),
});

export function setupRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();

  /** Never leak admin-only items inside diff summaries or itemCount returned to non-admin editors. */
  const visibleDiffFor = (admin: boolean, diff: SetupDiff): SetupDiff =>
    admin
      ? diff
      : {
          ...diff,
          perRole: {
            ...diff.perRole,
            admin: diff.perRole.editor,
          },
        };

  // -- current company setup (ETag + 304) ------------------------------------

  app.get("/api/setup", ctx.auth.requireAuth(), (c) => {
    const principal = c.get("principal");
    const role = effectiveAppRole(principal);
    const proj = projectSetupHistoryForRole(ctx, role);
    const latest = proj.latest;
    const etag = `"setup:${role}:r${latest?.number ?? 0}:${latest?.hash ?? "empty"}"`;
    c.header("ETag", etag);
    c.header("Cache-Control", "private, no-cache");
    if (matchesIfNoneMatch(c.req.raw, etag)) return c.body(null, 304);

    const applicable = filterSetupForRole(proj.currentDoc, role);

    const activeUsers = ctx.store.listUsers().filter((u) => !u.disabled);
    const byRole = { person: 0, editor: 0, admin: 0 };
    for (const u of activeUsers) {
      const r = u.role === "admin" ? "admin" : u.role === "editor" ? "editor" : "person";
      byRole[r]++;
    }

    const company = getCompanyProfile(ctx);
    return c.json({
      release: latest?.number ?? 0,
      latestRelease: latest?.number ?? 0,
      commit: latest?.commitSha ?? null,
      hash: latest?.hash ?? null,
      author: latest?.authorName ?? "",
      words: latest?.words ?? "",
      at: latest?.at ?? null,
      role,
      ...(company.configured ? { companyName: company.name } : {}),
      ...(company.icon ? { companyIcon: company.icon } : {}),
      items: applicable,
      doc: proj.currentDoc,
      peopleCounts: { everybody: activeUsers.length, byRole },
      gitUrl: gitSetupRepoUrl(ctx),
    });
  });

  // -- list releases (metadata only, projected strictly to asking role) ------

  app.get("/api/setup/releases", ctx.auth.requireAuth(), (c) => {
    const principal = c.get("principal");
    const role = effectiveAppRole(principal);
    const limit = Math.max(1, intParam(c.req.query("limit"), 50, 200));
    const offset = intParam(c.req.query("offset"), 0);
    const proj = projectSetupHistoryForRole(ctx, role);
    const latest = proj.latest;
    const etag = `"setup-rels:${role}:r${latest?.number ?? 0}:${latest?.hash ?? "empty"}:${limit}:${offset}"`;
    c.header("ETag", etag);
    c.header("Cache-Control", "private, no-cache");
    if (matchesIfNoneMatch(c.req.raw, etag)) return c.body(null, 304);

    const releases = [...proj.releases]
      .reverse()
      .slice(offset, offset + limit)
      .map((r) => ({
        number: r.number,
        commitSha: r.commitSha,
        hash: r.hash,
        words: r.words,
        authorId: r.authorId,
        authorName: r.authorName,
        author: r.authorName,
        itemCount: r.itemCount,
        rolledBackFrom: r.rolledBackFrom,
        at: r.at,
      }));
    return c.json({ latestRelease: latest?.number ?? 0, releases });
  });

  // -- download immutable setup release (projected strictly to asking role) --

  app.get("/api/setup/releases/:number", ctx.auth.requireAuth(), (c) => {
    const principal = c.get("principal");
    const role = effectiveAppRole(principal);
    const num = Number.parseInt(c.req.param("number"), 10);
    if (!Number.isFinite(num) || num <= 0) return c.json({ error: "Setup release not found." }, 404);

    const proj = projectSetupHistoryForRole(ctx, role);
    const entry = proj.byNumber.get(num);
    if (!entry) return c.json({ error: "Setup release not found." }, 404);

    const etag = `"setup-rel:${role}:r${entry.number}:${entry.hash}"`;
    c.header("ETag", etag);
    c.header("Cache-Control", "private, max-age=31536000, immutable");
    if (matchesIfNoneMatch(c.req.raw, etag)) return c.body(null, 304);

    const applicable = filterSetupForRole(entry.doc, role);

    return c.json({
      release: entry.number,
      commit: entry.commitSha,
      hash: entry.hash,
      words: entry.words,
      authorId: entry.authorId,
      authorName: entry.authorName,
      itemCount: entry.itemCount,
      rolledBackFrom: entry.rolledBackFrom,
      at: entry.at,
      role,
      items: applicable,
      doc: entry.doc,
    });
  });

  // -- candidate items to add to company setup (editor/admin, secrets stripped)

  app.get("/api/setup/candidates", ctx.auth.requireEditor({ changes: false }), (c) => {
    const principal = c.get("principal");
    const { doc: rawDoc } = getCurrentSetupDoc(ctx);
    const currentDoc = isAdmin(principal) ? rawDoc : filterSetupVisibleToEditor(rawDoc);
    const inSetup = new Set(currentDoc.items.map((i) => setupItemKey(i)));
    const candidates: {
      kind: string;
      id: string;
      label: string;
      description: string;
      hasSecrets: boolean;
      data: Record<string, unknown>;
    }[] = [];

    for (const appRow of ctx.store.listHubApps({ includeHidden: false, limit: 200 })) {
      if (appRow.state !== "live" || appRow.recalled) continue;
      if (inSetup.has(`app:${appRow.id}`)) continue;
      candidates.push({
        kind: "app",
        id: appRow.id,
        label: appRow.name,
        description: appRow.about,
        hasSecrets: false,
        data: { hubAppId: appRow.id },
      });
    }
    return c.json({ items: candidates });
  });

  // -- PUT /api/setup (accepts `{ items, words?, confirmRemovals? }` or `{ doc, ... }`)

  app.put("/api/setup", ctx.auth.requireEditor(), async (c) => {
    const PutSetupBodySchema = z.object({
      doc: z.unknown().optional(),
      items: z.array(SetupItemSchema).max(500).optional(),
      name: z.string().trim().min(1).max(120).optional(),
      description: z.string().max(2000).optional(),
      baseRelease: z.number().int().nonnegative().optional(),
      requestId: z.string().trim().min(1).max(160).optional(),
      words: z.string().trim().max(500).optional(),
      confirmRemovals: z.boolean().optional(),
    });
    const body = await parseJsonBody(c, PutSetupBodySchema);
    if (!body.ok) return body.response;
    const principal = c.get("principal");
    const authorUser = principalUser(principal);
    if (body.data.doc === undefined && body.data.items === undefined) {
      return c.json({ error: "Provide `items` or `doc`." }, 400);
    }

    try {
      const requestId = extractRequestId(c.req.raw, body.data.requestId);
      const res = await releaseSetupLocked(ctx, {
        doc: body.data.doc,
        items: body.data.items,
        name: body.data.name,
        description: body.data.description,
        baseRelease: body.data.baseRelease,
        requestId,
        words: body.data.words,
        confirmRemovals: body.data.confirmRemovals,
        principal,
        authorUser,
        preserveAdminOnlyItems: !isAdmin(principal),
      });
      if (!res.replayed) {
        const cmds = setupCommandsFromItems(res.doc.items);
        const cmdNote = cmds.length > 0
          ? `, runs on people's computers: ${cmds.map((cmd) => `${cmd.name}: ${cmd.command}`).join(", ")}`
          : "";
        ctx.auth.audit(c, `Released company setup (r${res.release.number})`, {
          user: authorUser,
          detail: `+${res.diff.added.length} ~${res.diff.changed.length} -${res.diff.removedCount}${cmdNote}`,
        });
      }
      const adminCaller = isAdmin(principal);
      const visible = adminCaller ? res.doc : filterSetupVisibleToEditor(res.doc);
      return c.json({
        ok: true,
        release: res.visibleRelease.number,
        at: res.visibleRelease.at,
        commit: res.visibleRelease.commitSha,
        hash: res.visibleRelease.hash,
        words: res.visibleRelease.words,
        itemCount: res.visibleRelease.itemCount,
        items: visible.items,
        diff: visibleDiffFor(adminCaller, res.diff),
        doc: visible,
        ...(res.merged ? { merged: true, mergedFromRelease: res.mergedFromRelease } : {}),
      });
    } catch (err) {
      if (err instanceof SetupMergeConflictError) {
        const visibleCurrent = isAdmin(principal) ? err.currentDoc : filterSetupVisibleToEditor(err.currentDoc);
        const visibleMerged = isAdmin(principal)
          ? err.mergedNonConflictingItems
          : err.mergedNonConflictingItems.filter((i) => !isAdminOnlySetupItem(i));
        return c.json(
          {
            error: err.message,
            conflict: true,
            currentRelease: err.currentRelease,
            baseRelease: err.baseRelease,
            clashes: err.clashes,
            currentItems: visibleCurrent.items,
            currentDoc: visibleCurrent,
            mergedNonConflictingItems: visibleMerged,
          },
          409,
        );
      }
      if (err instanceof SetupRemovalConfirmError) {
        return c.json({ error: err.message, requiresConfirmation: true, diff: visibleDiffFor(isAdmin(principal), err.diff) }, 409);
      }
      if (err instanceof AppConflictError) return c.json({ error: err.message }, 409);
      if (err instanceof AppValidationError) return c.json({ error: err.message, issues: err.issues }, 400);
      if (err instanceof AppForbiddenError) return c.json({ error: err.message }, 403);
      throw err;
    }
  });

  // -- preview before releasing (editor/admin) -------------------------------

  app.post("/api/setup/preview", ctx.auth.requireEditor({ changes: false }), async (c) => {
    const body = await parseJsonBody(c, PreviewBodySchema);
    if (!body.ok) return body.response;
    const principal = c.get("principal");
    const { doc: fullCurrentDoc } = getCurrentSetupDoc(ctx);
    const currentDoc = isAdmin(principal) ? fullCurrentDoc : filterSetupVisibleToEditor(fullCurrentDoc);

    let candidateRaw: unknown;
    let strippedSecrets: string[] = [];
    if ("item" in body.data) {
      if (!isAdmin(principal) && isAdminOnlySetupItem(body.data.item)) {
        return c.json({ error: "Only admins can view or change admin-only setup items." }, 403);
      }
      const { item: sanitized, stripped } = stripSetupItemSecrets(body.data.item);
      strippedSecrets = stripped;
      const key = setupItemKey(sanitized);
      const nextItems = currentDoc.items.filter((i) => setupItemKey(i) !== key);
      nextItems.push(sanitized);
      candidateRaw = { ...currentDoc, items: nextItems };
    } else {
      candidateRaw = body.data.doc;
    }

    const validated = validateSetupDoc(candidateRaw);
    if (!validated.ok) {
      return c.json({ valid: false, issues: validated.errors, strippedSecrets }, 400);
    }
    const adminCaller = isAdmin(principal);
    if (!adminCaller && validated.doc.items.some((i) => isAdminOnlySetupItem(i))) {
      return c.json({ error: "Only admins can view or change admin-only setup items." }, 403);
    }
    const baseForDiff = adminCaller ? currentDoc : filterSetupVisibleToEditor(currentDoc);
    const diff = visibleDiffFor(adminCaller, diffSetupDocs(baseForDiff, validated.doc));
    return c.json({
      valid: true,
      issues: [],
      strippedSecrets,
      diff,
      perRole: diff.perRole,
      requiresConfirmation: diff.removedCount > 0,
      isBulkWipe: isAccidentalBulkWipe(baseForDiff, validated.doc),
    });
  });

  // -- release company setup (editor/admin) ----------------------------------

  app.post("/api/setup/release", ctx.auth.requireEditor(), async (c) => {
    const body = await parseJsonBody(c, ReleaseBodySchema);
    if (!body.ok) return body.response;
    const principal = c.get("principal");
    const authorUser = principalUser(principal);

    try {
      const requestId = extractRequestId(c.req.raw, body.data.requestId);
      const res = await releaseSetupLocked(ctx, {
        doc: body.data.doc,
        baseRelease: body.data.baseRelease,
        requestId,
        words: body.data.words,
        confirmRemovals: body.data.confirmRemovals,
        principal,
        authorUser,
        preserveAdminOnlyItems: !isAdmin(principal),
      });
      if (!res.replayed) {
        const cmds = setupCommandsFromItems(res.doc.items);
        const cmdNote = cmds.length > 0
          ? `, runs on people's computers: ${cmds.map((cmd) => `${cmd.name}: ${cmd.command}`).join(", ")}`
          : "";
        ctx.auth.audit(c, `Released company setup (r${res.release.number})`, {
          user: authorUser,
          detail: `+${res.diff.added.length} ~${res.diff.changed.length} -${res.diff.removedCount}${cmdNote}`,
        });
      }
      const adminCaller = isAdmin(principal);
      const visible = adminCaller ? res.doc : filterSetupVisibleToEditor(res.doc);
      return c.json(
        {
          ok: true,
          release: res.visibleRelease.number,
          commit: res.visibleRelease.commitSha,
          hash: res.visibleRelease.hash,
          words: res.visibleRelease.words,
          itemCount: res.visibleRelease.itemCount,
          diff: visibleDiffFor(adminCaller, res.diff),
          doc: visible,
          ...(res.merged ? { merged: true, mergedFromRelease: res.mergedFromRelease } : {}),
        },
        201,
      );
    } catch (err) {
      if (err instanceof SetupMergeConflictError) {
        const visibleCurrent = isAdmin(principal) ? err.currentDoc : filterSetupVisibleToEditor(err.currentDoc);
        const visibleMerged = isAdmin(principal)
          ? err.mergedNonConflictingItems
          : err.mergedNonConflictingItems.filter((i) => !isAdminOnlySetupItem(i));
        return c.json(
          {
            error: err.message,
            conflict: true,
            currentRelease: err.currentRelease,
            baseRelease: err.baseRelease,
            clashes: err.clashes,
            currentItems: visibleCurrent.items,
            currentDoc: visibleCurrent,
            mergedNonConflictingItems: visibleMerged,
          },
          409,
        );
      }
      if (err instanceof SetupRemovalConfirmError) {
        return c.json({ error: err.message, requiresConfirmation: true, diff: visibleDiffFor(isAdmin(principal), err.diff) }, 409);
      }
      if (err instanceof AppConflictError) return c.json({ error: err.message }, 409);
      if (err instanceof AppValidationError) return c.json({ error: err.message, issues: err.issues }, 400);
      if (err instanceof AppForbiddenError) return c.json({ error: err.message }, 403);
      throw err;
    }
  });

  // -- "Give this to everybody" (editor/admin, strips literal secrets) -------

  app.post("/api/setup/give", ctx.auth.requireEditor(), async (c) => {
    const body = await parseJsonBody(c, GiveBodySchema);
    if (!body.ok) return body.response;
    const principal = c.get("principal");
    const authorUser = principalUser(principal);

    try {
      const requestId = extractRequestId(c.req.raw, body.data.requestId);
      const res = await giveSetupItemLocked(ctx, {
        item: {
          kind: body.data.kind,
          id: body.data.id,
          label: body.data.label,
          who: body.data.who ?? "everybody",
          must: body.data.must ?? false,
          locked: body.data.locked ?? [],
          data: body.data.data,
        },
        requestId,
        words: body.data.words,
        principal,
        authorUser,
      });
      if (!res.replayed) {
        ctx.auth.audit(c, `Added ${res.item.kind}:${res.item.id} to company setup (r${res.release.number})`, {
          user: authorUser,
          detail: res.item.label,
        });
      }
      return c.json(
        {
          ok: true,
          release: res.visibleRelease.number,
          commit: res.visibleRelease.commitSha,
          hash: res.visibleRelease.hash,
          words: res.visibleRelease.words,
          item: res.item,
          strippedSecrets: res.strippedSecrets,
        },
        201,
      );
    } catch (err) {
      if (err instanceof AppConflictError) return c.json({ error: err.message }, 409);
      if (err instanceof AppValidationError) return c.json({ error: err.message, issues: err.issues }, 400);
      if (err instanceof AppForbiddenError) return c.json({ error: err.message }, 403);
      throw err;
    }
  });

  // -- one-click rollback to any prior release (editor/admin) ----------------

  app.post("/api/setup/rollback", ctx.auth.requireEditor(), async (c) => {
    const body = await parseJsonBody(c, RollbackBodySchema);
    if (!body.ok) return body.response;
    const principal = c.get("principal");
    const authorUser = principalUser(principal);

    try {
      const requestId = extractRequestId(c.req.raw, body.data.requestId);
      const res = await rollbackSetupLocked(ctx, {
        targetRelease: body.data.release,
        requestId,
        words: body.data.words,
        principal,
        authorUser,
      });
      if (!res.replayed) {
        ctx.auth.audit(c, `Rolled back company setup to r${res.rolledBackTo} (as r${res.release.number})`, {
          user: authorUser,
          detail: `${res.release.itemCount} item(s)`,
        });
      }
      const visible = isAdmin(principal) ? res.doc : filterSetupVisibleToEditor(res.doc);
      return c.json({
        ok: true,
        release: res.visibleRelease.number,
        rolledBackTo: res.rolledBackTo,
        at: res.visibleRelease.at,
        commit: res.visibleRelease.commitSha,
        hash: res.visibleRelease.hash,
        words: res.visibleRelease.words,
        itemCount: res.visibleRelease.itemCount,
        items: visible.items,
        doc: visible,
      });
    } catch (err) {
      if (err instanceof AppNotFoundError) return c.json({ error: err.message }, 404);
      if (err instanceof AppConflictError) return c.json({ error: err.message }, 409);
      if (err instanceof AppForbiddenError) return c.json({ error: err.message }, 403);
      if (err instanceof AppValidationError) return c.json({ error: err.message, issues: err.issues }, 400);
      throw err;
    }
  });

  return app;
}
