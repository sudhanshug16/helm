/** Time is simulated: `pass` moves the clock, nothing here waits. It starts in 1970, or ids made here would
 * lie ahead of the ones other tests in this process make. */
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { FakeXhr } from "../../../../../packages/protocol/src/__tests__/fake-xhr";
import { HelmClient, PodUnreachableError } from "../helm-client";
import { addPendingAttachments, clearAllPendingAttachments, getPendingAttachments, removePendingAttachments, retryPendingAttachment } from "../attachments";

let restore: () => void;
beforeEach(() => { restore = FakeXhr.install(); jest.useFakeTimers({ now: 1 }); });
afterEach(() => { clearAllPendingAttachments(); jest.useRealTimers(); restore(); });

const pass = (seconds: number) => jest.advanceTimersByTime(seconds * 1000);
/** `seconds` of an upload that reports progress every 5 s. */
const move = (xhr: FakeXhr, seconds: number) => { for (let at = 0; at < seconds; at += 5) { pass(5); xhr.upload.onprogress!(); } };
const pod = () => new HelmClient("http://100.64.0.7:4242", undefined, "tok");
const photo = (bytes = 4 * 1024 * 1024) => new File([new Uint8Array(bytes)], "photo.png", { type: "image/png" });
const stored = { id: "att_0123456789", kind: "image", name: "photo.png", url: "/api/attachments/att_0123456789" };
const speech = (length = 3_000_000) => ({ entryId: "dct_1", audioBase64: "A".repeat(length), mimeType: "audio/wav" });
/** The outcome so far, without waiting for one. */
const watch = (run: Promise<unknown>) => {
  const seen: { value?: unknown; error?: Error } = {};
  run.then((value) => { seen.value = value; }, (error: Error) => { seen.error = error; });
  return async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); return seen; };
};

test("an attachment that keeps moving may take longer than two minutes", async () => {
  const outcome = watch(pod().uploadAttachment(photo()));
  const xhr = FakeXhr.all[0]!;
  expect(xhr).toMatchObject({ url: "http://100.64.0.7:4242/api/attachments/upload", headers: { authorization: "Bearer tok" } });
  move(xhr, 300);
  expect(await outcome()).toEqual({});
  xhr.answer({ attachment: stored }, 201);
  expect((await outcome()).value).toMatchObject(stored);
});

test("an attachment upload that goes silent ends after two minutes, at the start and at 90%", async () => {
  const hung = watch(pod().uploadAttachment(photo()));
  pass(119);
  expect(await hung()).toEqual({});
  pass(1);
  expect((await hung()).error?.message).toBe("The upload timed out.");
  expect(FakeXhr.all[0]!.aborted).toBe(true);

  const late = watch(pod().uploadAttachment(photo()));
  move(FakeXhr.all[1]!, 120);
  pass(120);
  expect((await late()).error?.message).toBe("The upload timed out.");
});

test("an upload that only trickles ends at the cap", async () => {
  const outcome = watch(pod().uploadAttachment(photo(1024 * 1024)));
  move(FakeXhr.all[0]!, 240); // 1 MB at 64 kbit/s takes 131 s, plus the 120 s of silence allowed.
  expect(await outcome()).toEqual({});
  move(FakeXhr.all[0]!, 20);
  expect((await outcome()).error?.message).toBe("The upload timed out.");
});

test("a dropped connection fails the attachment, and retrying it adds only one", async () => {
  const client = pod();
  const send = (file: File, signal: AbortSignal) => client.uploadAttachment(file, signal);
  addPendingAttachments("draft", [photo()], send);
  const items = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); return getPendingAttachments("draft"); };
  await items();
  move(FakeXhr.all[0]!, 100);
  FakeXhr.all[0]!.onerror!();
  expect(await items()).toMatchObject([{ status: "error", error: "No Helm pod is answering at http://100.64.0.7:4242." }]);
  retryPendingAttachment("draft", getPendingAttachments("draft")[0]!.id, send);
  await items();
  FakeXhr.all[1]!.answer({ attachment: stored }, 201);
  expect(await items()).toMatchObject([{ status: "ready", attachment: stored }]);
});

test("removing a file stops its upload", async () => {
  const client = pod();
  addPendingAttachments("draft", [photo()], (file, signal) => client.uploadAttachment(file, signal));
  for (let i = 0; i < 10; i++) await Promise.resolve();
  removePendingAttachments("draft");
  expect(FakeXhr.all[0]!.aborted).toBe(true);
});

test("a long recording may take longer to send than the time allowed for its transcription", async () => {
  const outcome = watch(pod().callSystem("dictation.transcribe", speech(12_000_000)));
  const xhr = FakeXhr.all[0]!;
  move(xhr, 900);
  expect(await outcome()).toEqual({});
  pass(299); // The transcription itself.
  expect(await outcome()).toEqual({});
  const entry = { id: "dct_1", status: "completed", rawText: "hi", text: "hi", provider: "groq", polished: true, durationMs: 1000, createdAt: "2026-12-25T00:00:00.000Z" };
  xhr.answer({ id: JSON.parse(String(xhr.body)).id, ok: true, result: { entry, text: "hi", rawText: "hi", provider: "groq", polished: true, latencyMs: 1 } });
  expect((await outcome()).value).toMatchObject({ text: "hi" });
});

test("a voice upload reports a dead pod and a dropped connection as before", async () => {
  const hung = watch(pod().callSystem("dictation.transcribe", speech()));
  pass(300);
  expect((await hung()).error?.message).toBe("Daemon request timed out.");
  const cut = watch(pod().callSystem("dictation.transcribe", speech()));
  FakeXhr.all[1]!.onerror!();
  expect((await cut()).error).toBeInstanceOf(PodUnreachableError);
});

test("small requests still use fetch", async () => {
  const original = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (url: string) => { urls.push(url); throw new TypeError("offline"); }) as unknown as typeof fetch;
  try {
    await expect(pod().call("tasks.list", {})).rejects.toBeInstanceOf(PodUnreachableError);
  } finally { globalThis.fetch = original; }
  expect(urls).toHaveLength(1);
  expect(FakeXhr.all).toHaveLength(0);
});
