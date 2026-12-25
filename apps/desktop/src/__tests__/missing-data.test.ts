import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { newId, nowIso, PodBrowserTab, PROTOCOL_VERSION, type HelmStreamEvent, type Thread } from "@helm/protocol";
import type { ServerWebSocket } from "bun";
import { emptyPodConfig } from "../lib/pod-config";
import { useHelmStore } from "../store/useHelmStore";

const makeThread = (title: string): Thread => ({
  id: newId("thread"), roleId: newId("agent"), title, kind: "side_chat", status: "active",
  autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso(),
});

/** A pod whose replies to a method can fail: as an error, or by breaking the connection halfway (`drops` times). */
function flakyPod() {
  const threads = [makeThread("First chat")];
  const calls: string[] = [];
  const failing = new Set<string>();
  const drops = new Map<string, number>();
  const sockets = new Set<ServerWebSocket<unknown>>();
  let streamId = crypto.randomUUID();
  let seq = 0;
  const podId = newId("pod");
  const tab = PodBrowserTab.parse({ tabId: 1, url: "https://example.com/", title: "Example" });
  const results: Record<string, () => unknown> = {
    "system.health": () => ({ ok: true, podId, version: "test", protocolVersion: PROTOCOL_VERSION, uptimeSec: 1 }),
    "tasks.list": () => ({ items: [] }), "agents.list": () => ({ roles: [] }), "projects.list": () => ({ projects: [] }),
    "threads.list": () => ({ items: threads }), "runs.list": () => ({ items: [] }), "events.list": () => ({ items: [] }),
    "browser.tabs.list": () => ({ tabs: [tab], available: true, running: true }),
  };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request, srv) {
      const { pathname } = new URL(request.url);
      if (pathname === "/ws/events") return srv.upgrade(request) ? undefined : new Response("no", { status: 426 });
      if (pathname !== "/api/rpc") return new Response("no", { status: 404 });
      const { id, method } = await request.json() as { id: string; method: string };
      calls.push(method);
      const left = drops.get(method) ?? 0;
      if (left) {
        drops.set(method, left - 1);
        return new Response("not a reply", { headers: { "x-cut": "1" } });
      }
      const result = results[method];
      if (!result || failing.has(method)) {
        return Response.json({ id, ok: false, error: { code: "internal", message: result ? "database is locked" : `unknown method ${method}` } });
      }
      return Response.json({ id, ok: true, result: result() });
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
        ws.send(JSON.stringify({ kind: "hello", podId, protocolVersion: PROTOCOL_VERSION, serverVersion: "test", streamId }));
      },
      close(ws) { sockets.delete(ws); },
      message() {},
    },
  });
  return {
    origin: server.url.origin, threads, calls, failing, drops,
    count: (method: string) => calls.filter((call) => call === method).length,
    emit(event: HelmStreamEvent) { for (const ws of sockets) ws.send(JSON.stringify({ kind: "event", seq: ++seq, at: nowIso(), event })); },
    restartStream() { streamId = crypto.randomUUID(); seq = 0; for (const ws of sockets) ws.close(); },
    stop: () => server.stop(true),
  };
}

/** Replies marked `x-cut` break off mid-body, as when the network goes away. */
const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const response = await realFetch(input, init);
    if (!response.headers.has("x-cut")) return response;
    return new Response(new ReadableStream({ pull(controller) { controller.error(new TypeError("network error")); } }));
  }) as typeof fetch;
});
afterAll(() => { globalThis.fetch = realFetch; });

const store = () => useHelmStore.getState();
const titles = () => store().threads.map((thread) => thread.title);
async function waitFor(check: () => unknown, label: string, ms = 4500) {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await Bun.sleep(10)) if (check()) return;
  throw new Error(`Timed out waiting for ${label} (${store().mode}: ${store().issue})`);
}
let pod: ReturnType<typeof flakyPod>;
async function connect(setup: (pod: ReturnType<typeof flakyPod>) => void = () => {}) {
  pod = flakyPod();
  setup(pod);
  store().connect(pod.origin);
  await waitFor(() => store().mode === "live" && store().streamOnline, "live");
}
afterEach(() => {
  store().disconnect();
  useHelmStore.setState({ podConfig: emptyPodConfig(), podMode: "auto", notices: [], section: "board" });
  pod.stop();
});

describe("parts of a pod's data that fail to load", () => {
  test("a dropped connection is asked again at once, unseen", async () => {
    await connect((pod) => pod.drops.set("threads.list", 1));
    expect(titles()).toEqual(["First chat"]);
    expect(store()).toMatchObject({ notLoaded: [], notices: [] });
    expect(pod.count("threads.list")).toBe(2);
  });

  test("first connect: says what is missing, asks for only that again, and keeps events that arrive meanwhile", async () => {
    await connect((pod) => pod.failing.add("threads.list").add("projects.list"));
    expect([...store().notLoaded].sort()).toEqual(["projects", "threads"]);
    expect(store().notices).toHaveLength(1);
    expect(store().notices[0]).toMatch(/Could not load .*chats.* from this pod/);
    const tasksAsked = pod.count("tasks.list");
    pod.failing.clear();
    const live = makeThread("Arrived live");
    pod.emit({ type: "thread.created", thread: live });
    pod.threads.push(live);
    await waitFor(() => !store().notLoaded.length, "chats after the retry");
    expect(titles().sort()).toEqual(["Arrived live", "First chat"]);
    expect(pod.count("tasks.list")).toBe(tasksAsked);
  }, 10_000);

  test("methods an older pod lacks, and parts that may fail quietly, are not reported", async () => {
    await connect((pod) => pod.failing.add("events.list"));
    expect(store()).toMatchObject({ notLoaded: [], notices: [], events: [], connectors: [] });
  });

  test("reconnect: keeps what was loaded, says nothing, and catches up", async () => {
    await connect();
    expect(store().browserTabs).toHaveLength(1);
    pod.failing.add("threads.list").add("browser.tabs.list");
    pod.threads.push(makeThread("Made while away"));
    const asked = pod.count("threads.list");
    pod.restartStream();
    await waitFor(() => pod.count("threads.list") > asked && store().streamOnline, "refresh");
    await Bun.sleep(100);
    expect(titles()).toEqual(["First chat"]);
    expect(store().browserTabs).toHaveLength(1);
    expect(store()).toMatchObject({ notLoaded: [], notices: [] });
    pod.failing.clear();
    await waitFor(() => titles().includes("Made while away"), "chats after the retry");
  }, 10_000);

  test("a refresh that fails as a whole is tried again", async () => {
    await connect();
    pod.failing.add("tasks.list");
    pod.threads.push(makeThread("Made while away"));
    await store().refreshLive();
    expect(titles()).toEqual(["First chat"]);
    pod.failing.clear();
    await waitFor(() => titles().includes("Made while away"), "refresh after the retry");
  }, 10_000);
});
