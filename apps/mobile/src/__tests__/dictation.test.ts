import { beforeEach, expect, test } from "bun:test";
import { android, androidCalls, emitAndroid, resetNative } from "./helpers/native-mocks";
import { now } from "./helpers/fixtures";
import { newId } from "@helm/protocol";

const { DictationController, createNativeCapture, joinDictatedText } = await import("../lib/dictation");
type Capture = import("../lib/dictation").AudioCapture;
type Pod = import("../lib/dictation").DictationPod;

beforeEach(() => resetNative());

const config = { agentRoleId: "", autoPaste: true, snippets: [{ trigger: "my link", replacement: "https://x.dev" }] };
const entry = (text: string) => ({
  id: `d-${Math.random()}`, status: "completed" as const, rawText: text, text, provider: "groq", polished: true,
  durationMs: 1000, createdAt: now(),
});

function fakePod(handlers: Record<string, (params: unknown) => unknown>) {
  const calls: { method: string; params: unknown }[] = [];
  let revision = 1;
  const listeners = new Set<() => void>();
  const pod = {
    getSnapshot: () => ({ state: "online", revision, url: "https://helm.example", streaming: true }),
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    callSystem: async (method: string, params: unknown) => {
      calls.push({ method, params });
      const handler = handlers[method];
      if (!handler) throw new Error(`Unexpected ${method}`);
      return handler(params);
    },
  } as unknown as Pod;
  return { pod, calls, bump: () => { revision++; listeners.forEach((listener) => listener()); } };
}

function fakeCapture(): Capture & { levels?: (level: number, ms: number) => void } {
  const capture: Capture & { levels?: (level: number, ms: number) => void } = {
    async start(onLevel) { capture.levels = onLevel; },
    async stop() { return { audioBase64: "AAAA", mimeType: "audio/wav", durationMs: 1500 }; },
    async cancel() {},
  };
  return capture;
}

const bridgeSpy = () => {
  const synced: unknown[] = [];
  return { bridge: { syncVoiceConfig: async (options: unknown) => { synced.push(options); } }, synced };
};

test("loadConfig caches settings and pushes snippets / agent / autoPaste to native voice", async () => {
  const { pod } = fakePod({ "dictation.get": () => ({ config: { ...config, agentRoleId: "agt_x" }, status: { ready: true }, history: [entry("hi")] }) });
  const { bridge, synced } = bridgeSpy();
  const controller = new DictationController(pod, bridge as never, fakeCapture);
  const result = await controller.loadConfig();
  expect(result?.history).toHaveLength(1);
  expect(controller.getSnapshot().config?.agentRoleId).toBe("agt_x");
  expect(synced).toEqual([{ agentRoleId: "agt_x", autoPaste: true, snippets: config.snippets }]);
});

test("dictate mode records, transcribes and returns polished text", async () => {
  const { pod, calls } = fakePod({ "dictation.transcribe": () => ({ entry: entry("Hello there"), text: "Hello there", rawText: "hello there", provider: "groq", polished: true, latencyMs: 420 }) });
  const capture = fakeCapture();
  const controller = new DictationController(pod, undefined, () => capture);
  expect(await controller.startRecording("dictate")).toBe(true);
  capture.levels?.(0.6, 800);
  expect(controller.getSnapshot()).toMatchObject({ phase: "recording", level: 0.6, durationMs: 800 });
  const result = await controller.stopAndProcess();
  expect(result).toEqual({ ok: true, mode: "dictate", text: "Hello there" });
  expect(calls[0]).toEqual({ method: "dictation.transcribe", params: { audioBase64: "AAAA", mimeType: "audio/wav", durationMs: 1500, appName: "Helm Mobile" } });
  expect(controller.getSnapshot()).toMatchObject({ phase: "idle", lastText: "Hello there", lastProvider: "groq", lastLatencyMs: 420, retryable: false });
  expect(controller.getSnapshot().history[0]!.text).toBe("Hello there");
});

test("talk-to-agent dispatches the transcript through run.dispatch with the configured agent", async () => {
  const runId = newId("run");
  const threadId = newId("thread");
  const { pod, calls } = fakePod({
    "dictation.get": () => ({ config: { ...config, agentRoleId: "agt_helper" }, status: { ready: true }, history: [] }),
    "dictation.transcribe": () => ({ entry: entry("Book a flight"), text: "Book a flight", rawText: "book a flight", provider: "groq", polished: true, latencyMs: 300 }),
    "run.dispatch": () => ({ runId, threadId }),
  });
  const controller = new DictationController(pod, undefined, fakeCapture);
  await controller.loadConfig();
  await controller.startRecording("agent");
  const result = await controller.stopAndProcess();
  expect(result).toEqual({ ok: true, mode: "agent", text: "Book a flight", threadId, runId });
  expect(calls.at(-1)).toEqual({ method: "run.dispatch", params: { content: "Book a flight", agent: "agt_helper" } });
  expect(controller.getSnapshot()).toMatchObject({ phase: "idle", lastThreadId: threadId });
});

test("a failed transcription keeps the audio and retryLast re-transcribes it", async () => {
  let fail = true;
  const { pod, calls } = fakePod({
    "dictation.transcribe": () => {
      if (fail) throw new Error("Provider timeout");
      return { entry: entry("Retry worked"), text: "Retry worked", rawText: "retry worked", provider: "groq", polished: false, latencyMs: 100 };
    },
  });
  const controller = new DictationController(pod, undefined, fakeCapture);
  await controller.startRecording();
  expect(await controller.stopAndProcess()).toEqual({ ok: false, error: "Provider timeout" });
  expect(controller.getSnapshot()).toMatchObject({ phase: "error", retryable: true, lastError: "Provider timeout" });
  fail = false;
  expect(await controller.retryLast()).toEqual({ ok: true, mode: "dictate", text: "Retry worked" });
  expect(calls.filter((call) => call.method === "dictation.transcribe")).toHaveLength(2);
  expect(await controller.retryLast()).toEqual({ ok: false, error: "Nothing to retry" });
});

test("a failed agent handoff retries only run.dispatch, not transcription", async () => {
  let fail = true;
  const { pod, calls } = fakePod({
    "dictation.transcribe": () => ({ entry: entry("Ping the team"), text: "Ping the team", rawText: "ping the team", provider: "groq", polished: true, latencyMs: 100 }),
    "run.dispatch": () => {
      if (fail) throw new Error("Pod offline");
      return { runId: newId("run"), threadId: newId("thread") };
    },
  });
  const controller = new DictationController(pod, undefined, fakeCapture);
  await controller.startRecording("agent");
  expect(await controller.stopAndProcess()).toEqual({ ok: false, error: "Pod offline" });
  expect(controller.getSnapshot()).toMatchObject({ phase: "error", retryable: true });
  fail = false;
  const result = await controller.retryLast();
  expect(result.ok && result.mode).toBe("agent");
  expect(calls.filter((call) => call.method === "dictation.transcribe")).toHaveLength(1);
  expect(calls.filter((call) => call.method === "run.dispatch")).toHaveLength(2);
});

test("cancel discards the recording; empty transcripts are not retryable", async () => {
  const { pod } = fakePod({ "dictation.transcribe": () => ({ entry: entry(""), text: " ", rawText: "", provider: "groq", polished: false, latencyMs: 10 }) });
  let cancelled = false;
  const controller = new DictationController(pod, undefined, () => ({ ...fakeCapture(), async cancel() { cancelled = true; } }));
  await controller.startRecording();
  await controller.cancelRecording();
  expect(cancelled).toBe(true);
  expect(controller.getSnapshot().phase).toBe("idle");
  await controller.startRecording();
  expect(await controller.stopAndProcess()).toEqual({ ok: false, error: "No speech was detected" });
  expect(controller.getSnapshot().retryable).toBe(false);
});

test("a pod switch resets cached config and history", async () => {
  const { pod, bump } = fakePod({ "dictation.get": () => ({ config, status: { ready: true }, history: [entry("a")] }) });
  const controller = new DictationController(pod, undefined, fakeCapture);
  controller.start();
  await controller.loadConfig();
  bump();
  expect(controller.getSnapshot()).toMatchObject({ config: undefined, history: [] });
  controller.stop();
});

test("native Android capture streams levels and returns WAV audio", async () => {
  android.isSupported = true;
  const capture = createNativeCapture();
  const levels: number[] = [];
  await capture.start((level) => levels.push(level));
  emitAndroid("onVoiceLevel", { level: 0.4, durationMs: 300 });
  expect(levels).toEqual([0.4]);
  expect(await capture.stop()).toEqual({ audioBase64: "UklGRg==", mimeType: "audio/wav", durationMs: 1200 });
  emitAndroid("onVoiceLevel", { level: 0.9, durationMs: 600 });
  expect(levels).toEqual([0.4]);
  expect(androidCalls.map((call) => call.method)).toEqual(["getCapabilities", "startNativeRecording", "stopNativeRecording"]);
});

test("joinDictatedText inserts with smart spacing", () => {
  expect(joinDictatedText("", " Hello ")).toBe("Hello");
  expect(joinDictatedText("Hi", "there")).toBe("Hi there");
  expect(joinDictatedText("Hi\n", "there")).toBe("Hi\nthere");
  expect(joinDictatedText("Hi", "  ")).toBe("Hi");
});
