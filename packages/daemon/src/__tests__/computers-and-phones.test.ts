import { afterAll, describe, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DaemonSystemMethods,
  formatComputerFacts,
  mergePhoneDevices,
  newId,
  PairExchangeResult,
  parseHubJoinLink,
  parsePairCode,
  parsePhonePairInput,
  type PodId,
} from "@helm/protocol";
import { createHubServer, type HubServer } from "../../../hub/src/server";
import { issueApiKey } from "../../../hub/src/auth";
import { REPLICATED_DEVICE_PREFIX } from "../mesh/pairing";
import { cleanupDirs, startDaemon, type TestDaemon } from "./helpers";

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

  test("old pairing with the full mesh key is detected and shown as legacyFullAccess", async () => {
    const sharedMeshToken = "hmt_legacy_full_access_phone_token_1234567890";
    const air = await startPod("MacBook Air", { config: { meshToken: sharedMeshToken } });

    // Simulate an old mobile app calling /api/rpc with `id: "mobile-..."` and the full mesh token.
    const rpcRes = await fetch(`${air.url}/api/rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${sharedMeshToken}`,
      },
      body: JSON.stringify({ id: "mobile-1735790000-1", method: "system.health", params: {} }),
    });
    expect(rpcRes.status).toBe(200);

    const devices = DaemonSystemMethods["mesh.devices.list"].output.parse(await air.rpc("mesh.devices.list")).devices;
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
});
