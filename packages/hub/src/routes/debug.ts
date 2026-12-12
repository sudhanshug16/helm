import { randomBytes } from "node:crypto";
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
import { isAdmin, principalUser, requireUser, type HubEnv } from "../auth";
import type { HubContext } from "../context";
import { nowIso, type HubDebugSnapshotRecord } from "../db";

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
const TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;
const newToken = (): string => randomBytes(24).toString("base64url");

export function debugSnapshotLinks(ctx: HubContext, token: string): { url: string; mdUrl: string; jsonUrl: string } {
  const url = `${ctx.publicUrl}/d/${token}`;
  return { url, mdUrl: `${url}.md`, jsonUrl: `${url}.json` };
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** JSON safe to embed in an inline `<script type="application/json">`. */
const scriptJson = (value: unknown): string =>
  JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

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
  const links = debugSnapshotLinks(ctx, record.token);
  const title = escapeHtml(record.title || "Helm chat debug");
  const kind = record.kind === "studio" ? "Studio App Editor chat" : "Agent thread";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex, nofollow" />
<title>${title} · Helm debug</title>
<style>
  :root { color-scheme: dark; --bg: #0d0f14; --panel: #151821; --fg: #f3f4f6; --fg2: #9ca3af; --line: rgba(255,255,255,0.1); --accent: #93c5fd; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font-family: -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif; }
  main { max-width: 1080px; margin: 0 auto; padding: 24px 16px 48px; }
  header { display: flex; flex-wrap: wrap; gap: 12px; align-items: flex-start; justify-content: space-between; margin-bottom: 16px; }
  h1 { font-size: 18px; margin: 0 0 6px; overflow-wrap: anywhere; }
  .meta { color: var(--fg2); font-size: 12.5px; line-height: 1.6; overflow-wrap: anywhere; }
  .meta code { color: var(--fg); }
  .actions { display: flex; gap: 8px; flex-wrap: wrap; }
  button, a.btn { font: inherit; font-size: 13px; color: var(--fg); background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 6px 12px; cursor: pointer; text-decoration: none; }
  button:hover, a.btn:hover { border-color: rgba(255,255,255,0.25); }
  pre { margin: 0; padding: 16px; background: var(--panel); border: 1px solid var(--line); border-radius: 12px; overflow-x: auto; white-space: pre-wrap; overflow-wrap: anywhere; font: 12.5px/1.55 ui-monospace, SFMono-Regular, Menlo, monospace; }
  .hint { color: var(--fg2); font-size: 12px; margin: 14px 0 0; }
</style>
</head>
<body>
<main>
  <header>
    <div>
      <h1>${title}</h1>
      <div class="meta">${kind} · <code>${escapeHtml(record.uri)}</code><br />Captured ${escapeHtml(record.createdAt)} · expires ${escapeHtml(record.expiresAt)} · redacted</div>
    </div>
    <div class="actions">
      <button type="button" id="copy">Copy Markdown</button>
      <a class="btn" href="${escapeHtml(links.jsonUrl)}">Raw JSON</a>
      <a class="btn" href="${escapeHtml(links.mdUrl)}">Raw Markdown</a>
    </div>
  </header>
  <pre id="report">${escapeHtml(record.markdown)}</pre>
  <p class="hint">Agents: fetch <code>${escapeHtml(links.mdUrl)}</code> (or send <code>Accept: text/markdown</code>) for the plain report.</p>
</main>
<script type="application/json" id="md">${scriptJson(record.markdown)}</script>
<script>
  const button = document.getElementById("copy");
  button.addEventListener("click", async () => {
    const text = JSON.parse(document.getElementById("md").textContent);
    try { await navigator.clipboard.writeText(text); button.textContent = "Copied"; }
    catch { const r = document.createRange(); r.selectNodeContents(document.getElementById("report")); const s = getSelection(); s.removeAllRanges(); s.addRange(r); button.textContent = "Press Ctrl/⌘+C"; }
    setTimeout(() => { button.textContent = "Copy Markdown"; }, 1600);
  });
</script>
</body>
</html>`;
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
      token: newToken(),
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
    const record = TOKEN_RE.test(token) ? ctx.store.getDebugSnapshot(token) : null;
    if (!record || (!isAdmin(principal) && record.userId !== principalUser(principal)?.id)) return c.json({ error: "debug snapshot not found" }, 404);
    ctx.store.deleteDebugSnapshot(token);
    return c.json({ deleted: true });
  });

  const serve = (c: Context<HubEnv>) => {
    const raw = c.req.param("token") ?? "";
    const m = /^(.+?)(?:\.(md|json))?$/.exec(raw);
    const token = m?.[1] ?? "";
    const format: Format = m?.[2] === "md" ? "md" : m?.[2] === "json" ? "json" : negotiateDebugFormat(c.req.header("accept"));
    const record = TOKEN_RE.test(token) ? ctx.store.getDebugSnapshot(token, nowIso()) : null;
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
      "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    });
  };
  app.get("/d/:token", serve);

  return app;
}
