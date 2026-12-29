/**
 * Crash-safe local Clip recorder support in Electron main process (Helm's local-first Loom):
 *  - Enumerates screens & windows with live thumbnails via `desktopCapturer.getSources`
 *  - Streams video chunks (`raw.webm`) + parallel 16kHz mono PCM (`audio.pcm` -> `audio.wav`) straight to disk
 *    so even an app crash mid-10-minute recording leaves a recoverable video on disk
 *  - Floating non-intrusive Recording Controls HUD pill (Pause / Resume / Restart / Stop / Cancel) with
 *    `type: "panel"` + `skipTransformProcessType: true` + `setContentProtection(true)`
 *  - Native Save-As Export (`.webm` instant copy; `.mp4` and trimmed exports via `ffmpeg` when installed)
 *  - Global shortcut (`CommandOrControl+Shift+2`) to start/stop recording from anywhere
 *  - Live floating webcam bubble while recording (`ClipCameraBubble`, excluded from capture)
 */
import { execFile } from "node:child_process";
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BrowserWindow, desktopCapturer, dialog, globalShortcut, screen, shell } from "electron";
import { MAX_CLIP_UPLOAD_BYTES } from "@helm/protocol";
import type { DesktopClipHudState, DesktopClipsApi, DesktopClipSource, DesktopClipSpool } from "../src/lib/desktop-bridge";
import { EVENTS } from "./channels";
import { diag, urlSummary } from "./diagnostics";
import { postMultipart, type UploadPart } from "./multipart-upload";
import { ClipCameraBubble, type CameraBubbleShowInput, type CameraBubbleShowResult } from "./clip-camera-bubble";

const MAX_SAVED_SPOOLS = 30;
const DEFAULT_CLIP_SHORTCUT = "CommandOrControl+Shift+2";

const inMb = (bytes: number): string => `${Math.ceil(bytes / (1024 * 1024))} MB`;

/** Turn a finished `audio.pcm` (16-bit mono) into `audio.wav`, a piece at a time: an hour of it is over 100 MB. */
function writeWavFromPcm(pcmPath: string, wavPath: string, sampleRate = 16000): void {
  const dataSize = statSync(pcmPath).size;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataSize, 40);

  const tmp = `${wavPath}.tmp`;
  writeFileSync(tmp, header);
  const pcm = openSync(pcmPath, "r");
  try {
    const piece = Buffer.alloc(1024 * 1024);
    for (let read; (read = readSync(pcm, piece)) > 0;) appendFileSync(tmp, piece.subarray(0, read));
  } finally {
    closeSync(pcm);
  }
  renameSync(tmp, wavPath);
}

/** Why a pod refused an upload, in words the user can act on. */
function podUploadError(status: number, body: string, bytes: number): string {
  try {
    const { error } = JSON.parse(body) as { error?: unknown };
    if (typeof error === "string" && error) return `Pod upload failed (${status}): ${error}`;
  } catch { /* not from the clip route */ }
  // Pods from before streamed uploads refuse everything over 128 MB, without saying why.
  if (status === 413) return `Pod upload failed (413): this clip is ${inMb(bytes)}, and pods on older versions of Helm stop at 128 MB. Update the pod, then retry.`;
  return `Pod upload failed (${status})${body ? `: ${body.slice(0, 300)}` : ""}`;
}

function runFfmpeg(args: string[]): Promise<{ ok: boolean; stderr: string }> {
  return new Promise((resolve) => {
    execFile("ffmpeg", args, { timeout: 10 * 60 * 1000 }, (error, _stdout, stderr) => {
      resolve({ ok: !error, stderr: String(stderr ?? "").trim() });
    });
  });
}

function probeFfmpeg(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("ffmpeg", ["-version"], { timeout: 2500 }, (error) => resolve(!error));
  });
}

const CLIP_HUD_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; }
  html, body { width: 100%; height: 100%; background: transparent; overflow: hidden; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif; }
  body { display: flex; align-items: center; justify-content: center; }
  #pill {
    display: inline-flex; align-items: center; gap: 8px;
    height: 44px; padding: 0 12px 0 14px; border-radius: 999px;
    background: rgba(15, 17, 23, 0.95);
    border: 1px solid rgba(255, 255, 255, 0.16);
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5), 0 1px 0 rgba(255, 255, 255, 0.08) inset;
    color: #f4f5f7; font-size: 12px; font-weight: 500;
    -webkit-app-region: drag;
  }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: #ef4444; flex-shrink: 0; animation: pulse 1.2s ease-in-out infinite; }
  .dot.paused { background: #f59e0b; animation: none; }
  .dot.countdown { background: #60a5fa; animation: none; }
  @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
  .timer { font-variant-numeric: tabular-nums; font-size: 13px; font-weight: 600; min-width: 42px; color: #f9fafb; }
  .meter { width: 28px; height: 6px; border-radius: 999px; background: rgba(255,255,255,0.12); overflow: hidden; }
  .meter-fill { height: 100%; width: 12%; background: #22c55e; border-radius: 999px; transition: width 70ms ease-out; }
  .sep { width: 1px; height: 18px; background: rgba(255,255,255,0.14); margin: 0 2px; }
  button {
    -webkit-app-region: no-drag;
    border: 0; background: rgba(255,255,255,0.08); color: #f3f4f6;
    height: 28px; padding: 0 10px; border-radius: 999px;
    font-size: 11px; font-weight: 600; cursor: pointer; display: inline-flex; align-items: center; gap: 4px;
  }
  button:hover { background: rgba(255,255,255,0.18); }
  #btn-stop { background: #ef4444; color: #fff; }
  #btn-stop:hover { background: #dc2626; }
  #btn-cancel { color: #fca5a5; }
</style>
</head>
<body>
  <div id="pill">
    <span id="dot" class="dot"></span>
    <span id="timer" class="timer">0:00</span>
    <span class="meter"><span id="meter-fill" class="meter-fill"></span></span>
    <span class="sep"></span>
    <button id="btn-pause" type="button" title="Pause / Resume">Pause</button>
    <button id="btn-restart" type="button" title="Restart">Restart</button>
    <button id="btn-stop" type="button" title="Finish & save">Stop</button>
    <button id="btn-cancel" type="button" title="Discard">✕</button>
  </div>
  <script>
    const dot = document.getElementById("dot");
    const timer = document.getElementById("timer");
    const fill = document.getElementById("meter-fill");
    const btnPause = document.getElementById("btn-pause");
    function fmt(ms) {
      const s = Math.max(0, Math.floor((ms || 0) / 1000));
      const m = Math.floor(s / 60);
      return m + ":" + String(s % 60).padStart(2, "0");
    }
    function send(action) {
      document.title = "HELM_CLIP_CMD:" + action + ":" + Date.now();
    }
    btnPause.addEventListener("click", () => send("toggle-pause"));
    document.getElementById("btn-restart").addEventListener("click", () => send("restart"));
    document.getElementById("btn-stop").addEventListener("click", () => send("stop"));
    document.getElementById("btn-cancel").addEventListener("click", () => send("cancel"));
    window.__helmClipHudUpdate = function(state) {
      const phase = state.phase || "idle";
      if (phase === "countdown") {
        dot.className = "dot countdown";
        timer.textContent = String(state.countdown || 3) + "…";
        fill.style.width = "0%";
        btnPause.style.display = "none";
        return;
      }
      btnPause.style.display = "inline-flex";
      dot.className = phase === "paused" ? "dot paused" : "dot";
      btnPause.textContent = phase === "paused" ? "Resume" : "Pause";
      timer.textContent = fmt(state.durationMs);
      const pct = Math.max(6, Math.min(100, Math.round((state.level || 0) * 100)));
      fill.style.width = pct + "%";
    };
  </script>
</body>
</html>`;

export class ClipsManager {
  readonly spoolsDir: string;
  private hudWin?: BrowserWindow;
  private hudIdleTimer?: ReturnType<typeof setTimeout>;
  private hudReady = false;
  private pendingHud?: DesktopClipHudState;
  private shortcutRegistered = false;
  private disposed = false;
  private throttlingDisabled = false;
  readonly cameraBubble: ClipCameraBubble;

  constructor(
    userDataDir: string,
    private readonly getMainWindow: () => BrowserWindow | undefined,
    private readonly opts: { appRoot?: string; getClipsWindow?: () => BrowserWindow | undefined; focusClipsWindow?: () => BrowserWindow | undefined; /** Off: no recording, only what is on disk. */ records?: boolean } = {},
  ) {
    this.spoolsDir = join(userDataDir, "clips", "spools");
    mkdirSync(this.spoolsDir, { recursive: true });
    if (opts.records !== false) this.registerDefaultShortcut();
    this.cameraBubble = new ClipCameraBubble({
      createWindow: () => new BrowserWindow({
        width: 160,
        height: 160,
        show: false,
        frame: false,
        transparent: true,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        focusable: false,
        hasShadow: false,
        backgroundColor: "#00000000",
        ...(process.platform === "darwin" ? { type: "panel" as const } : process.platform === "linux" ? { type: "toolbar" as const } : {}),
        webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
      }),
      screen,
      getMainWindow: () => this.opts.getClipsWindow?.() ?? this.getMainWindow(),
      platform: process.platform,
      appRoot: this.opts.appRoot,
    });
    // A crashed shell renderer can't finish the session; don't leave its face bubble floating.
    const main = this.getMainWindow();
    main?.webContents.on("render-process-gone", () => {
      this.cameraBubble.hide();
      this.setRecordingThrottling(false);
    });
  }

  /* ------------------------ live webcam bubble ------------------------- */

  showCameraBubble(input: CameraBubbleShowInput): CameraBubbleShowResult {
    if (this.disposed) return { ok: false, contentProtected: false, visible: false };
    this.setRecordingThrottling(true);
    try {
      const result = this.cameraBubble.show(input);
      diag[result.ok ? "info" : "warn"]("clips", "camera bubble shown", { ok: result.ok, visible: result.visible, contentProtected: result.contentProtected });
      return result;
    } catch (error) {
      diag.error("clips", "camera bubble failed to show", { error });
      throw error;
    }
  }

  pushCameraBubbleFrame(frame: unknown): void {
    if (!this.disposed) this.cameraBubble.pushFrame(frame);
  }

  hideCameraBubble(): void {
    diag.info("clips", "camera bubble hidden");
    this.cameraBubble.hide();
  }

  /**
   * While a Clip records, the shell renderer drives the canvas composite, MediaRecorder chunks, and
   * bubble frames from timers; keep them at full rate even when Helm is minimized or occluded.
   */
  private setRecordingThrottling(recording: boolean): void {
    if (recording === this.throttlingDisabled) return;
    const win = this.getMainWindow();
    if (!win || win.isDestroyed()) return;
    try {
      win.webContents.setBackgroundThrottling(!recording);
      this.throttlingDisabled = recording;
    } catch { /* ignore */ }
  }

  private registerDefaultShortcut(): void {
    try {
      const ok = globalShortcut.register(DEFAULT_CLIP_SHORTCUT, () => {
        const win = this.opts.focusClipsWindow?.() ?? this.opts.getClipsWindow?.() ?? this.getMainWindow();
        if (win && !win.isDestroyed()) {
          win.webContents.send(EVENTS.clipHudCommand, { action: "shortcut-toggle" });
        }
      });
      this.shortcutRegistered = ok;
      if (!ok) diag.warn("clips", "clip shortcut already claimed", { shortcut: DEFAULT_CLIP_SHORTCUT });
    } catch (error) {
      this.shortcutRegistered = false;
      diag.warn("clips", "clip shortcut registration failed", { shortcut: DEFAULT_CLIP_SHORTCUT, error });
    }
  }

  /* --------------------------- source discovery --------------------------- */

  async listSources(): Promise<{ sources: DesktopClipSource[]; ffmpegAvailable: boolean }> {
    const [rawSources, ffmpegAvailable] = await Promise.all([
      desktopCapturer.getSources({
        types: ["screen", "window"],
        thumbnailSize: { width: 320, height: 180 },
        fetchWindowIcons: false,
      }),
      probeFfmpeg(),
    ]);
    const sources: DesktopClipSource[] = rawSources
      .filter((s) => s.name && !s.name.startsWith("HELM_CLIP_CMD:"))
      .map((s) => ({
        id: s.id,
        name: s.name,
        kind: s.id.startsWith("screen:") ? "screen" : "window",
        thumbnailDataUrl: s.thumbnail.isEmpty() ? "" : s.thumbnail.toDataURL(),
        displayId: s.display_id || undefined,
      }));
    return { sources, ffmpegAvailable };
  }

  /* -------------------------- crash-safe spooling ------------------------- */

  private spoolDir(id: string): string {
    const safe = id.replace(/[^a-zA-Z0-9_-]/g, "");
    if (!safe) throw new Error("Invalid clip spool ID");
    return join(this.spoolsDir, safe);
  }

  private metaPath(id: string): string {
    return join(this.spoolDir(id), "meta.json");
  }

  private writeSpoolMeta(meta: DesktopClipSpool): void {
    const dir = this.spoolDir(meta.id);
    mkdirSync(dir, { recursive: true });
    const target = this.metaPath(meta.id);
    const tmp = `${target}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(meta, null, 2), "utf8");
    renameSync(tmp, target);
  }

  private readSpoolMeta(id: string): DesktopClipSpool | undefined {
    try {
      const file = this.metaPath(id);
      if (!existsSync(file)) return undefined;
      return JSON.parse(readFileSync(file, "utf8")) as DesktopClipSpool;
    } catch {
      return undefined;
    }
  }

  startSpool(input: { id: string; title: string; mimeType: string; sourceName?: string; hasCamera?: boolean; hasAudio?: boolean }): DesktopClipSpool {
    const dir = this.spoolDir(input.id);
    mkdirSync(dir, { recursive: true });
    const videoPath = join(dir, "raw.webm");
    writeFileSync(videoPath, Buffer.alloc(0));
    if (input.hasAudio) {
      writeFileSync(join(dir, "audio.pcm"), Buffer.alloc(0));
    }
    const meta: DesktopClipSpool = {
      id: input.id,
      title: input.title || "Untitled Clip",
      createdAt: new Date().toISOString(),
      durationMs: 0,
      mimeType: input.mimeType || "video/webm",
      bytes: 0,
      status: "recording",
      sourceName: input.sourceName,
      hasCamera: Boolean(input.hasCamera),
      hasAudio: Boolean(input.hasAudio),
      hasThumbnail: false,
      videoPath,
    };
    this.writeSpoolMeta(meta);
    diag.info("clips", "recording started", { spoolId: input.id, mimeType: meta.mimeType, hasCamera: meta.hasCamera, hasAudio: meta.hasAudio });
    return meta;
  }

  appendChunk(input: { id: string; videoBase64?: string; audioPcmBase64?: string; durationMs?: number }): { bytes: number } {
    const meta = this.readSpoolMeta(input.id);
    if (!meta) throw new Error(`Clip spool not found: ${input.id}`);
    const dir = this.spoolDir(input.id);
    if (input.videoBase64) {
      const buf = Buffer.from(input.videoBase64, "base64");
      appendFileSync(join(dir, "raw.webm"), buf);
      meta.bytes += buf.byteLength;
    }
    if (input.audioPcmBase64) {
      const pcm = Buffer.from(input.audioPcmBase64, "base64");
      appendFileSync(join(dir, "audio.pcm"), pcm);
      meta.hasAudio = true;
    }
    if (input.durationMs !== undefined) {
      meta.durationMs = Math.max(meta.durationMs, Math.round(input.durationMs));
    }
    this.writeSpoolMeta(meta);
    return { bytes: meta.bytes };
  }

  saveThumbnail(input: { id: string; pngBase64: string }): { ok: true } {
    const meta = this.readSpoolMeta(input.id);
    if (!meta) throw new Error(`Clip spool not found: ${input.id}`);
    const dir = this.spoolDir(input.id);
    writeFileSync(join(dir, "thumb.png"), Buffer.from(input.pngBase64, "base64"));
    meta.hasThumbnail = true;
    this.writeSpoolMeta(meta);
    return { ok: true };
  }

  finishSpool(input: { id: string; durationMs: number; width?: number; height?: number }): DesktopClipSpool {
    const meta = this.readSpoolMeta(input.id);
    if (!meta) throw new Error(`Clip spool not found: ${input.id}`);
    const dir = this.spoolDir(input.id);
    const pcmPath = join(dir, "audio.pcm");
    if (existsSync(pcmPath)) {
      if (statSync(pcmPath).size > 0) {
        writeWavFromPcm(pcmPath, join(dir, "audio.wav"));
        meta.hasAudio = true;
      }
      try { rmSync(pcmPath, { force: true }); } catch { /* ignore */ }
    }
    const videoPath = join(dir, "raw.webm");
    meta.bytes = existsSync(videoPath) ? statSync(videoPath).size : meta.bytes;
    meta.durationMs = Math.max(0, Math.round(input.durationMs));
    meta.width = input.width;
    meta.height = input.height;
    meta.status = "saved";
    this.writeSpoolMeta(meta);
    diag.info("clips", "recording stopped", {
      spoolId: input.id, durationMs: meta.durationMs, videoBytes: meta.bytes, width: meta.width, height: meta.height, hasAudio: meta.hasAudio, hasCamera: meta.hasCamera,
    });
    this.pruneOldSpools();
    return meta;
  }

  markSpool(input: { id: string; status: DesktopClipSpool["status"]; clipId?: string; error?: string }): DesktopClipSpool | undefined {
    const meta = this.readSpoolMeta(input.id);
    if (!meta) return undefined;
    meta.status = input.status;
    if (input.clipId) meta.clipId = input.clipId;
    if (input.error !== undefined) meta.error = input.error;
    this.writeSpoolMeta(meta);
    diag[input.error ? "warn" : "info"]("clips", "clip status", { spoolId: input.id, status: input.status, ...(input.error && { error: input.error }) });
    return meta;
  }

  listSpools(): DesktopClipSpool[] {
    if (!existsSync(this.spoolsDir)) return [];
    const list: DesktopClipSpool[] = [];
    for (const entry of readdirSync(this.spoolsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const meta = this.readSpoolMeta(entry.name);
      if (!meta) continue;
      const videoPath = join(this.spoolsDir, entry.name, "raw.webm");
      if (!existsSync(videoPath) || statSync(videoPath).size === 0) continue;
      list.push(meta);
    }
    return list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Upload a finished local spool directly from disk to the connected Helm pod (`POST /api/clips/upload`) without inflating renderer RAM. */
  async uploadSpoolToPod(input: { id: string; origin: string; token?: string; title?: string }): Promise<{ clip: unknown }> {
    const meta = this.readSpoolMeta(input.id);
    if (!meta) throw new Error(`Clip spool not found: ${input.id}`);
    const dir = this.spoolDir(input.id);
    const videoPath = join(dir, "raw.webm");
    if (!existsSync(videoPath) || statSync(videoPath).size === 0) {
      throw new Error("Recorded video file is empty");
    }

    // If the app crashed before `finishSpool` converted audio.pcm -> audio.wav, finalize it right now!
    const pcmPath = join(dir, "audio.pcm");
    const wavPath = join(dir, "audio.wav");
    if (existsSync(pcmPath) && !existsSync(wavPath)) {
      if (statSync(pcmPath).size > 0) writeWavFromPcm(pcmPath, wavPath);
    }

    const file = (name: string, filename: string, type: string, path: string, emptyBytes = 0): UploadPart[] => {
      const size = existsSync(path) ? statSync(path).size : 0;
      return size > emptyBytes ? [{ name, filename, type, path, size }] : [];
    };
    const files = [
      ...file("video", "video.webm", meta.mimeType, videoPath),
      ...file("audio", "audio.wav", "audio/wav", wavPath, 44),
      ...file("thumb", "thumb.png", "image/png", join(dir, "thumb.png")),
    ];
    const uploadBytes = files.reduce((sum, part) => sum + ("size" in part ? part.size : 0), 0);
    if (uploadBytes > MAX_CLIP_UPLOAD_BYTES) {
      throw new Error(`This clip is too large for a pod (${inMb(uploadBytes)}, the most is ${inMb(MAX_CLIP_UPLOAD_BYTES)}). It is still saved on this computer.`);
    }
    const details = JSON.stringify({
      title: input.title || meta.title,
      durationMs: meta.durationMs,
      width: meta.width,
      height: meta.height,
      mimeType: meta.mimeType,
      hasCamera: meta.hasCamera,
      sourceName: meta.sourceName,
    });

    const uploadUrl = `${input.origin.replace(/\/+$/, "")}/api/clips/upload`;
    const headers: Record<string, string> = {};
    if (input.token) headers.authorization = `Bearer ${input.token}`;
    const startedAt = Date.now();
    let res: Awaited<ReturnType<typeof postMultipart>>;
    try {
      res = await postMultipart(uploadUrl, headers, [{ name: "meta", text: details }, ...files]);
    } catch (error) {
      diag.error("clips", "pod upload failed", { spoolId: input.id, pod: urlSummary(input.origin), error });
      throw error;
    }
    if (res.status < 200 || res.status >= 300) {
      const text = res.body;
      diag.error("clips", "pod upload failed", { spoolId: input.id, pod: urlSummary(input.origin), status: res.status, error: text.slice(0, 300) });
      throw new Error(podUploadError(res.status, text, uploadBytes));
    }
    const data = JSON.parse(res.body) as { clip: { id?: string } };
    diag.info("clips", "pod upload succeeded", { spoolId: input.id, pod: urlSummary(input.origin), clipId: data.clip?.id, latencyMs: Date.now() - startedAt, videoBytes: meta.bytes });
    this.markSpool({ id: input.id, status: "uploaded", clipId: data.clip?.id });
    return data;
  }

  deleteSpool(id: string): boolean {
    const dir = this.spoolDir(id);
    if (!existsSync(dir)) return false;
    rmSync(dir, { recursive: true, force: true });
    return true;
  }

  /**
   * Recordings that never reached helmd. There is no list of them any more, so they are sent by themselves and turn up
   * among the clips. The files stay here until enough newer ones have been sent.
   */
  async sendLeftovers(origin: string, token: string | undefined): Promise<number> {
    let sent = 0;
    for (const spool of this.listSpools().filter((item) => item.status !== "uploaded")) {
      try { await this.uploadSpoolToPod({ id: spool.id, origin, ...(token && { token }) }); sent++; } catch (error) { diag.warn("clips", "could not send a saved recording", { error }); }
    }
    return sent;
  }

  /** Export a recorded clip (from pod URL or local spool) as `.webm` or `.mp4` (with optional trim when ffmpeg is available). */
  async exportClip(input: Parameters<DesktopClipsApi["exportClip"]>[0]): ReturnType<DesktopClipsApi["exportClip"]> {
    const win = this.getMainWindow();
    const safeName = (input.title || "helm-clip").replace(/[^a-zA-Z0-9._ -]+/g, "_").trim() || "helm-clip";
    const wantMp4 = input.format === "mp4";
    const hasFfmpeg = await probeFfmpeg();
    if (wantMp4 && !hasFfmpeg) {
      throw new Error("MP4 export requires ffmpeg on PATH (install via `brew install ffmpeg` or export as WebM instead).");
    }
    const hasTrim = (input.trimStartMs ?? 0) > 0 || (input.trimEndMs !== undefined && input.trimEndMs > 0);
    if (hasTrim && !hasFfmpeg) {
      throw new Error("Exporting a trimmed clip requires ffmpeg on PATH (install via `brew install ffmpeg`, or reset the trim to export the full WebM).");
    }

    const options = {
      title: "Export Clip",
      defaultPath: `${safeName}.${input.format}`,
      filters: wantMp4
        ? [{ name: "MP4 Video", extensions: ["mp4"] }]
        : [{ name: "WebM Video", extensions: ["webm"] }],
    };
    const picked = await (win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options));
    if (picked.canceled || !picked.filePath) return { canceled: true };

    let sourcePath: string | undefined;
    let tempDownload: string | undefined;
    try {
      if (input.spoolId) {
        const candidate = join(this.spoolDir(input.spoolId), "raw.webm");
        if (existsSync(candidate)) sourcePath = candidate;
      }
      if (!sourcePath && input.videoUrl) {
        const headers: Record<string, string> = {};
        if (input.token) headers.authorization = `Bearer ${input.token}`;
        const res = await fetch(input.videoUrl, { headers });
        if (!res.ok) throw new Error(`Could not fetch clip video (${res.status})`);
        tempDownload = join(this.spoolsDir, `.export-${Date.now()}.webm`);
        writeFileSync(tempDownload, Buffer.from(await res.arrayBuffer()));
        sourcePath = tempDownload;
      }
      if (!sourcePath) throw new Error("No video source found for export.");

      if (!wantMp4 && !hasTrim) {
        copyFileSync(sourcePath, picked.filePath);
        shell.showItemInFolder(picked.filePath);
        return { savedPath: picked.filePath, usedFfmpeg: false };
      }

      const args: string[] = ["-y"];
      if ((input.trimStartMs ?? 0) > 0) args.push("-ss", String((input.trimStartMs ?? 0) / 1000));
      args.push("-i", sourcePath);
      if (input.trimEndMs !== undefined && input.trimEndMs > (input.trimStartMs ?? 0)) {
        args.push("-t", String((input.trimEndMs - (input.trimStartMs ?? 0)) / 1000));
      }
      if (wantMp4) {
        args.push("-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", picked.filePath);
      } else {
        args.push("-c", "copy", picked.filePath);
      }
      const res = await runFfmpeg(args);
      if (!res.ok) throw new Error(`ffmpeg export failed: ${res.stderr.slice(-300)}`);
      shell.showItemInFolder(picked.filePath);
      return { savedPath: picked.filePath, usedFfmpeg: true };
    } finally {
      if (tempDownload) try { rmSync(tempDownload, { force: true }); } catch { /* ignore */ }
    }
  }

  private pruneOldSpools(): void {
    const all = this.listSpools().filter((s) => s.status === "uploaded");
    for (const stale of all.slice(MAX_SAVED_SPOOLS)) {
      this.deleteSpool(stale.id);
    }
  }

  /* ----------------------- floating recording HUD ------------------------- */

  private ensureHudWindow(): BrowserWindow {
    if (this.hudWin && !this.hudWin.isDestroyed()) return this.hudWin;
    this.hudReady = false;
    const win = new BrowserWindow({
      width: 340,
      height: 60,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      focusable: true,
      hasShadow: false,
      ...(process.platform === "darwin" ? { type: "panel" as const } : {}),
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    // Keep the HUD controls out of recorded screen frames where supported by the OS.
    try { win.setContentProtection(true); } catch { /* unsupported */ }
    try {
      win.setAlwaysOnTop(true, "floating");
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    } catch { /* unsupported */ }

    win.on("page-title-updated", (_event, title) => {
      if (!title.startsWith("HELM_CLIP_CMD:")) return;
      const action = title.split(":")[1];
      const targetWin = this.opts.getClipsWindow?.() ?? this.getMainWindow();
      if (action && targetWin && !targetWin.isDestroyed()) {
        targetWin.webContents.send(EVENTS.clipHudCommand, { action });
      }
    });

    win.webContents.once("did-finish-load", () => {
      this.hudReady = true;
      if (this.pendingHud) this.pushHudState(this.pendingHud);
    });
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(CLIP_HUD_HTML)}`);
    this.hudWin = win;
    return win;
  }

  private positionHud(win: BrowserWindow): void {
    const cursor = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursor);
    const { x, y, width, height } = display.workArea;
    const [w = 340, h = 60] = win.getSize();
    win.setPosition(Math.round(x + (width - w) / 2), Math.round(y + height - h - 22), false);
  }

  private pushHudState(state: DesktopClipHudState): void {
    if (!this.hudWin || this.hudWin.isDestroyed() || !this.hudReady) return;
    void this.hudWin.webContents.executeJavaScript(`window.__helmClipHudUpdate && window.__helmClipHudUpdate(${JSON.stringify(state)})`).catch(() => {});
  }

  updateHud(state: DesktopClipHudState): void {
    if (this.disposed) return;
    if (state.phase === "idle") {
      this.pendingHud = undefined;
      if (this.hudWin && !this.hudWin.isDestroyed()) {
        this.hudWin.hide();
        if (this.hudIdleTimer) clearTimeout(this.hudIdleTimer);
        this.hudIdleTimer = setTimeout(() => {
          this.hudIdleTimer = undefined;
          if (this.disposed || this.pendingHud) return;
          const win = this.hudWin;
          this.hudWin = undefined;
          this.hudReady = false;
          if (win && !win.isDestroyed()) {
            try { win.destroy(); } catch { /* ignore */ }
          }
        }, 15_000);
        this.hudIdleTimer.unref?.();
      }
      // Session over (stop / cancel / error): the face bubble goes with the HUD.
      this.cameraBubble.hide();
      this.setRecordingThrottling(false);
      return;
    }
    if (this.hudIdleTimer) {
      clearTimeout(this.hudIdleTimer);
      this.hudIdleTimer = undefined;
    }
    this.setRecordingThrottling(true);
    const win = this.ensureHudWindow();
    this.pendingHud = state;
    if (!win.isVisible()) {
      this.positionHud(win);
      win.showInactive();
    }
    this.pushHudState(state);
  }

  dispose(): void {
    this.disposed = true;
    if (this.hudIdleTimer) {
      clearTimeout(this.hudIdleTimer);
      this.hudIdleTimer = undefined;
    }
    this.cameraBubble.dispose();
    this.setRecordingThrottling(false);
    if (this.shortcutRegistered) {
      try { globalShortcut.unregister(DEFAULT_CLIP_SHORTCUT); } catch { /* ignore */ }
      this.shortcutRegistered = false;
    }
    if (this.hudWin && !this.hudWin.isDestroyed()) {
      this.hudWin.destroy();
    }
    this.hudWin = undefined;
  }
}
