import { afterEach, beforeEach, expect, test } from "bun:test";
import { resetNative, secure, storage } from "./helpers/native-mocks";
import { FakeSocket, healthFixture, inboundEventFixture, installRpc, taskFixture } from "./helpers/fixtures";

const { PodClient, PODS_LIST_KEY, podTokenKey, systemMethodTimeout, STREAM_TOPICS } = await import("../lib/pod-client");

const ORIGIN_KEY = "helm.pod.origin";
const LEGACY_KEY = "helm.pod.secret";
let restoreFetch: (() => void) | undefined;
const clients: InstanceType<typeof PodClient>[] = [];
const client = () => {
  const pod = new PodClient();
  clients.push(pod);
  return pod;
};
const originalSocket = globalThis.WebSocket;

beforeEach(() => {
  resetNative();
  FakeSocket.instances = [];
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
});
afterEach(() => {
  for (const pod of clients.splice(0)) pod.stop();
  restoreFetch?.();
  restoreFetch = undefined;
  globalThis.WebSocket = originalSocket;
});

const waitFor = async (check: () => boolean, timeoutMs = 1_000) => {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const noTokenInStorage = (token: string) => {
  for (const value of storage.values()) expect(value).not.toContain(token);
};

test("callSystem validates input and output over /api/rpc and surfaces RPC errors", async () => {
  const rpc = installRpc({
    "secrets.requests.list": () => ({ items: [] }),
    "run.dispatch": () => { throw new Error("No default agent"); },
  });
  restoreFetch = rpc.restore;
  const pod = client();
  await pod.save("https://helm.example", "tok-1");

  expect(await pod.callSystem("secrets.requests.list", { status: ["pending"] })).toEqual({ items: [] });
  expect(rpc.calls[0]).toMatchObject({ url: "https://helm.example/api/rpc", method: "secrets.requests.list", params: { status: ["pending"] } });
  await expect(pod.callSystem("run.dispatch", { content: "hi" })).rejects.toThrow("No default agent");
  // Invalid input never reaches the network.
  await expect(pod.callSystem("board.dispatch", { taskId: "nope" as never })).rejects.toThrow();
  expect(rpc.calls).toHaveLength(2);
});

test("callSystem rejects malformed output", async () => {
  const rpc = installRpc({ "dictation.history.clear": () => ({ ok: false }) });
  restoreFetch = rpc.restore;
  const pod = client();
  await pod.save("https://helm.example", "tok-1");
  await expect(pod.callSystem("dictation.history.clear", {})).rejects.toThrow();
});

test("system methods get long timeouts where the daemon needs them", () => {
  expect(systemMethodTimeout("dictation.transcribe")).toBe(65_000);
  expect(systemMethodTimeout("dictation.retry")).toBe(65_000);
  expect(systemMethodTimeout("automations.run")).toBe(90_000);
  expect(systemMethodTimeout("studio.live.action")).toBe(100_000);
  expect(systemMethodTimeout("studio.publish")).toBe(45_000);
  expect(systemMethodTimeout("mesh.add_peer")).toBe(60_000);
  expect(systemMethodTimeout("hub.template.apply")).toBe(30_000);
  expect(systemMethodTimeout("run.dispatch")).toBe(15_000);
  expect(STREAM_TOPICS).toContain("secret_request");
  expect(STREAM_TOPICS).toContain("breadcrumb");
});

test("per-pod SecureStore keys are deterministic and use only safe characters", () => {
  const a = podTokenKey("https://helm.example");
  expect(a).toMatch(/^[A-Za-z0-9._-]+$/);
  expect(podTokenKey("https://helm.example")).toBe(a);
  expect(podTokenKey("http://helm.example")).not.toBe(a);
  expect(podTokenKey("http://100.64.0.10:4242")).toMatch(/^helm\.pod\.token\.[A-Za-z0-9._-]+$/);
});

test("restore migrates the legacy single-pod secret into the multi-pod layout", async () => {
  storage.set(ORIGIN_KEY, "https://helm.example");
  secure.set(LEGACY_KEY, JSON.stringify({ url: "https://helm.example", token: "legacy-token" }));
  const pod = client();
  await pod.restore();

  expect(pod.getPods()).toEqual([{ url: "https://helm.example" }]);
  expect(pod.getSettings()).toEqual({ url: "https://helm.example", token: "legacy-token" });
  expect(secure.get(podTokenKey("https://helm.example"))).toBe("legacy-token");
  expect(secure.has(LEGACY_KEY)).toBe(false);
  expect(JSON.parse(storage.get(PODS_LIST_KEY)!)).toEqual([{ url: "https://helm.example" }]);
  noTokenInStorage("legacy-token");

  // A second launch restores from the new layout.
  const next = client();
  await next.restore();
  expect(next.getSettings()?.token).toBe("legacy-token");
});

test("adds, selects, renames and removes saved pods without leaking tokens", async () => {
  const pod = client();
  let notified = 0;
  pod.subscribePods(() => { notified++; });
  await pod.addPod("https://one.example", "token-one", "Home");
  await pod.addPod("100.64.0.10:4242", "token-two", "Laptop", false);
  expect(pod.getSnapshot().url).toBe("https://one.example");
  expect(pod.getPods().map((entry) => [entry.url, entry.name])).toEqual([
    ["https://one.example", "Home"], ["http://100.64.0.10:4242", "Laptop"],
  ]);
  expect(notified).toBeGreaterThan(0);
  noTokenInStorage("token-one");
  noTokenInStorage("token-two");

  const revision = pod.getSnapshot().revision;
  await pod.selectPod("http://100.64.0.10:4242");
  expect(pod.getSettings()).toEqual({ url: "http://100.64.0.10:4242", token: "token-two" });
  expect(pod.getSnapshot().revision).toBe(revision + 1);
  expect(storage.get(ORIGIN_KEY)).toBe("http://100.64.0.10:4242");

  await pod.renamePod("http://100.64.0.10:4242", "  Work  ");
  expect(pod.getPods()[1]!.name).toBe("Work");

  // Removing the active pod switches to the next saved one.
  await pod.removePod("http://100.64.0.10:4242");
  expect(secure.has(podTokenKey("http://100.64.0.10:4242"))).toBe(false);
  expect(pod.getSettings()?.url).toBe("https://one.example");

  // forget() removes the last pod and unpairs.
  await pod.forget();
  expect(pod.getPods()).toEqual([]);
  expect(pod.getSnapshot().state).toBe("unpaired");
  expect(storage.has(ORIGIN_KEY)).toBe(false);
});

test("probePods records latency for healthy pods and errors for unreachable ones", async () => {
  const rpc = installRpc({
    "system.health": (_params, url) => {
      if (url.startsWith("https://down.example")) throw new Error("Pod is down");
      return healthFixture();
    },
  });
  restoreFetch = rpc.restore;
  const pod = client();
  await pod.addPod("https://up.example", "a");
  await pod.addPod("https://down.example", "b", undefined, false);
  const pods = await pod.probePods();
  const up = pods.find((entry) => entry.url === "https://up.example")!;
  const down = pods.find((entry) => entry.url === "https://down.example")!;
  expect(typeof up.lastLatencyMs).toBe("number");
  expect(up.lastOkAt).toBeString();
  expect(up.lastError).toBeUndefined();
  expect(down.lastError).toBe("Pod is down");
  expect(JSON.parse(storage.get(PODS_LIST_KEY)!)).toHaveLength(2);
});

test("offline quick-add queues with dispatch and flushes create + board.dispatch when online", async () => {
  const task = taskFixture();
  let healthy = false;
  const rpc = installRpc({
    "system.health": () => { if (!healthy) throw new Error("offline"); return healthFixture(); },
    "tasks.create": () => ({ task }),
    "board.dispatch": () => ({ task, event: inboundEventFixture() }),
  });
  restoreFetch = rpc.restore;
  const pod = client();
  await pod.save("https://helm.example", "tok");
  expect(await pod.quickAdd({ title: "Ship it" }, { dispatch: true })).toBeUndefined();
  expect(pod.getQueued()).toMatchObject([{ title: "Ship it", state: "queued", dispatch: true }]);

  healthy = true;
  pod.start();
  await waitFor(() => pod.getQueued().length === 0);
  expect(rpc.calls.map((call) => call.method)).toEqual(["system.health", "tasks.create", "board.dispatch"]);
  expect(rpc.calls[2]!.params).toEqual({ taskId: task.id });
});

test("a failed dispatch keeps the created task and retry only re-dispatches it", async () => {
  const task = taskFixture();
  let dispatchFails = true;
  const rpc = installRpc({
    "system.health": () => healthFixture(),
    "tasks.create": () => ({ task }),
    "board.dispatch": () => {
      if (dispatchFails) throw new Error("No route");
      return { task, event: inboundEventFixture() };
    },
  });
  restoreFetch = rpc.restore;
  const pod = client();
  await pod.save("https://helm.example", "tok");
  // Queue while not yet online.
  await pod.quickAdd({ title: "Ship it" }, { dispatch: true });
  pod.start();
  await waitFor(() => pod.getQueued()[0]?.state === "failed");
  expect(pod.getQueued()[0]).toMatchObject({ taskId: task.id, error: expect.stringContaining("No route") });

  dispatchFails = false;
  pod.retryFailedQueued();
  await waitFor(() => pod.getQueued().length === 0);
  expect(rpc.calls.filter((call) => call.method === "tasks.create")).toHaveLength(1);
  expect(rpc.calls.filter((call) => call.method === "board.dispatch")).toHaveLength(2);
});

test("online quick-add with dispatch returns the created task and routing result", async () => {
  const task = taskFixture();
  const rpc = installRpc({
    "system.health": () => healthFixture(),
    "tasks.create": () => ({ task }),
    "board.dispatch": () => { throw new Error("No agent"); },
  });
  restoreFetch = rpc.restore;
  const pod = client();
  await pod.save("https://helm.example", "tok");
  pod.start();
  await waitFor(() => pod.getSnapshot().state === "online");
  const result = await pod.quickAdd({ title: "Ship it" }, { dispatch: true });
  expect(result?.task.id).toBe(task.id);
  expect(result?.dispatchError).toBe("No agent");
});

test("removeQueued and clearFailedQueued edit the offline queue", async () => {
  const pod = client();
  await pod.save("https://helm.example", "tok");
  await pod.quickAdd({ title: "One" });
  await pod.quickAdd({ title: "Two" });
  const [first] = pod.getQueued();
  pod.removeQueued(first!.id);
  expect(pod.getQueued().map((entry) => entry.title)).toEqual(["Two"]);
  pod.clearFailedQueued();
  expect(pod.getQueued()).toHaveLength(1);
});

test("stream subscribes to every topic and resumes with sinceSeq on reconnect", async () => {
  const health = healthFixture();
  const rpc = installRpc({ "system.health": () => health });
  restoreFetch = rpc.restore;
  const pod = client();
  await pod.save("https://helm.example", "tok");
  const events: string[] = [];
  pod.onEvent((event) => events.push(event.type));
  pod.start();
  await waitFor(() => FakeSocket.instances.length === 1);
  const socket = FakeSocket.instances[0]!;
  socket.onmessage?.({ data: JSON.stringify({ kind: "hello", podId: health.podId, serverVersion: "1", streamId: "s1", protocolVersion: 1 }) });
  const subscribe = JSON.parse(socket.sent[0]!);
  expect(subscribe.topics).toEqual([...STREAM_TOPICS]);
  expect(subscribe.sinceSeq).toBeUndefined();
  socket.onmessage?.({ data: JSON.stringify({ kind: "event", seq: 7, at: new Date().toISOString(), event: { type: "heartbeat" } }) });
  expect(events).toEqual(["heartbeat"]);

  // Same stream: replay after seq 7.
  pod.stop();
  pod.start();
  await waitFor(() => FakeSocket.instances.length === 2);
  const second = FakeSocket.instances[1]!;
  second.onmessage?.({ data: JSON.stringify({ kind: "hello", podId: health.podId, serverVersion: "1", streamId: "s1", protocolVersion: 1 }) });
  expect(JSON.parse(second.sent[0]!).sinceSeq).toBe(7);

  // New stream id (pod restarted): no replay cursor.
  pod.stop();
  pod.start();
  await waitFor(() => FakeSocket.instances.length === 3);
  const third = FakeSocket.instances[2]!;
  third.onmessage?.({ data: JSON.stringify({ kind: "hello", podId: health.podId, serverVersion: "1", streamId: "s2", protocolVersion: 1 }) });
  expect(JSON.parse(third.sent[0]!).sinceSeq).toBeUndefined();
});
