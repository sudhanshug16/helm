import { Hono } from "hono";
import { z } from "zod";
import {
  AppConflictError,
  AppNotFoundError,
  AppValidationError,
  decideApprovalLocked,
} from "../apps-git";
import { principalUser, type HubEnv } from "../auth";
import { extractRequestId, intParam, parseJsonBody, type HubContext } from "../context";
import { ensureEverybodyAppInSetupLocked, getCurrentSetupDoc } from "../setup-git";

/**
 * Admin-only approval queue for apps shared by non-editors (or risky updates by trusted authors).
 * Cloud containers (even an admin's container) are strictly blocked by `requireAdmin()`.
 */

const DecideBodySchema = z.object({
  approve: z.boolean(),
  word: z.string().trim().max(500).default(""),
  trustAuthor: z.boolean().optional(),
  requestId: z.string().trim().min(1).max(160).optional(),
});

function extractApprovalConnections(
  docJson: string,
  companyConnIds: ReadonlySet<string>,
  companyConnUrls: ReadonlySet<string>,
): { name: string; url?: string; inCompanySetup: boolean }[] {
  try {
    const doc = JSON.parse(docJson) as { connections?: Record<string, { name?: string; url?: string; template?: string }> };
    return Object.entries(doc.connections ?? {}).map(([slot, conn]) => {
      const url = conn.url?.trim() || undefined;
      const inCompanySetup =
        companyConnIds.has(slot) ||
        (conn.template ? companyConnIds.has(conn.template) : false) ||
        (url ? companyConnUrls.has(url.replace(/\/+$/, "")) : false);
      return { name: conn.name || slot, ...(url ? { url } : {}), inCompanySetup };
    });
  } catch {
    return [];
  }
}

export function approvalRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();
  const admin = ctx.auth.requireAdmin();

  const companyConnSets = () => {
    const { doc } = getCurrentSetupDoc(ctx);
    const ids = new Set<string>();
    const urls = new Set<string>();
    for (const item of doc.items) {
      if (item.kind !== "connection") continue;
      ids.add(item.id);
      const u = typeof item.data.url === "string" ? item.data.url.trim().replace(/\/+$/, "") : "";
      if (u) urls.add(u);
    }
    return { ids, urls };
  };

  app.get("/api/approvals", admin, (c) => {
    const rawStatus = c.req.query("status") ?? "waiting";
    const status =
      rawStatus === "approved" || rawStatus === "rejected" || rawStatus === "all" ? rawStatus : "waiting";
    const appId = c.req.query("appId") || undefined;
    const limit = Math.max(1, intParam(c.req.query("limit"), 100, 500));
    const records = ctx.store.listHubAppApprovals({ status, appId, limit });
    const { ids: companyConnIds, urls: companyConnUrls } = companyConnSets();
    const items = records.map((r) => ({
      id: r.id,
      hubAppId: r.appId,
      name: r.name,
      about: r.about,
      icon: r.icon,
      audience: r.audience,
      authorId: r.authorId ?? "",
      authorName: r.authorName,
      release: r.releaseNumber,
      words: r.words,
      reads: r.reads,
      writes: r.writes,
      changes: r.changes,
      screenshots: r.screenshots,
      connections: extractApprovalConnections(r.docJson, companyConnIds, companyConnUrls),
      ...(r.requiresApprovalReason ? { requiresApprovalReason: r.requiresApprovalReason } : {}),
      submittedAt: r.createdAt,
      status: r.status,
      decidedBy: r.decidedBy,
      decisionWord: r.decisionWord,
      decidedAt: r.decidedAt,
    }));
    return c.json({ items });
  });

  app.get("/api/approvals/:id", admin, (c) => {
    const record = ctx.store.getHubAppApproval(c.req.param("id"));
    if (!record) return c.json({ error: "Approval request not found." }, 404);
    return c.json({
      id: record.id,
      hubAppId: record.appId,
      name: record.name,
      about: record.about,
      icon: record.icon,
      audience: record.audience,
      authorId: record.authorId ?? "",
      authorName: record.authorName,
      release: record.releaseNumber,
      words: record.words,
      reads: record.reads,
      writes: record.writes,
      changes: record.changes,
      screenshots: record.screenshots,
      ...(record.requiresApprovalReason ? { requiresApprovalReason: record.requiresApprovalReason } : {}),
      submittedAt: record.createdAt,
      status: record.status,
      decidedBy: record.decidedBy,
      decisionWord: record.decisionWord,
      decidedAt: record.decidedAt,
      doc: JSON.parse(record.docJson) as unknown,
    });
  });

  app.post("/api/approvals/:id/decide", admin, async (c) => {
    const body = await parseJsonBody(c, DecideBodySchema);
    if (!body.ok) return body.response;
    const actor = principalUser(c.get("principal"));
    const decidedBy = actor?.email ?? "The server's admin key";

    try {
      const requestId = extractRequestId(c.req.raw, body.data.requestId);
      const result = await decideApprovalLocked(ctx, {
        approvalId: c.req.param("id"),
        approve: body.data.approve,
        word: body.data.word,
        trustAuthor: body.data.trustAuthor,
        decidedBy,
        actorKey: actor?.id ?? "admin_key",
        requestId,
      });
      if (!result.replayed) {
        const author = result.approval.authorId ? ctx.store.getUser(result.approval.authorId) : null;
        if (result.state === "live" && result.approval.audience === "everybody") {
          const principal = c.get("principal");
          await ensureEverybodyAppInSetupLocked(ctx, {
            hubAppId: result.hubAppId,
            name: result.approval.name,
            about: result.approval.about,
            icon: result.approval.icon,
            principal,
            authorUser: actor,
          }).catch((err) => ctx.log(`sync approved everybody app to setup failed: ${err instanceof Error ? err.message : String(err)}`));
        }
        ctx.auth.audit(
          c,
          result.state === "live"
            ? `Approved app ${result.approval.name} (r${result.release})`
            : `Rejected app ${result.approval.name}`,
          {
            user: author,
            detail: [
              result.hubAppId,
              body.data.word || "",
              body.data.approve && body.data.trustAuthor ? "trusted author" : "",
            ]
              .filter(Boolean)
              .join(" · "),
          },
        );
      }
      return c.json({
        ok: true,
        state: result.state,
        hubAppId: result.hubAppId,
        ...(result.release !== undefined ? { release: result.release } : {}),
      });
    } catch (err) {
      if (err instanceof AppNotFoundError) return c.json({ error: err.message }, 404);
      if (err instanceof AppConflictError) return c.json({ error: err.message }, 409);
      if (err instanceof AppValidationError) return c.json({ error: err.message, issues: err.issues }, 400);
      throw err;
    }
  });

  return app;
}
