import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpLogEntry } from "@helm/protocol";
import { createCloudAgentServer } from "../cloud-agent/server";
import { CLOUD_AGENT_TOKEN_HEADER, selectBestCloudHost } from "../routes/cloud";
import { S3BlobStore } from "../blob-store";
import { HUB_MIGRATIONS, HubStore } from "../db";
import { createHubServer, type HubServer } from "../server";
import { FakePodman } from "./fake-podman";
import { createUser as newUser } from "./helpers";

const dirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    await fn().catch(() => undefined);
  }
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function sampleOp(podId: string, seq: number): OpLogEntry {
  const h = "a".repeat(64);
  const g = "0".repeat(64);
  return {
    seq,
    podId: podId as OpLogEntry["podId"],
    hlc: `173000000000${seq}.0000.${podId}` as OpLogEntry["hlc"],
    opId: `op_01J0000000000000000000000${seq}` as OpLogEntry["opId"],
    kind: "upsert",
    entityId: `task_01J0000000000000000000000${seq}`,
    payload: { title: `Task ${seq}` },
    prevHash: g,
    hash: h,
  };
}

async function createUser(hub: HubServer, email: string, name = "Test User") {
  const { userId, key } = await newUser(hub, email, { name });
  return { user: { id: userId, email }, apiKey: { key } };
}

const sha256 = (content: string | Uint8Array) => createHash("sha256").update(content).digest("hex");
/** What an upload of `content` in place of version `expectedVersion` has to say. */
const upload = (content: string | Uint8Array, expectedVersion = 0) => `&expectedVersion=${expectedVersion}&sha256=${sha256(content)}`;

test("a database of version 13 goes through 14 and 15: synced files and Cloud Pods stay, and pods are set up again when used", () => {
  const file = join(tempDir("helm-hub-migrate-"), "hub.db"), raw = new Database(file, { create: true }), at = "2026-12-25T10:00:00.000Z";
  const schema = (db: Database) => db.query("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
  const insert = (table: string, row: Record<string, string | number>) =>
    raw.run(`INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, Object.values(row));
  expect(HUB_MIGRATIONS.map((m) => m.version)).toEqual(HUB_MIGRATIONS.map((_, i) => i + 1));
  for (const m of HUB_MIGRATIONS.filter((m) => m.version <= 13)) raw.exec(m.sql);
  raw.exec("PRAGMA user_version = 13");
  insert("hub_users", { id: "usr_1", email: "a@b.test", name: "A", role: "member", webhook_token: "wh_1", created_at: at, updated_at: at });
  insert("hub_cloud_hosts", { id: "host_1", region: "us-east-1", label: "East", endpoint_url: "http://127.0.0.1:9", agent_token: "hca_1", created_at: at, updated_at: at });
  insert("hub_cloud_pods", { id: "cpod_1", user_id: "usr_1", host_id: "host_1", region: "us-east-1", container_name: "helm-pod-1", owner_token: "hcp_1", status: "running", created_at: at, updated_at: at });
  insert("hub_sync_files", { user_id: "usr_1", namespace: "workspace", path: "plan.md", sha256: sha256("plan"), size_bytes: 4, mtime_ms: 1, version: 3, updated_at: at });
  raw.close();

  const store = new HubStore(file), fresh = new HubStore(":memory:");
  cleanups.push(async () => { store.close(); fresh.close(); });
  expect(store.raw.query("PRAGMA user_version").get()).toEqual({ user_version: HUB_MIGRATIONS.at(-1)!.version });
  expect(schema(store.raw)).toEqual(schema(fresh.raw));
  expect(store.syncCloud.listSyncFiles("usr_1", "workspace", true)).toMatchObject([{ path: "plan.md", sha256: sha256("plan"), version: 3, executable: false }]);
  expect(store.syncCloud.getCloudPodByUser("usr_1")).toMatchObject({ containerName: "helm-pod-1", ownerToken: "hcp_1", hubApiKey: "", status: "stopped" });
});

describe("Hub Sync Relay (OpLog + encrypted secrets + workspace/attachment files)", () => {
  test("OpLog push/pull is idempotent and scoped per user", async () => {
    const hub = createHubServer({ dataDir: tempDir("helm-hub-sync-"), dbPath: ":memory:" });
    cleanups.push(() => hub.close());

    const alice = await createUser(hub, "alice@example.com", "Alice");
    const bob = await createUser(hub, "bob@example.com", "Bob");

    const podA = "pod_01J0000000000000000000000A";
    const podB = "pod_01J0000000000000000000000B";

    // Push two ops from Alice's laptop pod.
    const pushRes = await hub.fetch(
      new Request("http://hub.local/api/sync/ops", {
        method: "POST",
        headers: { authorization: `Bearer ${alice.apiKey.key}`, "content-type": "application/json" },
        body: JSON.stringify({ ops: [sampleOp(podA, 1), sampleOp(podA, 2)] }),
      }),
    );
    expect(pushRes.status).toBe(200);
    const pushJson = (await pushRes.json()) as { stored: number; cursor: Record<string, number> };
    expect(pushJson.stored).toBe(2);
    expect(pushJson.cursor[podA]).toBe(2);

    // Re-pushing the same ops stores 0 duplicates.
    const dupRes = await hub.fetch(
      new Request("http://hub.local/api/sync/ops", {
        method: "POST",
        headers: { authorization: `Bearer ${alice.apiKey.key}`, "content-type": "application/json" },
        body: JSON.stringify({ ops: [sampleOp(podA, 1), sampleOp(podA, 2)] }),
      }),
    );
    expect(((await dupRes.json()) as { stored: number }).stored).toBe(0);

    // Pull with cursor { [podA]: 1 } returns only seq 2.
    const pullRes = await hub.fetch(
      new Request(`http://hub.local/api/sync/ops?cursor=${encodeURIComponent(JSON.stringify({ [podA]: 1 }))}`, {
        headers: { authorization: `Bearer ${alice.apiKey.key}` },
      }),
    );
    const pullJson = (await pullRes.json()) as { ops: OpLogEntry[]; hasMore: boolean };
    expect(pullJson.ops.map((o) => o.seq)).toEqual([2]);
    expect(pullJson.hasMore).toBe(false);

    // Bob cannot see Alice's ops.
    const bobPull = await hub.fetch(
      new Request("http://hub.local/api/sync/ops", {
        headers: { authorization: `Bearer ${bob.apiKey.key}` },
      }),
    );
    expect(((await bobPull.json()) as { ops: OpLogEntry[] }).ops).toEqual([]);

    // Alice pushes from podB; cursor tracks both pods.
    await hub.fetch(
      new Request("http://hub.local/api/sync/ops", {
        method: "POST",
        headers: { authorization: `Bearer ${alice.apiKey.key}`, "content-type": "application/json" },
        body: JSON.stringify({ ops: [sampleOp(podB, 1)] }),
      }),
    );
    const curRes = await hub.fetch(
      new Request("http://hub.local/api/sync/cursor", { headers: { authorization: `Bearer ${alice.apiKey.key}` } }),
    );
    const curJson = (await curRes.json()) as { cursor: Record<string, number> };
    expect(curJson.cursor).toEqual({ [podA]: 2, [podB]: 1 });
  });

  test("encrypted secrets relay enforces optimistic concurrency and issues stable per-user syncKey", async () => {
    const hub = createHubServer({ dataDir: tempDir("helm-hub-sec-"), dbPath: ":memory:" });
    cleanups.push(() => hub.close());
    const alice = await createUser(hub, "alice@example.com", "Alice");

    const k1 = (await (await hub.fetch(new Request("http://hub.local/api/sync/key", { headers: { authorization: `Bearer ${alice.apiKey.key}` } }))).json()) as { syncKey: string };
    const k2 = (await (await hub.fetch(new Request("http://hub.local/api/sync/key", { headers: { authorization: `Bearer ${alice.apiKey.key}` } }))).json()) as { syncKey: string };
    expect(k1.syncKey.startsWith("hsk_")).toBe(true);
    expect(k1.syncKey).toBe(k2.syncKey);

    const env1 = { v: 1 as const, iv: "aXYxMjM0NTY3ODkw", tag: "dGFnMTIzNDU2Nzg5MDEyMzQ1Ng==", ciphertext: "Y2lwaGVyMQ==" };
    const r1 = await hub.fetch(
      new Request("http://hub.local/api/sync/secrets", {
        method: "POST",
        headers: { authorization: `Bearer ${alice.apiKey.key}`, "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 0, encrypted: env1, podId: "pod_1" }),
      }),
    );
    expect(r1.status).toBe(200);
    expect(((await r1.json()) as { version: number }).version).toBe(1);

    // Stale expectedVersion=0 returns 409 with latest envelope so caller can merge & retry.
    const conflict = await hub.fetch(
      new Request("http://hub.local/api/sync/secrets", {
        method: "POST",
        headers: { authorization: `Bearer ${alice.apiKey.key}`, "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 0, encrypted: env1, podId: "pod_2" }),
      }),
    );
    expect(conflict.status).toBe(409);
    const conflictBody = (await conflict.json()) as { current: { version: number; encrypted: typeof env1 } };
    expect(conflictBody.current.version).toBe(1);
    expect(conflictBody.current.encrypted.ciphertext).toBe("Y2lwaGVyMQ==");
  });

  test("unified workspace + attachment file sync stores content-addressed blobs, handles ETag & tombstones, rejects traversal", async () => {
    const hub = createHubServer({ dataDir: tempDir("helm-hub-files-"), dbPath: ":memory:" });
    cleanups.push(() => hub.close());
    const alice = await createUser(hub, "alice@example.com", "Alice");

    // Traversal must be rejected.
    const bad = await hub.fetch(
      new Request("http://hub.local/api/sync/files/content?namespace=workspace&path=../etc/passwd", {
        method: "PUT",
        headers: { authorization: `Bearer ${alice.apiKey.key}` },
        body: "nope",
      }),
    );
    expect(bad.status).toBe(400);

    // Upload a workspace file and an attachment file.
    const putWs = await hub.fetch(
      new Request(`http://hub.local/api/sync/files/content?namespace=workspace&path=reports/q4.md&mtimeMs=1700000000000${upload("# Q4 Summary\nAll green.")}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${alice.apiKey.key}` },
        body: "# Q4 Summary\nAll green.",
      }),
    );
    expect(putWs.status).toBe(200);
    const wsEntry = ((await putWs.json()) as { entry: { sha256: string; version: number; path: string } }).entry;
    expect(wsEntry.path).toBe("reports/q4.md");
    expect(wsEntry.version).toBe(1);

    const putAtt = await hub.fetch(
      new Request(`http://hub.local/api/sync/files/content?namespace=attachments&path=att_12345678.png${upload(new Uint8Array([137, 80, 78, 71]))}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${alice.apiKey.key}` },
        body: new Uint8Array([137, 80, 78, 71]),
      }),
    );
    expect(putAtt.status).toBe(200);

    // Manifest separates workspace and attachments namespaces.
    const wsManifest = (await (
      await hub.fetch(new Request("http://hub.local/api/sync/files/manifest?namespace=workspace&versioned=1", { headers: { authorization: `Bearer ${alice.apiKey.key}` } }))
    ).json()) as { files: { path: string }[] };
    expect(wsManifest.files.map((f) => f.path)).toEqual(["reports/q4.md"]);

    // Download + 304 ETag check.
    const dl = await hub.fetch(
      new Request("http://hub.local/api/sync/files/content?namespace=workspace&path=reports/q4.md", {
        headers: { authorization: `Bearer ${alice.apiKey.key}` },
      }),
    );
    expect(dl.status).toBe(200);
    expect(await dl.text()).toBe("# Q4 Summary\nAll green.");
    const etag = dl.headers.get("etag")!;
    const cached = await hub.fetch(
      new Request("http://hub.local/api/sync/files/content?namespace=workspace&path=reports/q4.md", {
        headers: { authorization: `Bearer ${alice.apiKey.key}`, "if-none-match": etag },
      }),
    );
    expect(cached.status).toBe(304);

    // Tombstone delete marks file deleted and returns 404 on content fetch.
    const del = await hub.fetch(
      new Request("http://hub.local/api/sync/files/entry?namespace=workspace&path=reports/q4.md&expectedVersion=1", {
        method: "DELETE",
        headers: { authorization: `Bearer ${alice.apiKey.key}` },
      }),
    );
    expect(del.status).toBe(200);
    const afterDel = await hub.fetch(
      new Request("http://hub.local/api/sync/files/content?namespace=workspace&path=reports/q4.md", {
        headers: { authorization: `Bearer ${alice.apiKey.key}` },
      }),
    );
    expect(afterDel.status).toBe(404);
  });

  test("pluggable S3 blob store, per-user 20 GB storage quota enforcement, and fleet transfer tracking", async () => {
    const s3Objects = new Map<string, Uint8Array>();
    const fakeS3 = {
      kind: "s3" as const,
      async put(sha: string, path: string) { s3Objects.set(sha, new Uint8Array(readFileSync(path))); },
      async get(sha: string) {
        const b = s3Objects.get(sha);
        return b ? { body: new Uint8Array(b), sizeBytes: b.byteLength } : null;
      },
      async delete(sha: string) { s3Objects.delete(sha); },
    };
    const hub = createHubServer({ dataDir: tempDir("helm-hub-s3-"), dbPath: ":memory:", blobStore: fakeS3 });
    cleanups.push(() => hub.close());
    const alice = await createUser(hub, "alice-s3@example.com", "Alice");

    // Default quota is 20 GiB and storageBackend reports "s3".
    const st0 = (await (
      await hub.fetch(new Request("http://hub.local/api/sync/status", { headers: { authorization: `Bearer ${alice.apiKey.key}` } }))
    ).json()) as { usedBytes: number; quotaBytes: number; storageBackend: string; activeTransfers: unknown[] };
    expect(st0.quotaBytes).toBe(20 * 1024 * 1024 * 1024);
    expect(st0.storageBackend).toBe("s3");
    expect(st0.usedBytes).toBe(0);

    // Admin shrinks Alice's quota to 20 bytes to verify hard 413 enforcement.
    const patchRes = await hub.fetch(
      new Request(`http://hub.local/api/admin/users/${alice.user.id}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${hub.adminKey}`, "content-type": "application/json" },
        body: JSON.stringify({ storageQuotaBytes: 20 }),
      }),
    );
    expect(patchRes.status).toBe(200);

    // Report active upload transfer -> visible in /api/sync/status.
    await hub.fetch(
      new Request("http://hub.local/api/sync/transfers", {
        method: "POST",
        headers: { authorization: `Bearer ${alice.apiKey.key}`, "content-type": "application/json" },
        body: JSON.stringify({
          transferId: "tx_1",
          namespace: "workspace",
          path: "a.txt",
          direction: "upload",
          podId: "pod_mac",
          podName: "MacBook",
          bytesDone: 5,
          totalBytes: 12,
          state: "active",
        }),
      }),
    );
    const stActive = (await (
      await hub.fetch(new Request("http://hub.local/api/sync/status", { headers: { authorization: `Bearer ${alice.apiKey.key}` } }))
    ).json()) as { activeTransfers: { transferId: string; podName: string; path: string }[] };
    expect(stActive.activeTransfers).toHaveLength(1);
    expect(stActive.activeTransfers[0]).toMatchObject({ transferId: "tx_1", podName: "MacBook", path: "a.txt" });

    // Upload 12 bytes succeeds into fakeS3 and clears matching active transfer automatically.
    const okPut = await hub.fetch(
      new Request(`http://hub.local/api/sync/files/content?namespace=workspace&path=a.txt&podId=pod_mac${upload("123456789012")}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${alice.apiKey.key}` },
        body: "123456789012",
      }),
    );
    expect(okPut.status).toBe(200);
    expect(s3Objects.size).toBe(1);
    const stAfterPut = (await (
      await hub.fetch(new Request("http://hub.local/api/sync/status", { headers: { authorization: `Bearer ${alice.apiKey.key}` } }))
    ).json()) as { usedBytes: number; activeTransfers: unknown[] };
    expect(stAfterPut.usedBytes).toBe(12);
    expect(stAfterPut.activeTransfers).toHaveLength(0);

    // Replacing a.txt with 15 bytes fits within 20-byte quota (doesn't double-count old 12 bytes).
    const replacePut = await hub.fetch(
      new Request(`http://hub.local/api/sync/files/content?namespace=workspace&path=a.txt${upload("123456789012345", 1)}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${alice.apiKey.key}` },
        body: "123456789012345",
      }),
    );
    expect(replacePut.status).toBe(200);

    // Uploading a second 10-byte file exceeds 20 bytes (15 + 10 = 25 > 20) -> 413 storage_quota_exceeded!
    const overPut = await hub.fetch(
      new Request(`http://hub.local/api/sync/files/content?namespace=workspace&path=b.txt${upload("1234567890")}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${alice.apiKey.key}` },
        body: "1234567890",
      }),
    );
    expect(overPut.status).toBe(413);
    const overJson = (await overPut.json()) as { error: string; usedBytes: number; quotaBytes: number };
    expect(overJson.error).toBe("storage_quota_exceeded");
    expect(overJson.usedBytes).toBe(15);
    expect(overJson.quotaBytes).toBe(20);
  });
});

describe("Multi-region Cloud Pods, nearest-region placement & Cloud Agent proxy", () => {
  test("selectBestCloudHost picks nearest region from timezone/country and respects capacity", () => {
    const now = new Date().toISOString();
    const hosts = [
      { id: "h_us", region: "us-east-1", label: "Virginia", endpointUrl: "https://us.example.com", agentToken: "tok1", maxPods: 40, enabled: true, lastHealthAt: null, lastHealthError: null, createdAt: now, updatedAt: now },
      { id: "h_in", region: "ap-south-1", label: "Mumbai", endpointUrl: "https://in.example.com", agentToken: "tok2", maxPods: 40, enabled: true, lastHealthAt: null, lastHealthError: null, createdAt: now, updatedAt: now },
      { id: "h_eu", region: "eu-west-1", label: "Ireland", endpointUrl: "https://eu.example.com", agentToken: "tok3", maxPods: 40, enabled: true, lastHealthAt: null, lastHealthError: null, createdAt: now, updatedAt: now },
    ];
    const counts = new Map<string, number>();

    expect(selectBestCloudHost(hosts, counts, { timezone: "Asia/Kolkata" })?.region).toBe("ap-south-1");
    expect(selectBestCloudHost(hosts, counts, { timezone: "America/New_York" })?.region).toBe("us-east-1");
    expect(selectBestCloudHost(hosts, counts, { countryCode: "GB" })?.region).toBe("eu-west-1");
    expect(selectBestCloudHost(hosts, counts, { requestedRegion: "us-east-1", timezone: "Asia/Kolkata" })?.region).toBe("us-east-1");

    // When Mumbai is full, India user falls back to next nearest (Europe over US East).
    counts.set("h_in", 40);
    expect(selectBestCloudHost(hosts, counts, { timezone: "Asia/Kolkata" })?.region).toBe("eu-west-1");
  });

  test("a new pod goes where there is room: each host says so itself, and one that is full, in trouble or away gets none", async () => {
    const health: Record<string, unknown> = { office: { ok: true, maxPods: 1 }, spare: { ok: true, maxPods: 3, problem: "the disk is almost full" } };
    const ensured: string[] = [];
    const tokens = new Set<string>();
    const hub = createHubServer({
      dataDir: tempDir("helm-hub-hosts-"), dbPath: ":memory:", log: () => {},
      fetch: async (req) => {
        const url = new URL(req.url);
        const answer = health[url.hostname];
        if (!answer) throw new Error("no route to host");
        if (url.pathname === "/agent/health") return Response.json(answer);
        ensured.push(url.hostname);
        tokens.add(((await req.json()) as { ownerToken: string }).ownerToken);
        return Response.json({ ok: true });
      },
    });
    cleanups.push(() => hub.close());
    const call = async (key: string, method: string, path: string, body?: unknown) => {
      const res = await hub.fetch(new Request(`http://hub.local${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
      return { status: res.status, json: (await res.json()) as any };
    };
    const added = [];
    for (const region of ["office", "spare", "away"]) {
      added.push((await call(hub.adminKey, "POST", "/api/admin/cloud/hosts", { region, label: region, endpointUrl: `http://${region}:4444`, agentToken: "hca_secret" })).json.host);
    }
    expect(added).toMatchObject([
      { maxPods: 1, lastHealthError: null }, { maxPods: 3, lastHealthError: "the disk is almost full" }, { maxPods: 0, lastHealthError: "no route to host" },
    ]);

    const [ada, bob] = [await createUser(hub, "ada@example.com"), await createUser(hub, "bob@example.com")];
    const ensure = (user: typeof ada) => call(user.apiKey.key, "POST", "/api/cloud/pod/ensure", {});
    expect(await ensure(ada)).toMatchObject({ status: 201, json: { pod: { region: "office" } } });
    const refused = await ensure(bob);
    expect(refused.status).toBe(502);
    expect(refused.json.error).toBe("No Cloud Pod host can take another pod. away: no route to host. office: all 1 places are taken. spare: the disk is almost full.");

    // Not tied to the host that couldn't take it, and no check in the dashboard is needed first.
    health.away = { ok: true, maxPods: 1 };
    expect(await ensure(bob)).toMatchObject({ status: 201, json: { pod: { region: "away" } } });
    health.office = { ok: true, maxPods: 1, problem: "the disk is almost full" };
    expect((await ensure(ada)).status).toBe(200);
    expect(ensured).toEqual(["office", "away", "office"]);

    // Two devices of a new user at the same time get one pod with one token.
    health.spare = { ok: true, maxPods: 3 };
    health.away = { ok: true, maxPods: 9 };
    tokens.clear();
    const eve = await createUser(hub, "eve@example.com");
    expect((await Promise.all([ensure(eve), ensure(eve)])).map(({ status }) => status).sort()).toEqual([200, 201]);
    expect([tokens.size, new Set(ensured.slice(3)).size]).toEqual([1, 1]);
  });

  test("end-to-end Hub -> regional Cloud Agent provisioning and /pods/me HTTP + WebSocket proxy", async () => {
    // 1. Start a fake per-user helmd backend (HTTP + WS echo).
    const fakePod = Bun.serve<{ auth: string | null }>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        const url = new URL(req.url);
        if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
          if (srv.upgrade(req, { data: { auth: req.headers.get("authorization") } })) return undefined;
        }
        return Response.json({
          ok: true,
          path: url.pathname,
          authHeader: req.headers.get("authorization"),
        });
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ kind: "hello", auth: ws.data.auth }));
        },
        message(ws, msg) {
          ws.send(`echo:${String(msg)}`);
        },
      },
    });
    cleanups.push(async () => { await fakePod.stop(true); });

    // 2. Start regional Cloud Pod Agent on a fake Podman, pointing at fakePod's port.
    const podman = new FakePodman();
    const agentToken = "hca_test_secret_token_123456";
    const agent = createCloudAgentServer({
      region: "ap-south-1",
      agentToken,
      stateDir: tempDir("helm-agent-state-"),
      podsRootDir: tempDir("helm-agent-pods-"),
      basePort: fakePod.port, // The first pod's port. The one made anew later has the next, and gets here too:
      fetch: (req, init) => fetch(new Request(req.url.replace(/:\d+/, `:${fakePod.port}`), req), init),
      podman: podman.run,
      maxPods: 9,
      diskSpace: () => ({ free: 900e9, total: 1000e9 }),
    });
    const agentSrv = agent.listen(0, "127.0.0.1");
    cleanups.push(() => agent.close());
    const agentUrl = `http://127.0.0.1:${agentSrv.port}`;

    // 3. Start Helm Hub and register the ap-south-1 regional host.
    const hub = createHubServer({ dataDir: tempDir("helm-hub-cloud-"), dbPath: ":memory:" });
    const hubSrv = hub.listen(0, "127.0.0.1");
    cleanups.push(() => hub.close());
    const hubUrl = `http://127.0.0.1:${hubSrv.port}`;

    const regHost = await fetch(`${hubUrl}/api/admin/cloud/hosts`, {
      method: "POST",
      headers: { authorization: `Bearer ${hub.adminKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        region: "ap-south-1",
        label: "Mumbai EC2 #1",
        endpointUrl: agentUrl,
        agentToken,
      }),
    });
    expect(regHost.status).toBe(201);
    const { host } = (await regHost.json()) as { host: { id: string } };
    const moveHost = (body: Record<string, unknown>) => fetch(`${hubUrl}/api/admin/cloud/hosts/${host.id}`, {
      method: "PATCH", headers: { authorization: `Bearer ${hub.adminKey}`, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    // The saved agent token stays with the server it was saved for.
    expect((await moveHost({ endpointUrl: "https://typed.example" })).status).toBe(400);
    expect((await moveHost({ endpointUrl: agentUrl, label: "Mumbai" })).status).toBe(200);

    // 4. Create a user and call POST /api/cloud/pod/ensure with Asia/Kolkata timezone.
    const { apiKey } = await createUser(hub, "dev@example.com", "Dev");

    const ensureRes = await fetch(`${hubUrl}/api/cloud/pod/ensure`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey.key}`, "content-type": "application/json" },
      body: JSON.stringify({ timezone: "Asia/Kolkata" }),
    });
    expect(ensureRes.status).toBe(201);
    const ensureJson = (await ensureRes.json()) as { pod: { region: string; proxyUrl: string; status: string }; provisioned: boolean };
    expect(ensureJson.provisioned).toBe(true);
    expect(ensureJson.pod.region).toBe("ap-south-1");
    expect(ensureJson.pod.proxyUrl).toBe(`${hubUrl}/pods/me`);

    // The pod gets a Hub key of its own, and asking again doesn't give it another: that would make a new container.
    const container = [...podman.containers.values()].at(-1)!;
    expect(container.env).toContain(`HELM_HUB_URL=${hubUrl}\n`);
    const ownerToken = container.env.match(/^HELM_TOKEN=(.+)$/m)![1]!;
    const ensureAgain = () => fetch(`${hubUrl}/api/cloud/pod/ensure`, { method: "POST", headers: { authorization: `Bearer ${apiKey.key}` } });
    expect((await ensureAgain()).status).toBe(200);
    expect(podman.did("run")).toHaveLength(2);

    // A provider added on the Hub reaches the pod the next time.
    await fetch(`${hubUrl}/api/admin/providers`, {
      method: "POST", headers: { authorization: `Bearer ${hub.adminKey}`, "content-type": "application/json" },
      body: JSON.stringify({ slug: "team-codex", type: "codex" }),
    });
    await ensureAgain();
    expect([...podman.containers.values()].at(-1)!.env).toContain("HELM_HUB_TOOLS=codex=team-codex\n");

    // Stopped by an admin, it starts again with the next request.
    const me = (await (await fetch(`${hubUrl}/api/me`, { headers: { authorization: `Bearer ${apiKey.key}` } })).json()) as { userId: string };
    await fetch(`${hubUrl}/api/admin/cloud/pods/${me.userId}/stop`, { method: "POST", headers: { authorization: `Bearer ${hub.adminKey}` } });
    expect([...podman.containers.values()].some(({ running }) => running)).toBe(false);

    // 5. Proxy HTTP request through /pods/me/api/health using user's Hub API key.
    const proxied = await fetch(`${hubUrl}/pods/me/api/health`, {
      headers: { authorization: `Bearer ${apiKey.key}` },
    });
    expect(proxied.status).toBe(200);
    expect([...podman.containers.values()].every(({ running }) => running)).toBe(true);
    const proxiedJson = (await proxied.json()) as { ok: boolean; path: string; authHeader: string };
    expect(proxiedJson.path).toBe("/api/health");
    expect(proxiedJson.authHeader).toBe(`Bearer ${ownerToken}`);

    // 6. Proxy WebSocket through /pods/me/ws using ?token=<hubKey>.
    const wsMessages: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hubSrv.port}/pods/me/ws?token=${encodeURIComponent(apiKey.key)}`);
      const timer = setTimeout(() => reject(new Error("ws timeout")), 5000);
      ws.addEventListener("message", (ev) => {
        wsMessages.push(String(ev.data));
        if (wsMessages.length === 1) ws.send("ping-cloud");
        if (wsMessages.length === 2) {
          clearTimeout(timer);
          ws.close();
          resolve();
        }
      });
      ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("ws error")); });
    });
    expect(JSON.parse(wsMessages[0]!)).toEqual({ kind: "hello", auth: `Bearer ${ownerToken}` });
    expect(wsMessages[1]).toBe("echo:ping-cloud");

    // The host lost its pods, such as with a new disk: the pod is made again, on the request after the one that finds out.
    await fetch(`${agentSrv.url}agent/pods/${me.userId}`, { method: "DELETE", headers: { [CLOUD_AGENT_TOKEN_HEADER]: agentToken } });
    const use = async () => (await fetch(`${hubUrl}/pods/me/api/health`, { headers: { authorization: `Bearer ${apiKey.key}` } })).status;
    expect([await use(), await use()]).toEqual([503, 200]);

    // 7. Reject unauthenticated agent request directly.
    const unauthAgent = await fetch(`${agentUrl}/agent/health`, {
      headers: { [CLOUD_AGENT_TOKEN_HEADER]: "wrong" },
    });
    expect(unauthAgent.status).toBe(401);
  });
});

describe("synced files are never lost", () => {
  const DAY = 24 * 60 * 60 * 1000;
  async function files(opts: Partial<Parameters<typeof createHubServer>[0]> = {}) {
    const dataDir = tempDir("helm-hub-versions-");
    const hub = createHubServer({ dataDir, dbPath: ":memory:", ...opts });
    cleanups.push(() => hub.close());
    const { user, apiKey } = await createUser(hub, "alice@example.com");
    const send = async (method: string, route: string, body?: string | ReadableStream) => {
      const res = await hub.fetch(new Request(`http://hub.local/api/sync/files/${route}`, { method, headers: { authorization: `Bearer ${apiKey.key}` }, body, duplex: "half" } as RequestInit));
      const text = await res.text();
      return { status: res.status, text, headers: res.headers, json: (text.startsWith("{") ? JSON.parse(text) : {}) as any };
    };
    return {
      hub, userId: user.id, dataDir, send,
      put: (text: string, expectedVersion: number, more = "") => send("PUT", `content?namespace=workspace&path=a.txt${upload(text, expectedVersion)}${more}`, text),
      get: () => send("GET", "content?namespace=workspace&path=a.txt"),
      blobs: () => existsSync(join(dataDir, "sync-blobs")) ? (readdirSync(join(dataDir, "sync-blobs"), { recursive: true }) as string[]).filter((f) => f.includes("/")).length : 0,
      uploads: () => existsSync(join(dataDir, "sync-uploads")) ? readdirSync(join(dataDir, "sync-uploads")) : [],
    };
  }

  test("a write that names another version changes nothing and answers with what is there", async () => {
    const f = await files();
    expect((await f.put("one", 0, "&executable=1")).json.entry).toMatchObject({ version: 1, executable: true });
    for (const wrong of [0, 2]) {
      const refused = await f.put("two", wrong);
      expect([refused.status, refused.json.current.version]).toEqual([409, 1]);
      const kept = await f.send("DELETE", `entry?namespace=workspace&path=a.txt&expectedVersion=${wrong}`);
      expect([kept.status, kept.json.current.sha256]).toEqual([409, sha256("one")]);
    }
    expect((await f.send("PUT", `content?namespace=workspace&path=a.txt&sha256=${sha256("two")}`, "two")).status).toBe(400);
    expect((await f.send("DELETE", "entry?namespace=workspace&path=a.txt")).status).toBe(400);

    // Two that both saw version 1: the first to arrive whole wins, though the other began earlier.
    let finish = () => {};
    const slow = new ReadableStream({ start(c) { finish = () => { c.enqueue(new TextEncoder().encode("slow")); c.close(); }; } });
    const pending = f.send("PUT", `content?namespace=workspace&path=a.txt${upload("slow", 1)}`, slow);
    expect((await f.put("fast", 1)).status).toBe(200);
    finish();
    expect((await pending).status).toBe(409);
    expect((await f.get()).text).toBe("fast");
    expect([f.blobs(), f.uploads()]).toEqual([2, []]); // "one", which is kept, and "fast"
  });

  test("a pod from before versions gets no list of files, but is told to update", async () => {
    const f = await files();
    await f.put("one", 0);
    for (const namespace of ["workspace", "attachments"]) {
      const refused = await f.send("GET", `manifest?namespace=${namespace}&includeDeleted=1`);
      expect([refused.status, refused.json]).toEqual([400, { error: "Update Helm on this computer to sync files with this Hub." }]);
    }
    expect((await f.send("GET", "manifest?namespace=workspace&versioned=1")).json.files).toHaveLength(1);
  });

  test("content that is not what was announced, or too much of it, is not stored", async () => {
    const f = await files({ maxSyncFileBytes: 10 });
    expect((await f.send("PUT", `content?namespace=workspace&path=a.txt${upload("told")}`, "sent")).status).toBe(422);
    const body = new ReadableStream({ start(c) { for (let i = 0; i < 4; i++) c.enqueue(new TextEncoder().encode("12345")); c.close(); } });
    expect((await f.send("PUT", `content?namespace=workspace&path=a.txt${upload("12345".repeat(4))}`, body)).status).toBe(413);
    expect([(await f.get()).status, f.blobs(), f.uploads()]).toEqual([404, 0, []]);
  });

  test("replaced and deleted content can be brought back for 30 days, then it goes", async () => {
    const f = await files();
    await f.put("one", 0);
    await f.put("two", 1);
    await f.send("DELETE", "entry?namespace=workspace&path=a.txt&expectedVersion=2");
    const list = async () => (await f.send("GET", "versions?namespace=workspace&path=a.txt")).json.versions.map((v: { version: number }) => v.version);
    expect(await list()).toEqual([2, 1]);

    const restored = await f.send("POST", "restore?namespace=workspace&path=a.txt&version=1");
    expect(restored.json.entry).toMatchObject({ version: 4, deleted: false, sha256: sha256("one") });
    expect((await f.get()).text).toBe("one");
    expect((await f.send("POST", "restore?namespace=workspace&path=a.txt&version=9")).status).toBe(404);

    const { syncCloud } = f.hub.store;
    expect(syncCloud.dropOldVersions(f.userId, Date.now() + 29 * DAY)).toEqual([]);
    expect(syncCloud.dropOldVersions(f.userId, Date.now() + 31 * DAY).sort()).toEqual([sha256("one"), sha256("two")].sort());
    expect([syncCloud.isBlobReferenced(sha256("one")), syncCloud.isBlobReferenced(sha256("two"))]).toEqual([true, false]);
  });

  test("a file that changes all the time keeps its newest 20 versions, and the rest leaves the disk", async () => {
    const f = await files();
    for (let i = 0; i < 25; i++) expect((await f.put(`text ${i}`, i)).status).toBe(200);
    expect((await f.send("GET", "versions?namespace=workspace")).json.versions).toHaveLength(20);
    expect(f.blobs()).toBe(21);
  });

  test("another user can neither see nor restore them", async () => {
    const f = await files();
    await f.put("one", 0);
    await f.put("two", 1);
    const bob = await createUser(f.hub, "bob@example.com");
    const ask = (method: string, route: string) => f.hub.fetch(new Request(`http://hub.local/api/sync/files/${route}`, { method, headers: { authorization: `Bearer ${bob.apiKey.key}` } }));
    expect(await (await ask("GET", "versions?namespace=workspace")).json()).toEqual({ versions: [] });
    expect((await ask("POST", "restore?namespace=workspace&path=a.txt&version=1")).status).toBe(404);
  });

  test("S3 gets a large file in parts and gives it back", async () => {
    const objects = new Map<string, Uint8Array>(), parts = new Map<string, Uint8Array>();
    const s3 = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url), key = url.pathname, part = url.searchParams.get("partNumber");
        const object = objects.get(key);
        if (req.method === "HEAD") return new Response(null, object ? { headers: { "content-length": String(object.byteLength), etag: '"e"' } } : { status: 404 });
        if (req.method === "GET") return object ? new Response(Buffer.from(object)) : new Response(null, { status: 404 });
        if (req.method === "DELETE") { objects.delete(key); return new Response(null, { status: 204 }); }
        if (req.method === "PUT") { (part ? parts : objects).set(part ?? key, new Uint8Array(await req.arrayBuffer())); return new Response(null, { headers: { etag: `"${part}"` } }); }
        if (url.searchParams.has("uploads")) return new Response("<InitiateMultipartUploadResult><Bucket>b</Bucket><Key>k</Key><UploadId>u</UploadId></InitiateMultipartUploadResult>");
        await req.text();
        objects.set(key, Buffer.concat([...parts].sort(([a], [b]) => Number(a) - Number(b)).map(([, bytes]) => bytes)));
        return new Response('<CompleteMultipartUploadResult><ETag>"x"</ETag></CompleteMultipartUploadResult>');
      },
    });
    cleanups.push(() => s3.stop(true));
    const store = new S3BlobStore({ bucket: "b", endpoint: `http://127.0.0.1:${s3.port}`, accessKeyId: "test", secretAccessKey: "test" });
    const path = join(tempDir("helm-hub-s3-parts-"), "file");
    for (const size of [0, 5, 20 * 1024 * 1024]) {
      const bytes = new Uint8Array(size).map((_, i) => (i * 31) % 251);
      writeFileSync(path, bytes);
      await store.put(sha256(bytes), path);
      const got = await store.get(sha256(bytes));
      expect(got?.sizeBytes).toBe(size);
      expect(sha256(new Uint8Array(await new Response(got!.body).arrayBuffer()))).toBe(sha256(bytes));
    }
    expect(parts.size).toBeGreaterThan(1);
    await store.delete(sha256(new Uint8Array(0)));
    expect(await store.get(sha256(new Uint8Array(0)))).toBeNull();
  });
});
