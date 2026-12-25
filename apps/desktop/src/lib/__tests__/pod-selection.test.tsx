import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { encodeMeshJoinCode, newId, nowIso, parseRpcParams, PROTOCOL_VERSION, RpcMethods, RpcRequest, type PodNode, type RpcMethod } from "@helm/protocol";
import type { ServerWebSocket } from "bun";
import { useHelmStore } from "../../store/useHelmStore";
import { ConnectPodScreen, pairedPodChoices, PairedPodsList } from "../../components/ConnectPodScreen";
import { DEFAULT_DAEMON } from "../helm-client";
import {
  candidateUrls, dedupeProbes, probeUntilFastest, emptyPodConfig, isLoopbackUrl, mergePodsIntoConfig, parsePodConfig, parsePodTarget, podChoices, probePod, probePods,
  removePodFromConfig, selectFastest, tokenForPod, type PodProbe, type SharedPodConfig,
} from "../pod-config";
import { episodeKindLabel, episodePreview, episodeTitle, sizeLabel } from "../presentation";

// The client closes a silent event stream after 6.5s and reconnects: leave room for that recovery.
setDefaultTimeout(15_000);

const memory = new Map<string, string>();
if (!globalThis.localStorage) {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => void memory.set(key, value),
      removeItem: (key: string) => void memory.delete(key),
      clear: () => memory.clear(),
      key: () => null,
      get length() { return memory.size; },
    } as Storage,
  });
}

/** A small Helm pod: public `/health` (with optional delay), the RPCs a snapshot needs, and the event stream. */
function healthPod({ name, healthDelayMs = 0, podId = newId("pod") }: { name: string; healthDelayMs?: number; podId?: string }) {
  const sockets = new Set<ServerWebSocket<unknown>>();
  let selfUrl = "";
  const node = (): PodNode => ({
    id: podId as PodNode["id"], name, baseUrl: selfUrl, capabilities: { browsers: [], hasAndroidControl: false, hasT3: false, os: "linux", arch: "x64", labels: [] },
    status: "online", isAnchor: false, lastHeartbeatAt: nowIso(), version: "test",
  });
  const handlers: Partial<Record<RpcMethod, () => unknown>> = {
    "system.health": () => ({ ok: true, podId, version: "test", protocolVersion: PROTOCOL_VERSION, uptimeSec: 1 }),
    "tasks.list": () => ({ items: [] }),
    "agents.list": () => ({ roles: [] }),
    "mesh.pods.list": () => ({ pods: [node()] }),
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, srv) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/health") {
        if (healthDelayMs) await Bun.sleep(healthDelayMs);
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
  return { origin: server.url.origin, podId, name, stop() { server.stop(true); } };
}

async function waitFor<T>(read: () => T | undefined | false, label: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

// Never let a real helmd on this machine's 127.0.0.1:4242 answer the tests' probes.
const realFetch = globalThis.fetch;
beforeEach(() => {
  globalThis.fetch = Object.assign((input: RequestInfo | URL, init?: RequestInit) => String(input).startsWith(DEFAULT_DAEMON)
    ? Promise.reject(new TypeError("connection refused")) : realFetch(input, init), realFetch);
});
afterEach(() => {
  useHelmStore.getState().disconnect();
  useHelmStore.setState({ podConfig: emptyPodConfig(), podMode: "auto", podProbes: {}, podLatencies: {}, notices: [] });
  globalThis.fetch = realFetch;
  localStorage.removeItem("helm.pods");
});

const probe = (baseUrl: string, podId: string, latencyMs: number, ok = true): PodProbe => ({ baseUrl, podId, latencyMs, ok });

describe("fastest-pod selection", () => {
  test("picks the lowest-latency healthy pod and ignores unreachable ones", () => {
    const best = selectFastest([
      probe("http://127.0.0.1:4242", "pod_local", 0, false),
      probe("http://100.75.158.99:4242", "pod_jalebi", 14),
      probe("http://100.64.0.9:4242", "pod_other", 40),
    ]);
    expect(best?.baseUrl).toBe("http://100.75.158.99:4242");
    expect(selectFastest([probe("http://127.0.0.1:4242", "pod_local", 1, false)])).toBeUndefined();
  });

  test("deduplicates by podId, preferring loopback for the same machine", () => {
    const probes = [
      probe("http://100.123.160.13:4242", "pod_mba", 1),
      probe("http://127.0.0.1:4242", "pod_mba", 2),
      probe("http://100.75.158.99:4242", "pod_jalebi", 14),
    ];
    expect(dedupeProbes(probes).map((item) => item.baseUrl).sort()).toEqual(["http://100.75.158.99:4242", "http://127.0.0.1:4242"]);
    expect(selectFastest(probes)?.baseUrl).toBe("http://127.0.0.1:4242");
  });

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
    expect((await probePods(["http://a.test", "http://a.test"], async () => Response.json({ ok: true, podId: "p" }))).length).toBe(1);
  });

  test("does not wait out unreachable pods once one answers, but lets a faster pod win the grace window", async () => {
    const answer = (podId: string, delay: number) => async (_url: string, init: RequestInit) => {
      await Bun.sleep(delay);
      if (init.signal?.aborted) throw new Error("aborted");
      return Response.json({ ok: true, podId });
    };
    const hang = (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
    const routes: Record<string, (url: string, init: RequestInit) => Promise<Response>> = {
      "http://local.test/health": answer("pod_local", 5),
      "http://faster.test/health": answer("pod_fast", 1),
      "http://down.test/health": hang,
    };
    const late: PodProbe[] = [];
    const started = performance.now();
    const probes = await probeUntilFastest(["http://local.test", "http://faster.test", "http://down.test"], {
      request: (url, init) => routes[url]!(url, init), timeoutMs: 2000, graceMs: () => 60, onProbe: (item) => late.push(item),
    });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(probes.filter((item) => item.ok).map((item) => item.podId).sort()).toEqual(["pod_fast", "pod_local"]);
    expect(selectFastest(probes)?.podId).toBeDefined();
    expect(await probeUntilFastest([])).toEqual([]);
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

  test("config parsing, merging and candidates", () => {
    const parsed = parsePodConfig({ mode: "pinned", pinnedUrl: "100.75.158.99", meshToken: "m", pods: [
      { name: "jalebi", baseUrl: "100.75.158.99:4242/", podId: "pod_j" }, { baseUrl: "not a url::" }, null,
    ] });
    expect(parsed).toEqual({ version: 1, mode: "pinned", pinnedUrl: "http://100.75.158.99:4242", meshToken: "m",
      pods: [{ name: "jalebi", baseUrl: "http://100.75.158.99:4242", podId: "pod_j" }] });
    expect(candidateUrls(parsed)).toEqual([DEFAULT_DAEMON, "http://100.75.158.99:4242"]);
    const merged = mergePodsIntoConfig(parsed, [{ podId: "pod_j", name: "jalebi-2", baseUrl: "http://100.75.158.99:4242" },
      { podId: "pod_m", name: "mba", baseUrl: "http://100.123.160.13:4242" }]);
    expect(merged.pods.map((pod) => pod.name)).toEqual(["jalebi-2", "mba"]);
    const removed = removePodFromConfig(merged, "http://100.75.158.99:4242");
    expect(removed.mode).toBe("auto");
    expect(removed.pods.map((pod) => pod.podId)).toEqual(["pod_m"]);
  });

  test("the pod list shows each machine once, by podId, with the active URL and best latency", () => {
    const config: SharedPodConfig = { ...emptyPodConfig(), meshToken: "m", pods: [
      { podId: "pod_mba", name: "sudhanshu-mba.local", baseUrl: "http://100.123.160.13:4242", isLocal: true },
      { podId: "pod_j", name: "jalebi", baseUrl: "http://100.75.158.99:4242" },
    ] };
    const choices = podChoices({
      config, origin: "http://127.0.0.1:4242", connectedPodId: "pod_mba", includeLocal: true,
      meshPods: [{ id: "pod_mba", name: "sudhanshu-mba.local", baseUrl: "http://100.123.160.13:4242" }, { id: "pod_j", name: "jalebi", baseUrl: "http://100.75.158.99:4242" }],
      probes: { "http://127.0.0.1:4242": probe("http://127.0.0.1:4242", "pod_mba", 1), "http://100.75.158.99:4242": probe("http://100.75.158.99:4242", "pod_j", 14) },
    });
    expect(choices.map((item) => [item.name, item.baseUrl, item.latencyMs])).toEqual([
      ["sudhanshu-mba.local", "http://127.0.0.1:4242", 1],
      ["jalebi", "http://100.75.158.99:4242", 14],
    ]);
  });
});

describe("store: auto selection and failover", () => {
  test("probeAndSelectFastestPod connects to the fastest healthy pod with its podId", async () => {
    const slow = healthPod({ name: "slow", healthDelayMs: 250 });
    const fast = healthPod({ name: "fast" });
    try {
      useHelmStore.setState({ podConfig: { ...emptyPodConfig(), pods: [{ name: "slow", baseUrl: slow.origin }, { name: "fast", baseUrl: fast.origin }] } });
      const best = await useHelmStore.getState().probeAndSelectFastestPod();
      expect(best?.baseUrl).toBe(fast.origin);
      const live = await waitFor(() => useHelmStore.getState().mode === "live" && useHelmStore.getState(), "live");
      expect(live.origin).toBe(fast.origin);
      expect(live.connectedPodId).toBe(fast.podId);
      // The slow pod did not hold up the choice; its RTT is still recorded once it answers.
      expect(await waitFor(() => useHelmStore.getState().podLatencies[slow.origin], "slow pod latency")).toBeGreaterThanOrEqual(200);
      // The connected pod's mesh view is remembered in the shared config.
      expect(live.podConfig.pods.find((pod) => pod.baseUrl === fast.origin)).toMatchObject({ podId: fast.podId, isLocal: true });
    } finally {
      slow.stop();
      fast.stop();
    }
  });

  test("when the connected local pod stops, auto mode fails over to another paired pod with a notice", async () => {
    const local = healthPod({ name: "mba" });
    const jalebi = healthPod({ name: "jalebi" });
    try {
      useHelmStore.setState({ podMode: "auto", podConfig: { ...emptyPodConfig(), pods: [
        { name: "mba", baseUrl: local.origin, isLocal: true }, { name: "jalebi", baseUrl: jalebi.origin },
      ] } });
      useHelmStore.getState().connect(local.origin);
      await waitFor(() => useHelmStore.getState().mode === "live" && useHelmStore.getState().streamOnline, "live on local");
      local.stop();
      const moved = await waitFor(() => {
        const state = useHelmStore.getState();
        return state.mode === "live" && state.origin === jalebi.origin && state;
      }, "failover to jalebi");
      expect(moved.connectedPodId).toBe(jalebi.podId);
      await waitFor(() => useHelmStore.getState().notices.some((notice) => /^Connected to jalebi · (<1|\d+)ms$/.test(notice)), "failover notice");
    } finally {
      local.stop();
      jalebi.stop();
    }
  });

  test("an unreachable pod at connect time hands over to a healthy pod in auto mode, but not when pinned", async () => {
    const jalebi = healthPod({ name: "jalebi" });
    const dead = "http://127.0.0.1:9";
    try {
      useHelmStore.setState({ podMode: "pinned", podConfig: { ...emptyPodConfig(), mode: "pinned", pods: [{ name: "dead", baseUrl: dead }, { name: "jalebi", baseUrl: jalebi.origin }] } });
      useHelmStore.getState().connect(dead);
      await waitFor(() => useHelmStore.getState().mode === "offline", "offline while pinned");
      await Bun.sleep(150);
      expect(useHelmStore.getState().origin).toBe(dead);

      useHelmStore.setState({ podMode: "auto" });
      useHelmStore.getState().connect(dead);
      await waitFor(() => useHelmStore.getState().mode === "live" && useHelmStore.getState().origin === jalebi.origin, "auto failover");
    } finally {
      jalebi.stop();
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

  test("pinPod pins the chosen pod and setPodMode(auto) clears the pin", async () => {
    const pod = healthPod({ name: "jalebi" });
    try {
      useHelmStore.getState().pinPod(pod.origin, undefined, "jalebi");
      expect(useHelmStore.getState().podConfig).toMatchObject({ mode: "pinned", pinnedUrl: pod.origin });
      await waitFor(() => useHelmStore.getState().mode === "live", "live on pinned pod");
      useHelmStore.getState().setPodMode("auto");
      expect(useHelmStore.getState().podConfig.mode).toBe("auto");
      expect(useHelmStore.getState().podConfig.pinnedUrl).toBeUndefined();
    } finally {
      pod.stop();
    }
  });
});

describe("ConnectPodScreen paired pods", () => {
  const config: SharedPodConfig = { ...emptyPodConfig(), meshToken: "m", pods: [
    { podId: "pod_mba", name: "sudhanshu-mba", baseUrl: DEFAULT_DAEMON, isLocal: true },
    { podId: "pod_j", name: "jalebi", baseUrl: "http://100.75.158.99:4242" },
  ] };
  const probes = { "http://100.75.158.99:4242": probe("http://100.75.158.99:4242", "pod_j", 14), [DEFAULT_DAEMON]: probe(DEFAULT_DAEMON, "pod_mba", 0, false) };

  test("lists every saved pod with reachability, latency and one-click connect", () => {
    const html = renderToStaticMarkup(<PairedPodsList pods={pairedPodChoices(config, probes)} origin={DEFAULT_DAEMON} connecting={false}
      checking={false} findingPod={false} connect={() => {}} findFastest={() => {}} />);
    expect(html).toContain("Paired pods");
    expect(html).toContain("jalebi");
    expect(html).toContain("100.75.158.99:4242");
    expect(html).toContain("14ms");
    expect(html).toContain("Unreachable");
    expect(html).toContain('aria-label="Connect to jalebi"');
    expect(html).toContain('aria-label="Connect to sudhanshu-mba"');
    expect(html).toContain("Find fastest pod");
  });

  test("a pod the screen has not probed yet shows a pending state; no saved pods means no card", () => {
    const html = renderToStaticMarkup(<PairedPodsList pods={pairedPodChoices(config, {})} origin={DEFAULT_DAEMON} connecting={false}
      checking={false} findingPod={false} connect={() => {}} findFastest={() => {}} />);
    expect(html).toContain("Not checked");
    expect(pairedPodChoices(emptyPodConfig(), {})).toEqual([]);
  });

  test("the screen renders without a connected pod", () => {
    const html = renderToStaticMarkup(<ConnectPodScreen />);
    expect(html).toContain("Connect to your Helm pod");
    expect(html).toContain("Pod address or join code");
  });

  test("parsePodTarget unpacks helm-mesh join codes as well as plain pod URLs", () => {
    const code = encodeMeshJoinCode({ url: "http://100.75.158.99:4242", meshToken: "mesh-secret-token", podName: "jalebi" });
    expect(parsePodTarget(code)).toEqual({
      baseUrl: "http://100.75.158.99:4242",
      token: "mesh-secret-token",
      meshToken: "mesh-secret-token",
      name: "jalebi",
    });
    expect(parsePodTarget("100.75.158.99:4242", "tok")).toEqual({
      baseUrl: "http://100.75.158.99:4242",
      token: "tok",
    });
  });
});

describe("memory presentation", () => {
  test("episode titles, kinds, previews and sizes", () => {
    const base = { kind: "note", actor: "muse_import", content: "# Owner queue\n\n- **Ship** [it](http://x)" };
    expect(episodeTitle({ ...base, metadata: { title: "MEMORY.md", path: "MEMORY.md" } })).toBe("MEMORY.md");
    expect(episodeTitle({ ...base, metadata: { path: "owner-queue.md" } })).toBe("owner-queue.md");
    expect(episodeTitle({ ...base, metadata: {} })).toBe("Owner queue");
    expect(episodeKindLabel({ ...base, metadata: { docKind: "skill_guide" } })).toBe("Skill guide");
    expect(episodeKindLabel({ ...base, kind: "message", metadata: {} })).toBe("Message");
    expect(episodePreview(base.content)).toBe("Ship it");
    expect(episodePreview("---\nname: qa\n---\n# QA\n\n- [ ] Check 2026-12-01 **now**\n> quoted")).toBe("Check 2026-12-01 now quoted");
    expect(episodePreview("…Memory ## Preferences - Deploys happen on Fridays. - [ ] Item 2: follow up")).toBe("…Memory Preferences Deploys happen on Fridays. Item 2: follow up");
    expect(sizeLabel(812_000)).toBe("812 KB");
    expect(sizeLabel(1_500_000)).toBe("1.5 MB");
  });
});
