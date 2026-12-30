/** A send whose outcome is unknown, on the phone: sending the same text again must not post it twice. */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { openScreen } from "./helpers/screen";
import { resetNative } from "./helpers/native-mocks";
import { createElement } from "react";
import { newId, type MessageId, type ThreadId } from "@helm/protocol";
import { FakeSocket, healthFixture, inboundEventFixture, installRpc, messageFixture, taskFixture } from "./helpers/fixtures";

// Loading the DOM is slow on a busy machine. Every wait below ends as soon as its condition holds.
setDefaultTimeout(30_000);

const { ThreadConversation } = await import("../components/ThreadConversation");
const { pod } = await import("../lib/helm");
const { PodRpcError } = await import("../lib/pod-client");

const originalSocket = globalThis.WebSocket;
const threadId = newId("thread") as ThreadId;
let screen: Awaited<ReturnType<typeof openScreen>> | undefined;
let rpc: ReturnType<typeof installRpc>;
let sends: { messageId?: string; content: string }[];
let stored: Map<string, ReturnType<typeof messageFixture>>;
/** "all": the reply and every later request are lost too. */
let lose: "request" | "reply" | "all" | undefined;
let settled = 0;
const { sendMessage } = pod;

const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto")!;
beforeEach(async () => {
  resetNative();
  FakeSocket.instances = [];
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  [sends, stored, lose] = [[], new Map(), undefined];
  rpc = installRpc({
    "system.health": () => healthFixture(),
    "threads.messages": () => ({ items: [] }),
    "threads.markRead": () => ({ ok: true }),
    "threads.send": (params) => {
      const input = params as { messageId?: MessageId; content: string };
      sends.push(input);
      if (lose === "request") throw new Error("lost");
      const id = input.messageId ?? newId("message");
      if (!stored.has(id)) stored.set(id, messageFixture({ id, threadId, content: input.content, authorType: "owner" }));
      if (lose) throw new Error("lost");
      return { message: stored.get(id) };
    },
    "threads.message": (params) => {
      if (lose === "all") throw new Error("lost");
      const message = stored.get((params as { messageId: string }).messageId);
      if (!message) throw new Error("message not found");
      return { message };
    },
  });
  // "lost" becomes a network failure: the app cannot tell what happened.
  const answer = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const response = await answer(url, init);
    if ((await response.clone().text()).includes('"lost"')) throw new TypeError("Network request failed");
    return response;
  }) as typeof fetch;
  await pod.addPod("https://helm.example", "token");
  pod.start();
  pod.sendMessage = (input) => sendMessage.call(pod, input).finally(() => { settled++; });
  await until(() => pod.getSnapshot().state === "online");
});
afterEach(async () => {
  Object.defineProperty(globalThis, "crypto", originalCrypto);
  await screen?.close();
  screen = undefined;
  pod.sendMessage = sendMessage;
  await pod.forget();
  pod.stop();
  rpc.restore();
  globalThis.WebSocket = originalSocket;
});

const field = () => screen!.labelled("Message")[0]!;
const value = () => field().dataset.value;
async function open() {
  screen = await openScreen(createElement(ThreadConversation, { threadId }));
  // Opening a chat empties the field, then loads the messages.
  await until(() => rpc.calls.some((call) => call.method === "threads.messages"));
  // React Native has no `crypto`, so sending must do without.
  Object.defineProperty(globalThis, "crypto", { configurable: true, value: undefined });
}
async function write(text: string) {
  field().type!(text);
  await until(() => value() === text);
}
const press = () => screen!.labelled("Send")[0]!.press!();
/** One press on Send, until its outcome is known and on screen. */
async function tap() {
  const before = settled;
  press();
  await until(() => settled > before);
  await Bun.sleep(10);
  await until(() => screen!.labelled("Send")[0]!.dataset.busy !== "true");
}

test("reply lost: the text stays, and the second tap finds the message already there", async () => {
  await open();
  await write("hello");
  lose = "all";
  await tap();
  expect(value()).toBe("hello");
  lose = undefined;
  await tap();
  expect(sends).toHaveLength(2);
  expect(sends[1]!.messageId).toBe(sends[0]!.messageId!);
  expect(stored.size).toBe(1);
  expect(value()).toBe("");
  // The same words afterwards are another message.
  await write("hello");
  await tap();
  expect(stored.size).toBe(2);
});

test("only the reply lost: the message is found, so nothing is reported and nothing is left to send", async () => {
  await open();
  await write("hello");
  lose = "reply";
  await tap();
  // Only a send that worked empties the field.
  expect(value()).toBe("");
  expect(rpc.calls.map((call) => call.method)).toContain("threads.message");
  expect(sends).toHaveLength(1);
});

test("request lost: the second tap delivers it", async () => {
  await open();
  await write("hello");
  lose = "request";
  await tap();
  expect(stored.size).toBe(0);
  lose = undefined;
  await tap();
  expect(stored.size).toBe(1);
});

test("a double tap sends once", async () => {
  await open();
  await write("hello");
  press();
  await tap();
  await until(() => value() === "");
  expect(sends).toHaveLength(1);
});

test("other text, or the same words after clearing the field, is a new message", async () => {
  await open();
  lose = "all";
  for (const text of ["yes", "yes please", "", "yes please"]) {
    await write(text);
    if (text) await tap();
  }
  expect(new Set(sends.map((send) => send.messageId)).size).toBe(3);
});

test("the pod never got the message: the failure is reported", async () => {
  lose = "request";
  await expect(pod.sendMessage({ threadId, messageId: newId("message"), content: "hello" })).rejects.toThrow("Network request failed");
  expect(sends).toHaveLength(1);
  expect(rpc.calls.map((call) => call.method)).toContain("threads.message");
  lose = undefined;
  expect((await pod.sendMessage({ threadId, messageId: newId("message"), content: "hello" })).content).toBe("hello");
});

test("a refusal is not looked up", async () => {
  await expect(pod.sendMessage({ threadId: newId("thread"), messageId: newId("message"), content: "" })).rejects.toThrow();
  rpc.calls.length = 0;
  const answer = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    const { id, method } = JSON.parse(String(init?.body));
    rpc.calls.push({ url: "", method, params: {} });
    return Response.json({ id, ok: false, error: { code: "conflict", message: "thread is archived" } });
  }) as unknown as typeof fetch;
  await expect(pod.sendMessage({ threadId, messageId: newId("message"), content: "hi" })).rejects.toBeInstanceOf(PodRpcError);
  globalThis.fetch = answer;
  expect(rpc.calls.map((call) => call.method)).toEqual(["threads.send"]);
});

test("the task queue: a retry sends the same task, and a lost dispatch reply is asked for again", async () => {
  const tasks = new Map<string, ReturnType<typeof taskFixture>>();
  const dispatches: unknown[] = [];
  const answers: Record<string, (params: any) => unknown> = {
    "system.health": () => healthFixture(),
    "tasks.create": (params) => {
      const lost = tasks.size === 0;
      if (!tasks.has(params.id)) tasks.set(params.id, taskFixture({ id: params.id, title: params.title }));
      if (lost) throw new TypeError("Network request failed");
      return { task: tasks.get(params.id) };
    },
    "board.dispatch": (params) => {
      dispatches.push(params);
      if (dispatches.length === 1) throw new TypeError("Network request failed");
      return { task: tasks.get(params.taskId), event: inboundEventFixture() };
    },
  };
  await pod.forget();
  let online = false;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init?.body ?? "{}"));
    if (!online) throw new TypeError("Network request failed");
    if (!answers[method]) return Response.json({ id, ok: false, error: { code: "not_found", message: method } });
    return Response.json({ id, ok: true, result: answers[method](params) });
  }) as typeof fetch;
  await pod.addPod("https://helm.example", "token");
  expect(await pod.quickAdd({ title: "Ship it" }, { dispatch: true })).toBeUndefined();
  await until(() => pod.getSnapshot().state === "offline");
  online = true;
  await pod.refreshHealth();
  await until(() => pod.getQueued()[0]?.state === "failed");
  pod.retryFailedQueued();
  await until(() => pod.getQueued().length === 0);
  expect(tasks.size).toBe(1);
  const [id] = tasks.keys();
  expect(dispatches).toEqual([{ taskId: id, requestId: id }, { taskId: id, requestId: id }]);
});

async function until(check: () => boolean) {
  const end = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > end) throw new Error("Timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
