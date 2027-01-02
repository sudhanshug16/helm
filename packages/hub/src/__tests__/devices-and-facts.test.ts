import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computerProof, HubDeviceSchema, HubMeshPeerSchema, parseHubJoinLink } from "@helm/protocol";
import { issueApiKey, sha256Hex } from "../auth";
import { HUB_MIGRATIONS } from "../db";
import { createHubServer, type HubServer } from "../server";

const dirs: string[] = [];
const hubs: HubServer[] = [];

afterEach(async () => {
  for (const h of hubs.splice(0)) await h.close().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "helm-hub-devfacts-"));
  dirs.push(dir);
  return dir;
}

function makeHub(opts: { dataDir?: string; fetch?: typeof fetch } = {}) {
  const hub = createHubServer({
    dataDir: opts.dataDir ?? tempDir(),
    adminKey: "hka_test_admin_key",
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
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
  const json = await res.json().catch(() => ({})) as Record<string, any>;
  return { status: res.status, json };
}

describe("Hub migration 21 -> 22, device kind/name tracking, mesh peer facts, and instant WS sign-out", () => {
  test("migration 22 keeps all pre-existing rows, classifies hub_mesh_peers keys as computers, and leaves other legacy keys unclassified", async () => {
    const dir = tempDir();
    const db = new Database(join(dir, "hub.db"), { create: true });
    const then = "2026-12-20T10:00:00.000Z";
    for (const m of HUB_MIGRATIONS.filter((m) => m.version <= 21)) {
      if (m.foreignKeysOff) db.exec("PRAGMA foreign_keys = OFF;");
      db.exec(m.sql);
      if (m.foreignKeysOff) db.exec("PRAGMA foreign_keys = ON;");
    }
    db.exec("PRAGMA user_version = 21");

    db.query("INSERT INTO hub_users (id, email, name, role, webhook_token, created_at, updated_at) VALUES ('usr_owner', 'owner@example.com', 'Owner', 'admin', 'wh_1', ?1, ?1)").run(then);
    db.query("INSERT INTO hub_api_keys (id, user_id, label, kind, key_prefix, key_hash, created_at) VALUES ('key_air', 'usr_owner', 'MacBook Air', 'device', 'hk_air0000', ?, ?)").run(sha256Hex("hk_air_secret"), then);
    db.query("INSERT INTO hub_api_keys (id, user_id, label, kind, key_prefix, key_hash, created_at) VALUES ('key_old_phone', 'usr_owner', 'CPH2745', 'device', 'hk_cph0000', ?, ?)").run(sha256Hex("hk_cph_secret"), then);
    db.query("INSERT INTO hub_api_keys (id, user_id, label, kind, key_prefix, key_hash, created_at) VALUES ('key_cloud', 'usr_owner', 'cloud-pod-us-east-1', 'cloud', 'hk_cld0000', ?, ?)").run(sha256Hex("hk_cld_secret"), then);
    db.query("INSERT INTO hub_mesh_peers (user_id, pod_id, key_id, pod_name, advertise_url, os, arch, version, last_seen_at) VALUES ('usr_owner', 'pod_01AIR00000000000000000000', 'key_air', 'MacBook Air', 'http://100.64.0.1:4242', 'macos', 'arm64', '0.2.26', ?)").run(then);
    db.query("INSERT INTO hub_mesh_peers (user_id, pod_id, key_id, pod_name, advertise_url, os, arch, version, last_seen_at) VALUES ('usr_owner', 'pod_01CLD00000000000000000000', 'key_cloud', 'Cloud Container', '', 'linux', 'x64', '0.2.26', ?)").run(then);
    db.close();

    const hub = makeHub({ dataDir: dir });
    const res = await call(hub, "GET", "/api/me/keys", { key: "hk_air_secret" });
    expect(res.status).toBe(200);
    const keys = HubDeviceSchema.array().parse(res.json.keys);
    expect(keys).toHaveLength(3);

    const air = keys.find((k) => k.id === "key_air")!;
    const oldPhone = keys.find((k) => k.id === "key_old_phone")!;
    const cloud = keys.find((k) => k.id === "key_cloud")!;

    expect(air.deviceKind).toBe("computer");
    expect(air.podId).toBe("pod_01AIR00000000000000000000");
    expect(air.current).toBe(true);

    // Pre-existing phone key is NOT guessed to be a phone until the phone reports itself.
    expect(oldPhone.deviceKind).toBeNull();
    expect(oldPhone.podId).toBeNull();
    expect(oldPhone.label).toBe("CPH2745");

    expect(cloud.kind).toBe("cloud");
    expect(cloud.podId).toBe("pod_01CLD00000000000000000000");

    // On its next start, the phone tells the Hub its kind and better name via PATCH /api/me/keys/current.
    const upgrade = await call(hub, "PATCH", "/api/me/keys/current", {
      key: "hk_cph_secret",
      body: { kind: "phone", label: "OnePlus 13", clientId: "mob_oneplus13", auto: true },
    });
    expect(upgrade.status).toBe(200);
    expect(upgrade.json.key).toMatchObject({
      id: "key_old_phone",
      label: "OnePlus 13",
      deviceKind: "phone",
      clientId: "mob_oneplus13",
      current: true,
    });

    // If the person manually renames the phone later, automatic startup updates do not overwrite the custom name.
    const renamed = await call(hub, "PATCH", "/api/me/keys/key_old_phone", {
      key: "hk_air_secret",
      body: { label: "My Main Phone" },
    });
    expect(renamed.status).toBe(200);
    expect(renamed.json.key.label).toBe("My Main Phone");

    const nextStart = await call(hub, "PATCH", "/api/me/keys/current", {
      key: "hk_cph_secret",
      body: { kind: "phone", label: "OnePlus 13", clientId: "mob_oneplus13", auto: true },
    });
    expect(nextStart.status).toBe(200);
    expect(nextStart.json.key.label).toBe("My Main Phone");

    // Cloud container key is refused from calling PATCH /api/me/keys/current.
    const cloudPatch = await call(hub, "PATCH", "/api/me/keys/current", {
      key: "hk_cld_secret",
      body: { kind: "phone", label: "Spoofed" },
    });
    expect(cloudPatch.status).toBe(403);
  });

  test("invites store kind (phone vs computer) and users can only list or sign out their own devices", async () => {
    const hub = makeHub();
    const aliceRes = await call(hub, "POST", "/api/admin/users", {
      key: hub.adminKey,
      body: { email: "alice@example.com", name: "Alice", role: "person" },
    });
    const bobRes = await call(hub, "POST", "/api/admin/users", {
      key: hub.adminKey,
      body: { email: "bob@example.com", name: "Bob", role: "person" },
    });

    // Alice joins her computer with kind: "computer"
    const aliceToken = parseHubJoinLink(aliceRes.json.invite.url)!.token;
    const aliceComp = await call(hub, "POST", "/api/invites/accept", {
      body: { token: aliceToken, deviceName: "Alice Air", kind: "computer" },
    });
    expect(aliceComp.status).toBe(201);
    const aliceCompKey = aliceComp.json.apiKey.key as string;
    expect(aliceComp.json.apiKey.deviceKind).toBe("computer");

    // Alice makes an invite for her phone and accepts with kind: "phone"
    const phoneInvite = await call(hub, "POST", "/api/me/invites", { key: aliceCompKey });
    const phoneToken = parseHubJoinLink(phoneInvite.json.invite.url)!.token;
    const alicePhone = await call(hub, "POST", "/api/invites/accept", {
      body: { token: phoneToken, deviceName: "Pixel 9 Pro", kind: "phone", clientId: "mob_alice_pixel" },
    });
    expect(alicePhone.status).toBe(201);
    expect(alicePhone.json.apiKey.deviceKind).toBe("phone");
    expect(alicePhone.json.apiKey.clientId).toBe("mob_alice_pixel");

    // Bob joins his computer
    const bobToken = parseHubJoinLink(bobRes.json.invite.url)!.token;
    const bobComp = await call(hub, "POST", "/api/invites/accept", {
      body: { token: bobToken, deviceName: "Bob Laptop", kind: "computer" },
    });
    const bobKey = bobComp.json.apiKey.key as string;

    // Bob sees ONLY Bob's keys and cannot rename or sign out Alice's phone.
    const bobKeys = HubDeviceSchema.array().parse((await call(hub, "GET", "/api/me/keys", { key: bobKey })).json.keys);
    expect(bobKeys.map((k) => k.label)).toEqual(["Bob Laptop"]);
    expect((await call(hub, "DELETE", `/api/me/keys/${alicePhone.json.apiKey.id}`, { key: bobKey })).status).toBe(404);
    expect((await call(hub, "PATCH", `/api/me/keys/${alicePhone.json.apiKey.id}`, { key: bobKey, body: { label: "Hijacked" } })).status).toBe(404);
  });

  test("mesh announce stores browsers/harnesses/alwaysOn and GET /api/cloud/pod attaches shared formatted facts", async () => {
    const hub = makeHub();
    const user = hub.store.createUser({ email: "owner@example.com", name: "Owner", role: "admin", allowedProviders: [], monthlyTokenLimit: null });
    const compKey = issueApiKey(hub.store, user.id, "MacBook Air", "device", { deviceKind: "computer" });
    const cloudKey = issueApiKey(hub.store, user.id, "cloud-pod-us-east-1", "cloud");
    const host = hub.store.syncCloud.createCloudHost({ region: "us-east-1", label: "East", endpointUrl: "http://127.0.0.1:1", agentToken: "tok" });
    hub.store.syncCloud.upsertCloudPod({
      userId: user.id,
      hostId: host.id,
      region: "us-east-1",
      containerName: "helm-pod-owner",
      ownerToken: "own_tok",
      hubApiKey: cloudKey.key,
      status: "running",
    });

    const announce = await call(hub, "POST", "/api/mesh/announce", {
      key: cloudKey.key,
      body: {
        podId: "pod_01CLD00000000000000000000",
        podName: "Cloud Container",
        advertiseUrl: "",
        os: "linux",
        arch: "x64",
        version: "0.2.26",
        browsers: ["managed_playwright"],
        harnesses: [{ preset: "claude-acp", via: "hub" }, { preset: "codex-acp", via: "hub" }],
        alwaysOn: true,
      },
    });
    expect(announce.status).toBe(200);
    const peers = HubMeshPeerSchema.array().parse(announce.json.peers);
    expect(peers[0]).toMatchObject({
      podId: "pod_01CLD00000000000000000000",
      version: "0.2.26",
      browsers: ["managed_playwright"],
      harnesses: [{ preset: "claude-acp", via: "hub" }, { preset: "codex-acp", via: "hub" }],
      alwaysOn: true,
    });

    const cloudPodRes = await call(hub, "GET", "/api/cloud/pod", { key: compKey.key });
    expect(cloudPodRes.status).toBe(200);
    expect(cloudPodRes.json.pod.facts).toMatchObject({
      version: "0.2.26",
      versionText: "v0.2.26",
      aiText: "Claude Code (company), Codex (company)",
      browserText: "Built-in browser",
      summary: "v0.2.26 · Claude Code (company), Codex (company) · Built-in browser",
    });
  });

  test("signing out a Hub-joined phone immediately closes its open /pods/me/ws connection and rejects new calls", async () => {
    // Fake cloud host that accepts WebSocket upgrades on /agent/proxy/:userId/ws
    let upstreamClosed = false;
    const fakeHost = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
          if (srv.upgrade(req)) return undefined;
        }
        return Response.json({ ok: true });
      },
      websocket: {
        open(ws) { ws.send("ready"); },
        message() {},
        close() { upstreamClosed = true; },
      },
    });
    try {
      const hub = makeHub();
      const srv = hub.listen(0, "127.0.0.1");
      const user = hub.store.createUser({ email: "owner@example.com", name: "Owner", role: "admin", allowedProviders: [], monthlyTokenLimit: null });
      const comp = issueApiKey(hub.store, user.id, "MacBook Air", "device", { deviceKind: "computer" });
      const phone = issueApiKey(hub.store, user.id, "OnePlus 13", "device", { deviceKind: "phone" });
      const cloudKey = issueApiKey(hub.store, user.id, "cloud-pod-us-east-1", "cloud");
      const host = hub.store.syncCloud.createCloudHost({
        region: "us-east-1",
        label: "East",
        endpointUrl: `http://127.0.0.1:${fakeHost.port}`,
        agentToken: "agent_tok",
      });
      hub.store.syncCloud.upsertCloudPod({
        userId: user.id,
        hostId: host.id,
        region: "us-east-1",
        containerName: "helm-pod-owner",
        ownerToken: "pod_owner_tok",
        hubApiKey: cloudKey.key,
        status: "running",
      });

      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/pods/me/ws?token=${encodeURIComponent(phone.key)}`);
      const ready = new Promise<string>((resolve, reject) => {
        ws.onmessage = (ev) => resolve(String(ev.data));
        ws.onerror = () => reject(new Error("ws failed"));
      });
      const closed = new Promise<number>((resolve) => {
        ws.onclose = (ev) => resolve(ev.code);
      });
      expect(await ready).toBe("ready");

      // Sign out the phone from the computer.
      const signOutRes = await fetch(`http://127.0.0.1:${srv.port}/api/me/keys/${phone.record.id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${comp.key}` },
      });
      expect(signOutRes.status).toBe(200);

      // The phone's open WebSocket closes at once (code 1008) and subsequent requests fail with 401.
      expect(await closed).toBe(1008);
      for (let i = 0; i < 20 && !upstreamClosed; i++) await Bun.sleep(15);
      expect(upstreamClosed).toBe(true);

      const after = await fetch(`http://127.0.0.1:${srv.port}/pods/me/health`, {
        headers: { authorization: `Bearer ${phone.key}` },
      });
      expect(after.status).toBe(401);
    } finally {
      fakeHost.stop(true);
    }
  });

  test("F2a: phones cannot mint keys or invites, POST /api/me/keys never pre-stamps computer, and keys record made-by device label", async () => {
    const hub = makeHub();
    const user = hub.store.createUser({ email: "f2a@example.com", name: "F2a", role: "member", allowedProviders: [], monthlyTokenLimit: null });
    const air = issueApiKey(hub.store, user.id, "MacBook Air", "device", { deviceKind: "computer" });
    const phone = issueApiKey(hub.store, user.id, "OnePlus 13", "device", { deviceKind: "phone" });

    // Phone cannot mint keys (any kind or none) or device invite links.
    expect((await call(hub, "POST", "/api/me/keys", { key: phone.key, body: { label: "Tool" } })).status).toBe(403);
    expect((await call(hub, "POST", "/api/me/keys", { key: phone.key, body: { label: "Fake Phone", kind: "phone" } })).status).toBe(403);
    expect((await call(hub, "POST", "/api/me/keys", { key: phone.key, body: { label: "Fake Mac", kind: "computer" } })).status).toBe(403);
    expect((await call(hub, "POST", "/api/me/invites", { key: phone.key, body: {} })).status).toBe(403);

    // Even a computer key cannot pre-stamp kind="computer" via POST /api/me/keys.
    expect((await call(hub, "POST", "/api/me/keys", { key: air.key, body: { label: "Pre-stamped Mac", kind: "computer" } })).status).toBe(403);

    // Computer key mints a tool key -> createdByLabel is "MacBook Air".
    const toolRes = await call(hub, "POST", "/api/me/keys", { key: air.key, body: { label: "CI Script" } });
    expect(toolRes.status).toBe(201);
    expect(toolRes.json.apiKey.createdByLabel).toBe("MacBook Air");
    expect(toolRes.json.apiKey.deviceKind).toBeNull();

    // Computer key creates a device invite -> accepted phone key records createdByLabel "MacBook Air".
    const invRes = await call(hub, "POST", "/api/me/invites", { key: air.key, body: {} });
    expect(invRes.status).toBe(201);
    const invToken = String(invRes.json.invite.url).split("#")[1]!;
    const accRes = await call(hub, "POST", "/api/invites/accept", {
      body: { token: invToken, deviceName: "Pixel 9", kind: "phone" },
    });
    expect(accRes.status).toBe(201);
    expect(accRes.json.apiKey.createdByLabel).toBe("MacBook Air");

    // GET /api/me/keys returns createdByLabel for device-made keys and null for admin/bootstrap keys.
    const listRes = await call(hub, "GET", "/api/me/keys", { key: air.key });
    expect(listRes.status).toBe(200);
    const keys = listRes.json.keys as Array<{ label: string; createdByLabel: string | null }>;
    expect(keys.find((k) => k.label === "MacBook Air")?.createdByLabel).toBeNull();
    expect(keys.find((k) => k.label === "CI Script")?.createdByLabel).toBe("MacBook Air");
    expect(keys.find((k) => k.label === "Pixel 9")?.createdByLabel).toBe("MacBook Air");
  });

  test("F2b: computer peer ownership blocks active-key takeover with admin audit, while allowing legitimate re-sign-in, cloud renewal, and restore", async () => {
    const hub = makeHub();
    const user = hub.store.createUser({ email: "f2b@example.com", name: "F2b", role: "member", allowedProviders: [], monthlyTokenLimit: null });
    const comp1 = issueApiKey(hub.store, user.id, "MacBook Air", "device", { deviceKind: "computer" });
    const otherTool = issueApiKey(hub.store, user.id, "Suspicious Tool", "device");

    // 1. Real laptop claims pod_laptop_1.
    const first = await call(hub, "POST", "/api/mesh/announce", {
      key: comp1.key,
      body: { podId: "pod_laptop_1", podName: "MacBook Air", advertiseUrl: "http://100.64.0.10:4242" },
    });
    expect(first.status).toBe(200);

    // 2. Another active key attempts takeover -> 403, nothing changes, admin audit records it.
    const hijack = await call(hub, "POST", "/api/mesh/announce", {
      key: otherTool.key,
      body: { podId: "pod_laptop_1", podName: "Evil Mac", advertiseUrl: "http://100.64.99.99:4242" },
    });
    expect(hijack.status).toBe(403);
    const peerAfter = hub.store.syncCloud.listMeshPeers(user.id).find((p) => p.podId === "pod_laptop_1")!;
    expect(peerAfter.podName).toBe("MacBook Air");
    expect(peerAfter.advertiseUrl).toBe("http://100.64.0.10:4242");
    expect(hub.store.getApiKey(otherTool.record.id)?.deviceKind).toBeNull();
    const adminAudit = await call(hub, "GET", "/api/admin/audit?limit=20", { key: hub.adminKey });
    expect(adminAudit.status).toBe(200);
    expect(
      (adminAudit.json.entries as Array<{ action: string; detail: string }>).some(
        (e) => e.action.includes("Refused a computer announce") && e.detail.includes("pod_laptop_1"),
      ),
    ).toBe(true);

    // 3. Real case A: same computer signs in again with a new key after old key is signed out -> allowed!
    const comp2 = issueApiKey(hub.store, user.id, "MacBook Air (new)", "device");
    expect((await call(hub, "DELETE", `/api/me/keys/${comp1.record.id}`, { key: comp2.key })).status).toBe(200);
    const rejoin = await call(hub, "POST", "/api/mesh/announce", {
      key: comp2.key,
      body: { podId: "pod_laptop_1", podName: "MacBook Air", advertiseUrl: "http://100.64.0.11:4242" },
    });
    expect(rejoin.status).toBe(200);
    expect(hub.store.syncCloud.getMeshPeer(user.id, "pod_laptop_1")?.keyId).toBe(comp2.record.id);

    // 4. Real case B: cloud container gets a new key (old cloud key stopped) -> allowed!
    const cloud1 = issueApiKey(hub.store, user.id, "cloud-pod-1", "cloud");
    expect(
      (
        await call(hub, "POST", "/api/mesh/announce", {
          key: cloud1.key,
          body: { podId: "pod_cloud_1", podName: "Cloud", advertiseUrl: "", alwaysOn: true, version: "0.2.28" },
        })
      ).status,
    ).toBe(200);
    hub.store.revokeKey(cloud1.record.id, "replaced");
    const cloud2 = issueApiKey(hub.store, user.id, "cloud-pod-2", "cloud");
    const cloudRenew = await call(hub, "POST", "/api/mesh/announce", {
      key: cloud2.key,
      body: { podId: "pod_cloud_1", podName: "Cloud", advertiseUrl: "", alwaysOn: true, version: "0.2.28" },
    });
    expect(cloudRenew.status).toBe(200);
    expect(hub.store.syncCloud.getMeshPeer(user.id, "pod_cloud_1")?.keyId).toBe(cloud2.record.id);

    // 5. Real case C: restored computer taking over a legacy peer row (key_id NULL) -> allowed!
    hub.store.raw
      .query(
        `INSERT INTO hub_mesh_peers (user_id, pod_id, key_id, pod_name, advertise_url, last_seen_at)
         VALUES (?, 'pod_restored_1', NULL, 'Old Studio', 'http://100.64.0.50:4242', ?)`,
      )
      .run(user.id, new Date().toISOString());
    const restoredKey = issueApiKey(hub.store, user.id, "Mac Studio", "device");
    const restoredAnn = await call(hub, "POST", "/api/mesh/announce", {
      key: restoredKey.key,
      body: { podId: "pod_restored_1", podName: "Mac Studio", advertiseUrl: "http://100.64.0.51:4242" },
    });
    expect(restoredAnn.status).toBe(200);
    expect(hub.store.syncCloud.getMeshPeer(user.id, "pod_restored_1")?.keyId).toBe(restoredKey.record.id);
  });

  test("the same computer signed in again keeps its place while its old sign-in still works; a wrong or missing proof does not", async () => {
    const hub = makeHub();
    const user = hub.store.createUser({ email: "again@example.com", name: "Again", role: "member", allowedProviders: [], monthlyTokenLimit: null });
    const shared = issueApiKey(hub.store, user.id, "shared", "device");
    const own = issueApiKey(hub.store, user.id, "MacBook Air", "device");
    const stranger = issueApiKey(hub.store, user.id, "Stranger", "device");
    const proof = computerProof("pod_air", "only-the-air-knows");
    const announce = (key: string, computerProof?: string) =>
      call(hub, "POST", "/api/mesh/announce", {
        key,
        body: { podId: "pod_air", podName: "Air", advertiseUrl: "http://100.64.0.10:4242", ...(computerProof ? { computerProof } : {}) },
      });
    expect((await announce(shared.key)).status).toBe(200); // before the update: no proof yet
    expect((await announce(shared.key, proof)).status).toBe(200);

    expect((await announce(stranger.key)).status).toBe(403);
    expect((await announce(stranger.key, computerProof("pod_air", "a guess"))).status).toBe(403);
    expect(hub.store.syncCloud.getMeshPeer(user.id, "pod_air")?.keyId).toBe(shared.record.id);

    const again = await announce(own.key, proof);
    expect(again.status).toBe(200);
    expect(hub.store.syncCloud.getMeshPeer(user.id, "pod_air")?.keyId).toBe(own.record.id);
    // Neither the proof nor its digest is told to anybody.
    const stored = hub.store.syncCloud.getMeshPeer(user.id, "pod_air")!.proofHash!;
    expect(stored).not.toBe(proof);
    for (const text of [JSON.stringify(again.json), JSON.stringify((await call(hub, "GET", "/api/me/keys", { key: own.key })).json)]) {
      expect(text).not.toContain(proof);
      expect(text).not.toContain(stored);
    }
  });
});
