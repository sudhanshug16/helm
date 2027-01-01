import { Hono } from "hono";
import { z } from "zod";
import {
  AppConflictError,
  AppNotFoundError,
  AppValidationError,
  decideApprovalLocked,
} from "../apps-git";
import { principalUser, type HubEnv } from "../auth";
import { intParam, parseJsonBody, type HubContext } from "../context";

/**
 * Admin-only approval queue for apps shared by non-editors (or risky updates by trusted authors).
 * Cloud containers (even an admin's container) are strictly blocked by `requireAdmin()`.
 */

const DecideBodySchema = z.object({
  approve: z.boolean(),
  word: z.string().trim().max(500).default(""),
  trustAuthor: z.boolean().optional(),
});

export function approvalRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();
  const admin = ctx.auth.requireAdmin();

  app.get("/api/approvals", admin, (c) => {
    const rawStatus = c.req.query("status") ?? "waiting";
    const status =
      rawStatus === "approved" || rawStatus === "rejected" || rawStatus === "all" ? rawStatus : "waiting";
    const appId = c.req.query("appId") || undefined;
    const limit = Math.max(1, intParam(c.req.query("limit"), 100, 500));
    const records = ctx.store.listHubAppApprovals({ status, appId, limit });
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
      const result = await decideApprovalLocked(ctx, {
        approvalId: c.req.param("id"),
        approve: body.data.approve,
        word: body.data.word,
        trustAuthor: body.data.trustAuthor,
        decidedBy,
      });
      const author = result.approval.authorId ? ctx.store.getUser(result.approval.authorId) : null;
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
