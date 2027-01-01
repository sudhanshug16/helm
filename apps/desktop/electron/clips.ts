/**
 * Crash-safe local Clip recorder support in Electron main process (Helm's local-first Loom):
 *  - Streams video chunks (`raw.webm`) + parallel 16kHz mono PCM (`audio.pcm` -> `audio.wav`) straight to disk
 *    so even an app crash mid-10-minute recording leaves a recoverable video on disk
 *  - Floating non-intrusive Recording Controls HUD pill (Pause / Resume / Restart / Stop / Cancel) with
 *    `type: "panel"` + `skipTransformProcessType: true` + `setContentProtection(true)`
 *  - Native Save-As Export (`.webm` instant copy; `.mp4` and trimmed exports via `ffmpeg` when installed)
 *  - Global shortcut (`CommandOrControl+Shift+2`): opens the recorder panel (`clip-panel.ts`), or stops the recording
 *  - Live floating webcam bubble while recording (`ClipCameraBubble`, excluded from capture)
 */
import { execFile } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { appendFileSync, closeSync, copyFileSync, createWriteStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BrowserWindow, app, dialog, globalShortcut, powerSaveBlocker, screen, shell } from "electron";
import { MAX_CLIP_UPLOAD_BYTES, ulid, type ClipRecord } from "@helm/protocol";
import type { DesktopClipHudState, DesktopClipsApi, DesktopClipSpool, DesktopClipSpoolStart } from "../src/lib/desktop-bridge";
import { EVENTS } from "./channels";
import { CLIP_HUD_HTML, CLIP_HUD_SIZE } from "./clip-hud-html";
import { diag, urlSummary } from "./diagnostics";
import { postMultipart, type UploadPart } from "./multipart-upload";
import { preventPanelActivation } from "./mac-panel";
import { sidecarPath } from "./sidecar";
import { ClipCameraBubble, type CameraBubbleShowInput, type CameraBubbleShowResult } from "./clip-camera-bubble";

const MAX_SAVED_SPOOLS = 30;
export const CLIP_SHORTCUT = "CommandOrControl+Shift+2";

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

/** An app opened from Finder doesn't have Homebrew on its PATH. */
const ffmpegEnv = () => ({ ...process.env, PATH: sidecarPath(process.env.PATH, process.env.HOME) });

function runFfmpeg(ffmpeg: string, args: string[]): Promise<{ ok: boolean; stderr: string }> {
  return new Promise((resolve) => {
    execFile(ffmpeg, args, { timeout: 60 * 60 * 1000, env: ffmpegEnv(), maxBuffer: 64 * 1024 * 1024 }, (error, _stdout, stderr) => {
      resolve({ ok: !error, stderr: String(stderr ?? "").trim() });
    });
  });
}

function probeFfmpeg(ffmpeg: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(ffmpeg, ["-version"], { timeout: 2500, env: ffmpegEnv() }, (error) => resolve(!error));
  });
}

/** A clip's title as a file name: only what a file system refuses is changed. */
export const fileName = (title: string): string => title.replace(/:/g, ".").replace(/[\\/*?"<>|\u0000-\u001f]+/g, "-").replace(/^[.\s]+/, "").trim().slice(0, 120) || "Clip";

/** How an export is put on disk. A trimmed WebM is encoded again: a plain copy can only begin at a key frame, seconds off. */
export function exportArgs(source: string, target: string, format: "webm" | "mp4", trimStartMs = 0, trimEndMs?: number): string[] {
  const args = ["-y", "-nostdin", "-loglevel", "error"];
  if (trimStartMs > 0) args.push("-ss", String(trimStartMs / 1000));
  args.push("-i", source);
  if (trimEndMs !== undefined && trimEndMs > trimStartMs) args.push("-t", String((trimEndMs - trimStartMs) / 1000));
  // H.264 takes even sizes only, and a window can have any.
  if (format === "mp4") args.push("-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart");
  else args.push("-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "5", "-crf", "10", "-b:v", "6M", "-c:a", "libopus");
  return [...args, target];
}

export interface ClipsManagerOptions {
  /** The app's hidden page, which records. */
  page: () => BrowserWindow | undefined;
  /** This computer's helmd. */
  origin: string;
  token: () => string | undefined;
  /** The hotkey while nothing is recorded. */
  openPanel: () => void;
  /** Something the menu bar item shows has changed. */
  onChange?: () => void;
  notice?: (text: string) => void;
  appRoot?: string;
  /** Another command, for tests. */
  ffmpeg?: string;
}

export class ClipsManager {
  readonly spoolsDir: string;
  private hudWin?: BrowserWindow;
  private hudIdleTimer?: ReturnType<typeof setTimeout>;
  private hudReady = false;
  private pendingHud?: DesktopClipHudState;
  private shortcutRegistered = false;
  private disposed = false;
  private exporting = false;
  private saving = false;
  private readonly uploads = new Map<string, Promise<{ clip: unknown }>>();
  private awake?: number;
  readonly cameraBubble: ClipCameraBubble;

  constructor(userDataDir: string, private readonly opts: ClipsManagerOptions) {
    this.spoolsDir = join(userDataDir, "clips", "spools");
    mkdirSync(this.spoolsDir, { recursive: true });
    this.registerShortcut();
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
      platform: process.platform,
      appRoot: this.opts.appRoot,
    });
  }

  private get ffmpeg(): string { return this.opts.ffmpeg ?? "ffmpeg"; }

  /** What the controls show: nothing while idle. */
  get recording(): DesktopClipHudState | undefined { return this.pendingHud; }

  /** From the press on Record until the clip is saved. */
  get busy(): boolean { return !!this.pendingHud || this.saving; }

  /** A press outside the page that records: its controls, the menu bar item, the hotkey. */
  command(action: "toggle-pause" | "stop" | "cancel" | "restart"): void {
    const page = this.opts.page();
    if (page && !page.isDestroyed()) page.webContents.send(EVENTS.clipHudCommand, { action });
  }

  /** Recordings that are not in Clips yet. */
  get unsent(): number { return this.busy ? 0 : this.listSpools().filter((spool) => spool.status !== "uploaded").length; }

  /* ------------------------ live webcam bubble ------------------------- */

  showCameraBubble(input: CameraBubbleShowInput): CameraBubbleShowResult {
    if (this.disposed) return { ok: false, contentProtected: false, visible: false };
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

  private registerShortcut(): void {
    try {
      this.shortcutRegistered = globalShortcut.register(CLIP_SHORTCUT, () => { if (this.pendingHud) this.command("stop"); else this.opts.openPanel(); });
      if (!this.shortcutRegistered) diag.warn("clips", "clip shortcut already claimed", { shortcut: CLIP_SHORTCUT });
    } catch (error) {
      diag.warn("clips", "clip shortcut registration failed", { shortcut: CLIP_SHORTCUT, error });
    }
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

  /** The small Mac app (apps/mac) has the same folder and records MP4. What it could not send is sent from here, too. */
  private videoOf(meta: Pick<DesktopClipSpool, "id" | "mimeType">): string {
    return join(this.spoolDir(meta.id), /^video\/mp4\b/.test(meta.mimeType) && existsSync(join(this.spoolDir(meta.id), "raw.mp4")) ? "raw.mp4" : "raw.webm");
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

  startSpool(input: DesktopClipSpoolStart): DesktopClipSpool {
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
      // Made here and not by helmd, so that sending it twice makes one clip.
      clipId: `clp_${ulid()}`,
      autoTranscribe: !!input.autoTranscribe,
      uploadToHub: !!input.uploadToHub,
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

  markSpool(input: Parameters<DesktopClipsApi["markSpool"]>[0]): DesktopClipSpool | undefined {
    const meta = this.readSpoolMeta(input.id);
    if (!meta) return undefined;
    if (input.status) meta.status = input.status;
    if (input.autoTranscribe === false) meta.autoTranscribe = false;
    if (input.uploadToHub === false) meta.uploadToHub = false;
    if (input.error !== undefined) meta.error = input.error;
    this.writeSpoolMeta(meta);
    this.opts.onChange?.();
    diag[input.error ? "warn" : "info"]("clips", "clip status", { spoolId: input.id, status: meta.status, ...(input.error && { error: input.error }) });
    return meta;
  }

  listSpools(): DesktopClipSpool[] {
    if (!existsSync(this.spoolsDir)) return [];
    const list: DesktopClipSpool[] = [];
    for (const entry of readdirSync(this.spoolsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const meta = this.readSpoolMeta(entry.name);
      // Discarded in the small app, which hadn't deleted it yet.
      if (!meta || (meta.status as string) === "discarded") continue;
      const videoPath = this.videoOf({ id: entry.name, mimeType: meta.mimeType });
      if (!existsSync(videoPath) || statSync(videoPath).size === 0) continue;
      list.push(meta);
    }
    return list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Upload a finished local spool directly from disk to this computer's helmd (`POST /api/clips/upload`) without inflating renderer RAM. */
  uploadSpool(id: string): Promise<{ clip: unknown }> {
    // The page that asked may have crashed and ask again: one upload at a time.
    const running = this.uploads.get(id);
    if (running) return running;
    const upload = this.sendSpool(id).finally(() => this.uploads.delete(id));
    this.uploads.set(id, upload);
    return upload;
  }

  private async sendSpool(id: string): Promise<{ clip: unknown }> {
    const origin = this.opts.origin, token = this.opts.token();
    const meta = this.readSpoolMeta(id);
    if (!meta) throw new Error(`Clip spool not found: ${id}`);
    const dir = this.spoolDir(id);
    const videoPath = this.videoOf(meta);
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
      ...file("video", videoPath.endsWith(".mp4") ? "video.mp4" : "video.webm", meta.mimeType, videoPath),
      ...file("audio", "audio.wav", "audio/wav", wavPath, 44),
      ...file("thumb", "thumb.png", "image/png", join(dir, "thumb.png")),
    ];
    const uploadBytes = files.reduce((sum, part) => sum + ("size" in part ? part.size : 0), 0);
    if (uploadBytes > MAX_CLIP_UPLOAD_BYTES) {
      throw new Error(`This clip is too large for a pod (${inMb(uploadBytes)}, the most is ${inMb(MAX_CLIP_UPLOAD_BYTES)}). It is still saved on this computer.`);
    }
    if (!meta.clipId) { meta.clipId = `clp_${ulid()}`; this.writeSpoolMeta(meta); }
    const details = JSON.stringify({
      id: meta.clipId,
      title: meta.title,
      durationMs: meta.durationMs,
      width: meta.width,
      height: meta.height,
      mimeType: meta.mimeType,
      hasCamera: meta.hasCamera,
      sourceName: meta.sourceName,
    });

    const uploadUrl = `${origin}/api/clips/upload`;
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    const startedAt = Date.now();
    let res: Awaited<ReturnType<typeof postMultipart>>;
    try {
      res = await postMultipart(uploadUrl, headers, [{ name: "meta", text: details }, ...files]);
    } catch (error) {
      diag.error("clips", "pod upload failed", { spoolId: id, pod: urlSummary(origin), error });
      throw error;
    }
    if (res.status < 200 || res.status >= 300) {
      const text = res.body;
      diag.error("clips", "pod upload failed", { spoolId: id, pod: urlSummary(origin), status: res.status, error: text.slice(0, 300) });
      throw new Error(podUploadError(res.status, text, uploadBytes));
    }
    const data = JSON.parse(res.body) as { clip: { id?: string } };
    diag.info("clips", "pod upload succeeded", { spoolId: id, pod: urlSummary(origin), clipId: data.clip?.id, latencyMs: Date.now() - startedAt, videoBytes: meta.bytes });
    this.markSpool({ id, status: "uploaded" });
    return data;
  }

  deleteSpool(id: string): boolean {
    const dir = this.spoolDir(id);
    if (!existsSync(dir)) return false;
    rmSync(dir, { recursive: true, force: true });
    return true;
  }

  /** One of helmd's clips, asked by id: what a page says about it is not trusted. */
  private async clip(id: string): Promise<{ clip: ClipRecord; headers: Record<string, string> }> {
    const token = this.opts.token();
    const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
    const res = await fetch(`${this.opts.origin}/api/rpc`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000), headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ id: "clip", method: "clips.get", params: { id } }),
    });
    const answer = await res.json() as { result?: { clip?: ClipRecord } };
    if (!answer.result?.clip) throw new Error("That clip is no longer there.");
    return { clip: answer.result.clip, headers };
  }

  /**
   * Export a clip as `.webm` or `.mp4`, with the trim the page shows. Returns once it can be done: the person picks the
   * file in the app's own dialog, which can take longer than a page waits.
   */
  async exportClip(input: { id: string; format: "webm" | "mp4"; trimStartMs?: number; trimEndMs?: number }): Promise<{ ok: true }> {
    if (this.exporting) throw new Error("Helm is still saving another file.");
    this.exporting = true;
    try {
      const encode = input.format === "mp4" || (input.trimStartMs ?? 0) > 0 || input.trimEndMs !== undefined;
      if (encode && !(await probeFfmpeg(this.ffmpeg))) {
        throw new Error(process.platform === "darwin" ? "This needs ffmpeg: brew install ffmpeg. The whole WebM works without it." : "This needs ffmpeg. The whole WebM works without it.");
      }
      const { clip, headers } = await this.clip(input.id);
      void this.saveExport(input, clip, headers, encode)
        .catch((error: unknown) => { diag.error("clips", "export failed", { error }); this.opts.notice?.(`Could not save the video: ${error instanceof Error ? error.message : String(error)}`); })
        .finally(() => { this.exporting = false; });
      return { ok: true };
    } catch (error) {
      this.exporting = false;
      throw error;
    }
  }

  private async saveExport(input: { id: string; format: "webm" | "mp4"; trimStartMs?: number; trimEndMs?: number }, clip: ClipRecord, headers: Record<string, string>, encode: boolean): Promise<void> {
    const name = fileName(clip.title);
    // The app has no window to put the dialog on, so it would open behind Ardia.
    app.focus({ steal: true });
    const picked = await dialog.showSaveDialog({
      title: "Save Clip", defaultPath: `${name}.${input.format}`,
      filters: [input.format === "mp4" ? { name: "MP4 Video", extensions: ["mp4"] } : { name: "WebM Video", extensions: ["webm"] }],
    });
    if (picked.canceled || !picked.filePath) return;
    const download = join(this.spoolsDir, `.export-${Date.now()}.webm`);
    try {
      const res = await fetch(`${this.opts.origin}/clips/${input.id}/video`, { headers, redirect: "error" });
      if (!res.ok || !res.body) throw new Error(`the clip could not be read (${res.status})`);
      await pipeline(Readable.fromWeb(res.body as never), createWriteStream(download));
      if (encode) {
        const done = await runFfmpeg(this.ffmpeg, exportArgs(download, picked.filePath, input.format, input.trimStartMs, input.trimEndMs));
        if (!done.ok) throw new Error(done.stderr.slice(-300) || "ffmpeg stopped");
      } else copyFileSync(download, picked.filePath);
      shell.showItemInFolder(picked.filePath);
    } finally {
      rmSync(download, { force: true });
    }
  }

  private pruneOldSpools(): void {
    const all = this.listSpools().filter((s) => s.status === "uploaded" && !s.autoTranscribe && !s.uploadToHub);
    for (const stale of all.slice(MAX_SAVED_SPOOLS)) {
      this.deleteSpool(stale.id);
    }
  }

  /* ----------------------- floating recording HUD ------------------------- */

  private ensureHudWindow(): BrowserWindow {
    if (this.hudWin && !this.hudWin.isDestroyed()) return this.hudWin;
    this.hudReady = false;
    const win = new BrowserWindow({
      ...CLIP_HUD_SIZE,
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
      // As the dictation pill: one press works while another app is in front, and that app keeps the keyboard.
      focusable: process.platform !== "darwin",
      acceptFirstMouse: true,
      hasShadow: false,
      ...(process.platform === "darwin" ? { type: "panel" as const } : {}),
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    // Pressing Pause must not bring Helm forward over what is being recorded.
    if (process.platform === "darwin") preventPanelActivation(win, { appRoot: this.opts.appRoot });
    // Keep the HUD controls out of recorded screen frames where supported by the OS.
    try { win.setContentProtection(true); } catch { /* unsupported */ }
    try {
      win.setAlwaysOnTop(true, "floating");
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    } catch { /* unsupported */ }

    win.on("page-title-updated", (_event, title) => {
      if (!title.startsWith("HELM_CLIP_CMD:")) return;
      const action = title.split(":")[1];
      if (action === "toggle-pause" || action === "restart" || action === "stop" || action === "cancel") this.command(action);
    });

    // A pill that crashed would stay as an empty window. The next state, a moment later, makes a new one.
    win.webContents.on("render-process-gone", () => {
      diag.error("clips", "recording controls crashed");
      if (this.hudWin === win) { this.hudWin = undefined; this.hudReady = false; }
      setImmediate(() => { if (!win.isDestroyed()) win.destroy(); });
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
    const { width: w, height: h } = CLIP_HUD_SIZE;
    win.setPosition(Math.round(x + (width - w) / 2), Math.round(y + height - h - 22), false);
  }

  private pushHudState(state: DesktopClipHudState): void {
    if (!this.hudWin || this.hudWin.isDestroyed() || !this.hudReady) return;
    void this.hudWin.webContents.executeJavaScript(`window.__helmClipHudUpdate && window.__helmClipHudUpdate(${JSON.stringify(state)})`).catch(() => {});
  }

  updateHud(state: DesktopClipHudState): void {
    if (this.disposed) return;
    const changed = state.phase !== (this.pendingHud?.phase ?? "idle") || Math.floor((state.durationMs ?? 0) / 1000) !== Math.floor((this.pendingHud?.durationMs ?? 0) / 1000);
    const over = state.phase === "idle" || state.phase === "saving";
    if ((state.phase === "saving") !== this.saving) { this.saving = state.phase === "saving"; this.opts.onChange?.(); }
    this.pendingHud = over ? undefined : state;
    if (changed) this.opts.onChange?.();
    this.keepAwake(!over);
    if (over) {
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
      return;
    }
    if (this.hudIdleTimer) {
      clearTimeout(this.hudIdleTimer);
      this.hudIdleTimer = undefined;
    }
    const win = this.ensureHudWindow();
    if (!win.isVisible()) {
      this.positionHud(win);
      win.showInactive();
      // Some Linux window managers choose a place of their own for a window that was hidden.
      if (process.platform === "linux") this.positionHud(win);
    }
    this.pushHudState(state);
  }

  /** The display must not go dark while someone talks to the camera. */
  private keepAwake(on: boolean): void {
    if (on === (this.awake !== undefined)) return;
    if (on) this.awake = powerSaveBlocker.start("prevent-display-sleep");
    else { powerSaveBlocker.stop(this.awake!); this.awake = undefined; }
  }

  dispose(): void {
    this.disposed = true;
    this.keepAwake(false);
    if (this.hudIdleTimer) {
      clearTimeout(this.hudIdleTimer);
      this.hudIdleTimer = undefined;
    }
    this.cameraBubble.dispose();
    if (this.shortcutRegistered) {
      try { globalShortcut.unregister(CLIP_SHORTCUT); } catch { /* ignore */ }
      this.shortcutRegistered = false;
    }
    if (this.hudWin && !this.hudWin.isDestroyed()) {
      this.hudWin.destroy();
    }
    this.hudWin = undefined;
  }
}
