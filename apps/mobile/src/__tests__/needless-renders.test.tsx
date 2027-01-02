/** Screens must not re-render when nothing they show has changed, and must still follow everything they do show. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, setSystemTime, test } from "bun:test";
import { resetNative } from "./helpers/native-mocks";
import { Profiler, act, createElement, useState, type ComponentType } from "react";
import { installDom } from "./helpers/dom";
import { FakeSocket, healthFixture, installRpc, messageFixture, runFixture, secretFixture, threadFixture, toolCallFixture } from "./helpers/fixtures";

const { pod, streamStore, useHelm, useThreadLive, useToday } = await import("../lib/helm");
const { UNKNOWN_PHONE } = await import("../lib/pod-client");
const screen = async (path: string) => (await import(`../../app/${path}.tsx`)).default as ComponentType;
const [Chat, Device, Pods, Apps] = await Promise.all(["(tabs)/chat", "settings", "pods", "(tabs)/apps"].map(screen)) as [ComponentType, ComponentType, ComponentType, ComponentType];

const START = Date.parse("2026-12-07T12:00:00.000Z");
const originalSocket = globalThis.WebSocket;
let dom: Awaited<ReturnType<typeof installDom>>;
let rpc: ReturnType<typeof installRpc>;
let health: ReturnType<typeof healthFixture> & Record<string, unknown>;
let reachable = true;
let refuse: string | undefined;

// Loading happy-dom and React DOM can take over 5 seconds on a busy machine.
beforeAll(async () => { dom = await installDom(); }, 30_000);
afterAll(() => dom?.restore());

beforeEach(async () => {
  setSystemTime(START);
  resetNative();
  FakeSocket.instances = [];
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  health = { ...healthFixture(), uptimeSec: 60 };
  reachable = true;
  const at = new Date(START).toISOString();
  const trip = threadFixture({ title: "Trip", updatedAt: at });
  rpc = installRpc({
    "system.health": () => { if (refuse) throw new Error(refuse); if (!reachable) throw new Error("Pod is away"); return health; },
    "secrets.requests.list": () => ({ items: [] }),
    "runs.list": () => ({ items: [] }),
    "tasks.list": () => ({ items: [], counts: {} }),
    "threads.changes": () => ({ full: true, threads: [trip], messages: [], runs: [], cursor: { pod_a: 1 }, more: false, behind: {} }),
    "threads.messages": () => ({ items: [] }),
    "apps.list": () => ({ items: [{
      id: "app_12345678", name: "Notes", icon: "N", about: "", headVersionId: null, origin: null,
      conflicts: [], slotBindings: {}, news: null, createdAt: at, updatedAt: at,
      hasNews: false, conflictCount: 0, pageCount: 1,
    }] }),
    "apps.catalogue": () => ({ items: [], role: null }),
  });
  streamStore.start();
  await pod.addPod("https://spare.example", "token", "Spare", false);
  await pod.probePods();
  await pod.addPod("https://helm.example", "token");
  pod.start();
  await settle();
});
afterEach(async () => {
  await dom.unmount();
  await pod.forget();
  await pod.removePod("https://spare.example");
  streamStore.stop();
  pod.stop();
  rpc.restore();
  globalThis.WebSocket = originalSocket;
  setSystemTime();
});

/** Lets answers arrive and the store's 300 ms summary refresh finish. */
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
const poll = () => act(() => pod.refreshHealth());

/** Mounts screens side by side, as the tabs are. `renders` counts since it was last read. */
async function mount<T extends ComponentType[]>(...screens: T) {
  const shown = [];
  for (const Screen of screens) {
    let renders = 0;
    const { text } = await dom.mount(createElement(Profiler, { id: "screen", onRender: () => { renders++; } }, createElement(Screen)));
    shown.push({ text, renders: () => { const count = renders; renders = 0; return count; } });
  }
  await settle();
  return shown as { [K in keyof T]: (typeof shown)[number] };
}

test("a health check that changes nothing re-renders no screen", async () => {
  const screens = await mount(Chat, Device, Pods, Apps);
  screens.forEach((shown) => expect(shown.renders()).toBeGreaterThan(0));
  health = { ...health, uptimeSec: 75 };
  await poll();
  await poll();
  expect(screens.map((shown) => shown.renders())).toEqual([0, 0, 0, 0]);
});

test("the pod's uptime keeps counting, and only where it is shown", async () => {
  const [chat, device, pods] = await mount(Chat, Device, Pods);
  chat.renders();
  device.renders();
  health = { ...health, uptimeSec: 3_725 };
  await poll();
  expect(chat.renders()).toBe(0);
  expect(device.renders()).toBe(0);
  // Computers subscribes to uptime for its computer-details health line without re-rendering Chats or Settings.
  expect(pods.renders()).toBeGreaterThan(0);
});

test("relative times keep aging", async () => {
  const [chat, pods, apps] = await mount(Chat, Pods, Apps);
  expect(chat.text()).toMatch(/Trip.*now/);
  expect(pods.text()).toContain("OK just now");
  expect(apps.text()).toContain("Updated just now");
  setSystemTime(START + 5 * 60_000);
  await poll();
  expect(chat.text()).toContain("5m");
  expect(pods.text()).toContain("OK 5m ago");
  expect(apps.text()).toContain("Updated 5m ago");
});

test("times shown without a date on the same day notice midnight", async () => {
  const [today] = await mount(() => <>{useToday()}</>);
  const before = today.text();
  setSystemTime(START + 86_400_000);
  await poll();
  expect(today.text()).not.toBe(before);
});

test("lists still refresh every 10 seconds while there is no event stream", async () => {
  const real = globalThis.setInterval;
  const ticks: (() => void)[] = [];
  globalThis.setInterval = ((run: () => void, ms: number) => ms === 10_000 ? ticks.push(run) : real(run, ms)) as unknown as typeof setInterval;
  try {
    const [list] = await mount(() => <>refresh {useHelm("task").refresh}</>);
    await poll();
    await poll();
    // One timer that the health checks do not restart.
    expect(ticks).toHaveLength(1);
    await act(async () => ticks[0]!());
    expect(list.text()).toBe("refresh 1");
  } finally {
    globalThis.setInterval = real;
  }
});

test("a new pod version, going offline and coming back show at once", async () => {
  const [device] = await mount(Device);
  expect(device.text()).toContain("Online");
  expect(device.text()).toContain("Helm v1.0.0");
  health = { ...health, version: "1.1.0" };
  await poll();
  expect(device.text()).toContain("Helm v1.1.0");
  reachable = false;
  await poll();
  expect(device.text()).toContain("Offline");
  expect(device.text()).toContain("isn't answering");
  device.renders();
  await poll();
  expect(device.renders()).toBe(0);
  reachable = true;
  await poll();
  expect(device.text()).toContain("Online");
  expect(device.text()).toContain("Helm v1.1.0");
});

test("the chats page says once what is wrong: offline, or a computer that does not know this phone", async () => {
  const [chat] = await mount(Chat);
  reachable = false;
  await poll();
  expect(chat.text()).toContain("Offline · ");
  expect(chat.text()).toContain("Try again");
  expect(chat.text()).not.toContain("Dismiss");
  refuse = UNKNOWN_PHONE;
  await poll();
  expect(chat.text()).toContain("doesn't know this phone");
  expect(chat.text()).toContain("Connect");
  expect(chat.text()).not.toContain("Try again");
  refuse = undefined;
  reachable = true;
  await poll();
  expect(chat.text()).not.toContain("Offline");
  expect(chat.text()).not.toContain("doesn't know");
});

test("an open chat follows its own thread and ignores text streaming into others", async () => {
  const [mine, other] = [runFixture(), runFixture()];
  let open: (threadId: string) => void = () => undefined;
  const [chat] = await mount(() => {
    const [threadId, setThreadId] = useState<string>(mine.threadId);
    open = setThreadId;
    const { live, activeRun, lastRun, doing, pendingSecrets } = useThreadLive(threadId);
    return <>{[live?.text, activeRun?.status, lastRun?.status, doing?.text, pendingSecrets.length].map(String).join(" ")}</>;
  });
  const token = (run: typeof mine, delta: string) => act(async () => streamStore.handle({
    type: "message.delta", threadId: run.threadId, runId: run.id, messageId: messageId(run), delta,
  }));
  const ids = new Map<string, ReturnType<typeof messageFixture>["id"]>();
  const messageId = (run: typeof mine) => ids.get(run.id) ?? ids.set(run.id, messageFixture().id).get(run.id)!;
  expect(chat.text()).toBe("undefined undefined undefined undefined 0");
  chat.renders();
  for (let i = 0; i < 10; i++) await token(other, "x");
  expect(chat.renders()).toBe(0);

  await act(async () => streamStore.handle({ type: "run.started", run: mine }));
  await token(mine, "Hello");
  await act(async () => streamStore.handle({ type: "message.tool_call", threadId: mine.threadId, runId: mine.id, messageId: messageId(mine), toolCall: toolCallFixture() }));
  await act(async () => streamStore.handle({ type: "secret_request.created", request: secretFixture({ threadId: mine.threadId }) }));
  expect(chat.text()).toBe("Hello running running Running ls 1");
  chat.renders();
  await token(other, "x");
  expect(chat.renders()).toBe(0);

  await act(async () => open(other.threadId));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 65)); });
  expect(chat.text()).toBe("xxxxxxxxxxx undefined undefined undefined 0");
  await act(async () => open(mine.threadId));
  expect(chat.text()).toBe("Hello running running Running ls 1");
  await act(() => pod.selectPod("https://spare.example"));
  expect(chat.text()).toBe("undefined undefined undefined undefined 0");
});
