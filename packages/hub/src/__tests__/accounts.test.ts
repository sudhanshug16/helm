import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseHubJoinLink } from "@helm/protocol";
import { KEEP_DISABLED_MS, sweepAccounts } from "../accounts";
import { issueApiKey, sha256Hex } from "../auth";
import { createCloudAgentServer } from "../cloud-agent/server";
import { HUB_MIGRATIONS } from "../db";
import { createHubServer, type HubServer, type HubServerOptions } from "../server";
import { FakeDocker } from "./fake-docker";
import { acceptInvite, call, createUser, type Json } from "./helpers";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "helm-hub-accounts-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeHub(opts: Partial<HubServerOptions> = {}): HubServer & { dir: string } {
  const dir = opts.dataDir ?? tempDir();
  const hub = createHubServer({ dataDir: dir, publicUrl: "https://hub.test", env: {}, log: () => {}, ...opts });
  cleanups.push(() => hub.close());
  return Object.assign(hub, { dir });
}

const admin = (hub: HubServer, method: string, path: string, body?: unknown) => call(hub, method, path, { key: hub.adminKey, body });
const me = (hub: HubServer, key: string) => call(hub, "GET", "/api/me", { key });
const log = async (hub: HubServer, key: string) => (await call(hub, "GET", "/api/me/audit", { key })).json.entries as Json[];

/** A Hub with one cloud host: the real agent, on a fake Docker. */
async function hubWithCloud(opts: { upstream?: (req: Request) => Promise<Response> } = {}) {
  const root = tempDir(), docker = new FakeDocker();
  const host = { down: false, beforeEnsured: async () => {}, beforeRemoved: async () => {}, beforeRestarted: async () => {}, busy: false };
  const agent = createCloudAgentServer({
    region: "ap-south-1", agentToken: "agent-token", stateDir: join(root, "state"), podsRootDir: join(root, "pods"), workspacesRootDir: join(root, "efs"), log: () => {},
    docker: docker.run, startTimeoutMs: 1000, maxPods: 9, diskSpace: () => ({ free: 900e9, total: 1000e9 }),
    fetch: async (req) => req.url.endsWith("/health") ? Response.json({ activeRuns: host.busy ? 1 : 0 }) : opts.upstream!(req),
  });
  const hub = makeHub({ fetch: async (req) => {
    if (host.down) throw new Error("connect refused");
    if (req.url.endsWith("/ensure")) await host.beforeEnsured();
    if (req.url.endsWith("/restart")) await host.beforeRestarted();
    if (req.method === "DELETE") await host.beforeRemoved();
    return agent.fetch(req);
  } });
  expect((await admin(hub, "POST", "/api/admin/cloud/hosts", { region: "ap-south-1", label: "Mumbai", endpointUrl: "http://agent.test", agentToken: "agent-token" })).status).toBe(201);
  /** The people's containers, without the public browser beside each. */
  const containers = () => [...docker.containers].filter(([name]) => !name.endsWith("-browser")).map(([, { running }]) => running ? "running" : "stopped");
  const containerKey = (userId: string) => /HELM_HUB_API_KEY=(\S+)/.exec(readFileSync(join(root, "pods", userId, "pod.env"), "utf8"))![1]!;
  return { hub, host, root, docker, containers, containerKey, ensure: (key: string) => call(hub, "POST", "/api/cloud/pod/ensure", { key }) };
}

/** What an upload of `content` in place of version `expectedVersion` has to say. */
const putFile = (hub: HubServer, key: string, path: string, content: string, expectedVersion = 0) =>
  call(hub, "PUT", `/api/sync/files/content?namespace=workspace&path=${path}&expectedVersion=${expectedVersion}&sha256=${sha256Hex(content)}`, { key, body: content });

describe("a key is its user's alone", () => {
  test("an admin gets a one-time invite, never a key; the person who opens it does", async () => {
    const hub = makeHub();
    const made = await admin(hub, "POST", "/api/admin/users", { email: "alice@example.com", name: "Alice" });
    expect(made.status).toBe(201);
    expect(made.text).not.toContain("hk_");
    const link = parseHubJoinLink(made.json.invite.url)!;
    expect(link.hubUrl).toBe("https://hub.test");
    // The token is in the database only as a digest.
    expect(readFileSync(join(hub.dir, "hub.db")).includes(Buffer.from(link.token))).toBe(false);
    // Nor is there another way for an admin to make a key.
    for (const path of [`/api/admin/users/${made.json.user.id}/keys`, `/api/admin/users/${made.json.user.id}/invite`]) expect((await admin(hub, "POST", path, { label: "mine" })).status).toBe(404);

    // Looking at it, as a chat app's preview does, does not use it up.
    const page = await call(hub, "GET", "/join");
    expect([page.status, page.headers.get("referrer-policy"), page.headers.get("x-frame-options")]).toEqual([200, "no-referrer", "DENY"]);
    expect((await call(hub, "POST", "/api/invites/read", { body: { token: link.token } })).json).toMatchObject({ email: "alice@example.com" });
    const opened = await call(hub, "POST", "/api/invites/accept", { body: { token: link.token, deviceName: "Alice's Mac" } });
    expect(opened.json).toMatchObject({ hubUrl: "https://hub.test", email: "alice@example.com", apiKey: { label: "Alice's Mac" } });
    expect((await me(hub, opened.json.apiKey.key)).json.email).toBe("alice@example.com");

    // Once. And whoever comes second learns that somebody was first.
    const again = await call(hub, "POST", "/api/invites/accept", { body: { token: link.token, deviceName: "Another" } });
    expect([again.status, again.json.error]).toEqual([410, expect.stringContaining("already used")]);
    const users = await admin(hub, "GET", "/api/admin/users");
    expect(users.json.users[0].keys).toMatchObject([{ label: "Alice's Mac", kind: "device", lastUsedAt: expect.any(String) }]);
    expect(users.text).not.toContain(opened.json.apiKey.key);
  });

  test("an invite expires, a new one stops the old one, and an unknown one opens nothing", async () => {
    const hub = makeHub();
    const { json } = await admin(hub, "POST", "/api/admin/users", { email: "alice@example.com" });
    const token = (url: string) => parseHubJoinLink(url)!.token;
    const accept = (t: string) => call(hub, "POST", "/api/invites/accept", { body: { token: t, deviceName: "Mac" } });
    hub.store.raw.query("UPDATE hub_invites SET expires_at = ?").run(new Date(Date.now() - 1000).toISOString());
    expect((await accept(token(json.invite.url))).json.error).toContain("expired");
    const next = await admin(hub, "POST", `/api/admin/users/${json.user.id}/reset`);
    expect((await accept(token(json.invite.url))).status).toBe(410);
    expect((await accept("x".repeat(43))).status).toBe(410);
    expect((await accept(token(next.json.invite.url))).status).toBe(201);
    expect(hub.store.activeKeys(json.user.id)).toHaveLength(1);
  });

  test("each device has its own key: the person adds and signs out devices, an admin only signs out, nobody else either", async () => {
    const hub = makeHub(), alice = await createUser(hub, "alice@example.com"), bob = await createUser(hub, "bob@example.com");
    const link = (await call(hub, "POST", "/api/me/invites", { key: alice.key })).json.invite;
    expect(Date.parse(link.expiresAt) - Date.now()).toBeLessThanOrEqual(3_600_000);
    const [laptop, phone] = [await acceptInvite(hub, link.url, "Laptop"), (await call(hub, "POST", "/api/me/keys", { key: alice.key, body: { label: "Phone" } })).json.apiKey.key as string];
    for (const body of [{}, { label: " " }, { label: "Mine", key: "a-key-of-my-own" }]) expect((await call(hub, "POST", "/api/me/keys", { key: alice.key, body })).status).toBe(400);
    const devices = async () => (await call(hub, "GET", "/api/me/keys", { key: alice.key })).json.keys as Json[];
    expect((await devices()).map((d) => [d.label, d.current])).toEqual([["Test device", true], ["Laptop", false], ["Phone", false]]);
    const id = async (label: string) => (await devices()).find((d) => d.label === label)!.id as string;
    const [laptopId, phoneId] = [await id("Laptop"), await id("Phone")];
    for (const method of ["PATCH", "DELETE"]) expect((await call(hub, method, `/api/me/keys/${laptopId}`, { key: bob.key, body: { label: "x" } })).status).toBe(404);
    expect((await admin(hub, "PATCH", `/api/admin/keys/${laptopId}`, { label: "x" })).status).toBe(404);

    expect((await call(hub, "DELETE", `/api/me/keys/${laptopId}`, { key: alice.key })).status).toBe(200);
    expect((await admin(hub, "DELETE", `/api/admin/keys/${phoneId}`)).status).toBe(200);
    // The device that asks with the stopped key is told why.
    expect(await me(hub, laptop)).toMatchObject({ status: 401, json: { code: "signed_out", error: expect.stringContaining("another of your devices") } });
    expect(await me(hub, phone)).toMatchObject({ status: 401, json: { code: "signed_out", error: expect.stringContaining("admin") } });
    expect((await me(hub, "hk_unknown")).json).toEqual({ error: "unauthorized" });
    expect((await log(hub, alice.key)).map((e) => [e.actor, e.action, e.detail])).toEqual([
      ["The server's admin key", "Signed out a device", "Phone"],
      ["alice@example.com", "Signed out a device", "Laptop"],
      ["alice@example.com", "Made a key for a device", "Phone"],
      ["alice@example.com", "Signed in a device with an invite", "Laptop"],
      ["alice@example.com", "Made an invite for another device", ""],
      ["alice@example.com", "Signed in a device with an invite", "Test device"],
      ["The server's admin key", "Made the account and an invite", "member"],
    ]);
    expect((await log(hub, bob.key)).every((e) => e.user === "bob@example.com")).toBe(true);
  });

  test("an invite that a device made stops with that device, and not with another one", async () => {
    const hub = makeHub(), alice = await createUser(hub, "alice@example.com");
    const invite = async (key: string) => (await call(hub, "POST", "/api/me/invites", { key })).json.invite.url as string;
    const accept = (url: string) => call(hub, "POST", "/api/invites/accept", { body: { token: parseHubJoinLink(url)!.token, deviceName: "Again" } });
    const id = (label: string) => hub.store.activeKeys(alice.userId).find((k) => k.label === label)!.id;
    for (const by of ["person", "admin"]) {
      const stolen = await acceptInvite(hub, await invite(alice.key), "Stolen"), kept = await invite(stolen);
      const path = by === "person" ? `/api/me/keys/${id("Stolen")}` : `/api/admin/keys/${id("Stolen")}`;
      expect((await call(hub, "DELETE", path, { key: by === "person" ? alice.key : hub.adminKey })).status).toBe(200);
      expect((await accept(kept)).status).toBe(410);
    }
    await acceptInvite(hub, await invite(alice.key), "Old");
    const mine = await invite(alice.key);
    await call(hub, "DELETE", `/api/me/keys/${id("Old")}`, { key: alice.key });
    expect((await accept(mine)).status).toBe(201);
  });

  test("a request held open until after its key stopped changes nothing", async () => {
    const { hub, ensure } = await hubWithCloud();
    const alice = await createUser(hub, "alice@example.com"), boss = await createUser(hub, "boss@example.com", { role: "admin" });
    await ensure(alice.key);
    const clip = new FormData();
    clip.set("video", new Blob([new Uint8Array([1])]), "v.webm");
    const upload = new Request("http://x", { method: "POST", body: clip }), multipart = upload.headers.get("content-type")!;
    const op = { seq: 1, podId: "pod_01J0000000000000000000000A", hlc: "1730000000001.0000.pod_01J0000000000000000000000A", opId: "op_01J00000000000000000000001", kind: "upsert", entityId: "task_1", payload: {}, prevHash: "0".repeat(64), hash: "a".repeat(64) };
    const requests: [key: string, method: string, path: string, body: unknown, type?: string][] = [
      [alice.key, "POST", "/api/me/keys", { label: "Thief" }],
      [alice.key, "POST", "/api/sync/ops", { ops: [op] }],
      [alice.key, "POST", "/api/sync/secrets", { expectedVersion: 0, encrypted: { v: 1, iv: "a", tag: "b", ciphertext: "c" } }],
      [alice.key, "PUT", `/api/sync/files/content?namespace=workspace&path=a.txt&expectedVersion=0&sha256=${sha256Hex("late")}`, "late"],
      [alice.key, "POST", "/api/clips", new Uint8Array(await upload.arrayBuffer()), multipart],
      [alice.key, "POST", "/api/cloud/pod/ensure", {}],
      [alice.key, "POST", "/api/webhooks", { name: "PRs", kind: "github" }],
      [alice.key, "POST", "/api/issues", { kind: "helm_bug", severity: "low", title: "x", description: "" }],
      [boss.key, "POST", "/api/admin/users", { email: "friend@example.com", role: "admin" }],
    ];
    const held = requests.map(([key, method, path, body, type]) => {
      let finish = () => {};
      const bytes = body instanceof Uint8Array ? body : new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body));
      const stream = new ReadableStream<Uint8Array>({ start(c) {
        c.enqueue(bytes.slice(0, 1));
        finish = () => { try { c.enqueue(bytes.slice(1)); c.close(); } catch { /* the Hub hung up */ } };
      } });
      const res = Promise.resolve(hub.fetch(new Request(`http://hub.local${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": type ?? "application/json" }, body: stream, duplex: "half" } as RequestInit)));
      return { path, res, finish };
    });
    await Bun.sleep(20);
    for (const { userId } of [alice, boss]) expect((await admin(hub, "POST", `/api/admin/users/${userId}/reset`)).status).toBe(200);
    for (const { finish } of held) finish();
    for (const { path, res } of held) expect([path, (await res).status]).toEqual([path, 401]);
    expect(hub.store.activeKeys(alice.userId)).toEqual([]);
    const count = (table: string) => (hub.store.raw.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    expect(["hub_sync_ops", "hub_sync_secrets", "hub_sync_files", "hub_clips", "hub_webhooks", "hub_issues"].map((t) => [t, count(t)]).filter(([, n]) => n !== 0)).toEqual([]);
    expect(hub.store.listUsers()).toHaveLength(2);
    expect((readdirSync(join(hub.dir, "sync-blobs"), { recursive: true }) as string[]).filter((f) => f.includes("/"))).toEqual([]);
  });

  test("a request to the container that is held open until after its key stopped does not get there whole", async () => {
    const hub = makeHub({ fetch: (req) => fetch(req) }), alice = await createUser(hub, "alice@example.com");
    const got: string[] = [];
    let started = () => {};
    const pod = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) { started(); got.push(await req.text().catch(() => "cut")); return new Response("done"); } });
    cleanups.push(() => pod.stop(true));
    const host = hub.store.syncCloud.createCloudHost({ region: "r1", label: "R", endpointUrl: `http://127.0.0.1:${pod.port}`, agentToken: "agent-token" });
    hub.store.syncCloud.upsertCloudPod({ userId: alice.userId, hostId: host.id, region: "r1", containerName: "c", ownerToken: "owner-token", hubApiKey: "hk_container", status: "running" });
    const run = (between: () => Promise<unknown>) => hub.fetch(new Request("http://hub.local/pods/me/api/run", { method: "POST", headers: { authorization: `Bearer ${alice.key}` }, duplex: "half", body: new ReadableStream<Uint8Array>({ async start(c) {
      c.enqueue(new TextEncoder().encode("first "));
      await between();
      try { c.enqueue(new TextEncoder().encode("second")); c.close(); } catch { /* the Hub hung up */ }
    } }) } as RequestInit));
    expect((await run(async () => {})).status).toBe(200);
    expect(got).toEqual(["first second"]);
    const there = new Promise<void>((resolve) => { started = resolve; });
    const key = hub.store.activeKeys(alice.userId)[0]!.id;
    const res = await run(async () => { await there; await admin(hub, "DELETE", `/api/admin/keys/${key}`); await Bun.sleep(50); });
    expect([res.status, (await res.json() as Json).code]).toEqual([401, "signed_out"]);
    await Bun.sleep(50);
    expect(got.filter((body) => body === "first second")).toHaveLength(1);
  });

  test("a push held open until after its key stopped changes no repository", async () => {
    const hub = makeHub(), alice = await createUser(hub, "alice@example.com"), path = `/git/users/${alice.userId}.git`;
    const git = (args: string[], stdin?: string) => Bun.spawnSync(["git", ...args], { stdin: stdin === undefined ? "ignore" : Buffer.from(stdin), env: { PATH: process.env.PATH, HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@example.com" } }).stdout;
    const work = tempDir();
    git(["init", "--quiet", work]);
    const tree = git(["-C", work, "mktree"], "").toString().trim(), commit = git(["-C", work, "commit-tree", tree, "-m", "x"]).toString().trim();
    const pack = git(["-C", work, "pack-objects", "--stdout"], `${commit}\n${tree}\n`);
    const command = `${"0".repeat(40)} ${commit} refs/heads/main\0 report-status\n`;
    const body = Buffer.concat([Buffer.from(`${(command.length + 4).toString(16).padStart(4, "0")}${command}0000`), pack]);
    const refs = (repo = join("users", `${alice.userId}.git`)) => git(["-C", join(hub.dir, "repos", repo), "for-each-ref"]).toString();
    const push = async (between: () => Promise<unknown>, to = path, key = alice.key) => {
      const stream = new ReadableStream<Uint8Array>({ async start(c) {
        c.enqueue(body.subarray(0, -10));
        await between();
        try { c.enqueue(body.subarray(-10)); c.close(); } catch { /* the Hub hung up */ }
      } });
      const res = await hub.fetch(new Request(`http://hub.local${to}/git-receive-pack`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/x-git-receive-pack-request" }, body: stream, duplex: "half" } as RequestInit));
      await res.text().catch(() => "");
    };
    await push(async () => { await Bun.sleep(50); await admin(hub, "POST", `/api/admin/users/${alice.userId}/reset`); await Bun.sleep(50); });
    await Bun.sleep(200);
    expect(refs()).toBe("");
    // The same push is a good one while the key works.
    alice.key = await acceptInvite(hub, (await admin(hub, "POST", `/api/admin/users/${alice.userId}/reset`)).json.invite.url);
    await push(async () => {});
    expect(refs()).toContain("refs/heads/main");

    // So is a push to everybody's repo that is held open until its sender no longer is an admin.
    const boss = await createUser(hub, "boss@example.com", { role: "admin" }), role = (to: string) => admin(hub, "PATCH", `/api/admin/users/${boss.userId}`, { role: to });
    await push(async () => { await Bun.sleep(50); await role("member"); }, "/git/org/shared.git", boss.key);
    await Bun.sleep(200);
    expect(refs(join("org", "shared.git"))).toBe("");
    await role("admin");
    await push(async () => {}, "/git/org/shared.git", boss.key);
    expect(refs(join("org", "shared.git"))).toContain("refs/heads/main");
  });

  test("a device that is signed out also loses its place in the mesh, and the mesh gets a new token", async () => {
    const hub = makeHub(), alice = await createUser(hub, "alice@example.com");
    const lost = await acceptInvite(hub, (await call(hub, "POST", "/api/me/invites", { key: alice.key })).json.invite.url, "Lost");
    const announce = (key: string, podId: string, currentMeshToken?: string) => call(hub, "POST", "/api/mesh/announce", { key, body: { podId, podName: podId, advertiseUrl: "http://100.64.0.1:4242", currentMeshToken } });
    await announce(alice.key, "pod_kept");
    const before = (await announce(lost, "pod_lost")).json.meshToken as string;
    const lostId = hub.store.activeKeys(alice.userId).find((k) => k.label === "Lost")!.id;
    await call(hub, "DELETE", `/api/me/keys/${lostId}`, { key: alice.key });
    // Not even a device that still has the old token brings it back.
    const after = (await announce(alice.key, "pod_kept", before)).json;
    expect(after.meshToken).not.toBe(before);
    expect(after.peers.map((p: Json) => p.podId)).toEqual(["pod_kept"]);
  });

  test("a computer that is only in the list from before the Hub noted keys does not get the new mesh token, nor one with a key that stopped", async () => {
    const { hub, containerKey, ensure } = await hubWithCloud(), alice = await createUser(hub, "alice@example.com");
    await ensure(alice.key);
    const announce = async (key: string, podId: string) => (await call(hub, "POST", "/api/mesh/announce", { key, body: { podId, podName: podId, advertiseUrl: "http://100.64.0.1:4242" } })).json.peers.map((p: Json) => p.podId).sort();
    const old = () => hub.store.raw.query("INSERT INTO hub_mesh_peers (user_id, pod_id, last_seen_at) VALUES (?, 'pod_stolen', '2026-01-01T00:00:00.000Z')").run(alice.userId);
    old();
    await announce(alice.key, "pod_kept");
    expect(await announce(containerKey(alice.userId), "pod_with_the_containers_key")).toEqual(["pod_kept", "pod_stolen", "pod_with_the_containers_key"]);
    const lost = (await call(hub, "POST", "/api/me/keys", { key: alice.key, body: { label: "Lost" } })).json.apiKey.id as string;
    await call(hub, "DELETE", `/api/me/keys/${lost}`, { key: alice.key });
    await hub.ctx.ensuringPods.get(alice.userId);
    expect(await announce(alice.key, "pod_kept")).toEqual(["pod_kept"]);

    old();
    const { json } = await admin(hub, "POST", `/api/admin/users/${alice.userId}/reset`);
    expect(await announce(await acceptInvite(hub, json.invite.url), "pod_new")).toEqual(["pod_new"]);
  });

  test("a device that is signed out can't go on with the container's key, which it could read there", async () => {
    const { hub, host, containers, containerKey, ensure } = await hubWithCloud(), alice = await createUser(hub, "alice@example.com");
    const add = async (label: string) => {
      const key = (await call(hub, "POST", "/api/me/keys", { key: alice.key, body: { label } })).json.apiKey.key as string;
      return { key, id: hub.store.activeKeys(alice.userId).find((k) => k.label === label)!.id };
    };
    const works = async () => [(await call(hub, "GET", "/api/sync/key", { key: containerKey(alice.userId) })).status, containers()];
    await ensure(alice.key);
    for (const by of ["person", "admin"]) {
      const lost = await add(`Lost ${by}`), read = containerKey(alice.userId);
      await call(hub, "DELETE", by === "person" ? `/api/me/keys/${lost.id}` : `/api/admin/keys/${lost.id}`, { key: by === "person" ? alice.key : hub.adminKey });
      expect((await call(hub, "GET", "/api/sync/key", { key: read })).status).toBe(401);
      await hub.ctx.ensuringPods.get(alice.userId);
      expect(containerKey(alice.userId)).not.toBe(read);
      expect(await works()).toEqual([200, ["running"]]);
    }

    // Also while agents are at work in it, for which a change of settings would wait.
    host.busy = true;
    const thief = await add("Thief"), stolen = containerKey(alice.userId);
    await call(hub, "DELETE", `/api/me/keys/${thief.id}`, { key: alice.key });
    await hub.ctx.ensuringPods.get(alice.userId);
    expect(containerKey(alice.userId)).not.toBe(stolen);
    expect(await works()).toEqual([200, ["running"]]);

    // Also when a container is just starting: the key it is given then is not the last one.
    const lost = await add("Lost while it starts");
    hub.store.syncCloud.updateCloudPodStatus(alice.userId, "error");
    let go = () => {};
    const waiting = new Promise<void>((started) => { host.beforeEnsured = () => new Promise((resolve) => { go = resolve; started(); }); });
    const starting = ensure(alice.key);
    await waiting;
    const read = containerKey(alice.userId);
    await call(hub, "DELETE", `/api/me/keys/${lost.id}`, { key: alice.key });
    host.beforeEnsured = async () => {};
    go();
    expect((await starting).status).toBe(502);
    await hub.ctx.ensuringPods.get(alice.userId);
    expect(containerKey(alice.userId)).not.toBe(read);
    expect(await works()).toEqual([200, ["running"]]);

    // A host that is down keeps the old container for now, but its key has stopped. It gets the new one later, by itself.
    const last = await add("Lost with the host down"), old = containerKey(alice.userId);
    host.down = true;
    await call(hub, "DELETE", `/api/me/keys/${last.id}`, { key: alice.key });
    expect((await me(hub, old)).status).toBe(401);
    await hub.ctx.ensuringPods.get(alice.userId)?.catch(() => {});
    host.down = false;
    await sweepAccounts(hub.ctx);
    await hub.ctx.ensuringPods.get(alice.userId);
    expect(await works()).toEqual([200, ["running"]]);
    expect(hub.store.activeKeys(alice.userId).filter((k) => k.kind === "cloud")).toHaveLength(1);

    // With no device left the container stops too, until the person is back.
    await admin(hub, "DELETE", `/api/admin/keys/${hub.store.activeKeys(alice.userId).find((k) => k.kind === "device")!.id}`);
    await Bun.sleep(20);
    expect(await works()).toEqual([401, ["stopped"]]);
  });

  test("a container that was just restarting does not outlive a reset, and one without a key gets a new one", async () => {
    const { hub, host, containers, containerKey, ensure } = await hubWithCloud(), alice = await createUser(hub, "alice@example.com");
    await ensure(alice.key);
    const reset = async () => (await admin(hub, "POST", `/api/admin/users/${alice.userId}/reset`)).json.invite.url as string;
    for (const lostAnswer of [false, true]) {
      let go = () => {};
      const waiting = new Promise<void>((started) => { host.beforeRestarted = () => new Promise((resolve) => { go = resolve; started(); }); });
      const real = hub.ctx.fetch;
      if (lostAnswer) hub.ctx.fetch = async (req) => { const res = await real(req); if (req.url.endsWith("/restart")) throw new Error("connection lost"); return res; };
      const restarting = call(hub, "POST", "/api/cloud/pod/restart", { key: alice.key });
      await waiting;
      const invite = await reset();
      go();
      expect((await restarting).status).toBe(502);
      if (lostAnswer) { await sweepAccounts(hub.ctx); await Bun.sleep(20); }
      expect(containers()).toEqual(["stopped"]);
      hub.ctx.fetch = real;
      alice.key = await acceptInvite(hub, invite);
      await hub.ctx.ensuringPods.get(alice.userId);
      expect(containers()).toEqual(["running"]);
    }
    host.beforeRestarted = async () => {};
    expect((await call(hub, "POST", "/api/cloud/pod/restart", { key: alice.key })).status).toBe(200);
    await reset();
    // An admin starts it again before she is back. It does not come up with the key that stopped.
    expect((await admin(hub, "POST", `/api/admin/cloud/pods/${alice.userId}/restart`)).status).toBe(200);
    expect((await me(hub, containerKey(alice.userId))).status).toBe(200);
  });

  test("a reset signs out every device, keeps the data, and is in the log of the person", async () => {
    const { hub, containers, containerKey, ensure } = await hubWithCloud(), alice = await createUser(hub, "alice@example.com");
    const boss = await createUser(hub, "boss@example.com", { role: "admin" });
    await putFile(hub, alice.key, "a.txt", "hers");
    expect((await ensure(alice.key)).status).toBe(201);
    const oldContainerKey = containerKey(alice.userId);
    expect((await call(hub, "POST", `/api/admin/users/${alice.userId}/reset`, { key: alice.key })).status).toBe(403);
    const reset = await call(hub, "POST", `/api/admin/users/${alice.userId}/reset`, { key: boss.key });
    expect(reset.text).not.toContain("hk_");
    for (const key of [alice.key, oldContainerKey]) expect(await me(hub, key)).toMatchObject({ status: 401, json: { code: "account_reset" } });
    expect(containers()).toEqual(["stopped"]);

    const key = await acceptInvite(hub, reset.json.invite.url, "New Mac");
    expect((await call(hub, "GET", "/api/sync/files/content?namespace=workspace&path=a.txt", { key })).text).toBe("hers");
    expect(await log(hub, key)).toContainEqual(expect.objectContaining({ actor: "boss@example.com", action: expect.stringContaining("Reset the account") }));
    // The container comes back by itself, with a key that works.
    await hub.ctx.ensuringPods.get(alice.userId);
    expect(containers()).toEqual(["running"]);
    expect(containerKey(alice.userId)).not.toBe(oldContainerKey);
    expect((await me(hub, containerKey(alice.userId))).status).toBe(200);
  });
});

describe("leaving", () => {
  test("disabling stops the keys, what they have open, the container, the webhooks and the public links at once", async () => {
    const { hub, containers, containerKey, ensure } = await hubWithCloud(), alice = await createUser(hub, "alice@example.com");
    await ensure(alice.key);
    const clip = new FormData();
    clip.set("meta", JSON.stringify({ title: "Mine" }));
    clip.set("video", new Blob([new Uint8Array([1, 2])]), "v.webm");
    const watch = new URL((await call(hub, "POST", "/api/clips", { key: alice.key, body: clip })).json.clip.watchUrl).pathname;
    expect((await call(hub, "GET", watch)).status).toBe(200);
    const key = containerKey(alice.userId);
    const off = await admin(hub, "POST", `/api/admin/users/${alice.userId}/disable`);
    expect(Math.abs(Date.parse(off.json.deleteAt) - Date.now() - KEEP_DISABLED_MS)).toBeLessThan(60_000);
    expect(containers()).toEqual(["stopped"]);
    for (const k of [alice.key, key]) expect(await me(hub, k)).toMatchObject({ status: 401, json: { code: "account_disabled" } });
    for (const path of [watch, `${watch}/video`]) expect((await call(hub, "GET", path)).status).toBe(404);
    for (const action of ["provision", "restart"]) expect((await admin(hub, "POST", `/api/admin/cloud/pods/${alice.userId}/${action}`)).status).toBeGreaterThanOrEqual(400);
    expect(containers()).toEqual(["stopped"]);
    expect((await admin(hub, "POST", `/api/admin/users/${alice.userId}/reset`)).status).toBe(409);

    // Enabled again: the old keys stay stopped, the data is there.
    const on = await admin(hub, "POST", `/api/admin/users/${alice.userId}/enable`);
    expect((await me(hub, alice.key)).status).toBe(401);
    expect((await me(hub, await acceptInvite(hub, on.json.invite.url))).status).toBe(200);
    expect((await call(hub, "GET", watch)).status).toBe(200);
    expect(hub.store.getUser(alice.userId)?.deleteAt).toBeNull();
  });

  test("an answer that is still streaming, and an open socket, end with the key", async () => {
    let stopped = false;
    const endless = () => new Response(new ReadableStream({
      async pull(c) { await Bun.sleep(5); if (!stopped) c.enqueue(new TextEncoder().encode("data: {}\n\n")); },
      cancel() { stopped = true; },
    }), { headers: { "content-type": "text/event-stream" } });
    const hub = makeHub({ publicUrl: undefined, finishAnswersMs: 50, upstreamKeys: { openai: "sk" }, upstreamBases: { openai: "http://openai.fake" }, fetch: async (req) => req.url.includes("/agent/pods/") ? Response.json({ ok: true }) : endless() });
    const alice = await createUser(hub, "alice@example.com");
    const pod = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req, srv) => srv.upgrade(req) ? undefined : new Response("no", { status: 400 }), websocket: { open(ws) { ws.send("hello"); }, message() {} } });
    cleanups.push(() => pod.stop(true));
    const host = hub.store.syncCloud.createCloudHost({ region: "r1", label: "R", endpointUrl: `http://127.0.0.1:${pod.port}`, agentToken: "agent-token" });
    hub.store.syncCloud.upsertCloudPod({ userId: alice.userId, hostId: host.id, region: "r1", containerName: "c", ownerToken: "owner-token", hubApiKey: "hk_container", status: "running" });
    const server = hub.listen(0);

    const res = await fetch(`${hub.ctx.publicUrl}/proxy/llm/openai/v1/responses`, { method: "POST", headers: { authorization: `Bearer ${alice.key}` }, body: "{}" });
    const reader = res.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/pods/me/ws?token=${alice.key}`);
    await new Promise((resolve) => ws.addEventListener("message", resolve, { once: true }));
    const closed = new Promise<number>((resolve) => ws.addEventListener("close", (ev) => resolve(ev.code), { once: true }));

    await admin(hub, "POST", `/api/admin/users/${alice.userId}/disable`);
    const rest = (async () => { while (!(await reader.read()).done); return "ended"; })().catch(() => "cut");
    expect(["cut", "ended"]).toContain(await Promise.race([rest, Bun.sleep(3000).then(() => "still open")]));
    expect(await Promise.race([closed, Bun.sleep(3000).then(() => "still open")])).toBe(1008);
    // The vendor gets a moment to say what the answer used, and no more than that.
    for (let i = 0; i < 100 && !stopped; i++) await Bun.sleep(20);
    expect(stopped).toBe(true);
  }, 15_000);

  test("a host that is down does not hold up disabling: the Hub tries the container again", async () => {
    const { hub, host, containers, ensure } = await hubWithCloud(), alice = await createUser(hub, "alice@example.com");
    await ensure(alice.key);
    host.down = true;
    const off = await admin(hub, "POST", `/api/admin/users/${alice.userId}/disable`);
    expect([off.status, off.json.containerError]).toEqual([200, expect.stringContaining("connect refused")]);
    expect((await me(hub, alice.key)).status).toBe(401);
    await sweepAccounts(hub.ctx);
    expect(containers()).toEqual(["running"]);
    host.down = false;
    await sweepAccounts(hub.ctx);
    expect(containers()).toEqual(["stopped"]);
  });

  test("a container the Hub was told to forget is stopped when its host is back, and a new one there is not", async () => {
    const { hub, host, containers, ensure } = await hubWithCloud(), alice = await createUser(hub, "alice@example.com");
    const forget = () => admin(hub, "DELETE", `/api/admin/cloud/pods/${alice.userId}?forget=1`);
    await ensure(alice.key);
    host.down = true;
    await forget();
    await admin(hub, "POST", `/api/admin/users/${alice.userId}/disable`);
    await sweepAccounts(hub.ctx);
    expect(containers()).toEqual(["running"]);
    host.down = false;
    await sweepAccounts(hub.ctx);
    expect(containers()).toEqual(["stopped"]);
    expect(hub.store.syncCloud.forgottenPods()).toEqual([]);

    const key = await acceptInvite(hub, (await admin(hub, "POST", `/api/admin/users/${alice.userId}/enable`)).json.invite.url);
    await ensure(key);
    await forget();
    expect((await ensure(key)).status).toBe(201);
    await sweepAccounts(hub.ctx);
    expect(containers()).toEqual(["running"]);
  });

  test("a container that was just starting does not outlive the account", async () => {
    const { hub, host, containers, ensure } = await hubWithCloud(), alice = await createUser(hub, "alice@example.com");
    let go = () => {};
    const waiting = new Promise<void>((started) => { host.beforeEnsured = () => new Promise((resolve) => { go = resolve; started(); }); });
    const ensuring = ensure(alice.key);
    await waiting;
    await admin(hub, "POST", `/api/admin/users/${alice.userId}/disable`);
    go();
    expect((await ensuring).status).toBe(502);
    expect(containers()).toEqual(["stopped"]);
    expect(hub.store.syncCloud.getCloudPodByUser(alice.userId)?.status).toBe("stopped");
  });

  test("the data stays 30 days, then all of it goes, and nothing of anybody else", async () => {
    const { hub, docker, root, ensure } = await hubWithCloud(), alice = await createUser(hub, "alice@example.com"), bob = await createUser(hub, "bob@example.com");
    await putFile(hub, alice.key, "old.txt", "first version");
    await putFile(hub, alice.key, "old.txt", "only hers", 1);
    for (const { key } of [alice, bob]) await putFile(hub, key, "same.txt", "the same");
    const clip = new FormData();
    clip.set("video", new Blob([new Uint8Array([1])]), "v.webm");
    await call(hub, "POST", "/api/clips", { key: alice.key, body: clip });
    await call(hub, "POST", "/api/issues", { key: alice.key, body: { kind: "helm_bug", severity: "low", title: "Hers", description: "" } });
    await call(hub, "POST", "/api/webhooks", { key: alice.key, body: { name: "PRs", kind: "github" } });
    hub.store.logUsage({ userId: alice.userId, kind: "llm", provider: "p", model: "m", inputTokens: 5, outputTokens: 5, audioSeconds: 0, estimatedCostUsd: 1 });
    await ensure(alice.key);
    // A container from before all its files were outside it, which the host keeps beside the new one.
    docker.containers.set(`helm-pod-${alice.userId.toLowerCase()}-old`, { running: false, label: "", args: [], env: "" });
    writeFileSync(join(root, "efs", alice.userId, "workspace", "notes.md"), "hers");
    const blobs = () => (readdirSync(join(hub.dir, "sync-blobs"), { recursive: true }) as string[]).filter((f) => f.includes("/")).length;
    // With the version the Hub keeps of what she replaced.
    expect(blobs()).toBe(3);

    await admin(hub, "POST", `/api/admin/users/${alice.userId}/disable`);
    await sweepAccounts(hub.ctx, Date.now() + KEEP_DISABLED_MS - 60_000);
    expect(hub.store.getUser(alice.userId)).not.toBeNull();
    expect(blobs()).toBe(3);
    await sweepAccounts(hub.ctx, Date.now() + KEEP_DISABLED_MS + 60_000);
    expect(hub.store.getUser(alice.userId)).toBeNull();
    const tables = (hub.store.raw.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'hub_%'").all() as { name: string }[]).map((t) => t.name);
    const left = tables.filter((name) => (hub.store.raw.query(`PRAGMA table_info(${name})`).all() as { name: string }[]).some((c) => c.name === "user_id")
      && (hub.store.raw.query(`SELECT COUNT(*) AS n FROM ${name} WHERE user_id = ?`).get(alice.userId) as { n: number }).n > 0);
    // What was spent, under an id that names nobody, and what was done to the account.
    expect(left.sort()).toEqual(["hub_audit_log", "hub_usage_logs"]);
    expect(readdirSync(join(hub.dir, "clips"))).toEqual([]);
    expect(existsSync(join(hub.dir, "repos", "users", `${alice.userId}.git`))).toBe(false);
    expect([docker.containers.size, existsSync(join(root, "pods", alice.userId)), existsSync(join(root, "efs", alice.userId))]).toEqual([0, false, false]);
    expect(blobs()).toBe(1);
    expect((await call(hub, "GET", "/api/sync/files/content?namespace=workspace&path=same.txt", { key: bob.key })).text).toBe("the same");
    expect((await admin(hub, "GET", "/api/admin/audit")).json.entries[0]).toMatchObject({ actor: "Helm Hub", action: "Deleted the disabled account and its data", user: "alice@example.com" });
  });

  test("an admin can delete at once; when the cloud host does not answer, the account stays due and is deleted later", async () => {
    const { hub, docker, host, ensure } = await hubWithCloud(), alice = await createUser(hub, "alice@example.com");
    await ensure(alice.key);
    host.down = true;
    const res = await admin(hub, "DELETE", `/api/admin/users/${alice.userId}`);
    expect([res.status, res.json.error]).toEqual([502, expect.stringContaining("connect refused")]);
    expect((await me(hub, alice.key)).status).toBe(401);
    host.down = false;
    await sweepAccounts(hub.ctx);
    expect([hub.store.getUser(alice.userId), docker.containers.size]).toEqual([null, 0]);
    const bob = await createUser(hub, "bob@example.com");
    expect((await admin(hub, "DELETE", `/api/admin/users/${bob.userId}`)).status).toBe(200);
    expect(hub.store.getUser(bob.userId)).toBeNull();
  });

  test("the files of a container that was deleted or forgotten before go with the account, from every host", async () => {
    const { hub, host, root, ensure } = await hubWithCloud(), path = "/api/admin/cloud/hosts";
    for (const forget of [false, true]) {
      const alice = await createUser(hub, `alice-${forget}@example.com`), files = join(root, "pods", alice.userId);
      await ensure(alice.key);
      host.down = forget;
      expect((await admin(hub, "DELETE", `/api/admin/cloud/pods/${alice.userId}${forget ? "?forget=1" : ""}`)).status).toBe(200);
      expect(existsSync(join(files, "pod.env"))).toBe(true);
      // The Hub does not let go of the host either, without being told to.
      const hostId = hub.store.syncCloud.listCloudHosts()[0]!.id;
      const kept = await admin(hub, "DELETE", `${path}/${hostId}`);
      expect([kept.status, kept.json.canForget, kept.json.error]).toEqual([409, true, expect.stringContaining(`alice-${forget}@example.com`)]);
      host.down = true;
      expect((await admin(hub, "DELETE", `/api/admin/users/${alice.userId}`)).status).toBe(502);
      expect(hub.store.getUser(alice.userId)).not.toBeNull();
      host.down = false;
      await sweepAccounts(hub.ctx);
      expect([hub.store.getUser(alice.userId), existsSync(files)]).toEqual([null, false]);
    }
    // A host that is gone for good does not keep an account from being deleted.
    const bob = await createUser(hub, "bob@example.com"), hostId = hub.store.syncCloud.listCloudHosts()[0]!.id;
    await ensure(bob.key);
    host.down = true;
    await admin(hub, "DELETE", `/api/admin/cloud/pods/${bob.userId}?forget=1`);
    expect((await admin(hub, "DELETE", `${path}/${hostId}?forget=1`)).status).toBe(200);
    expect((await admin(hub, "GET", "/api/admin/audit")).json.entries[0]).toMatchObject({ action: "Removed a cloud host", detail: expect.stringContaining("bob@example.com") });
    expect((await admin(hub, "DELETE", `/api/admin/users/${bob.userId}`)).status).toBe(200);
  });

  test("an account can't be enabled while it is being deleted, and is safe once it is enabled", async () => {
    const { hub, host, containers, ensure } = await hubWithCloud(), alice = await createUser(hub, "alice@example.com");
    const path = `/api/admin/users/${alice.userId}`, later = Date.now() + KEEP_DISABLED_MS + 60_000;
    await ensure(alice.key);
    await admin(hub, "POST", `${path}/disable`);
    let answer = (_: "deleted" | "failed") => {};
    const asked = () => new Promise<void>((resolve) => {
      host.beforeRemoved = () => new Promise((ok, no) => { answer = (how) => how === "deleted" ? ok() : no(new Error("disk is busy")); resolve(); });
    });
    let waiting = asked();
    let sweep = sweepAccounts(hub.ctx, later);
    await waiting;
    const early = await admin(hub, "POST", `${path}/enable`);
    expect([early.status, early.json.error, early.json.invite]).toEqual([409, expect.stringContaining("being deleted right now"), undefined]);
    answer("failed");
    await sweep;
    host.beforeRemoved = async () => {};

    // It did not work out, and the admin changed their mind.
    const on = await admin(hub, "POST", `${path}/enable`);
    expect(on.status).toBe(200);
    await sweepAccounts(hub.ctx, later);
    const key = await acceptInvite(hub, on.json.invite.url);
    expect((await me(hub, key)).status).toBe(200);
    await hub.ctx.ensuringPods.get(alice.userId);
    expect(containers()).toEqual(["running"]);

    // One whose turn comes after a slow one, and who was enabled meanwhile, stays.
    const bob = await createUser(hub, "bob@example.com");
    for (const { userId } of [alice, bob]) await admin(hub, "POST", `/api/admin/users/${userId}/disable`);
    waiting = asked();
    sweep = sweepAccounts(hub.ctx, later);
    await waiting;
    expect((await admin(hub, "POST", `/api/admin/users/${bob.userId}/enable`)).status).toBe(200);
    answer("deleted");
    await sweep;
    expect([hub.store.getUser(alice.userId), hub.store.getUser(bob.userId)?.disabled]).toEqual([null, false]);
  });
});

describe("how far an admin reaches", () => {
  test("only the server's own key says where containers, and so people's keys, go", async () => {
    const { hub } = await hubWithCloud(), boss = await createUser(hub, "boss@example.com", { role: "admin" });
    const as = (method: string, path: string, body: unknown) => call(hub, method, path, { key: boss.key, body });
    const mine = { region: "x1", label: "Mine", endpointUrl: "http://boss.test", agentToken: "boss-token" };
    expect((await as("POST", "/api/admin/cloud/hosts", mine)).status).toBe(403);
    const id = hub.store.syncCloud.listCloudHosts()[0]!.id;
    for (const body of [{ endpointUrl: mine.endpointUrl }, { agentToken: mine.agentToken }]) expect((await as("PATCH", `/api/admin/cloud/hosts/${id}`, body)).status).toBe(403);
    expect(hub.store.syncCloud.getCloudHost(id)?.endpointUrl).toBe("http://agent.test");
    expect((await as("PATCH", `/api/admin/cloud/hosts/${id}`, { label: "Mine" })).status).toBe(200);
  });

  test("an admin's container is no admin", async () => {
    const { hub, ensure, containerKey } = await hubWithCloud(), boss = await createUser(hub, "boss@example.com", { role: "admin" });
    await ensure(boss.key);
    expect((await call(hub, "GET", "/api/admin/users", { key: boss.key })).status).toBe(200);
    expect((await call(hub, "GET", "/api/admin/users", { key: containerKey(boss.userId) })).status).toBe(403);
    expect((await me(hub, containerKey(boss.userId))).json.role).toBe("member");
    // Nor can it get itself a key that is one, or sign out the person's devices.
    const mine = hub.store.activeKeys(boss.userId).find((k) => k.kind === "device")!.id;
    for (const [method, path] of [["POST", "/api/me/keys"], ["POST", "/api/me/invites"], ["PATCH", `/api/me/keys/${mine}`], ["DELETE", `/api/me/keys/${mine}`]] as const) {
      expect((await call(hub, method, path, { key: containerKey(boss.userId), body: { label: "x" } })).status).toBe(403);
    }
    expect((await me(hub, boss.key)).json.role).toBe("admin");
  });

  test("a deleted container's key stops, and one whose host does not answer is not called deleted", async () => {
    const { hub, host, ensure, containerKey } = await hubWithCloud(), alice = await createUser(hub, "alice@example.com");
    await ensure(alice.key);
    const key = containerKey(alice.userId), path = `/api/admin/cloud/pods/${alice.userId}`;
    host.down = true;
    expect((await admin(hub, "DELETE", path)).status).toBe(502);
    expect(hub.store.syncCloud.getCloudPodByUser(alice.userId)).not.toBeNull();
    expect((await admin(hub, "DELETE", `${path}?forget=1`)).status).toBe(200);
    expect((await me(hub, key)).status).toBe(401);
    expect((await me(hub, alice.key)).status).toBe(200);
  });

  test("a page from somebody's container can't act as the Hub", async () => {
    const { hub, ensure } = await hubWithCloud({ upstream: async () => new Response("<script>steal()</script>", { headers: { "content-type": "text/html", "set-cookie": "a=b" } }) });
    const alice = await createUser(hub, "alice@example.com");
    await ensure(alice.key);
    const page = await call(hub, "GET", `/pods/me/page.html?token=${alice.key}`);
    expect(page.text).toContain("steal()");
    expect(page.headers.get("content-security-policy")).toContain("sandbox");
    expect(page.headers.get("content-security-policy")).not.toContain("allow-same-origin");
    expect(page.headers.get("set-cookie")).toBeNull();
  });

  test("nothing that somebody uploaded, or a provider answered, runs as the Hub", async () => {
    const page = "<script>steal()</script>", html = { "content-type": "text/html", "content-security-policy": "frame-ancestors 'none'" };
    const hub = makeHub({ upstreamKeys: { openai: "sk" }, upstreamBases: { openai: "http://openai.fake" }, fetch: async () => new Response(page, { headers: html }) });
    const alice = await createUser(hub, "alice@example.com");
    const upload = (mimeType: string) => {
      const clip = new FormData();
      clip.set("meta", JSON.stringify({ mimeType }));
      clip.set("video", new Blob([page]), "v.webm");
      return call(hub, "POST", "/api/clips", { key: alice.key, body: clip });
    };
    for (const type of ["text/html", "image/svg+xml", "video/webm+html"]) expect((await upload(type)).status).toBe(400);
    const watch = new URL((await upload("video/webm;codecs=vp9,opus")).json.clip.watchUrl).pathname;
    // One from before the Hub looked at the type.
    hub.store.raw.query("UPDATE hub_clips SET mime_type = 'text/html'").run();
    const video = await call(hub, "GET", `${watch}/video`);
    expect([video.status, video.headers.get("content-type"), video.headers.get("content-security-policy")]).toEqual([200, "video/webm", "sandbox"]);
    const answer = await call(hub, "POST", `/proxy/llm/openai/v1/responses?key=${alice.key}`, { body: { model: "m" } });
    expect([answer.text, answer.headers.get("content-security-policy")]).toEqual([page, "sandbox"]);
    // The Hub's own pages do run.
    for (const path of ["/dashboard", "/join", watch]) expect((await call(hub, "GET", path)).headers.get("content-security-policy")).toContain("script-src 'unsafe-inline'");
  });

  test("whatever an admin changes is in the audit log, which only admins read whole", async () => {
    const { hub } = await hubWithCloud(), boss = await createUser(hub, "boss@example.com", { role: "admin" }), alice = await createUser(hub, "alice@example.com");
    const as = (method: string, path: string, body?: unknown) => call(hub, method, path, { key: boss.key, body });
    const count = () => (hub.store.raw.query("SELECT COUNT(*) AS n FROM hub_audit_log").get() as { n: number }).n;
    const hostId = hub.store.syncCloud.listCloudHosts()[0]!.id;
    const provider = { slug: "or", name: "OR", type: "openai_compatible", config: { baseUrl: "https://ai.example.com/v1", apiKey: "sk-secret" } };
    const issue = (await call(hub, "POST", "/api/issues", { key: alice.key, body: { kind: "helm_bug", severity: "low", title: "Hers", description: "" } })).json.issue;
    // Her report stays hers, also when an admin sends one with its id.
    expect((await as("POST", "/api/issues", { ...issue, title: "Mine now" })).status).toBe(409);
    const changes: [string, string, unknown?][] = [
      ["PATCH", `/api/issues/${issue.id}`, { status: "resolved" }],
      ["POST", "/api/admin/providers", provider],
      ["PATCH", "/api/admin/providers/or", { name: "Other" }],
      ["DELETE", "/api/admin/providers/or"],
      ["PUT", "/api/admin/template", { name: "T", version: "1.0.0" }],
      ["DELETE", "/api/admin/template"],
      ["PATCH", `/api/admin/users/${alice.userId}`, { role: "admin" }],
      ["PATCH", `/api/admin/cloud/hosts/${hostId}`, { enabled: false }],
      ["DELETE", `/api/admin/cloud/hosts/${hostId}`],
    ];
    for (const [method, path, body] of changes) {
      const before = count();
      const res = await as(method, path, body);
      expect([path, res.status < 300, count() - before]).toEqual([path, true, 1]);
    }
    // One that fails is no change.
    const before = count();
    await as("PATCH", "/api/admin/users/usr_none", { role: "admin" });
    expect(count()).toBe(before);
    const all = await as("GET", "/api/admin/audit");
    expect(all.json.entries.every((e: Json) => !/^(POST|PUT|PATCH|DELETE) /.test(e.action))).toBe(true);
    expect(all.text).toContain("https://ai.example.com/v1");
    expect(all.text).not.toContain("sk-secret");
    expect((await log(hub, alice.key))[0]).toMatchObject({ actor: "boss@example.com", action: "Changed the account", detail: "role: admin" });
    await as("PATCH", `/api/admin/users/${alice.userId}`, { role: "member" });
    expect((await call(hub, "GET", "/api/admin/audit", { key: alice.key })).status).toBe(403);
  });
});

test("a Hub from before: every key and account stays, and who was disabled then is not deleted", async () => {
  const dir = tempDir(), db = new Database(join(dir, "hub.db"), { create: true }), then = "2026-01-01T00:00:00.000Z";
  for (const m of HUB_MIGRATIONS.filter((m) => m.version <= 13)) db.exec(m.sql);
  db.exec("PRAGMA user_version = 13");
  for (const [id, disabled] of [["usr_a", 0], ["usr_b", 1]] as const) {
    db.query("INSERT INTO hub_users (id, email, name, role, webhook_token, disabled, created_at, updated_at) VALUES (?, ?, ?, 'admin', ?, ?, ?, ?)").run(id, `${id}@example.com`, id, id, disabled, then, then);
  }
  for (const [id, label, key] of [["key_1", "initial", "hk_old"], ["key_2", "", "my-own-key"], ["key_3", "cloud-pod-ap-south-1", "hk_cloud"]] as const) {
    db.query("INSERT INTO hub_api_keys (id, user_id, label, key_prefix, key_hash, created_at) VALUES (?, 'usr_a', ?, 'x', ?, ?)").run(id, label, sha256Hex(key), then);
  }
  // Two hosts, one with the container she has, one with files of a container that was deleted.
  for (const region of ["ap-south-1", "eu-west-1", "us-east-1"]) db.query("INSERT INTO hub_cloud_hosts (id, region, label, endpoint_url, agent_token, created_at, updated_at) VALUES (?1, ?1, ?1, 'http://' || ?1, 'token', ?2, ?2)").run(region, then);
  db.query("INSERT INTO hub_cloud_pods (id, user_id, host_id, region, container_name, owner_token, status, created_at, updated_at) VALUES ('p', 'usr_a', 'us-east-1', 'us-east-1', 'c', 't', 'running', ?1, ?1)").run(then);
  db.close();
  const asked: string[] = [];
  const hub = makeHub({ dataDir: dir, fetch: async (req) => { asked.push(`${req.method} ${new URL(req.url).pathname}`); return Response.json({ ok: true }); } });
  expect(hub.store.syncCloud.hostsWithFiles("usr_a").map((h) => h.id).sort()).toEqual(["ap-south-1", "us-east-1"]);
  for (const key of ["hk_old", "my-own-key", "hk_cloud"]) expect((await me(hub, key)).status).toBe(200);
  await sweepAccounts(hub.ctx, Date.now() + 10 * KEEP_DISABLED_MS);
  await Bun.sleep(20);
  // A container waits for its next use before it is made anew.
  expect(asked).toEqual([]);
  expect(hub.store.getUser("usr_b")).toMatchObject({ disabled: true, deleteAt: null });
  // The update marks every container as stopped, to have it set up again. It still runs, so disabling has to stop it.
  expect(hub.store.syncCloud.getCloudPodByUser("usr_a")?.status).toBe("stopped");
  await admin(hub, "POST", "/api/admin/users/usr_a/disable");
  expect(asked).toEqual(["POST /agent/pods/usr_a/stop"]);
  // Nor does a restart of one do: its host has to be told everything about it.
  await admin(hub, "POST", "/api/admin/users/usr_a/enable");
  hub.store.raw.exec("UPDATE hub_cloud_pods SET hub_api_key = ''");
  issueApiKey(hub.store, "usr_a", "cloud-pod-us-east-1", "cloud");
  expect((await admin(hub, "POST", "/api/admin/cloud/pods/usr_a/restart")).json.pod.status).toBe("running");
  expect(asked.slice(1)).toEqual(["POST /agent/pods/ensure"]);
});

test("a Hub that has synced files and Cloud Pods already: a container goes on with the key it has", async () => {
  const dir = tempDir(), db = new Database(join(dir, "hub.db"), { create: true }), then = "2026-12-30T00:00:00.000Z";
  for (const m of HUB_MIGRATIONS.filter((m) => m.version <= 15)) db.exec(m.sql);
  db.exec("PRAGMA user_version = 15");
  db.query("INSERT INTO hub_users (id, email, name, role, webhook_token, created_at, updated_at) VALUES ('usr_a', 'a@example.com', 'A', 'admin', 'w', ?1, ?1)").run(then);
  db.query("INSERT INTO hub_api_keys (id, user_id, label, key_prefix, key_hash, created_at) VALUES ('key_1', 'usr_a', 'cloud-pod-us-east-1', 'hk_cloud', ?, ?)").run(sha256Hex("hk_cloud"), then);
  db.query("INSERT INTO hub_cloud_hosts (id, region, label, endpoint_url, agent_token, created_at, updated_at) VALUES ('h', 'us-east-1', 'East', 'http://h', 'token', ?1, ?1)").run(then);
  db.query("INSERT INTO hub_cloud_pods (id, user_id, host_id, region, container_name, owner_token, hub_api_key, status, created_at, updated_at) VALUES ('p', 'usr_a', 'h', 'us-east-1', 'c', 't', 'hk_cloud', 'running', ?1, ?1)").run(then);
  db.close();
  const sent: Json[] = [];
  const hub = makeHub({ dataDir: dir, fetch: async (req) => { if (req.url.endsWith("/ensure")) sent.push(await req.json() as Json); return Response.json({ ok: true }); } });
  expect(hub.store.getUser("usr_a")?.accountAccess).toBe("any");
  await sweepAccounts(hub.ctx);
  expect(hub.store.syncCloud.getCloudPodByUser("usr_a")).toMatchObject({ status: "running", hubApiKey: "hk_cloud" });
  // The container is no admin from now on, though its person is.
  expect((await me(hub, "hk_cloud")).json).toMatchObject({ role: "member" });
  expect((await call(hub, "POST", "/api/admin/cloud/pods/usr_a/provision", { key: hub.adminKey })).status).toBe(200);
  expect(sent).toMatchObject([{ hubApiKey: "hk_cloud" }]);
});

test("a Hub from before: a container's old key, which synced to its person's computers, goes on as theirs when the container gets a new one", async () => {
  const dir = tempDir(), db = new Database(join(dir, "hub.db"), { create: true }), then = "2026-01-01T00:00:00.000Z";
  for (const m of HUB_MIGRATIONS.filter((m) => m.version <= 14)) db.exec(m.sql);
  db.exec("PRAGMA user_version = 14");
  db.query("INSERT INTO hub_users (id, email, name, role, webhook_token, created_at, updated_at) VALUES ('usr_a', 'a@example.com', 'A', 'admin', 'w', ?1, ?1)").run(then);
  // The computer had a key of its own, and has had the container's since the two synced.
  for (const [id, label, key] of [["key_1", "initial", "hk_own"], ["key_2", "cloud-pod-us-east-1", "hk_cloud"]] as const) {
    db.query("INSERT INTO hub_api_keys (id, user_id, label, key_prefix, key_hash, created_at) VALUES (?, 'usr_a', ?, ?, ?, ?)").run(id, label, key.slice(0, 10), sha256Hex(key), then);
  }
  db.query("INSERT INTO hub_cloud_hosts (id, region, label, endpoint_url, agent_token, created_at, updated_at) VALUES ('h', 'us-east-1', 'East', 'http://h', 'token', ?1, ?1)").run(then);
  db.query("INSERT INTO hub_cloud_pods (id, user_id, host_id, region, container_name, owner_token, status, created_at, updated_at) VALUES ('p', 'usr_a', 'h', 'us-east-1', 'c', 't', 'running', ?1, ?1)").run(then);
  db.close();
  const sent: Json[] = [];
  const hub = makeHub({ dataDir: dir, fetch: async (req) => { if (req.url.endsWith("/ensure")) sent.push(await req.json() as Json); return Response.json({ ok: true }); } });
  const computer = "hk_cloud";
  expect((await me(hub, computer)).json.role).toBe("admin");
  // What the upgrade notes ask for: each computer gets a link of its own.
  expect((await call(hub, "POST", "/api/me/invites", { key: computer })).status).toBe(201);

  for (let i = 0; i < 2; i++) expect((await call(hub, "POST", "/api/cloud/pod/ensure", { key: computer })).status).toBe(200);
  const container = sent[0]!.hubApiKey as string;
  expect([container === computer, sent[1]!.hubApiKey === container]).toEqual([false, true]);
  expect((await me(hub, computer)).status).toBe(200);
  expect((await me(hub, container)).json.role).toBe("member");
  const keys = (await call(hub, "GET", "/api/me/keys", { key: computer })).json.keys as Json[];
  expect(keys.map((k) => [k.kind, k.label])).toEqual([["device", "initial"], ["device", "Shared with the old container (cloud-pod-us-east-1)"], ["cloud", "cloud-pod-us-east-1"]]);

  // With computers that have keys of their own, the shared one can go.
  expect((await call(hub, "DELETE", "/api/me/keys/key_2", { key: "hk_own" })).status).toBe(200);
  expect([(await me(hub, computer)).status, (await me(hub, "hk_own")).status]).toEqual([401, 200]);
});
