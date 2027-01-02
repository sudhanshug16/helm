import { afterEach, beforeEach, expect, test } from "bun:test";
import { resetNative, secure, storage } from "./helpers/native-mocks";
import { newId } from "@helm/protocol";
import { FakeSocket, healthFixture, inboundEventFixture, installRpc, now, taskFixture } from "./helpers/fixtures";

const {
  AUTO_FAILOVER_KEY, PodClient, PODS_LIST_KEY, meshPeerOrigin, podTokenKey, systemMethodTimeout, STREAM_TOPICS,
} = await import("../lib/pod-client");

const ORIGIN_KEY = "helm.pod.origin";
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
  await pod.addPod("https://helm.example", "tok-1");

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
  await pod.addPod("https://helm.example", "tok-1");
  await expect(pod.callSystem("dictation.history.clear", {})).rejects.toThrow();
});

test("system methods get long timeouts where the daemon needs them", () => {
  expect(systemMethodTimeout("dictation.transcribe")).toBe(65_000);
  expect(systemMethodTimeout("run.dispatch")).toBe(15_000);
});

test("per-pod SecureStore keys are deterministic and use only safe characters", () => {
  const a = podTokenKey("https://helm.example");
  expect(a).toMatch(/^[A-Za-z0-9._-]+$/);
  expect(podTokenKey("https://helm.example")).toBe(a);
  expect(podTokenKey("http://helm.example")).not.toBe(a);
  expect(podTokenKey("http://100.64.0.10:4242")).toMatch(/^helm\.pod\.token\.[A-Za-z0-9._-]+$/);
});

test("restore loads the saved pods and the active pod's token", async () => {
  await client().addPod("https://helm.example", "saved-token");
  noTokenInStorage("saved-token");
  const next = client();
  await next.restore();
  expect(next.getPods()).toEqual([{ url: "https://helm.example" }]);
  expect(next.getSettings()).toEqual({ url: "https://helm.example", token: "saved-token" });
});

test("adds, selects and removes saved pods without leaking tokens", async () => {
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
  await pod.addPod("https://helm.example", "tok");
  expect(await pod.quickAdd({ title: "Ship it" }, { dispatch: true })).toBeUndefined();
  expect(pod.getQueued()).toMatchObject([{ title: "Ship it", state: "queued", dispatch: true }]);

  healthy = true;
  pod.start();
  await waitFor(() => pod.getQueued().length === 0);
  // Mesh discovery also runs once the pod comes online; it is best-effort and unrelated to the queue.
  expect(rpc.calls.map((call) => call.method).filter((method) => !method.startsWith("mesh."))).toEqual(["system.health", "tasks.create", "board.dispatch"]);
  expect(rpc.calls.find((call) => call.method === "board.dispatch")!.params).toEqual({ taskId: task.id, requestId: task.id, from: "phone" });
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
  await pod.addPod("https://helm.example", "tok");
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
  await pod.addPod("https://helm.example", "tok");
  pod.start();
  await waitFor(() => pod.getSnapshot().state === "online");
  const result = await pod.quickAdd({ title: "Ship it" }, { dispatch: true });
  expect(result?.task.id).toBe(task.id);
  expect(result?.dispatchError).toBe("No agent");
});

const seedSameMesh = async (pod: InstanceType<typeof PodClient>, entries: { url: string; token: string; name?: string }[], meshId = "mesh:shared") => {
  storage.set(PODS_LIST_KEY, JSON.stringify(entries.map(({ url, name }) => ({ url, meshId, ...(name && { name }) }))));
  storage.set(ORIGIN_KEY, entries[0]!.url);
  for (const { url, token } of entries) secure.set(podTokenKey(url), token);
  await pod.restore();
};

test("queued tasks survive a pod switch and are sent once, only to the pod they were added for", async () => {
  let homeUp = false;
  const rpc = installRpc({
    "system.health": (_params, url) => {
      if (url.startsWith("https://home.example") && !homeUp) throw new Error("Pod is down");
      return healthFixture();
    },
    "tasks.create": () => ({ task: taskFixture() }),
  });
  restoreFetch = rpc.restore;
  const pod = client();
  await seedSameMesh(pod, [
    { url: "https://home.example", token: "a" },
    { url: "https://laptop.example", token: "b" },
  ]);
  await pod.quickAdd({ title: "For home" });
  pod.start();
  // Automatic failover.
  await waitFor(() => pod.getSettings()?.url === "https://laptop.example" && pod.getSnapshot().state === "online");
  await pod.refreshHealth();
  const creates = () => rpc.calls.filter((call) => call.method === "tasks.create").map((call) => call.url);
  expect(creates()).toEqual([]);
  expect(pod.getQueued()).toMatchObject([{ title: "For home", podUrl: "https://home.example", state: "queued" }]);

  homeUp = true;
  await pod.selectPod("https://home.example");
  await waitFor(() => pod.getQueued().length === 0);
  await pod.refreshHealth();
  expect(creates()).toEqual(["https://home.example/api/rpc"]);

  // Removing a pod drops what was waiting for it.
  await pod.selectPod("https://laptop.example");
  await pod.quickAdd({ title: "For the laptop" });
  await pod.selectPod("https://home.example");
  await pod.removePod("https://laptop.example");
  expect(pod.getQueued()).toEqual([]);
});

test("a send interrupted by a pod switch is not replayed and does not block the next pod's queue", async () => {
  const rpc = installRpc({
    "system.health": () => healthFixture(),
    "tasks.create": async (_params, url) => {
      if (url.startsWith("https://home.example")) await sleep(100);
      return { task: taskFixture() };
    },
  });
  restoreFetch = rpc.restore;
  const pod = client();
  await pod.addPod("https://laptop.example", "b");
  await pod.quickAdd({ title: "For the laptop" });
  await pod.addPod("https://home.example", "a");
  await pod.quickAdd({ title: "For home" });
  pod.start();
  await waitFor(() => pod.getQueued().some((entry) => entry.state === "sending"));
  await pod.selectPod("https://laptop.example");
  await waitFor(() => pod.getQueued().length === 1);
  expect(pod.getQueued()).toMatchObject([{ title: "For home", state: "failed", error: expect.stringContaining("Interrupted") }]);
  await pod.selectPod("https://home.example");
  await waitFor(() => pod.getSnapshot().state === "online");
  await sleep(120);
  expect(rpc.calls.filter((call) => call.method === "tasks.create")).toHaveLength(2);
});

test("clearFailedQueued keeps tasks that are still queued", async () => {
  const pod = client();
  await pod.addPod("https://helm.example", "tok");
  await pod.quickAdd({ title: "Two" });
  pod.clearFailedQueued();
  expect(pod.getQueued()).toHaveLength(1);
});

test("stream subscribes to every topic and resumes with sinceSeq on reconnect", async () => {
  const health = healthFixture();
  const rpc = installRpc({ "system.health": () => health });
  restoreFetch = rpc.restore;
  const pod = client();
  await pod.addPod("https://helm.example", "tok");
  const events: string[] = [];
  pod.onEvent((event) => events.push(event.type));
  pod.start();
  await waitFor(() => FakeSocket.instances.length === 1);
  const socket = FakeSocket.instances[0]!;
  socket.onmessage?.({ data: JSON.stringify({ kind: "hello", podId: health.podId, serverVersion: "1", streamId: "s1", protocolVersion: 1 }) });
  const subscribe = JSON.parse(socket.sent[0]!);
  expect(subscribe.topics).toEqual([...STREAM_TOPICS]);
  expect(subscribe.topics).toContain("trigger");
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

  // A pod that reports its position: nothing published before it reads the subscription is missed.
  pod.stop();
  pod.start();
  await waitFor(() => FakeSocket.instances.length === 4);
  const fourth = FakeSocket.instances[3]!;
  fourth.onmessage?.({ data: JSON.stringify({ kind: "hello", podId: health.podId, serverVersion: "1", streamId: "s3", seq: 40, protocolVersion: 1 }) });
  expect(JSON.parse(fourth.sent[0]!).sinceSeq).toBe(40);
  // Live replies and held-run snapshots carry the position already reached; other events at or before it are still skipped.
  events.length = 0;
  for (const event of [{ type: "message.live", messages: [] }, { type: "run.checking", runIds: [] }, { type: "heartbeat" }]) {
    fourth.onmessage?.({ data: JSON.stringify({ kind: "event", seq: 40, at: new Date().toISOString(), event }) });
  }
  expect(events).toEqual(["message.live", "run.checking"]);
});


/* ------------------------------------------------------------------------ */
/* Mesh discovery + auto-failover                                           */
/* ------------------------------------------------------------------------ */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function podNode(patch: { id: string; name: string; baseUrl: string; tailscaleIp?: string }) {
  return {
    capabilities: { browsers: [], hasAndroidControl: false, hasT3: false, os: "macos", arch: "arm64", labels: [] },
    status: "online", lastHeartbeatAt: now(), version: "1.0.0", ...patch,
  };
}

test("meshPeerOrigin keeps reachable origins and maps loopback to the Tailscale IP", () => {
  expect(meshPeerOrigin("http://100.64.0.20:4242/")).toBe("http://100.64.0.20:4242");
  expect(meshPeerOrigin("http://127.0.0.1:4242")).toBeUndefined();
  expect(meshPeerOrigin("http://localhost:4242")).toBeUndefined();
  expect(meshPeerOrigin("http://127.0.0.1:4242", "100.64.0.30")).toBe("http://100.64.0.30:4242");
  expect(meshPeerOrigin("not a url")).toBeUndefined();
});

test("syncMeshPeers saves reachable mesh pods with the mesh token in SecureStore only", async () => {
  const health = healthFixture();
  const selfId = health.podId;
  const mbaId = newId("pod");
  const linuxId = newId("pod");
  const loopId = newId("pod");
  const meshToken = "mesh-secret-token";
  const rpc = installRpc({
    "system.health": () => health,
    "mesh.status": () => ({
      podId: selfId, podName: "cloud-box", advertiseUrl: "https://cloud-box.example", mode: "mesh",
      peers: [{ baseUrl: "http://100.64.0.20:4242", podId: mbaId, podName: "studio", failures: 0, source: "tailscale" }],
      pods: [
        podNode({ id: selfId, name: "cloud-box", baseUrl: "https://cloud-box.example" }),
        podNode({ id: mbaId, name: "studio", baseUrl: "http://100.64.0.20:4242" }),
        podNode({ id: linuxId, name: "linux-box", baseUrl: "http://127.0.0.1:4242", tailscaleIp: "100.64.0.30" }),
        podNode({ id: loopId, name: "loopback-only", baseUrl: "http://127.0.0.1:5252" }),
      ],
    }),
  });
  restoreFetch = rpc.restore;
  const pod = client();
  await pod.addPod("https://cloud-box.example", "owner-token");
  pod.start();
  // Discovery runs automatically once the pod comes online.
  await waitFor(() => pod.getPods().length === 3);

  const [active, mba, linux] = pod.getPods();
  expect(active).toMatchObject({ url: "https://cloud-box.example", podId: selfId, name: "cloud-box" });
  expect(active!.meshId).toMatch(/^mesh:/);
  expect(active!.discoveredViaMesh).toBeUndefined();
  expect(mba).toEqual({ url: "http://100.64.0.20:4242", podId: mbaId, name: "studio", discoveredViaMesh: true, meshId: active!.meshId });
  expect(linux).toEqual({ url: "http://100.64.0.30:4242", podId: linuxId, name: "linux-box", discoveredViaMesh: true, meshId: active!.meshId });
  expect(pod.getPods().some((entry) => entry.url.includes("127.0.0.1"))).toBe(false);
  expect(secure.get(podTokenKey("http://100.64.0.20:4242"))).toBe("owner-token");
  expect(secure.get(podTokenKey("http://100.64.0.30:4242"))).toBe("owner-token");
  // The active pod keeps its own token.
  expect(secure.get(podTokenKey("https://cloud-box.example"))).toBe("owner-token");
  noTokenInStorage(meshToken);
  noTokenInStorage("owner-token");
  expect(JSON.parse(storage.get(PODS_LIST_KEY)!)).toHaveLength(3);

  // A second sync finds nothing new and does not duplicate pods.
  expect(await pod.syncMeshPeers()).toBe(0);
  expect(pod.getPods()).toHaveLength(3);
});

test("syncMeshPeers is a silent no-op when the pod has no mesh methods", async () => {
  const rpc = installRpc({ "system.health": () => healthFixture() });
  restoreFetch = rpc.restore;
  const pod = client();
  await pod.addPod("https://solo.example", "tok");
  expect(await pod.syncMeshPeers()).toBe(0); // Not online yet.
  pod.start();
  await waitFor(() => pod.getSnapshot().state === "online");
  expect(await pod.syncMeshPeers()).toBe(0);
  expect(pod.getPods()).toHaveLength(1);
  expect(pod.getPods()[0]).toMatchObject({ url: "https://solo.example" });
  expect(pod.getPods()[0]!.discoveredViaMesh).toBeUndefined();
  expect(pod.getPods()[0]!.meshId).toBeUndefined();
});

test("auto-failover switches to the fastest healthy pod when the active pod goes offline", async () => {
  const rpc = installRpc({
    "system.health": async (_params, url) => {
      if (url.startsWith("https://down.example")) throw new Error("Pod is down");
      if (url.startsWith("https://broken.example")) throw new Error("Also down");
      if (url.startsWith("https://slow.example")) await sleep(80);
      return healthFixture();
    },
  });
  restoreFetch = rpc.restore;
  const pod = client();
  expect(pod.getAutoFailover()).toBe(true);
  await seedSameMesh(pod, [
    { url: "https://down.example", token: "a" },
    { url: "https://slow.example", token: "b" },
    { url: "https://fast.example", token: "c" },
    { url: "https://broken.example", token: "d" },
  ]);
  pod.start();

  await waitFor(() => pod.getSettings()?.url === "https://fast.example", 2_000);
  // It only stands in: the owner's choice stays.
  expect(storage.get(ORIGIN_KEY)).toBe("https://down.example");
  await waitFor(() => pod.getSnapshot().state === "online");
  const byUrl = new Map(pod.getPods().map((entry) => [entry.url, entry]));
  expect(typeof byUrl.get("https://fast.example")!.lastLatencyMs).toBe("number");
  expect(byUrl.get("https://slow.example")!.lastLatencyMs!).toBeGreaterThanOrEqual(byUrl.get("https://fast.example")!.lastLatencyMs!);
  expect(byUrl.get("https://broken.example")!.lastError).toBe("Also down");
});

test("the pod with the newest data stands in, and the chosen one takes over again once it has all the phone has", async () => {
  let laptopUp = false;
  let laptop: Record<string, number> = { a: 10, b: 1 };
  const rpc = installRpc({
    "system.health": async (_params, url) => {
      if (url.startsWith("https://laptop.example") && !laptopUp) throw new Error("Asleep");
      if (url.startsWith("https://fresh.example")) await sleep(40);
      return healthFixture();
    },
    "mesh.cursor": (_params, url) => {
      if (url.startsWith("https://laptop.example")) {
        if (!laptopUp) throw new Error("Asleep");
        return { cursor: laptop };
      }
      return { cursor: url.startsWith("https://fresh.example") ? { a: 12, b: 5 } : { a: 11, b: 1 } };
    },
  });
  restoreFetch = rpc.restore;
  const pod = client();
  pod.known = async () => ({ a: 12, b: 5 });
  await seedSameMesh(pod, [
    { url: "https://laptop.example", token: "a" },
    { url: "https://stale.example", token: "b" },
    { url: "https://fresh.example", token: "c" },
  ]);
  pod.start();
  const url = () => pod.getSettings()?.url;
  await waitFor(() => url() === "https://fresh.example" && pod.getSnapshot().state === "online", 2_000);

  // Back, but it lacks what the phone already shows.
  laptopUp = true;
  const cursors = () => rpc.calls.filter((call) => call.method === "mesh.cursor" && call.url.startsWith("https://laptop.example")).length;
  const poll = async () => { const before = cursors(); await pod.refreshHealth(); await waitFor(() => cursors() > before); await sleep(10); };
  await poll();
  expect(url()).toBe("https://fresh.example");

  // Up to date, but an answer from the other pod is still on its way.
  laptop = { a: 12, b: 6 };
  let finish = () => {};
  const upload = pod.transfer(() => new Promise<void>((resolve) => { finish = resolve; }));
  await poll();
  expect(url()).toBe("https://fresh.example");
  finish();
  await upload;
  await poll();
  await waitFor(() => url() === "https://laptop.example");
});

test("a chosen pod that keeps answering is used again even if it never catches up", async () => {
  let up = false;
  const rpc = installRpc({
    "system.health": (_params, url) => { if (url.startsWith("https://laptop.example") && !up) throw new Error("Asleep"); return healthFixture(); },
    "mesh.cursor": () => ({ cursor: { a: 1 } }),
  });
  restoreFetch = rpc.restore;
  const pod = client();
  pod.known = async () => ({ a: 9 });
  await seedSameMesh(pod, [
    { url: "https://laptop.example", token: "a" },
    { url: "https://cloud.example", token: "b" },
  ]);
  pod.start();
  await waitFor(() => pod.getSettings()?.url === "https://cloud.example" && pod.getSnapshot().state === "online", 2_000);
  up = true;
  await pod.refreshHealth();
  await sleep(20);
  expect(pod.getSettings()?.url).toBe("https://cloud.example");
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 3 * 60_000;
    await pod.refreshHealth();
    await waitFor(() => pod.getSettings()?.url === "https://laptop.example");
  } finally { Date.now = realNow; }
});

test("with auto-failover off the client stays on the offline active pod", async () => {
  const rpc = installRpc({
    "system.health": (_params, url) => {
      if (url.startsWith("https://down.example")) throw new Error("Pod is down");
      return healthFixture();
    },
  });
  restoreFetch = rpc.restore;
  const pod = client();
  let notified = 0;
  pod.subscribePods(() => { notified++; });
  await pod.setAutoFailover(false);
  expect(pod.getAutoFailover()).toBe(false);
  expect(storage.get(AUTO_FAILOVER_KEY)).toBe("false");
  expect(notified).toBeGreaterThan(0);
  await pod.addPod("https://down.example", "a");
  await pod.addPod("https://up.example", "b", undefined, false);
  pod.start();

  await waitFor(() => pod.getSnapshot().state === "offline");
  await sleep(50);
  expect(pod.getSettings()?.url).toBe("https://down.example");
  expect(rpc.calls.some((call) => call.url.startsWith("https://up.example"))).toBe(false);

  // The preference survives a restart.
  const next = client();
  await next.restore();
  expect(next.getAutoFailover()).toBe(false);
});

test("a health check replaces the snapshot only when something in it changed, including fields added later", async () => {
  const base = healthFixture();
  let health: Record<string, unknown> = base;
  let failure: string | undefined;
  const rpc = installRpc({});
  restoreFetch = rpc.restore;
  const pod = client();
  // Answers past the schema, which drops fields it does not know yet.
  pod.rpc = (async () => { if (failure) throw new Error(failure); return health; }) as unknown as typeof pod.rpc;
  await pod.addPod("https://helm.example", "tok");
  pod.start();
  await waitFor(() => pod.getSnapshot().state === "online");
  let checks = 0;
  pod.subscribe(() => { checks++; });

  const replaced = async () => {
    const before = pod.getSnapshot();
    checks = 0;
    await pod.refreshHealth();
    expect(checks).toBeGreaterThan(0);
    expect(pod.getSnapshot()).toBe(pod.getSnapshot());
    return pod.getSnapshot() !== before;
  };
  expect(await replaced()).toBe(false);
  health = { ...base, uptimeSec: 7_384 };
  expect(await replaced()).toBe(false);
  expect(pod.getUptimeMinutes()).toBe(123);
  for (const patch of [{ version: "1.0.1" }, { podId: newId("pod") }, { added: { later: 1 } }, { added: { later: 2 } }]) {
    health = { ...base, ...patch };
    expect(await replaced()).toBe(true);
    expect(pod.getSnapshot().health).toMatchObject(patch);
    expect(await replaced()).toBe(false);
  }
  failure = "Pod request timed out";
  expect(await replaced()).toBe(true);
  expect(await replaced()).toBe(false);
  failure = "The pod rejected this access token";
  expect(await replaced()).toBe(true);
  expect(pod.getSnapshot()).toMatchObject({ state: "offline", error: failure });
  failure = undefined;
  expect(await replaced()).toBe(true);
  expect(pod.getSnapshot()).toMatchObject({ state: "online", error: undefined });
});

test("native WebSocket sends empty Origin alongside Authorization across Tailscale IP, MagicDNS, Hub, and loopback", async () => {
  const { isAllowedOrigin } = await import("../../../../packages/daemon/src/auth");
  const cases = [
    { origin: "http://100.64.0.10:5259", ws: "ws://100.64.0.10:5259/ws", injectedOrigin: "http://100.64.0.10:5259", injectedAllowed: false },
    { origin: "https://mac.tailnet.ts.net", ws: "wss://mac.tailnet.ts.net/ws", injectedOrigin: "https://mac.tailnet.ts.net", injectedAllowed: false },
    { origin: "https://hub.helm.example/pods/me", ws: "wss://hub.helm.example/pods/me/ws", injectedOrigin: "https://hub.helm.example", injectedAllowed: false },
    { origin: "http://127.0.0.1:4242", ws: "ws://127.0.0.1:4242/ws", injectedOrigin: "http://127.0.0.1:4242", injectedAllowed: true },
  ];

  for (const tc of cases) {
    FakeSocket.instances = [];
    restoreFetch?.();
    const rpc = installRpc({ "system.health": () => healthFixture() });
    restoreFetch = rpc.restore;
    const pod = client();
    await pod.addPod(tc.origin, "tok-ws");
    pod.start();
    await waitFor(() => FakeSocket.instances.length > 0);
    const socket = FakeSocket.instances[0]!;
    expect(socket.url).toBe(tc.ws);
    expect(socket.options?.headers).toEqual({
      Authorization: "Bearer tok-ws",
      Origin: "",
    });
    // Verify against helmd's real isAllowedOrigin rule (without loosening it):
    expect(isAllowedOrigin(socket.options!.headers!.Origin!, { allowedOrigins: [] }, [4242])).toBe(true);
    expect(isAllowedOrigin(tc.injectedOrigin, { allowedOrigins: [] }, [4242])).toBe(tc.injectedAllowed);
    pod.stop();
  }
});
