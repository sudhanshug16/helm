import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { act } from "react";
import { newId, nowIso, parseRpcParams, PROTOCOL_VERSION, RpcMethods, RpcRequest, type PodNode, type RpcMethod } from "@helm/protocol";
import type { ServerWebSocket } from "bun";
import "../../__tests__/helpers/local-storage";
import { button, installDom, type, type TestDom } from "../../__tests__/helpers/dom";
import { waitFor } from "../../__tests__/helpers/wait";
import { useHelmStore } from "../../store/useHelmStore";
import { ConnectPodScreen } from "../../components/ConnectPodScreen";
import { emptyPodConfig, isLoopbackUrl, mergePodsIntoConfig, parsePodConfig, probePod, tokenForPod, type SharedPodConfig } from "../pod-config";

// The client closes a silent event stream after 6.5s and reconnects: leave room for that recovery.
setDefaultTimeout(15_000);

/** A small Helm pod: public `/health`, the RPCs a snapshot needs, and the event stream. */
function healthPod(name: string) {
  const podId = newId("pod");
  const sockets = new Set<ServerWebSocket<unknown>>();
  let selfUrl = "";
  const node = (): PodNode => ({
    id: podId as PodNode["id"], name, baseUrl: selfUrl, capabilities: { browsers: [], hasAndroidControl: false, hasT3: false, harnesses: [], os: "linux", arch: "x64", labels: [] },
    status: "online", lastHeartbeatAt: nowIso(), version: "test",
  });
  const handlers: Partial<Record<RpcMethod, () => unknown>> = {
    "system.health": () => ({ ok: true, podId, version: "test", protocolVersion: PROTOCOL_VERSION, uptimeSec: 1 }),
    "tasks.list": () => ({ items: [] }),
    "agents.list": () => ({ roles: [] }),
    "mesh.pods.list": () => ({ pods: [node()], computers: [] }),
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, srv) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/health") {
        return Response.json({ ok: true, service: "helmd", podId, version: "test", protocolVersion: PROTOCOL_VERSION });
      }
      if (request.method === "GET" && url.pathname === "/ws/events") {
        if (srv.upgrade(request)) return;
        return new Response("Expected WebSocket upgrade", { status: 426 });
      }
      const body = await request.json() as { id: string; method: string };
      const parsed = RpcRequest.safeParse(body);
      if (!parsed.success) return Response.json({ id: body.id, ok: false, error: { code: "not_found", message: `unknown method ${body.method}` } });
      const { id, method, params } = parsed.data;
      const handler = handlers[method as RpcMethod];
      if (!handler) return Response.json({ id, ok: false, error: { code: "not_found", message: `No mock for ${method}` } });
      parseRpcParams(method as RpcMethod, params);
      return Response.json({ id, ok: true, result: RpcMethods[method as RpcMethod].output.parse(handler()) });
    },
    websocket: {
      open(ws) { sockets.add(ws); ws.send(JSON.stringify({ kind: "hello", podId, protocolVersion: PROTOCOL_VERSION, serverVersion: "test" })); },
      close(ws) { sockets.delete(ws); },
      message() {},
    },
  });
  selfUrl = server.url.origin;
  return { origin: server.url.origin, podId, stop() { server.stop(true); } };
}

afterEach(() => {
  useHelmStore.getState().stop();
  useHelmStore.setState(useHelmStore.getInitialState(), true);
  localStorage.removeItem("helm.pods");
});

describe("pod config", () => {
  test("probes /health for RTT, podId and version; failures and non-Helm answers are unhealthy", async () => {
    const ok = await probePod("http://pod.test", async (url) => {
      expect(url).toBe("http://pod.test/health");
      return Response.json({ ok: true, podId: "pod_x", version: "1.2.3" });
    });
    expect(ok).toMatchObject({ ok: true, podId: "pod_x", version: "1.2.3" });
    expect(ok.latencyMs).toBeGreaterThanOrEqual(0);
    expect((await probePod("http://pod.test", async () => new Response("<html>", { status: 200 }))).ok).toBe(false);
    expect((await probePod("http://pod.test", async () => { throw new TypeError("refused"); })).ok).toBe(false);
    const slow = await probePod("http://pod.test", (_url, init) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    }), 30);
    expect(slow).toMatchObject({ ok: false, error: "Timed out" });
  });

  test("tokens: none on loopback, else the pod's own token, else the shared mesh token", () => {
    const config: SharedPodConfig = { ...emptyPodConfig(), meshToken: "mesh-1", pods: [
      { name: "custom", baseUrl: "https://pod.example", token: "own" },
      { name: "jalebi", podId: "pod_j", baseUrl: "http://100.75.158.99:4242" },
    ] };
    expect(tokenForPod(config, "http://127.0.0.1:4242")).toBeUndefined();
    expect(tokenForPod(config, "https://pod.example")).toBe("own");
    expect(tokenForPod(config, "http://100.75.158.99:4242")).toBe("mesh-1");
    expect(isLoopbackUrl("http://localhost:4242")).toBe(true);
    expect(isLoopbackUrl("http://100.75.158.99:4242")).toBe(false);
  });

  test("config parsing and merging", () => {
    const parsed = parsePodConfig({ meshToken: "m", pods: [
      { name: "jalebi", baseUrl: "100.75.158.99:4242/", podId: "pod_j", token: "own" }, { baseUrl: "not a url::" }, null,
    ] });
    expect(parsed).toEqual({ version: 1, meshToken: "m", pods: [{ name: "jalebi", baseUrl: "http://100.75.158.99:4242", podId: "pod_j", token: "own" }] });
    const merged = mergePodsIntoConfig(parsed, [{ podId: "pod_j", name: "jalebi-2", baseUrl: "http://100.75.158.99:4242" },
      { podId: "pod_m", name: "mba", baseUrl: "http://100.123.160.13:4242" }]);
    expect(merged.pods.map((pod) => [pod.name, pod.token])).toEqual([["jalebi-2", "own"], ["mba", undefined]]);
  });
});

describe("store: one pod per page", () => {
  test("the connected pod is remembered in the shared config", async () => {
    const pod = healthPod("mba");
    try {
      useHelmStore.getState().connect(pod.origin);
      const live = await waitFor(() => useHelmStore.getState().mode === "live" && useHelmStore.getState(), "live");
      expect(live.origin).toBe(pod.origin);
      expect(live.connectedPodId).toBe(pod.podId);
      expect(live.podConfig.pods.find((item) => item.baseUrl === pod.origin)).toMatchObject({ podId: pod.podId, name: "mba", isLocal: true });
    } finally {
      pod.stop();
    }
  });

  test("a page whose pod stops waits for it, and never moves to another pod it knows", async () => {
    const other = healthPod("jalebi");
    const dead = "http://127.0.0.1:9";
    try {
      useHelmStore.setState({ podConfig: { ...emptyPodConfig(), pods: [{ name: "dead", baseUrl: dead }, { name: "jalebi", baseUrl: other.origin }] } });
      useHelmStore.getState().connect(dead);
      const offline = await waitFor(() => useHelmStore.getState().mode === "offline" && useHelmStore.getState(), "offline");
      expect(offline.nextRetryAt).toBeGreaterThan(Date.now());
      await Bun.sleep(150);
      expect(useHelmStore.getState()).toMatchObject({ origin: dead, mode: "offline" });
    } finally {
      other.stop();
    }
  });

  test("connecting to a non-loopback pod presents the shared mesh token automatically", () => {
    useHelmStore.setState({ podConfig: { ...emptyPodConfig(), meshToken: "mesh-1", pods: [{ name: "jalebi", baseUrl: "http://100.64.0.250:4242" }] } });
    useHelmStore.getState().connect("http://100.64.0.250:4242");
    expect(useHelmStore.getState().hasToken).toBe(true);
    useHelmStore.getState().connect("http://127.0.0.1:9");
    expect(useHelmStore.getState().hasToken).toBe(false);
    useHelmStore.getState().stop();
  });
});

describe("ConnectPodScreen", () => {
  let dom: TestDom;
  beforeAll(async () => { dom = await installDom(); });
  afterEach(() => dom.cleanup());
  afterAll(() => dom.restore());

  test("a pod that doesn't answer: its address, Retry, and how to start one, but no other pod to choose", async () => {
    let retries = 0;
    useHelmStore.setState({ origin: "http://127.0.0.1:9", mode: "offline", retryNow: () => { retries++; },
      podConfig: { ...emptyPodConfig(), pods: [{ name: "jalebi", baseUrl: "http://100.75.158.99:4242" }] } });
    const { container } = await dom.mount(<ConnectPodScreen />);
    expect(container.textContent).toContain("Helm isn’t running on this computer");
    expect(container.textContent).toContain("Open the Helm app");
    expect(container.textContent).not.toContain("jalebi");
    expect(container.querySelector("input")).toBeNull();
    button(container, "Try now").click();
    expect(retries).toBe(1);
    const detailsToggle = container.querySelector("[data-connect-details-toggle]") as HTMLElement | null;
    expect(detailsToggle).not.toBeNull();
    await act(async () => { detailsToggle!.click(); });
    expect(container.textContent).toContain("127.0.0.1:9");
  });

  test("a pod that wants a token: the page signs in to the same pod with it", async () => {
    const connected: unknown[] = [];
    useHelmStore.setState({ origin: "http://100.75.158.99:4242", mode: "offline", issueCode: "unauthorized", issue: "This pod requires a pairing token.",
      connect: (...args) => { connected.push(args); } });
    const { container } = await dom.mount(<ConnectPodScreen />);
    expect(container.textContent).toContain("Sign in to this computer");
    expect(container.textContent).toContain("This computer requires a pairing code.");
    expect(container.textContent).not.toContain("Try now");
    const input = container.querySelector("input")!;
    expect(input.type).toBe("password");
    await type(input, "pair-123");
    await act(async () => { input.form!.requestSubmit(); });
    expect(connected).toEqual([["http://100.75.158.99:4242", "pair-123"]]);
  });

  test("a page connects to the helmd it came from, whatever pods it knows", async () => {
    const connected: unknown[] = [];
    (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL("http://pod.example:4242/app/?popout=section:board&bare=1");
    localStorage.setItem("helm.pods", JSON.stringify({ version: 1, pods: [{ name: "jalebi", baseUrl: "http://100.75.158.99:4242" }] }));
    useHelmStore.setState({ connect: (...args) => { connected.push(args); } });
    await useHelmStore.getState().start();
    expect(connected).toEqual([["http://pod.example:4242"]]);
    expect(useHelmStore.getState().podConfig.pods.map((pod) => pod.name)).toEqual(["jalebi"]);
  });
});
