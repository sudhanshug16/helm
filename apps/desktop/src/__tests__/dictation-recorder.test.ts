import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { installMockElectron } from "./mock-electron";
import { useHelmStore } from "../store/useHelmStore";

installMockElectron();

/* ------------------------------ fakes ------------------------------ */

class FakeTrack {
  stopped = false;
  stop() { this.stopped = true; }
  getSettings() { return { deviceId: "mic_1" }; }
  addEventListener() {}
  label = "Test Mic";
}
class FakeStream {
  tracks = [new FakeTrack()];
  getTracks() { return this.tracks; }
  getAudioTracks() { return this.tracks; }
}
class FakeNode {
  connections: unknown[] = [];
  connect(node: unknown) { this.connections.push(node); }
  disconnect() { this.connections = []; }
}
let meterByte = 128;
class FakeAnalyser extends FakeNode {
  fftSize = 2048;
  getByteTimeDomainData(arr: Uint8Array) { arr.fill(meterByte); }
}
class FakeProcessor extends FakeNode {
  onaudioprocess: ((event: { inputBuffer: { getChannelData(i: number): Float32Array } }) => void) | null = null;
  feed(samples: Float32Array) { this.onaudioprocess?.({ inputBuffer: { getChannelData: () => samples } }); }
}
let withScriptProcessor = true;
const contexts: FakeAudioContext[] = [];
class FakeAudioContext {
  state = "running";
  sampleRate = 16_000;
  analyser = new FakeAnalyser();
  destination = Object.assign(new FakeNode(), { stream: new FakeStream(), channelCount: 2, channelCountMode: "max" });
  processor?: FakeProcessor;
  constructor() { contexts.push(this); }
  createMediaStreamSource() { return new FakeNode(); }
  createAnalyser() { return this.analyser; }
  createMediaStreamDestination() { return this.destination; }
  get createScriptProcessor() {
    return withScriptProcessor ? () => (this.processor = new FakeProcessor()) : undefined;
  }
  createGain() { return Object.assign(new FakeNode(), { gain: { value: 1 } }); }
  async resume() {}
  async close() { this.state = "closed"; }
}
const recorders: FakeRecorder[] = [];
class FakeRecorder {
  static isTypeSupported() { return true; }
  state: "inactive" | "recording" = "inactive";
  mimeType = "audio/webm;codecs=opus";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  stoppedAt = 0;
  private stopListeners: Array<() => void> = [];
  constructor(readonly stream: unknown, readonly options?: { audioBitsPerSecond?: number }) { recorders.push(this); }
  start() { this.state = "recording"; }
  stop() { this.state = "inactive"; this.stoppedAt = Date.now(); for (const cb of this.stopListeners) cb(); }
  addEventListener(type: string, cb: () => void) { if (type === "stop") this.stopListeners.push(cb); }
  emit(text: string) { this.ondataavailable?.({ data: new Blob([text]) }); }
}
class FakeFileReader {
  result: string | null = null;
  error: Error | null = null;
  onloadend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readAsDataURL(blob: Blob) {
    void blob.arrayBuffer().then((buf) => {
      this.result = `data:application/octet-stream;base64,${Buffer.from(buf).toString("base64")}`;
      this.onloadend?.();
    });
  }
}

/* ------------------------------ harness ------------------------------ */

type Call = { method: string; params: Record<string, unknown> };
const calls: Call[] = [];
let handler: (method: string, params: Record<string, unknown>) => Promise<unknown> = async () => ({});
const constraints: MediaTrackConstraints[] = [];
const spoolEvents: string[] = [];
let releaseFinish: (() => void) | undefined;
let finishGate: Promise<void> = Promise.resolve();
const inserted: string[] = [];
/** Microphones opened, in order; `micGate` holds the next ones back (a permission prompt). */
const opened: FakeStream[] = [];
let micGate: Promise<void> = Promise.resolve();
const saved: Record<string, PropertyDescriptor | undefined> = {};
const g = globalThis as Record<string, unknown>;
const originalCallSystem = useHelmStore.getState().callSystem;

const flush = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const sine = (ms: number, amp = 0.3, freq = 220) => {
  const n = Math.round(16 * ms);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / 16_000);
  return out;
};
/** Feed audio to the PCM tap in 4096-sample frames (like a real ScriptProcessorNode). */
function feed(processor: FakeProcessor, audio: Float32Array) {
  for (let i = 0; i < audio.length; i += 4096) processor.feed(audio.subarray(i, Math.min(audio.length, i + 4096)));
}
const transcribeResult = (text: string, extra: Record<string, unknown> = {}) => ({
  text, rawText: text, provider: "gemini", polished: true, latencyMs: 5, entry: { id: "x" }, ...extra,
});

beforeAll(() => {
  for (const key of ["window", "MediaRecorder", "AudioContext", "FileReader", "navigator"]) saved[key] = Object.getOwnPropertyDescriptor(globalThis, key);
  const bridge = {
    dictation: {
      updateHud: () => {},
      startSpool: async (input: { id: string }) => ({ id: input.id, audioPath: `/spool/${input.id}.webm` }),
      appendSpoolChunk: async () => { spoolEvents.push("append"); return { bytes: 0 }; },
      finishSpool: async () => {
        spoolEvents.push("finish:start");
        await finishGate;
        spoolEvents.push("finish:done");
        return { spool: { audioPath: "/spool/final.webm" }, audioBase64: Buffer.from("from-disk").toString("base64") };
      },
      markSpool: async (input: { status: string }) => { spoolEvents.push(`mark:${input.status}`); return undefined; },
      deleteSpool: async () => ({ ok: true }),
      insertText: async (input: { text: string }) => { inserted.push(input.text); return { mode: "pasted" }; },
    },
  };
  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: { helmDesktop: bridge } });
  Object.defineProperty(globalThis, "MediaRecorder", { configurable: true, writable: true, value: FakeRecorder });
  Object.defineProperty(globalThis, "AudioContext", { configurable: true, writable: true, value: FakeAudioContext });
  Object.defineProperty(globalThis, "FileReader", { configurable: true, writable: true, value: FakeFileReader });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    writable: true,
    value: {
      mediaDevices: {
        enumerateDevices: async () => [],
        getUserMedia: async ({ audio }: { audio: MediaTrackConstraints }) => { constraints.push(audio);
          await micGate;
          const stream = new FakeStream();
          opened.push(stream);
          return stream;
        },
      },
    },
  });
  useHelmStore.setState({
    callSystem: (async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      return handler(method, params);
    }) as never,
  });
});

afterAll(() => {
  useHelmStore.setState({ callSystem: originalCallSystem });
  for (const [key, desc] of Object.entries(saved)) {
    if (desc) Object.defineProperty(globalThis, key, desc);
    else delete g[key];
  }
});

beforeEach(() => {
  calls.length = 0;
  spoolEvents.length = 0;
  inserted.length = 0;
  opened.length = 0;
  micGate = Promise.resolve();
  meterByte = 128;
  withScriptProcessor = true;
  finishGate = Promise.resolve();
  handler = async (method) => {
    if (method === "dictation.transcribe") return transcribeResult("full recording text");
    if (method === "dictation.finalize") return transcribeResult("finalized text");
    return { ok: true };
  };
});

const transcribes = () => calls.filter((c) => c.method === "dictation.transcribe");

/* ------------------------------ tests ------------------------------ */

describe("dictation recorder fast stop path", () => {
  test("resolveTailDrainMs: explicit wins, 80ms when quiet ≥180ms, else 380ms", async () => {
    const { resolveTailDrainMs, ADAPTIVE_TAIL_DRAIN_MS, STOP_TAIL_DRAIN_MS, SPEECH_RMS_THRESHOLD } = await import("../lib/dictation-recorder");
    expect(ADAPTIVE_TAIL_DRAIN_MS).toBe(80);
    expect(STOP_TAIL_DRAIN_MS).toBe(380);
    expect(SPEECH_RMS_THRESHOLD).toBe(0.015);
    const now = 10_000;
    expect(resolveTailDrainMs({ meterSawSample: true, lastSpeechAt: now - 50 }, 0, now)).toBe(0);
    expect(resolveTailDrainMs({ meterSawSample: true, lastSpeechAt: now - 50 }, undefined, now)).toBe(380);
    expect(resolveTailDrainMs({ meterSawSample: true, lastSpeechAt: now - 180 }, undefined, now)).toBe(80);
    expect(resolveTailDrainMs({ meterSawSample: true }, undefined, now)).toBe(80);
    expect(resolveTailDrainMs({}, undefined, now)).toBe(380);
  });

  test("adaptive tail drain: ~80ms after silence, full 380ms while still speaking", async () => {
    const rec = await import("../lib/dictation-recorder");
    rec.setCachedDictationConfig({ provider: "local-http", polish: false, rawCapture: true } as never);
    withScriptProcessor = false;

    meterByte = 128; // silent meter
    await rec.startDictation();
    await flush(300);
    let recorder = recorders.at(-1)!;
    recorder.emit("a");
    let t0 = Date.now();
    await rec.stopDictation();
    const quietDrain = recorder.stoppedAt - t0;
    expect(quietDrain).toBeGreaterThanOrEqual(70);
    expect(quietDrain).toBeLessThan(250);

    meterByte = 170; // loud meter: speaking right up to Stop
    await rec.startDictation();
    await flush(200);
    recorder = recorders.at(-1)!;
    recorder.emit("b");
    t0 = Date.now();
    await rec.stopDictation();
    expect(recorder.stoppedAt - t0).toBeGreaterThanOrEqual(370);
  });

  test("sends from RAM without waiting on finishSpool; spool marks queue behind it; mono 20kbps capture + prewarm", async () => {
    const rec = await import("../lib/dictation-recorder");
    rec.setCachedDictationConfig({ provider: "local-http", polish: false, rawCapture: true, autoPaste: true } as never);
    withScriptProcessor = false;
    finishGate = new Promise((resolve) => { releaseFinish = resolve; });

    await rec.startDictation();
    expect(calls[0]?.method).toBe("dictation.prewarm");
    expect(constraints.at(-1)!.channelCount).toEqual({ ideal: 1 });
    const recorder = recorders.at(-1)!;
    expect(recorder.options?.audioBitsPerSecond).toBe(20_000);
    recorder.emit("ram-");
    recorder.emit("audio");
    await rec.stopDictation({ tailDrainMs: 0 });

    // Transcribed from the in-memory chunks while finishSpool is still blocked.
    const sent = transcribes();
    expect(sent).toHaveLength(1);
    expect(Buffer.from(String(sent[0]!.params.audioBase64), "base64").toString()).toBe("ram-audio");
    expect(sent[0]!.params).toMatchObject({ mimeType: "audio/webm;codecs=opus", audioPath: expect.stringMatching(/^\/spool\//) });
    expect(inserted).toEqual(["full recording text"]);
    expect(spoolEvents).not.toContain("finish:done");
    expect(spoolEvents).not.toContain("mark:completed");
    await flush();
    expect(spoolEvents).toContain("finish:start");
    expect(spoolEvents).not.toContain("mark:completed");

    releaseFinish!();
    await flush();
    expect(spoolEvents.slice(-2)).toEqual(["finish:done", "mark:completed"]);
  });

  test("falls back to the disk spool readback only when RAM has no chunks", async () => {
    const rec = await import("../lib/dictation-recorder");
    rec.setCachedDictationConfig({ provider: "local-http", polish: false, rawCapture: true } as never);
    withScriptProcessor = false;
    await rec.startDictation();
    await rec.stopDictation({ tailDrainMs: 0 });
    const sent = transcribes();
    expect(sent).toHaveLength(1);
    expect(Buffer.from(String(sent[0]!.params.audioBase64), "base64").toString()).toBe("from-disk");
    expect(sent[0]!.params.audioPath).toBe("/spool/final.webm");
  });
});

describe("dictation recorder PCM compaction + VAD pause-chunking", () => {
  test("short utterance with no mid-recording pause sends compacted 16kHz WAV", async () => {
    const rec = await import("../lib/dictation-recorder");
    rec.setCachedDictationConfig({ provider: "gemini", polish: true, rawCapture: true } as never);
    await rec.startDictation();
    const ctx = contexts.at(-1)!;
    expect(ctx.processor).toBeDefined();
    expect(ctx.analyser.connections).toContain(ctx.processor);
    feed(ctx.processor!, new Float32Array(16 * 600));
    feed(ctx.processor!, sine(2500));
    feed(ctx.processor!, new Float32Array(16 * 400));
    recorders.at(-1)!.emit("webm");
    await rec.stopDictation({ tailDrainMs: 0 });

    const sent = transcribes();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.params.mimeType).toBe("audio/wav");
    expect(sent[0]!.params.skipHistory).toBeUndefined();
    const wav = Buffer.from(String(sent[0]!.params.audioBase64), "base64");
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    // ~3.5s recorded → ~2.66s trimmed → ~1.97s at 1.35×.
    expect(Number(sent[0]!.params.durationMs)).toBeGreaterThan(1800);
    expect(Number(sent[0]!.params.durationMs)).toBeLessThan(2200);
    expect(calls.some((c) => c.method === "dictation.finalize")).toBe(false);
    // Tap disconnected on cleanup.
    expect(ctx.processor!.onaudioprocess).toBeNull();
  });

  test("pre-transcribes at natural pauses, streams partial text, and finalizes pre-polished Gemini chunks on Stop", async () => {
    const rec = await import("../lib/dictation-recorder");
    rec.setCachedDictationConfig({ provider: "gemini", polish: true, rawCapture: true } as never);
    let n = 0;
    handler = async (method, params) => {
      if (method === "dictation.transcribe" && params.skipHistory) return transcribeResult(`chunk ${++n}.`);
      if (method === "dictation.finalize") return transcribeResult(String(params.rawText));
      return { ok: true };
    };
    await rec.startDictation();
    const ctx = contexts.at(-1)!;
    feed(ctx.processor!, sine(4000));
    expect(transcribes()).toHaveLength(0); // no pause yet
    feed(ctx.processor!, new Float32Array(16 * 800));
    expect(transcribes()).toHaveLength(1);
    await flush();
    feed(ctx.processor!, sine(1500, 0.3, 330));
    recorders.at(-1)!.emit("webm");
    await rec.stopDictation({ tailDrainMs: 0 });

    const chunks = transcribes();
    expect(chunks).toHaveLength(2);
    for (const chunk of chunks) {
      expect(chunk.params).toMatchObject({ mimeType: "audio/wav", skipHistory: true });
      expect(chunk.params.rawOnly).toBeUndefined(); // single-pass Gemini polishes each chunk
      expect(chunk.params.entryId).toBeUndefined();
    }
    const finalize = calls.find((c) => c.method === "dictation.finalize")!;
    expect(finalize.params).toMatchObject({
      rawText: "chunk 1. chunk 2.", provider: "gemini", alreadyPolished: true, mimeType: "audio/webm;codecs=opus",
      audioPath: expect.stringMatching(/^\/spool\//),
    });
    expect(finalize.params.entryId).toEqual(expect.stringMatching(/^dct_/));
    expect(inserted).toEqual(["chunk 1. chunk 2."]);
  });

  test("non-Gemini engines send raw chunks and let finalize polish once", async () => {
    const rec = await import("../lib/dictation-recorder");
    rec.setCachedDictationConfig({ provider: "groq", polish: true, rawCapture: true } as never);
    handler = async (method, params) => {
      if (method === "dictation.transcribe") return transcribeResult("", { rawText: "raw bit", text: "raw bit", provider: "groq", polished: false });
      if (method === "dictation.finalize") return transcribeResult("Polished.", { provider: "groq", polished: true, rawText: String(params.rawText) });
      return { ok: true };
    };
    await rec.startDictation();
    const ctx = contexts.at(-1)!;
    feed(ctx.processor!, sine(3800));
    feed(ctx.processor!, new Float32Array(16 * 700));
    feed(ctx.processor!, sine(600));
    await rec.stopDictation({ tailDrainMs: 0 });
    const chunks = transcribes();
    expect(chunks).toHaveLength(2);
    expect(chunks.every((c) => c.params.rawOnly === true)).toBe(true);
    expect(calls.find((c) => c.method === "dictation.finalize")!.params).toMatchObject({ rawText: "raw bit raw bit", provider: "groq", alreadyPolished: false });
    expect(inserted).toEqual(["Polished."]);
  });

  test("a failed chunk or an old pod without dictation.finalize falls back to the full recording", async () => {
    const rec = await import("../lib/dictation-recorder");
    rec.setCachedDictationConfig({ provider: "gemini", polish: true, rawCapture: true } as never);
    for (const failure of ["chunk", "finalize"] as const) {
      calls.length = 0;
      inserted.length = 0;
      handler = async (method, params) => {
        if (method === "dictation.transcribe" && params.skipHistory) {
          if (failure === "chunk") throw new Error("Gemini transcription failed (503)");
          return transcribeResult("chunk");
        }
        if (method === "dictation.finalize") throw new Error("method_not_found: unknown method dictation.finalize");
        if (method === "dictation.transcribe") return transcribeResult("whole thing");
        return { ok: true };
      };
      await rec.startDictation();
      const ctx = contexts.at(-1)!;
      feed(ctx.processor!, sine(3800));
      feed(ctx.processor!, new Float32Array(16 * 700));
      recorders.at(-1)!.emit("full-webm");
      await rec.stopDictation({ tailDrainMs: 0 });
      const full = transcribes().filter((c) => !c.params.skipHistory);
      expect(full).toHaveLength(1);
      expect(full[0]!.params.mimeType).toBe("audio/webm;codecs=opus");
      expect(Buffer.from(String(full[0]!.params.audioBase64), "base64").toString()).toBe("full-webm");
      expect(calls.some((c) => c.method === "dictation.finalize")).toBe(failure === "finalize");
      expect(inserted).toEqual(["whole thing"]);
    }
  });

  test("local engines never pre-transcribe; cancel disconnects the tap and ignores in-flight chunks", async () => {
    const rec = await import("../lib/dictation-recorder");
    rec.setCachedDictationConfig({ provider: "local-cli", polish: true, rawCapture: true } as never);
    await rec.startDictation();
    let ctx = contexts.at(-1)!;
    feed(ctx.processor!, sine(4000));
    feed(ctx.processor!, new Float32Array(16 * 800));
    expect(transcribes()).toHaveLength(0);
    await rec.cancelDictation();

    rec.setCachedDictationConfig({ provider: "gemini", polish: true, rawCapture: true } as never);
    let release!: () => void;
    handler = async (method) => {
      if (method === "dictation.transcribe") {
        await new Promise<void>((r) => { release = r; });
        return transcribeResult("late chunk");
      }
      return { ok: true };
    };
    await rec.startDictation();
    ctx = contexts.at(-1)!;
    feed(ctx.processor!, sine(4000));
    feed(ctx.processor!, new Float32Array(16 * 800));
    expect(transcribes()).toHaveLength(1);
    await rec.cancelDictation();
    expect(ctx.processor!.onaudioprocess).toBeNull();
    release();
    await flush();
    expect(rec.getDictationState().phase).toBe("idle");
    expect(calls.some((c) => c.method === "dictation.finalize")).toBe(false);
  });
});

describe("starting while the microphone is still opening", () => {
  const holdMic = () => {
    let release!: () => void;
    micGate = new Promise<void>((resolve) => { release = resolve; });
    return release;
  };

  test("a second start opens no second session, and the one recording can be stopped", async () => {
    const rec = await import("../lib/dictation-recorder");
    const release = holdMic();
    const before = recorders.length;
    const first = rec.startDictation();
    const second = rec.startDictation();
    const pushToTalk = rec.handleDictationHotkey("start");
    await flush();
    release();
    await Promise.all([first, second, pushToTalk]);
    expect(opened).toHaveLength(1);
    expect(recorders.length - before).toBe(1);
    expect(rec.isDictationRecording()).toBe(true);
    await rec.cancelDictation();
    expect(opened[0]!.tracks[0]!.stopped).toBe(true);
    expect(recorders.at(-1)!.state).toBe("inactive");
  });

  test("a stop, cancel or second toggle releases the microphone, and the next start works", async () => {
    const rec = await import("../lib/dictation-recorder");
    const aborts = [
      () => rec.handleDictationHotkey("stop"), () => rec.cancelDictation(), () => rec.stopDictation(), () => rec.toggleDictation(),
    ];
    for (const abort of aborts) {
      opened.length = 0;
      const before = recorders.length;
      const release = holdMic();
      const starting = rec.toggleDictation();
      await flush();
      await abort();
      release();
      await starting;
      expect(opened).toHaveLength(1);
      expect(opened[0]!.tracks[0]!.stopped).toBe(true);
      expect(recorders.length).toBe(before);
      expect(rec.isDictationRecording()).toBe(false);
    }
    micGate = Promise.resolve();
    await rec.startDictation();
    expect(rec.isDictationRecording()).toBe(true);
    await rec.cancelDictation();
  });

  test("a recording that begins says so at once, with its microphone: an older phase would tell the field that it ended", async () => {
    const rec = await import("../lib/dictation-recorder");
    micGate = Promise.resolve();
    await rec.startDictation();
    await rec.cancelDictation();
    const seen: [string, boolean][] = [];
    const off = rec.subscribeDictationState((next) => { seen.push([next.phase, !!next.mic]); });
    seen.length = 0;
    await rec.startDictation();
    off();
    await rec.cancelDictation();
    expect(seen[0]).toEqual(["listening", true]);
  });
});
