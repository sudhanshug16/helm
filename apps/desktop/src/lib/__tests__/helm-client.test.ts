import { describe, expect, test } from "bun:test";
import { newId, nowIso, PROTOCOL_VERSION, type HelmClientFrame } from "@helm/protocol";
import { HelmClient, HelmRpcError, normalizeDaemonUrl } from "../helm-client";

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
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WebSocket replay timed out")), 3500);
      client.connect({
        event: (event) => {
          if (event.type !== "heartbeat") return;
          if (++heartbeats === 2) { clearTimeout(timer); resolve(); }
        },
        online: () => {}, offline: () => {}, reconnect: () => {},
      });
    });
    expect(frames).toEqual([{ kind: "subscribe", topics: [] }, { kind: "subscribe", topics: [], sinceSeq: 1 }]);
    expect(heartbeats).toBe(2);
  } finally {
    client.close();
    server.stop(true);
  }
});
