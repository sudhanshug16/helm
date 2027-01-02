/** A send whose outcome is unknown, on the phone: sending the same text again must not post it twice. */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { openScreen } from "./helpers/screen";
import { resetNative } from "./helpers/native-mocks";
import { createElement } from "react";
import { newId, type MessageId, type PodId, type ThreadId } from "@helm/protocol";
import { FakeSocket, healthFixture, inboundEventFixture, installRpc, messageFixture, taskFixture, threadFixture } from "./helpers/fixtures";

// Loading the DOM is slow on a busy machine. Every wait below ends as soon as its condition holds.
setDefaultTimeout(30_000);

const { ThreadConversation } = await import("../components/chat");
const { outbox, pod, streamStore } = await import("../lib/helm");
const { PodRpcError } = await import("../lib/pod-client");

const originalSocket = globalThis.WebSocket;
const threadId = newId("thread") as ThreadId;
const pods = [["Laptop", "online"], ["Studio", "offline"]].map(([name, status]) => ({
  id: newId("pod"), name, status, baseUrl: "http://100.64.0.2:4242", capabilities: { os: "macos", arch: "arm64" }, lastHeartbeatAt: new Date().toISOString(), version: "1",
}));
let screen: Awaited<ReturnType<typeof openScreen>> | undefined;
let rpc: ReturnType<typeof installRpc>;
let sends: { messageId?: string; content: string }[];
let pins: (string | null)[];
let stored: Map<string, ReturnType<typeof messageFixture>>;
/** "all": the reply and every later request are lost too. */
let lose: "request" | "reply" | "all" | undefined;

const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto")!;
beforeEach(async () => {
  resetNative();
  FakeSocket.instances = [];
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  [sends, pins, stored, lose] = [[], [], new Map(), undefined];
  rpc = installRpc({
    "system.health": () => healthFixture(),
    "threads.messages": () => ({ items: [] }),
    "threads.markRead": () => ({ ok: true }),
    "mesh.pods.list": () => ({ pods, computers: pods.map(({ id, status }) => ({ podId: id, online: status === "online" })) }),
    "threads.setPod": (params) => {
      const { podId } = params as { podId: PodId | null };
      pins.push(podId);
      return { thread: threadFixture({ id: threadId, ...(podId && { pinnedPodId: podId }) }) };
    },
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
  outbox.start();
  await until(() => pod.getSnapshot().state === "online");
});
afterEach(async () => {
  Object.defineProperty(globalThis, "crypto", originalCrypto);
  await screen?.close();
  screen = undefined;
  outbox.stop();
  outbox.getEntries().forEach((entry) => outbox.discard(entry.id));
  await pod.forget();
  pod.stop();
  rpc.restore();
  globalThis.WebSocket = originalSocket;
});

const field = () => screen!.labelled("Message Helm…")[0]!;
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
const shows = (text: string) => until(() => screen!.text().includes(text));

test("reply lost: the message waits in the chat, and sending it again finds it already there", async () => {
  await open();
  await write("hello");
  lose = "all";
  press();
  await until(() => value() === "");
  await shows("Waiting to send · Network request failed");
  lose = undefined;
  screen!.labelled("Send now")[0]!.press!();
  await until(() => !screen!.text().includes("Waiting to send"));
  expect(sends).toHaveLength(2);
  expect(sends[1]!.messageId).toBe(sends[0]!.messageId!);
  expect(stored.size).toBe(1);
  expect(screen!.text()).toContain("hello");
  // The same words afterwards are another message.
  await write("hello");
  press();
  await until(() => stored.size === 2);
});

test("only the reply lost: the message is found, so nothing waits", async () => {
  await open();
  await write("hello");
  lose = "reply";
  press();
  await until(() => outbox.getEntries().length === 0);
  expect(rpc.calls.map((call) => call.method)).toContain("threads.message");
  expect(sends).toHaveLength(1);
});

test("written offline: it says so, and goes out once the pod is back", async () => {
  await open();
  const answer = globalThis.fetch;
  globalThis.fetch = (async () => { throw new TypeError("Network request failed"); }) as unknown as typeof fetch;
  await pod.refreshHealth();
  await write("hello");
  press();
  await shows("Waiting to send");
  expect(sends).toHaveLength(0);
  globalThis.fetch = answer;
  await pod.refreshHealth();
  await until(() => stored.size === 1 && outbox.getEntries().length === 0);
  expect(sends).toHaveLength(1);
});

test("Run on: the chat is kept on the chosen computer before the message goes, also one written offline, until Auto is chosen", async () => {
  streamStore.start();
  try {
    await open();
    const openRunOn = async (expectedLabel: string) => {
      await until(() => screen!.labelled("More options").length === 1);
      screen!.labelled("More options")[0]!.press!();
      await until(() => screen!.labelled(expectedLabel).length === 1);
      screen!.labelled(expectedLabel)[0]!.press!();
    };
    await write("anywhere");
    press();
    await until(() => stored.size === 1);
    await openRunOn("Run on: Auto");
    await until(() => screen!.labelled("Studio").length === 1);
    expect(screen!.text()).toContain("Offline. The chat waits for this computer.");
    screen!.labelled("Auto")[0]!.press!();
    const answer = globalThis.fetch;
    globalThis.fetch = (async () => { throw new TypeError("Network request failed"); }) as unknown as typeof fetch;
    await pod.refreshHealth();
    await shows("Messages wait on this phone and are sent when Helm reconnects.");
    // The machines stay known while the pod is away.
    await openRunOn("Run on: Auto");
    await until(() => screen!.labelled("Studio").length === 1);
    screen!.labelled("Studio")[0]!.press!();
    await write("there");
    press();
    await shows("Waiting to send");
    globalThis.fetch = answer;
    await pod.refreshHealth();
    await until(() => stored.size === 2);
    expect(pins).toEqual([pods[1]!.id]);
    expect(rpc.calls.map((call) => call.method).filter((method) => method === "threads.setPod" || method === "threads.send")).toEqual(["threads.send", "threads.setPod", "threads.send"]);
    // The chat stays there, so the next message has nothing to say about it.
    await until(() => outbox.getEntries().length === 0);
    await write("there too");
    press();
    await until(() => stored.size === 3);
    expect(pins).toHaveLength(1);
    await openRunOn("Run on: Studio");
    await until(() => screen!.labelled("Auto").length === 1);
    screen!.labelled("Auto")[0]!.press!();
    await write("anywhere again");
    press();
    await until(() => stored.size === 4);
    expect(pins).toEqual([pods[1]!.id, null]);
  } finally {
    streamStore.stop();
  }
});

test("a double tap sends once", async () => {
  await open();
  await write("hello");
  press();
  press();
  await until(() => value() === "" && outbox.getEntries().length === 0);
  expect(sends).toHaveLength(1);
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
  expect(dispatches).toEqual([{ taskId: id, requestId: id, from: "phone" }, { taskId: id, requestId: id, from: "phone" }]);
});

async function until(check: () => boolean) {
  const end = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > end) throw new Error("Timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
