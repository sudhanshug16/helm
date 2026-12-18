import type { AgentRole, DictationConfig, DictationEngine, Thread, ThreadId } from "@helm/protocol";
import {
  getDesktopBridge, type DesktopDictationHudState, type DesktopDictationMicState, type DesktopDictationMode, type DesktopShortcutRegistration,
} from "./desktop-bridge";
import { captureTalkContext, type TalkContextSnapshot } from "./activity-sharing";
import type { OsFocusInfo } from "./activity-tracker";
import {
  enumerateLiveAudioInputs, readMicProfiles, resolveActiveDictationMic, shortMicLabel,
  type ActiveDictationMic, type AudioInputDevice, type TemporaryMicOverride,
} from "./mic-profiles";
import { noteDiagnostic } from "./renderer-diagnostics";
import {
  compactSpeechForUpload, concatPcm16, downsampleTo16k, encodeWavBase64, pcm16Rms, PCM_SAMPLE_RATE, wavByteLength,
} from "./dictation-audio";
import { formatTalkToAgentMessage } from "./talk-context";
import { applyEvent, defaultRoleOf, errorText, isMethodMissing, upsert, useHelmStore } from "../store/useHelmStore";

/** `dictate` = Dictate & Paste at the cursor; `agent` = Talk to Agent (voice handoff to an agent thread). */
export type DictationMode = DesktopDictationMode;
export type DictationHotkeyAction = "toggle" | "start" | "stop";

export interface DictationErrorInfo {
  message: string;
  at: string;
  spoolId?: string;
  /** Message (transcript + view context) of a Talk to Agent handoff that failed to send (offer "Send again" without re-recording). */
  agentText?: string;
}

export interface DictationLiveState {
  phase: DesktopDictationHudState["phase"];
  /** Which voice mode the current / last session ran in. */
  mode: DictationMode;
  /** Target agent name while in `agent` mode. */
  target?: string;
  durationMs: number;
  level: number;
  appName?: string;
  activeMicLabel?: string;
  detail?: string;
  partialText?: string;
  streaming?: boolean;
  lastError?: DictationErrorInfo;
  /** Mic switcher state shown on the Dictation Pill. */
  mic?: DesktopDictationMicState;
}

type Listener = (state: DictationLiveState) => void;

const listeners = new Set<Listener>();
let state: DictationLiveState = { phase: "idle", mode: "dictate", durationMs: 0, level: 0 };

function emit(next: Partial<DictationLiveState>) {
  state = { ...state, ...next };
  getDesktopBridge()?.dictation?.updateHud({
    phase: state.phase,
    level: state.level,
    durationMs: state.durationMs,
    detail: state.detail,
    mode: state.mode,
    ...(state.mode === "agent" && state.target && { target: state.target }),
    ...(state.mic && { mic: state.mic }),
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

/** Tail window kept open after pressing Stop so trailing words & OS mic buffers are never clipped. */
export const STOP_TAIL_DRAIN_MS = 380;
/** Shorter tail drain when the meter shows the speaker already went quiet (nothing left in flight). */
export const ADAPTIVE_TAIL_DRAIN_MS = 80;
/** Meter RMS (0..1) counted as speech for the adaptive tail drain and pause-chunking VAD. */
export const SPEECH_RMS_THRESHOLD = 0.015;
/** Quiet this long before Stop = use the adaptive (short) tail drain. */
const ADAPTIVE_DRAIN_QUIET_MS = 180;
/** PCM capture cap (120s at 16kHz); beyond it the WebM/Opus recording is used as-is. */
export const MAX_PCM_SAMPLES = 120 * PCM_SAMPLE_RATE;
/** VAD pause-chunking: speech accumulated before a pause may close a chunk. */
export const CHUNK_MIN_SPEECH_MS = 3500;
/** VAD pause-chunking: continuous silence that counts as a sentence / clause pause. */
export const CHUNK_PAUSE_MS = 650;
const MAX_CHUNK_JOBS = 20;
const MIN_CHUNK_SPEECH_MS = 400;
const MIN_TAIL_SPEECH_MS = 150;
const MAX_COMPACT_WAV_BYTES = 700 * 1024;

/** Tail drain for Stop: explicit value wins; else short when the meter saw the speaker already quiet. */
export function resolveTailDrainMs(
  session: { meterSawSample?: boolean; lastSpeechAt?: number },
  explicit?: number,
  now = Date.now(),
): number {
  if (explicit !== undefined) return Math.max(0, explicit);
  if (session.meterSawSample && now - (session.lastSpeechAt ?? 0) >= ADAPTIVE_DRAIN_QUIET_MS) return ADAPTIVE_TAIL_DRAIN_MS;
  return STOP_TAIL_DRAIN_MS;
}

interface StreamTranscriptResult {
  text: string;
  rawText: string;
  provider?: string;
  polished?: boolean;
  latencyMs?: number;
}

interface ChunkOutcome {
  ok: boolean;
  result?: StreamTranscriptResult;
}

interface ActiveSession {
  id: string;
  mode: DictationMode;
  /** Target agent name (agent mode). */
  target?: string;
  mimeType: string;
  startedAt: number;
  appName?: string;
  /** Talk to Agent: what the owner was looking at when recording started (sharing on). */
  talkContext?: TalkContextSnapshot;
  audioPath?: string;
  onText?: (text: string) => void;
  recorder: MediaRecorder;
  /** The mic currently feeding the recording (replaced by a mid-recording switch). */
  stream: MediaStream;
  /** Device behind `stream` (`undefined` = OS default whose id is unknown). */
  deviceId?: string;
  deviceLabel?: string;
  /** Web Audio graph: mic source → analyser (HUD bars) + destination (MediaRecorder), when available. */
  graph?: AudioGraph;
  /** Mic switches / disconnect fallbacks, one at a time. */
  micQueue: Promise<unknown>;
  /** Short HUD note (e.g. a failed switch) until `noteUntil`. */
  note?: string;
  noteUntil?: number;
  removeDeviceListener?: () => void;
  meterTimer?: ReturnType<typeof setInterval>;
  chunks: Blob[];
  spoolQueue: Promise<unknown>;
  spooled: boolean;
  stopping: boolean;
  cancelled: boolean;
  /** Meter loop saw at least one sample (adaptive tail drain is trustworthy). */
  meterSawSample?: boolean;
  /** Last meter tick at or above `SPEECH_RMS_THRESHOLD`. */
  lastSpeechAt?: number;
  /** Mono 16kHz PCM tap (absent when Web Audio lacks ScriptProcessorNode). */
  pcmTap?: { disconnect(): void };
  /** All captured 16kHz PCM (until `pcmOverflow`). */
  pcmChunks: Int16Array[];
  pcmSamples: number;
  /** Exceeded `MAX_PCM_SAMPLES`: PCM + chunk results are ignored; the WebM recording is transcribed. */
  pcmOverflow: boolean;
  /** PCM since the last background chunk flush. */
  pendingPcm: Int16Array[];
  pendingSpeechMs: number;
  silenceStreakMs: number;
  /** VAD pause-chunked background pre-transcription is on for this session. */
  chunking: boolean;
  /** Chunks were transcribed without polish; `dictation.finalize` polishes the joined text once. */
  chunkRawOnly: boolean;
  chunkJobs: Array<Promise<ChunkOutcome>>;
  chunkTexts: Array<string | undefined>;
  /** Background `finishSpool` started on Stop; spool status updates queue behind it. */
  spoolFinish?: Promise<{ audioBase64: string; audioPath?: string } | undefined>;
}

let active: ActiveSession | undefined;
let cachedConfig: DictationConfig | undefined;
/** Engine the pod resolved last time `dictation.get` was read here (`auto` → concrete provider). */
let cachedActiveProvider: DictationEngine | undefined;
let lastShortcutRegistration: DesktopShortcutRegistration | undefined;

/** Result of the most recent global hotkey sync (e.g. a missing Input Monitoring permission for Right Option). */
export function getLastShortcutRegistration(): DesktopShortcutRegistration | undefined {
  return lastShortcutRegistration;
}

/** Keep the latest dictation config synced with the Electron global shortcut. */
export async function syncDictationShortcut(config?: DictationConfig): Promise<DesktopShortcutRegistration | undefined> {
  const desktop = getDesktopBridge()?.dictation;
  if (!desktop) return undefined;
  let cfg = config;
  if (!cfg) {
    try {
      const res = await useHelmStore.getState().callSystem("dictation.get", {});
      cfg = res.config;
      cachedActiveProvider = res.status.activeProvider;
    } catch {
      return undefined;
    }
  }
  cachedConfig = cfg;
  const result = await desktop.configureShortcut({ enabled: cfg.enabled, shortcut: cfg.shortcut });
  lastShortcutRegistration = result;
  return result;
}

export function setCachedDictationConfig(config: DictationConfig): void {
  cachedConfig = config;
}

/** Latest dictation config seen by this window (hotkeys, Talk to Agent target), if loaded. */
export function getCachedDictationConfig(): DictationConfig | undefined {
  return cachedConfig;
}

/* ------------------------- Talk to Agent handoff ------------------------- */

/** Voice handoff target: Helm, the one agent. */
export function resolveVoiceAgent(snapshot: Parameters<typeof defaultRoleOf>[0]): AgentRole | undefined {
  return defaultRoleOf(snapshot);
}

/** Helm's main thread, else the most recently active side chat (never archived, task or hidden threads). */
export function pickVoiceAgentThread(threads: readonly Thread[]): Thread | undefined {
  const open = threads.filter((thread) => thread.status !== "archived" && thread.kind !== "task_thread" && thread.kind !== "system_internal" && !thread.handoff);
  return open.find((thread) => thread.kind === "role_main")
    ?? [...open].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
}

/**
 * Send a dictated transcript to an agent thread (creating a "Voice handoff" chat if the agent has none)
 * and wake the agent. Never touches the clipboard or pastes.
 */
export async function sendVoiceToAgent(
  text: string,
  options: { openOnSend?: boolean } = {},
): Promise<{ role: AgentRole; threadId: ThreadId; created: boolean }> {
  const content = text.trim();
  if (!content) throw new Error("Nothing to send — no speech was detected.");
  const store = useHelmStore.getState();
  const role = resolveVoiceAgent(store);
  if (!role) throw new Error("Helm is not set up yet — set up Helm's model first.");
  let threadId = pickVoiceAgentThread(store.threads)?.id;
  let created = false;
  if (!threadId) {
    const { thread } = await store.call("threads.create", { kind: "side_chat", title: "Voice handoff" });
    useHelmStore.setState((current) => ({ threads: upsert(current.threads, thread) }));
    threadId = thread.id;
    created = true;
  }
  const { message } = await store.call("threads.send", { threadId, content, wake: true });
  useHelmStore.setState((current) => applyEvent(current, { type: "message.created", message }));
  if (options.openOnSend) {
    useHelmStore.getState().openThread(threadId);
    await getDesktopBridge()?.dictation?.focusMainWindow?.().catch(() => {});
  }
  return { role, threadId, created };
}

/** Re-send a transcript whose Talk to Agent handoff failed (from the error banner). */
export async function resendVoiceToAgent(text: string): Promise<string> {
  const sent = await sendVoiceToAgent(text, { openOnSend: cachedConfig?.agentOpenOnSend });
  clearDictationError();
  useHelmStore.getState().notify(`Sent to ${sent.role.name}`);
  return sent.role.name;
}

function stopTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) {
    try { track.stop(); } catch { /* ignore */ }
  }
}

function cleanupAudio(session: ActiveSession) {
  if (session.meterTimer) clearInterval(session.meterTimer);
  try { session.pcmTap?.disconnect(); } catch { /* ignore */ }
  session.pcmTap = undefined;
  session.removeDeviceListener?.();
  session.removeDeviceListener = undefined;
  stopTracks(session.stream);
  try { session.graph?.source.disconnect(); } catch { /* ignore */ }
  try { void session.graph?.ctx.close().catch(() => {}); } catch { /* ignore */ }
}

/* --------------------- microphone graph & hot-switching --------------------- */

interface AudioGraph {
  ctx: AudioContext;
  source: MediaStreamAudioSourceNode;
  analyser: AnalyserNode;
  /** Feeds MediaRecorder; absent = record the mic stream directly (no mid-recording switch). */
  destination?: MediaStreamAudioDestinationNode;
}

type AudioContextCtor = new (options?: AudioContextOptions & { sinkId?: unknown }) => AudioContext;

function audioContextCtor(): AudioContextCtor | undefined {
  const g = globalThis as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  return g.AudioContext ?? g.webkitAudioContext;
}

function newAudioContext(AudioCtx: AudioContextCtor): AudioContext {
  // No output device: capture keeps running when the system output moves (e.g. headphones connect).
  try { return new AudioCtx({ sinkId: { type: "none" } }); } catch { return new AudioCtx(); }
}

/**
 * mic → analyser (+ → MediaStreamAudioDestinationNode). Recording from the destination's stream
 * lets a mid-recording mic switch swap only the source node: the MediaRecorder, its container
 * header and the disk spool keep going. Falls back to metering only (`destination` unset) when
 * Web Audio lacks the node or the context will not run, and to `undefined` without Web Audio.
 */
async function createAudioGraph(stream: MediaStream): Promise<AudioGraph | undefined> {
  const AudioCtx = audioContextCtor();
  if (!AudioCtx) return undefined;
  let ctx: AudioContext | undefined;
  try {
    ctx = newAudioContext(AudioCtx);
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);
    const graph: AudioGraph = { ctx, source, analyser };
    if (typeof ctx.createMediaStreamDestination === "function") {
      try {
        const destination = ctx.createMediaStreamDestination();
        try { destination.channelCount = 1; destination.channelCountMode = "explicit"; } catch { /* keep defaults */ }
        source.connect(destination);
        if (ctx.state !== "running") {
          await Promise.race([ctx.resume().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 600))]);
        }
        // A suspended context would record silence: record the mic directly instead.
        if (ctx.state === "running") graph.destination = destination;
        else try { source.disconnect(destination); } catch { /* ignore */ }
      } catch { /* metering only */ }
    }
    return graph;
  } catch {
    try { void ctx?.close().catch(() => {}); } catch { /* ignore */ }
    return undefined;
  }
}

/**
 * Mono PCM tap off the analyser (a pass-through node, so mid-recording mic swaps keep feeding it):
 * analyser → ScriptProcessor → zero-gain → ctx.destination (Chromium only clocks connected processors).
 * Returns `undefined` when Web Audio lacks the nodes; recording then stays MediaRecorder-only.
 */
function attachPcmTap(graph: AudioGraph, onFrame: (pcm: Int16Array) => void): { disconnect(): void } | undefined {
  const ctx = graph.ctx as AudioContext & { createScriptProcessor?: AudioContext["createScriptProcessor"] };
  if (typeof ctx.createScriptProcessor !== "function" || typeof ctx.createGain !== "function") return undefined;
  try {
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    const mute = ctx.createGain();
    mute.gain.value = 0;
    const rate = ctx.sampleRate || 48_000;
    processor.onaudioprocess = (event) => {
      try {
        const pcm = downsampleTo16k(event.inputBuffer.getChannelData(0), rate);
        if (pcm.length > 0) onFrame(pcm);
      } catch { /* ignore a bad frame */ }
    };
    graph.analyser.connect(processor);
    processor.connect(mute);
    mute.connect(ctx.destination);
    return {
      disconnect() {
        processor.onaudioprocess = null;
        try { graph.analyser.disconnect(processor); } catch { /* ignore */ }
        try { processor.disconnect(); } catch { /* ignore */ }
        try { mute.disconnect(); } catch { /* ignore */ }
      },
    };
  } catch {
    return undefined;
  }
}

/** Background pre-transcription only for cloud engines (local ones gain nothing and may be single-threaded). */
function chunkingEnabled(config: DictationConfig | undefined): boolean {
  const provider = config?.provider;
  if (provider === "local-cli" || provider === "local-http") return false;
  if (provider === "auto" && (cachedActiveProvider === "local-cli" || cachedActiveProvider === "local-http")) return false;
  return true;
}

/** Chunks go out raw when a final polish pass will run (everything but single-pass Gemini). */
function chunksNeedFinalPolish(config: DictationConfig | undefined): boolean {
  if (config?.polish === false) return false;
  const engine = config?.provider && config.provider !== "auto" ? config.provider : cachedActiveProvider;
  return engine !== "gemini";
}

const DICTATION_ENGINES: readonly DictationEngine[] = ["sarvam", "groq", "openai", "gemini", "local-http", "local-cli"];

/** Incoming 16kHz PCM frame: keep it, and close a chunk at a natural pause during recording. */
function onPcmFrame(session: ActiveSession, pcm: Int16Array): void {
  if (active !== session || session.cancelled || session.pcmOverflow) return;
  if (session.pcmSamples + pcm.length > MAX_PCM_SAMPLES) {
    session.pcmOverflow = true;
    session.pcmChunks = [];
    session.pendingPcm = [];
    return;
  }
  session.pcmChunks.push(pcm);
  session.pcmSamples += pcm.length;
  session.pendingPcm.push(pcm);
  const frameMs = (pcm.length / PCM_SAMPLE_RATE) * 1000;
  if (pcm16Rms(pcm) >= SPEECH_RMS_THRESHOLD) {
    session.pendingSpeechMs += frameMs;
    session.silenceStreakMs = 0;
  } else {
    session.silenceStreakMs += frameMs;
  }
  if (
    session.chunking && !session.stopping
    && session.pendingSpeechMs >= CHUNK_MIN_SPEECH_MS
    && session.silenceStreakMs >= CHUNK_PAUSE_MS
    && session.chunkJobs.length < MAX_CHUNK_JOBS
  ) {
    flushChunk(session, MIN_CHUNK_SPEECH_MS);
  }
}

/** Compact the pending PCM and pre-transcribe it in the background (no history; finalized on Stop). */
function flushChunk(session: ActiveSession, minSpeechMs: number): boolean {
  const segment = concatPcm16(session.pendingPcm);
  session.pendingPcm = [];
  session.pendingSpeechMs = 0;
  session.silenceStreakMs = 0;
  if (segment.length === 0) return false;
  const compacted = compactSpeechForUpload(segment);
  if (compacted.speechMs < minSpeechMs || compacted.pcm.length === 0) return false;
  const index = session.chunkJobs.length;
  session.chunkTexts.push(undefined);
  let call: Promise<StreamTranscriptResult>;
  try {
    call = useHelmStore.getState().callSystem("dictation.transcribe", {
      audioBase64: encodeWavBase64(compacted.pcm),
      mimeType: "audio/wav",
      durationMs: Math.max(0, Math.round(compacted.compactedMs)),
      skipHistory: true,
      ...(session.chunkRawOnly ? { rawOnly: true } : {}),
      ...(session.appName && { appName: session.appName }),
    });
  } catch (error) {
    call = Promise.reject(error);
  }
  const job = call.then(
    (result): ChunkOutcome => {
      if (!session.cancelled) {
        session.chunkTexts[index] = result.text;
        // Live progress while still recording: the in-order prefix of finished chunks.
        if (active === session && !session.stopping) {
          const done: string[] = [];
          for (const text of session.chunkTexts) {
            if (text === undefined) break;
            if (text.trim()) done.push(text.trim());
          }
          if (done.length > 0) emit({ partialText: done.join(" ") });
        }
      }
      return { ok: true, result };
    },
    (): ChunkOutcome => ({ ok: false }),
  );
  session.chunkJobs.push(job);
  return true;
}

function micConstraints(deviceId?: string): MediaTrackConstraints {
  const rawCapture = cachedConfig?.rawCapture !== false;
  return {
    ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
    channelCount: { ideal: 1 },
    echoCancellation: !rawCapture,
    noiseSuppression: !rawCapture,
    autoGainControl: !rawCapture,
  };
}

/** In-memory temporary mic override (never written to the saved mic profiles). */
let temporaryMic: TemporaryMicOverride | null = null;
/** Last enumerated live inputs (`undefined` until enumerated once). */
let knownDevices: AudioInputDevice[] | undefined;

function resolveMicChoice(devices: readonly AudioInputDevice[] = knownDevices ?? []): ActiveDictationMic {
  return resolveActiveDictationMic(devices, readMicProfiles(), temporaryMic);
}

async function refreshKnownDevices(): Promise<AudioInputDevice[]> {
  try {
    knownDevices = await enumerateLiveAudioInputs();
  } catch { /* keep the last list */ }
  return knownDevices ?? [];
}

/**
 * Set (or with `null`, clear) the temporary mic for Dictation. In memory only: the saved setup default
 * in `mic-profiles.ts` is untouched. Picking the setup default itself clears the override. Returns the
 * override now in effect.
 */
export function setTemporaryMic(deviceId: string | null, devices: readonly AudioInputDevice[] = knownDevices ?? []): TemporaryMicOverride | null {
  if (!deviceId) {
    temporaryMic = null;
    return null;
  }
  const device = devices.find((d) => d.deviceId === deviceId);
  const candidate = { deviceId, label: device?.label ?? (temporaryMic?.deviceId === deviceId ? temporaryMic.label : "") };
  temporaryMic = resolveActiveDictationMic(devices, readMicProfiles(), candidate).override;
  return temporaryMic;
}

/**
 * The temporary mic override, if its device is still connected (checked against `devices`, else the
 * last enumerated inputs). A disconnected override is cleared, so Dictation falls back to the setup default.
 */
export function getTemporaryMic(devices: readonly AudioInputDevice[] | undefined = knownDevices): TemporaryMicOverride | null {
  if (!temporaryMic || !devices) return temporaryMic;
  temporaryMic = resolveActiveDictationMic(devices, readMicProfiles(), temporaryMic).override;
  return temporaryMic;
}

function buildMicState(extra: { switching?: boolean; error?: string } = {}): DesktopDictationMicState {
  const devices = knownDevices ?? [];
  const choice = resolveMicChoice(devices);
  const session = active;
  const activeId = session ? session.deviceId : choice.device?.deviceId;
  const activeLabel = session
    ? (session.deviceLabel ?? devices.find((d) => d.deviceId === activeId)?.label)
    : choice.device?.label;
  return {
    ...(activeId && { activeId }),
    ...(activeLabel && { activeLabel }),
    ...(choice.defaultDevice && { defaultId: choice.defaultDevice.deviceId }),
    isTemporary: Boolean(temporaryMic && activeId && temporaryMic.deviceId === activeId),
    ...(extra.switching && { switching: true }),
    ...(extra.error && { error: extra.error }),
    devices: devices.map(({ deviceId, label }) => ({ deviceId, label })),
  };
}

function emitMic(extra: { switching?: boolean; error?: string } = {}): void {
  const mic = buildMicState(extra);
  emit({ mic, activeMicLabel: mic.activeLabel ?? state.activeMicLabel });
}

function noteOnHud(session: ActiveSession, note: string): void {
  session.note = note;
  session.noteUntil = Date.now() + 3500;
}

function watchMicEnded(session: ActiveSession, stream: MediaStream): void {
  for (const track of stream.getAudioTracks()) {
    track.addEventListener("ended", () => {
      if (active !== session || session.stopping || session.cancelled || session.stream !== stream) return;
      void enqueueMic(session, () => recoverFromEndedMic(session, stream));
    });
  }
}

function enqueueMic(session: ActiveSession, task: () => Promise<void>): Promise<void> {
  const run = session.micQueue.then(task, task);
  session.micQueue = run.catch(() => {});
  return run;
}

/** Open `deviceId` (undefined = OS default) and swap it into the live graph; the recorder never stops. */
async function hotSwapMic(session: ActiveSession, deviceId: string | undefined): Promise<boolean> {
  const graph = session.graph;
  if (!graph?.destination) return false;
  const next = await navigator.mediaDevices.getUserMedia({ audio: micConstraints(deviceId) });
  if (active !== session || session.stopping || session.cancelled) {
    stopTracks(next);
    return false;
  }
  const source = graph.ctx.createMediaStreamSource(next);
  // Connect the new mic before dropping the old one so the recording has no gap.
  source.connect(graph.analyser);
  source.connect(graph.destination);
  try { graph.source.disconnect(); } catch { /* ignore */ }
  const previous = session.stream;
  graph.source = source;
  session.stream = next;
  const track = next.getAudioTracks()[0];
  session.deviceId = track?.getSettings?.().deviceId || deviceId;
  session.deviceLabel = track?.label || (knownDevices ?? []).find((d) => d.deviceId === session.deviceId)?.label;
  watchMicEnded(session, next);
  stopTracks(previous);
  noteDiagnostic("dictation", "mic switched mid-recording", { temporary: Boolean(temporaryMic) });
  return true;
}

/** The recording mic went away: fall back to the setup default and keep recording, else finish & save. */
async function recoverFromEndedMic(session: ActiveSession, stream: MediaStream): Promise<void> {
  if (active !== session || session.stopping || session.cancelled || session.stream !== stream) return;
  if (session.graph?.destination) {
    await refreshKnownDevices();
    if (temporaryMic && temporaryMic.deviceId === session.deviceId) temporaryMic = null;
    const choice = resolveMicChoice();
    const target = choice.device?.deviceId;
    if (target !== session.deviceId) {
      try {
        if (await hotSwapMic(session, target)) {
          const name = shortMicLabel(session.deviceLabel ?? "default mic");
          noteOnHud(session, `Mic disconnected · using ${name}`);
          emitMic();
          useHelmStore.getState().notify(`Microphone disconnected — switched to ${name}. Still recording.`);
          return;
        }
      } catch { /* finish & save below */ }
    }
  }
  if (active === session && !session.stopping && !session.cancelled) {
    useHelmStore.getState().notify("Microphone disconnected — finishing & saving your recording.");
    void stopDictation({ tailDrainMs: 0 });
  }
}

/** Re-enumerate inputs (pill list opened / `devicechange`); a disconnected temporary mic falls back. */
export async function refreshDictationMics(): Promise<void> {
  const had = temporaryMic;
  await refreshKnownDevices();
  const choice = resolveMicChoice();
  temporaryMic = choice.override;
  const session = active;
  if (session && !session.stopping && had && choice.overrideDisconnected && session.deviceId === had.deviceId && session.graph?.destination) {
    // The `ended` handler usually gets here first; this covers devices that vanish without ending the track.
    await enqueueMic(session, async () => {
      if (active !== session || session.stopping || session.deviceId !== had.deviceId) return;
      try { await hotSwapMic(session, resolveMicChoice().device?.deviceId); } catch { /* the ended handler will finish & save */ }
    });
  }
  if (session || state.phase === "listening") emitMic();
}

/**
 * Switch the Dictation mic from the pill (`null` = back to the setup default). Mid-recording, the new mic
 * is hot-swapped into the same recording; if it fails to open, the previous mic keeps recording.
 */
export async function switchDictationMic(deviceId: string | null): Promise<void> {
  const previousOverride = temporaryMic;
  await refreshKnownDevices();
  setTemporaryMic(deviceId);
  const session = active;
  if (!session || session.stopping) {
    emitMic();
    return;
  }
  await enqueueMic(session, async () => {
    if (active !== session || session.stopping) return;
    const target = resolveMicChoice().device;
    if (target?.deviceId === session.deviceId) {
      emitMic();
      return;
    }
    if (!session.graph?.destination) {
      noteOnHud(session, "New mic applies to your next dictation");
      emitMic();
      return;
    }
    emitMic({ switching: true });
    try {
      await hotSwapMic(session, target?.deviceId);
      emitMic();
    } catch (error) {
      temporaryMic = previousOverride;
      const wanted = shortMicLabel(target?.label ?? "that mic");
      const current = shortMicLabel(session.deviceLabel ?? "current mic");
      noteOnHud(session, `Couldn't open ${wanted} · still on ${current}`);
      noteDiagnostic("dictation", "mic switch failed", { error: errorText(error) }, "warn");
      emitMic({ error: `Couldn't open ${wanted}` });
    }
  });
}

/**
 * Start or stop a crash-safe dictation session.
 * - While recording, 2-second Opus chunks are appended directly to disk (`~/.helm/dictation/recordings/`)
 *   so even a 10+ minute recording survives Wi-Fi disconnects, API timeouts, or app restarts.
 * - On stop, keeps capturing for a short tail-drain window (`STOP_TAIL_DRAIN_MS`) before stopping the
 *   mic so the last spoken words in the OS audio buffer are never clipped, then transcribes + polishes.
 */
export interface DictationStartOptions {
  appName?: string;
  onText?: (text: string) => void;
  /** `dictate` (default) pastes at the cursor; `agent` sends the transcript to an agent thread. */
  mode?: DictationMode;
  /** Talk to Agent: OS focus at hotkey time (from Electron). Omitted = Helm itself was focused. */
  osContext?: OsFocusInfo;
}

export async function toggleDictation(options: DictationStartOptions & { action?: DictationHotkeyAction } = {}): Promise<void> {
  const { action = "toggle", ...start } = options;
  // Either hotkey stops whatever is recording; we never run two sessions at once.
  if (action === "stop") {
    if (isDictationRecording()) await stopDictation();
    return;
  }
  if (active) {
    if (action === "toggle" && !active.stopping) await stopDictation();
    return;
  }
  if (state.phase === "transcribing" || state.phase === "polishing") return;
  await startDictation(start);
}

/** Whether a session is capturing audio right now (not yet stopping / transcribing). */
export function isDictationRecording(): boolean {
  return Boolean(active && !active.stopping);
}

/**
 * Global hotkey entry point. `toggle` for combos and quick single-modifier taps; `start` / `stop`
 * for push-to-talk holds (start only when idle, stop only while recording).
 */
export async function handleDictationHotkey(
  action: DictationHotkeyAction = "toggle",
  options: { appName?: string; mode?: DictationMode; osContext?: OsFocusInfo } = {},
): Promise<void> {
  return toggleDictation({ ...options, action });
}

export async function startDictation(options: DictationStartOptions = {}): Promise<void> {
  if (active) return;
  // Open the TLS connection to the STT provider while the user speaks (fire-and-forget).
  try { void useHelmStore.getState().callSystem("dictation.prewarm", {}).catch(() => {}); } catch { /* optional */ }
  if (!cachedConfig) {
    try {
      void useHelmStore.getState().callSystem("dictation.get", {}).then((res) => {
        cachedConfig ??= res.config;
        cachedActiveProvider = res.status.activeProvider;
      }, () => {});
    } catch { /* defaults */ }
  }
  const mode: DictationMode = options.mode === "agent" ? "agent" : "dictate";
  const target = mode === "agent" ? (resolveVoiceAgent(useHelmStore.getState())?.name ?? "agent") : undefined;
  const tag = { mode, target };
  // Snapshot the view now (hotkey time), before mic setup: that is what the owner means by "this".
  const talkContext = mode === "agent" ? captureTalkContext(options.osContext) : undefined;
  const listeningDetail = mode === "agent" ? `Listening for ${target}…` : "Listening";
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    const message = "Microphone recording is not available in this environment.";
    emit({ ...tag, phase: "error", detail: "Microphone unavailable", durationMs: 0, level: 0, lastError: { message, at: new Date().toISOString() } });
    useHelmStore.getState().notify(message);
    return;
  }

  const desktop = getDesktopBridge()?.dictation;
  let chosenDeviceId: string | undefined;
  let chosenMicLabel: string | undefined;
  try {
    const inputs = await enumerateLiveAudioInputs();
    knownDevices = inputs;
    if (inputs.length > 0) {
      // A still-connected temporary mic (picked on the pill) wins; a disconnected one falls back to the setup default.
      const choice = resolveMicChoice(inputs);
      temporaryMic = choice.override;
      const resolved = choice.resolved;
      if (!choice.isTemporary && resolved.missingPreferred && resolved.preferred) {
        const message = `Preferred microphone "${resolved.preferred.micLabel}" (${resolved.profileName ?? "saved setup"}) is disconnected. Pick a microphone in Settings → Dictation → Microphones or switch to Automatic.`;
        emit({
          ...tag,
          phase: "error",
          detail: "Preferred mic disconnected",
          durationMs: 0,
          level: 0,
          lastError: { message, at: new Date().toISOString() },
        });
        useHelmStore.getState().notify(message);
        return;
      }
      chosenDeviceId = choice.device?.deviceId;
      chosenMicLabel = choice.device?.label;
    }
  } catch {
    /* enumerateDevices optional before first permission grant */
  }

  const audioConstraints = micConstraints(chosenDeviceId);

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
  } catch (error) {
    // If exact deviceId became stale right before capture, retry once with default mic when not pinned to a missing profile.
    if (chosenDeviceId && error instanceof Error && error.name === "OverconstrainedError") {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: micConstraints() });
      } catch (retryErr) {
        const msg = errorText(retryErr);
        const message = `Microphone permission needed: ${msg}`;
        emit({ ...tag, phase: "error", detail: "Microphone access denied", durationMs: 0, level: 0, lastError: { message, at: new Date().toISOString() } });
        useHelmStore.getState().notify(message);
        return;
      }
    } else {
      const msg = errorText(error);
      const message = `Microphone permission needed: ${msg}`;
      emit({
        ...tag,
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
  const firstTrack = stream.getAudioTracks()[0];
  const actualMicLabel = firstTrack?.label || chosenMicLabel;
  const actualDeviceId = firstTrack?.getSettings?.().deviceId || chosenDeviceId;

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

  // Record through Web Audio when possible so the pill can switch mics mid-recording.
  const graph = await createAudioGraph(stream);
  const recordStream = graph?.destination?.stream ?? stream;
  let recorder: MediaRecorder;
  try {
    // 20kbps mono Opus: speech stays clear for STT and uploads ~40% smaller than 32kbps.
    recorder = new MediaRecorder(recordStream, { mimeType, audioBitsPerSecond: 20_000 });
  } catch {
    recorder = new MediaRecorder(recordStream);
  }

  const session: ActiveSession = {
    id,
    mode,
    target,
    mimeType: recorder.mimeType || mimeType,
    startedAt,
    appName: options.appName,
    ...(talkContext && { talkContext }),
    audioPath,
    onText: options.onText,
    recorder,
    stream,
    ...(actualDeviceId && { deviceId: actualDeviceId }),
    ...(actualMicLabel && { deviceLabel: actualMicLabel }),
    ...(graph && { graph }),
    micQueue: Promise.resolve(),
    chunks: [],
    spoolQueue: Promise.resolve(),
    spooled,
    stopping: false,
    cancelled: false,
    pcmChunks: [],
    pcmSamples: 0,
    pcmOverflow: false,
    pendingPcm: [],
    pendingSpeechMs: 0,
    silenceStreakMs: 0,
    chunking: chunkingEnabled(cachedConfig),
    chunkRawOnly: chunksNeedFinalPolish(cachedConfig),
    chunkJobs: [],
    chunkTexts: [],
  };
  active = session;
  if (graph) session.pcmTap = attachPcmTap(graph, (pcm) => onPcmFrame(session, pcm));
  emitMic();

  // Vaani safety rule: if the microphone disconnects mid-recording, switch back to the setup default when
  // the graph allows it, else stop cleanly and preserve spooled audio + text.
  watchMicEnded(session, stream);

  // Newly connected headphones show up in the pill's mic list; a disconnected temporary mic falls back.
  const mediaDevices = navigator.mediaDevices;
  if (typeof mediaDevices.addEventListener === "function") {
    const onDeviceChange = () => { void refreshDictationMics(); };
    mediaDevices.addEventListener("devicechange", onDeviceChange);
    session.removeDeviceListener = () => mediaDevices.removeEventListener?.("devicechange", onDeviceChange);
  }

  // Live audio-level metering for the floating HUD pill.
  try {
    if (graph) {
      const { analyser } = graph;
      const samples = new Uint8Array(analyser.fftSize);
      session.meterTimer = setInterval(() => {
        if (active !== session || session.stopping) return;
        analyser.getByteTimeDomainData(samples);
        let sum = 0;
        for (let i = 0; i < samples.length; i++) {
          const norm = (samples[i]! - 128) / 128;
          sum += norm * norm;
        }
        const rms = Math.sqrt(sum / samples.length);
        session.meterSawSample = true;
        if (rms >= SPEECH_RMS_THRESHOLD) session.lastSpeechAt = Date.now();
        const level = Math.min(1, rms * 4.5);
        const note = session.note && (session.noteUntil ?? 0) > Date.now() ? session.note : undefined;
        emit({ phase: "listening", level, durationMs: Date.now() - startedAt, appName: options.appName, detail: note ?? listeningDetail });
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
  emit({ ...tag, phase: "listening", level: 0.1, durationMs: 0, appName: options.appName, detail: listeningDetail, partialText: undefined, streaming: false, lastError: undefined });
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
  emit({ phase: "idle", level: 0, durationMs: 0, detail: undefined, partialText: undefined, streaming: false });
}

export async function stopDictation(options: { tailDrainMs?: number } = {}): Promise<void> {
  const session = active;
  if (!session || session.stopping) return;
  session.stopping = true;

  const initialDurationMs = Math.max(0, Date.now() - session.startedAt);
  emit({ phase: "transcribing", level: 0, durationMs: initialDurationMs, detail: "Finishing…" });

  // Keep mic + MediaRecorder capturing briefly after the Stop hotkey so trailing words in the OS
  // audio buffer are never clipped when the user hits Stop immediately after finishing a sentence
  // (shortened when the meter shows they already went quiet).
  const drainMs = resolveTailDrainMs(session, options.tailDrainMs);
  if (drainMs > 0 && session.recorder.state === "recording") {
    await new Promise<void>((resolve) => setTimeout(resolve, drainMs));
  }
  if (session.cancelled) {
    if (active === session) active = undefined;
    return;
  }
  if (active === session) active = undefined;
  const durationMs = Math.max(0, Date.now() - session.startedAt);

  await new Promise<void>((resolve) => {
    if (session.recorder.state === "inactive") return resolve();
    session.recorder.addEventListener("stop", () => resolve(), { once: true });
    try { session.recorder.stop(); } catch { resolve(); }
  });
  cleanupAudio(session);
  if (session.cancelled) return;

  // Transcribe from RAM; the crash-safe disk spool is finalized in the background, never in the way.
  const desktop = getDesktopBridge()?.dictation;
  const audioPath = session.audioPath;
  if (session.spooled && desktop) {
    session.spoolFinish = session.spoolQueue
      .then(() => desktop.finishSpool({ id: session.id, durationMs }))
      .then((finished) => ({ audioBase64: finished.audioBase64, audioPath: finished.spool.audioPath }), () => undefined);
  }
  const markSpool = (input: Parameters<NonNullable<typeof desktop>["markSpool"]>[0]) => {
    if (!session.spooled || !desktop) return;
    void (session.spoolFinish ?? Promise.resolve()).then(() => desktop.markSpool(input)).catch(() => {});
  };

  try {
    if (!cachedConfig) {
      try {
        const res = await useHelmStore.getState().callSystem("dictation.get", {});
        cachedConfig = res.config;
        cachedActiveProvider = res.status.activeProvider;
      } catch { /* defaults */ }
    }
    if (cachedConfig?.polish !== false) {
      emit({ phase: "polishing", durationMs, level: 0, detail: "Transcribing & polishing…" });
    } else {
      emit({ phase: "transcribing", durationMs, level: 0, detail: "Transcribing…" });
    }

    const transcribeStartedAt = Date.now();
    const transcribed = await transcribeSession(session, durationMs, audioPath);
    if (!transcribed) {
      emit({ phase: "idle", durationMs: 0, level: 0, partialText: undefined, streaming: false });
      return;
    }
    const { result } = transcribed;
    // Metadata only: transcript text never reaches diagnostics.
    noteDiagnostic("dictation", "transcribed", {
      mode: session.mode, durationMs, audioBytes: transcribed.audioBytes, roundTripMs: Date.now() - transcribeStartedAt,
      route: transcribed.route, ...(transcribed.chunks !== undefined && { chunks: transcribed.chunks }),
      provider: result.provider, model: cachedConfig?.model, polished: result.polished, latencyMs: result.latencyMs, textChars: result.text.length,
    });

    if (session.mode === "agent") {
      await handoffToAgent(session, result, durationMs);
      return;
    }

    markSpool({ id: session.id, status: "completed", text: result.text, rawText: result.rawText });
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
    noteDiagnostic("dictation", "transcription failed", { mode: session.mode, durationMs, error: message }, "warn");
    markSpool({ id: session.id, status: "failed", error: message });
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

interface SessionTranscript {
  result: StreamTranscriptResult;
  /** `chunks` = pause-chunked pre-transcription; `wav` = compacted PCM; `recording` = the WebM/Opus recording. */
  route: "chunks" | "wav" | "recording";
  audioBytes: number;
  chunks?: number;
}

/** The full WebM/Opus recording from RAM (disk spool readback only when RAM has nothing). */
async function fullRecordingBase64(session: ActiveSession): Promise<{ audioBase64: string; audioPath?: string }> {
  if (session.chunks.length > 0) {
    return { audioBase64: await blobToBase64(new Blob(session.chunks, { type: session.mimeType })) };
  }
  const finished = await session.spoolFinish;
  return { audioBase64: finished?.audioBase64 ?? "", ...(finished?.audioPath && { audioPath: finished.audioPath }) };
}

/**
 * Pick the fastest route: finalize pause-chunked pre-transcriptions; else send compacted 16kHz WAV;
 * else (or when any chunk failed) the full recording. `undefined` = no audio at all.
 */
async function transcribeSession(session: ActiveSession, durationMs: number, audioPath: string | undefined): Promise<SessionTranscript | undefined> {
  const callSystem = useHelmStore.getState().callSystem;
  const common = { entryId: session.id, ...(session.appName && { appName: session.appName }) };
  const usablePcm = !session.pcmOverflow && session.pcmSamples > 0;

  const transcribeRecording = async (): Promise<SessionTranscript | undefined> => {
    const full = await fullRecordingBase64(session);
    if (!full.audioBase64) return undefined;
    const path = full.audioPath ?? audioPath;
    const result = await callSystem("dictation.transcribe", {
      ...common,
      audioBase64: full.audioBase64,
      mimeType: session.mimeType,
      durationMs,
      ...(path && { audioPath: path }),
    });
    return { result, route: "recording", audioBytes: Math.floor(full.audioBase64.length * 0.75) };
  };

  if (session.chunkJobs.length > 0 && usablePcm) {
    // The tail since the last pause, then every chunk in order.
    flushChunk(session, MIN_TAIL_SPEECH_MS);
    const outcomes = await Promise.all(session.chunkJobs);
    const results = outcomes.map((outcome) => (outcome.ok ? outcome.result : undefined));
    const provider = results.find((r) => r && DICTATION_ENGINES.includes(r.provider as DictationEngine))?.provider as DictationEngine | undefined;
    if (provider && results.every(Boolean)) {
      const done = results as StreamTranscriptResult[];
      const alreadyPolished = done.every((r) => r.polished === true);
      const rawText = done.map((r) => (alreadyPolished ? r.text : r.rawText).trim()).filter(Boolean).join(" ");
      try {
        const result = await callSystem("dictation.finalize", {
          ...common,
          rawText,
          provider,
          durationMs,
          alreadyPolished,
          ...(audioPath && { audioPath }),
          mimeType: session.mimeType,
        });
        return { result, route: "chunks", audioBytes: 0, chunks: done.length };
      } catch (error) {
        noteDiagnostic("dictation", "chunk finalize failed; transcribing full recording", { methodMissing: isMethodMissing(error) }, "warn");
      }
    } else {
      noteDiagnostic("dictation", "chunk pre-transcription failed; transcribing full recording", { chunks: results.length }, "warn");
    }
    return transcribeRecording();
  }

  if (usablePcm) {
    const compacted = compactSpeechForUpload(concatPcm16(session.pcmChunks));
    const wavBytes = wavByteLength(compacted.pcm.length);
    if (
      compacted.speechMs >= MIN_TAIL_SPEECH_MS && compacted.pcm.length > 0
      && (compacted.compactedMs < compacted.originalMs * 0.9 || wavBytes < MAX_COMPACT_WAV_BYTES)
    ) {
      const result = await callSystem("dictation.transcribe", {
        ...common,
        audioBase64: encodeWavBase64(compacted.pcm),
        mimeType: "audio/wav",
        // Duration of the audio actually sent (Sarvam routes >28s clips to its slower batch API).
        durationMs: Math.max(0, Math.round(compacted.compactedMs)),
        ...(audioPath && { audioPath }),
      });
      return { result, route: "wav", audioBytes: wavBytes };
    }
  }
  return transcribeRecording();
}

/**
 * Talk to Agent: deliver the polished transcript to the agent thread instead of pasting. The spool is
 * only marked completed once the message is posted; a failed send keeps the audio + transcript recoverable.
 */
async function handoffToAgent(session: ActiveSession, result: StreamTranscriptResult, durationMs: number): Promise<void> {
  const desktop = getDesktopBridge()?.dictation;
  const markSpool = (status: "completed" | "failed", error?: string) => {
    if (session.spooled && desktop) {
      void (session.spoolFinish ?? Promise.resolve())
        .then(() => desktop.markSpool({ id: session.id, status, text: result.text, rawText: result.rawText, ...(error && { error }) }))
        .catch(() => {});
    }
  };
  const idle = { partialText: undefined, streaming: false } as const;
  if (!result.text.trim()) {
    markSpool("completed");
    emit({ ...idle, phase: "done", durationMs, level: 0, detail: "No speech detected", lastError: undefined });
    return;
  }
  const target = session.target ?? "agent";
  emit({ ...idle, phase: "transcribing", durationMs, level: 0, target, detail: `Sending to ${target}…` });
  const content = formatTalkToAgentMessage(result.text, session.talkContext?.view, session.talkContext?.recent);
  try {
    const sent = await sendVoiceToAgent(content, { openOnSend: cachedConfig?.agentOpenOnSend });
    markSpool("completed");
    emit({ ...idle, phase: "done", durationMs, level: 0, target: sent.role.name, detail: `Sent to ${sent.role.name} ✓`, lastError: undefined });
    useHelmStore.getState().notify(`Voice message sent to ${sent.role.name}`);
  } catch (error) {
    const message = `Couldn't send to ${target}: ${errorText(error)}`;
    markSpool("failed", message);
    emit({
      ...idle,
      phase: "error",
      durationMs,
      level: 0,
      detail: "Not sent · saved in Dictation",
      lastError: { message, at: new Date().toISOString(), agentText: content },
    });
    useHelmStore.getState().notify(`${message}. Your recording and transcript are saved in Settings → Dictation.`);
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
