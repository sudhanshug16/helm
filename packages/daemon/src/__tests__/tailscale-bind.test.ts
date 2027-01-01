import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { AUTO_HOST, localConnectHost, resolveConfig } from "../config";
import { detectTailscaleIpv4, isTailscaleIpv4, pickTailscaleIpv4 } from "../mesh/tailscale";
import { cleanupDirs, OWNER_TOKEN, startDaemon, type TestDaemon } from "./helpers";

type Ifaces = ReturnType<typeof networkInterfaces>;
const v4 = (address: string, internal = false): NetworkInterfaceInfo => ({
  address,
  netmask: "255.255.255.0",
  family: "IPv4",
  mac: "00:00:00:00:00:00",
  internal,
  cidr: `${address}/24`,
});
const v6 = (address: string): NetworkInterfaceInfo => ({
  address,
  netmask: "ffff:ffff:ffff:ffff::",
  family: "IPv6",
  mac: "00:00:00:00:00:00",
  internal: false,
  cidr: `${address}/64`,
  scopeid: 0,
});

describe("Tailscale IPv4 detection", () => {
  test("matches only 100.64.0.0/10", () => {
    for (const ip of ["100.64.0.1", "100.75.158.99", "100.100.100.100", "100.127.255.254"]) expect(isTailscaleIpv4(ip)).toBe(true);
    for (const ip of ["100.63.255.255", "100.128.0.1", "192.168.1.20", "10.0.2.99", "172.17.0.1", "127.0.0.1", "100.300.1.1", "fd7a:115c:a1e0::1", ""]) {
      expect(isTailscaleIpv4(ip)).toBe(false);
    }
  });

  test("picks the Tailscale address and ignores LAN, Docker, loopback and IPv6", () => {
    const ifaces: Ifaces = {
      lo: [v4("127.0.0.1", true)],
      wlp0s20f3: [v4("192.168.1.20"), v6("fe80::1")],
      eth0: [v4("10.0.2.99")],
      docker0: [v4("172.17.0.1")],
      tailscale0: [v4("100.75.158.99"), v6("fd7a:115c:a1e0::1")],
    };
    expect(pickTailscaleIpv4(ifaces)).toBe("100.75.158.99");
    expect(pickTailscaleIpv4({ lo: [v4("127.0.0.1", true)], en0: [v4("192.168.1.20")], eth1: [v4("10.1.2.3")] })).toBeUndefined();
    // Internal CGNAT addresses are not the tailnet.
    expect(pickTailscaleIpv4({ lo: [v4("100.64.0.9", true)] })).toBeUndefined();
  });

  test("prefers tailscale* / utun* interfaces over other CGNAT addresses", () => {
    expect(pickTailscaleIpv4({ wwan0: [v4("100.70.1.1")], utun4: [v4("100.101.102.103")] })).toBe("100.101.102.103");
    expect(pickTailscaleIpv4({ "Ethernet 2": [v4("100.70.1.1")], Tailscale: [v4("100.88.1.2")] })).toBe("100.88.1.2");
    // A carrier CGNAT address alone still counts (Tailscale under a custom interface name).
    expect(pickTailscaleIpv4({ wwan0: [v4("100.70.1.1")] })).toBe("100.70.1.1");
  });

  test("uses network interfaces first and falls back to `tailscale ip -4`", async () => {
    let cliCalls = 0;
    const cli = async () => (cliCalls++, "100.99.1.1");
    expect(await detectTailscaleIpv4({ interfaces: () => ({ tailscale0: [v4("100.75.158.99")] }), cli })).toBe("100.75.158.99");
    expect(cliCalls).toBe(0);
    expect(await detectTailscaleIpv4({ interfaces: () => ({ en0: [v4("192.168.1.20")] }), cli })).toBe("100.99.1.1");
    expect(cliCalls).toBe(1);
    expect(await detectTailscaleIpv4({ interfaces: () => ({}), cli: async () => undefined })).toBeUndefined();
  });
});

describe("host config", () => {
  test("defaults to auto; HELM_HOST and explicit host are honored verbatim", () => {
    const base = { dataDir: "/nonexistent", ownerToken: "o-token-123", chromeToken: "c-token-123", meshToken: "m-token-123" };
    expect(resolveConfig(base, {}).host).toBe(AUTO_HOST);
    expect(resolveConfig(base, { HELM_HOST: "" }).host).toBe(AUTO_HOST);
    expect(resolveConfig(base, { HELM_HOST: "127.0.0.1" }).host).toBe("127.0.0.1");
    expect(resolveConfig(base, { HELM_HOST: "0.0.0.0" }).host).toBe("0.0.0.0");
    expect(resolveConfig({ ...base, host: "127.0.0.1" }, { HELM_HOST: "0.0.0.0" }).host).toBe("127.0.0.1");
    expect(localConnectHost("auto")).toBe("127.0.0.1");
    expect(localConnectHost("loopback+tailscale")).toBe("127.0.0.1");
    expect(localConnectHost("0.0.0.0")).toBe("127.0.0.1");
    expect(localConnectHost("100.75.158.99")).toBe("100.75.158.99");
  });
});

/** A real, bindable, non-loopback IPv4 on this machine to stand in for the Tailscale address. */
const extraIp = (() => {
  const all = Object.values(networkInterfaces()).flatMap((a) => a ?? []);
  const ok = all.filter((a) => a.family === "IPv4" && !a.internal);
  return (ok.find((a) => isTailscaleIpv4(a.address)) ?? ok[0])?.address;
})();

describe("listeners", () => {
  let d: TestDaemon | undefined;
  afterEach(async () => {
    await d?.stop();
    d = undefined;
  });
  afterAll(cleanupDirs);

  const health = async (base: string, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}/health`, { headers });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const reachable = async (url: string) => {
    try {
      await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) });
      return true;
    } catch {
      return false;
    }
  };

  test.skipIf(!extraIp)("auto mode binds loopback + the Tailscale address, advertises it, and stops both", async () => {
    const ip = extraIp!;
    d = await startDaemon({ config: { host: "auto", tailscale: true }, detectTailscaleIp: async () => ip });
    const port = d.daemon.port;
    const loopUrl = `http://127.0.0.1:${port}`;
    const tailUrl = `http://${ip}:${port}`;

    expect(d.daemon.listeners.map((l) => [l.kind, l.url])).toEqual([
      ["loopback", loopUrl],
      ["tailnet", tailUrl],
    ]);
    expect(d.daemon.listenSummary).toBe(`${loopUrl} and ${tailUrl} (tailnet)`);
    expect(d.url).toBe(loopUrl);
    expect(d.daemon.advertisedUrl).toBe(tailUrl);

    const viaLoop = await health(loopUrl);
    const viaTail = await health(tailUrl, { authorization: `Bearer ${OWNER_TOKEN}` });
    expect(viaLoop.body.service).toBe("helmd");
    expect(viaTail.body.podId).toBe(viaLoop.body.podId);
    expect(viaTail.body.listen).toEqual([loopUrl, tailUrl]);
    expect(viaTail.body.advertiseUrl).toBe(tailUrl);

    // The tailnet listener never gets the tokenless loopback path.
    const anon = await fetch(`${tailUrl}/api/rpc`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "1", method: "mesh.ticket.create", params: { kind: "computer" } }) });
    expect(anon.status).toBe(401);

    // WebSockets work on the tailnet listener too (owner token).
    const ws = new WebSocket(`ws://${ip}:${port}/ws/events?token=${OWNER_TOKEN}`);
    const hello = await new Promise<any>((resolve, reject) => {
      ws.onmessage = (e) => resolve(JSON.parse(String(e.data)));
      ws.onerror = reject;
    });
    expect(hello.kind).toBe("hello");
    ws.close();

    const info = await d.rpc("mesh.ticket.create", { kind: "computer" });
    expect(info.reachable).toBe(true);
    expect(info.advertiseUrl).toBe(tailUrl);
    expect(info.warning).toBeUndefined();

    await d.stop();
    d = undefined;
    expect(await reachable(loopUrl)).toBe(false);
    expect(await reachable(tailUrl)).toBe(false);
  });

  test.skipIf(!extraIp)("late-arriving Tailscale IP: the watcher binds it, re-advertises the pod, never double-binds, and stop() closes it", async () => {
    const ip = extraIp!;
    let current: string | undefined;
    let detections = 0;
    d = await startDaemon({
      config: { host: "auto", tailscale: true },
      detectTailscaleIp: async () => (detections++, current),
      tailscaleWatch: { fastMs: 20, slowMs: 20, fastWindowMs: 60_000 },
    });
    const port = d.daemon.port;
    const loopUrl = `http://127.0.0.1:${port}`;
    const tailUrl = `http://${ip}:${port}`;
    expect(d.daemon.listeners.map((l) => l.kind)).toEqual(["loopback"]);
    expect(d.daemon.advertisedUrl).toBe(loopUrl);
    expect((await d.rpc("mesh.ticket.create", { kind: "computer" })).reachable).toBe(false);

    // Tailscale comes up after helmd booted: the background watcher picks it up.
    current = ip;
    const deadline = Date.now() + 3000;
    while (d.daemon.listeners.length < 2 && Date.now() < deadline) await Bun.sleep(10);
    expect(d.daemon.listeners.map((l) => [l.kind, l.url])).toEqual([["loopback", loopUrl], ["tailnet", tailUrl]]);
    expect(d.daemon.advertisedUrl).toBe(tailUrl);
    const viaTail = await health(tailUrl, { authorization: `Bearer ${OWNER_TOKEN}` });
    expect(viaTail.body.listen).toEqual([loopUrl, tailUrl]);
    expect(viaTail.body.advertiseUrl).toBe(tailUrl);
    const info = await d.rpc("mesh.ticket.create", { kind: "computer" });
    expect(info.reachable).toBe(true);
    expect(info.advertiseUrl).toBe(tailUrl);
    const self = d.daemon.core.listPods().pods.find((p) => p.id === d!.daemon.core.podId);
    expect(self?.baseUrl).toBe(tailUrl);

    // Later ticks see the same address and leave the listener alone.
    const before = detections;
    while (detections < before + 3) await Bun.sleep(10);
    expect(await d.daemon.refreshTailscaleListener()).toBe(false);
    expect(d.daemon.listeners.filter((l) => l.kind === "tailnet")).toHaveLength(1);

    await d.stop();
    d = undefined;
    expect(await reachable(loopUrl)).toBe(false);
    expect(await reachable(tailUrl)).toBe(false);
  });

  test("late-arriving Tailscale IP that can't be bound keeps loopback and reports why", async () => {
    let current: string | undefined;
    d = await startDaemon({ config: { host: "auto", tailscale: true }, detectTailscaleIp: async () => current, tailscaleWatch: false });
    expect(await d.daemon.refreshTailscaleListener()).toBe(false);
    current = "203.0.113.7";
    expect(await d.daemon.refreshTailscaleListener()).toBe(false);
    expect(d.daemon.listeners.map((l) => l.kind)).toEqual(["loopback"]);
    expect((await d.rpc("mesh.ticket.create", { kind: "computer" })).warning).toContain("could not listen on its Tailscale address");
  });

  test("auto mode keeps serving loopback when the Tailscale address can't be bound", async () => {
    // TEST-NET-3: never assigned to this machine, so binding fails with EADDRNOTAVAIL.
    d = await startDaemon({ config: { host: "auto", tailscale: true }, detectTailscaleIp: async () => "203.0.113.7" });
    expect(d.daemon.listeners.map((l) => l.kind)).toEqual(["loopback"]);
    expect((await health(d.url)).status).toBe(200);
    const info = await d.rpc("mesh.ticket.create", { kind: "computer" });
    expect(info.reachable).toBe(false);
    expect(info.warning).toContain("could not listen on its Tailscale address");
  });

  test("auto mode without Tailscale binds loopback only with a crisp hint", async () => {
    d = await startDaemon({ config: { host: "auto", tailscale: true }, detectTailscaleIp: async () => undefined });
    expect(d.daemon.listeners.map((l) => [l.kind, l.host])).toEqual([["loopback", "127.0.0.1"]]);
    const info = await d.rpc("mesh.ticket.create", { kind: "computer" });
    expect(info.reachable).toBe(false);
    expect(info.warning).toContain("No Tailscale address found");
  });

  test("HELM_TAILSCALE=0 skips detection and the tailnet listener", async () => {
    let calls = 0;
    d = await startDaemon({ config: { host: "auto", tailscale: false }, detectTailscaleIp: async () => (calls++, extraIp) });
    expect(calls).toBe(0);
    expect(d.daemon.listeners.map((l) => l.kind)).toEqual(["loopback"]);
  });

  test("explicit host 127.0.0.1 binds strictly loopback-only even with Tailscale up", async () => {
    d = await startDaemon({ config: { host: "127.0.0.1", tailscale: true }, detectTailscaleIp: async () => extraIp ?? "100.75.158.99" });
    const port = d.daemon.port;
    expect(d.daemon.listeners).toEqual([{ kind: "explicit", host: "127.0.0.1", port, url: `http://127.0.0.1:${port}` }]);
    if (extraIp) expect(await reachable(`http://${extraIp}:${port}`)).toBe(false);
    const info = await d.rpc("mesh.ticket.create", { kind: "computer" });
    expect(info.reachable).toBe(false);
    expect(info.advertiseUrl).toBe(`http://127.0.0.1:${port}`);
    expect(info.warning).toContain("Unset HELM_HOST");
  });
});
