/**
 * Render-count audit and regression tests across all five core mobile scenarios:
 * 1. One streamed word (and rapid streaming bursts in ~50 ms steps)
 * 2. A run that starts and ends
 * 3. A message in another chat
 * 4. A reconnect (WebSocket drop + reconnect, and offline -> online)
 * 5. Opening a chat (synchronous cache in the right order, single combined network update, equal data identity)
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, setSystemTime, test } from "bun:test";
import { resetNative } from "./helpers/native-mocks";
import { act, createElement, type ComponentType } from "react";
import { installDom } from "./helpers/dom";
import { FakeSocket, healthFixture, installRpc, messageFixture, runFixture, threadFixture } from "./helpers/fixtures";
import { createRenderCounter } from "./helpers/render-counter";
import type { ThreadId } from "@helm/protocol";

const {
  chats, chatSync, pod, prefetchThread, streamStore, threadCache,
  useBadges, useHelm, useOnline, useStreamingMessageId, useStreamingText,
  useThreadData, useThreadHandoffs, useThreadIds, useThreadMeta, useThreadOutbox,
  useThreadRow, useThreadRun, useThreadSecrets, useUnreadCount,
} = await import("../lib/helm");
const { ThreadConversation } = await import("../components/chat/ChatConversation");
const Chat = (await import("../../app/(tabs)/chat")).default as ComponentType;
const Device = (await import("../../app/(tabs)/device")).default as ComponentType;
const Apps = (await import("../../app/(tabs)/apps")).default as ComponentType;

const START = Date.parse("2026-12-07T12:00:00.000Z");
const originalSocket = globalThis.WebSocket;
let dom: Awaited<ReturnType<typeof installDom>>;
let rpc: ReturnType<typeof installRpc>;

beforeAll(async () => { dom = await installDom(); }, 30_000);
afterAll(() => dom?.restore());

const settle = (ms = 420) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

function BadgesProbe() {
  const badges = useBadges();
  return createElement("div", null, `${badges.unreadThreads}:${badges.activeRuns}`);
}

function UnreadBadgeProbe() {
  return createElement("div", null, String(useUnreadCount()));
}

function OnlineProbe() {
  return createElement("div", null, useOnline() ? "online" : "offline");
}

function ToolRowProbe() {
  const { connection } = useHelm();
  return createElement("div", null, connection.state);
}

function PodOnlyProbe() {
  const { pod: p } = useHelm();
  return createElement("div", null, p ? "ok" : "no");
}

/** Fine-grained chat screen shell (never renders on streamed text deltas). */
function FineChatShell({ threadId, counter }: { threadId: ThreadId; counter: ReturnType<typeof createRenderCounter> }) {
  counter.bump("FineChat");
  const data = useThreadData(threadId);
  const runState = useThreadRun(threadId);
  const streamingMsgId = useStreamingMessageId(threadId);
  const secrets = useThreadSecrets(threadId);
  const outboxEntries = useThreadOutbox(threadId);
  const handoffs = useThreadHandoffs(threadId);
  const meta = useThreadMeta(threadId);
  return createElement(
    "div",
    null,
    `${meta?.title ?? ""}|msgs:${data.messagesChronological.length}|run:${runState.activeRun?.status ?? "idle"}|sec:${secrets.length}|out:${outboxEntries.length}|hand:${handoffs.length}`,
    streamingMsgId ? createElement(FineStreamingRow, { messageId: streamingMsgId, counter }) : null,
  );
}

function FineStreamingRow({ messageId, counter }: { messageId: string; counter: ReturnType<typeof createRenderCounter> }) {
  counter.bump("StreamingRow");
  const text = useStreamingText(messageId);
  return createElement("div", null, text);
}

function FineThreadListIds() {
  const { ids } = useThreadIds("active");
  return createElement("div", null, ids.join(","));
}

function FineThreadRow({ threadId }: { threadId: ThreadId }) {
  const row = useThreadRow(threadId);
  return createElement("div", null, `${row.thread?.title ?? ""}:${row.thread?.unreadCount ?? 0}:${row.activeRun?.status ?? "idle"}`);
}

let openThread: ReturnType<typeof threadFixture>;
let otherThread: ReturnType<typeof threadFixture>;
let initialMessages: ReturnType<typeof messageFixture>[];
let currentThreads: ReturnType<typeof threadFixture>[];
let currentRuns: ReturnType<typeof runFixture>[];
let reachable = true;

beforeEach(async () => {
  setSystemTime(START);
  resetNative();
  FakeSocket.instances = [];
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  reachable = true;
  const at = new Date(START).toISOString();
  openThread = threadFixture({ title: "Open chat", updatedAt: at });
  otherThread = threadFixture({ title: "Other chat", updatedAt: new Date(START - 60_000).toISOString() });
  currentThreads = [openThread, otherThread];
  currentRuns = [];
  initialMessages = [
    messageFixture({ threadId: openThread.id, authorType: "owner", content: "First", createdAt: new Date(START - 20_000).toISOString() }),
    messageFixture({ threadId: openThread.id, authorType: "agent", content: "Second", createdAt: new Date(START - 10_000).toISOString() }),
  ].reverse(); // newest first
  const health = { ...healthFixture(), uptimeSec: 60 };

  rpc = installRpc({
    "system.health": () => { if (!reachable) throw new Error("Pod is away"); return health; },
    "secrets.requests.list": () => ({ items: [] }),
    "runs.list": () => ({ items: currentRuns.map((r) => ({ ...r })) }),
    "mesh.pods.list": () => ({ pods: [], podNames: {}, computers: [] }),
    "agents.list": () => ({ roles: [] }),
    "tasks.list": () => ({ items: [], counts: {} }),
    "threads.list": () => ({ items: currentThreads.map((t) => ({ ...t })) }),
    "threads.get": (params: unknown) => {
      const { threadId } = params as { threadId: string };
      return { thread: { ...(currentThreads.find((t) => t.id === threadId) ?? openThread) } };
    },
    "threads.changes": () => ({
      full: true,
      threads: currentThreads.map((t) => ({ ...t })),
      messages: initialMessages.map((m) => ({ ...m })),
      runs: [],
      cursor: { pod_a: 1 },
      more: false,
      behind: {},
    }),
    "threads.messages": () => ({ items: initialMessages.map((m) => ({ ...m })) }),
    "threads.markRead": () => ({ ok: true }),
    "chats.uis": () => ({ items: [] }),
    "apps.list": () => ({ items: [] }),
    "apps.catalogue": () => ({ items: [], role: null }),
  });

  chats.clear();
  threadCache.clear();
  chatSync.start();
  streamStore.start();
  threadCache.start();
  await pod.addPod("https://helm.example", "token");
  pod.start();
  await settle();
  const sock = FakeSocket.instances.at(-1);
  if (sock) {
    await act(async () => {
      sock.onmessage?.({
        data: JSON.stringify({
          kind: "hello",
          protocolVersion: 1,
          serverVersion: "1.0.0",
          podId: health.podId,
          streamId: "stream-1",
          seq: 1,
        }),
      });
    });
    await settle();
  }
  expect(pod.getSnapshot().streaming).toBe(true);
});

afterEach(async () => {
  await dom.unmount();
  await pod.forget();
  threadCache.stop();
  threadCache.clear();
  chatSync.stop();
  streamStore.stop();
  pod.stop();
  rpc.restore();
  globalThis.WebSocket = originalSocket;
  setSystemTime();
});

test("only components showing the changed value render across all five scenarios", async () => {
  const counter = createRenderCounter();
  counter.reset("StreamingRow");
  await dom.mount(
    createElement("div", null,
      counter.track("TabsBadges", createElement(BadgesProbe)),
      counter.track("UnreadBadge", createElement(UnreadBadgeProbe)),
      counter.track("OnlineOnly", createElement(OnlineProbe)),
      counter.track("PodOnly", createElement(PodOnlyProbe)),
      counter.track("ToolRow", createElement(ToolRowProbe)),
      counter.track("ChatListIds", createElement(FineThreadListIds)),
      counter.track("RowOpen", createElement(FineThreadRow, { threadId: openThread.id })),
      counter.track("RowOther", createElement(FineThreadRow, { threadId: otherThread.id })),
      createElement(FineChatShell, { threadId: openThread.id, counter }),
      counter.track("ChatListLegacy", createElement(Chat)),
      counter.track("OpenChatLegacy", createElement(ThreadConversation, { threadId: openThread.id, roleName: "Helm" })),
      counter.track("Device", createElement(Device)),
      counter.track("Apps", createElement(Apps)),
    ),
  );
  await settle();
  counter.reset();

  // 1a. Stream starts + 10 rapid words into the open chat within <50 ms.
  const openRun = runFixture({ threadId: openThread.id, status: "running" });
  const openMsgId = messageFixture().id;
  await act(async () => {
    streamStore.handle({ type: "message.delta", threadId: openThread.id, runId: openRun.id, messageId: openMsgId, delta: "Hello" });
  });
  // StreamingRow mounted once; FineChat rendered once to attach StreamingRow.
  const firstWord = counter.take();
  expect(firstWord.FineChat).toBe(1);
  expect(firstWord.StreamingRow).toBe(1);
  expect(firstWord.ChatListIds).toBe(0);
  expect(firstWord.ChatListLegacy).toBe(0);
  expect(firstWord.RowOpen).toBe(0);
  expect(firstWord.RowOther).toBe(0);
  expect(firstWord.TabsBadges).toBe(0);
  expect(firstWord.UnreadBadge).toBe(0);
  expect(firstWord.Device).toBe(0);
  expect(firstWord.Apps).toBe(0);

  // 1b. 10 rapid streamed words into the already-streaming message: ONLY StreamingRow renders, batched to 1-2 steps.
  for (let i = 0; i < 10; i++) {
    await act(async () => {
      streamStore.handle({ type: "message.delta", threadId: openThread.id, runId: openRun.id, messageId: openMsgId, delta: ` w${i}` });
    });
  }
  await settle(80);
  const tenWords = counter.take();
  expect(tenWords.FineChat).toBe(0);
  expect(tenWords.StreamingRow).toBeGreaterThanOrEqual(1);
  expect(tenWords.StreamingRow).toBeLessThanOrEqual(2);
  expect(tenWords.ChatListIds).toBe(0);
  expect(tenWords.ChatListLegacy).toBe(0);
  expect(tenWords.RowOpen).toBe(0);
  expect(tenWords.RowOther).toBe(0);
  expect(tenWords.TabsBadges).toBe(0);
  expect(tenWords.Device).toBe(0);
  expect(tenWords.Apps).toBe(0);

  // 1c. Streamed word in ANOTHER chat renders ZERO mounted components for open chat or list.
  const otherRun = runFixture({ threadId: otherThread.id, status: "running" });
  const otherMsgId = messageFixture().id;
  await act(async () => {
    streamStore.handle({ type: "message.delta", threadId: otherThread.id, runId: otherRun.id, messageId: otherMsgId, delta: "Other" });
  });
  await settle(80);
  const otherWord = counter.take();
  expect(otherWord).toEqual({
    Apps: 0,
    ChatListIds: 0,
    ChatListLegacy: 0,
    Device: 0,
    FineChat: 0,
    OnlineOnly: 0,
    OpenChatLegacy: 0,
    PodOnly: 0,
    RowOpen: 0,
    RowOther: 0,
    StreamingRow: 0,
    TabsBadges: 0,
    ToolRow: 0,
    UnreadBadge: 0,
  });

  // 2a. A run starts in ANOTHER chat: only RowOther and TabsBadges (activeRuns) render; open chat, Device, Apps, UnreadBadge, RowOpen, ChatListIds stay at 0!
  currentRuns = [otherRun];
  await act(async () => {
    streamStore.handle({ type: "run.started", run: otherRun });
  });
  await settle();
  const runStartsOther = counter.take();
  expect(runStartsOther.RowOther).toBe(1);
  expect(runStartsOther.TabsBadges).toBe(1);
  expect(runStartsOther.RowOpen).toBe(0);
  expect(runStartsOther.FineChat).toBe(0);
  expect(runStartsOther.StreamingRow).toBe(0);
  expect(runStartsOther.ChatListIds).toBe(0);
  expect(runStartsOther.UnreadBadge).toBe(0);
  expect(runStartsOther.Device).toBe(0);
  expect(runStartsOther.Apps).toBe(0);
  expect(runStartsOther.ToolRow).toBe(0);
  expect(runStartsOther.PodOnly).toBe(0);

  // 2b. That run ends in ANOTHER chat: only RowOther and TabsBadges render.
  currentRuns = [];
  await act(async () => {
    streamStore.handle({ type: "run.finished", run: { ...otherRun, status: "completed" } });
  });
  await settle();
  const runEndsOther = counter.take();
  expect(runEndsOther.RowOther).toBe(1);
  expect(runEndsOther.TabsBadges).toBe(1);
  expect(runEndsOther.RowOpen).toBe(0);
  expect(runEndsOther.FineChat).toBe(0);
  expect(runEndsOther.ChatListIds).toBe(0);
  expect(runEndsOther.UnreadBadge).toBe(0);
  expect(runEndsOther.Device).toBe(0);
  expect(runEndsOther.Apps).toBe(0);
  expect(runEndsOther.ToolRow).toBe(0);

  // 3. A message arrives in ANOTHER chat (unread count 0 -> 1, updatedAt moves it to top):
  const updatedOther = { ...otherThread, unreadCount: 1, updatedAt: new Date(START + 1000).toISOString() };
  currentThreads = [updatedOther, openThread];
  const msgInOther = messageFixture({ threadId: otherThread.id, authorType: "agent", content: "Ping" });
  await act(async () => {
    pod.emit({ type: "message.created", message: msgInOther });
    pod.emit({ type: "thread.updated", thread: updatedOther });
  });
  await settle();
  const msgOtherChat = counter.take();
  expect(msgOtherChat.RowOther).toBe(1);
  expect(msgOtherChat.ChatListIds).toBe(1); // order changed
  expect(msgOtherChat.UnreadBadge).toBe(1);
  expect(msgOtherChat.TabsBadges).toBe(1);
  expect(msgOtherChat.RowOpen).toBe(0);
  expect(msgOtherChat.FineChat).toBe(0);
  expect(msgOtherChat.StreamingRow).toBe(0);
  expect(msgOtherChat.Device).toBe(0);
  expect(msgOtherChat.Apps).toBe(0);
  expect(msgOtherChat.ToolRow).toBe(0);
  expect(msgOtherChat.PodOnly).toBe(0);

  // 4. WebSocket reconnect with NO server changes: FineChat, RowOpen, RowOther, ChatListIds, OnlineOnly, UnreadBadge, TabsBadges, PodOnly all render 0 times!
  const sockBefore = FakeSocket.instances.at(-1)!;
  await act(async () => { sockBefore.close(); });
  await act(async () => { await pod.refreshHealth(); });
  const sockAfter = FakeSocket.instances.at(-1)!;
  await act(async () => {
    sockAfter.onmessage?.({
      data: JSON.stringify({
        kind: "hello",
        protocolVersion: 1,
        serverVersion: "1.0.0",
        podId: pod.getSnapshot().health!.podId,
        streamId: "stream-1",
        seq: 2,
      }),
    });
  });
  await settle();
  const wsReconnect = counter.take();
  expect(wsReconnect.FineChat).toBe(0);
  expect(wsReconnect.RowOpen).toBe(0);
  expect(wsReconnect.RowOther).toBe(0);
  expect(wsReconnect.ChatListIds).toBe(0);
  expect(wsReconnect.OnlineOnly).toBe(0);
  expect(wsReconnect.UnreadBadge).toBe(0);
  expect(wsReconnect.TabsBadges).toBe(0);
  expect(wsReconnect.PodOnly).toBe(0);
});

test("opening a chat reads cached messages synchronously in chronological order and merges network replies as one update", async () => {
  chats.savePage(openThread.id, initialMessages);
  threadCache.clear();

  // Hold the 3 network responses so we can inspect frame 0 (synchronous cache) and then release all 3.
  let resolveMessages!: () => void;
  let resolveRuns!: () => void;
  let resolveUis!: () => void;
  let networkMessages = initialMessages.map((m) => ({ ...m }));
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { id: string; method: string };
    if (body.method === "threads.messages") {
      await new Promise<void>((r) => { resolveMessages = r; });
      return Response.json({ id: body.id, ok: true, result: { items: networkMessages } });
    }
    if (body.method === "runs.list") await new Promise<void>((r) => { resolveRuns = r; });
    if (body.method === "chats.uis") await new Promise<void>((r) => { resolveUis = r; });
    return origFetch(input, init);
  }) as typeof fetch;

  try {
    const counter = createRenderCounter();
    const seenOrders: string[][] = [];
    function OpeningProbe() {
      const data = useThreadData(openThread.id);
      seenOrders.push(data.messagesChronological.map((m) => m.content));
      return createElement("div", null, `${data.loaded ? "loaded" : "cached"}:${data.messagesChronological.map((m) => m.content).join(",")}`);
    }

    const view = await dom.mount(counter.track("OpenProbe", createElement(OpeningProbe)));
    // Frame 0: synchronous cache in chronological order (oldest first: First, Second), exactly 1 render!
    expect(counter.take().OpenProbe).toBe(1);
    expect(seenOrders[0]).toEqual(["First", "Second"]);
    expect(view.text()).toBe("cached:First,Second");

    // All 3 network responses return -> combined into ONE single update (loaded: false -> true), not 3!
    await act(async () => {
      resolveMessages();
      resolveRuns();
      resolveUis();
    });
    await settle(30);
    expect(counter.take().OpenProbe).toBe(1);
    expect(view.text()).toBe("loaded:First,Second");

    // Second refresh with equal data -> ZERO renders!
    const refreshPromise = threadCache.refresh(openThread.id);
    await act(async () => {
      resolveMessages();
      resolveRuns();
      resolveUis();
      await refreshPromise;
    });
    await settle(30);
    expect(counter.take().OpenProbe).toBe(0);

    // Refresh with a brand new message -> ONE combined render!
    const third = messageFixture({ threadId: openThread.id, authorType: "owner", content: "Third", createdAt: new Date(START - 5_000).toISOString() });
    networkMessages = [third, ...initialMessages];
    const refreshNew = threadCache.refresh(openThread.id);
    await act(async () => {
      resolveMessages();
      resolveRuns();
      resolveUis();
      await refreshNew;
    });
    await settle(30);
    expect(counter.take().OpenProbe).toBe(1);
    expect(view.text()).toBe("loaded:First,Second,Third");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("prefetchThread on press-in warms the thread cache so mounting renders once with loaded data", async () => {
  chats.savePage(openThread.id, initialMessages);
  threadCache.clear();
  await prefetchThread(openThread.id);

  const counter = createRenderCounter();
  function PrefetchedProbe() {
    const data = useThreadData(openThread.id);
    return createElement("div", null, `${data.loaded ? "loaded" : "cached"}:${data.messagesChronological.map((m) => m.content).join(",")}`);
  }
  const view = await dom.mount(counter.track("Prefetched", createElement(PrefetchedProbe)));
  await settle(50);
  // 1 mount render, 0 follow-up renders because the network refresh returned equal data!
  expect(counter.take().Prefetched).toBe(1);
  expect(view.text()).toBe("loaded:First,Second");
});
