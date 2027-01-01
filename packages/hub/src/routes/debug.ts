import {
  CHAT_DEBUG_MAX_BYTES,
  CHAT_DEBUG_TTL_MS,
  formatChatDebugMarkdown,
  HubDebugSnapshotUploadSchema,
  parseChatDebugUri,
  redactChatDebugSnapshot,
  type ChatDebugSnapshot,
} from "@helm/protocol";
import { Hono, type Context } from "hono";
import { isAdmin, principalUser, requireUser, stoppedMeanwhile, type HubEnv } from "../auth";
import type { HubContext } from "../context";
import { nowIso, type HubDebugSnapshotRecord } from "../db";
import { renderDebugConversationHtml } from "../debug-html";
import { newShareToken, SHARE_TOKEN_RE } from "./clips";

/**
 * Chat debug links: pods upload a redacted chat debug snapshot
 * (`POST /api/debug-snapshots`, same auth as clips) and get back an unguessable
 * share link (`<publicUrl>/d/<token>`) that expires after 7 days by default.
 * `/d/<token>` serves an HTML viewer, raw Markdown (`.md` or `Accept:
 * text/markdown`) or the JSON snapshot (`.json` or `Accept: application/json`),
 * so a coding agent can read it with a plain HTTP GET.
 *
 * Defense in depth: the Hub re-runs the shared redactor on every snapshot and
 * regenerates the Markdown from the redacted snapshot instead of storing the
 * uploaded text.
 */

/** Longest lifetime a pod may request. */
export const MAX_DEBUG_SNAPSHOT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function debugSnapshotLinks(ctx: HubContext, token: string): { url: string; mdUrl: string; jsonUrl: string } {
  const url = `${ctx.publicUrl}/d/${token}`;
  return { url, mdUrl: `${url}.md`, jsonUrl: `${url}.json` };
}

type Format = "html" | "md" | "json";

/** Highest-q of the formats we serve; HTML wins ties and wildcards (browsers, plain curl). */
export function negotiateDebugFormat(accept: string | undefined): Format {
  if (!accept) return "html";
  const prefs: Record<Format, number> = { html: 0, md: 0, json: 0 };
  for (const part of accept.split(",")) {
    const [rawType, ...params] = part.trim().toLowerCase().split(";");
    const q = Number(params.map((p) => p.trim()).find((p) => p.startsWith("q="))?.slice(2) ?? "1");
    const weight = Number.isFinite(q) ? q : 0;
    const type = rawType?.trim();
    const format: Format | undefined = type === "text/html" || type === "application/xhtml+xml" ? "html"
      : type === "application/json" ? "json"
      : type === "text/markdown" || type === "text/x-markdown" || type === "text/plain" ? "md"
      : undefined;
    if (format) prefs[format] = Math.max(prefs[format], weight);
  }
  const best = (["html", "md", "json"] as const).reduce((a, b) => (prefs[b] > prefs[a] ? b : a));
  return prefs[best] > 0 ? best : "html";
}

export function renderDebugSnapshotPage(ctx: HubContext, record: HubDebugSnapshotRecord): string {
  return renderDebugConversationHtml(record, debugSnapshotLinks(ctx, record.token));
}

const PUBLIC_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex, nofollow",
} as const;

export function debugRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();
  const auth = ctx.auth.requireAuth();

  app.post("/api/debug-snapshots", auth, async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const declared = Number(c.req.header("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > CHAT_DEBUG_MAX_BYTES) return c.json({ error: `debug snapshot too large (max ${CHAT_DEBUG_MAX_BYTES} bytes)` }, 413);
    const body = await c.req.text();
    const stopped = stoppedMeanwhile(c);
    if (stopped) return stopped;
    if (Buffer.byteLength(body, "utf8") > CHAT_DEBUG_MAX_BYTES) return c.json({ error: `debug snapshot too large (max ${CHAT_DEBUG_MAX_BYTES} bytes)` }, 413);
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      return c.json({ error: "body must be JSON" }, 400);
    }
    const parsed = HubDebugSnapshotUploadSchema.safeParse(json);
    if (!parsed.success) return c.json({ error: "invalid debug snapshot", issues: parsed.error.issues.slice(0, 10) }, 400);
    const input = parsed.data;
    const target = parseChatDebugUri(input.uri);
    if (!target || input.snapshot.uri !== input.uri || target.kind !== input.kind) return c.json({ error: "uri must be the snapshot's helm://chat/... link" }, 400);

    // Defense in depth: never trust the pod's redaction, and render the report from the redacted snapshot.
    let snapshot: ChatDebugSnapshot;
    try {
      snapshot = redactChatDebugSnapshot(input.snapshot);
    } catch {
      return c.json({ error: "invalid debug snapshot" }, 400);
    }
    const markdown = formatChatDebugMarkdown(snapshot);
    const now = new Date();
    const ttl = Math.min(input.ttlMs ?? CHAT_DEBUG_TTL_MS, MAX_DEBUG_SNAPSHOT_TTL_MS);
    const record = ctx.store.insertDebugSnapshot({
      token: newShareToken(),
      userId: user.id,
      uri: snapshot.uri,
      title: snapshot.title.slice(0, 300),
      kind: snapshot.target.kind,
      snapshotJson: JSON.stringify(snapshot),
      markdown,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ttl).toISOString(),
    });
    return c.json({ token: record.token, ...debugSnapshotLinks(ctx, record.token), expiresAt: record.expiresAt }, 201);
  });

  app.delete("/api/debug-snapshots/:token", auth, (c) => {
    const principal = c.get("principal");
    const token = c.req.param("token") ?? "";
    const record = SHARE_TOKEN_RE.test(token) ? ctx.store.getDebugSnapshot(token) : null;
    if (!record || (!isAdmin(principal) && record.userId !== principalUser(principal)?.id)) return c.json({ error: "debug snapshot not found" }, 404);
    ctx.store.deleteDebugSnapshot(token);
    if (record.userId !== principalUser(principal)?.id) ctx.auth.audit(c, "Deleted a chat's debug link", { user: ctx.store.getUser(record.userId) });
    return c.json({ deleted: true });
  });

  const serve = (c: Context<HubEnv>) => {
    const raw = c.req.param("token") ?? "";
    const m = /^(.+?)(?:\.(md|json))?$/.exec(raw);
    const token = m?.[1] ?? "";
    const format: Format = m?.[2] === "md" ? "md" : m?.[2] === "json" ? "json" : negotiateDebugFormat(c.req.header("accept"));
    const record = SHARE_TOKEN_RE.test(token) ? ctx.store.getDebugSnapshot(token, nowIso()) : null;
    if (!record) {
      return c.body("Debug snapshot not found or expired.", 404, { ...PUBLIC_HEADERS, "content-type": "text/plain; charset=utf-8" });
    }
    if (format === "md") return c.body(record.markdown, 200, { ...PUBLIC_HEADERS, "content-type": "text/markdown; charset=utf-8", vary: "accept" });
    if (format === "json") {
      return c.body(JSON.stringify({ uri: record.uri, title: record.title, kind: record.kind, createdAt: record.createdAt, expiresAt: record.expiresAt, snapshot: JSON.parse(record.snapshotJson) }), 200, {
        ...PUBLIC_HEADERS, "content-type": "application/json; charset=utf-8", vary: "accept",
      });
    }
    return c.body(renderDebugSnapshotPage(ctx, record), 200, {
      ...PUBLIC_HEADERS,
      "content-type": "text/html; charset=utf-8",
      vary: "accept",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    });
  };
  app.get("/d/:token", serve);

  return app;
}
