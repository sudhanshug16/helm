/** The outbox against a fake pod, with its real disk format: what the phone sends, when, and how often. */
import { afterEach, expect, test } from "bun:test";
import "./helpers/native-mocks";
import { newId, type HelmStreamEvent, type MessageId, type RpcInput, type ThreadId } from "@helm/protocol";
import type { Sql } from "../lib/chat-store";
import { messageFixture } from "./helpers/fixtures";
import { openSql } from "./helpers/sql";

const { ChatStore } = await import("../lib/chat-store");
const { ChatOutbox } = await import("../lib/outbox");
const { PodRpcError } = await import("../lib/pod-client");

type Send = RpcInput<"threads.send">;
const threadId = newId("thread") as ThreadId;
const [LAPTOP, CLOUD] = ["https://laptop.example", "https://cloud.example"];
const realNow = Date.now;
afterEach(() => { Date.now = realNow; });

/** Pods that keep what they are sent. `answer` decides what the phone hears. */
function setup(sql: Sql = openSql()) {
  let snapshot = { state: "online", url: LAPTOP };
  let listeners: (() => void)[] = [];
  const sends: { url: string; id: MessageId; content: string; attachments: string[]; from?: string; timezone?: string }[] = [];
  const pins: unknown[] = [];
  const setPods: { podId?: unknown; only?: boolean }[] = [];
  const stored = new Map<string, Map<string, ReturnType<typeof messageFixture>>>([[LAPTOP, new Map()], [CLOUD, new Map()]]);
  const events: HelmStreamEvent[] = [];
  const files = { kept: 0, discarded: 0, uploads: [] as string[], during: undefined as undefined | (() => Promise<void>) };
  const world = {
    /** `lost`: the pod stores it, but the phone gets no answer. */
    answer: undefined as undefined | "lost" | Error, saved: [LAPTOP, CLOUD],
  };
  const pod = {
    getSnapshot: () => snapshot, getPods: () => world.saved.map((url) => ({ url })),
    subscribe: (listener: () => void) => { listeners.push(listener); return () => { listeners = listeners.filter((other) => other !== listener); }; },
    emit: (event: HelmStreamEvent) => { events.push(event); },
    rpc: async (method: string, { messageId, podId, only }: { messageId: string; podId?: unknown; only?: boolean }) => {
      if (method === "threads.setPod") {
        pins.push(podId);
        setPods.push({ podId, only });
        return { thread: { id: threadId } };
      }
      if (method !== "threads.message") throw new Error(method);
      const message = stored.get(snapshot.url)!.get(messageId);
      if (!message) throw new PodRpcError("not_found", "message not found");
      return { message };
    },
    sendMessage: async (input: Send) => {
      const { url } = snapshot;
      await Bun.sleep(1);
      // Like the real client, a request ends with the connection it was made on.
      if (snapshot.state !== "online" || snapshot.url !== url) throw new Error("Pod connection changed");
      sends.push({ url, id: input.messageId!, content: input.content, attachments: (input.attachments ?? []).map((a) => a.name!), from: input.from, timezone: input.timezone });
      if (world.answer instanceof Error) throw world.answer;
      const pod = stored.get(url)!;
      if (!pod.has(input.messageId!)) pod.set(input.messageId!, messageFixture({ id: input.messageId, threadId, content: input.content, authorType: "owner" }));
      if (world.answer === "lost") throw new Error("Network request failed");
      return pod.get(input.messageId!)!;
    },
  };
  const store = new ChatStore(sql);
  const outbox = new ChatOutbox(pod as never, store, {
    keep: (file) => { files.kept++; return { ...file, uri: `kept:${file.uri}` }; },
    discard: () => { files.discarded++; },
    upload: async (file) => {
      files.uploads.push(`${snapshot.url} ${file.name}`);
      await files.during?.();
      return { id: `att_${file.name}`, kind: "file", name: file.name };
    },
  });
  outbox.start();
  return {
    outbox, store, sends, pins, setPods, stored, events, files, world,
    /** Moves the phone to another state; `later` is past the pause after a lost attempt. */
    async set(next: Partial<typeof snapshot>, later = true) {
      snapshot = { ...snapshot, ...next };
      if (later) { const now = Date.now() + 60_000; Date.now = () => now; }
      listeners.forEach((listener) => listener());
      await Bun.sleep(20);
    },
  };
}
const settle = () => Bun.sleep(20);

test("written offline: it waits on disk, survives a restart, and is sent once a pod answers", async () => {
  const sql = openSql();
  const before = setup(sql);
  await before.set({ state: "offline" });
  const entry = before.outbox.send({ threadId, content: "hello", pinnedPodId: newId("pod") });
  await settle();
  expect(before.outbox.getEntries()).toMatchObject([{ state: "waiting", content: "hello" }]);
  expect(before.sends).toEqual([]);
  before.outbox.stop();

  const after = setup(sql);
  await settle();
  expect(after.sends).toMatchObject([{ id: entry.id, content: "hello" }]);
  expect(after.pins).toEqual([entry.pinnedPodId]);
  expect(after.outbox.getEntries()).toEqual([]);
  expect(after.store.outbox()).toEqual([]);
  expect(after.events).toMatchObject([{ type: "thread.updated" }, { type: "message.created", message: { id: entry.id } }]);
});

test("the answer is lost: the same pod is asked again with the same id, so it has the message once", async () => {
  const t = setup();
  t.world.answer = "lost";
  t.outbox.send({ threadId, content: "hello" });
  await settle();
  expect(t.outbox.getEntries()).toMatchObject([{ state: "waiting", triedPodUrl: LAPTOP }]);
  // Not at once: every change of the connection would ask again.
  await t.set({}, false);
  expect(t.sends).toHaveLength(1);
  t.world.answer = undefined;
  await t.set({});
  expect(t.sends).toHaveLength(2);
  expect(t.sends[1]!.id).toBe(t.sends[0]!.id);
  expect(t.stored.get(LAPTOP)!.size).toBe(1);
  expect(t.outbox.getEntries()).toEqual([]);
});

test("the app is closed during an attempt: the next start asks the same pod", async () => {
  const sql = openSql();
  const id = newId("message");
  new ChatStore(sql).putOutbox({ id, threadId, content: "hi", files: [], createdAt: new Date().toISOString(), state: "sending", triedPodUrl: LAPTOP });
  const t = setup(sql);
  await settle();
  expect(t.sends).toMatchObject([{ url: LAPTOP, id }]);
  expect(t.outbox.getEntries()).toEqual([]);
});

test("another pod takes over: a message the first one may have is not sent there, only looked up", async () => {
  const t = setup();
  t.world.answer = "lost";
  const { id } = t.outbox.send({ threadId, content: "one" });
  await settle();
  t.outbox.send({ threadId, content: "two" });
  t.world.answer = undefined;
  await t.set({ url: CLOUD });
  await t.set({});
  // Neither: the second must not overtake the first.
  expect(t.sends).toHaveLength(1);
  expect(t.outbox.getEntries()).toMatchObject([{ state: "waiting", triedPodUrl: LAPTOP }, { state: "waiting" }]);
  // The pods synced: the message is there now.
  t.stored.get(CLOUD)!.set(id, t.stored.get(LAPTOP)!.get(id)!);
  await t.set({});
  expect(t.sends.map((send) => [send.url, send.content])).toEqual([[LAPTOP, "one"], [CLOUD, "two"]]);
  expect(t.outbox.getEntries()).toEqual([]);
});

test("retrying while no other pod answers never sends to two pods", async () => {
  const t = setup();
  t.world.answer = "lost";
  const { id } = t.outbox.send({ threadId, content: "one" });
  await settle();
  // To the same pod: at once, and still known to be there.
  t.outbox.retry(id);
  await settle();
  expect(t.sends.map((send) => send.url)).toEqual([LAPTOP, LAPTOP]);
  expect(t.outbox.getEntries()).toMatchObject([{ state: "waiting", triedPodUrl: LAPTOP }]);
  t.world.answer = undefined;
  // Offline, and while the phone still looks whether the next pod answers.
  for (const next of [{ state: "offline" }, { state: "checking", url: CLOUD }]) {
    await t.set(next);
    t.outbox.retry(id);
    await settle();
  }
  await t.set({ state: "online" });
  await t.set({});
  expect(t.sends).toHaveLength(2);
  expect(t.stored.get(CLOUD)!.size).toBe(0);
  expect(t.outbox.getEntries()).toMatchObject([{ state: "waiting", triedPodUrl: LAPTOP }]);
  expect(t.outbox.mayBeElsewhere(t.outbox.getEntries()[0]!)).toBe(true);
});

test("the owner can send it anyway, and a pod that was removed holds nothing back", async () => {
  for (const release of [(t: ReturnType<typeof setup>, id: MessageId) => t.outbox.retry(id), (t: ReturnType<typeof setup>) => { t.world.saved = [CLOUD]; }]) {
    const t = setup();
    t.world.answer = new Error("Network request failed");
    const { id } = t.outbox.send({ threadId, content: "one" });
    await settle();
    t.world.answer = undefined;
    await t.set({ url: CLOUD });
    expect(t.sends).toHaveLength(1);
    release(t, id);
    await t.set({});
    expect(t.sends.at(-1)).toMatchObject({ url: CLOUD, id });
    expect(t.outbox.getEntries()).toEqual([]);
  }
});

test("a refusal is shown, does not block later messages, and can be retried or discarded", async () => {
  const t = setup();
  t.world.answer = new PodRpcError("conflict", "thread is archived");
  const { id } = t.outbox.send({ threadId, content: "one" });
  await settle();
  expect(t.outbox.getEntries()).toMatchObject([{ state: "failed", note: "thread is archived" }]);
  await t.set({});
  expect(t.sends).toHaveLength(1);
  t.world.answer = undefined;
  t.outbox.send({ threadId, content: "two" });
  await settle();
  expect(t.sends.map((send) => send.content)).toEqual(["one", "two"]);
  t.outbox.retry(id);
  await settle();
  expect(t.outbox.getEntries()).toEqual([]);

  t.world.answer = new PodRpcError("conflict", "no");
  const gone = t.outbox.send({ threadId, content: "three" });
  await settle();
  t.outbox.discard(gone.id);
  expect([t.outbox.getEntries(), t.store.outbox()]).toEqual([[], []]);
});

test("a pod without the chat keeps the message waiting for one that has it", async () => {
  const t = setup();
  t.world.answer = new PodRpcError("not_found", "thread not found");
  t.outbox.send({ threadId, content: "one" });
  await settle();
  expect(t.outbox.getEntries()).toMatchObject([{ state: "waiting" }]);
  t.world.answer = undefined;
  await t.set({ url: CLOUD });
  expect(t.sends.map((send) => send.url)).toEqual([LAPTOP, CLOUD]);
});

test("files are kept with the message, uploaded once per pod, and cleaned up after", async () => {
  const t = setup();
  t.world.answer = "lost";
  t.outbox.send({ threadId, content: "", files: [{ uri: "a", name: "a.png", mimeType: "image/png" }, { uri: "b", name: "b.pdf", mimeType: "application/pdf" }] });
  await settle();
  expect(t.store.outbox()[0]!.files.map((file) => file.uploaded?.podUrl)).toEqual([LAPTOP, LAPTOP]);
  t.world.answer = undefined;
  await t.set({});
  expect(t.sends.at(-1)!.attachments).toEqual(["a.png", "b.pdf"]);
  expect(t.files).toMatchObject({ kept: 2, discarded: 2, uploads: [`${LAPTOP} a.png`, `${LAPTOP} b.pdf`] });
});

test("the pod changes between two files: each pod only counts as having what went to it", async () => {
  const t = setup();
  await t.set({ state: "offline" });
  t.outbox.send({ threadId, content: "two files", files: ["one", "two"].map((name) => ({ uri: name, name, mimeType: "text/plain" })) });
  t.files.during = async () => { t.files.during = undefined; await t.set({ url: CLOUD }); };
  await t.set({ state: "online" });
  await t.set({ url: LAPTOP });
  await settle();
  // Wherever it ended up, that pod has both files.
  expect(t.sends).toHaveLength(1);
  const [{ url, attachments }] = t.sends as [(typeof t.sends)[number]];
  expect(attachments).toEqual(["one", "two"]);
  expect(t.files.uploads).toEqual(expect.arrayContaining([`${url} one`, `${url} two`]));
});

test("phone sends always tag from: phone and timezone, and forward runOn.only to threads.setPod (S13)", async () => {
  const t = setup();
  const podId = newId("pod");
  t.outbox.send({ threadId, content: "from phone", runOn: { podId, only: false } });
  await settle();
  expect(t.setPods).toEqual([{ podId, only: false }]);
  expect(t.sends[0]).toMatchObject({ content: "from phone", from: "phone", timezone: expect.any(String) });

  t.outbox.send({ threadId, content: "strict", runOn: { podId, only: true } });
  await settle();
  expect(t.setPods).toEqual([{ podId, only: false }, { podId, only: true }]);

  t.outbox.send({ threadId, content: "auto", runOn: null });
  await settle();
  expect(t.setPods).toEqual([{ podId, only: false }, { podId, only: true }, { podId: null, only: undefined }]);
});
