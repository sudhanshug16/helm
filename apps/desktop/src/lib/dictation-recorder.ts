import type { DictationConfig } from "@helm/protocol";
import { getDesktopBridge, type DesktopDictationHudState } from "./desktop-bridge";
import { errorText, useHelmStore } from "../store/useHelmStore";

export interface DictationLiveState {
  phase: DesktopDictationHudState["phase"];
  durationMs: number;
  level: number;
  appName?: string;
  detail?: string;
}

type Listener = (state: DictationLiveState) => void;

const listeners = new Set<Listener>();
let state: DictationLiveState = { phase: "idle", durationMs: 0, level: 0 };

function emit(next: Partial<DictationLiveState>) {
  state = { ...state, ...next };
  getDesktopBridge()?.dictation?.updateHud({
    phase: state.phase,
    level: state.level,
    durationMs: state.durationMs,
    detail: state.detail,
  });
  for (const listener of listeners) listener(state);
}

export function getDictationState(): DictationLiveState {
  return state;
}

export function subscribeDictationState(listener: Listener): () => void {
  listeners.add(listener);
  listener(state);
  return () => { listeners.delete(listener); };
}

function preferredMimeType(): string {
  if (typeof MediaRecorder === "undefined") return "audio/webm";
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
  return candidates.find((type) => MediaRecorder.isTypeSupported(type)) ?? "audio/webm";
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read audio chunk"));
    reader.onloadend = () => {
      const result = String(reader.result ?? "");
      const idx = result.indexOf(",");
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.readAsDataURL(blob);
  });
}

function makeSpoolId(): string {
  return `dct_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

interface ActiveSession {
  id: string;
  mimeType: string;
  startedAt: number;
  appName?: string;
  onText?: (text: string) => void;
  recorder: MediaRecorder;
  stream: MediaStream;
  audioCtx?: AudioContext;
  meterTimer?: ReturnType<typeof setInterval>;
  chunks: Blob[];
  spoolQueue: Promise<unknown>;
  spooled: boolean;
  cancelled: boolean;
}

let active: ActiveSession | undefined;
let cachedConfig: DictationConfig | undefined;

/** Keep the latest dictation config synced with the Electron global shortcut. */
export async function syncDictationShortcut(config?: DictationConfig): Promise<{ registered: boolean; shortcut: string; error?: string } | undefined> {
  const desktop = getDesktopBridge()?.dictation;
  if (!desktop) return undefined;
  let cfg = config;
  if (!cfg) {
    try {
      const res = await useHelmStore.getState().callSystem("dictation.get", {});
      cfg = res.config;
    } catch {
      return undefined;
    }
  }
  cachedConfig = cfg;
  return desktop.configureShortcut({ enabled: cfg.enabled, shortcut: cfg.shortcut });
}

export function setCachedDictationConfig(config: DictationConfig): void {
  cachedConfig = config;
}

function cleanupAudio(session: ActiveSession) {
  if (session.meterTimer) clearInterval(session.meterTimer);
  for (const track of session.stream.getTracks()) {
    try { track.stop(); } catch { /* ignore */ }
  }
  try { void session.audioCtx?.close(); } catch { /* ignore */ }
}

/**
 * Start or stop a crash-safe dictation session.
 * - While recording, 2-second Opus chunks are appended directly to disk (`~/.helm/dictation/recordings/`)
 *   so even a 10+ minute recording survives Wi-Fi disconnects, API timeouts, or app restarts.
 * - If `onText` is provided (e.g. Composer inline mic button), delivers text directly to that callback;
 *   otherwise uses Electron's system-wide auto-paste (with clipboard restore).
 */
export async function toggleDictation(options: { appName?: string; onText?: (text: string) => void } = {}): Promise<void> {
  if (active) {
    await stopDictation();
    return;
  }
  if (state.phase === "transcribing" || state.phase === "polishing") return;
  await startDictation(options);
}

export async function startDictation(options: { appName?: string; onText?: (text: string) => void } = {}): Promise<void> {
  if (active) return;
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    useHelmStore.getState().notify("Microphone recording is not available in this environment.");
    return;
  }

  const desktop = getDesktopBridge()?.dictation;
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
  } catch (error) {
    const msg = errorText(error);
    emit({ phase: "error", detail: "Microphone access denied", durationMs: 0, level: 0 });
    useHelmStore.getState().notify(`Microphone permission needed: ${msg}`);
    return;
  }

  const mimeType = preferredMimeType();
  const id = makeSpoolId();
  const startedAt = Date.now();

  let spooled = false;
  if (desktop) {
    try {
      await desktop.startSpool({ id, mimeType, appName: options.appName });
      spooled = true;
    } catch {
      spooled = false;
    }
  }

  let recorder: MediaRecorder;
  try {
    // 32kbps Opus keeps 10 minutes of speech around ~2.4 MB while remaining crystal clear.
    recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 32_000 });
  } catch {
    recorder = new MediaRecorder(stream);
  }

  const session: ActiveSession = {
    id,
    mimeType: recorder.mimeType || mimeType,
    startedAt,
    appName: options.appName,
    onText: options.onText,
    recorder,
    stream,
    chunks: [],
    spoolQueue: Promise.resolve(),
    spooled,
    cancelled: false,
  };
  active = session;

  // Live audio-level metering for the floating HUD waveform.
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (AudioCtx) {
      const audioCtx = new AudioCtx();
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const samples = new Uint8Array(analyser.fftSize);
      session.audioCtx = audioCtx;
      session.meterTimer = setInterval(() => {
        if (active !== session) return;
        analyser.getByteTimeDomainData(samples);
        let sum = 0;
        for (let i = 0; i < samples.length; i++) {
          const norm = (samples[i]! - 128) / 128;
          sum += norm * norm;
        }
        const rms = Math.sqrt(sum / samples.length);
        const level = Math.min(1, rms * 4.5);
        emit({ phase: "listening", level, durationMs: Date.now() - startedAt, appName: options.appName, detail: "Listening" });
      }, 65);
    }
  } catch { /* meter optional */ }

  recorder.ondataavailable = (event) => {
    if (!event.data || event.data.size === 0) return;
    session.chunks.push(event.data);
    if (session.spooled && desktop) {
      const chunk = event.data;
      const elapsed = Date.now() - session.startedAt;
      session.spoolQueue = session.spoolQueue
        .then(() => blobToBase64(chunk))
        .then((chunkBase64) => desktop.appendSpoolChunk({ id: session.id, chunkBase64, durationMs: elapsed }))
        .catch(() => { /* keep in-memory chunks as secondary safety net */ });
    }
  };

  recorder.start(2000);
  emit({ phase: "listening", level: 0.1, durationMs: 0, appName: options.appName, detail: "Listening" });
}

export async function cancelDictation(): Promise<void> {
  const session = active;
  if (!session) return;
  active = undefined;
  session.cancelled = true;
  try {
    if (session.recorder.state !== "inactive") session.recorder.stop();
  } catch { /* ignore */ }
  cleanupAudio(session);
  const desktop = getDesktopBridge()?.dictation;
  if (session.spooled && desktop) {
    void session.spoolQueue.finally(() => { void desktop.deleteSpool(session.id).catch(() => {}); });
  }
  emit({ phase: "idle", level: 0, durationMs: 0, detail: undefined });
}

export async function stopDictation(): Promise<void> {
  const session = active;
  if (!session) return;
  active = undefined;

  const durationMs = Math.max(0, Date.now() - session.startedAt);
  emit({ phase: "transcribing", level: 0, durationMs, detail: "Transcribing…" });

  await new Promise<void>((resolve) => {
    if (session.recorder.state === "inactive") return resolve();
    session.recorder.addEventListener("stop", () => resolve(), { once: true });
    try { session.recorder.stop(); } catch { resolve(); }
  });
  cleanupAudio(session);
  if (session.cancelled) return;

  await session.spoolQueue;
  const desktop = getDesktopBridge()?.dictation;
  let audioBase64 = "";
  let audioPath: string | undefined;

  if (session.spooled && desktop) {
    try {
      const finished = await desktop.finishSpool({ id: session.id, durationMs });
      audioBase64 = finished.audioBase64;
      audioPath = finished.spool.audioPath;
    } catch { /* fall back to in-memory chunks */ }
  }
  if (!audioBase64 && session.chunks.length > 0) {
    audioBase64 = await blobToBase64(new Blob(session.chunks, { type: session.mimeType }));
  }
  if (!audioBase64) {
    emit({ phase: "idle", durationMs: 0, level: 0 });
    return;
  }

  try {
    if (!cachedConfig) {
      try { cachedConfig = (await useHelmStore.getState().callSystem("dictation.get", {})).config; } catch { /* defaults */ }
    }
    if (cachedConfig?.polish !== false) {
      emit({ phase: "polishing", durationMs, level: 0, detail: "Transcribing & polishing…" });
    }
    const result = await useHelmStore.getState().callSystem("dictation.transcribe", {
      entryId: session.id,
      audioBase64,
      mimeType: session.mimeType,
      durationMs,
      ...(session.appName && { appName: session.appName }),
      ...(audioPath && { audioPath }),
    });
    if (session.spooled && desktop) {
      void desktop.markSpool({ id: session.id, status: "completed", text: result.text, rawText: result.rawText }).catch(() => {});
    }
    if (!result.text.trim()) {
      emit({ phase: "done", durationMs, level: 0, detail: "No speech detected" });
      return;
    }

    if (session.onText) {
      session.onText(result.text);
      emit({ phase: "done", durationMs, level: 0, detail: "Inserted" });
      return;
    }

    if (desktop) {
      const inserted = await desktop.insertText({
        text: result.text,
        autoPaste: cachedConfig?.autoPaste ?? true,
        restoreClipboard: cachedConfig?.restoreClipboard ?? true,
      });
      if (inserted.mode === "pasted") {
        emit({ phase: "done", durationMs, level: 0, detail: "Pasted" });
      } else if (inserted.needsAccessibility) {
        emit({ phase: "done", durationMs, level: 0, detail: "Copied · Enable Accessibility to paste" });
        useHelmStore.getState().notify("Transcript copied. Enable Accessibility in Settings → Dictation for auto-paste.");
      } else {
        emit({ phase: "done", durationMs, level: 0, detail: "Copied to clipboard" });
      }
    } else if (typeof navigator !== "undefined" && navigator.clipboard) {
      await navigator.clipboard.writeText(result.text);
      emit({ phase: "done", durationMs, level: 0, detail: "Copied to clipboard" });
      useHelmStore.getState().notify("Dictation copied to clipboard");
    }
  } catch (error) {
    const message = errorText(error);
    if (session.spooled && desktop) {
      void desktop.markSpool({ id: session.id, status: "failed", error: message }).catch(() => {});
    }
    emit({ phase: "error", durationMs, level: 0, detail: session.spooled ? "Saved locally · Retry in Dictation" : "Transcription failed" });
    useHelmStore.getState().notify(
      session.spooled
        ? `Dictation saved safely to disk (${message}). Retry anytime in Settings → Dictation or ask an agent.`
        : `Dictation failed: ${message}`,
    );
  }
}

/** Retry transcribing a locally-spooled Electron recording (e.g. after a Wi-Fi disconnect). */
export async function retryLocalSpool(id: string): Promise<string> {
  const desktop = getDesktopBridge()?.dictation;
  if (!desktop) throw new Error("Local audio spool is only available in Helm Desktop.");
  const { spool, audioBase64 } = await desktop.readSpoolAudio(id);
  const result = await useHelmStore.getState().callSystem("dictation.transcribe", {
    entryId: spool.id,
    audioBase64,
    mimeType: spool.mimeType,
    durationMs: spool.durationMs,
    ...(spool.appName && { appName: spool.appName }),
    audioPath: spool.audioPath,
  });
  await desktop.markSpool({ id: spool.id, status: "completed", text: result.text, rawText: result.rawText });
  return result.text;
}
