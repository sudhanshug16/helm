/** Screens must not re-render when nothing they show has changed, and must still follow everything they do show. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, setSystemTime, test } from "bun:test";
import { resetNative } from "./helpers/native-mocks";
import { Profiler, act, createElement, useState, type ComponentType } from "react";
import { newId } from "@helm/protocol";
import { installDom } from "./helpers/dom";
import { FakeSocket, healthFixture, installRpc, messageFixture, runFixture, secretFixture, threadFixture, toolCallFixture } from "./helpers/fixtures";

const { pod, streamStore, useHelm, useThreadLive, useToday } = await import("../lib/helm");
const screen = async (path: string) => (await import(`../../app/${path}.tsx`)).default as ComponentType;
const [Chat, Device, Pods, Apps] = await Promise.all(["(tabs)/chat", "(tabs)/device", "pods", "(tabs)/apps"].map(screen)) as [ComponentType, ComponentType, ComponentType, ComponentType];
const { SitesAndTabs } = await import("../components/sites-tabs");

const START = Date.parse("2026-12-07T12:00:00.000Z");
const originalSocket = globalThis.WebSocket;
let dom: Awaited<ReturnType<typeof installDom>>;
let rpc: ReturnType<typeof installRpc>;
let health: ReturnType<typeof healthFixture> & Record<string, unknown>;
let reachable = true;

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
  rpc = installRpc({
    "system.health": () => { if (!reachable) throw new Error("Pod is away"); return health; },
    "secrets.requests.list": () => ({ items: [] }),
    "runs.list": () => ({ items: [] }),
    "tasks.list": () => ({ items: [], counts: {} }),
    "threads.list": () => ({ items: [threadFixture({ title: "Trip", updatedAt: at })] }),
    "studio.list": () => ({ items: [{
      id: "app_12345678", slug: "notes", name: "Notes", description: "", icon: "N", updatedAt: at, createdAt: at,
      draftRevision: 1, publishedRevision: 1, publishedAt: at, hasUnpublishedChanges: false,
    }] }),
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
  expect(device.text()).toContain("1 min uptime");
  expect(pods.text()).toContain("up 0h 1m");
  chat.renders();
  health = { ...health, uptimeSec: 3_725 };
  await poll();
  expect(device.text()).toContain("62 min uptime");
  expect(pods.text()).toContain("up 1h 2m");
  expect(chat.renders()).toBe(0);
});

test("relative times keep aging", async () => {
  const updatedAt = new Date(START).toISOString();
  const tabs = [{ id: "t", url: "https://example.com", title: "Example", updatedAt }];
  const Sites = () => <SitesAndTabs pods={[{ podId: newId("pod"), podName: "Laptop", updatedAt, tabs }] as never} onOpen={() => undefined} />;
  const [chat, pods, apps, sites] = await mount(Chat, Pods, Apps, Sites);
  expect(chat.text()).toMatch(/Trip.*now/);
  expect(pods.text()).toContain("OK just now");
  expect(apps.text()).toContain("Updated just now");
  expect(sites.text()).toContain("1 tab · just now");
  setSystemTime(START + 5 * 60_000);
  await poll();
  expect(chat.text()).toContain("5m");
  expect(pods.text()).toContain("OK 5m ago");
  expect(apps.text()).toContain("Updated 5m ago");
  expect(sites.text()).toContain("1 tab · 5m ago");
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
  expect(device.text()).toContain("Online · v1.0.0");
  health = { ...health, version: "1.1.0" };
  await poll();
  expect(device.text()).toContain("Online · v1.1.0");
  reachable = false;
  await poll();
  expect(device.text()).toContain("Offline");
  expect(device.text()).toContain("Pod is away");
  device.renders();
  await poll();
  expect(device.renders()).toBe(0);
  reachable = true;
  await poll();
  expect(device.text()).toContain("Online · v1.1.0");
});

test("an open chat follows its own thread and ignores text streaming into others", async () => {
  const [mine, other] = [runFixture(), runFixture()];
  let open: (threadId: string) => void = () => undefined;
  const [chat] = await mount(() => {
    const [threadId, setThreadId] = useState<string>(mine.threadId);
    open = setThreadId;
    const { live, activeRun, lastRun, activeToolName, pendingSecrets } = useThreadLive(threadId);
    return <>{[live?.text, activeRun?.status, lastRun?.status, activeToolName, pendingSecrets.length].map(String).join(" ")}</>;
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
  expect(chat.text()).toBe("Hello running running shell 1");
  chat.renders();
  await token(other, "x");
  expect(chat.renders()).toBe(0);

  await act(async () => open(other.threadId));
  expect(chat.text()).toBe("xxxxxxxxxxx undefined undefined undefined 0");
  await act(async () => open(mine.threadId));
  expect(chat.text()).toBe("Hello running running shell 1");
  await act(() => pod.selectPod("https://spare.example"));
  expect(chat.text()).toBe("undefined undefined undefined undefined 0");
});
