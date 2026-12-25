/** Time is simulated: `pass` moves the clock, nothing here waits. It starts in 1970, or ids made here would
 * lie ahead of the ones other tests in this process make. */
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { DictationConfig } from "@helm/protocol";
import { resetNative } from "./helpers/native-mocks";
import { FakeXhr } from "../../../../packages/protocol/src/__tests__/fake-xhr";
import { FakeSocket, healthFixture, installRpc, now } from "./helpers/fixtures";

const { PodClient } = await import("../lib/pod-client");
const { DictationController } = await import("../lib/dictation");

const originalSocket = globalThis.WebSocket;
let pod: InstanceType<typeof PodClient>;
let rpc: ReturnType<typeof installRpc>;
let restoreXhr: () => void;
let history: unknown[];
beforeEach(async () => {
  resetNative();
  history = [];
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  rpc = installRpc({
    "system.health": () => healthFixture(),
    "dictation.get": () => ({ config: DictationConfig.parse({}), status: { ready: true, providers: [], polishAvailable: false, polishDetail: "" }, history }),
  });
  restoreXhr = FakeXhr.install();
  pod = new PodClient();
  await pod.addPod("https://helm.example", "tok-1");
  jest.useFakeTimers({ now: 1 });
});
afterEach(() => {
  jest.useRealTimers();
  pod.stop();
  restoreXhr();
  rpc.restore();
  globalThis.WebSocket = originalSocket;
});

const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
const pass = (seconds: number) => jest.advanceTimersByTime(seconds * 1000);
const move = (xhr: FakeXhr, seconds: number) => { for (let at = 0; at < seconds; at += 5) { pass(5); xhr.upload.onprogress!(); } };
const uploads = () => FakeXhr.all.map((xhr) => JSON.parse(String(xhr.body)) as { id: string; method: string; params: { entryId: string } });
const entry = (id: string) => ({ id, status: "completed", rawText: "hello", text: "hello", provider: "groq", polished: true, durationMs: 60_000, createdAt: now() });
const answer = (index: number) => {
  const { id, params } = uploads()[index]!;
  FakeXhr.all[index]!.answer({ id, ok: true, result: { entry: entry(params.entryId), text: "hello", rawText: "hello", provider: "groq", polished: true, latencyMs: 1 } });
};

/** A minute of speech, stopped and on its way to the pod. */
async function sending() {
  const controller = new DictationController(pod, undefined, () => ({
    async start() {}, async cancel() {},
    async stop() { return { audioBase64: "A".repeat(2_560_000), mimeType: "audio/wav", durationMs: 60_000 }; },
  }));
  await controller.startRecording("dictate");
  const result = controller.stopAndProcess();
  await settle();
  expect(uploads()).toMatchObject([{ method: "dictation.transcribe" }]);
  return { controller, result, xhr: FakeXhr.all[0]! };
}

test("a recording that keeps moving may take longer than 65 seconds", async () => {
  const { controller, result, xhr } = await sending();
  expect(xhr.headers).toMatchObject({ authorization: "Bearer tok-1", "content-type": "application/json" });
  move(xhr, 200);
  await settle();
  expect(controller.getSnapshot().phase).toBe("transcribing");
  answer(0);
  expect(await result).toMatchObject({ ok: true, text: "hello" });
});

test("a hung pod is noticed after 65 seconds of silence, and the recording is kept", async () => {
  const { controller, result, xhr } = await sending();
  pass(64);
  await settle();
  expect(controller.getSnapshot().phase).toBe("transcribing");
  pass(1);
  expect(await result).toEqual({ ok: false, error: "Pod request timed out" });
  expect(xhr.aborted).toBe(true);
  expect(controller.getSnapshot().retryable).toBe(true);
});

test("after a drop at 90%, retrying sends the same recording under the same id", async () => {
  const { controller, result, xhr } = await sending();
  move(xhr, 90);
  xhr.onerror!();
  expect(await result).toMatchObject({ ok: false });
  const retry = controller.retryLast();
  await settle();
  answer(1);
  expect(await retry).toMatchObject({ ok: true, text: "hello" });
  expect(uploads()[1]!.params).toEqual(uploads()[0]!.params);
});

test("when only the reply was lost, retrying does not transcribe again", async () => {
  const { controller, result, xhr } = await sending();
  history = [entry(uploads()[0]!.params.entryId)];
  xhr.onerror!();
  await result;
  expect(await controller.retryLast()).toMatchObject({ ok: true, text: "hello" });
  expect(FakeXhr.all).toHaveLength(1);
});

test("cancel stops the upload and drops the recording", async () => {
  const { controller, result, xhr } = await sending();
  move(xhr, 100);
  await controller.cancelRecording();
  expect(xhr.aborted).toBe(true);
  expect(await result).toMatchObject({ ok: false });
  expect(controller.getSnapshot()).toMatchObject({ phase: "idle", retryable: false, lastError: undefined });
  expect(await controller.retryLast()).toEqual({ ok: false, error: "Nothing to retry" });
});

test("small requests still use fetch", async () => {
  await pod.callSystem("dictation.get", {});
  expect(FakeXhr.all).toHaveLength(0);
});
