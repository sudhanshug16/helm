import { afterAll, describe, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACP_DEFAULT_ALLOWED_TOOLS,
  DaemonSystemMethods,
  formatComputerFacts,
  mergePhoneDevices,
  newId,
  PairExchangeResult,
  parseHubJoinLink,
  parsePairCode,
  parsePhonePairInput,
} from "@helm/protocol";
import { createHubServer, type HubServer } from "../../../hub/src/server";
import { issueApiKey } from "../../../hub/src/auth";
import { PairingStore, REPLICATED_DEVICE_PREFIX } from "../mesh/pairing";
import { storeOwnerToken } from "../config";
import { cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";

const MOCK_ACP_AGENT = join(import.meta.dir, "fixtures", "mock-acp-agent.ts");

const started: TestDaemon[] = [];
const hubs: HubServer[] = [];
const extraDirs: string[] = [];

afterAll(async () => {
  for (const d of started.splice(0)) await d.stop().catch(() => undefined);
  for (const h of hubs.splice(0)) await h.close().catch(() => undefined);
  for (const dir of extraDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  cleanupDirs();
});

function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  extraDirs.push(dir);
  return dir;
}

async function startPod(name: string, opts: Parameters<typeof startDaemon>[0] = {}) {
  const d = await startDaemon({
    ...opts,
    config: { podName: name, meshToken: undefined, ...opts.config },
  });
  started.push(d);
  return d;
}

function rpcWithLiveOwner<T = any>(pod: TestDaemon, method: string, params: Record<string, unknown> = {}): Promise<T> {
  return pod.rpc(method, params, { authorization: `Bearer ${pod.daemon.config.ownerToken}` }) as Promise<T>;
}

async function exchange(baseUrl: string, body: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/api/pair/exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => undefined);
  return { status: res.status, json };
}

describe("Settings › Computers backend: Hub phones, cross-computer pairings, container facts, and security", () => {
  test("owner's exact setup: Air + Studio + Hub-only container + Hub-joined phone (and legacy phone without new app)", async () => {
    const hub = createHubServer({ dataDir: tempDir("helm-hub-owner-"), adminKey: "hka_test", log: () => {} });
    hubs.push(hub);
    const hubSrv = hub.listen(0, "127.0.0.1");
    const hubUrl = `http://127.0.0.1:${hubSrv.port}`;
    const hubHost = `127.0.0.1:${hubSrv.port}`;

    const owner = hub.store.createUser({ email: "owner@example.com", name: "Owner", role: "admin", allowedProviders: [], monthlyTokenLimit: null });
    const airKey = issueApiKey(hub.store, owner.id, "MacBook Air", "device", { deviceKind: "computer" });
    const studioKey = issueApiKey(hub.store, owner.id, "Mac Studio", "device", { deviceKind: "computer" });
    const cloudKey = issueApiKey(hub.store, owner.id, "cloud-pod-us-east-1", "cloud");

    // Phone joined through a Hub join link with the new app (kind: "phone")
    const inv1 = await fetch(`${hubUrl}/api/me/invites`, {
      method: "POST",
      headers: { authorization: `Bearer ${airKey.key}` },
    });
    const phoneInviteUrl = ((await inv1.json()) as { invite: { url: string } }).invite.url;
    const phoneAccept = await fetch(`${hubUrl}/api/invites/accept`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: parseHubJoinLink(phoneInviteUrl)!.token,
        deviceName: "OnePlus 13",
        kind: "phone",
        clientId: "mob_oneplus13",
      }),
    });
    expect(phoneAccept.status).toBe(201);
    const phoneKeyId = ((await phoneAccept.json()) as { apiKey: { id: string } }).apiKey.id;

    // A second phone from an older app (no `kind`, bare model code "CPH2745")
    const inv2 = await fetch(`${hubUrl}/api/me/invites`, {
      method: "POST",
      headers: { authorization: `Bearer ${airKey.key}` },
    });
    const oldInviteUrl = ((await inv2.json()) as { invite: { url: string } }).invite.url;
    const oldAccept = await fetch(`${hubUrl}/api/invites/accept`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: parseHubJoinLink(oldInviteUrl)!.token, deviceName: "CPH2745" }),
    });
    expect(oldAccept.status).toBe(201);

    // Start Air and Studio connected to Hub.
    const air = await startPod("MacBook Air", { allowLoopbackHubMesh: true });
    const studio = await startPod("Mac Studio", { allowLoopbackHubMesh: true });
    await air.rpc("hub.configure", { config: { url: hubUrl, enabled: true }, apiKey: airKey.key });
    await studio.rpc("hub.configure", { config: { url: hubUrl, enabled: true }, apiKey: studioKey.key });

    // Simulate the always-on container (only reachable through Hub: empty advertiseUrl, NO local `pods` row on Air!).
    const containerPodId = newId("pod");
    const oldContainerPodId = newId("pod");

    // Container 1 (new): announces version, browsers, harnesses, alwaysOn to Hub.
    await fetch(`${hubUrl}/api/mesh/announce`, {
      method: "POST",
      headers: { authorization: `Bearer ${cloudKey.key}`, "content-type": "application/json" },
      body: JSON.stringify({
        podId: containerPodId,
        podName: "Cloud Container",
        advertiseUrl: "",
        os: "linux",
        arch: "x64",
        version: "0.2.26",
        browsers: ["managed_playwright"],
        harnesses: [{ preset: "claude-acp", via: "hub" }, { preset: "codex-acp", via: "hub" }],
        alwaysOn: true,
      }),
    });

    // Container 2 (unmodified v0.2.26): announces only version/os/arch (no browsers/harnesses), replicates `run_pod.<id>`.
    await fetch(`${hubUrl}/api/mesh/announce`, {
      method: "POST",
      headers: { authorization: `Bearer ${cloudKey.key}`, "content-type": "application/json" },
      body: JSON.stringify({
        podId: oldContainerPodId,
        podName: "Legacy Container",
        advertiseUrl: "",
        os: "linux",
        arch: "x64",
        version: "0.2.26",
      }),
    });
    const legacyCore = new HelmCore({ path: ":memory:", podId: oldContainerPodId });
    try {
      legacyCore.settings.set(`run_pod.${oldContainerPodId}`, {
        harnesses: ["claude-acp", "codex-acp"],
        folders: [],
        alwaysOn: true,
      });
      air.daemon.core.applyRemoteOps(legacyCore.exportOpsPage({}).ops);
    } finally {
      legacyCore.close();
    }

    // Announce Air & Studio to Hub so Air gets the full directory (including both Hub-only containers).
    await studio.daemon.hubSync.announceMesh();
    await air.daemon.hubSync.announceMesh();

    // Verify A: `hub.devices.list` returns the Hub-joined phone (and leaves the old app's bare-model-code key unclassified).
    const hubDevices = DaemonSystemMethods["hub.devices.list"].output.parse(await air.rpc("hub.devices.list"));
    expect(hubDevices.connected).toBe(true);
    expect(hubDevices.hubHost).toBe(hubHost);
    const merged = mergePhoneDevices({
      directDevices: [],
      hubDevices: hubDevices.devices,
      hubHost: hubDevices.hubHost,
      selfPodId: air.daemon.core.podId,
      selfPodName: "MacBook Air",
    });
    expect(merged.phones.map((p) => [p.name, p.ways.map((w) => w.through)])).toEqual([
      ["OnePlus 13", [hubHost]],
    ]);
    expect(merged.otherSignIns.map((o) => o.label)).toEqual(["CPH2745"]);

    // Verify B: Air has NO `pods` row for either container, yet `mesh.status` and `mesh.pods.list` report true facts!
    const status = DaemonSystemMethods["mesh.status"].output.parse(await air.rpc("mesh.status"));
    expect(status.pods.find((p) => p.id === containerPodId)).toBeUndefined();
    expect(status.pods.find((p) => p.id === oldContainerPodId)).toBeUndefined();

    const newFacts = formatComputerFacts(status.computerFacts?.[containerPodId]);
    expect(newFacts.versionText).toBe("v0.2.26");
    expect(newFacts.aiText).toBe("Claude Code (company), Codex (company)");
    expect(newFacts.browserText).toBe("Built-in browser");

    const legacyFacts = formatComputerFacts(status.computerFacts?.[oldContainerPodId]);
    expect(legacyFacts.versionText).toBe("v0.2.26");
    expect(legacyFacts.aiText).toBe("Claude Code, Codex");
    // Unreported browser MUST stay undefined — never "No browser"!
    expect(legacyFacts.browserText).toBeUndefined();

    const podsList = await air.rpc("mesh.pods.list", {});
    expect(podsList.podNames?.[containerPodId]).toBe("Cloud Container");
    expect(podsList.computerFacts?.[containerPodId]?.version).toBe("0.2.26");

    // Sign out the Hub phone via `hub.devices.signOut`.
    expect(await air.rpc("hub.devices.signOut", { id: phoneKeyId })).toEqual({ ok: true });
    const afterSignOut = DaemonSystemMethods["hub.devices.list"].output.parse(await air.rpc("hub.devices.list"));
    expect(afterSignOut.devices.find((d) => d.id === phoneKeyId)).toBeUndefined();
  });

  test("a computer that signs in to the Hub again with a key of its own is not refused while the old key still works", async () => {
    const hub = createHubServer({ dataDir: tempDir("helm-hub-again-"), adminKey: "hka_test", log: () => {} });
    hubs.push(hub);
    const hubUrl = `http://127.0.0.1:${hub.listen(0, "127.0.0.1").port}`;
    const user = hub.store.createUser({ email: "again@example.com", name: "Again", role: "member", allowedProviders: [], monthlyTokenLimit: null });
    // Two computers signed in with one shared key; then one of them gets its own.
    const shared = issueApiKey(hub.store, user.id, "shared", "device");
    const own = issueApiKey(hub.store, user.id, "MacBook Air", "device");
    const air = await startPod("MacBook Air", { allowLoopbackHubMesh: true });
    const studio = await startPod("Mac Studio", { allowLoopbackHubMesh: true });
    for (const pod of [air, studio]) {
      await pod.rpc("hub.configure", { config: { url: hubUrl, enabled: true }, apiKey: shared.key });
      expect(await pod.daemon.hubSync.announceMesh()).not.toBeNull();
    }
    await air.rpc("hub.configure", { config: { url: hubUrl, enabled: true }, apiKey: own.key });
    const directory = await air.daemon.hubSync.announceMesh();
    expect(directory?.peers.map((p) => p.podId).sort()).toEqual([air.daemon.core.podId, studio.daemon.core.podId].sort());
    expect(hub.store.syncCloud.getMeshPeer(user.id, air.daemon.core.podId)?.keyId).toBe(own.record.id);
    // The other computer cannot take the Air's place with what it knows.
    const taken = await fetch(`${hubUrl}/api/mesh/announce`, {
      method: "POST",
      headers: { authorization: `Bearer ${shared.key}`, "content-type": "application/json" },
      body: JSON.stringify({ podId: air.daemon.core.podId, podName: "Air", advertiseUrl: "", currentMeshToken: studio.daemon.config.meshToken }),
    });
    expect(taken.status).toBe(403);
  });

  test("direct pairings replicate without tokens or hashes, and sign-out from another computer works both online and offline", async () => {
    const sharedMeshToken = "hmt_cross_computer_signout_test_token_1234567890";
    const studioDataDir = tempDir("helm-studio-offline-");
    const air = await startPod("MacBook Air", {
      config: { meshToken: sharedMeshToken },
      pairingRateLimit: { baseDelayMs: 0, maxDelayMs: 0, maxFailuresPerIp: 20 },
    });
    let studio = await startPod("Mac Studio", {
      config: { dataDir: studioDataDir, meshToken: sharedMeshToken },
      pairingRateLimit: { baseDelayMs: 0, maxDelayMs: 0, maxFailuresPerIp: 20 },
    });

    // Pair Air and Studio directly.
    await air.rpc("mesh.add_peer", { url: studio.url, meshToken: sharedMeshToken });

    // Pair Phone A and Phone B directly with Studio.
    const tA = await studio.rpc("mesh.ticket.create", { kind: "phone" });
    const exA = await exchange(studio.url, { ticket: parsePairCode(tA.code).ticket, deviceName: "Pixel 9", kind: "phone", clientId: "mob_pixel9" });
    expect(exA.status).toBe(201);
    const phoneA = PairExchangeResult.parse(exA.json);

    const tB = await studio.rpc("mesh.ticket.create", { kind: "phone" });
    const exB = await exchange(studio.url, { ticket: parsePairCode(tB.code).ticket, deviceName: "iPhone 16 Pro", kind: "phone", clientId: "mob_iphone16" });
    expect(exB.status).toBe(201);
    const phoneB = PairExchangeResult.parse(exB.json);

    // Sync Air with Studio so Air receives the replicated device metadata.
    await air.rpc("mesh.sync");

    // Verify replicated settings NEVER contain raw tokens, and RPC output never leaks hashes.
    const replicated = air.daemon.core.settings.list(REPLICATED_DEVICE_PREFIX);
    const serialized = JSON.stringify(replicated);
    expect(serialized).not.toContain(phoneA.token);
    expect(serialized).not.toContain(phoneB.token);
    expect(serialized).toContain("Pixel 9");
    expect(serialized).toContain("iPhone 16 Pro");

    // Air sees both of Studio's phones with Studio's podId & name (and no tokenHash in RPC output).
    const airDevices = DaemonSystemMethods["mesh.devices.list"].output.parse(await air.rpc("mesh.devices.list")).devices;
    expect(JSON.stringify(airDevices)).not.toContain("tokenHash");
    expect(airDevices.find((d) => d.id === phoneA.deviceId)).toMatchObject({
      name: "Pixel 9",
      kind: "phone",
      podId: studio.daemon.core.podId,
      podName: "Mac Studio",
      clientId: "mob_pixel9",
    });

    // 1) ONLINE sign-out from Air: Phone A has an open WebSocket on Studio -> closes immediately!
    const wsA = new WebSocket(`ws://127.0.0.1:${studio.daemon.port}/ws?token=${encodeURIComponent(phoneA.token)}`);
    const wsAClosed = new Promise<number>((resolve) => { wsA.onclose = (ev) => resolve(ev.code); });
    await new Promise<void>((resolve, reject) => {
      wsA.onmessage = () => resolve();
      wsA.onerror = reject;
    });

    const rmOnline = DaemonSystemMethods["mesh.devices.remove"].output.parse(
      await air.rpc("mesh.devices.remove", { id: phoneA.deviceId }),
    );
    expect(rmOnline.removed).toBe(true);
    expect(rmOnline.pending).toBeUndefined();
    expect(await wsAClosed).toBe(4001);
    expect((await studio.rpcRaw("mesh.status", {}, { authorization: `Bearer ${phoneA.token}` })).status).toBe(401);

    // 2) OFFLINE sign-out from Air: stop Studio, remove Phone B from Air -> pending: true, then bring Studio back!
    await studio.stop();

    const rmOffline = DaemonSystemMethods["mesh.devices.remove"].output.parse(
      await air.rpc("mesh.devices.remove", { id: phoneB.deviceId }),
    );
    expect(rmOffline.removed).toBe(true);
    expect(rmOffline.pending).toBe(true);
    expect(rmOffline.pendingPodId).toBe(studio.daemon.core.podId);
    expect(rmOffline.devices.find((d) => d.id === phoneB.deviceId)?.pendingRemoval).toBe(true);

    // Bring Studio back online on the same dataDir and sync with Air.
    studio = await startPod("Mac Studio", {
      config: { dataDir: studioDataDir, meshToken: sharedMeshToken },
    });
    await studio.rpc("mesh.add_peer", { url: air.url, meshToken: sharedMeshToken });
    await studio.rpc("mesh.sync");

    // Phone B is now revoked on Studio (returns 401), and after Air syncs back the pending entry clears!
    expect((await studio.rpcRaw("mesh.status", {}, { authorization: `Bearer ${phoneB.token}` })).status).toBe(401);
    await air.rpc("mesh.sync");
    const afterBack = DaemonSystemMethods["mesh.devices.list"].output.parse(await air.rpc("mesh.devices.list")).devices;
    expect(afterBack.find((d) => d.id === phoneB.deviceId)).toBeUndefined();
  });

  test("a container whose key the Hub holds never takes a phone for an old pairing and never changes that key", async () => {
    const dataDir = tempDir("helm-hub-key-");
    const config = { dataDir, dbPath: join(dataDir, "helm.db"), ownerToken: "hcp_made_up_container_key_0001" };
    // A row an earlier version wrote for a phone that came through the Hub.
    const before = new PairingStore({ dataDir, now: () => Date.now() });
    before.recordLegacyFullAccessPhone({ name: "Through the Hub", clientId: "mob_hub_1" });
    expect(before.listDevices().map((d) => d.name)).toEqual(["Through the Hub"]);
    before.close();

    const pod = await startPod("cloud", { config });
    const call = (method: string, params: unknown) => fetch(`${pod.url}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.ownerToken}`, "x-helm-client-id": "mob_hub_1" },
      body: JSON.stringify({ id: "mobile-1-1", method, params }),
    });
    expect((await call("system.health", {})).status).toBe(200);
    expect(pod.daemon.listPairedDevices()).toEqual([]);
    expect(() => pod.daemon.rotateOwnerTokenForLegacySignOut()).toThrow("set from outside");
    expect(pod.daemon.config.ownerToken).toBe(config.ownerToken);
    expect((await call("system.health", {})).status).toBe(200);
  });

  test("old pairing with the full owner key is detected and shown as legacyFullAccess", async () => {
    const dataDir = tempDir("helm-legacy-seen-");
    const air = await startPod("MacBook Air", { config: { dataDir, dbPath: join(dataDir, "helm.db"), ownerToken: undefined, chromeToken: undefined } });
    const ownerToken = air.daemon.config.ownerToken;

    // Simulate an old mobile app calling /api/rpc with `id: "mobile-..."` and the computer's main key (ownerToken).
    const rpcRes = await fetch(`${air.url}/api/rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({ id: "mobile-1735790000-1", method: "system.health", params: {} }),
    });
    expect(rpcRes.status).toBe(200);

    const devices = DaemonSystemMethods["mesh.devices.list"].output.parse(await air.rpc("mesh.devices.list", {}, { authorization: `Bearer ${ownerToken}` })).devices;
    const legacy = devices.find((d) => d.legacyFullAccess);
    expect(legacy).toBeDefined();
    expect(legacy?.kind).toBe("phone");
    expect(legacy?.podId).toBe(air.daemon.core.podId);
  });

  test("security: phones cannot list/sign out/rename other devices; an employee's computer sees and signs out only their own Hub devices", async () => {
    const hub = createHubServer({ dataDir: tempDir("helm-hub-sec-"), adminKey: "hka_sec", log: () => {} });
    hubs.push(hub);
    const hubSrv = hub.listen(0, "127.0.0.1");
    const hubUrl = `http://127.0.0.1:${hubSrv.port}`;

    const alice = hub.store.createUser({ email: "alice@example.com", name: "Alice", role: "admin", allowedProviders: [], monthlyTokenLimit: null });
    const bob = hub.store.createUser({ email: "bob@example.com", name: "Bob", role: "person", allowedProviders: [], monthlyTokenLimit: null });
    const alicePhone = issueApiKey(hub.store, alice.id, "Alice Phone", "device", { deviceKind: "phone" });
    const bobComp = issueApiKey(hub.store, bob.id, "Bob Laptop", "device", { deviceKind: "computer" });
    const bobPhone = issueApiKey(hub.store, bob.id, "Bob Phone", "device", { deviceKind: "phone" });

    const bobDaemon = await startPod("Bob Laptop", {
      pairingRateLimit: { baseDelayMs: 0, maxDelayMs: 0, maxFailuresPerIp: 20 },
    });
    await bobDaemon.rpc("hub.configure", { config: { url: hubUrl, enabled: true }, apiKey: bobComp.key });

    // Employee Bob sees ONLY Bob's own Hub devices, never Alice's.
    const bobHubList = DaemonSystemMethods["hub.devices.list"].output.parse(await bobDaemon.rpc("hub.devices.list"));
    expect(bobHubList.devices.map((d) => d.id).sort()).toEqual([bobComp.record.id, bobPhone.record.id].sort());
    expect(bobHubList.devices.find((d) => d.id === alicePhone.record.id)).toBeUndefined();

    // Employee Bob cannot sign out Alice's phone via `hub.devices.signOut`.
    const crossSignOut = await bobDaemon.rpcRaw("hub.devices.signOut", { id: alicePhone.record.id });
    expect(crossSignOut.body.ok).toBe(false);
    expect(hub.store.getApiKey(alicePhone.record.id)?.revokedAt).toBeNull();

    // Direct paired phones on Bob's computer: phone1 cannot list/rename/remove phone2 or call hub.devices.*!
    const t1 = await bobDaemon.rpc("mesh.ticket.create", { kind: "phone" });
    const p1 = PairExchangeResult.parse((await exchange(bobDaemon.url, { ticket: parsePhonePairInput(t1.code)!.ticket, deviceName: "Phone 1", kind: "phone" })).json);
    const t2 = await bobDaemon.rpc("mesh.ticket.create", { kind: "phone" });
    const p2 = PairExchangeResult.parse((await exchange(bobDaemon.url, { ticket: parsePhonePairInput(t2.code)!.ticket, deviceName: "Phone 2", kind: "phone" })).json);

    const p1Headers = { authorization: `Bearer ${p1.token}` };
    for (const [method, params] of [
      ["mesh.devices.list", {}],
      ["hub.devices.list", {}],
      ["hub.devices.signOut", { id: bobPhone.record.id }],
      ["hub.devices.rename", { id: bobPhone.record.id, label: "Hacked" }],
      ["mesh.devices.remove", { id: p2.deviceId }],
      ["mesh.devices.rename", { id: p2.deviceId, name: "Hacked" }],
    ] as [string, Record<string, unknown>][]) {
      const res = await bobDaemon.rpcRaw(method, params, p1Headers);
      expect(res.body.ok, `${method} must be forbidden for phone`).toBe(false);
      expect(res.body.error?.code, `${method} error code`).toBe("forbidden");
    }

    // Phone 1 CAN rename itself (`id: "self"`) and remove itself.
    const selfRename = await bobDaemon.rpcRaw("mesh.devices.rename", { id: "self", name: "Bob OnePlus", clientId: "mob_bob1", auto: true }, p1Headers);
    expect(selfRename.body.ok).toBe(true);
    const listedAfter = DaemonSystemMethods["mesh.devices.list"].output.parse(await bobDaemon.rpc("mesh.devices.list")).devices;
    expect(listedAfter.find((d) => d.id === p1.deviceId)?.name).toBe("Bob OnePlus");
  });

  test("signing out an old full-access pairing rotates ownerToken, closes open old-phone /ws immediately, and keeps browser pages, code phones, mesh peers, Blood app, CLI, and running local CLI agent MCP sessions working (own thread/task only, 2h cap)", async () => {
    const dataDir = tempDir("helm-legacy-signout-");
    const workDir = tempDir("helm-legacy-acp-work-");
    let fakeNow = Date.now();
    const pod = await startPod("MacBook Air", {
      config: { dataDir, dbPath: join(dataDir, "helm.db"), ownerToken: undefined, chromeToken: undefined },
      pairingRateLimit: { baseDelayMs: 0, maxDelayMs: 0, maxFailuresPerIp: 20 },
      now: () => fakeNow,
    });
    const oldToken = pod.daemon.config.ownerToken;
    const meshToken = pod.daemon.config.meshToken;
    const chromeToken = pod.daemon.config.chromeToken;
    const wsBase = pod.url.replace(/^http/, "ws");
    const openWs = (url: string, opts?: ConstructorParameters<typeof WebSocket>[1]) =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(url, opts);
        const t = setTimeout(() => reject(new Error(`ws open timeout: ${url}`)), 4_000);
        ws.onopen = () => { clearTimeout(t); resolve(ws); };
        ws.onerror = () => { clearTimeout(t); reject(new Error(`ws open error: ${url}`)); };
      });
    const waitClose = (ws: WebSocket) =>
      new Promise<{ code: number; reason: string }>((resolve, reject) => {
        if (ws.readyState === WebSocket.CLOSED) return resolve({ code: 0, reason: "" });
        const t = setTimeout(() => reject(new Error("ws close timeout")), 4_000);
        ws.onclose = (ev) => { clearTimeout(t); resolve({ code: ev.code, reason: ev.reason }); };
      });

    // 1. Old phone connects over /ws with old ownerToken -> appears as legacyFullAccess row.
    const oldPhoneWs = await openWs(
      `${wsBase}/ws?token=${encodeURIComponent(oldToken)}&clientId=mob_legacy_1&clientKind=mobile&clientVersion=0.1.5&clientPlatform=android&clientHostname=Old%20Pixel`,
    );
    const oldPhoneClosed = waitClose(oldPhoneWs);

    // 2. Code-paired phone connects over /ws with its own `hp_` token.
    const ticket = await rpcWithLiveOwner(pod, "mesh.ticket.create", { kind: "phone" });
    const codePhone = PairExchangeResult.parse(
      (await exchange(pod.url, { ticket: parsePhonePairInput(ticket.code)!.ticket, deviceName: "New OnePlus", kind: "phone" })).json,
    );
    const codePhoneWs = await openWs(`${wsBase}/ws?token=${encodeURIComponent(codePhone.token)}`);

    // 3. Another own computer connects over /ws with `meshToken`.
    const peerWs = await openWs(`${wsBase}/ws?token=${encodeURIComponent(meshToken)}`);

    // 4. Local browser page connects over tokenless own-page loopback /ws/events.
    const pageWs = await openWs(`${wsBase}/ws/events`, { headers: { origin: pod.url } } as never);

    // 5. Blood app connects over /ws/desktop with `hello { token: oldToken }`.
    const desktopWs = await openWs(`${wsBase}/ws/desktop`);
    const desktopReady = new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("desktop ready timeout")), 4_000);
      desktopWs.onmessage = (ev) => {
        if (JSON.parse(String(ev.data)).type === "ready") { clearTimeout(t); resolve(); }
      };
    });
    desktopWs.send(JSON.stringify({ type: "hello", token: oldToken, version: "0.2.27", platform: "darwin" }));
    await desktopReady;
    const desktopClosed = waitClose(desktopWs);

    // 6. Start a REAL local CLI ACP process running a turn on `runningThread` (linked to `ownTask`) before rotation,
    // plus a separate private `otherThread` + `otherTask` and a DB-only (no live CLI process) run.
    const acpRole = pod.daemon.core.upsertRole({
      role: {
        slug: "local-cli-coder",
        name: "Local CLI Coder",
        description: "Local ACP CLI harness",
        kind: "permanent",
        defaultDomain: "engineering",
        systemInstructions: "You are a local CLI agent.",
        modelConfig: {
          provider: "acp",
          model: "mock-large",
          acpCommand: process.execPath,
          acpArgs: [MOCK_ACP_AGENT],
          acpCwd: workDir,
          acpPreset: "custom",
        },
        allowedTools: [...ACP_DEFAULT_ALLOWED_TOOLS],
        allowedMcpServers: [],
        autoArchiveSideChats: false,
        isDefaultPack: false,
      },
    }).role;
    const ownTask = pod.daemon.core.createTask({ title: "Own task for running turn", description: "Allowed during grace" });
    const otherTask = pod.daemon.core.createTask({ title: "Other secret task", description: "TOP_SECRET_OTHER_TASK_42" });
    const runningThread = pod.daemon.core.createThread({ kind: "side_chat", roleId: acpRole.id, taskId: ownTask.id, title: "Active CLI turn" });
    const runningThread2 = pod.daemon.core.createThread({ kind: "side_chat", roleId: acpRole.id, title: "Short CLI turn" });
    const otherThread = pod.daemon.core.createThread({ kind: "side_chat", roleId: acpRole.id, title: "Private other thread" });
    pod.daemon.core.replyToThread(otherThread.id, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "PRIVATE_OTHER_CHAT_99" });
    const dbOnlyThread = pod.daemon.core.createThread({ kind: "side_chat", roleId: acpRole.id, title: "DB-only no-process run" });
    pod.daemon.core.startRun({ agentId: acpRole.id, threadId: dbOnlyThread.id, targetPodId: pod.daemon.core.podId, status: "running" });

    const gateFile = join(workDir, "finish-cli.gate");
    const gateFile2 = join(workDir, "finish-cli-2.gate");
    const sent = (await rpcWithLiveOwner(pod, "threads.send", { threadId: runningThread.id, content: `WORK:${gateFile}` })) as { runId: string };
    const sent2 = (await rpcWithLiveOwner(pod, "threads.send", { threadId: runningThread2.id, content: `WORK:${gateFile2}` })) as { runId: string };
    const activeRunId = sent.runId;
    const activeRunId2 = sent2.runId;
    await until(() =>
      pod.daemon.runtime.harnessProcesses().some((p) => p.pid > 0 && p.runIds.includes(activeRunId)) &&
      pod.daemon.runtime.harnessProcesses().some((p) => p.pid > 0 && p.runIds.includes(activeRunId2)) &&
      pod.daemon.core.runs.get(activeRunId)?.status === "running" &&
      pod.daemon.core.runs.get(activeRunId2)?.status === "running",
      8_000,
    );

    const mcpInit = await fetch(`${pod.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${oldToken}`, "x-helm-thread": runningThread.id },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
    });
    expect(mcpInit.status).toBe(200);
    const mcpSessionId = mcpInit.headers.get("mcp-session-id")!;
    expect(mcpSessionId).toBeTruthy();

    // Confirm legacy phone is listed BEFORE sign-out.
    const beforeDevices = DaemonSystemMethods["mesh.devices.list"].output.parse(await rpcWithLiveOwner(pod, "mesh.devices.list")).devices;
    const legacy = beforeDevices.find((d) => d.legacyFullAccess);
    expect(legacy).toBeDefined();
    expect(legacy?.name).toBe("Old Pixel");

    // Security: code-paired phone, agent (/mcp), and cross-origin page CANNOT sign out the old pairing!
    const phoneAttempt = await pod.rpcRaw("mesh.devices.remove", { id: legacy!.id }, { authorization: `Bearer ${codePhone.token}` });
    expect(phoneAttempt.body.ok).toBe(false);
    expect(phoneAttempt.body.error?.code).toBe("forbidden");

    const agentAttempt = await fetch(`${pod.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${oldToken}`, "mcp-session-id": mcpSessionId },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "mesh.devices.remove", arguments: { id: legacy!.id } } }),
    });
    const agentAttemptJson = (await agentAttempt.json()) as { error?: { code?: number } };
    expect(agentAttemptJson.error?.code).toBe(-32602);

    const crossOriginAttempt = await fetch(`${pod.url}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.app.example" },
      body: JSON.stringify({ id: "x1", method: "mesh.devices.remove", params: { id: legacy!.id } }),
    });
    expect(crossOriginAttempt.status).toBe(401);
    expect(pod.daemon.config.ownerToken).toBe(oldToken);

    // Owner (from this computer's own page) signs out the old pairing -> rotates ownerToken!
    const signOutRes = await fetch(`${pod.url}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: pod.url },
      body: JSON.stringify({ id: "own-1", method: "mesh.devices.remove", params: { id: legacy!.id } }),
    });
    expect(signOutRes.status).toBe(200);
    const signOutBody = (await signOutRes.json()) as { ok: boolean; result?: { removed: boolean; devices: { id: string; legacyFullAccess?: boolean }[] } };
    expect(signOutBody.ok).toBe(true);
    expect(signOutBody.result?.removed).toBe(true);
    // Old pairing row goes away immediately after rotation.
    expect(signOutBody.result?.devices.find((d) => d.legacyFullAccess)).toBeUndefined();

    // credentials.json on disk now has the new ownerToken, keeping chromeToken and meshToken intact.
    const newToken = pod.daemon.config.ownerToken;
    expect(newToken).not.toBe(oldToken);
    const stored = JSON.parse(readFileSync(join(dataDir, "credentials.json"), "utf8")) as {
      ownerToken: string; chromeToken: string; meshToken: string;
    };
    expect(stored.ownerToken).toBe(newToken);
    expect(stored.chromeToken).toBe(chromeToken);
    expect(stored.meshToken).toBe(meshToken);

    // Old phone's open /ws closed immediately!
    const closed = await oldPhoneClosed;
    expect(closed.code).toBe(4001);

    // Old token is rejected everywhere immediately (RPC, Android events, new /ws, new /mcp initialize).
    const oldRpc = await fetch(`${pod.url}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${oldToken}` },
      body: JSON.stringify({ id: "old-1", method: "system.health", params: {} }),
    });
    expect(oldRpc.status).toBe(401);
    const oldAndroid = await fetch(`${pod.url}/api/events/android/commands`, {
      headers: { authorization: `Bearer ${oldToken}` },
    });
    expect(oldAndroid.status).toBe(401);
    const oldFreshMcp = await fetch(`${pod.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${oldToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "initialize", params: {} }),
    });
    expect(oldFreshMcp.status).toBe(401);

    // Code-paired phone, other own computer (meshToken), and local browser page ALL stay open and working!
    expect(codePhoneWs.readyState).toBe(WebSocket.OPEN);
    expect(peerWs.readyState).toBe(WebSocket.OPEN);
    expect(pageWs.readyState).toBe(WebSocket.OPEN);
    const codePhoneRpc = await pod.rpcRaw("system.health", {}, { authorization: `Bearer ${codePhone.token}` });
    expect(codePhoneRpc.status).toBe(200);
    const peerRpc = await pod.rpcRaw("system.health", {}, { authorization: `Bearer ${meshToken}` });
    expect(peerRpc.status).toBe(200);
    const pageRpc = await fetch(`${pod.url}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: pod.url },
      body: JSON.stringify({ id: "page-2", method: "system.health", params: {} }),
    });
    expect(pageRpc.status).toBe(200);

    // Blood app's /ws/desktop closed with 4007 and immediately reconnects cleanly using the new token from credentials.json!
    expect((await desktopClosed).code).toBe(4007);
    const desktopWs2 = await openWs(`${wsBase}/ws/desktop`);
    const desktopReady2 = new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("desktop2 ready timeout")), 4_000);
      desktopWs2.onmessage = (ev) => {
        if (JSON.parse(String(ev.data)).type === "ready") { clearTimeout(t); resolve(); }
      };
    });
    desktopWs2.send(JSON.stringify({ type: "hello", token: stored.ownerToken, version: "0.2.27", platform: "darwin" }));
    await desktopReady2;

    // CLI / new callers using stored.ownerToken work immediately.
    const cliRpc = await pod.rpcRaw("system.health", {}, { authorization: `Bearer ${stored.ownerToken}` });
    expect(cliRpc.status).toBe(200);

    // Running local CLI turn keeps working on /mcp strictly for its own thread + own task (never other chats, secrets, devices, or settings)!
    const mcpCall = (threadHeader: string | undefined, body: unknown) =>
      fetch(`${pod.url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${oldToken}`,
          "mcp-session-id": mcpSessionId,
          ...(threadHeader ? { "x-helm-thread": threadHeader } : {}),
        },
        body: JSON.stringify(body),
      });

    const mcpTools = await mcpCall(runningThread.id, { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
    expect(mcpTools.status).toBe(200);
    const mcpToolsJson = (await mcpTools.json()) as { result?: { tools?: { name: string }[] } };
    const allowedToolNames = (mcpToolsJson.result?.tools ?? []).map((t) => t.name);
    expect(allowedToolNames).toContain("helm_thread_read");
    expect(allowedToolNames).toContain("helm_task_get");
    expect(allowedToolNames).not.toContain("helm_thread_list");
    expect(allowedToolNames).not.toContain("helm_request_secret");
    expect(allowedToolNames).not.toContain("helm_habit_list");
    expect(allowedToolNames).not.toContain("android_command");

    // Own thread & own task succeed (200).
    const readOwnThread = await mcpCall(runningThread.id, {
      jsonrpc: "2.0", id: 31, method: "tools/call",
      params: { name: "helm_thread_read", arguments: { threadId: runningThread.id } },
    });
    expect(readOwnThread.status).toBe(200);
    const getOwnTask = await mcpCall(runningThread.id, {
      jsonrpc: "2.0", id: 32, method: "tools/call",
      params: { name: "helm_task_get", arguments: { task: ownTask.id } },
    });
    expect(getOwnTask.status).toBe(200);
    expect(await getOwnTask.text()).toContain("Own task for running turn");

    // Other chats, other tasks, secrets, settings, devices, DB-only runs, and owner calls ALL get 401!
    expect((await mcpCall(runningThread.id, {
      jsonrpc: "2.0", id: 33, method: "tools/call",
      params: { name: "helm_thread_read", arguments: { threadId: otherThread.id } },
    })).status).toBe(401);
    expect((await mcpCall(runningThread.id, {
      jsonrpc: "2.0", id: 34, method: "tools/call",
      params: { name: "helm_task_get", arguments: { task: otherTask.id } },
    })).status).toBe(401);
    expect((await mcpCall(runningThread.id, {
      jsonrpc: "2.0", id: 35, method: "tools/call",
      params: { name: "helm_thread_list", arguments: {} },
    })).status).toBe(401);
    expect((await mcpCall(runningThread.id, {
      jsonrpc: "2.0", id: 36, method: "tools/call",
      params: { name: "helm_request_secret", arguments: { secretName: "x", reason: "y" } },
    })).status).toBe(401);
    expect((await mcpCall(runningThread.id, {
      jsonrpc: "2.0", id: 37, method: "tools/call",
      params: { name: "helm_habit_list", arguments: {} },
    })).status).toBe(401);
    expect((await mcpCall(runningThread.id, {
      jsonrpc: "2.0", id: 38, method: "tools/call",
      params: { name: "android_command", arguments: {} },
    })).status).toBe(401);
    // DB-only running turn without a live local CLI process gets 401.
    expect((await mcpCall(dbOnlyThread.id, { jsonrpc: "2.0", id: 39, method: "tools/list", params: {} })).status).toBe(401);
    // Without X-Helm-Thread (owner) or on another thread, oldToken is rejected (401)!
    expect((await mcpCall(undefined, { jsonrpc: "2.0", id: 4, method: "tools/list", params: {} })).status).toBe(401);
    expect((await mcpCall(otherThread.id, { jsonrpc: "2.0", id: 5, method: "tools/list", params: {} })).status).toBe(401);

    // Ending `runningThread2`'s local CLI turn ends its grace immediately (even well under 2 hours), while `runningThread` still works!
    expect((await mcpCall(runningThread2.id, {
      jsonrpc: "2.0", id: 391, method: "tools/call",
      params: { name: "helm_thread_read", arguments: { threadId: runningThread2.id } },
    })).status).toBe(200);
    writeFileSync(gateFile2, "done\n");
    await until(() => pod.daemon.core.runs.get(activeRunId2)?.status === "completed", 8_000);
    expect((await mcpCall(runningThread2.id, {
      jsonrpc: "2.0", id: 392, method: "tools/call",
      params: { name: "helm_thread_read", arguments: { threadId: runningThread2.id } },
    })).status).toBe(401);

    // Still works on `runningThread` at 1h 59m, then expires at the 2-hour hard cap -> 401!
    fakeNow += 2 * 60 * 60 * 1000 - 1_000;
    expect((await mcpCall(runningThread.id, {
      jsonrpc: "2.0", id: 40, method: "tools/call",
      params: { name: "helm_thread_read", arguments: { threadId: runningThread.id } },
    })).status).toBe(200);
    fakeNow += 2_000;
    expect((await mcpCall(runningThread.id, {
      jsonrpc: "2.0", id: 41, method: "tools/call",
      params: { name: "helm_thread_read", arguments: { threadId: runningThread.id } },
    })).status).toBe(401);

    // Let the first local CLI process finish cleanly.
    writeFileSync(gateFile, "done\n");
    await until(() => pod.daemon.core.runs.get(activeRunId)?.status === "completed", 8_000);
    expect((await mcpCall(runningThread.id, { jsonrpc: "2.0", id: 6, method: "tools/list", params: {} })).status).toBe(401);

    // And live `acp` options now expose the rotated ownerToken for future turns!
    expect((pod.daemon.runtime.acp as unknown as { opts: { ownerToken: string } }).opts.ownerToken).toBe(newToken);

    codePhoneWs.close();
    peerWs.close();
    pageWs.close();
    desktopWs2.close();
  });

  test("remote sign-out of an old pairing: online computer rotates at once; offline computer stays pending until it syncs and rotates", async () => {
    const dirA = tempDir("helm-leg-a-");
    const dirB = tempDir("helm-leg-b-");
    const air = await startPod("MacBook Air", { config: { dataDir: dirA, dbPath: join(dirA, "helm.db"), ownerToken: undefined } });
    const studio = await startPod("Mac Studio", { config: { dataDir: dirB, dbPath: join(dirB, "helm.db"), ownerToken: undefined } });

    const pairTicket = await rpcWithLiveOwner(air, "mesh.ticket.create", { kind: "computer" });
    await rpcWithLiveOwner(studio, "mesh.add_peer", { pairCode: pairTicket.code });

    // Record an old full-access phone on Studio (using Studio's ownerToken).
    const studioOldToken = studio.daemon.config.ownerToken;
    const oldWs = await new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(
        `${studio.url.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(studioOldToken)}&clientId=mob_s_old&clientKind=mobile&clientVersion=0.1.5&clientPlatform=android&clientHostname=Old%20Studio%20Phone`,
      );
      ws.onopen = () => resolve(ws);
      ws.onerror = () => reject(new Error("ws failed"));
    });
    const oldWsClosed = new Promise<number>((resolve) => {
      oldWs.onclose = (ev) => resolve(ev.code);
    });

    await rpcWithLiveOwner(studio, "mesh.sync");
    await rpcWithLiveOwner(air, "mesh.sync");

    const airBefore = DaemonSystemMethods["mesh.devices.list"].output.parse(await rpcWithLiveOwner(air, "mesh.devices.list")).devices;
    const studioLegacy = airBefore.find((d) => d.legacyFullAccess && d.podId === studio.daemon.core.podId);
    expect(studioLegacy).toBeDefined();

    // Case 1: Online remote sign-out from Air -> Studio rotates its ownerToken immediately, drops oldWs, row vanishes on both!
    const rmOnline = DaemonSystemMethods["mesh.devices.remove"].output.parse(await rpcWithLiveOwner(air, "mesh.devices.remove", { id: studioLegacy!.id }));
    expect(rmOnline.pending).toBeUndefined();
    expect(rmOnline.devices.find((d) => d.id === studioLegacy!.id)).toBeUndefined();
    expect(studio.daemon.config.ownerToken).not.toBe(studioOldToken);
    expect(await oldWsClosed).toBe(4001);
    expect((await studio.rpcRaw("system.health", {}, { authorization: `Bearer ${studioOldToken}` })).status).toBe(401);

    // Case 2: Offline remote sign-out from Air -> pending while Studio is down, then rotates automatically when Studio comes back & syncs!
    const studioToken2 = studio.daemon.config.ownerToken;
    const legacyCall2 = await fetch(`${studio.url}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${studioToken2}`, "x-helm-device-name": "Offline Old Phone" },
      body: JSON.stringify({ id: "mobile-off-1", method: "system.health", params: {} }),
    });
    expect(legacyCall2.status).toBe(200);
    await rpcWithLiveOwner(studio, "mesh.sync");
    await rpcWithLiveOwner(air, "mesh.sync");

    const studioLegacy2 = DaemonSystemMethods["mesh.devices.list"].output
      .parse(await rpcWithLiveOwner(air, "mesh.devices.list"))
      .devices.find((d) => d.legacyFullAccess && d.podId === studio.daemon.core.podId)!;
    expect(studioLegacy2).toBeDefined();

    // Take Studio offline.
    await studio.stop();

    const rmOffline = DaemonSystemMethods["mesh.devices.remove"].output.parse(await rpcWithLiveOwner(air, "mesh.devices.remove", { id: studioLegacy2.id }));
    expect(rmOffline.pending).toBe(true);
    expect(rmOffline.pendingPodId).toBe(studio.daemon.core.podId);
    // Row stays visible with pendingRemoval while Studio's old key still works.
    expect(rmOffline.devices.find((d) => d.id === studioLegacy2.id)?.pendingRemoval).toBe(true);

    // Bring Studio back online on the same dataDir (starts with studioToken2 from credentials.json, then syncs with Air).
    const studioBack = await startPod("Mac Studio", {
      config: { dataDir: dirB, dbPath: join(dirB, "helm.db"), ownerToken: undefined, meshToken: undefined },
    });
    expect(studioBack.daemon.config.ownerToken).toBe(studioToken2);
    await rpcWithLiveOwner(air, "mesh.sync");
    await studioBack.daemon.mesh.syncNow();
    await rpcWithLiveOwner(air, "mesh.sync");

    // Studio automatically rotated its ownerToken upon receiving the replicated revocation!
    expect(studioBack.daemon.config.ownerToken).not.toBe(studioToken2);
    expect((await studioBack.rpcRaw("system.health", {}, { authorization: `Bearer ${studioToken2}` })).status).toBe(401);
    const airFinal = DaemonSystemMethods["mesh.devices.list"].output.parse(await rpcWithLiveOwner(air, "mesh.devices.list")).devices;
    expect(airFinal.find((d) => d.id === studioLegacy2.id)).toBeUndefined();
    const studioFinal = DaemonSystemMethods["mesh.devices.list"].output.parse(await rpcWithLiveOwner(studioBack, "mesh.devices.list")).devices;
    expect(studioFinal.find((d) => d.id === studioLegacy2.id)).toBeUndefined();
  });

  test("crash safety: failed write keeps old key working; crash after writing new credentials.json recovers on restart with new key and clears stale old-pairing row", async () => {
    const dir = tempDir("helm-crash-rot-");
    const pod1 = await startPod("Crash Test Mac", { config: { dataDir: dir, dbPath: join(dir, "helm.db"), ownerToken: undefined } });
    const oldToken = pod1.daemon.config.ownerToken;

    // Record an old pairing while oldToken is active.
    const r = await fetch(`${pod1.url}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${oldToken}`, "x-helm-device-name": "Old Crash Phone" },
      body: JSON.stringify({ id: "mobile-crash-1", method: "system.health", params: {} }),
    });
    expect(r.status).toBe(200);
    const legacy = DaemonSystemMethods["mesh.devices.list"].output.parse(await rpcWithLiveOwner(pod1, "mesh.devices.list")).devices.find((d) => d.legacyFullAccess)!;
    expect(legacy).toBeDefined();

    // Crash BEFORE rename: make dataDir read-only so writing credentials.json fails -> old key MUST still work!
    chmodSync(dir, 0o500);
    try {
      const failed = await pod1.rpcRaw("mesh.devices.remove", { id: legacy.id }, { authorization: `Bearer ${oldToken}` });
      expect(failed.body.ok).toBe(false);
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(pod1.daemon.config.ownerToken).toBe(oldToken);
    expect((await pod1.rpcRaw("system.health", {}, { authorization: `Bearer ${oldToken}` })).status).toBe(200);
    expect(DaemonSystemMethods["mesh.devices.list"].output.parse(await rpcWithLiveOwner(pod1, "mesh.devices.list")).devices.find((d) => d.id === legacy.id)).toBeDefined();

    // Crash AFTER writing new credentials.json and BEFORE pairing.sqlite revoked the row:
    await pod1.stop();
    const newToken = "new_crash_recovered_owner_token_1234567890";
    storeOwnerToken(dir, newToken);

    // Restart on the same dataDir -> new key works immediately, old key is rejected, and stale legacy row is auto-cleared!
    const pod2 = await startPod("Crash Test Mac", { config: { dataDir: dir, dbPath: join(dir, "helm.db"), ownerToken: undefined } });
    expect(pod2.daemon.config.ownerToken).toBe(newToken);
    expect((await pod2.rpcRaw("system.health", {}, { authorization: `Bearer ${newToken}` })).status).toBe(200);
    expect((await pod2.rpcRaw("system.health", {}, { authorization: `Bearer ${oldToken}` })).status).toBe(401);
    const afterRestart = DaemonSystemMethods["mesh.devices.list"].output.parse(await rpcWithLiveOwner(pod2, "mesh.devices.list")).devices;
    expect(afterRestart.find((d) => d.legacyFullAccess)).toBeUndefined();
  });
});

test("only a phone that was signed out is told so; an unknown key gets a plain 401", async () => {
  const pod = await startPod("signed-out-word");
  const made = await rpcWithLiveOwner<{ code: string; ticket?: string }>(pod, "mesh.ticket.create", { kind: "phone" });
  const ticket = parsePairCode(made.code)?.ticket ?? made.ticket!;
  const paired = (await (await fetch(`${pod.url}/api/pair/exchange`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ticket, kind: "phone", deviceName: "Pocket" }),
  })).json()) as { token: string; deviceId: string };
  const ask = async (token: string) => {
    const res = await fetch(`${pod.url}/api/rpc`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ id: "1", method: "system.health", params: {} }),
    });
    return { status: res.status, code: ((await res.json()) as { code?: string }).code };
  };
  expect((await ask(paired.token)).status).toBe(200);
  expect(await ask(`${paired.token}x`)).toEqual({ status: 401, code: undefined });
  const [device] = pod.daemon.listPairedDevices().filter((d) => d.name === "Pocket");
  await rpcWithLiveOwner(pod, "mesh.devices.remove", { id: device!.id });
  expect(await ask(paired.token)).toEqual({ status: 401, code: "signed_out" });
});

test("a computer that only heard of the phone, and of its sign-out, tells it too", () => {
  const values = new Map<string, unknown>();
  const replicated = {
    get: <T,>(key: string, fallback: T) => (values.has(key) ? (values.get(key) as T) : fallback),
    set: (key: string, value: unknown) => void values.set(key, value),
    list: (prefix: string) => Object.fromEntries([...values].filter(([key]) => key.startsWith(prefix))),
  };
  const a = new PairingStore({ replicatedSettings: replicated as never, podId: newId("pod") });
  const b = new PairingStore({ replicatedSettings: replicated as never, podId: newId("pod") });
  const made = a.exchangeTicket(a.createTicket("phone").ticket, "Pocket", "phone");
  if (!made.ok) throw new Error("not paired");
  expect(b.wasSignedOut(made.token)).toBe(false);
  a.removeDevice(made.deviceId);
  expect(b.wasSignedOut(made.token)).toBe(true);
  expect(b.wasSignedOut("hp_never_seen")).toBe(false);
  a.close(); b.close();
});
