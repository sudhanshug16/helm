import type { DictationConfig } from "@helm/protocol";
import { getDesktopBridge, type DesktopDictationHudState } from "./desktop-bridge";
import { enumerateLiveAudioInputs, resolveActiveMic } from "./mic-profiles";
import { dictationStreamUrl, errorText, useHelmStore } from "../store/useHelmStore";

export interface DictationErrorInfo {
  message: string;
  at: string;
  spoolId?: string;
}

export interface DictationLiveState {
  phase: DesktopDictationHudState["phase"];
  durationMs: number;
  level: number;
  appName?: string;
  activeMicLabel?: string;
  detail?: string;
  partialText?: string;
  streaming?: boolean;
  lastError?: DictationErrorInfo;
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

export function clearDictationError(): void {
  if (!state.lastError) return;
  emit({ lastError: undefined, ...(state.phase === "error" ? { phase: "idle", detail: undefined } : {}) });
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

/** Downsample Float32 mono audio from `inputRate` (typically 48kHz) to 16kHz signed 16-bit PCM. */
export function downsampleToPcm16(input: Float32Array, inputRate: number, targetRate = 16_000): Int16Array {
  if (inputRate <= 0 || input.length === 0) return new Int16Array(0);
  if (Math.abs(inputRate - targetRate) < 1) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const clamped = Math.max(-1, Math.min(1, input[i]!));
      out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    }
    return out;
  }
  const ratio = inputRate / targetRate;
  const length = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(length);
  for (let i = 0; i < length; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let j = start; j < end; j++) sum += input[j]!;
    const avg = sum / (end - start);
    const clamped = Math.max(-1, Math.min(1, avg));
    out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  return out;
}

function hudPreview(text: string): string {
  const clean = text.trim();
  if (clean.length <= 46) return clean;
  return `…${clean.slice(-45)}`;
}

interface StreamTranscriptResult {
  text: string;
  rawText: string;
}

interface StreamHandle {
  ws: WebSocket;
  ready: boolean;
  unsupported: boolean;
  failed: boolean;
  sentFrames: number;
  partialText: string;
  donePromise: Promise<StreamTranscriptResult | null>;
  resolveDone: (result: StreamTranscriptResult | null) => void;
}

interface ActiveSession {
  id: string;
  mimeType: string;
  startedAt: number;
  appName?: string;
  audioPath?: string;
  onText?: (text: string) => void;
  recorder: MediaRecorder;
  stream: MediaStream;
  audioCtx?: AudioContext;
  processor?: ScriptProcessorNode;
  meterTimer?: ReturnType<typeof setInterval>;
  pcmBuffer: Int16Array[];
  pcmSamples: number;
  liveStream?: StreamHandle;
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

function flushPcmBuffer(session: ActiveSession): void {
  const handle = session.liveStream;
  if (!handle || handle.failed || handle.unsupported || handle.ws.readyState === WebSocket.CLOSING || handle.ws.readyState === WebSocket.CLOSED) {
    session.pcmBuffer = [];
    session.pcmSamples = 0;
    return;
  }
  // While the WebSocket handshake is still in flight, keep buffering up to 5s of opening speech so the first words are never dropped.
  if (!handle.ready || handle.ws.readyState !== WebSocket.OPEN) {
    const MAX_PRECONNECT_SAMPLES = 16_000 * 5;
    while (session.pcmSamples > MAX_PRECONNECT_SAMPLES && session.pcmBuffer.length > 0) {
      const dropped = session.pcmBuffer.shift()!;
      session.pcmSamples -= dropped.length;
    }
    return;
  }
  if (session.pcmSamples === 0) return;
  const merged = new Int16Array(session.pcmSamples);
  let offset = 0;
  for (const chunk of session.pcmBuffer) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  session.pcmBuffer = [];
  session.pcmSamples = 0;
  if (handle.ws.bufferedAmount < 128_000) {
    try {
      handle.ws.send(merged.buffer);
      handle.sentFrames++;
    } catch {
      handle.failed = true;
    }
  }
}

function openLiveStream(session: ActiveSession): StreamHandle | undefined {
  if (typeof WebSocket === "undefined") return undefined;
  if (cachedConfig && cachedConfig.streaming === false) return undefined;
  const store = useHelmStore.getState();
  if (!store.origin) return undefined;

  let ws: WebSocket;
  try {
    ws = new WebSocket(dictationStreamUrl(store));
  } catch {
    return undefined;
  }

  let resolveDone!: (result: StreamTranscriptResult | null) => void;
  const donePromise = new Promise<StreamTranscriptResult | null>((resolve) => {
    resolveDone = resolve;
  });

  const handle: StreamHandle = {
    ws,
    ready: false,
    unsupported: false,
    failed: false,
    sentFrames: 0,
    partialText: "",
    donePromise,
    resolveDone,
  };

  ws.addEventListener("open", () => {
    if (session.cancelled) {
      try { ws.close(); } catch { /* ignore */ }
      return;
    }
    try {
      ws.send(JSON.stringify({
        type: "start",
        entryId: session.id,
        appName: session.appName,
        audioPath: session.audioPath,
        mimeType: session.mimeType,
      }));
    } catch {
      handle.failed = true;
      handle.resolveDone(null);
    }
  });

  ws.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(event.data) as Record<string, unknown>; } catch { return; }

    if (msg.type === "ready") {
      handle.ready = true;
      flushPcmBuffer(session);
      if (active === session) emit({ streaming: true });
    } else if (msg.type === "unsupported") {
      handle.unsupported = true;
      handle.resolveDone(null);
      try { ws.close(); } catch { /* ignore */ }
    } else if (msg.type === "partial" && typeof msg.text === "string") {
      handle.partialText = msg.text;
      if (active === session) {
        emit({ partialText: msg.text, detail: hudPreview(msg.text), streaming: true });
      }
    } else if (msg.type === "done" && msg.result && typeof msg.result === "object") {
      const payload = msg.result as Record<string, unknown>;
      if (typeof payload.text === "string") {
        handle.resolveDone({ text: payload.text, rawText: typeof payload.rawText === "string" ? payload.rawText : payload.text });
      } else {
        handle.resolveDone(null);
      }
      try { ws.close(); } catch { /* ignore */ }
    } else if (msg.type === "empty" || msg.type === "error") {
      handle.failed = true;
      handle.resolveDone(null);
      try { ws.close(); } catch { /* ignore */ }
    }
  });

  ws.addEventListener("error", () => {
    handle.failed = true;
    handle.resolveDone(null);
  });

  ws.addEventListener("close", () => {
    handle.resolveDone(null);
  });

  return handle;
}

function cleanupAudio(session: ActiveSession) {
  if (session.meterTimer) clearInterval(session.meterTimer);
  if (session.processor) {
    try { session.processor.onaudioprocess = null; session.processor.disconnect(); } catch { /* ignore */ }
  }
  for (const track of session.stream.getTracks()) {
    try { track.stop(); } catch { /* ignore */ }
  }
  try { void session.audioCtx?.close(); } catch { /* ignore */ }
}

/**
 * Start or stop a crash-safe dictation session.
 * - While recording, 2-second Opus chunks are appended directly to disk (`~/.helm/dictation/recordings/`)
 *   so even a 10+ minute recording survives Wi-Fi disconnects, API timeouts, or app restarts.
 * - When a live-streaming engine (Sarvam AI) is active and streaming is enabled, 16kHz PCM audio is also
 *   streamed over `WS /api/dictation/stream` for near-instant transcription and live HUD feedback, while
 *   keeping the local disk spool as an automatic fallback if the socket drops.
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
    const message = "Microphone recording is not available in this environment.";
    emit({ phase: "error", detail: "Microphone unavailable", durationMs: 0, level: 0, lastError: { message, at: new Date().toISOString() } });
    useHelmStore.getState().notify(message);
    return;
  }

  const desktop = getDesktopBridge()?.dictation;
  const rawCapture = cachedConfig?.rawCapture !== false;
  let chosenDeviceId: string | undefined;
  let chosenMicLabel: string | undefined;
  try {
    const inputs = await enumerateLiveAudioInputs();
    if (inputs.length > 0) {
      const resolved = resolveActiveMic(inputs);
      if (resolved.missingPreferred && resolved.preferred) {
        const message = `Preferred microphone "${resolved.preferred.micLabel}" (${resolved.profileName ?? "saved setup"}) is disconnected. Pick a microphone in Settings → Dictation → Microphones or switch to Automatic.`;
        emit({
          phase: "error",
          detail: "Preferred mic disconnected",
          durationMs: 0,
          level: 0,
          lastError: { message, at: new Date().toISOString() },
        });
        useHelmStore.getState().notify(message);
        return;
      }
      chosenDeviceId = resolved.device?.deviceId;
      chosenMicLabel = resolved.device?.label;
    }
  } catch {
    /* enumerateDevices optional before first permission grant */
  }

  const audioConstraints: MediaTrackConstraints = {
    ...(chosenDeviceId ? { deviceId: { exact: chosenDeviceId } } : {}),
    channelCount: 1,
    echoCancellation: !rawCapture,
    noiseSuppression: !rawCapture,
    autoGainControl: !rawCapture,
  };

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
  } catch (error) {
    // If exact deviceId became stale right before capture, retry once with default mic when not pinned to a missing profile.
    if (chosenDeviceId && error instanceof Error && error.name === "OverconstrainedError") {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, echoCancellation: !rawCapture, noiseSuppression: !rawCapture, autoGainControl: !rawCapture },
        });
      } catch (retryErr) {
        const msg = errorText(retryErr);
        const message = `Microphone permission needed: ${msg}`;
        emit({ phase: "error", detail: "Microphone access denied", durationMs: 0, level: 0, lastError: { message, at: new Date().toISOString() } });
        useHelmStore.getState().notify(message);
        return;
      }
    } else {
      const msg = errorText(error);
      const message = `Microphone permission needed: ${msg}`;
      emit({
        phase: "error",
        detail: "Microphone access denied",
        durationMs: 0,
        level: 0,
        lastError: { message, at: new Date().toISOString() },
      });
      useHelmStore.getState().notify(message);
      return;
    }
  }
  const actualMicLabel = stream.getAudioTracks()[0]?.label || chosenMicLabel;

  const mimeType = preferredMimeType();
  const id = makeSpoolId();
  const startedAt = Date.now();

  let spooled = false;
  let audioPath: string | undefined;
  if (desktop) {
    try {
      const started = await desktop.startSpool({ id, mimeType, appName: options.appName });
      spooled = true;
      audioPath = started.audioPath;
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
    audioPath,
    onText: options.onText,
    recorder,
    stream,
    pcmBuffer: [],
    pcmSamples: 0,
    chunks: [],
    spoolQueue: Promise.resolve(),
    spooled,
    cancelled: false,
  };
  active = session;
  emit({ activeMicLabel: actualMicLabel });

  // Vaani safety rule: if the microphone disconnects mid-recording, stop cleanly and preserve spooled audio + text.
  for (const track of stream.getAudioTracks()) {
    track.addEventListener("ended", () => {
      if (active === session && !session.cancelled) {
        useHelmStore.getState().notify("Microphone disconnected — finishing & saving your recording.");
        void stopDictation();
      }
    });
  }

  // Attempt live streaming in parallel with disk spooling (falls back seamlessly if unsupported or offline).
  session.liveStream = openLiveStream(session);

  // Live audio-level metering + 16kHz PCM streaming tap.
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (AudioCtx) {
      const audioCtx = new AudioCtx();
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);

      if (session.liveStream && typeof audioCtx.createScriptProcessor === "function") {
        const processor = audioCtx.createScriptProcessor(4096, 1, 1);
        const mute = audioCtx.createGain();
        mute.gain.value = 0;
        processor.onaudioprocess = (ev) => {
          if (active !== session || session.cancelled) return;
          const handle = session.liveStream;
          if (!handle || handle.unsupported || handle.failed) return;
          const input = ev.inputBuffer.getChannelData(0);
          const pcm = downsampleToPcm16(input, audioCtx.sampleRate, 16_000);
          if (pcm.length === 0) return;
          session.pcmBuffer.push(pcm);
          session.pcmSamples += pcm.length;
          // Send ~250ms (4000 samples @ 16kHz) frames for low latency + minimal WebSocket overhead.
          if (session.pcmSamples >= 4000) {
            flushPcmBuffer(session);
          }
        };
        source.connect(processor);
        processor.connect(mute);
        mute.connect(audioCtx.destination);
        session.processor = processor;
      }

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
        const preview = session.liveStream?.partialText ? hudPreview(session.liveStream.partialText) : "Listening";
        emit({ phase: "listening", level, durationMs: Date.now() - startedAt, appName: options.appName, detail: preview });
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
  emit({ phase: "listening", level: 0.1, durationMs: 0, appName: options.appName, detail: "Listening", partialText: undefined, streaming: false, lastError: undefined });
}

export async function cancelDictation(): Promise<void> {
  const session = active;
  if (!session) return;
  active = undefined;
  session.cancelled = true;
  if (session.liveStream) {
    try {
      if (session.liveStream.ws.readyState === WebSocket.OPEN) session.liveStream.ws.send(JSON.stringify({ type: "cancel" }));
      session.liveStream.ws.close();
    } catch { /* ignore */ }
    session.liveStream.resolveDone(null);
  }
  try {
    if (session.recorder.state !== "inactive") session.recorder.stop();
  } catch { /* ignore */ }
  cleanupAudio(session);
  const desktop = getDesktopBridge()?.dictation;
  if (session.spooled && desktop) {
    void session.spoolQueue.finally(() => { void desktop.deleteSpool(session.id).catch(() => {}); });
  }
  emit({ phase: "idle", level: 0, durationMs: 0, detail: undefined, partialText: undefined, streaming: false });
}

async function finishLiveStream(session: ActiveSession, durationMs: number): Promise<StreamTranscriptResult | null> {
  const handle = session.liveStream;
  if (!handle || handle.unsupported || handle.failed || !handle.ready || handle.sentFrames === 0) {
    try { handle?.ws.close(); } catch { /* ignore */ }
    return null;
  }
  flushPcmBuffer(session);
  if (handle.ws.readyState !== WebSocket.OPEN) return null;
  try {
    handle.ws.send(JSON.stringify({ type: "stop", durationMs }));
  } catch {
    return null;
  }
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 15_000));
  const result = await Promise.race([handle.donePromise, timeout]);
  try { handle.ws.close(); } catch { /* ignore */ }
  return result;
}

export async function stopDictation(): Promise<void> {
  const session = active;
  if (!session) return;
  active = undefined;

  const durationMs = Math.max(0, Date.now() - session.startedAt);
  emit({ phase: "transcribing", level: 0, durationMs, detail: session.liveStream?.ready ? "Finalizing…" : "Transcribing…" });

  // Flush final buffered PCM samples before stopping the audio context.
  flushPcmBuffer(session);

  await new Promise<void>((resolve) => {
    if (session.recorder.state === "inactive") return resolve();
    session.recorder.addEventListener("stop", () => resolve(), { once: true });
    try { session.recorder.stop(); } catch { resolve(); }
  });
  cleanupAudio(session);
  if (session.cancelled) return;

  // Always finalize the local disk spool in parallel so crash recovery stays intact even when streaming succeeds.
  await session.spoolQueue;
  const desktop = getDesktopBridge()?.dictation;
  let audioBase64 = "";
  let audioPath = session.audioPath;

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

  try {
    if (!cachedConfig) {
      try { cachedConfig = (await useHelmStore.getState().callSystem("dictation.get", {})).config; } catch { /* defaults */ }
    }
    if (cachedConfig?.polish !== false) {
      emit({ phase: "polishing", durationMs, level: 0, detail: session.liveStream?.ready ? "Polishing…" : "Transcribing & polishing…" });
    }

    // 1. Prefer the live-streamed transcript if active and healthy.
    const streamed = await finishLiveStream(session, durationMs);

    // 2. Otherwise seamlessly fall back to batch transcription from the crash-safe disk spool.
    let result: StreamTranscriptResult;
    if (streamed) {
      result = streamed;
    } else {
      if (!audioBase64) {
        emit({ phase: "idle", durationMs: 0, level: 0, partialText: undefined, streaming: false });
        return;
      }
      result = await useHelmStore.getState().callSystem("dictation.transcribe", {
        entryId: session.id,
        audioBase64,
        mimeType: session.mimeType,
        durationMs,
        ...(session.appName && { appName: session.appName }),
        ...(audioPath && { audioPath }),
      });
    }

    if (session.spooled && desktop) {
      void desktop.markSpool({ id: session.id, status: "completed", text: result.text, rawText: result.rawText }).catch(() => {});
    }
    if (!result.text.trim()) {
      emit({ phase: "done", durationMs, level: 0, detail: "No speech detected", partialText: undefined, streaming: false, lastError: undefined });
      return;
    }

    if (session.onText) {
      session.onText(result.text);
      emit({ phase: "done", durationMs, level: 0, detail: "Inserted", partialText: undefined, streaming: false, lastError: undefined });
      return;
    }

    if (desktop) {
      const inserted = await desktop.insertText({
        text: result.text,
        autoPaste: cachedConfig?.autoPaste ?? true,
        restoreClipboard: cachedConfig?.restoreClipboard ?? true,
      });
      if (inserted.mode === "pasted") {
        emit({ phase: "done", durationMs, level: 0, detail: "Pasted", partialText: undefined, streaming: false, lastError: undefined });
      } else if (inserted.needsAccessibility) {
        emit({ phase: "done", durationMs, level: 0, detail: "Copied · Enable Accessibility to paste", partialText: undefined, streaming: false, lastError: undefined });
        useHelmStore.getState().notify("Transcript copied. Enable Accessibility in Settings → Dictation for auto-paste.");
      } else {
        emit({ phase: "done", durationMs, level: 0, detail: "Copied to clipboard", partialText: undefined, streaming: false, lastError: undefined });
      }
    } else if (typeof navigator !== "undefined" && navigator.clipboard) {
      await navigator.clipboard.writeText(result.text);
      emit({ phase: "done", durationMs, level: 0, detail: "Copied to clipboard", partialText: undefined, streaming: false, lastError: undefined });
      useHelmStore.getState().notify("Dictation copied to clipboard");
    }
  } catch (error) {
    const message = errorText(error);
    if (session.spooled && desktop) {
      void desktop.markSpool({ id: session.id, status: "failed", error: message }).catch(() => {});
    }
    emit({
      phase: "error",
      durationMs,
      level: 0,
      detail: session.spooled ? "Saved locally · Retry in Dictation" : "Transcription failed",
      partialText: undefined,
      streaming: false,
      lastError: { message, at: new Date().toISOString(), ...(session.spooled && { spoolId: session.id }) },
    });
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
  clearDictationError();
  return result.text;
}
