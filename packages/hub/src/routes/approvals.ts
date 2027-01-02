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
import { createHubAppSetupBookkeeper, getCurrentSetupDoc } from "../setup-git";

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

interface ApprovalScriptView {
  queryId: string;
  automationId: string;
  entryFile: string;
  code: string;
  isNew: boolean;
  changed: boolean;
  diff?: string;
}

/** Produce a compact unified-style line diff between two script versions (bounded for large files). */
function computeScriptLineDiff(prevCode: string, nextCode: string): string {
  const a = prevCode.replace(/\r\n/g, "\n").split("\n");
  const b = nextCode.replace(/\r\n/g, "\n").split("\n");

  // Trim shared prefix and suffix so LCS stays small and fast.
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);

  const lines: string[] = [];
  const ctxBefore = Math.max(0, prefix - 2);
  for (let i = ctxBefore; i < prefix; i++) lines.push(` ${a[i]}`);

  if (aMid.length * bMid.length <= 200_000) {
    const m = aMid.length;
    const n = bMid.length;
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i]![j] = aMid[i] === bMid[j] ? 1 + dp[i + 1]![j + 1]! : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        lines.push(` ${aMid[i]}`);
        i++;
        j++;
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        lines.push(`-${aMid[i]}`);
        i++;
      } else {
        lines.push(`+${bMid[j]}`);
        j++;
      }
    }
    while (i < m) { lines.push(`-${aMid[i++]}`); }
    while (j < n) { lines.push(`+${bMid[j++]}`); }
  } else {
    for (const l of aMid) lines.push(`-${l}`);
    for (const l of bMid) lines.push(`+${l}`);
  }

  const ctxAfter = Math.min(a.length, a.length - suffix + 2);
  for (let i = a.length - suffix; i < ctxAfter; i++) lines.push(` ${a[i]}`);

  return lines.slice(0, 400).join("\n");
}

function extractApprovalScripts(ctx: HubContext, appId: string, docJson: string): ApprovalScriptView[] {
  let doc: { queries?: Record<string, { kind?: string; automationId?: string; entryFile?: string; code?: string }> };
  try {
    doc = JSON.parse(docJson) as typeof doc;
  } catch {
    return [];
  }
  const scriptEntries = Object.entries(doc.queries ?? {})
    .filter(([, q]) => q && q.kind === "script")
    .sort(([a], [b]) => a.localeCompare(b));
  if (scriptEntries.length === 0) return [];

  let prevQueries: Record<string, { kind?: string; automationId?: string; entryFile?: string; code?: string }> = {};
  const hubApp = ctx.store.getHubApp(appId);
  if (hubApp && hubApp.release > 0) {
    const prevRel = ctx.store.getHubAppReleaseWithDoc(appId, hubApp.release);
    if (prevRel) {
      try {
        const prevDoc = JSON.parse(prevRel.docJson) as typeof doc;
        prevQueries = prevDoc.queries ?? {};
      } catch {
        // ignore
      }
    }
  }

  return scriptEntries.map(([queryId, q]) => {
    const automationId = typeof q.automationId === "string" ? q.automationId : queryId;
    const entryFile = typeof q.entryFile === "string" && q.entryFile.trim() ? q.entryFile : "index.ts";
    const code = typeof q.code === "string" ? q.code : "";
    const prevQ =
      prevQueries[queryId]?.kind === "script"
        ? prevQueries[queryId]
        : Object.values(prevQueries).find((pq) => pq?.kind === "script" && pq.automationId === automationId);
    const isNew = !prevQ;
    const prevCode = typeof prevQ?.code === "string" ? prevQ.code : undefined;
    const changed = !isNew && prevCode !== code;
    const diff = changed && prevCode !== undefined ? computeScriptLineDiff(prevCode, code) : undefined;
    return {
      queryId,
      automationId,
      entryFile,
      code,
      isNew,
      changed,
      ...(diff ? { diff } : {}),
    };
  });
}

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
      scripts: extractApprovalScripts(ctx, r.appId, r.docJson),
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
      scripts: extractApprovalScripts(ctx, record.appId, record.docJson),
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
        actorUser: actor,
        requestId,
        bookkeepSetup: createHubAppSetupBookkeeper(ctx),
      });
      if (!result.replayed) {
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
