import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HubClipSchema, HubClipUploadMetaSchema, type HubClip } from "@helm/protocol";
import { Hono, type Context } from "hono";
import { isAdmin, principalUser, requireUser, stoppedMeanwhile, type HubEnv } from "../auth";
import { intParam, type HubContext } from "../context";
import { newHubId, nowIso, type HubClipRecord } from "../db";

/**
 * Hub clip sharing: pods publish recorded Helm Clips (`POST /api/clips`, multipart `meta` +
 * `video` + optional `thumb`) and get back an unguessable public watch link
 * (`<publicUrl>/c/<shareToken>`) that anyone with the link can open — the pod copy stays
 * the source of truth. Re-publishing the same pod clip (same user + `podClipId`) replaces
 * the media in place and keeps the same link.
 */

export const DEFAULT_MAX_CLIP_BYTES = 1024 * 1024 * 1024;
const MAX_THUMB_BYTES = 5 * 1024 * 1024;
export const SHARE_TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;

export const newShareToken = (): string => randomBytes(24).toString("base64url");

function videoExt(mimeType: string): string {
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (base === "video/mp4") return "mp4";
  if (base === "video/quicktime") return "mov";
  return "webm";
}

/** By the name the Hub gave the file, never as what its uploader said it is. */
const VIDEO_TYPES: Record<string, string> = { mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm" };

export const clipDir = (ctx: HubContext, id: string): string => join(ctx.dataDir, "clips", id.replace(/[^A-Za-z0-9_-]/g, ""));

export function toHubClip(ctx: HubContext, clip: HubClipRecord): HubClip {
  const base = `${ctx.publicUrl}/c/${clip.shareToken}`;
  return HubClipSchema.parse({
    id: clip.id,
    userId: clip.userId,
    ...(clip.podClipId ? { podClipId: clip.podClipId } : {}),
    ...(clip.deviceId ? { deviceId: clip.deviceId } : {}),
    title: clip.title,
    durationMs: clip.durationMs,
    ...(clip.width ? { width: clip.width } : {}),
    ...(clip.height ? { height: clip.height } : {}),
    mimeType: clip.mimeType,
    sizeBytes: clip.sizeBytes,
    hasThumbnail: clip.hasThumbnail,
    trimStartMs: clip.trimStartMs,
    ...(clip.trimEndMs !== null ? { trimEndMs: clip.trimEndMs } : {}),
    createdAt: clip.createdAt,
    updatedAt: clip.updatedAt,
    watchUrl: base,
    videoUrl: `${base}/video`,
    ...(clip.hasThumbnail ? { thumbUrl: `${base}/thumb` } : {}),
  });
}

function writeAtomic(path: string, bytes: Uint8Array): void {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, bytes);
    renameSync(tmp, path);
  } finally {
    if (existsSync(tmp)) rmSync(tmp, { force: true });
  }
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function fmtClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}

export function renderClipWatchPage(ctx: HubContext, clip: HubClipRecord): string {
  const view = toHubClip(ctx, clip);
  const title = escapeHtml(clip.title);
  const start = clip.trimStartMs / 1000;
  const end = clip.trimEndMs !== null && clip.trimEndMs > clip.trimStartMs ? clip.trimEndMs / 1000 : null;
  const duration = fmtClock((clip.trimEndMs ?? clip.durationMs) - clip.trimStartMs);
  const created = escapeHtml(new Date(clip.createdAt).toUTCString());
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${title} · Helm Clip</title>
<meta property="og:title" content="${title}" />
${view.thumbUrl ? `<meta property="og:image" content="${escapeHtml(view.thumbUrl)}" />` : ""}
<style>
  :root { color-scheme: dark; --bg: #0d0f14; --fg: #f3f4f6; --fg2: #9ca3af; --line: rgba(255,255,255,0.1); }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font-family: -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif; }
  main { max-width: 1080px; margin: 0 auto; padding: 24px 16px 48px; }
  h1 { font-size: 20px; margin: 0 0 6px; overflow-wrap: anywhere; }
  .meta { color: var(--fg2); font-size: 13px; margin-bottom: 16px; }
  .player { border: 1px solid var(--line); border-radius: 12px; overflow: hidden; background: #000; }
  video { display: block; width: 100%; max-height: 72vh; background: #000; }
  .bar { display: flex; flex-wrap: wrap; gap: 8px; justify-content: space-between; align-items: center; padding: 10px 12px; border-top: 1px solid var(--line); font-size: 12px; color: var(--fg2); }
  .speeds button { background: transparent; border: 0; color: var(--fg2); padding: 3px 7px; border-radius: 6px; cursor: pointer; font: inherit; }
  .speeds button[aria-pressed="true"] { background: rgba(255,255,255,0.12); color: var(--fg); font-weight: 600; }
  a { color: #93c5fd; }
</style>
</head>
<body>
<main>
  <h1>${title}</h1>
  <div class="meta">${duration} · Shared via Helm Hub · ${created}</div>
  <div class="player">
    <video id="v" controls playsinline preload="metadata" src="${escapeHtml(view.videoUrl)}"${view.thumbUrl ? ` poster="${escapeHtml(view.thumbUrl)}"` : ""}></video>
    <div class="bar">
      <div class="speeds" id="speeds">Speed:
        ${[0.75, 1, 1.25, 1.5, 2].map((r) => `<button type="button" data-rate="${r}" aria-pressed="${r === 1}">${r}x</button>`).join("")}
      </div>
      <a href="${escapeHtml(view.videoUrl)}" download>Download</a>
    </div>
  </div>
</main>
<script>
  const v = document.getElementById("v");
  const start = ${JSON.stringify(start)};
  const end = ${JSON.stringify(end)};
  v.addEventListener("loadedmetadata", () => { if (start > 0) v.currentTime = start; });
  v.addEventListener("timeupdate", () => { if (end !== null && v.currentTime >= end) { v.pause(); v.currentTime = start; } });
  for (const b of document.querySelectorAll("#speeds button")) {
    b.addEventListener("click", () => {
      v.playbackRate = Number(b.dataset.rate);
      for (const o of document.querySelectorAll("#speeds button")) o.setAttribute("aria-pressed", String(o === b));
    });
  }
</script>
</body>
</html>`;
}

/** Serve a file with HTTP Range support (`206 Partial Content`) so scrubbing works. */
function serveFile(path: string, contentType: string, rangeHeader: string | undefined): Response {
  const size = statSync(path).size;
  const file = Bun.file(path);
  const headers: Record<string, string> = {
    "content-type": contentType,
    "accept-ranges": "bytes",
    "cache-control": "private, max-age=3600",
    "x-content-type-options": "nosniff",
  };
  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
    if (match && (match[1] || match[2])) {
      const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
      const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
      if (start <= end && start < size) {
        return new Response(file.slice(start, end + 1), {
          status: 206,
          headers: { ...headers, "content-range": `bytes ${start}-${end}/${size}`, "content-length": String(end - start + 1) },
        });
      }
    }
    return new Response("Range Not Satisfiable", { status: 416, headers: { "content-range": `bytes */${size}` } });
  }
  return new Response(file, { status: 200, headers: { ...headers, "content-length": String(size) } });
}

export function clipRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();
  const auth = ctx.auth.requireAuth();

  app.post("/api/clips", auth, async (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const declared = Number(c.req.header("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > ctx.maxClipBytes + MAX_THUMB_BYTES + 1024 * 1024) {
      return c.json({ error: `clip too large (max ${ctx.maxClipBytes} bytes)` }, 413);
    }
    let form: Awaited<ReturnType<Request["formData"]>>;
    try {
      form = await c.req.raw.formData();
    } catch {
      return c.json({ error: "request body must be multipart/form-data with meta + video" }, 400);
    }
    let rawMeta: unknown = {};
    const metaField = form.get("meta");
    if (typeof metaField === "string" && metaField.trim()) {
      try {
        rawMeta = JSON.parse(metaField);
      } catch {
        return c.json({ error: "meta must be JSON" }, 400);
      }
    }
    const meta = HubClipUploadMetaSchema.safeParse(rawMeta);
    if (!meta.success) return c.json({ error: "invalid clip meta", issues: meta.error.issues }, 400);
    const video = form.get("video");
    if (!(video instanceof Blob) || video.size === 0) return c.json({ error: "video file is required" }, 400);
    if (video.size > ctx.maxClipBytes) return c.json({ error: `clip too large (max ${ctx.maxClipBytes} bytes)` }, 413);
    const thumb = form.get("thumb");
    const thumbBlob = thumb instanceof Blob && thumb.size > 0 && thumb.size <= MAX_THUMB_BYTES ? thumb : undefined;

    const videoBytes = new Uint8Array(await video.arrayBuffer());
    const thumbBytes = thumbBlob && new Uint8Array(await thumbBlob.arrayBuffer());
    const stopped = stoppedMeanwhile(c);
    if (stopped) return stopped;

    const existing = meta.data.podClipId ? ctx.store.getClipByPodClipId(user.id, meta.data.podClipId) : null;
    const id = existing?.id ?? newHubId("hcl");
    const dir = clipDir(ctx, id);
    mkdirSync(dir, { recursive: true });
    const videoFile = `video.${videoExt(meta.data.mimeType)}`;
    writeAtomic(join(dir, videoFile), videoBytes);
    if (existing && existing.videoFile !== videoFile) rmSync(join(dir, existing.videoFile), { force: true });
    if (thumbBytes) writeAtomic(join(dir, "thumb.png"), thumbBytes);
    const hasThumbnail = thumbBytes !== undefined || (existing?.hasThumbnail ?? false);

    const now = nowIso();
    const stored = ctx.store.upsertClip({
      id,
      userId: user.id,
      podClipId: meta.data.podClipId ?? null,
      deviceId: meta.data.deviceId ?? null,
      shareToken: existing?.shareToken ?? newShareToken(),
      title: meta.data.title,
      durationMs: meta.data.durationMs,
      width: meta.data.width ?? null,
      height: meta.data.height ?? null,
      mimeType: meta.data.mimeType,
      videoFile,
      sizeBytes: video.size,
      hasThumbnail,
      trimStartMs: meta.data.trimStartMs,
      trimEndMs: meta.data.trimEndMs ?? null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
    return c.json({ clip: toHubClip(ctx, stored) }, existing ? 200 : 201);
  });

  app.get("/api/clips", auth, (c) => {
    const user = requireUser(c);
    if (user instanceof Response) return user;
    const limit = Math.max(1, intParam(c.req.query("limit"), 100, 500));
    return c.json({ clips: ctx.store.listClips(user.id, limit).map((clip) => toHubClip(ctx, clip)) });
  });

  /** One of the caller's own clips; another user's is as good as missing, also for an admin. */
  const owned = (c: Context<HubEnv>): HubClipRecord | null => {
    const clip = ctx.store.getClip(c.req.param("id") ?? "");
    return clip && clip.userId === principalUser(c.get("principal"))?.id ? clip : null;
  };

  app.get("/api/clips/:id", auth, (c) => {
    const clip = owned(c);
    return clip ? c.json({ clip: toHubClip(ctx, clip) }) : c.json({ error: "clip not found" }, 404);
  });

  app.delete("/api/clips/:id", auth, (c) => {
    const own = owned(c);
    // An admin may delete one whose public link they came across, by the end of that link.
    const clip = own ?? (isAdmin(c.get("principal")) ? shared(c.req.param("id")) : null);
    if (!clip) return c.json({ error: "clip not found" }, 404);
    ctx.store.deleteClip(clip.id);
    rmSync(clipDir(ctx, clip.id), { recursive: true, force: true });
    if (!own) ctx.auth.audit(c, "Deleted a shared clip", { user: ctx.store.getUser(clip.userId), detail: clip.title });
    return c.json({ deleted: true });
  });

  /* ------------------------- public share links ------------------------- */

  const shared = (token: string | undefined): HubClipRecord | null =>
    token && SHARE_TOKEN_RE.test(token) ? ctx.store.getClipByShareToken(token) : null;

  app.get("/c/:token", (c) => {
    const clip = shared(c.req.param("token"));
    if (!clip) return c.text("Clip not found", 404);
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Content-Type-Options", "nosniff");
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; media-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    return c.html(renderClipWatchPage(ctx, clip));
  });

  app.get("/c/:token/video", (c) => {
    const clip = shared(c.req.param("token"));
    const path = clip ? join(clipDir(ctx, clip.id), clip.videoFile) : "";
    if (!clip || !existsSync(path)) return c.text("Clip video not found", 404);
    return serveFile(path, VIDEO_TYPES[clip.videoFile.split(".").pop() ?? ""] ?? "application/octet-stream", c.req.header("range"));
  });

  app.get("/c/:token/thumb", (c) => {
    const clip = shared(c.req.param("token"));
    const path = clip ? join(clipDir(ctx, clip.id), "thumb.png") : "";
    if (!clip || !clip.hasThumbnail || !existsSync(path)) return c.text("Thumbnail not found", 404);
    return serveFile(path, "image/png", undefined);
  });

  return app;
}
