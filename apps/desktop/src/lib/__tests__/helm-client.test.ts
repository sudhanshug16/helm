import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { encodeMeshJoinCode, newId, nowIso, parseMeshJoinCode, PROTOCOL_VERSION, type HelmClientFrame } from "@helm/protocol";
import {
  DEFAULT_DAEMON, HelmClient, HelmRpcError, normalizeDaemonUrl, PodUnreachableError, readPodBookmarks,
} from "../helm-client";

describe("daemon RPC", () => {
  test("posts the canonical envelope with protocol defaults and validates the result", async () => {
    const client = new HelmClient("http://127.0.0.1:4242", async (input, init) => {
      expect(input).toBe("http://127.0.0.1:4242/api/rpc");
      expect(init?.method).toBe("POST");
      const { id, method, params } = JSON.parse(String(init?.body));
      expect(method).toBe("tasks.list");
      expect(params).toEqual({ status: ["working"], limit: 50 });
      return Response.json({ id, ok: true, result: { items: [], nextCursor: "second" } });
    });
    expect(await client.call("tasks.list", { status: ["working"] })).toEqual({ items: [], nextCursor: "second" });
  });

  test("surfaces typed daemon errors and rejects mismatched responses", async () => {
    const client = new HelmClient("https://pod.example", async (_url, init) => {
      const { id } = JSON.parse(String(init?.body));
      return Response.json({ id, ok: false, error: { code: "conflict", message: "Task changed" } }, { status: 409 });
    });
    const rejected = client.call("tasks.list", {});
    await expect(rejected).rejects.toBeInstanceOf(HelmRpcError);
    await expect(rejected).rejects.toMatchObject({ code: "conflict", message: "Task changed" });

    const wrongId = new HelmClient("https://pod.example", async () =>
      Response.json({ id: "other", ok: true, result: { items: [] } }));
    await expect(wrongId.call("tasks.list", {})).rejects.toThrow("Invalid daemon response");

    const wrongResult = new HelmClient("https://pod.example", async (_url, init) => {
      const { id } = JSON.parse(String(init?.body));
      return Response.json({ id, ok: true, result: { items: [{ status: "in_review" }] } });
    });
    await expect(wrongResult.call("tasks.list", {})).rejects.toThrow();
  });

  test("slow methods get a long timeout, the rest keep the short one", async () => {
    const original = globalThis.setTimeout;
    const delays: unknown[] = [];
    globalThis.setTimeout = ((fn: () => void, ms?: number) => { delays.push(ms); return original(fn, ms); }) as typeof setTimeout;
    try {
      const client = new HelmClient("http://127.0.0.1:4242", async (_url, init) => {
        const { id } = JSON.parse(String(init?.body));
        return Response.json({ id, ok: false, error: { code: "bad_request", message: "stop here" } });
      });
      const delayOf = async (run: Promise<unknown>) => { await run.catch(() => {}); return delays.splice(0)[0]; };
      const id = `clp_${"0".repeat(26)}`;
      expect(await delayOf(client.callSystem("dictation.transcribe", { audioBase64: "AAAA", mimeType: "audio/webm" }))).toBe(300_000);
      expect(await delayOf(client.callSystem("dictation.retry", { id }))).toBe(300_000);
      expect(await delayOf(client.callSystem("clips.transcribe", { id }))).toBe(300_000);
      expect(await delayOf(client.callSystem("clips.summarize", { id }))).toBe(300_000);
      expect(await delayOf(client.callSystem("debug.publishChat", { ref: "chat" }))).toBe(300_000);
      // The pod gives the Hub upload ten minutes.
      expect(await delayOf(client.callSystem("clips.publishToHub", { id }))).toBeGreaterThan(600_000);
      expect(await delayOf(client.callSystem("clips.list", {}))).toBe(6500);
      expect(await delayOf(client.call("tasks.list", {}))).toBe(6500);
    } finally {
      globalThis.setTimeout = original;
    }
  });

  test("maps auth failures and unreachable pods to actionable errors", async () => {
    const locked = new HelmClient("http://100.92.18.7:4242", async () => Response.json({ error: "unauthorized" }, { status: 401 }));
    await expect(locked.call("system.health", {})).rejects.toMatchObject({ code: "unauthorized", message: "This pod requires a pairing token." });
    const rejected = new HelmClient("http://100.92.18.7:4242", async () => Response.json({ error: "unauthorized" }, { status: 401 }), "wrong");
    await expect(rejected.call("system.health", {})).rejects.toMatchObject({ code: "unauthorized", message: "The pairing token was rejected by this pod." });
    const down = new HelmClient("http://127.0.0.1:4242", async () => { throw new TypeError("fetch failed"); });
    await expect(down.call("system.health", {})).rejects.toThrow("No Helm pod is answering at http://127.0.0.1:4242.");
    const html = new HelmClient("http://127.0.0.1:4242", async () => new Response("<html>", { status: 502 }));
    await expect(html.call("system.health", {})).rejects.toThrow("HTTP 502");
  });

  test("accepts local or Tailscale HTTP(S) origins", () => {
    expect(normalizeDaemonUrl("100.92.18.7:4242")).toBe("http://100.92.18.7:4242");
    expect(normalizeDaemonUrl("100.92.18.7")).toBe("http://100.92.18.7:4242");
    expect(normalizeDaemonUrl("fd7a:115c:a1e0::1")).toBe("http://[fd7a:115c:a1e0::1]:4242");
    expect(normalizeDaemonUrl("localhost:80")).toBe("http://localhost");
    expect(normalizeDaemonUrl("https://host.example/")).toBe("https://host.example");
    expect(normalizeDaemonUrl("http://[::1]:4242")).toBe("http://[::1]:4242");
    expect(() => normalizeDaemonUrl("http://name:secret@host.example")).toThrow();
    expect(() => normalizeDaemonUrl("https://host.example/api/rpc")).toThrow();
    expect(() => normalizeDaemonUrl("file:///tmp/pod")).toThrow();
  });
});

describe("replies over a slow link", () => {
  const original = globalThis.setTimeout;
  // Every limit in the client runs 50 times faster: 6.5 s is 130 ms, the two-minute cap 2.4 s.
  beforeEach(() => { globalThis.setTimeout = ((fn: () => void, ms = 0) => original(fn, ms >= 6500 ? ms / 50 : ms)) as typeof setTimeout; });
  afterEach(() => { globalThis.setTimeout = original; });

  type Ending = "end" | "stall" | "break";
  /** Send `pieces` of a reply 50 ms apart, then end, go silent or break the connection. */
  const client = (pieces: number, ending: Ending = "end") => new HelmClient("http://100.64.0.7:4242", async (_url, init) => {
    const { id } = JSON.parse(String(init.body));
    const bytes = new TextEncoder().encode(JSON.stringify({ id, ok: true, result: { items: [], nextCursor: "é→".repeat(200) } }));
    const size = Math.ceil(bytes.length / pieces);
    return new Response(new ReadableStream({
      async start(controller) {
        init.signal!.addEventListener("abort", () => { try { controller.error(init.signal!.reason); } catch { /* already over */ } });
        const sent = ending === "end" ? pieces : 2;
        for (let i = 0; i < sent && !init.signal!.aborted; i++) {
          controller.enqueue(bytes.slice(i * size, (i + 1) * size));
          await new Promise((resolve) => original(resolve, 50));
        }
        if (init.signal!.aborted) return;
        if (ending === "end") controller.close();
        if (ending === "break") controller.error(new TypeError("network error"));
      },
    }));
  });
  const elapsed = async (run: Promise<unknown>) => { const from = performance.now(); await run.catch(() => {}); return performance.now() - from; };

  test("a reply that keeps arriving may take longer than the silence limit, and split characters survive", async () => {
    const from = performance.now();
    expect(await client(12).call("tasks.list", {})).toEqual({ items: [], nextCursor: "é→".repeat(200) });
    expect(performance.now() - from).toBeGreaterThan(400);
  });

  test("a reply that stops arriving times out, and one that never stops hits the cap", async () => {
    await expect(client(12, "stall").call("tasks.list", {})).rejects.toThrow("Daemon request timed out.");
    const endless = client(400).call("tasks.list", {});
    const took = elapsed(endless);
    await expect(endless).rejects.toThrow("Daemon request timed out.");
    expect(await took).toBeGreaterThan(2000);
  });

  test("a pod that accepts the request and never answers is noticed after the silence limit", async () => {
    const hung = new HelmClient("http://100.64.0.7:4242", (_url, init) =>
      new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason))));
    const run = hung.call("system.health", {});
    const took = elapsed(run);
    await expect(run).rejects.toThrow("Daemon request timed out.");
    expect(await took).toBeLessThan(1000);
  });

  test("a connection that breaks mid-reply, and a caller that stops waiting, both end the request", async () => {
    await expect(client(12, "break").call("tasks.list", {})).rejects.toBeInstanceOf(PodUnreachableError);
    const caller = new AbortController();
    const run = client(12).call("tasks.list", {}, caller.signal);
    original(() => caller.abort(new Error("caller stopped")), 75);
    await expect(run).rejects.toThrow("caller stopped");
  });
});

test("subscribes after hello, drops duplicate events, and resumes on reconnect", async () => {
  const frames: HelmClientFrame[] = [];
  const podId = newId("pod");
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      expect(new URL(request.url).pathname).toBe("/ws/events");
      if (server.upgrade(request)) return;
      return new Response("Upgrade required", { status: 426 });
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ kind: "hello", serverVersion: "0.1.0", protocolVersion: PROTOCOL_VERSION, podId }));
      },
      message(ws, value) {
        const frame: HelmClientFrame = JSON.parse(String(value));
        frames.push(frame);
        const emit = (seq: number) => ws.send(JSON.stringify({ kind: "event", seq, at: nowIso(), event: { type: "heartbeat" } }));
        emit(1);
        if (frames.length === 1) {
          emit(1);
          ws.close();
        } else {
          emit(2);
        }
      },
    },
  });
  const client = new HelmClient(server.url.origin);
  let heartbeats = 0;
  let reconnects = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WebSocket replay timed out")), 3500);
      client.connect({
        event: (event) => {
          if (event.type !== "heartbeat") return;
          if (++heartbeats === 2) { clearTimeout(timer); resolve(); }
        },
        online: () => {}, offline: () => {}, reconnect: () => { reconnects++; },
      });
    });
    expect(frames).toEqual([{ kind: "subscribe", topics: [] }, { kind: "subscribe", topics: [], sinceSeq: 1 }]);
    // The store refetches on this: a replay has no live-only events and may start after ones the pod no longer holds.
    expect(reconnects).toBe(1);
    expect(heartbeats).toBe(2);
  } finally {
    client.close();
    server.stop(true);
  }
});

describe("mesh pairing RPC", () => {
  const podId = newId("pod");
  const peerId = newId("pod");
  const peerPod = {
    id: peerId, name: "jalebi", baseUrl: "http://100.75.158.99:4242", tailscaleIp: "100.75.158.99", status: "online", isAnchor: true,
    lastHeartbeatAt: nowIso(), version: "0.1.0", capabilities: { browsers: ["chrome_extension"], os: "linux", arch: "x64" },
  };
  const joinCode = encodeMeshJoinCode({ url: "http://100.75.158.99:4242", meshToken: "mesh-secret-123456", podName: "jalebi" });

  test("join codes are one line and round-trip", () => {
    expect(joinCode.startsWith("helm-mesh:")).toBe(true);
    expect(joinCode).not.toMatch(/[\s+/=]/);
    expect(parseMeshJoinCode(`  ${joinCode.slice(0, 20)}\n${joinCode.slice(20)}  `)).toEqual({ url: "http://100.75.158.99:4242", meshToken: "mesh-secret-123456", podName: "jalebi" });
    expect(() => parseMeshJoinCode("http://100.75.158.99:4242")).toThrow("helm-mesh:");
    expect(() => parseMeshJoinCode("helm-mesh:not-json")).toThrow("damaged");
  });

  test("mesh.join_info, mesh.add_peer and mesh.remove_peer use the daemon envelope and validate results", async () => {
    const seen: { method: string; params: unknown }[] = [];
    const client = new HelmClient("http://127.0.0.1:4242", async (_url, init) => {
      const { id, method, params } = JSON.parse(String(init?.body));
      seen.push({ method, params });
      const result = method === "mesh.join_info"
        ? { podId, podName: "mac", advertiseUrl: "http://100.64.0.2:4242", reachable: true, meshToken: "mesh-secret-123456", joinCode, peers: [] }
        : method === "mesh.add_peer"
          ? { ok: true, peerUrl: peerPod.baseUrl, podId: peerId, podName: "jalebi", meshTokenChanged: true, syncedOps: { pulled: 42, pushed: 7 }, pods: [peerPod] }
          : { ok: true, removed: [peerPod.baseUrl], peers: [], pods: [] };
      return Response.json({ id, ok: true, result });
    });

    const info = await client.callSystem("mesh.join_info", {});
    expect(info.joinCode).toBe(joinCode);
    const added = await client.callSystem("mesh.add_peer", { joinCode });
    expect(added).toMatchObject({ ok: true, podName: "jalebi", syncedOps: { pulled: 42, pushed: 7 } });
    expect(added.pods[0]?.isAnchor).toBe(true);
    await client.callSystem("mesh.add_peer", { url: "http://100.75.158.99:4242", meshToken: "mesh-secret-123456" });
    const removed = await client.callSystem("mesh.remove_peer", { podId: peerId });
    expect(removed.removed).toEqual([peerPod.baseUrl]);
    expect(seen.map((item) => item.method)).toEqual(["mesh.join_info", "mesh.add_peer", "mesh.add_peer", "mesh.remove_peer"]);
    expect(seen[1]?.params).toEqual({ joinCode });

    // Input validation happens before the request leaves the app.
    await expect(client.callSystem("mesh.add_peer", {})).rejects.toThrow("join code or a pod URL");
    await expect(client.callSystem("mesh.remove_peer", {})).rejects.toThrow("url or podId");
    expect(seen).toHaveLength(4);
  });

  test("surfaces a crisp pairing error from the daemon", async () => {
    const client = new HelmClient("http://127.0.0.1:4242", async (_url, init) => {
      const { id } = JSON.parse(String(init?.body));
      return Response.json({ id, ok: false, error: { code: "forbidden", message: "http://100.75.158.99:4242 rejected this pod's mesh token." } });
    });
    await expect(client.callSystem("mesh.add_peer", { url: "http://100.75.158.99:4242" })).rejects.toMatchObject({
      code: "forbidden", message: expect.stringContaining("rejected this pod's mesh token"),
    });
  });
});

describe("pod bookmarks", () => {
  test("keep the local pod first, dedupe, and never drop it", () => {
    const store = new Map<string, string>();
    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
    });
    try {
      expect(readPodBookmarks()).toEqual([{ origin: DEFAULT_DAEMON, name: "Local pod" }]);
      store.set("helm.daemon.bookmarks", JSON.stringify([{ origin: "100.75.158.99", name: "jalebi" }, { origin: "http://100.75.158.99:4242/" }]));
      expect(readPodBookmarks()).toEqual([{ origin: DEFAULT_DAEMON, name: "Local pod" }, { origin: "http://100.75.158.99:4242", name: "jalebi" }]);
      store.set("helm.daemon.bookmarks", "{corrupt");
      expect(readPodBookmarks()).toEqual([{ origin: DEFAULT_DAEMON, name: "Local pod" }]);
    } finally {
      if (originalDescriptor) Object.defineProperty(globalThis, "localStorage", originalDescriptor);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  });
});
