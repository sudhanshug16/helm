import androidControl, { type Subscription } from "@helm/android-control";
import type {
  DaemonSystemOutput, DictationConfig, DictationConfigPatch, DictationHistoryEntry, DictationStatus,
} from "@helm/protocol";
import {
  AudioModule, RecordingPresets, requestRecordingPermissionsAsync, setAudioModeAsync,
  type AudioRecorder, type RecordingOptions,
} from "expo-audio";
import { File } from "expo-file-system";
import { Platform } from "react-native";
import type { AndroidBridge } from "./android-bridge";
import type { PodClient } from "./pod-client";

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
  lastRunId?: string;
  lastError?: string;
  /** A failed recording (or transcript awaiting agent handoff) is kept for `retryLast()`. */
  retryable: boolean;
  config?: DictationConfig;
  status?: DictationStatus;
  history: DictationHistoryEntry[];
}

export type DictationResult =
  | { ok: true; mode: DictationMode; text: string; threadId?: string; runId?: string }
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

export type DictationPod = Pick<PodClient, "callSystem" | "getSnapshot" | "subscribe">;
export type DictationBridge = Pick<AndroidBridge, "syncVoiceConfig">;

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

const errorText = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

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
        throw new Error("Allow microphone access, then tap the mic again");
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
      if (!(await requestRecordingPermissionsAsync()).granted) throw new Error("Allow microphone access to dictate");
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
  /** Audio whose transcription failed, kept for retry. */
  private lastAudio?: CapturedAudio & { mode: DictationMode };
  /** Transcript whose agent handoff failed, kept so retry only re-dispatches. */
  private lastTranscript?: { text: string; provider: string; latencyMs: number };
  private revision: number;
  private offPod?: () => void;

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

  /** Clears pod-scoped state when the active pod changes. */
  start() {
    if (this.offPod) return;
    this.offPod = this.pod.subscribe(() => {
      const { revision } = this.pod.getSnapshot();
      if (revision === this.revision) return;
      this.revision = revision;
      this.lastAudio = undefined;
      this.lastTranscript = undefined;
      void this.cancelRecording();
      this.update({
        phase: "idle", level: 0, durationMs: 0, retryable: false, lastError: undefined,
        config: undefined, status: undefined, history: [], lastThreadId: undefined, lastRunId: undefined,
      });
    });
  }

  stop() {
    this.offPod?.();
    this.offPod = undefined;
  }

  private syncNative(config: DictationConfig) {
    void this.bridge?.syncVoiceConfig({
      agentRoleId: config.agentRoleId || null,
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
    this.update({ mode: nextMode, phase: "recording", level: 0, durationMs: 0, lastError: undefined, retryable: false });
    const capture = this.createCapture();
    try {
      await capture.start((level, durationMs) => {
        if (this.capture === capture) this.update({ level, durationMs });
      });
      this.capture = capture;
      return true;
    } catch (error) {
      this.update({ phase: "error", level: 0, lastError: errorText(error, "Recording could not start"), retryable: false });
      return false;
    } finally {
      this.starting = false;
    }
  }

  async cancelRecording() {
    const capture = this.capture;
    this.capture = undefined;
    if (!capture) return;
    this.update({ phase: "idle", level: 0, durationMs: 0 });
    await capture.cancel().catch(() => undefined);
  }

  async stopAndProcess(): Promise<DictationResult> {
    const capture = this.capture;
    if (!capture || this.snapshot.phase !== "recording") return { ok: false, error: "Not recording" };
    this.capture = undefined;
    const mode = this.snapshot.mode;
    this.update({ phase: "transcribing", level: 0 });
    let audio: CapturedAudio;
    try {
      audio = await capture.stop();
    } catch (error) {
      return this.fail(errorText(error, "Recording failed"), false);
    }
    if (audio.durationMs > 0 && audio.durationMs < MIN_DURATION_MS) return this.fail("Recording was too short", false);
    this.lastAudio = { ...audio, mode };
    this.lastTranscript = undefined;
    return this.process(mode);
  }

  /** Retries the last failed transcription (or only the agent handoff when transcription already succeeded). */
  async retryLast(): Promise<DictationResult> {
    if (this.busy) return { ok: false, error: "Dictation is busy" };
    if (!this.lastAudio && !this.lastTranscript) return { ok: false, error: "Nothing to retry" };
    return this.process(this.lastAudio?.mode ?? this.snapshot.mode);
  }

  clearError() {
    this.lastAudio = undefined;
    this.lastTranscript = undefined;
    if (this.snapshot.phase === "error" || this.snapshot.lastError) this.update({ phase: "idle", lastError: undefined, retryable: false });
  }

  private fail(error: string, retryable: boolean): DictationResult {
    if (!retryable) {
      this.lastAudio = undefined;
      this.lastTranscript = undefined;
    }
    this.update({ phase: "error", level: 0, lastError: error, retryable });
    return { ok: false, error };
  }

  private async process(mode: DictationMode): Promise<DictationResult> {
    const revision = this.pod.getSnapshot().revision;
    let transcript = this.lastTranscript;
    if (!transcript) {
      const audio = this.lastAudio;
      if (!audio) return this.fail("Nothing to transcribe", false);
      this.update({ phase: "transcribing", lastError: undefined, retryable: false, mode });
      try {
        const result = await this.pod.callSystem("dictation.transcribe", {
          audioBase64: audio.audioBase64, mimeType: audio.mimeType, durationMs: Math.round(audio.durationMs), appName: APP_NAME,
        });
        if (this.pod.getSnapshot().revision !== revision) return { ok: false, error: "Pod connection changed" };
        this.recordEntry(result.entry);
        if (!result.text.trim()) return this.fail("No speech was detected", false);
        transcript = { text: result.text, provider: result.provider, latencyMs: result.latencyMs };
        this.lastTranscript = transcript;
        this.lastAudio = undefined;
      } catch (error) {
        return this.fail(errorText(error, "Transcription failed"), true);
      }
    }
    let threadId: string | undefined;
    let runId: string | undefined;
    if (mode === "agent") {
      this.update({ phase: "sending", lastError: undefined, retryable: false, mode });
      const agent = this.snapshot.config?.agentRoleId;
      try {
        const dispatched = await this.pod.callSystem("run.dispatch", { content: transcript.text, ...(agent && { agent }) });
        threadId = dispatched.threadId;
        runId = dispatched.runId;
      } catch (error) {
        return this.fail(errorText(error, "Could not reach the agent"), true);
      }
    }
    this.lastTranscript = undefined;
    this.lastAudio = undefined;
    this.update({
      phase: "idle", level: 0, retryable: false, lastError: undefined,
      lastText: transcript.text, lastProvider: transcript.provider, lastLatencyMs: transcript.latencyMs,
      ...(mode === "agent" && { lastThreadId: threadId, lastRunId: runId }),
    });
    return { ok: true, mode, text: transcript.text, ...(threadId && { threadId }), ...(runId && { runId }) };
  }
}
