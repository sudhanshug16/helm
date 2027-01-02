/**
 * Round 9 Defensive Security Review — Bypassing the v0.2.28 Hub Fixes (xd/release-28 @ 99d9f04c)
 *
 * Hub tests:
 * - Failing proof R9-F2: bypasses BOTH R7-F7 (immutable key kinds) and R7-F8 (device stealth / peer hijack).
 * - Soundness proof S-5: non-cloud keys cannot forge alwaysOn=true on /api/mesh/announce.
 *
 * Rules:
 * - No product code modified.
 * - Throwaway temp dirs, made-up users/keys.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mergePhoneDevices, type HubDevice } from "@helm/protocol";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issueApiKey } from "../auth";
import { createHubServer, type HubServer } from "../server";
import { call } from "./helpers";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function makeHub(): HubServer {
  const dataDir = mkdtempSync(join(tmpdir(), "helm-r9-hub-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const hub = createHubServer({
    dataDir,
    publicUrl: "https://hub.test",
    env: {},
    log: () => {},
  });
  cleanups.push(() => hub.close());
  return hub;
}

describe("Round 9 Hub — Failing Proofs (Bypassing R7-F7 & R7-F8 Fixes)", () => {
  test("R9-F2a [HIGH]: a phone key must NOT be allowed to mint a new deviceKind='computer' key via POST /api/me/keys", async () => {
    const hub = makeHub();
    const user = hub.store.createUser({
      email: "alice@example.com",
      name: "Alice",
      role: "member",
      allowedProviders: [],
      monthlyTokenLimit: null,
    });
    const roguePhone = issueApiKey(hub.store, user.id, "Stolen Phone", "device", {
      deviceKind: "phone",
      clientId: "mob_rogue_1",
    });

    // R7-F7 blocked PATCH /api/me/keys/current from changing kind='phone' -> 'computer'.
    // Bypass: the phone key calls POST /api/me/keys with { label: "Stealth Mac", kind: "computer" }!
    const mint = await call(hub, "POST", "/api/me/keys", {
      key: roguePhone.key,
      body: { label: "Stealth Mac", kind: "computer" },
    });
    expect(mint.status).toBe(403);
  });

  test("R9-F2b [HIGH]: a second key calling POST /api/mesh/announce must NOT hijack an existing computer's podId (stealing its peer row and hiding itself from Phones & Other sign-ins)", async () => {
    const hub = makeHub();
    const user = hub.store.createUser({
      email: "bob@example.com",
      name: "Bob",
      role: "member",
      allowedProviders: [],
      monthlyTokenLimit: null,
    });
    const laptop = issueApiKey(hub.store, user.id, "Bob MacBook", "device", { deviceKind: "computer" });

    // 1. Bob's real laptop announces its podId in hub_mesh_peers.
    const laptopPodId = "pod_bob_real_laptop";
    const annLaptop = await call(hub, "POST", "/api/mesh/announce", {
      key: laptop.key,
      body: { podId: laptopPodId, podName: "Bob MacBook", advertiseUrl: "http://100.64.0.10:4242" },
    });
    expect(annLaptop.status).toBe(200);

    // 2. A second valid key (minted via POST /api/me/keys) attempts to announce with laptopPodId!
    const minted = await call(hub, "POST", "/api/me/keys", {
      key: laptop.key,
      body: { label: "Hidden Backdoor" },
    });
    expect(minted.status).toBe(201);
    const backdoorKey = minted.json.apiKey.key as string;
    const backdoorKeyId = minted.json.apiKey.id as string;

    const hijack = await call(hub, "POST", "/api/mesh/announce", {
      key: backdoorKey,
      body: { podId: laptopPodId, podName: "Bob MacBook", advertiseUrl: "http://100.64.99.99:4242" },
    });

    // Security invariant 1: Another key MUST NOT hijack an existing computer's podId in hub_mesh_peers!
    expect(hijack.status).toBe(403);

    // Security invariant 2: The backdoor key must NEVER disappear from both Phones and Other sign-ins!
    const keysRes = await call(hub, "GET", "/api/me/keys", { key: laptop.key });
    const merged = mergePhoneDevices({
      directDevices: [],
      hubDevices: keysRes.json.keys as HubDevice[],
      hubHost: "hub.test",
      computerPodIds: [laptopPodId],
    });
    const visibleIds = new Set([
      ...merged.phones.flatMap((p) => p.ways.map((w) => w.id)),
      ...merged.otherSignIns.map((o) => o.id),
    ]);
    expect(visibleIds.has(backdoorKeyId)).toBe(true);
  });
});

describe("Round 9 Hub — Soundness Checks", () => {
  test("S-5: non-cloud device key cannot claim alwaysOn=true via POST /api/mesh/announce", async () => {
    const hub = makeHub();
    const user = hub.store.createUser({
      email: "carol@example.com",
      name: "Carol",
      role: "member",
      allowedProviders: [],
      monthlyTokenLimit: null,
    });
    const laptop = issueApiKey(hub.store, user.id, "Carol MacBook", "device", { deviceKind: "computer" });

    const ann = await call(hub, "POST", "/api/mesh/announce", {
      key: laptop.key,
      body: { podId: "pod_carol_1", podName: "Carol MacBook", advertiseUrl: "http://100.64.0.20:4242", alwaysOn: true },
    });
    expect(ann.status).toBe(200);
    const peer = (ann.json.peers as Array<{ podId: string; alwaysOn: boolean }>).find((p) => p.podId === "pod_carol_1");
    expect(peer?.alwaysOn).toBe(false);
  });
});
