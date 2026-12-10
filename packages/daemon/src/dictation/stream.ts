import type { DictationEngine } from "@helm/protocol";
import type { DictationService } from "./service";
import { resamplePcm16 } from "./service";
import type { Logger } from "../util/log";

export interface DictationClientSocket {
  send(data: string): void;
  close(): void;
}

export interface UpstreamSocket {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(event: "open" | "message" | "error" | "close", handler: (ev: { data?: unknown; message?: string }) => void): void;
}

export type UpstreamSocketFactory = (url: string, headers: Record<string, string>) => UpstreamSocket;

const defaultUpstreamFactory: UpstreamSocketFactory = (url, headers) =>
  // Bun's WebSocket constructor supports custom headers in its second argument.
  new (WebSocket as unknown as new (u: string, init: { headers: Record<string, string> }) => UpstreamSocket)(url, { headers });

const WS_OPEN = 1;
/** Sarvam Realtime caps each `audio_input` frame at 500ms (16,000 bytes @ 16kHz mono s16le). */
const SARVAM_MAX_FRAME_BYTES = 16_000;

/**
 * Per-connection live streaming dictation session on `WS /api/dictation/stream`.
 * Proxies 16kHz mono s16le PCM audio from Helm Desktop to:
 *  - Sarvam AI Realtime (`wss://api.sarvam.ai/speech-to-text-realtime/ws`, `saaras:v4`, 16kHz `linear16`), or
 *  - OpenAI Realtime Transcription (`wss://api.openai.com/v1/realtime?intent=transcription`, `gpt-live-transcribe`, 24kHz `audio/pcm`),
 * forwards live interim partial transcripts to the floating HUD, and runs snippets + Smart Polish on stop.
 */
export class DictationStreamSession {
  private upstream?: UpstreamSocket;
  private provider: DictationEngine = "sarvam";
  private pendingFrames: string[] = [];
  private finalizedSegments: string[] = [];
  private indexedFinals = new Map<number, string>();
  private indexedPartials = new Map<number, string>();
  private currentPartial = "";
  private entryId?: string;
  private appName?: string;
  private audioPath?: string;
  private mimeType?: string;
  private stopping = false;
  private closed = false;
  private flushResolve?: () => void;
  private settleTimer?: ReturnType<typeof setTimeout>;
  private flushDeadline?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly client: DictationClientSocket,
    private readonly dictation: DictationService,
    private readonly logger?: Logger,
    private readonly makeSocket: UpstreamSocketFactory = defaultUpstreamFactory,
  ) {}

  private sendClient(frame: Record<string, unknown>): void {
    if (this.closed) return;
    try { this.client.send(JSON.stringify(frame)); } catch { /* closing */ }
  }

  private sendUpstream(frame: string): void {
    if (!this.upstream) return;
    if (this.upstream.readyState === WS_OPEN) {
      try { this.upstream.send(frame); } catch { /* ignore */ }
    } else if (this.pendingFrames.length < 80) {
      this.pendingFrames.push(frame);
    }
  }

  async handleMessage(raw: string | Buffer | Uint8Array): Promise<void> {
    if (this.closed) return;
    if (typeof raw !== "string") {
      // Binary frame = raw 16kHz mono s16le PCM bytes from Desktop's AudioContext.
      const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      if (bytes.byteLength > 0) this.pushPcm(bytes);
      return;
    }
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      this.sendClient({ type: "error", message: "Invalid JSON frame" });
      return;
    }

    if (msg.type === "start") {
      this.start(msg);
    } else if (msg.type === "audio" && typeof msg.pcmBase64 === "string") {
      this.pushPcm(Buffer.from(msg.pcmBase64, "base64"));
    } else if (msg.type === "stop") {
      await this.stop(typeof msg.durationMs === "number" ? msg.durationMs : 0);
    } else if (msg.type === "cancel") {
      this.dispose();
    }
  }

  private start(msg: Record<string, unknown>): void {
    this.entryId = typeof msg.entryId === "string" ? msg.entryId : undefined;
    this.appName = typeof msg.appName === "string" ? msg.appName : undefined;
    this.audioPath = typeof msg.audioPath === "string" ? msg.audioPath : undefined;
    this.mimeType = typeof msg.mimeType === "string" ? msg.mimeType : "audio/webm";

    const target = this.dictation.getStreamingTarget();
    if (!target) {
      this.sendClient({ type: "unsupported" });
      return;
    }
    this.provider = target.provider;

    const headers: Record<string, string> = target.provider === "openai"
      ? { Authorization: `Bearer ${target.apiKey}` }
      : { "api-subscription-key": target.apiKey };

    try {
      const upstream = this.makeSocket(target.wsUrl, headers);
      this.upstream = upstream;

      upstream.addEventListener("open", () => {
        if (this.closed) { upstream.close(); return; }
        if (target.provider === "openai") {
          const sessionUpdate = JSON.stringify({
            type: "session.update",
            session: {
              type: "transcription",
              audio: {
                input: {
                  format: { type: "audio/pcm", rate: 24000 },
                  transcription: {
                    model: target.model,
                    ...(target.language && { language: target.language }),
                    ...(target.prompt && { prompt: target.prompt }),
                  },
                  turn_detection: null,
                },
              },
            },
          });
          try { upstream.send(sessionUpdate); } catch { /* ignore */ }
        }
        for (const frame of this.pendingFrames) {
          try { upstream.send(frame); } catch { /* ignore */ }
        }
        this.pendingFrames = [];
        this.sendClient({
          type: "ready",
          provider: target.provider,
          model: target.model,
          ...(target.provider === "sarvam" && { languageCode: target.languageCode }),
        });
      });

      upstream.addEventListener("message", (ev) => {
        if (this.closed || typeof ev.data !== "string") return;
        if (target.provider === "openai") this.handleOpenAiMessage(ev.data);
        else this.handleSarvamMessage(ev.data);
      });

      upstream.addEventListener("error", (ev) => {
        this.logger?.warn("dictation upstream stream error", { provider: target.provider, message: ev.message });
        this.sendClient({ type: "error", message: ev.message || "Streaming connection failed" });
        this.finishFlushWait();
      });

      upstream.addEventListener("close", () => {
        this.finishFlushWait();
      });
    } catch (error) {
      this.sendClient({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }

  private pushPcm(pcm16kBytes: Uint8Array): void {
    if (!this.upstream || this.stopping) return;
    if (this.provider === "openai") {
      // OpenAI Realtime `gpt-live-transcribe` expects 24kHz mono PCM16 little-endian base64 in `input_audio_buffer.append`.
      const pcm24k = resamplePcm16(pcm16kBytes, 16_000, 24_000);
      this.sendUpstream(JSON.stringify({
        type: "input_audio_buffer.append",
        audio: Buffer.from(pcm24k.buffer, pcm24k.byteOffset, pcm24k.byteLength).toString("base64"),
      }));
      return;
    }

    // Sarvam Realtime expects raw 16kHz mono `linear16` base64 in `{ event: "audio_input", audio }`, max 500ms (16,000 bytes) per frame.
    for (let offset = 0; offset < pcm16kBytes.byteLength; offset += SARVAM_MAX_FRAME_BYTES) {
      const slice = pcm16kBytes.subarray(offset, Math.min(pcm16kBytes.byteLength, offset + SARVAM_MAX_FRAME_BYTES));
      this.sendUpstream(JSON.stringify({
        event: "audio_input",
        audio: Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString("base64"),
      }));
    }
  }

  private combinedTranscript(): string {
    if (this.indexedFinals.size > 0 || this.indexedPartials.size > 0) {
      const keys = [...new Set([...this.indexedFinals.keys(), ...this.indexedPartials.keys()])].sort((a, b) => a - b);
      return keys
        .map((idx) => this.indexedFinals.get(idx) ?? this.indexedPartials.get(idx) ?? "")
        .filter(Boolean)
        .join(" ")
        .trim();
    }
    return [...this.finalizedSegments, this.currentPartial].filter(Boolean).join(" ").trim();
  }

  private handleSarvamMessage(raw: string): void {
    let payload: Record<string, unknown>;
    try { payload = JSON.parse(raw) as Record<string, unknown>; } catch { return; }

    const event = typeof payload.event === "string" ? payload.event : typeof payload.type === "string" ? payload.type : "";
    if (event === "error") {
      const errData = payload.data as Record<string, unknown> | undefined;
      const msg = String(errData?.error ?? errData?.message ?? payload.message ?? "Sarvam AI streaming error");
      this.sendClient({ type: "error", message: msg });
      this.finishFlushWait();
      return;
    }

    if (event === "session.end") {
      this.finishFlushWait();
      return;
    }

    const data = payload.data as Record<string, unknown> | undefined;
    const text = (
      typeof payload.transcript === "string" ? payload.transcript
        : typeof data?.transcript === "string" ? data.transcript
          : typeof payload.text === "string" ? payload.text
            : ""
    ).trim();
    const utteranceIdx = typeof payload.utterance_idx === "number"
      ? payload.utterance_idx
      : typeof data?.utterance_idx === "number"
        ? data.utterance_idx
        : undefined;

    if (event === "transcript.partial") {
      if (!text) return;
      if (utteranceIdx !== undefined) {
        if (!this.indexedFinals.has(utteranceIdx)) this.indexedPartials.set(utteranceIdx, text);
      } else {
        this.currentPartial = text;
      }
      this.sendClient({ type: "partial", text: this.combinedTranscript() });
      return;
    }

    if (event === "transcript.final" || event === "data") {
      if (text) {
        if (utteranceIdx !== undefined) {
          this.indexedFinals.set(utteranceIdx, text);
          this.indexedPartials.delete(utteranceIdx);
        } else {
          const last = this.finalizedSegments.at(-1);
          if (last && text.startsWith(last)) {
            this.finalizedSegments[this.finalizedSegments.length - 1] = text;
          } else if (last !== text) {
            this.finalizedSegments.push(text);
          }
        }
      }
      if (utteranceIdx === undefined) this.currentPartial = "";
      const combined = this.combinedTranscript();
      if (combined) this.sendClient({ type: "partial", text: combined });
      if (this.stopping) {
        clearTimeout(this.settleTimer);
        this.settleTimer = setTimeout(() => this.finishFlushWait(), text ? 350 : 120);
      }
      return;
    }

    if (this.stopping && (event === "flushed" || event === "flush_complete")) {
      this.finishFlushWait();
    }
  }

  private handleOpenAiMessage(raw: string): void {
    let payload: Record<string, unknown>;
    try { payload = JSON.parse(raw) as Record<string, unknown>; } catch { return; }

    const type = typeof payload.type === "string" ? payload.type : "";
    if (type === "error" || type === "conversation.item.input_audio_transcription.failed") {
      const err = payload.error as Record<string, unknown> | undefined;
      const msg = String(err?.message ?? payload.message ?? "OpenAI live transcription error");
      this.sendClient({ type: "error", message: msg });
      this.finishFlushWait();
      return;
    }

    if (type === "conversation.item.input_audio_transcription.delta") {
      const delta = typeof payload.delta === "string" ? payload.delta : "";
      if (!delta) return;
      this.currentPartial += delta;
      this.sendClient({ type: "partial", text: this.combinedTranscript() });
      return;
    }

    if (type === "conversation.item.input_audio_transcription.completed") {
      const transcript = (typeof payload.transcript === "string" ? payload.transcript : this.currentPartial).trim();
      if (transcript) this.finalizedSegments.push(transcript);
      this.currentPartial = "";
      const combined = this.combinedTranscript();
      if (combined) this.sendClient({ type: "partial", text: combined });
      if (this.stopping) this.finishFlushWait();
    }
  }

  private finishFlushWait(): void {
    clearTimeout(this.settleTimer);
    clearTimeout(this.flushDeadline);
    const resolve = this.flushResolve;
    this.flushResolve = undefined;
    resolve?.();
  }

  private async stop(durationMs: number): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    if (this.upstream && this.upstream.readyState === WS_OPEN) {
      const endFrame = this.provider === "openai"
        ? JSON.stringify({ type: "input_audio_buffer.commit" })
        : JSON.stringify({ event: "flush" });
      await new Promise<void>((resolve) => {
        this.flushResolve = resolve;
        this.flushDeadline = setTimeout(() => this.finishFlushWait(), 3000);
        try { this.upstream!.send(endFrame); } catch { this.finishFlushWait(); }
      });
    }
    try { this.upstream?.close(); } catch { /* ignore */ }
    this.upstream = undefined;

    const rawText = this.combinedTranscript();
    if (!rawText) {
      this.sendClient({ type: "empty" });
      return;
    }
    try {
      const result = await this.dictation.finalizeStreamedTranscript({
        entryId: this.entryId,
        rawText,
        provider: this.provider,
        durationMs,
        appName: this.appName,
        audioPath: this.audioPath,
        mimeType: this.mimeType,
      });
      this.sendClient({ type: "done", result });
    } catch (error) {
      this.sendClient({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.finishFlushWait();
    try { this.upstream?.close(); } catch { /* ignore */ }
    this.upstream = undefined;
    this.pendingFrames = [];
  }
}
