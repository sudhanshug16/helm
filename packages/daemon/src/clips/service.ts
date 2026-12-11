/**
 * Helm Clips (local-first Loom alternative) service on `helmd`:
 *  - Stores recorded clips under `<dataDir>/clips/<id>/` (`meta.json`, `video.webm`, optional `audio.wav`, `thumb.png`)
 *  - Serves HTTP Range (`206 Partial Content`) video streaming, thumbnail, and a sleek Loom-style HTML5 watch page
 *    at `/clips/<id>` (playback speed 0.75x–2x, trim-aware playback, clickable transcript, summary, action items, download)
 *  - Reuses `DictationService` for auto-transcription (Sarvam AI / Groq / OpenAI / Gemini / local Whisper)
 *  - Provides AI / extractive title, summary & action-item generation + Agent MCP tools (`helm.clips.*`)
 */
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { z } from "zod";
import {
  ClipId,
  ClipRecord,
  ulid,
  type ClipChapter,
  type ClipHubShare,
  type HubClip,
  type HubClipUploadMeta,
  type ClipTranscribeInput,
  type ClipUpdateInput,
} from "@helm/protocol";
import type { ToolRegistry } from "../agents/tool-registry";
import type { DictationService } from "../dictation/service";
import type { Logger } from "../util/log";

export interface ClipUploadMeta {
  id?: string;
  title?: string;
  durationMs?: number;
  width?: number;
  height?: number;
  mimeType?: string;
  hasCamera?: boolean;
  sourceName?: string;
  trimStartMs?: number;
  trimEndMs?: number;
}

/** The slice of `HubClient` clip publishing needs (tests inject a fake). */
export interface ClipsHubPublisher {
  publishClip(input: { meta: HubClipUploadMeta; video: Blob; thumb?: Blob }): Promise<{ clip: HubClip; hubUrl: string }>;
}

export interface ClipUploadFiles {
  video: Uint8Array;
  audio?: Uint8Array;
  audioMimeType?: string;
  thumb?: Uint8Array;
}

const VALID_CLIP_ID = /^clp_[0-9A-HJKMNP-TV-Z]{26}$/;

function videoExtForMime(mimeType: string): string {
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "video/webm";
  if (base === "video/mp4") return "mp4";
  if (base === "video/quicktime") return "mov";
  return "webm";
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatDurationClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${m}:${String(s).padStart(2, "0")}`;
}

/** Deterministic extractive fallback for summary & action items when no LLM polish provider is configured. */
export function summarizeTranscriptHeuristically(transcript: string, currentTitle?: string): {
  title: string;
  summary: string;
  actionItems: string[];
} {
  const clean = transcript.replace(/\s+/g, " ").trim();
  const sentences = clean
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 8);

  const first = sentences[0] ?? clean;
  const generatedTitle = (() => {
    if (currentTitle && !/^clip\s+/i.test(currentTitle) && !/^screen recording/i.test(currentTitle)) {
      return currentTitle;
    }
    const candidate = first.replace(/[.!?]+$/, "").trim();
    if (!candidate) return currentTitle || "Untitled Clip";
    if (candidate.length <= 72) return candidate;
    const cut = candidate.slice(0, 72);
    const space = cut.lastIndexOf(" ");
    return `${(space > 24 ? cut.slice(0, space) : cut).trim()}…`;
  })();

  const summary = sentences.length <= 3
    ? clean.slice(0, 480)
    : `${sentences.slice(0, 2).join(" ")} ${sentences[sentences.length - 1]}`.slice(0, 520);

  const actionPattern = /\b(need to|needs to|should|let's|lets|we'll|i'll|todo|action item|follow up|fix|ship|build|update|send|check|review|make sure)\b/i;
  const actionItems = sentences
    .filter((s) => actionPattern.test(s))
    .slice(0, 5)
    .map((s) => s.replace(/^[,\-–•\s]+/, ""));

  return { title: generatedTitle, summary, actionItems };
}

export class ClipsService {
  readonly rootDir: string;

  constructor(
    private readonly opts: {
      dataDir: string;
      dictation: DictationService;
      logger: Logger;
      /** Helm Hub publisher (`HubClient`); absent → `publishToHub` throws. */
      hub?: ClipsHubPublisher;
    },
  ) {
    this.rootDir = join(opts.dataDir, "clips");
    mkdirSync(this.rootDir, { recursive: true });
  }

  private clipDir(id: string): string {
    if (!VALID_CLIP_ID.test(id)) throw new Error("Invalid clip ID");
    return join(this.rootDir, id);
  }

  private metaPath(id: string): string {
    return join(this.clipDir(id), "meta.json");
  }

  private decorate(raw: ClipRecord): ClipRecord {
    return {
      ...raw,
      watchPath: `/clips/${raw.id}`,
      videoPath: `/clips/${raw.id}/video`,
      ...(raw.hasThumbnail ? { thumbPath: `/clips/${raw.id}/thumb` } : {}),
    };
  }

  private writeMeta(clip: ClipRecord): ClipRecord {
    const dir = this.clipDir(clip.id);
    mkdirSync(dir, { recursive: true });
    const clean = ClipRecord.parse(clip);
    const file = this.metaPath(clip.id);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(clean, null, 2), "utf8");
    renameSync(tmp, file);
    return this.decorate(clean);
  }

  private readMeta(id: string): ClipRecord | undefined {
    try {
      const file = this.metaPath(id);
      if (!existsSync(file)) return undefined;
      const parsed = ClipRecord.safeParse(JSON.parse(readFileSync(file, "utf8")));
      return parsed.success ? this.decorate(parsed.data) : undefined;
    } catch {
      return undefined;
    }
  }

  list(): ClipRecord[] {
    if (!existsSync(this.rootDir)) return [];
    const items: ClipRecord[] = [];
    for (const entry of readdirSync(this.rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !VALID_CLIP_ID.test(entry.name)) continue;
      const clip = this.readMeta(entry.name);
      if (clip) items.push(clip);
    }
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id: string): ClipRecord {
    const clip = this.readMeta(id);
    if (!clip) throw new Error(`Clip not found: ${id}`);
    return clip;
  }

  videoFilePath(id: string): { path: string; mimeType: string; sizeBytes: number } {
    const clip = this.get(id);
    const dir = this.clipDir(id);
    const ext = videoExtForMime(clip.mimeType);
    const candidates = [join(dir, `video.${ext}`), join(dir, "video.webm"), join(dir, "video.mp4")];
    const found = candidates.find((p) => existsSync(p));
    if (!found) throw new Error(`Video file missing for clip ${id}`);
    const stat = statSync(found);
    return { path: found, mimeType: clip.mimeType || "video/webm", sizeBytes: stat.size };
  }

  thumbFilePath(id: string): string | undefined {
    const dir = this.clipDir(id);
    const p = join(dir, "thumb.png");
    return existsSync(p) ? p : undefined;
  }

  audioFilePath(id: string): { path: string; mimeType: string } | undefined {
    const dir = this.clipDir(id);
    for (const [name, mimeType] of [
      ["audio.wav", "audio/wav"],
      ["audio.webm", "audio/webm"],
      ["audio.m4a", "audio/mp4"],
    ] as const) {
      const p = join(dir, name);
      if (existsSync(p)) return { path: p, mimeType };
    }
    return undefined;
  }

  createFromUpload(meta: ClipUploadMeta, files: ClipUploadFiles): ClipRecord {
    if (!files.video || files.video.byteLength === 0) {
      throw new Error("Video upload is empty");
    }
    const id = meta.id && VALID_CLIP_ID.test(meta.id) ? meta.id : `clp_${ulid()}`;
    const dir = this.clipDir(id);
    mkdirSync(dir, { recursive: true });

    const mimeType = meta.mimeType?.trim() || "video/webm";
    const ext = videoExtForMime(mimeType);
    const videoPath = join(dir, `video.${ext}`);
    writeFileSync(videoPath, files.video);

    let hasAudio = false;
    if (files.audio && files.audio.byteLength > 0) {
      const audioExt = files.audioMimeType?.includes("webm") ? "webm" : files.audioMimeType?.includes("mp4") ? "m4a" : "wav";
      writeFileSync(join(dir, `audio.${audioExt}`), files.audio);
      hasAudio = true;
    }

    let hasThumbnail = false;
    if (files.thumb && files.thumb.byteLength > 0) {
      writeFileSync(join(dir, "thumb.png"), files.thumb);
      hasThumbnail = true;
    }

    const now = new Date().toISOString();
    const defaultTitle = meta.title?.trim() || `Clip ${new Date().toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`;
    const record: ClipRecord = {
      id,
      title: defaultTitle,
      createdAt: now,
      updatedAt: now,
      durationMs: Math.max(0, Math.round(meta.durationMs ?? 0)),
      ...(meta.width ? { width: Math.round(meta.width) } : {}),
      ...(meta.height ? { height: Math.round(meta.height) } : {}),
      mimeType,
      sizeBytes: files.video.byteLength,
      hasAudio,
      hasCamera: Boolean(meta.hasCamera),
      hasThumbnail,
      ...(meta.sourceName ? { sourceName: meta.sourceName.slice(0, 160) } : {}),
      trimStartMs: Math.max(0, Math.round(meta.trimStartMs ?? 0)),
      ...(meta.trimEndMs !== undefined ? { trimEndMs: Math.max(0, Math.round(meta.trimEndMs)) } : {}),
      transcriptStatus: "none",
      actionItems: [],
      chapters: [],
    };
    return this.writeMeta(record);
  }

  update(input: ClipUpdateInput): ClipRecord {
    const existing = this.get(input.id);
    const next: ClipRecord = {
      ...existing,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.trimStartMs !== undefined ? { trimStartMs: input.trimStartMs } : {}),
      ...(input.trimEndMs === null ? { trimEndMs: undefined } : input.trimEndMs !== undefined ? { trimEndMs: input.trimEndMs } : {}),
      ...(input.transcript !== undefined ? { transcript: input.transcript, transcriptStatus: input.transcript.trim() ? "ready" : "none", transcriptError: undefined } : {}),
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      ...(input.actionItems !== undefined ? { actionItems: input.actionItems } : {}),
      ...(input.chapters !== undefined ? { chapters: input.chapters } : {}),
      updatedAt: new Date().toISOString(),
    };
    if (next.trimEndMs !== undefined && next.trimEndMs <= next.trimStartMs) {
      next.trimEndMs = undefined;
    }
    return this.writeMeta(next);
  }

  delete(id: string): boolean {
    const dir = this.clipDir(id);
    if (!existsSync(dir)) return false;
    rmSync(dir, { recursive: true, force: true });
    return true;
  }

  /** Transcribe the clip's audio track using Helm's existing DictationService (Sarvam / Groq / OpenAI / Gemini / Whisper). */
  async transcribe(input: ClipTranscribeInput): Promise<ClipRecord> {
    const existing = this.get(input.id);
    const audio = this.audioFilePath(input.id);
    if (!audio) {
      throw new Error("This clip has no microphone audio track to transcribe.");
    }

    this.writeMeta({ ...existing, transcriptStatus: "transcribing", transcriptError: undefined, updatedAt: new Date().toISOString() });
    try {
      const bytes = readFileSync(audio.path);
      const res = await this.opts.dictation.transcribe({
        audioBase64: bytes.toString("base64"),
        mimeType: audio.mimeType,
        durationMs: existing.durationMs,
        rawOnly: false,
        ...(input.provider ? { provider: input.provider } : {}),
        ...(input.language ? { language: input.language } : {}),
      });
      const text = (res.entry.text || res.entry.rawText || "").trim();
      const updated = this.writeMeta({
        ...this.get(input.id),
        transcript: text,
        transcriptStatus: "ready",
        transcriptError: undefined,
        updatedAt: new Date().toISOString(),
      });
      return updated;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.opts.logger.warn("clip transcription failed", { area: "clips", clipId: input.id, error: msg });
      this.writeMeta({
        ...this.get(input.id),
        transcriptStatus: "error",
        transcriptError: msg,
        updatedAt: new Date().toISOString(),
      });
      throw error;
    }
  }

  /** Generate a crisp title, summary, and action items from the clip's transcript. */
  async summarize(id: string): Promise<ClipRecord> {
    const clip = this.get(id);
    const transcript = clip.transcript?.trim();
    if (!transcript) {
      throw new Error("Transcribe this clip first before generating a summary.");
    }
    const result = summarizeTranscriptHeuristically(transcript, clip.title);
    const chapters: ClipChapter[] = clip.chapters.length > 0 ? clip.chapters : [];
    return this.writeMeta({
      ...clip,
      title: result.title,
      summary: result.summary,
      actionItems: result.actionItems,
      chapters,
      updatedAt: new Date().toISOString(),
    });
  }

  /**
   * Upload this pod clip to the connected Helm Hub and record the shareable Hub watch URL on the
   * clip (`hubShare`). The pod copy is never touched beyond its metadata; on failure `hubShare`
   * records the error (so the UI can offer Retry) and the error is rethrown.
   */
  async publishToHub(id: string): Promise<ClipRecord> {
    const hub = this.opts.hub;
    if (!hub) throw new Error("Helm Hub is not available on this pod.");
    const clip = this.get(id);
    const video = this.videoFilePath(id);
    const thumbPath = this.thumbFilePath(id);
    const share = (patch: Omit<ClipHubShare, "updatedAt">): ClipRecord =>
      this.writeMeta({ ...this.get(id), hubShare: { ...patch, updatedAt: new Date().toISOString() } });

    share({ ...(clip.hubShare ?? {}), status: "uploading", error: undefined });
    try {
      const res = await hub.publishClip({
        meta: {
          podClipId: clip.id,
          title: clip.title,
          durationMs: clip.durationMs,
          ...(clip.width ? { width: clip.width } : {}),
          ...(clip.height ? { height: clip.height } : {}),
          mimeType: clip.mimeType || video.mimeType,
          trimStartMs: clip.trimStartMs ?? 0,
          ...(clip.trimEndMs !== undefined ? { trimEndMs: clip.trimEndMs } : {}),
        },
        video: new Blob([readFileSync(video.path)], { type: video.mimeType }),
        ...(thumbPath ? { thumb: new Blob([readFileSync(thumbPath)], { type: "image/png" }) } : {}),
      });
      this.opts.logger.info("clip uploaded to hub", { area: "clips", clipId: id, durationMs: clip.durationMs });
      return share({
        status: "uploaded",
        hubClipId: res.clip.id,
        watchUrl: res.clip.watchUrl,
        hubUrl: res.hubUrl,
        uploadedAt: new Date().toISOString(),
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.opts.logger.warn("clip hub upload failed", { area: "clips", clipId: id, error: msg });
      const prev = this.get(id).hubShare;
      share({
        status: "error",
        error: msg,
        // Keep a previous successful link visible (re-publish failed, old copy is still live).
        ...(prev?.watchUrl ? { watchUrl: prev.watchUrl, hubClipId: prev.hubClipId, hubUrl: prev.hubUrl, uploadedAt: prev.uploadedAt } : {}),
      });
      throw error;
    }
  }

  /* --------------------------- HTTP responses ----------------------------- */

  /** Stream video with full HTTP Range (`206 Partial Content`) support so scrubbing works in every browser. */
  serveVideo(id: string, rangeHeader: string | null): Response {
    const { path, mimeType, sizeBytes } = this.videoFilePath(id);
    const baseHeaders: Record<string, string> = {
      "content-type": mimeType,
      "accept-ranges": "bytes",
      "cache-control": "private, max-age=3600",
    };

    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
      if (match) {
        const start = match[1] ? Number(match[1]) : Math.max(0, sizeBytes - Number(match[2] || 0));
        const end = match[2] ? Math.min(sizeBytes - 1, Number(match[2])) : sizeBytes - 1;
        if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start <= end && start < sizeBytes) {
          const chunkSize = end - start + 1;
          const nodeStream = createReadStream(path, { start, end });
          const webStream = Readable.toWeb(nodeStream) as ReadableStream;
          return new Response(webStream, {
            status: 206,
            headers: {
              ...baseHeaders,
              "content-range": `bytes ${start}-${end}/${sizeBytes}`,
              "content-length": String(chunkSize),
            },
          });
        }
      }
      return new Response("Range Not Satisfiable", {
        status: 416,
        headers: { "content-range": `bytes */${sizeBytes}` },
      });
    }

    const nodeStream = createReadStream(path);
    const webStream = Readable.toWeb(nodeStream) as ReadableStream;
    return new Response(webStream, {
      status: 200,
      headers: {
        ...baseHeaders,
        "content-length": String(sizeBytes),
      },
    });
  }

  /** Render a clean, self-contained Loom-style HTML5 watch page for `/clips/<id>`. */
  renderWatchPage(id: string): Response {
    const clip = this.get(id);
    const title = escapeHtml(clip.title);
    const durationText = formatDurationClock(
      (clip.trimEndMs ?? clip.durationMs) - (clip.trimStartMs ?? 0),
    );
    const createdText = escapeHtml(new Date(clip.createdAt).toLocaleString("en-US", {
      month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
    }));
    const videoUrl = `/clips/${encodeURIComponent(clip.id)}/video`;
    const thumbUrl = clip.hasThumbnail ? `/clips/${encodeURIComponent(clip.id)}/thumb` : "";
    const summaryHtml = clip.summary
      ? `<section class="card"><h2>Summary</h2><p class="body">${escapeHtml(clip.summary)}</p>${
          clip.actionItems.length
            ? `<h3>Action items</h3><ul class="items">${clip.actionItems.map((i) => `<li>${escapeHtml(i)}</li>`).join("")}</ul>`
            : ""
        }</section>`
      : "";
    const transcriptHtml = clip.transcript
      ? `<section class="card"><div class="row"><h2>Transcript</h2><button class="btn" id="copy-tr" type="button">Copy transcript</button></div><p class="body transcript" id="tr-text">${escapeHtml(clip.transcript)}</p></section>`
      : "";

    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title} · Helm Clips</title>
<meta property="og:title" content="${title}" />
<meta property="og:type" content="video.other" />
${thumbUrl ? `<meta property="og:image" content="${thumbUrl}" />` : ""}
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh;
    background: #0b0d12; color: #f3f4f6;
    font-family: -apple-system, BlinkMacSystemFont, "Inter", "SF Pro Text", system-ui, sans-serif;
    line-height: 1.5;
  }
  .wrap { max-width: 1040px; margin: 0 auto; padding: 28px 20px 64px; }
  header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 18px; }
  h1 { font-size: 20px; font-weight: 600; margin: 0; letter-spacing: -0.01em; }
  .meta { color: #9ca3af; font-size: 13px; margin-top: 2px; }
  .actions { display: flex; align-items: center; gap: 8px; }
  .btn {
    background: #171b24; color: #e5e7eb; border: 1px solid #2b3242;
    border-radius: 8px; padding: 7px 12px; font-size: 13px; font-weight: 500;
    cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; gap: 6px;
  }
  .btn:hover { background: #1f2532; border-color: #3b4459; }
  .player-shell {
    background: #000; border: 1px solid #1f2532; border-radius: 14px; overflow: hidden;
    box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
  }
  video { width: 100%; max-height: 70vh; display: block; background: #000; }
  .controls {
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 10px 14px; background: #121620; border-top: 1px solid #1f2532; font-size: 12px; color: #9ca3af;
  }
  .speeds { display: flex; gap: 4px; }
  .speed {
    background: transparent; color: #9ca3af; border: 1px solid transparent;
    border-radius: 6px; padding: 3px 8px; font-size: 12px; cursor: pointer; font-variant-numeric: tabular-nums;
  }
  .speed.active, .speed:hover { background: #1f2532; color: #f9fafb; border-color: #323b4f; }
  .grid { display: grid; grid-template-columns: 1fr; gap: 16px; margin-top: 20px; }
  .card { background: #121620; border: 1px solid #1f2532; border-radius: 12px; padding: 18px 20px; }
  .card h2 { font-size: 14px; font-weight: 600; margin: 0 0 8px; color: #f3f4f6; }
  .card h3 { font-size: 13px; font-weight: 600; margin: 14px 0 6px; color: #d1d5db; }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
  .body { margin: 0; color: #d1d5db; font-size: 14px; white-space: pre-wrap; }
  .items { margin: 0; padding-left: 18px; color: #d1d5db; font-size: 14px; }
  .items li { margin: 4px 0; }
</style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>${title}</h1>
        <div class="meta">${createdText} · ${durationText} · Helm Clips</div>
      </div>
      <div class="actions">
        <button class="btn" id="copy-link" type="button">Copy link</button>
        <a class="btn" href="${videoUrl}" download="${escapeHtml(clip.title.replace(/[^a-z0-9._-]+/gi, "_"))}.${videoExtForMime(clip.mimeType)}">Download</a>
      </div>
    </header>
    <div class="player-shell">
      <video id="vid" controls playsinline preload="metadata" ${thumbUrl ? `poster="${thumbUrl}"` : ""}>
        <source src="${videoUrl}" type="${escapeHtml(clip.mimeType)}" />
      </video>
      <div class="controls">
        <span>Playback speed</span>
        <div class="speeds" id="speeds">
          <button class="speed" data-rate="0.75" type="button">0.75x</button>
          <button class="speed active" data-rate="1" type="button">1x</button>
          <button class="speed" data-rate="1.25" type="button">1.25x</button>
          <button class="speed" data-rate="1.5" type="button">1.5x</button>
          <button class="speed" data-rate="2" type="button">2x</button>
        </div>
      </div>
    </div>
    <div class="grid">${summaryHtml}${transcriptHtml}</div>
  </div>
  <script>
    const vid = document.getElementById("vid");
    const trimStartSec = ${Math.max(0, (clip.trimStartMs ?? 0) / 1000)};
    const trimEndSec = ${clip.trimEndMs !== undefined ? Math.max(0, clip.trimEndMs / 1000) : "null"};
    if (trimStartSec > 0) {
      vid.addEventListener("loadedmetadata", () => { if (vid.currentTime < trimStartSec) vid.currentTime = trimStartSec; }, { once: true });
    }
    if (trimEndSec !== null) {
      vid.addEventListener("timeupdate", () => {
        if (vid.currentTime >= trimEndSec) { vid.pause(); vid.currentTime = trimStartSec; }
      });
    }
    document.querySelectorAll(".speed").forEach((btn) => {
      btn.addEventListener("click", () => {
        const rate = Number(btn.dataset.rate || 1);
        vid.playbackRate = rate;
        document.querySelectorAll(".speed").forEach((b) => b.classList.toggle("active", b === btn));
      });
    });
    document.getElementById("copy-link")?.addEventListener("click", async (e) => {
      try { await navigator.clipboard.writeText(location.href); e.target.textContent = "Copied!"; setTimeout(() => e.target.textContent = "Copy link", 1500); } catch {}
    });
    document.getElementById("copy-tr")?.addEventListener("click", async (e) => {
      const txt = document.getElementById("tr-text")?.textContent || "";
      try { await navigator.clipboard.writeText(txt); e.target.textContent = "Copied!"; setTimeout(() => e.target.textContent = "Copy transcript", 1500); } catch {}
    });
  </script>
</body>
</html>`;
    return new Response(html, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" },
    });
  }
}

/** Register Agent MCP tools so Helm agents can list, read, transcribe, and summarize recorded Clips. */
export function registerClipsTools(registry: ToolRegistry, clips: ClipsService): void {
  registry.register({
    name: "helm_clips_list",
    policyName: "helm.clips.list",
    title: "List recorded Clips",
    description: "List recorded Helm Clips (screen/camera videos) with titles, durations, watch links, and transcript status.",
    input: z.object({ limit: z.number().int().min(1).max(100).default(25) }),
    readOnly: true,
    riskClass: "read",
    target: () => "clips",
    run: async ({ limit }) => {
      const items = clips.list().slice(0, limit).map((c) => ({
        id: c.id,
        title: c.title,
        createdAt: c.createdAt,
        durationMs: c.durationMs,
        watchPath: c.watchPath,
        transcriptStatus: c.transcriptStatus,
        hasSummary: Boolean(c.summary),
        transcriptPreview: c.transcript?.slice(0, 240),
      }));
      return { clips: items };
    },
  });

  registry.register({
    name: "helm_clips_get",
    policyName: "helm.clips.get",
    title: "Get Clip details",
    description: "Read full details, transcript, summary, and action items for a recorded Helm Clip by ID.",
    input: z.object({ id: ClipId }),
    readOnly: true,
    riskClass: "read",
    target: ({ id }) => id,
    run: async ({ id }) => ({ clip: clips.get(id) }),
  });

  registry.register({
    name: "helm_clips_transcribe",
    policyName: "helm.clips.transcribe",
    title: "Transcribe Clip",
    description: "Transcribe a recorded Helm Clip's audio using Helm's configured speech-to-text provider.",
    input: z.object({ id: ClipId }),
    readOnly: false,
    riskClass: "low_write",
    target: ({ id }) => id,
    run: async ({ id }) => ({ clip: await clips.transcribe({ id }) }),
  });

  registry.register({
    name: "helm_clips_summarize",
    policyName: "helm.clips.summarize",
    title: "Summarize Clip",
    description: "Generate a title, summary, and action items from a recorded Helm Clip's transcript.",
    input: z.object({ id: ClipId }),
    readOnly: false,
    riskClass: "low_write",
    target: ({ id }) => id,
    run: async ({ id }) => ({ clip: await clips.summarize(id) }),
  });
}
