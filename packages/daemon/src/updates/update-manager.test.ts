import { afterEach, expect, test } from "bun:test";
import {
  DaemonSystemMethods, nowIso, PeerUpdateRequest, type ClientUpdateRegistration, type HelmStreamEvent,
  PeerUpdateStatus, type UpdateApplyResult,
} from "@helm/protocol";
import { cleanupDirs, MESH_TOKEN, openStream, startDaemon, until } from "../__tests__/helpers";
import { MESH_TOKEN_HEADER, SIGNATURE_HEADER, signBody, verifyBody } from "../mesh/sync-manager";
import { CHECKSUM_NAME, type Release } from "./release-client";
import { UpdateInstaller } from "./installer";
import { UpdateManager } from "./update-manager";

const VERSION = "0.2.0";
const REPO = "sudhanshug16/helm";
const TAG = `v${VERSION}`;
const ASSETS = [CHECKSUM_NAME, `helmd-${VERSION}-linux-x64.tar.gz`, `Helm_${VERSION}_amd64.AppImage`];
const urls = (name: string) => `https://github.com/${REPO}/releases/download/${TAG}/${name}`;
const metadata = { tag_name: TAG, assets: ASSETS.map((name) => ({ name, browser_download_url: urls(name) })) };
const release: Release = {
  repo: REPO, version: VERSION, tag: TAG, url: `https://github.com/${REPO}/releases/tag/${TAG}`, stable: true,
  assets: new Map(ASSETS.map((name) => [name, { name, url: urls(name) }])),
};
const desktop: ClientUpdateRegistration = {
  clientId: "laptop", clientKind: "desktop", version: "0.1.0", platform: "linux-x64", canSelfUpdate: true,
};

type Options = ConstructorParameters<typeof UpdateManager>[0];
const managed: UpdateManager[] = [];
afterEach(() => {
  managed.splice(0).forEach((manager) => manager.stop());
  cleanupDirs();
});

function fixture(options: Partial<Options> = {}) {
  const values = new Map<string, unknown>();
  const events: HelmStreamEvent[] = [];
  const operations: string[] = [];
  const local = { podId: "pod_a", podName: "Local", baseUrl: "http://local:4242", daemonVersion: "0.1.0" };
  let version = "0.1.0";
  const { publish, ...overrides } = options;
  const manager = new UpdateManager({
    pod: () => local,
    peers: () => [],
    readPeer: async () => { throw new Error("No peer"); },
    sendPeer: async () => { throw new Error("No peer"); },
    settings: {
      get: (key, fallback) => (values.get(key) ?? fallback) as typeof fallback,
      set: (key, value) => { values.set(key, value); return value; },
    },
    releases: { release: async () => release, checksums: async () => new Map() },
    installer: {
      platform: "linux-x64",
      desktop: async () => ({ path: "/opt/Helm.AppImage", version, kind: "appimage" }),
      desktopAsset: () => release.assets.get(ASSETS[2]!),
      installDesktop: async (_release, _asset, _sums, _desktop, progress) => {
        operations.push("local:desktop");
        progress("verifying", "Verifying Desktop");
        version = VERSION;
      },
      installDaemon: async () => {
        operations.push("local:daemon");
        return async () => { operations.push("local:restart"); };
      },
    },
    publish: (event) => {
      events.push(event);
      if (event.type === "system.update.client_command") operations.push("local:clients");
      publish?.(event);
    },
    pollMs: 10,
    settleMs: 300,
    ...overrides,
  });
  managed.push(manager);
  return { manager, values, events, operations };
}

test("a fresh check coalesces concurrent work and discovers versions and connected clients on peers", async () => {
  let requests = 0;
  const peer: PeerUpdateStatus = {
    pod: { podId: "pod_b", podName: "Peer", baseUrl: "http://peer:4242", daemonVersion: "0.1.0", desktopInstalled: false, phase: "idle", updateAvailable: false },
    clients: [{ ...desktop, connectedAt: nowIso(), connectedPodId: "pod_b" }],
    platform: "linux-x64",
  };
  const { manager, events } = fixture({
    peers: () => [{ baseUrl: peer.pod.baseUrl }],
    readPeer: async () => peer,
    releases: { release: async () => { requests++; return release; }, checksums: async () => new Map() },
  });
  const pending = manager.check();
  expect(manager.check()).toBe(pending);
  const status = await pending;
  expect(requests).toBe(1);
  expect(status).toMatchObject({ latestVersion: VERSION, autoUpdate: false, clients: peer.clients });
  expect(status.pods.map(({ availableComponents }) => availableComponents)).toEqual([["daemon", "desktop"], ["daemon"]]);
  expect(events.some((event) => event.type === "system.update.status" && "phase" in event.status && event.status.phase === "checking")).toBe(true);
  await manager.check();
  expect(requests).toBe(2);
});

test("auto updates back off, persist a per-version retry cap, and allow a manual retry", async () => {
  let attempts = 0;
  let time = 0;
  const { manager, values } = fixture({
    now: () => time,
    releases: {
      release: async () => release,
      checksums: async () => { attempts++; throw new Error("tampered release"); },
    },
  });
  manager.config({ autoUpdate: true });
  manager.start(60_000);
  await until(() => attempts === 1);
  await Bun.sleep(0);
  for (let i = 0; i < 4; i++) await manager.maybeAuto();
  expect(attempts).toBe(1);
  time = 30_001;
  await manager.maybeAuto();
  await until(() => attempts === 2);
  await Bun.sleep(0);
  time += 120_001;
  await manager.maybeAuto();
  await until(() => attempts === 3);
  await Bun.sleep(0);
  time += 1_000_000;
  await manager.maybeAuto();
  expect(attempts).toBe(3);
  expect(values.get("updates.autoUpdate")).toBe(true);
  expect(values.get("local.updates.retries")).toMatchObject({ [`${REPO}@${VERSION}:daemon`]: { count: 3 } });
  await manager.apply({ scope: "daemon" });
  await until(() => attempts === 4);
});

test("mesh fan-out starts all remote peers, targets local clients, and waits before the local Desktop and daemon", async () => {
  const peer = (id: string): PeerUpdateStatus => ({
    pod: { podId: id, podName: id, baseUrl: `http://${id}:4242`, daemonVersion: "0.1.0",
      desktopInstalled: true, desktopVersion: "0.1.0", phase: "idle", updateAvailable: false },
    clients: [{ ...desktop, clientId: `thin-${id}`, connectedAt: nowIso(), connectedPodId: id }],
    platform: "linux-x64", desktopKind: "appimage",
  });
  const peers = [peer("pod_b"), peer("pod_c")];
  const outbound: string[] = [];
  let finished = false;
  let dispatched: Promise<void> | undefined;
  let bothStarted!: () => void;
  const { manager, events, operations } = fixture({
    peers: () => peers.map(({ pod }) => pod),
    readPeer: async (url) => {
      const state = peers.find(({ pod }) => pod.baseUrl === url)!;
      if (!finished) return state;
      return { ...state, pod: { ...state.pod, daemonVersion: VERSION, desktopVersion: VERSION } };
    },
    sendPeer: async (url, raw) => {
      const input = PeerUpdateRequest.parse(raw);
      expect(input).toMatchObject({ daemon: true, desktop: true, clients: true, targetVersion: VERSION, reason: "manual" });
      const { pod } = peers.find(({ pod }) => pod.baseUrl === url)!;
      dispatched ??= new Promise<void>((resolve) => { bothStarted = resolve; });
      outbound.push(pod.podId);
      if (outbound.length === 2) bothStarted();
      await dispatched;
      return { accepted: true, started: true, targetVersion: VERSION, clientCommandsSent: 1,
        targets: [{ podId: pod.podId, podName: pod.podName, components: ["daemon", "desktop"] }] };
    },
  });
  manager.registerClient(desktop, {});
  await manager.check();
  const result = await manager.apply({ scope: "mesh" });
  expect(outbound).toEqual(["pod_b", "pod_c"]);
  expect(result.clientCommandsSent).toBe(3);
  expect(result.targets.map((target) => target.podId)).toEqual(["pod_b", "pod_c", "pod_a"]);
  expect(operations).toEqual(["local:clients"]);
  expect(events.find((event) => event.type === "system.update.client_command")).toMatchObject({
    command: { targetClientIds: [desktop.clientId], sha256SumsUrl: urls(CHECKSUM_NAME) },
  });
  finished = true;
  await until(() => operations.includes("local:restart"));
  expect(operations).toEqual(["local:clients", "local:desktop", "local:daemon", "local:restart"]);
});

test("a peer that is still downloading is not given up on, one that stopped reporting is", async () => {
  const update = async (downloads: number) => {
    let time = 0;
    let reads = 0;
    let started = false;
    const pod = { podId: "pod_b", podName: "Peer", baseUrl: "http://peer:4242", daemonVersion: "0.1.0", desktopInstalled: false, phase: "idle" as const, updateAvailable: true };
    const { manager, operations } = fixture({
      now: () => time, settleMs: 600_000, pollMs: 1,
      peers: () => [pod],
      readPeer: async () => {
        if (!started) return { pod, clients: [], platform: "linux-x64" };
        time += 400_000; // Every look at the peer is almost seven minutes later.
        reads++;
        const updatedAt = new Date(downloads === Infinity ? 1 : time).toISOString();
        if (reads < downloads) return { pod: { ...pod, phase: "downloading" as const, updatedAt }, clients: [], platform: "linux-x64" };
        return { pod: { ...pod, daemonVersion: VERSION }, clients: [], platform: "linux-x64" };
      },
      sendPeer: async () => {
        started = true;
        return { accepted: true, started: true, targetVersion: VERSION, clientCommandsSent: 0, targets: [{ podId: "pod_b", podName: "Peer", components: ["daemon"] }] };
      },
    });
    await manager.check();
    await manager.apply({ scope: "mesh" });
    await until(() => operations.includes("local:restart"));
    return (manager as unknown as { peerErrors: Map<string, string> }).peerErrors.get(pod.baseUrl);
  };
  expect(await update(9)).toBeUndefined(); // An hour in all.
  expect(await update(Infinity)).toBe(`Timed out waiting for ${TAG}`);
});

test("an older target cannot downgrade the daemon or any Desktop client", async () => {
  const { manager, operations } = fixture({
    pod: () => ({ podId: "local", podName: "Local", baseUrl: "http://local:4242", daemonVersion: "0.4.0" }),
  });
  manager.registerClient({ ...desktop, version: "0.3.0" }, {});
  expect((await manager.apply({ scope: "daemon" })).started).toBe(false);
  expect((await manager.apply({ scope: "client" }, desktop.clientId)).started).toBe(false);
  expect(operations).toEqual([]);
});

test("a Cloud Pod's helmd comes with its image: no update is offered or sent, and it isn't called up to date when it is behind", async () => {
  const installer = new UpdateInstaller({} as never, { platform: "linux", arch: "x64", env: { HELM_SELF_UPDATE: "0" } });
  const self = fixture({ installer }).manager;
  expect((await self.check()).pods).toMatchObject([{ podId: "pod_a", phase: "idle", updateAvailable: false }]);
  const peer = PeerUpdateStatus.parse({ ...(await self.localStatus()), clients: [] });

  const { manager } = fixture({
    pod: () => ({ podId: "laptop", podName: "Laptop", baseUrl: "http://laptop:4242", daemonVersion: VERSION }),
    peers: () => [{ baseUrl: peer.pod.baseUrl, podId: peer.pod.podId }],
    readPeer: async () => peer,
  });
  const cloud = async () => (await manager.check()).pods.find(({ podId }) => podId === "pod_a");
  expect(await cloud()).toMatchObject({ phase: "idle", updateAvailable: false, latestVersion: VERSION });
  expect((await manager.apply({ scope: "mesh", includeDesktop: false })).targets).toEqual([]);
  peer.pod.daemonVersion = VERSION;
  expect(await cloud()).toMatchObject({ phase: "up_to_date" });
});

test("a computer that still has the old Windows app is offered helmd.exe only, without an error", async () => {
  const names = [...ASSETS, `helmd-${VERSION}-windows-x64.zip`];
  const sent: PeerUpdateRequest[] = [];
  const windowsApp: ClientUpdateRegistration = { ...desktop, clientId: "windows-app", platform: "win32-x64" };
  // As a helmd from before that reports itself.
  const peer: PeerUpdateStatus = {
    pod: {
      podId: "pod_w", podName: "Windows", baseUrl: "http://windows:4242", daemonVersion: "0.1.0", desktopInstalled: true, desktopVersion: "0.1.0",
      updateAvailable: true, phase: "available", availableComponents: ["daemon", "desktop"],
    },
    clients: [{ ...windowsApp, connectedPodId: "pod_w", connectedAt: nowIso() }], platform: "win32-x64", desktopKind: "windows",
  };
  const { manager, events } = fixture({
    releases: { release: async () => ({ ...release, assets: new Map(names.map((name) => [name, { name, url: urls(name) }])) }), checksums: async () => new Map() },
    peers: () => [{ baseUrl: "http://windows:4242", podId: "pod_w" }],
    readPeer: async () => peer,
    sendPeer: async (_url, request) => {
      sent.push(request);
      return { accepted: true, started: true, targetVersion: VERSION, targets: [], clientCommandsSent: 0 };
    },
  });
  manager.registerClient(windowsApp, {});
  const status = await manager.check();
  expect(status.desktopPlatforms).toEqual(["linux-x64"]);
  expect(status.pods.find(({ podId }) => podId === "pod_w")).toMatchObject({ phase: "available", availableComponents: ["daemon"], desktopVersion: "0.1.0" });
  expect(await manager.apply({ scope: "client" }, windowsApp.clientId)).toMatchObject({ started: false, clientCommandsSent: 0 });
  await manager.apply({ scope: "pod", podIds: ["pod_w"] });
  expect(sent).toMatchObject([{ daemon: true, desktop: false, clients: false }]);

  peer.pod.daemonVersion = VERSION;
  expect((await manager.check()).pods.find(({ podId }) => podId === "pod_w")).toMatchObject({ phase: "up_to_date", updateAvailable: false });
  expect(events.some((event) => event.type === "system.update.client_command")).toBe(false);
});

test("a Windows desktop client receives Helm_<version>_x64.zip when published in the release", async () => {
  const names = [...ASSETS, `helmd-${VERSION}-windows-x64.zip`, `Helm_${VERSION}_x64.zip`, `Helm_${VERSION}_x64.exe`];
  const windowsApp: ClientUpdateRegistration = { ...desktop, clientId: "windows-app", platform: "win32-x64" };
  const { manager, events } = fixture({
    releases: { release: async () => ({ ...release, assets: new Map(names.map((name) => [name, { name, url: urls(name) }])) }), checksums: async () => new Map() },
  });
  manager.registerClient(windowsApp, {});
  const status = await manager.check();
  expect(status.desktopPlatforms).toContain("win32-x64");
  expect(await manager.apply({ scope: "client" }, windowsApp.clientId)).toMatchObject({ started: true, clientCommandsSent: 1 });
  const cmd = events.find((event) => event.type === "system.update.client_command");
  expect(cmd).toMatchObject({
    command: {
      targetVersion: VERSION,
      targetClientIds: [windowsApp.clientId],
      assets: expect.arrayContaining([{ platform: "win32-x64", name: `Helm_${VERSION}_x64.zip`, url: urls(`Helm_${VERSION}_x64.zip`) }]),
    },
  });
});

test("mesh endpoints require authentication and signed writes, and target only eligible Desktop sockets", async () => {
  const mockedFetch = (async (url, init) => {
    if (String(url).startsWith("https://api.github.com/")) return Response.json(metadata);
    return fetch(url, init);
  }) as typeof fetch;
  const daemon = await startDaemon({ fetch: mockedFetch });
  const stream = await openStream(daemon.url, "/ws/events?clientId=laptop&clientKind=desktop&clientVersion=0.1.0&clientPlatform=linux-x64&canSelfUpdate=true");
  const other = await openStream(daemon.url, "/ws/events?clientId=tablet&clientKind=desktop&clientVersion=0.1.0&clientPlatform=linux-x64&canSelfUpdate=true");
  const request = JSON.stringify({ daemon: false, desktop: false, clients: true, targetVersion: VERSION, reason: "manual" });
  try {
    stream.send({ kind: "subscribe", topics: [] });
    other.send({ kind: "subscribe", topics: [] });
    const statusUrl = `${daemon.url}/api/mesh/update-status`;
    const applyUrl = `${daemon.url}/api/mesh/update`;
    const signed = { [MESH_TOKEN_HEADER]: MESH_TOKEN, [SIGNATURE_HEADER]: signBody(MESH_TOKEN, request), "content-type": "application/json" };
    expect((await fetch(statusUrl)).status).toBe(401);
    expect((await fetch(applyUrl, { method: "POST", body: request })).status).toBe(401);
    expect((await fetch(applyUrl, { method: "POST", body: request, headers: { [MESH_TOKEN_HEADER]: MESH_TOKEN } })).status).toBe(401);
    expect((await fetch(applyUrl, { method: "POST", body: request + " ", headers: signed })).status).toBe(401);
    const status = await fetch(statusUrl, { headers: { [MESH_TOKEN_HEADER]: MESH_TOKEN } });
    const text = await status.text();
    expect(verifyBody(MESH_TOKEN, text, status.headers.get(SIGNATURE_HEADER))).toBe(true);
    expect(JSON.parse(text).clients.map((item: { clientId: string }) => item.clientId).sort()).toEqual(["laptop", "tablet"]);
    const checked = await daemon.rpc("system.update_check");
    expect(DaemonSystemMethods["system.update_status"].output.parse(checked).latestVersion).toBe(VERSION);
    const self = await daemon.rpc<UpdateApplyResult>("system.update_apply", { scope: "client" }, { "x-helm-client-id": desktop.clientId });
    expect(self.clientCommandsSent).toBe(1);
    const command = await stream.waitEvent("system.update.client_command");
    expect(command.command.targetClientIds).toEqual([desktop.clientId]);
    expect(other.frames.some((frame) => frame.kind === "event" && frame.event.type === "system.update.client_command")).toBe(false);
    const accepted = await fetch(applyUrl, { method: "POST", body: request, headers: signed });
    expect(accepted.status).toBe(202);
    const body = await accepted.text();
    expect(verifyBody(MESH_TOKEN, body, accepted.headers.get(SIGNATURE_HEADER))).toBe(true);
    expect(JSON.parse(body)).toMatchObject({ accepted: true, clientCommandsSent: 2 });
    await other.waitEvent("system.update.client_command");
    stream.close();
    await until(async () => (await daemon.rpc("system.update_status")).clients.length === 1);
  } finally {
    stream.close();
    other.close();
    await daemon.stop();
  }
});

test("update settings replicate over the mesh op log", async () => {
  const peer = await startDaemon();
  const local = await startDaemon({ config: { peers: [peer.url] } });
  try {
    expect(await local.rpc("system.update_config", { repo: "my-team/helm", autoUpdate: true })).toEqual({
      repo: "my-team/helm", autoUpdate: true,
    });
    await local.daemon.mesh.syncNow();
    expect(await peer.rpc("system.update_config")).toEqual({ repo: "my-team/helm", autoUpdate: true });
  } finally {
    await local.stop();
    await peer.stop();
  }
});

test("a client can find and update a thin Desktop through a mesh relay", async () => {
  const mockedFetch = (async (url, init) => {
    if (String(url).startsWith("https://api.github.com/")) return Response.json(metadata);
    return fetch(url, init);
  }) as typeof fetch;
  const leaf = await startDaemon({ fetch: mockedFetch });
  const relay = await startDaemon({ fetch: mockedFetch, config: { peers: [leaf.url] } });
  const entry = await startDaemon({ fetch: mockedFetch, config: { peers: [relay.url] } });
  const stream = await openStream(leaf.url, "/ws/events?clientId=thin&clientKind=desktop&clientVersion=0.1.0&clientPlatform=linux-x64&canSelfUpdate=true");
  try {
    stream.send({ kind: "subscribe", topics: [] });
    await stream.waitEvent("system.update.status");
    const status = await entry.rpc("system.update_check");
    expect(status.pods.map(({ podId }: { podId: string }) => podId)).toEqual([
      entry.daemon.core.podId, relay.daemon.core.podId, leaf.daemon.core.podId,
    ]);
    expect(status.clients).toMatchObject([{ clientId: "thin", connectedPodId: leaf.daemon.core.podId }]);
    const update = await entry.rpc<UpdateApplyResult>("system.update_apply", { scope: "mesh", includeDaemon: false });
    expect(update).toMatchObject({ started: true, targets: [], clientCommandsSent: 1 });
    expect((await stream.waitEvent("system.update.client_command")).command.targetClientIds).toEqual(["thin"]);
    const untrusted = await fetch(`${relay.url}/api/mesh/update-status?via=${encodeURIComponent(JSON.stringify(["https://github.com"]))}`,
      { headers: { [MESH_TOKEN_HEADER]: MESH_TOKEN } });
    expect(untrusted.status).toBe(400);
  } finally {
    stream.close();
    await entry.stop();
    await relay.stop();
    await leaf.stop();
  }
});

test("a daemon-only update of a helmd bundled in Helm.app updates the app first and never installs past a Desktop failure", async () => {
  const bundledInstaller = (installDesktop: () => Promise<void>) => {
    const ops: string[] = [];
    let version = "0.1.0";
    return {
      ops,
      installer: {
        platform: "linux-x64",
        bundledDesktopApp: () => "/Applications/Helm.app",
        desktop: async () => ({ path: "/opt/Helm.AppImage", version, kind: "appimage" as const }),
        desktopAsset: () => release.assets.get(ASSETS[2]!),
        installDesktop: async () => { ops.push("desktop"); await installDesktop(); version = VERSION; },
        installDaemon: async () => { ops.push("daemon"); return async () => { ops.push("restart"); }; },
      },
    };
  };
  const ok = bundledInstaller(async () => {});
  const { manager } = fixture({ installer: ok.installer });
  await manager.check();
  const result = await manager.apply({ scope: "daemon" });
  expect(result.targets[0]?.components).toEqual(["daemon", "desktop"]);
  await until(() => ok.ops.includes("restart"));
  expect(ok.ops).toEqual(["desktop", "daemon", "restart"]);

  const failing = bundledInstaller(async () => { throw new Error("disk full"); });
  const second = fixture({ installer: failing.installer });
  await second.manager.check();
  await second.manager.apply({ scope: "daemon" });
  await until(() => second.events.some((event) => event.type === "system.update.status" && "phase" in event.status &&
    event.status.phase === "error" && event.status.error === "disk full"));
  expect(failing.ops).toEqual(["desktop"]);
});

test("a Mac app waits for a release that has Helm_<version>_aarch64.dmg, and updates with the helmd inside it then", async () => {
  const names = [CHECKSUM_NAME, `helmd-${VERSION}-darwin-arm64.tar.gz`, `Helm_${VERSION}_aarch64.dmg`];
  const made = (some: string[]): Release => ({ ...release, assets: new Map(some.map((name) => [name, { name, url: urls(name) }])) });
  const mac: ClientUpdateRegistration = { ...desktop, clientId: "app-pod_a", platform: "darwin-arm64" };
  for (const [assets, components] of [[names.slice(0, 2), []], [names, ["daemon", "desktop"]]] as const) {
    const { manager, events } = fixture({
      releases: { release: async () => made([...assets]), checksums: async () => new Map() },
      installer: {
        platform: "darwin-arm64", bundledDesktopApp: () => "/Applications/Helm.app",
        desktop: async () => ({ path: "/Applications/Helm.app", version: "0.1.0", kind: "app" }),
        desktopAsset: () => undefined, installDesktop: async () => {}, installDaemon: async () => async () => {},
      },
    });
    manager.registerClient(mac, {});
    const status = await manager.check();
    expect(status.pods[0]).toMatchObject({ availableComponents: components, updateAvailable: components.length > 0, phase: components.length ? "available" : "idle" });
    expect(status.desktopPlatforms).toEqual(components.length ? ["darwin-arm64"] : []);
    await manager.apply({ scope: "client" });
    const command = events.findLast((event) => event.type === "system.update.client_command");
    expect(command?.type === "system.update.client_command" && command.command.assets.find(({ platform }) => platform === mac.platform)?.name).toBe(components.length ? names[2]! : false);
  }
});

test("manual apply without targetVersion asks GitHub for the newest release first, falls back to remembered if silent, and keeps explicit targetVersion exact", async () => {
  const makeRelease = (version: string): Release => {
    const tag = `v${version}`;
    const names = [CHECKSUM_NAME, `helmd-${version}-linux-x64.tar.gz`, `Helm_${version}_amd64.AppImage`];
    return {
      repo: REPO, version, tag, url: `https://github.com/${REPO}/releases/tag/${tag}`, stable: true,
      assets: new Map(names.map((name) => [name, { name, url: `https://github.com/${REPO}/releases/download/${tag}/${name}` }])),
    };
  };
  const r11 = makeRelease("1.1.0");
  const r12 = makeRelease("1.2.0");
  let currentRelease: () => Promise<Release> = async () => r11;
  const requested: (string | undefined)[] = [];
  const { manager, events } = fixture({
    releases: {
      release: async (_repo, target) => {
        requested.push(target);
        if (target) return target.replace(/^v/, "") === "1.1.0" ? r11 : r12;
        return currentRelease();
      },
      checksums: async () => new Map(),
    },
  });
  manager.registerClient(desktop, {});

  // Remembered 1.1.0, GitHub now has 1.2.0 -> manual apply without targetVersion installs 1.2.0.
  await manager.check();
  expect((await manager.status()).latestVersion).toBe("1.1.0");
  currentRelease = async () => r12;
  const upgraded = await manager.apply({ scope: "client" }, desktop.clientId);
  expect(upgraded).toMatchObject({ started: true, targetVersion: "1.2.0", clientCommandsSent: 1 });
  expect(events.findLast((event) => event.type === "system.update.client_command")).toMatchObject({
    command: { targetVersion: "1.2.0" },
  });
  expect((await manager.status()).latestVersion).toBe("1.2.0");

  // Explicit targetVersion stays exact (installs 1.1.0 even though 1.2.0 is remembered).
  const pinned = await manager.apply({ scope: "client", targetVersion: "1.1.0" }, desktop.clientId);
  expect(pinned).toMatchObject({ started: true, targetVersion: "1.1.0", clientCommandsSent: 1 });
  expect(requested.at(-1)).toBe("1.1.0");

  // Remembered 1.1.0, GitHub silent -> falls back to remembered 1.1.0.
  const silent = fixture({
    releases: {
      release: async () => currentRelease(),
      checksums: async () => new Map(),
    },
  });
  silent.manager.registerClient(desktop, {});
  currentRelease = async () => r11;
  await silent.manager.check();
  currentRelease = async () => { throw new Error("network down"); };
  const fallback = await silent.manager.apply({ scope: "client" }, desktop.clientId);
  expect(fallback).toMatchObject({ started: true, targetVersion: "1.1.0", clientCommandsSent: 1 });

  // No remembered release and GitHub silent -> plain error.
  const empty = fixture({
    releases: {
      release: async () => { throw new Error("network down"); },
      checksums: async () => new Map(),
    },
  });
  await expect(empty.manager.apply({ scope: "client" })).rejects.toThrow(/no release is remembered.*network down/i);
});

test("scope pod sends client_command on Windows pods where helmd does not install desktop, but avoids duplicate download on macOS/Linux pods that do", async () => {
  const names = [...ASSETS, `helmd-${VERSION}-windows-x64.zip`, `Helm_${VERSION}_x64.zip`];
  const winRelease: Release = {
    ...release,
    assets: new Map(names.map((name) => [name, { name, url: urls(name) }])),
  };
  const windowsApp: ClientUpdateRegistration = { ...desktop, clientId: "app-pod_w", platform: "win32-x64" };

  // 1. Local Windows pod (installer.desktop() -> undefined): scope "pod" updates daemon AND sends client_command.
  const localWin = fixture({
    releases: { release: async () => winRelease, checksums: async () => new Map() },
    installer: {
      platform: "win32-x64",
      desktop: async () => undefined,
      desktopAsset: () => undefined,
      installDesktop: async () => {},
      installDaemon: async () => async () => {},
    },
  });
  localWin.manager.registerClient(windowsApp, {});
  await localWin.manager.check();
  const winResult = await localWin.manager.apply({ scope: "pod", podIds: ["pod_a"] });
  expect(winResult.clientCommandsSent).toBe(1);
  expect(localWin.events.some((e) => e.type === "system.update.client_command" && e.command.targetClientIds?.includes(windowsApp.clientId))).toBe(true);

  // 2. Remote Windows pod: scope "pod" sends clients: true to that peer.
  const sent: PeerUpdateRequest[] = [];
  const winPeer: PeerUpdateStatus = {
    pod: { podId: "pod_w", podName: "Win", baseUrl: "http://win:4242", daemonVersion: "0.1.0", desktopInstalled: false, phase: "idle", updateAvailable: true },
    clients: [{ ...windowsApp, connectedAt: nowIso(), connectedPodId: "pod_w" }],
    platform: "win32-x64",
  };
  const remoteWin = fixture({
    releases: { release: async () => winRelease, checksums: async () => new Map() },
    peers: () => [{ baseUrl: winPeer.pod.baseUrl, podId: winPeer.pod.podId }],
    readPeer: async () => winPeer,
    sendPeer: async (_url, request) => {
      sent.push(request);
      return { accepted: true, started: true, targetVersion: VERSION, targets: [{ podId: "pod_w", podName: "Win", components: ["daemon"] }], clientCommandsSent: 1 };
    },
  });
  await remoteWin.manager.check();
  const remoteResult = await remoteWin.manager.apply({ scope: "pod", podIds: ["pod_w"] });
  expect(sent).toMatchObject([{ daemon: true, desktop: false, clients: true }]);
  expect(remoteResult.clientCommandsSent).toBe(1);

  // 3. Local Linux AppImage pod (desktopInstalled: true): scope "pod" installs desktop on disk without duplicate client_command.
  const localLinux = fixture();
  localLinux.manager.registerClient(desktop, {});
  await localLinux.manager.check();
  const linuxResult = await localLinux.manager.apply({ scope: "pod", podIds: ["pod_a"] });
  expect(linuxResult.clientCommandsSent).toBe(0);
  expect(localLinux.events.some((e) => e.type === "system.update.client_command")).toBe(false);
});
