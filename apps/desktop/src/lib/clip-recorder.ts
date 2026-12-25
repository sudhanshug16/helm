/**
 * Renderer-side Clip Recorder (Helm's local-first Loom alternative):
 *  - Captures Screen / Window (Electron desktopCapturer source) + optional circular Webcam bubble
 *    composited onto a 30fps canvas, or Camera-only mode
 *  - Mixes Microphone + optional System Audio into the recorded video stream
 *  - Simultaneously taps 16kHz mono PCM audio alongside 2-second WebM video chunks streamed straight
 *    to disk via `window.helmDesktop.clips.appendChunk` (zero lost recordings on crash!)
 *  - Drives the floating always-on-top Recording Controls HUD (Pause / Resume / Restart / Stop / Cancel)
 *  - Uploads directly from disk to the connected Helm pod (`POST /api/clips/upload`) and triggers auto-transcription
 *  - Feeds a live floating webcam bubble (frames from the already-open camera, no second camera lock)
 *  - Then, by default when a Helm Hub is connected, publishes the saved clip to Hub for a shareable link
 */
import type { ClipRecord } from "@helm/protocol";
import { bubbleCircle, type CameraBubbleCorner } from "./clip-bubble-geometry";
import { publishClipToHub } from "./clip-hub";
import { getDesktopBridge, type DesktopCameraBubbleInput, type DesktopClipHudState, type DesktopClipSpool } from "./desktop-bridge";
import { tokenForPod } from "./pod-config";
import { useHelmStore } from "../store/useHelmStore";

export type ClipCaptureMode = "screen-cam" | "screen" | "camera";
export type { CameraBubbleCorner };

export interface ClipRecordOptions {
  mode: ClipCaptureMode;
  sourceId?: string;
  sourceName?: string;
  /** `display_id` of a whole-screen source, so the floating bubble lands on the recorded display. */
  sourceDisplayId?: string;
  sourceKind?: "screen" | "window";
  micDeviceId?: string;
  camDeviceId?: string;
  includeMic: boolean;
  includeSystemAudio: boolean;
  bubbleCorner: CameraBubbleCorner;
  countdownSec: number;
  autoTranscribe: boolean;
  /** After the pod upload, publish the clip to the connected Helm Hub (shareable link). */
  uploadToHub?: boolean;
  title?: string;
}

export interface ClipRecorderState {
  phase: "idle" | "countdown" | "recording" | "paused" | "finishing";
  countdown: number;
  durationMs: number;
  level: number;
  bytesSpool: number;
  /** Disk spool of the recording in progress (until its upload settles). */
  spoolId?: string;
  error?: string;
  options?: ClipRecordOptions;
}

/** Local spools left to recover: not uploaded yet, and not the recording still in progress. */
export function recoverableSpools(spools: readonly DesktopClipSpool[], activeSpoolId = state.spoolId): DesktopClipSpool[] {
  return spools.filter((s) => s.status !== "uploaded" && s.id !== activeSpoolId);
}

type Listener = (state: ClipRecorderState) => void;

const listeners = new Set<Listener>();
const IDLE = {
  phase: "idle",
  countdown: 0,
  durationMs: 0,
  level: 0,
  bytesSpool: 0,
  spoolId: undefined,
} satisfies ClipRecorderState;
let state: ClipRecorderState = IDLE;

function setState(patch: Partial<ClipRecorderState>): void {
  state = { ...state, ...patch };
  for (const fn of listeners) fn(state);
}

export function getClipRecorderState(): ClipRecorderState {
  return state;
}

export function subscribeClipRecorder(fn: Listener): () => void {
  listeners.add(fn);
  fn(state);
  return () => { listeners.delete(fn); };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function downsampleToInt16Pcm(input: Float32Array, inputRate: number, targetRate = 16000): Uint8Array {
  if (input.length === 0) return new Uint8Array(0);
  const ratio = inputRate / targetRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sum += input[j]!;
      count++;
    }
    const sample = Math.max(-1, Math.min(1, count > 0 ? sum / count : input[start]!));
    out[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return new Uint8Array(out.buffer);
}

function pickVideoMimeType(): string {
  const candidates = [
    "video/webm;codecs=vp9,opus",
    "video/webm;codecs=vp8,opus",
    "video/webm",
  ];
  for (const c of candidates) {
    if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(c)) return c;
  }
  return "video/webm";
}

/** Live preview frame size pushed to the floating bubble (square, ~10–20 KB JPEG). */
const BUBBLE_FRAME_PX = 240;
const BUBBLE_FRAME_INTERVAL_MS = Math.round(1000 / 15);

/** What the floating webcam bubble should show for these options; `undefined` when there is no camera. */
export function cameraBubbleRequest(options: Pick<ClipRecordOptions, "mode" | "bubbleCorner" | "sourceDisplayId" | "sourceKind">): DesktopCameraBubbleInput | undefined {
  if (options.mode !== "screen-cam" && options.mode !== "camera") return undefined;
  return {
    mode: options.mode,
    corner: options.bubbleCorner,
    ...(options.sourceDisplayId ? { displayId: options.sourceDisplayId } : {}),
    ...(options.sourceKind ? { sourceKind: options.sourceKind } : {}),
  };
}

interface BubbleFeed {
  stop(): void;
}

/**
 * Push small center-cropped JPEG frames of the recorder's own camera `<video>` to the floating
 * bubble window (~15 fps, back-pressured: a frame is skipped while the previous one is in flight).
 */
function startBubbleFeed(camVideo: HTMLVideoElement, request: DesktopCameraBubbleInput): BubbleFeed | undefined {
  const clips = getDesktopBridge()?.clips;
  if (!clips?.showCameraBubble || !clips.pushCameraBubbleFrame) return undefined;
  const push = clips.pushCameraBubbleFrame.bind(clips);
  const canvas = document.createElement("canvas");
  canvas.width = BUBBLE_FRAME_PX;
  canvas.height = BUBBLE_FRAME_PX;
  const ctx = canvas.getContext("2d");
  let stopped = false;
  let inFlight = false;
  void clips.showCameraBubble(request).catch(() => {});
  const timer = setInterval(() => {
    if (stopped || inFlight || !ctx || camVideo.readyState < 2) return;
    const vw = camVideo.videoWidth || BUBBLE_FRAME_PX;
    const vh = camVideo.videoHeight || BUBBLE_FRAME_PX;
    const side = Math.min(vw, vh);
    ctx.drawImage(camVideo, (vw - side) / 2, (vh - side) / 2, side, side, 0, 0, BUBBLE_FRAME_PX, BUBBLE_FRAME_PX);
    inFlight = true;
    canvas.toBlob((blob) => {
      if (!blob || stopped) {
        inFlight = false;
        return;
      }
      void blob.arrayBuffer()
        .then((buf) => { if (!stopped) push(new Uint8Array(buf)); })
        .catch(() => {})
        .finally(() => { inFlight = false; });
    }, "image/jpeg", 0.72);
  }, BUBBLE_FRAME_INTERVAL_MS);
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      try { clips.hideCameraBubble?.(); } catch { /* ignore */ }
    },
  };
}

/** The live camera stream of the current session (for the in-app preview), if any. */
let previewStream: MediaStream | undefined;
export function getClipPreviewStream(): MediaStream | undefined {
  return previewStream;
}

interface ActiveSession {
  spoolId: string;
  options: ClipRecordOptions;
  recorder: MediaRecorder;
  streams: MediaStream[];
  audioCtx?: AudioContext;
  analyser?: AnalyserNode;
  pcmProcessor?: ScriptProcessorNode;
  canvasTimer?: ReturnType<typeof setInterval>;
  hudTimer?: ReturnType<typeof setInterval>;
  pcmQueue: Uint8Array[];
  startedAt: number;
  accumulatedMs: number;
  width: number;
  height: number;
  pendingWrites: Promise<void>;
  discarded: boolean;
  restarting: boolean;
  thumbSaved: boolean;
  bubbleFeed?: BubbleFeed;
}

let active: ActiveSession | undefined;
/** A start that has no session yet (opening devices, counting down, creating the spool). */
interface PendingStart {
  cancelled: boolean;
  /** Ends a running countdown early. */
  endCountdown?: () => void;
}

let starting: PendingStart | undefined;

function syncHud(hud: DesktopClipHudState): void {
  try { getDesktopBridge()?.clips?.updateHud(hud); } catch { /* ignore */ }
}

function stopStreams(streams: MediaStream[]): void {
  for (const s of streams) {
    for (const t of s.getTracks()) {
      try { t.stop(); } catch { /* ignore */ }
    }
  }
}

function currentElapsedMs(sess: ActiveSession): number {
  if (state.phase === "paused") return sess.accumulatedMs;
  return sess.accumulatedMs + Math.max(0, Date.now() - sess.startedAt);
}

function flushPcmQueue(sess: ActiveSession): Uint8Array | undefined {
  if (sess.pcmQueue.length === 0) return undefined;
  let total = 0;
  for (const chunk of sess.pcmQueue) total += chunk.byteLength;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of sess.pcmQueue) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  sess.pcmQueue = [];
  return merged;
}

export async function startClipRecording(
  options: ClipRecordOptions,
  onClipReady?: (clip: ClipRecord) => void,
): Promise<void> {
  if (state.phase !== "idle" || starting) return;
  const bridge = getDesktopBridge()?.clips;
  if (!bridge) {
    setState({ error: "Screen recording is only available in Helm Desktop." });
    return;
  }

  setState({ error: undefined, options });
  const start: PendingStart = { cancelled: false };
  starting = start;
  try {
    await runClipRecording(start, options, bridge, onClipReady);
  } finally {
    starting = undefined;
  }
}

type ClipsBridge = NonNullable<NonNullable<ReturnType<typeof getDesktopBridge>>["clips"]>;

async function runClipRecording(start: PendingStart, options: ClipRecordOptions, bridge: ClipsBridge, onClipReady?: (clip: ClipRecord) => void): Promise<void> {
  const streams: MediaStream[] = [];
  let bubbleFeed: BubbleFeed | undefined;
  let canvasTimer: ReturnType<typeof setInterval> | undefined;
  let audioCtx: AudioContext | undefined;
  let spoolId: string | undefined;
  /** Undo everything opened before the session exists (cancelled countdown, device / setup errors). */
  const cleanupStart = () => {
    bubbleFeed?.stop();
    bubbleFeed = undefined;
    if (canvasTimer) clearInterval(canvasTimer);
    void audioCtx?.close().catch(() => {});
    stopStreams(streams);
    previewStream = undefined;
    active = undefined;
    if (spoolId) void bridge.deleteSpool(spoolId).catch(() => {});
    syncHud({ phase: "idle" });
  };
  /** Call after every await: the user may have cancelled while it was pending. */
  const throwIfCancelled = () => {
    if (start.cancelled) throw new Error("Clip recording cancelled");
  };
  try {
    let screenStream: MediaStream | undefined;
    let camStream: MediaStream | undefined;
    let micStream: MediaStream | undefined;

    // Open every device *before* the countdown: permission errors surface immediately and the live
    // face bubble is already on screen while counting down (like Loom).

    if (options.mode !== "camera") {
      if (!options.sourceId) throw new Error("Choose a screen or window to record.");
      const videoConstraint: Record<string, unknown> = {
        mandatory: {
          chromeMediaSource: "desktop",
          chromeMediaSourceId: options.sourceId,
          maxFrameRate: 30,
        },
      };
      const audioConstraint = options.includeSystemAudio
        ? ({
            mandatory: {
              chromeMediaSource: "desktop",
              chromeMediaSourceId: options.sourceId,
            },
          } as unknown as MediaTrackConstraints)
        : false;
      try {
        screenStream = await navigator.mediaDevices.getUserMedia({
          video: videoConstraint as unknown as MediaTrackConstraints,
          audio: audioConstraint,
        });
      } catch (err) {
        if (options.includeSystemAudio) {
          // Some OSes/windows reject desktop loopback audio; fall back cleanly to video-only desktop capture.
          screenStream = await navigator.mediaDevices.getUserMedia({
            video: videoConstraint as unknown as MediaTrackConstraints,
            audio: false,
          });
        } else {
          throw err;
        }
      }
      streams.push(screenStream);
      throwIfCancelled();
    }

    if (options.mode === "camera" || options.mode === "screen-cam") {
      camStream = await navigator.mediaDevices.getUserMedia({
        video: {
          ...(options.camDeviceId ? { deviceId: { exact: options.camDeviceId } } : {}),
          width: { ideal: options.mode === "camera" ? 1280 : 480 },
          height: { ideal: options.mode === "camera" ? 720 : 480 },
          frameRate: { ideal: 30 },
        },
        audio: false,
      });
      streams.push(camStream);
      throwIfCancelled();
    }

    if (options.includeMic) {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(options.micDeviceId ? { deviceId: { exact: options.micDeviceId } } : {}),
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
      streams.push(micStream);
      throwIfCancelled();
    }

    // The camera <video> feeds both the composite and the live floating bubble (one camera open, total).
    let camVideo: HTMLVideoElement | undefined;
    if (camStream) {
      previewStream = camStream;
      camVideo = document.createElement("video");
      camVideo.srcObject = camStream;
      camVideo.muted = true;
      camVideo.playsInline = true;
      await camVideo.play();
      throwIfCancelled();
      const request = cameraBubbleRequest(options);
      if (request) {
        bubbleFeed = startBubbleFeed(camVideo, request);
      }
    }

    // Optional 3-2-1 countdown before capture starts
    if (options.countdownSec > 0) {
      let remaining = Math.min(5, Math.max(1, Math.round(options.countdownSec)));
      setState({ phase: "countdown", countdown: remaining, durationMs: 0, level: 0, bytesSpool: 0 });
      syncHud({ phase: "countdown", countdown: remaining });
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          remaining -= 1;
          if (remaining <= 0) {
            finish();
            return;
          }
          setState({ countdown: remaining });
          syncHud({ phase: "countdown", countdown: remaining });
        }, 1000);
        const finish = () => {
          clearInterval(timer);
          start.endCountdown = undefined;
          resolve();
        };
        start.endCountdown = finish;
      });
      throwIfCancelled();
    }

    // Build video stream (direct or canvas-composited with circular webcam bubble).
    let outputVideoStream: MediaStream;
    let width = 1280;
    let height = 720;
    let captureThumbCanvas: (() => string | undefined) | undefined;

    if (options.mode === "screen-cam" && screenStream && camVideo) {
      const screenVideo = document.createElement("video");
      screenVideo.srcObject = screenStream;
      screenVideo.muted = true;
      screenVideo.playsInline = true;
      await screenVideo.play();
      throwIfCancelled();

      const cam = camVideo;
      const rawW = screenVideo.videoWidth || 1280;
      const rawH = screenVideo.videoHeight || 720;
      const scale = Math.min(1, 1920 / rawW, 1080 / rawH);
      width = Math.max(320, Math.round((rawW * scale) / 2) * 2);
      height = Math.max(180, Math.round((rawH * scale) / 2) * 2);

      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d")!;

      const drawFrame = () => {
        ctx.drawImage(screenVideo, 0, 0, width, height);
        // Same circle the floating bubble window sits inside (it covers the window where capture can't exclude it).
        const { cx, cy, radius } = bubbleCircle(width, height, options.bubbleCorner);

        ctx.save();
        ctx.shadowColor = "rgba(0, 0, 0, 0.45)";
        ctx.shadowBlur = 18;
        ctx.beginPath();
        ctx.arc(cx, cy, radius, 0, Math.PI * 2);
        ctx.fillStyle = "#111318";
        ctx.fill();
        ctx.restore();

        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, radius, 0, Math.PI * 2);
        ctx.clip();
        const cw = cam.videoWidth || 480;
        const ch = cam.videoHeight || 480;
        const side = Math.min(cw, ch);
        const sx = (cw - side) / 2;
        const sy = (ch - side) / 2;
        // Mirror webcam horizontally for natural Loom feel
        ctx.translate(cx + radius, cy - radius);
        ctx.scale(-1, 1);
        ctx.drawImage(cam, sx, sy, side, side, 0, 0, radius * 2, radius * 2);
        ctx.restore();

        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, radius, 0, Math.PI * 2);
        ctx.lineWidth = Math.max(3, Math.round(radius * 0.04));
        ctx.strokeStyle = "rgba(255, 255, 255, 0.9)";
        ctx.stroke();
        ctx.restore();
      };

      drawFrame();
      canvasTimer = setInterval(drawFrame, 33);
      outputVideoStream = canvas.captureStream(30);
      captureThumbCanvas = () => {
        const thumb = document.createElement("canvas");
        thumb.width = 480;
        thumb.height = Math.max(180, Math.round((480 * height) / width));
        const tctx = thumb.getContext("2d");
        tctx?.drawImage(canvas, 0, 0, thumb.width, thumb.height);
        return thumb.toDataURL("image/png").split(",")[1];
      };
    } else {
      const primary = (options.mode === "camera" ? camStream : screenStream)!;
      const vTrack = primary.getVideoTracks()[0];
      const settings = vTrack?.getSettings();
      width = settings?.width || 1280;
      height = settings?.height || 720;
      outputVideoStream = new MediaStream(primary.getVideoTracks());

      const previewVideo = document.createElement("video");
      previewVideo.srcObject = outputVideoStream;
      previewVideo.muted = true;
      previewVideo.playsInline = true;
      void previewVideo.play().catch(() => {});
      captureThumbCanvas = () => {
        if (!previewVideo.videoWidth) return undefined;
        const thumb = document.createElement("canvas");
        thumb.width = 480;
        thumb.height = Math.max(180, Math.round((480 * previewVideo.videoHeight) / previewVideo.videoWidth));
        const tctx = thumb.getContext("2d");
        tctx?.drawImage(previewVideo, 0, 0, thumb.width, thumb.height);
        return thumb.toDataURL("image/png").split(",")[1];
      };
    }

    // Mix mic + system audio and tap 16kHz mono PCM for instant zero-ffmpeg STT transcription.
    let analyser: AnalyserNode | undefined;
    let pcmProcessor: ScriptProcessorNode | undefined;
    const mixedTracks: MediaStreamTrack[] = [...outputVideoStream.getVideoTracks()];
    const pcmQueue: Uint8Array[] = [];

    const sysAudioTracks = screenStream?.getAudioTracks() ?? [];
    const micAudioTracks = micStream?.getAudioTracks() ?? [];
    if (sysAudioTracks.length > 0 || micAudioTracks.length > 0) {
      audioCtx = new AudioContext();
      const dest = audioCtx.createMediaStreamDestination();
      if (sysAudioTracks.length > 0) {
        const sysNode = audioCtx.createMediaStreamSource(new MediaStream(sysAudioTracks));
        sysNode.connect(dest);
      }
      if (micAudioTracks.length > 0) {
        const micNode = audioCtx.createMediaStreamSource(new MediaStream(micAudioTracks));
        micNode.connect(dest);
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 256;
        micNode.connect(analyser);

        pcmProcessor = audioCtx.createScriptProcessor(4096, 1, 1);
        const sampleRate = audioCtx.sampleRate;
        pcmProcessor.onaudioprocess = (ev) => {
          if (state.phase !== "recording") return;
          const input = ev.inputBuffer.getChannelData(0);
          pcmQueue.push(downsampleToInt16Pcm(input, sampleRate, 16000));
        };
        const silentGain = audioCtx.createGain();
        silentGain.gain.value = 0;
        micNode.connect(pcmProcessor);
        pcmProcessor.connect(silentGain);
        silentGain.connect(audioCtx.destination);
      }
      mixedTracks.push(...dest.stream.getAudioTracks());
    }

    const combinedStream = new MediaStream(mixedTracks);
    const mimeType = pickVideoMimeType();
    spoolId = `spool_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const defaultTitle = options.title?.trim()
      || `${options.sourceName ? `${options.sourceName} · ` : ""}${new Date().toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`;

    setState({ spoolId });
    await bridge.startSpool({
      id: spoolId,
      title: defaultTitle,
      mimeType,
      sourceName: options.sourceName,
      hasCamera: options.mode === "camera" || options.mode === "screen-cam",
      hasAudio: micAudioTracks.length > 0,
    });
    throwIfCancelled();

    const recorder = new MediaRecorder(combinedStream, {
      mimeType,
      videoBitsPerSecond: 2_800_000,
      audioBitsPerSecond: 128_000,
    });

    const session: ActiveSession = {
      spoolId,
      options,
      recorder,
      streams,
      audioCtx,
      analyser,
      pcmProcessor,
      canvasTimer,
      pcmQueue,
      startedAt: Date.now(),
      accumulatedMs: 0,
      width,
      height,
      pendingWrites: Promise.resolve(),
      discarded: false,
      restarting: false,
      thumbSaved: false,
      bubbleFeed,
    };
    active = session;

    recorder.ondataavailable = (ev) => {
      if (!ev.data || ev.data.size === 0 || session.discarded) return;
      const blob = ev.data;
      const pcmChunk = flushPcmQueue(session);
      const elapsed = currentElapsedMs(session);
      session.pendingWrites = session.pendingWrites.then(async () => {
        const videoBytes = new Uint8Array(await blob.arrayBuffer());
        const res = await bridge.appendChunk({
          id: session.spoolId,
          videoBase64: bytesToBase64(videoBytes),
          ...(pcmChunk && pcmChunk.byteLength > 0 ? { audioPcmBase64: bytesToBase64(pcmChunk) } : {}),
          durationMs: elapsed,
        });
        setState({ bytesSpool: res.bytes });
      }).catch(() => {});

      if (!session.thumbSaved && captureThumbCanvas) {
        const png = captureThumbCanvas();
        if (png) {
          session.thumbSaved = true;
          void bridge.saveThumbnail({ id: session.spoolId, pngBase64: png }).catch(() => {});
        }
      }
    };

    recorder.onstop = () => {
      void finalizeSession(session, onClipReady);
    };

    // Stop cleanly if the user stops sharing the window/screen externally.
    for (const track of outputVideoStream.getVideoTracks()) {
      track.addEventListener("ended", () => {
        if (active === session && (state.phase === "recording" || state.phase === "paused")) {
          stopClipRecording();
        }
      });
    }

    recorder.start(2000);
    setState({ phase: "recording", countdown: 0, durationMs: 0, level: 0, bytesSpool: 0 });
    syncHud({ phase: "recording", durationMs: 0, level: 0 });

    const levelBuf = analyser ? new Uint8Array(analyser.fftSize) : undefined;
    session.hudTimer = setInterval(() => {
      if (active !== session) return;
      const durationMs = currentElapsedMs(session);
      let level = 0;
      if (session.analyser && levelBuf && state.phase === "recording") {
        session.analyser.getByteTimeDomainData(levelBuf);
        let sum = 0;
        for (let i = 0; i < levelBuf.length; i++) {
          const v = (levelBuf[i]! - 128) / 128;
          sum += v * v;
        }
        level = Math.min(1, Math.sqrt(sum / levelBuf.length) * 4.2);
      }
      setState({ durationMs, level });
      syncHud({ phase: state.phase === "paused" ? "paused" : "recording", durationMs, level });
    }, 150);
  } catch (error) {
    cleanupStart();
    if (start.cancelled) {
      setState(IDLE);
      return;
    }
    const msg = error instanceof Error ? error.message : String(error);
    setState({ ...IDLE, error: msg });
    useHelmStore.getState().notify(`Could not start clip recording: ${msg}`);
  }
}

async function finalizeSession(session: ActiveSession, onClipReady?: (clip: ClipRecord) => void): Promise<void> {
  if (session.hudTimer) clearInterval(session.hudTimer);
  if (session.canvasTimer) clearInterval(session.canvasTimer);
  try { session.pcmProcessor?.disconnect(); } catch { /* ignore */ }
  try { await session.audioCtx?.close(); } catch { /* ignore */ }
  session.bubbleFeed?.stop();
  stopStreams(session.streams);
  if (previewStream && session.streams.includes(previewStream)) previewStream = undefined;
  syncHud({ phase: "idle" });

  const bridge = getDesktopBridge()?.clips;
  if (active === session) active = undefined;

  if (session.discarded) {
    if (bridge) await bridge.deleteSpool(session.spoolId).catch(() => {});
    const shouldRestart = session.restarting;
    const prevOpts = session.options;
    setState(IDLE);
    if (shouldRestart) {
      void startClipRecording(prevOpts, onClipReady);
    }
    return;
  }

  setState({ phase: "finishing" });
  try {
    await session.pendingWrites;
    const durationMs = Math.max(500, currentElapsedMs(session));
    if (!bridge) throw new Error("Clips bridge unavailable");
    await bridge.finishSpool({
      id: session.spoolId,
      durationMs,
      width: session.width,
      height: session.height,
    });

    const store = useHelmStore.getState();
    const token = tokenForPod(store.podConfig, store.origin);
    const uploaded = await bridge.uploadSpoolToPod({
      id: session.spoolId,
      origin: store.origin,
      token,
    }) as { clip: ClipRecord };

    let clip = uploaded.clip;
    setState(IDLE);
    onClipReady?.(clip);
    store.notify(`Saved clip "${clip.title}"`);

    // Auto-transcribe in the background when mic audio was captured
    if (session.options.autoTranscribe && clip.hasAudio) {
      void store.callSystem("clips.transcribe", { id: clip.id }).then((res) => {
        onClipReady?.(res.clip);
      }).catch(() => {
        /* user can retry transcription anytime from the clip view */
      });
    }

    // Publish to Helm Hub (default when connected). The pod copy above is already durable; a Hub
    // failure only marks `hubShare.status = "error"` so the clip view can offer Retry.
    if (session.options.uploadToHub) {
      void publishClipToHub(clip, { callSystem: store.callSystem, notify: store.notify }).then((res) => {
        if (res.clip) onClipReady?.(res.clip);
      });
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (bridge) await bridge.markSpool({ id: session.spoolId, status: "error", error: msg }).catch(() => {});
    setState({ phase: "idle", spoolId: undefined, error: msg });
    useHelmStore.getState().notify(`Clip saved locally on disk (upload failed: ${msg})`);
  }
}

export function togglePauseClipRecording(): void {
  if (!active) return;
  if (state.phase === "recording" && active.recorder.state === "recording") {
    active.accumulatedMs = currentElapsedMs(active);
    active.recorder.pause();
    setState({ phase: "paused", durationMs: active.accumulatedMs, level: 0 });
    syncHud({ phase: "paused", durationMs: active.accumulatedMs, level: 0 });
  } else if (state.phase === "paused" && active.recorder.state === "paused") {
    active.startedAt = Date.now();
    active.recorder.resume();
    setState({ phase: "recording" });
    syncHud({ phase: "recording", durationMs: active.accumulatedMs, level: 0 });
  }
}

export function stopClipRecording(): void {
  if (state.phase === "countdown") {
    cancelClipRecording();
    return;
  }
  if (!active) return;
  active.accumulatedMs = currentElapsedMs(active);
  if (active.recorder.state !== "inactive") {
    active.recorder.stop();
  }
}

export function cancelClipRecording(): void {
  syncHud({ phase: "idle" });
  if (!active) {
    if (starting) {
      starting.cancelled = true;
      starting.endCountdown?.();
    }
    // While finishing, the spool is still uploading: keep `spoolId` so it is not offered for deletion.
    setState(state.phase === "finishing" ? { ...IDLE, spoolId: state.spoolId } : IDLE);
    return;
  }
  active.discarded = true;
  if (active.recorder.state !== "inactive") {
    active.recorder.stop();
  }
}

export function restartClipRecording(): void {
  if (!active) return;
  active.discarded = true;
  active.restarting = true;
  if (active.recorder.state !== "inactive") {
    active.recorder.stop();
  }
}
