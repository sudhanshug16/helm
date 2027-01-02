import androidControl, { type Subscription } from "@helm/android-control";
import {
  newId, type MessageId,
  type DaemonSystemOutput, type DictationConfig, type DictationConfigPatch, type DictationHistoryEntry, type DictationStatus,
} from "@helm/protocol";
import {
  AudioModule, RecordingPresets, requestRecordingPermissionsAsync, setAudioModeAsync,
  type AudioRecorder, type RecordingOptions,
} from "expo-audio";
import { File } from "expo-file-system";
import { Platform } from "react-native";
import type { AndroidBridge } from "./android-bridge";
import { localTimezone, PodRpcError, type PodClient } from "./pod-client";

export type DictationMode = "dictate" | "agent";
export type DictationPhase = "idle" | "recording" | "transcribing" | "sending" | "error";

export interface DictationSnapshot {
  phase: DictationPhase;
  mode: DictationMode;
  /** Live input level, 0..1. */
  level: number;
  durationMs: number;
  lastText?: string;
  lastProvider?: string;
  lastLatencyMs?: number;
  lastThreadId?: string;
  lastError?: string;
  /** True when the failure was a refused microphone permission (show a calm Settings prompt, not a red error). */
  permissionDenied?: boolean;
  /** A failed recording (or transcript awaiting agent handoff) is kept for `retryLast()`. */
  retryable: boolean;
  config?: DictationConfig;
  status?: DictationStatus;
  history: DictationHistoryEntry[];
}

export type DictationResult =
  | { ok: true; mode: DictationMode; text: string; threadId?: string }
  | { ok: false; error: string };

export interface CapturedAudio {
  audioBase64: string;
  mimeType: string;
  durationMs: number;
}

/** One recording session (native Android WAV capture or expo-audio elsewhere). */
export interface AudioCapture {
  start(onLevel: (level: number, durationMs: number) => void): Promise<void>;
  stop(): Promise<CapturedAudio>;
  cancel(): Promise<void>;
}

export type DictationPod = Pick<PodClient, "callSystem" | "getSnapshot" | "subscribe" | "getPods" | "subscribePods">;
export type DictationBridge = Pick<AndroidBridge, "syncVoiceConfig">;

/** One recording, from the tap on the mic until its text is delivered or it is discarded. */
interface Recording {
  /** The history entry id on every pod it is sent to, so a second attempt replaces the first one's entry. */
  id: string;
  /** The pod it was recorded for, or the one the owner last sent it to with Retry. It never goes to another by itself. */
  podUrl: string;
  mode: DictationMode;
  /** Ends the upload when the recording is discarded. */
  upload?: AbortController;
  audio?: CapturedAudio;
  /** Set once transcribed; the audio is released then. */
  transcript?: { text: string; provider: string; latencyMs: number; messageId: MessageId };
  /** An upload or agent handoff was cut off, so the pod may have handled it without us hearing back. */
  unconfirmed?: boolean;
}

const APP_NAME = "Helm Mobile";
const MAX_HISTORY = 50;
const MIN_DURATION_MS = 250;
/** Inserts dictated text after the current draft with smart spacing. */
export function joinDictatedText(current: string, dictated: string): string {
  const text = dictated.trim();
  if (!text) return current;
  if (!current.trim()) return text;
  return /\s$/.test(current) ? `${current}${text}` : `${current} ${text}`;
}

const DISCARDED: DictationResult = { ok: false, error: "The recording was discarded" };
const errorText = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

class MicrophonePermissionError extends Error {
  readonly permissionDenied = true;
  constructor(message: string) {
    super(message);
    this.name = "MicrophonePermissionError";
  }
}

function isMicPermissionError(error: unknown): boolean {
  if (error instanceof MicrophonePermissionError) return true;
  if (error instanceof Error && /allow microphone/i.test(error.message)) return true;
  return false;
}

/* ------------------------------------------------------------------------ */
/* Capture backends                                                         */
/* ------------------------------------------------------------------------ */

/** Android: raw 16 kHz mono WAV from the Helm native module, with live `onVoiceLevel` meters. */
export function createNativeCapture(): AudioCapture {
  let levels: Subscription | undefined;
  const release = () => { levels?.remove(); levels = undefined; };
  return {
    async start(onLevel) {
      const capabilities = await androidControl.getCapabilities();
      if (!capabilities.microphone && !(await androidControl.requestPermissions("microphone")).microphone) {
        throw new MicrophonePermissionError("Helm needs the microphone to hear you.");
      }
      levels = androidControl.addListener("onVoiceLevel", (event) => onLevel(Math.max(0, Math.min(1, event.level)), event.durationMs));
      const started = await androidControl.startNativeRecording();
      if (!started.ok) {
        release();
        throw new Error(started.error ?? "Recording could not start");
      }
    },
    async stop() {
      release();
      const result = await androidControl.stopNativeRecording();
      if (!result.ok) throw new Error(result.error);
      return { audioBase64: result.audioBase64, mimeType: result.mimeType, durationMs: result.durationMs };
    },
    async cancel() {
      release();
      await androidControl.cancelNativeRecording();
    },
  };
}

async function readRecording(uri: string): Promise<{ audioBase64: string; mimeType: string }> {
  if (Platform.OS === "web") {
    try {
      const blob = await (await fetch(uri)).blob();
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error("The recording could not be read"));
        reader.readAsDataURL(blob);
      });
      return { audioBase64: dataUrl.slice(dataUrl.indexOf(",") + 1), mimeType: blob.type.split(";")[0] || "audio/webm" };
    } finally {
      URL.revokeObjectURL(uri);
    }
  }
  const file = new File(uri);
  try {
    return { audioBase64: await file.base64(), mimeType: "audio/mp4" };
  } finally {
    if (file.exists) file.delete();
  }
}

/** iOS / web: expo-audio HIGH_QUALITY recorder with metering. */
export function createExpoCapture(): AudioCapture {
  let recorder: AudioRecorder | undefined;
  let ticker: ReturnType<typeof setInterval> | undefined;
  const finish = async () => {
    clearInterval(ticker);
    ticker = undefined;
    await setAudioModeAsync({ allowsRecording: false }).catch(() => undefined);
  };
  return {
    async start(onLevel) {
      if (!(await requestRecordingPermissionsAsync()).granted) {
        throw new MicrophonePermissionError("Helm needs the microphone to hear you.");
      }
      await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
      const { ios, android, web, ...common } = RecordingPresets.HIGH_QUALITY;
      const platform = Platform.OS === "ios" ? ios : Platform.OS === "android" ? android : web;
      // Same flattening `useAudioRecorder` applies before constructing the native recorder.
      const options = { ...common, isMeteringEnabled: true, ...platform } as unknown as Partial<RecordingOptions>;
      const next = new AudioModule.AudioRecorder(options);
      recorder = next;
      try {
        await next.prepareToRecordAsync();
        next.record();
      } catch (error) {
        recorder = undefined;
        next.release();
        await finish();
        throw error;
      }
      ticker = setInterval(() => {
        const status = next.getStatus();
        const level = typeof status.metering === "number" ? Math.max(0, Math.min(1, (status.metering + 60) / 60)) : 0;
        onLevel(level, status.durationMillis);
      }, 100);
    },
    async stop() {
      const active = recorder;
      recorder = undefined;
      if (!active) throw new Error("Not recording");
      const durationMs = Math.round(active.getStatus().durationMillis);
      try {
        await active.stop();
        if (!active.uri) throw new Error("No audio was recorded");
        return { ...(await readRecording(active.uri)), durationMs };
      } finally {
        active.release();
        await finish();
      }
    },
    async cancel() {
      const active = recorder;
      recorder = undefined;
      if (!active) return finish();
      try {
        await active.stop().catch(() => undefined);
        if (active.uri && Platform.OS !== "web") {
          const file = new File(active.uri);
          if (file.exists) file.delete();
        }
      } finally {
        active.release();
        await finish();
      }
    },
  };
}

export const defaultCapture = (): AudioCapture => androidControl.isSupported ? createNativeCapture() : createExpoCapture();

/* ------------------------------------------------------------------------ */
/* Controller                                                               */
/* ------------------------------------------------------------------------ */

/**
 * In-app dictation + Talk to Agent. Transcription runs on the pod (`dictation.transcribe`); agent handoffs go
 * through the canonical `run.dispatch` RPC (Thread + AgentRun on AgentRuntime), never a side-door runner.
 * Also owns the synced `DictationConfig` cache and keeps Android's native voice surfaces configured.
 */
export class DictationController {
  private snapshot: DictationSnapshot = { phase: "idle", mode: "dictate", level: 0, durationMs: 0, retryable: false, history: [] };
  private listeners = new Set<() => void>();
  private capture?: AudioCapture;
  private starting = false;
  /** The only recording held in memory: in progress, being sent, or kept for retry. */
  private current?: Recording;
  private revision: number;
  private offPod?: () => void;
  private offPods?: () => void;

  constructor(
    private readonly pod: DictationPod,
    private readonly bridge?: DictationBridge,
    private readonly createCapture: () => AudioCapture = defaultCapture,
  ) {
    this.revision = pod.getSnapshot().revision;
  }

  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(patch: Partial<DictationSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.listeners.forEach((listener) => listener());
  }

  /**
   * Clears the pod's settings and history when the connection changes. A recording belongs to the owner, not to the
   * connection, so it stays until it is delivered, dismissed, or its pod is forgotten.
   */
  start() {
    if (this.offPod) return;
    this.offPod = this.pod.subscribe(() => {
      const { revision } = this.pod.getSnapshot();
      if (revision === this.revision) return;
      this.revision = revision;
      this.update({
        config: undefined, status: undefined, history: [], lastThreadId: undefined,
        ...(this.current && this.snapshot.retryable && { lastError: this.keptText(this.current) }),
      });
    });
    this.offPods = this.pod.subscribePods(() => {
      const podUrl = this.current?.podUrl;
      if (podUrl && !this.pod.getPods().some((pod) => pod.url === podUrl)) void this.discard();
    });
  }

  stop() {
    this.offPod?.();
    this.offPods?.();
    this.offPod = undefined;
    this.offPods = undefined;
  }

  /** Discards any in-memory recording and clears cached transcripts, history, and pod config (sign-out / disconnect). */
  async clearSessionData() {
    await this.discard().catch(() => undefined);
    this.update({
      phase: "idle",
      level: 0,
      durationMs: 0,
      lastText: undefined,
      lastProvider: undefined,
      lastLatencyMs: undefined,
      lastThreadId: undefined,
      lastError: undefined,
      retryable: false,
      config: undefined,
      status: undefined,
      history: [],
    });
  }

  private podName(url: string) {
    return this.pod.getPods().find((pod) => pod.url === url)?.name || url.replace(/^https?:\/\//, "");
  }

  /** Says where Retry will send a recording that outlived a connection change. */
  private keptText({ podUrl, transcript, unconfirmed }: Recording): string {
    const { url } = this.pod.getSnapshot();
    const what = transcript ? "request" : "recording";
    if (!url) return `No pod is connected. Your ${what} is kept: pair a pod, then retry.`;
    const name = this.podName(url);
    const change = url === podUrl ? `The connection to ${name} changed.` : `Helm switched to ${name}.`;
    const check = transcript && unconfirmed ? ` The agent on ${this.podName(podUrl)} may already have it, so check there first.` : "";
    return `${change} Your ${what} is kept. Retry sends it to ${name}.${check}`;
  }

  private syncNative(config: DictationConfig) {
    void this.bridge?.syncVoiceConfig({
      autoPaste: config.autoPaste,
      snippets: config.snippets,
    }).catch(() => undefined);
  }

  async loadConfig(): Promise<{ config: DictationConfig; status: DictationStatus; history: DictationHistoryEntry[] } | null> {
    const revision = this.pod.getSnapshot().revision;
    try {
      const result = await this.pod.callSystem("dictation.get", {});
      if (this.pod.getSnapshot().revision !== revision) return null;
      this.update({ config: result.config, status: result.status, history: result.history.slice(0, MAX_HISTORY) });
      this.syncNative(result.config);
      return result;
    } catch {
      return null;
    }
  }

  async updateConfig(patch: DictationConfigPatch) {
    const result = await this.pod.callSystem("dictation.set", { config: patch });
    this.update({ config: result.config, status: result.status });
    this.syncNative(result.config);
    return result;
  }

  async retryHistoryEntry(id: string): Promise<DaemonSystemOutput<"dictation.retry">> {
    const result = await this.pod.callSystem("dictation.retry", { id });
    this.recordEntry(result.entry);
    return result;
  }

  async clearHistory() {
    await this.pod.callSystem("dictation.history.clear", {});
    this.update({ history: [] });
  }

  private recordEntry(entry: DictationHistoryEntry) {
    this.update({ history: [entry, ...this.snapshot.history.filter((item) => item.id !== entry.id)].slice(0, MAX_HISTORY) });
  }

  setMode(mode: DictationMode) {
    if (this.snapshot.mode !== mode) this.update({ mode });
  }

  get busy() {
    const { phase } = this.snapshot;
    return this.starting || phase === "recording" || phase === "transcribing" || phase === "sending";
  }

  async startRecording(mode?: DictationMode): Promise<boolean> {
    if (this.busy) return false;
    this.starting = true;
    const nextMode = mode ?? this.snapshot.mode;
    const recording: Recording = {
      id: `dct_${Date.now()}_${Math.random().toString(36).slice(2)}`, podUrl: this.pod.getSnapshot().url, mode: nextMode,
    };
    this.current = recording;
    this.update({ mode: nextMode, phase: "recording", level: 0, durationMs: 0, lastError: undefined, permissionDenied: false, retryable: false });
    const capture = this.createCapture();
    try {
      await capture.start((level, durationMs) => {
        if (this.capture === capture) this.update({ level, durationMs });
      });
      if (this.current !== recording) {
        // Cancelled while the microphone was starting.
        await capture.cancel().catch(() => undefined);
        return false;
      }
      this.capture = capture;
      return true;
    } catch (error) {
      if (this.current === recording) {
        this.fail(errorText(error, "Recording could not start"), false, isMicPermissionError(error));
      }
      return false;
    } finally {
      this.starting = false;
    }
  }

  /** Also while it is being uploaded or transcribed; a request already handed to an agent cannot be taken back. */
  async cancelRecording() {
    if (this.snapshot.phase === "recording" || this.snapshot.phase === "transcribing") await this.discard();
  }

  /** Drops the recording at any stage. A reply that still arrives for it is ignored. */
  private async discard() {
    const capture = this.capture;
    this.capture = undefined;
    this.current?.upload?.abort();
    this.current = undefined;
    this.update({ phase: "idle", level: 0, durationMs: 0, lastError: undefined, permissionDenied: false, retryable: false });
    await capture?.cancel().catch(() => undefined);
  }

  async stopAndProcess(): Promise<DictationResult> {
    const capture = this.capture;
    const recording = this.current;
    if (!capture || !recording || this.snapshot.phase !== "recording") return { ok: false, error: "Not recording" };
    this.capture = undefined;
    // The mode can be changed until the recording ends.
    recording.mode = this.snapshot.mode;
    this.update({ phase: "transcribing", level: 0 });
    let audio: CapturedAudio;
    try {
      audio = await capture.stop();
    } catch (error) {
      return this.current === recording ? this.fail(errorText(error, "Recording failed"), false) : DISCARDED;
    }
    if (this.current !== recording) return DISCARDED;
    if (audio.durationMs > 0 && audio.durationMs < MIN_DURATION_MS) return this.fail("Recording was too short", false);
    recording.audio = audio;
    if (this.pod.getSnapshot().url !== recording.podUrl) return this.fail(this.keptText(recording), true);
    return this.process(recording);
  }

  /** Sends the kept recording to the active pod (or only repeats the agent handoff when it is already transcribed). */
  async retryLast(): Promise<DictationResult> {
    if (this.busy) return { ok: false, error: "Dictation is busy" };
    const recording = this.current;
    if (!recording) return { ok: false, error: "Nothing to retry" };
    recording.podUrl = this.pod.getSnapshot().url || recording.podUrl;
    return this.process(recording);
  }

  clearError() {
    if (this.busy) return;
    this.current = undefined;
    if (this.snapshot.phase === "error" || this.snapshot.lastError || this.snapshot.permissionDenied) {
      this.update({ phase: "idle", lastError: undefined, permissionDenied: false, retryable: false });
    }
  }

  private fail(error: string, retryable: boolean, permissionDenied = false): DictationResult {
    if (!retryable) this.current = undefined;
    this.update({ phase: "error", level: 0, lastError: error, permissionDenied, retryable });
    return { ok: false, error };
  }

  /** An earlier upload may have been transcribed although its reply was lost. Pods in a mesh share this history. */
  private async findTranscript(id: string) {
    try {
      const { history } = await this.pod.callSystem("dictation.get", {});
      const entry = history.find((item) => item.id === id && item.status === "completed");
      return entry && { entry, text: entry.text, provider: entry.provider, latencyMs: 0 };
    } catch (error) {
      if (error instanceof PodRpcError) return undefined;
      // The pod cannot be reached, so the upload would fail as well.
      throw error;
    }
  }

  private async process(recording: Recording): Promise<DictationResult> {
    const { mode, audio } = recording;
    const { revision } = this.pod.getSnapshot();
    const changed = () => this.pod.getSnapshot().revision !== revision;
    const failed = (error: unknown, fallback: string) => {
      if (this.current !== recording) return DISCARDED;
      return this.fail(changed() ? this.keptText(recording) : errorText(error, fallback), true);
    };
    if (!recording.transcript) {
      if (!audio) return this.fail("Nothing to transcribe", false);
      this.update({ phase: "transcribing", lastError: undefined, retryable: false, mode });
      try {
        const earlier = recording.unconfirmed ? await this.findTranscript(recording.id) : undefined;
        if (!earlier && changed()) throw new Error("Pod connection changed");
        if (this.current !== recording) return DISCARDED;
        recording.upload = new AbortController();
        const result = earlier ?? await this.pod.callSystem("dictation.transcribe", {
          entryId: recording.id, audioBase64: audio.audioBase64, mimeType: audio.mimeType,
          durationMs: Math.round(audio.durationMs), appName: APP_NAME,
        }, recording.upload.signal);
        if (this.current !== recording) return DISCARDED;
        if (!changed()) this.recordEntry(result.entry);
        if (!result.text.trim()) return this.fail("No speech was detected", false);
        recording.transcript = { text: result.text, provider: result.provider, latencyMs: result.latencyMs, messageId: newId("message") };
        recording.audio = undefined;
        recording.unconfirmed = false;
      } catch (error) {
        // Once uncertain, only a transcript settles it: a later refusal says nothing about the earlier upload.
        recording.unconfirmed ||= !(error instanceof PodRpcError);
        return failed(error, "Transcription failed");
      }
    }
    const { transcript } = recording;
    let threadId: string | undefined;
    if (mode === "agent") {
      if (changed()) return failed(undefined, "");
      this.update({ phase: "sending", lastError: undefined, retryable: false, mode });
      try {
        // The transcript keeps its id, so a retry after a lost reply finds the message already sent.
        const timezone = localTimezone();
        ({ threadId } = await this.pod.callSystem("run.dispatch", {
          content: transcript.text, messageId: transcript.messageId, from: "phone", ...(timezone && { timezone }),
        }));
      } catch (error) {
        recording.unconfirmed = !(error instanceof PodRpcError);
        return failed(error, "Could not reach the agent");
      }
      if (this.current !== recording) return DISCARDED;
    }
    this.current = undefined;
    this.update({
      phase: "idle", level: 0, retryable: false, lastError: undefined,
      lastText: transcript.text, lastProvider: transcript.provider, lastLatencyMs: transcript.latencyMs,
      ...(mode === "agent" && { lastThreadId: threadId }),
    });
    return { ok: true, mode, text: transcript.text, ...(threadId && { threadId }) };
  }
}
