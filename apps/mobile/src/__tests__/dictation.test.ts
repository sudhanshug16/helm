import { beforeEach, expect, test } from "bun:test";
import { android, androidCalls, emitAndroid, resetNative, secure, storage } from "./helpers/native-mocks";
import { FakeSocket, healthFixture, installRpc, now } from "./helpers/fixtures";
import { newId } from "@helm/protocol";

const { DictationController, createNativeCapture, joinDictatedText } = await import("../lib/dictation");
const { PODS_LIST_KEY, PodClient, PodRpcError, podTokenKey } = await import("../lib/pod-client");
type Capture = import("../lib/dictation").AudioCapture;
type Pod = import("../lib/dictation").DictationPod;

beforeEach(() => resetNative());

const config = { autoPaste: true, snippets: [{ trigger: "my link", replacement: "https://x.dev" }] };
const entry = (text: string) => ({
  id: `d-${Math.random()}`, status: "completed" as const, rawText: text, text, provider: "groq", polished: true,
  durationMs: 1000, createdAt: now(),
});

const DESKTOP = { url: "https://desktop.example", name: "desktop" };
const LAPTOP = { url: "https://laptop.example", name: "laptop" };

/** `switchTo` and `forget` notify in the order `PodClient` does. */
function fakePod(handlers: Record<string, (params: unknown) => unknown>) {
  const calls: { method: string; params: unknown; url: string }[] = [];
  let revision = 1;
  let url = DESKTOP.url;
  let pods = [DESKTOP, LAPTOP];
  const listeners = new Set<() => void>();
  const podListeners = new Set<() => void>();
  const pod = {
    getSnapshot: () => ({ state: "online", revision, url, streaming: true }),
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getPods: () => pods,
    subscribePods: (listener: () => void) => { podListeners.add(listener); return () => { podListeners.delete(listener); }; },
    callSystem: async (method: string, params: unknown) => {
      calls.push({ method, params, url });
      const handler = handlers[method] ?? (method === "dictation.get" ? () => ({ config, status: { ready: true }, history: [] }) : undefined);
      if (!handler) throw new Error(`Unexpected ${method}`);
      return handler(params);
    },
  } as unknown as Pod;
  const switchTo = (next: string) => { url = next; revision++; listeners.forEach((listener) => listener()); };
  return {
    pod, calls, switchTo, bump: () => switchTo(url),
    forget: (gone: string) => {
      pods = pods.filter((saved) => saved.url !== gone);
      podListeners.forEach((listener) => listener());
      if (url === gone) switchTo(pods[0]?.url ?? "");
    },
    sent: (method: string) => calls.filter((call) => call.method === method),
  };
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

test("loadConfig caches settings and pushes snippets / autoPaste to native voice", async () => {
  const { pod } = fakePod({ "dictation.get": () => ({ config, status: { ready: true }, history: [entry("hi")] }) });
  const { bridge, synced } = bridgeSpy();
  const controller = new DictationController(pod, bridge as never, fakeCapture);
  const result = await controller.loadConfig();
  expect(result?.history).toHaveLength(1);
  expect(controller.getSnapshot().config?.autoPaste).toBe(true);
  expect(synced).toEqual([{ autoPaste: true, snippets: config.snippets }]);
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
  expect(calls[0]).toMatchObject({ method: "dictation.transcribe", params: { entryId: expect.stringMatching(/^dct_/), audioBase64: "AAAA", mimeType: "audio/wav", durationMs: 1500, appName: "Helm Mobile" } });
  expect(controller.getSnapshot()).toMatchObject({ phase: "idle", lastText: "Hello there", lastProvider: "groq", lastLatencyMs: 420, retryable: false });
  expect(controller.getSnapshot().history[0]!.text).toBe("Hello there");
});

test("talk-to-agent dispatches the transcript to Helm through run.dispatch", async () => {
  const threadId = newId("thread");
  const { pod, calls } = fakePod({
    "dictation.get": () => ({ config, status: { ready: true }, history: [] }),
    "dictation.transcribe": () => ({ entry: entry("Book a flight"), text: "Book a flight", rawText: "book a flight", provider: "groq", polished: true, latencyMs: 300 }),
    "run.dispatch": () => ({ runId: newId("run"), threadId }),
  });
  const controller = new DictationController(pod, undefined, fakeCapture);
  await controller.loadConfig();
  await controller.startRecording("agent");
  const result = await controller.stopAndProcess();
  expect(result).toEqual({ ok: true, mode: "agent", text: "Book a flight", threadId });
  expect(calls.at(-1)).toMatchObject({ method: "run.dispatch", params: { content: "Book a flight", messageId: expect.stringMatching(/^msg_/), from: "phone", timezone: expect.any(String) } });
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
  // The retry is the same message to the pod, so a lost reply does not post it twice.
  const [first, second, ...more] = calls.filter((call) => call.method === "run.dispatch");
  expect(second!.params).toEqual(first!.params);
  expect(more).toEqual([]);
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

/* ------------------------------------------------------------------------ */
/* Connection changes                                                       */
/* ------------------------------------------------------------------------ */

const reply = (text: string) => ({ entry: entry(text), text, rawText: text, provider: "groq", polished: true, latencyMs: 5 });
const until = async (check: () => boolean) => {
  const deadline = Date.now() + 4_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await Bun.sleep(1);
  }
};
const SWITCHED = "Helm switched to laptop. Your recording is kept. Retry sends it to laptop.";

/** A controller whose capture counts cancels and whose first upload is answered by the test. */
function session(handlers: Parameters<typeof fakePod>[0] = {}) {
  let answer!: { resolve(value: unknown): void; reject(error: Error): void };
  let uploads = 0;
  const fake = fakePod({
    "dictation.transcribe": () => ++uploads === 1
      ? new Promise((resolve, reject) => { answer = { resolve, reject }; }) : reply("Second try"),
    ...handlers,
  });
  let cancels = 0;
  const controller = new DictationController(fake.pod, undefined, () => ({ ...fakeCapture(), async cancel() { cancels++; } }));
  controller.start();
  return {
    ...fake, controller, cancels: () => cancels, answer: () => answer,
    /** Records and starts the upload; `result` settles once it is answered. */
    async begin(mode: "dictate" | "agent" = "dictate") {
      await controller.startRecording(mode);
      const result = controller.stopAndProcess();
      await until(() => fake.sent("dictation.transcribe").length === 1);
      return { result };
    },
  };
}

test("a failed recording survives a pod switch and goes to the new pod only on Retry", async () => {
  const s = session();
  const { result } = await s.begin();
  s.answer().reject(new Error("Pod request timed out"));
  expect((await result).ok).toBe(false);
  s.switchTo(LAPTOP.url);
  expect(s.controller.getSnapshot()).toMatchObject({ phase: "error", retryable: true, lastError: SWITCHED });
  expect(s.sent("dictation.transcribe")).toHaveLength(1);
  expect(await s.controller.retryLast()).toEqual({ ok: true, mode: "dictate", text: "Second try" });
  const [first, second] = s.sent("dictation.transcribe");
  expect([first!.url, second!.url]).toEqual([DESKTOP.url, LAPTOP.url]);
  // The same entry id: pods that share a history show the recording once.
  expect(second!.params).toEqual(first!.params);
  expect(await s.controller.retryLast()).toEqual({ ok: false, error: "Nothing to retry" });
});

test("a pod switch during an upload keeps the recording and says where Retry sends it", async () => {
  const s = session();
  const { result } = await s.begin();
  s.switchTo(LAPTOP.url);
  s.answer().reject(new Error("Pod request canceled"));
  expect(await result).toEqual({ ok: false, error: SWITCHED });
  expect(s.controller.getSnapshot()).toMatchObject({ phase: "error", retryable: true });
  expect(s.sent("dictation.transcribe")).toHaveLength(1);
  expect((await s.controller.retryLast()).ok).toBe(true);
});

test("a transcript that still arrives from the first pod is used, not transcribed again", async () => {
  const s = session();
  const { result } = await s.begin();
  s.switchTo(LAPTOP.url);
  s.answer().resolve(reply("In time"));
  expect(await result).toEqual({ ok: true, mode: "dictate", text: "In time" });
  expect(s.controller.getSnapshot()).toMatchObject({ phase: "idle", retryable: false });
});

test("Retry takes a transcript the first pod finished after the connection dropped", async () => {
  let id = "";
  const s = session({ "dictation.get": () => ({ config, status: { ready: true }, history: [{ ...entry("Already done"), id }] }) });
  const { result } = await s.begin();
  id = (s.sent("dictation.transcribe")[0]!.params as { entryId: string }).entryId;
  s.switchTo(LAPTOP.url);
  s.answer().reject(new Error("Pod request canceled"));
  await result;
  expect(await s.controller.retryLast()).toEqual({ ok: true, mode: "dictate", text: "Already done" });
  expect(s.sent("dictation.transcribe")).toHaveLength(1);
});

test("a pod that refused the recording is not asked whether it finished", async () => {
  const s = session();
  const { result } = await s.begin();
  s.answer().reject(new PodRpcError("internal", "No dictation engine is configured"));
  expect(await result).toEqual({ ok: false, error: "No dictation engine is configured" });
  expect((await s.controller.retryLast()).ok).toBe(true);
  expect(s.sent("dictation.get")).toHaveLength(0);
});

test("recording continues across a pod switch, and Done asks before using the new pod", async () => {
  const s = session({ "dictation.transcribe": () => reply("Whole thought") });
  await s.controller.startRecording("dictate");
  s.switchTo(LAPTOP.url);
  expect(s.controller.getSnapshot().phase).toBe("recording");
  expect(s.cancels()).toBe(0);
  expect(await s.controller.stopAndProcess()).toEqual({ ok: false, error: SWITCHED });
  expect(s.sent("dictation.transcribe")).toHaveLength(0);
  expect(await s.controller.retryLast()).toEqual({ ok: true, mode: "dictate", text: "Whole thought" });
  expect(s.sent("dictation.transcribe")[0]!.url).toBe(LAPTOP.url);
});

test("re-pairing the same pod keeps a recording, an upload and a failed one, without asking about another pod", async () => {
  const recording = session({ "dictation.transcribe": () => reply("Same pod") });
  await recording.controller.startRecording("dictate");
  recording.bump();
  expect((await recording.controller.stopAndProcess()).ok).toBe(true);

  const s = session();
  const { result } = await s.begin();
  s.bump();
  s.answer().reject(new Error("Pod request canceled"));
  const kept = "The connection to desktop changed. Your recording is kept. Retry sends it to desktop.";
  expect(await result).toEqual({ ok: false, error: kept });
  s.bump();
  expect(s.controller.getSnapshot()).toMatchObject({ retryable: true, lastError: kept });
  expect((await s.controller.retryLast()).ok).toBe(true);
});

test("forgetting the pod discards its recording at every stage, and a late reply changes nothing", async () => {
  const recording = session();
  await recording.controller.startRecording("dictate");
  recording.forget(DESKTOP.url);
  expect(recording.cancels()).toBe(1);

  const failed = session({ "dictation.transcribe": () => { throw new Error("Pod request timed out"); } });
  await failed.controller.startRecording("dictate");
  await failed.controller.stopAndProcess();
  // Failover first: the recording still belongs to the pod it was made for.
  failed.switchTo(LAPTOP.url);
  failed.forget(DESKTOP.url);

  const uploading = session();
  const { result } = await uploading.begin();
  uploading.forget(DESKTOP.url);
  uploading.answer().resolve(reply("Too late"));
  expect((await result).ok).toBe(false);

  for (const { controller } of [recording, failed, uploading]) {
    expect(controller.getSnapshot()).toMatchObject({ phase: "idle", retryable: false, lastError: undefined });
    expect(controller.getSnapshot().lastText).toBeUndefined();
    expect(await controller.retryLast()).toEqual({ ok: false, error: "Nothing to retry" });
  }
});

test("forgetting another pod keeps the recording", async () => {
  const s = session();
  await s.controller.startRecording("dictate");
  s.forget(LAPTOP.url);
  expect(s.controller.getSnapshot().phase).toBe("recording");
  expect(s.cancels()).toBe(0);
});

test("cancelling while the microphone starts leaves it off", async () => {
  let started!: () => void;
  let cancels = 0;
  const controller = new DictationController(fakePod({}).pod, undefined, () => ({
    ...fakeCapture(), start: () => new Promise<void>((resolve) => { started = resolve; }), async cancel() { cancels++; },
  }));
  const start = controller.startRecording();
  await controller.cancelRecording();
  started();
  expect(await start).toBe(false);
  expect(cancels).toBe(1);
  expect(controller.getSnapshot().phase).toBe("idle");
});

test("an agent request cut off by a switch is kept, not sent to the new pod's agent by itself", async () => {
  let cut: ((error: Error) => void) | undefined;
  const threadId = newId("thread");
  const s = session({
    "dictation.transcribe": () => reply("Book a flight"),
    "run.dispatch": () => cut ? { runId: newId("run"), threadId } : new Promise((_, reject) => { cut = reject; }),
  });
  await s.controller.startRecording("agent");
  const result = s.controller.stopAndProcess();
  await until(() => Boolean(cut));
  s.switchTo(LAPTOP.url);
  cut?.(new Error("Pod request canceled"));
  expect(await result).toEqual({
    ok: false,
    error: "Helm switched to laptop. Your request is kept. Retry sends it to laptop. The agent on desktop may already have it, so check there first.",
  });
  expect(s.sent("run.dispatch")).toHaveLength(1);
  // Choosing another mode for the next recording does not change this one.
  s.controller.setMode("dictate");
  expect(await s.controller.retryLast()).toEqual({ ok: true, mode: "agent", text: "Book a flight", threadId });
  expect(s.sent("dictation.transcribe")).toHaveLength(1);
});

test("with the real client: failover keeps the upload, forgetting the pod drops it", async () => {
  const socket = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  let down = false;
  const rpc = installRpc({
    "system.health": (_params, url) => { if (down && url.startsWith(DESKTOP.url)) throw new Error("Pod is away"); return healthFixture(); },
    "dictation.get": () => { throw new Error("Not now"); },
    "dictation.transcribe": (_params, url) => url.startsWith(DESKTOP.url) ? new Promise(() => undefined) : reply("From the laptop"),
  });
  // The fake never answers an aborted request by itself.
  const answering = globalThis.fetch;
  globalThis.fetch = ((input: string, init: RequestInit) => Promise.race([
    answering(input, init),
    new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true })),
  ])) as unknown as typeof fetch;
  const pod = new PodClient();
  const controller = new DictationController(pod, undefined, fakeCapture);
  const uploads = () => rpc.calls.filter((call) => call.method === "dictation.transcribe").map((call) => new URL(call.url).origin);
  try {
    controller.start();
    storage.set(PODS_LIST_KEY, JSON.stringify([
      { url: LAPTOP.url, name: LAPTOP.name, meshId: "mesh:shared" },
      { url: DESKTOP.url, name: DESKTOP.name, meshId: "mesh:shared" },
    ]));
    storage.set("helm.pod.origin", DESKTOP.url);
    secure.set(podTokenKey(LAPTOP.url), "b");
    secure.set(podTokenKey(DESKTOP.url), "a");
    await pod.restore();
    pod.start();
    await until(() => pod.getSnapshot().state === "online");
    await controller.startRecording("dictate");
    const upload = controller.stopAndProcess();
    await until(() => uploads().length === 1);
    down = true;
    await pod.refreshHealth();
    expect(await upload).toEqual({ ok: false, error: SWITCHED });
    expect(uploads()).toEqual([DESKTOP.url]);
    expect(await controller.retryLast()).toEqual({ ok: true, mode: "dictate", text: "From the laptop" });
    expect(uploads()).toEqual([DESKTOP.url, LAPTOP.url]);

    await controller.startRecording("dictate");
    await pod.forget();
    expect(pod.getSettings()?.url).toBe(DESKTOP.url);
    expect(controller.getSnapshot()).toMatchObject({ phase: "idle", retryable: false });
    expect(await controller.stopAndProcess()).toEqual({ ok: false, error: "Not recording" });
  } finally {
    controller.stop();
    pod.stop();
    rpc.restore();
    globalThis.WebSocket = socket;
  }
});
