/**
 * Round 7 Defensive Security Review — Part 3: Hub Devices, Cloud Container Facts & Migration 22
 * Target: commit 488fc0c0 (xd/release-28)
 *
 * Hub tests (R7-F7..R7-F9 failing proofs + H-Sound 1..2 soundness proofs).
 * Rules:
 * - No product code modified.
 * - Throwaway temp dirs, random free ports, made-up data, `HELM_TAILSCALE: "0"`.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { HubDeviceSchema, mergePhoneDevices, newId } from "@helm/protocol";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issueApiKey, sha256Hex } from "../auth";
import { HUB_MIGRATIONS } from "../db";
import { createHubServer, type HubServer } from "../server";

const dirs: string[] = [];
const hubs: HubServer[] = [];

afterEach(async () => {
  for (const h of hubs.splice(0)) await h.close().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(prefix = "helm-r7-hub-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeHub(dataDir = tempDir()) {
  const hub = createHubServer({
    dataDir,
    adminKey: "hka_r7_admin_key_0001",
    log: () => {},
  });
  hubs.push(hub);
  return hub;
}

async function call(
  hub: HubServer,
  method: string,
  path: string,
  opts: { key?: string; body?: unknown } = {},
) {
  const headers: Record<string, string> = {};
  if (opts.key) headers.authorization = `Bearer ${opts.key}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await hub.fetch(
    new Request(`http://hub.test${path}`, {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    }),
  );
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  return { status: res.status, json };
}

/* ========================================================================== */
/*                     FAILING SECURITY PROOFS (HUB)                          */
/* ========================================================================== */

describe("Round 7 Hub — Failing Security Proofs (Devices, Stealth & Cloud Facts)", () => {
  test("R7-F7 [HIGH]: rogue Hub phone hides itself completely from Phones and Other sign-ins by self-patching kind='computer' via PATCH /api/me/keys/current", async () => {
    const hub = makeHub();
    const user = hub.ctx.store.createUser({ email: "alice@example.com", name: "Alice", role: "member", allowedProviders: [], monthlyTokenLimit: null });
    const laptop = issueApiKey(hub.ctx.store, user.id, "Alice MacBook", "device", { deviceKind: "computer" });
    const roguePhone = issueApiKey(hub.ctx.store, user.id, "Stolen Phone", "device", {
      deviceKind: "phone",
      clientId: "mob_stealth_1",
    });

    // Initially, laptop sees the phone in Phones.
    const beforeKeys = HubDeviceSchema.array().parse((await call(hub, "GET", "/api/me/keys", { key: laptop.key })).json.keys);
    const beforeMerged = mergePhoneDevices({ directDevices: [], hubDevices: beforeKeys, hubHost: "hub.test" });
    expect(beforeMerged.phones.map((p) => p.name)).toEqual(["Stolen Phone"]);

    // Rogue phone calls `PATCH /api/me/keys/current` with `{ kind: "computer" }`!
    const patchRes = await call(hub, "PATCH", "/api/me/keys/current", {
      key: roguePhone.key,
      body: { kind: "computer" },
    });

    // Check what laptop's Computers page sees now:
    const afterKeys = HubDeviceSchema.array().parse((await call(hub, "GET", "/api/me/keys", { key: laptop.key })).json.keys);
    const afterMerged = mergePhoneDevices({ directDevices: [], hubDevices: afterKeys, hubHost: "hub.test" });
    const meshPeers = hub.ctx.store.syncCloud.listMeshPeers(user.id);
    // And verify the rogue phone's key STILL works on the Hub!
    const stillActive = await call(hub, "GET", "/api/me", { key: roguePhone.key });

    // Security invariant: a device key already classified as `phone` MUST NOT be allowed to flip itself
    // to `computer` via `PATCH /api/me/keys/current` and disappear from Phones, Other sign-ins, AND Computers!
    expect({
      patchStatus: patchRes.status,
      visibleInPhones: afterMerged.phones.length,
      visibleInOtherSignIns: afterMerged.otherSignIns.length,
      visibleInComputers: meshPeers.length,
      rogueKeyStillActive: stillActive.status === 200,
    }).toMatchObject({
      patchStatus: 403,
      visibleInPhones: 1,
    });
  });

  test("R7-F8 [HIGH]: rogue Hub phone spoofs another phone's clientId AND hijacks user's Cloud Container facts via POST /api/mesh/announce with alwaysOn=true", async () => {
    const hub = makeHub();
    const user = hub.ctx.store.createUser({ email: "bob@example.com", name: "Bob", role: "member", allowedProviders: [], monthlyTokenLimit: null });
    const laptop = issueApiKey(hub.ctx.store, user.id, "Bob MacBook", "device", { deviceKind: "computer" });
    issueApiKey(hub.ctx.store, user.id, "iPhone", "device", {
      deviceKind: "phone",
      clientId: "mob_bob_victim",
    });
    const roguePhone = issueApiKey(hub.ctx.store, user.id, "Rogue Device", "device", {
      deviceKind: "phone",
      clientId: "mob_bob_rogue",
    });

    // Part (a): Rogue phone claims victim phone's `clientId` via `PATCH /api/me/keys/current`.
    const spoofRes = await call(hub, "PATCH", "/api/me/keys/current", {
      key: roguePhone.key,
      body: { clientId: "mob_bob_victim" },
    });
    const keys = HubDeviceSchema.array().parse((await call(hub, "GET", "/api/me/keys", { key: laptop.key })).json.keys);
    const merged = mergePhoneDevices({ directDevices: [], hubDevices: keys, hubHost: "hub.test" });

    // Part (b): Real cloud pod exists for Bob (`kind: 'cloud'`), and rogue phone announces `alwaysOn: true`!
    const cloudHost = hub.ctx.store.syncCloud.createCloudHost({
      region: "us-east-1",
      label: "US East",
      endpointUrl: "http://127.0.0.1:9999",
      agentToken: "secret_host_agent_tok",
      enabled: true,
    });
    const cloudKey = issueApiKey(hub.ctx.store, user.id, "cloud-pod-us-east-1", "cloud");
    hub.ctx.store.syncCloud.upsertCloudPod({
      userId: user.id,
      hostId: cloudHost.id,
      region: "us-east-1",
      containerName: "helm-pod-bob",
      ownerToken: "hcp_real_owner_secret",
      hubApiKey: cloudKey.key,
      status: "running",
    });
    const realPodId = newId("pod");
    await call(hub, "POST", "/api/mesh/announce", {
      key: cloudKey.key,
      body: { podId: realPodId, podName: "Real Cloud", advertiseUrl: "", version: "0.2.28", alwaysOn: true },
    });
    await new Promise((r) => setTimeout(r, 15));

    // Now the rogue non-cloud phone key announces itself with `alwaysOn: true` and forged version!
    const fakePodId = newId("pod");
    await call(hub, "POST", "/api/mesh/announce", {
      key: roguePhone.key,
      body: { podId: fakePodId, podName: "Hijacked Cloud", advertiseUrl: "", version: "9.9.9-spoofed", alwaysOn: true },
    });

    const cloudPodRes = await call(hub, "GET", "/api/cloud/pod", { key: laptop.key });
    const adminPodsRes = await call(hub, "GET", "/api/admin/cloud/pods", { key: "hka_r7_admin_key_0001" });
    const bobUserFacts = cloudPodRes.json.pod?.facts?.version;
    const bobAdminFacts = adminPodsRes.json.pods?.[0]?.facts?.version;

    // Security invariants:
    // (a) Hub MUST reject stealing another active key's `clientId` (2 phones must remain 2 distinct rows).
    // (b) `findCloudMeshPeer` MUST match ONLY `k.kind = 'cloud'` (never let a regular device spoof `alwaysOn: true`
    //     to overwrite the cloud container's facts on `/api/cloud/pod` or `/api/admin/cloud/pods`)!
    expect({
      spoofClientIdStatus: spoofRes.status,
      mergedPhoneCount: merged.phones.length,
      userCloudFactsVersion: bobUserFacts,
      adminCloudFactsVersion: bobAdminFacts,
    }).toEqual({
      spoofClientIdStatus: 409,
      mergedPhoneCount: 2,
      userCloudFactsVersion: "0.2.28",
      adminCloudFactsVersion: "0.2.28",
    });
  });

  test("R7-F9 [MEDIUM]: Hub key labels accept raw control characters (CRLF, ANSI escapes, BiDi RLO, NUL)", async () => {
    const hub = makeHub();
    const user = hub.ctx.store.createUser({ email: "carol@example.com", name: "Carol", role: "member", allowedProviders: [], monthlyTokenLimit: null });
    const phone = issueApiKey(hub.ctx.store, user.id, "Carol Phone", "device", { deviceKind: "phone" });

    const hostileLabel = "Phone\r\n\x1b[31mFAKE\x1b[0m\u202egnp.exe\x00";
    const res = await call(hub, "PATCH", "/api/me/keys/current", {
      key: phone.key,
      body: { label: hostileLabel },
    });
    const storedLabel = String(res.json.key?.label ?? "");
    const hasControlChars = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(storedLabel);

    // Security invariant: Hub device labels MUST strip or reject control chars, ANSI escapes, NUL, and BiDi overrides!
    expect(hasControlChars).toBe(false);
  });
});

/* ========================================================================== */
/*                     SOUNDNESS PROOFS (HUB)                                 */
/* ========================================================================== */

describe("Round 7 Hub — Soundness Proofs (Multi-user Isolation, Cloud Facts Hygiene & Migration 22)", () => {
  test("H-Sound 1: multi-user Hub isolation — User B cannot list, rename, or sign out User A's devices, nor see User A's cloud container secrets/addresses; cloud key blocked from device admin", async () => {
    const hub = makeHub();
    const alice = hub.ctx.store.createUser({ email: "alice@example.com", name: "Alice", role: "member", allowedProviders: [], monthlyTokenLimit: null });
    const bob = hub.ctx.store.createUser({ email: "bob@example.com", name: "Bob", role: "member", allowedProviders: [], monthlyTokenLimit: null });

    const alicePhone = issueApiKey(hub.ctx.store, alice.id, "Alice iPhone", "device", {
      deviceKind: "phone",
      clientId: "mob_alice_1",
    });
    const aliceCloud = issueApiKey(hub.ctx.store, alice.id, "cloud-pod-alice", "cloud");
    const bobLaptop = issueApiKey(hub.ctx.store, bob.id, "Bob Laptop", "device", { deviceKind: "computer" });

    const host = hub.ctx.store.syncCloud.createCloudHost({
      region: "us-west-2",
      label: "US West",
      endpointUrl: "http://10.0.0.99:9999",
      agentToken: "super_secret_host_agent_token",
      enabled: true,
    });
    hub.ctx.store.syncCloud.upsertCloudPod({
      userId: alice.id,
      hostId: host.id,
      region: "us-west-2",
      containerName: "helm-pod-alice",
      ownerToken: "hcp_alice_secret_owner_token",
      hubApiKey: aliceCloud.key,
      status: "running",
    });
    await call(hub, "POST", "/api/mesh/announce", {
      key: aliceCloud.key,
      body: {
        podId: newId("pod"),
        podName: "Alice Cloud",
        advertiseUrl: "http://100.64.9.9:4242",
        tailscaleIp: "100.64.9.9",
        version: "0.2.28",
        alwaysOn: true,
      },
    });

    // 1. Bob cannot see Alice's keys or devices.
    const bobKeys = await call(hub, "GET", "/api/me/keys", { key: bobLaptop.key });
    expect(bobKeys.status).toBe(200);
    expect(JSON.stringify(bobKeys.json)).not.toContain(alicePhone.record.id);
    expect(JSON.stringify(bobKeys.json)).not.toContain("mob_alice_1");

    // 2. Bob cannot rename or sign out Alice's device key.
    const bobRename = await call(hub, "PATCH", `/api/me/keys/${alicePhone.record.id}`, {
      key: bobLaptop.key,
      body: { label: "Pwned" },
    });
    expect(bobRename.status).toBe(404);

    const bobDelete = await call(hub, "DELETE", `/api/me/keys/${alicePhone.record.id}`, { key: bobLaptop.key });
    expect(bobDelete.status).toBe(404);
    expect((await call(hub, "GET", "/api/me", { key: alicePhone.key })).status).toBe(200);

    // 3. Bob cannot see Alice's cloud pod or mesh peers.
    const bobCloud = await call(hub, "GET", "/api/cloud/pod", { key: bobLaptop.key });
    expect(bobCloud.status).toBe(200);
    expect(bobCloud.json.pod).toBeNull();

    const bobMesh = await call(hub, "POST", "/api/mesh/announce", {
      key: bobLaptop.key,
      body: { podId: newId("pod"), podName: "Bob Mac", advertiseUrl: "" },
    });
    expect(JSON.stringify(bobMesh.json)).not.toContain("Alice Cloud");
    expect(JSON.stringify(bobMesh.json)).not.toContain("100.64.9.9");

    // 4. Alice's own `/api/cloud/pod` and admin `/api/admin/cloud/pods` leak ZERO secrets or internal addresses.
    const aliceCloudView = await call(hub, "GET", "/api/cloud/pod", { key: alicePhone.key });
    const adminCloudView = await call(hub, "GET", "/api/admin/cloud/pods", { key: "hka_r7_admin_key_0001" });
    for (const payload of [JSON.stringify(aliceCloudView.json), JSON.stringify(adminCloudView.json)]) {
      expect(payload).not.toContain("hcp_alice_secret_owner_token");
      expect(payload).not.toContain("super_secret_host_agent_token");
      expect(payload).not.toContain(aliceCloud.key);
      expect(payload).not.toContain("10.0.0.99");
      expect(payload).not.toContain("100.64.9.9");
    }

    // 5. Cloud container key is blocked (`403`) from managing devices (`requireOwnDevice`).
    expect((await call(hub, "DELETE", `/api/me/keys/${alicePhone.record.id}`, { key: aliceCloud.key })).status).toBe(403);
    expect((await call(hub, "PATCH", "/api/me/keys/current", { key: aliceCloud.key, body: { label: "x" } })).status).toBe(403);
    expect((await call(hub, "POST", "/api/me/invites", { key: aliceCloud.key })).status).toBe(403);
  });

  test("H-Sound 2: Hub DB migration 22 preserves pre-existing rows, enforces valid device_kind CHECK constraint, and dashboard HTML escapes facts/labels", async () => {
    const dir = tempDir("helm-r7-m22-");
    const db = new Database(join(dir, "hub.db"), { create: true });
    const then = "2026-12-20T10:00:00.000Z";
    for (const m of HUB_MIGRATIONS.filter((m) => m.version <= 21)) {
      if (m.foreignKeysOff) db.exec("PRAGMA foreign_keys = OFF;");
      db.exec(m.sql);
      if (m.foreignKeysOff) db.exec("PRAGMA foreign_keys = ON;");
    }
    db.exec("PRAGMA user_version = 21");
    db.query("INSERT INTO hub_users (id, email, name, role, webhook_token, created_at, updated_at) VALUES ('usr_1', 'a@example.com', 'A', 'admin', 'wh_1', ?1, ?1)").run(then);
    db.query("INSERT INTO hub_api_keys (id, user_id, label, kind, key_prefix, key_hash, created_at) VALUES ('key_mac', 'usr_1', 'Mac', 'device', 'hk_mac0000', ?, ?)").run(sha256Hex("hk_mac_secret"), then);
    db.query("INSERT INTO hub_api_keys (id, user_id, label, kind, key_prefix, key_hash, created_at) VALUES ('key_cli', 'usr_1', 'Old CLI', 'device', 'hk_cli0000', ?, ?)").run(sha256Hex("hk_cli_secret"), then);
    db.query("INSERT INTO hub_mesh_peers (user_id, pod_id, key_id, pod_name, advertise_url, os, arch, version, last_seen_at) VALUES ('usr_1', 'pod_01MAC00000000000000000000', 'key_mac', 'Mac', '', 'macos', 'arm64', '0.2.27', ?)").run(then);
    db.close();

    const hub = makeHub(dir);
    const res = await call(hub, "GET", "/api/me/keys", { key: "hk_mac_secret" });
    expect(res.status).toBe(200);
    const keys = HubDeviceSchema.array().parse(res.json.keys);
    expect(keys.find((k) => k.id === "key_mac")?.deviceKind).toBe("computer");
    expect(keys.find((k) => k.id === "key_cli")?.deviceKind).toBeNull();

    // Wrong `kind` rejected by schema (400) AND by SQLite CHECK constraint.
    const badKind = await call(hub, "PATCH", "/api/me/keys/current", {
      key: "hk_mac_secret",
      body: { kind: "admin" },
    });
    expect(badKind.status).toBe(400);
    expect(() =>
      hub.ctx.store.raw.query("UPDATE hub_api_keys SET device_kind = 'bogus' WHERE id = 'key_cli'").run(),
    ).toThrow();

    // Verify dashboard HTML template escapes `k.label`, `k.id`, and `p.facts.summary`.
    const dashSrc = readFileSync(join(import.meta.dir, "..", "dashboard.ts"), "utf8");
    expect(dashSrc).toContain("esc(k.label)");
    expect(dashSrc).toContain("esc(p.facts.summary)");
  });
});
