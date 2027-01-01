import {
  HubAutomationRunReportSchema,
  IssueReportInputSchema,
  IssueReportSchema,
  IssueStatusSchema,
  type HubAutomationRunReport,
  type IssueReport,
} from "@helm/protocol";
import { Hono } from "hono";
import { z } from "zod";
import { isAdmin, principalUser, requireUser, type HubEnv } from "../auth";
import { newHubId, nowIso } from "../db";
import { intParam, parseJsonBody, type HubContext } from "../context";

/** Automation run telemetry + issue / feedback reports. */

const MAX_RUNS_PER_POST = 200;

const RunsBodySchema = z.union([
  HubAutomationRunReportSchema,
  z.array(HubAutomationRunReportSchema).max(MAX_RUNS_PER_POST),
  z.object({ runs: z.array(HubAutomationRunReportSchema).max(MAX_RUNS_PER_POST) }),
]);

/** A pod may sync a locally-created issue (keeping its id) or file a new one. */
const IssueCreateSchema = IssueReportInputSchema.extend({
  id: z.string().trim().min(1).max(100).optional(),
  deviceId: z.string().trim().min(1).max(200).optional(),
  createdAt: z.string().optional(),
  /** Pods may submit attachments up to ~1 MB each. */
  attachments: z
    .array(z.object({ name: z.string().min(1).max(200), contentType: z.string().default("text/plain"), content: z.string().max(1_500_000) }))
    .max(20)
    .default([]),
});

const IssuePatchSchema = z.object({ status: IssueStatusSchema });

/** A run as an admin sees another user's: how it went and what it cost, not the texts, which may quote that person's data. */
export const withoutContent = (run: HubAutomationRunReport): HubAutomationRunReport =>
  ({ ...run, error: null, nPlusOneWarnings: run.nPlusOneWarnings.map((w) => ({ ...w, message: "" })) });

export function telemetryRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();
  const auth = ctx.auth.requireAuth();

  app.post("/api/telemetry/runs", auth, async (c) => {
    const body = await parseJsonBody(c, RunsBodySchema);
    if (!body.ok) return body.response;
    const runs = Array.isArray(body.data) ? body.data : "runs" in body.data ? body.data.runs : [body.data];
    const user = requireUser(c);
    if (user instanceof Response) return user;
    let accepted = 0;
    let duplicates = 0;
    for (const run of runs) {
      if (ctx.store.insertRun({ ...run, userId: user.id })) accepted++;
      else duplicates++;
    }
    return c.json({ ok: true, accepted, duplicates }, 201);
  });

  app.get("/api/telemetry/runs", auth, (c) => {
    const principal = c.get("principal");
    const limit = Math.max(1, intParam(c.req.query("limit"), 50, 500));
    const userId = isAdmin(principal) ? c.req.query("userId") || undefined : principalUser(principal)?.id;
    const runs = ctx.store.listRuns({ userId, automationId: c.req.query("automationId") || undefined, limit });
    return c.json({ runs: runs.map((r) => HubAutomationRunReportSchema.parse(r.userId === principalUser(principal)?.id ? r : withoutContent(r))) });
  });

  app.post("/api/issues", auth, async (c) => {
    const body = await parseJsonBody(c, IssueCreateSchema);
    if (!body.ok) return body.response;
    const user = principalUser(c.get("principal"));
    const input = body.data;
    if (input.id) {
      const existing = ctx.store.getIssue(input.id);
      if (existing && (existing.userId ?? null) !== (user?.id ?? null)) {
        return c.json({ error: "issue id belongs to another user" }, 409);
      }
    }
    const now = nowIso();
    const createdAt = input.createdAt && !Number.isNaN(Date.parse(input.createdAt)) ? input.createdAt : now;
    const issue: IssueReport = IssueReportSchema.parse({
      ...input,
      id: input.id ?? newHubId("iss"),
      ...(user ? { userId: user.id } : {}),
      status: "open",
      syncedToHub: true,
      createdAt,
      updatedAt: now,
    });
    const stored = ctx.store.upsertIssue(issue);
    return c.json({ issue: IssueReportSchema.parse(stored) }, 201);
  });

  app.get("/api/issues", auth, (c) => {
    const principal = c.get("principal");
    const statusParam = c.req.query("status");
    const status = statusParam ? IssueStatusSchema.safeParse(statusParam) : null;
    if (status && !status.success) return c.json({ error: "invalid status" }, 400);
    const limit = Math.max(1, intParam(c.req.query("limit"), 100, 500));
    const user = principalUser(principal);
    let issues: IssueReport[];
    if (isAdmin(principal)) {
      const userId = c.req.query("userId") || undefined;
      issues = ctx.store.listIssues({ userId, status: status?.data, limit });
    } else if (user) {
      const ownedAppIds = new Set(
        ctx.store.listHubApps().filter((a) => a.ownerId === user.id).map((a) => a.id),
      );
      if (ownedAppIds.size === 0) {
        issues = ctx.store.listIssues({ userId: user.id, status: status?.data, limit });
      } else {
        const all = ctx.store.listIssues({ status: status?.data, limit: Math.max(limit, 200) });
        issues = all
          .filter((i) => i.userId === user.id || (i.automationId && ownedAppIds.has(i.automationId)))
          .slice(0, limit);
      }
    } else {
      issues = [];
    }
    const nameCache = new Map<string, string | undefined>();
    const withNames = issues.map((i) => {
      if (!i.userId) return IssueReportSchema.parse(i);
      if (!nameCache.has(i.userId)) {
        nameCache.set(i.userId, ctx.store.getUser(i.userId)?.name);
      }
      const userName = nameCache.get(i.userId);
      return IssueReportSchema.parse({ ...i, ...(userName ? { userName } : {}) });
    });
    return c.json({ issues: withNames });
  });

  app.patch("/api/issues/:id", auth, async (c) => {
    const body = await parseJsonBody(c, IssuePatchSchema);
    if (!body.ok) return body.response;
    const principal = c.get("principal");
    const user = principalUser(principal);
    const issue = ctx.store.getIssue(c.req.param("id"));
    const isAppOwner = Boolean(
      issue?.automationId && user && ctx.store.getHubApp(issue.automationId)?.ownerId === user.id,
    );
    if (!issue || (!isAdmin(principal) && !isAppOwner && issue.userId !== user?.id)) {
      return c.json({ error: "issue not found" }, 404);
    }
    const updated = ctx.store.setIssueStatus(issue.id, body.data.status);
    if (issue.userId !== user?.id) {
      ctx.auth.audit(c, "Changed an issue report", { user: issue.userId ? ctx.store.getUser(issue.userId) : null, detail: `${issue.title}: ${body.data.status}` });
    }
    return c.json({ issue: IssueReportSchema.parse(updated) });
  });

  return app;
}
