import type { DictationService } from "./service";
import { pcm16ToWav } from "./service";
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

/**
 * Per-connection live streaming dictation session on `WS /api/dictation/stream`.
 * Proxies 16kHz PCM audio from Helm Desktop to Sarvam AI's WebSocket STT in real time,
 * forwards partial transcripts to the floating HUD, and runs snippets + Smart Polish on stop.
 */
export class DictationStreamSession {
  private upstream?: UpstreamSocket;
  private pendingFrames: string[] = [];
  private segments: string[] = [];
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

    try {
      const upstream = this.makeSocket(target.wsUrl, {
        "Api-Subscription-Key": target.apiKey,
        "api-subscription-key": target.apiKey,
      });
      this.upstream = upstream;

      upstream.addEventListener("open", () => {
        if (this.closed) { upstream.close(); return; }
        for (const frame of this.pendingFrames) {
          try { upstream.send(frame); } catch { /* ignore */ }
        }
        this.pendingFrames = [];
        this.sendClient({ type: "ready", provider: target.provider, model: target.model, languageCode: target.languageCode });
      });

      upstream.addEventListener("message", (ev) => {
        if (this.closed || typeof ev.data !== "string") return;
        this.handleUpstreamMessage(ev.data);
      });

      upstream.addEventListener("error", (ev) => {
        this.logger?.warn("dictation upstream stream error", { message: ev.message });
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

  private pushPcm(pcmBytes: Uint8Array): void {
    if (!this.upstream || this.stopping) return;
    const wavBase64 = pcm16ToWav(pcmBytes, 16000).toString("base64");
    const frame = JSON.stringify({
      audio: {
        data: wavBase64,
        sample_rate: "16000",
        encoding: "audio/wav",
      },
    });
    if (this.upstream.readyState === WS_OPEN) {
      try { this.upstream.send(frame); } catch { /* ignore */ }
    } else if (this.pendingFrames.length < 60) {
      this.pendingFrames.push(frame);
    }
  }

  private handleUpstreamMessage(raw: string): void {
    let payload: Record<string, unknown>;
    try { payload = JSON.parse(raw) as Record<string, unknown>; } catch { return; }

    if (payload.type === "error") {
      const errData = payload.data as Record<string, unknown> | undefined;
      const msg = String(errData?.error ?? errData?.message ?? payload.message ?? "Sarvam AI streaming error");
      this.sendClient({ type: "error", message: msg });
      this.finishFlushWait();
      return;
    }

    const data = payload.data as Record<string, unknown> | undefined;
    const transcript = typeof data?.transcript === "string"
      ? data.transcript.trim()
      : typeof payload.transcript === "string"
        ? payload.transcript.trim()
        : "";
    if (!transcript) return;

    const last = this.segments.at(-1);
    if (last && transcript.startsWith(last)) {
      // Replace incremental expansion of the same utterance.
      this.segments[this.segments.length - 1] = transcript;
    } else if (last !== transcript) {
      this.segments.push(transcript);
    }

    const combined = this.segments.join(" ").trim();
    this.sendClient({ type: "partial", text: combined });

    if (this.stopping) {
      clearTimeout(this.settleTimer);
      this.settleTimer = setTimeout(() => this.finishFlushWait(), 450);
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
      try { this.upstream.send(JSON.stringify({ type: "flush" })); } catch { /* ignore */ }
      await new Promise<void>((resolve) => {
        this.flushResolve = resolve;
        this.flushDeadline = setTimeout(() => this.finishFlushWait(), 2600);
      });
    }
    try { this.upstream?.close(); } catch { /* ignore */ }
    this.upstream = undefined;

    const rawText = this.segments.join(" ").trim();
    if (!rawText) {
      this.sendClient({ type: "empty" });
      return;
    }
    try {
      const result = await this.dictation.finalizeStreamedTranscript({
        entryId: this.entryId,
        rawText,
        provider: "sarvam",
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
