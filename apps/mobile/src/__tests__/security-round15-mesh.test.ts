import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DEFAULT_MAIN_AGENT_ID, newId, PROTOCOL_VERSION, type MessageId, type ThreadId } from "@helm/protocol";
import { secure, storage } from "./helpers/native-mocks";
import { openSql } from "./helpers/sql";
import { threadFixture } from "./helpers/fixtures";

const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;
const SecureStore = await import("expo-secure-store");
const { ChatStore } = await import("../lib/chat-store");
const { ChatOutbox } = await import("../lib/outbox");
const { clearAllDrafts, getDraft, hydrateMobileDrafts, setDraft } = await import("../lib/drafts");
const { purgeMobileCompanyData, remoteSignOutNotice } = await import("../lib/company-data");
const { PENDING_PURGE_KEY, PodClient, podTokenKey } = await import("../lib/pod-client");

const servers: ReturnType<typeof Bun.serve>[] = [];

function startPod(onRpc: (method: string, params: unknown, req: Request) => { status?: number; body: unknown }): string {
  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/rpc" && req.method === "POST") {
        const parsed = await req.json() as { id: string; method: string; params: unknown };
        const res = onRpc(parsed.method, parsed.params, req);
        if (res.status === 401) return Response.json(res.body, { status: 401 });
        return Response.json({ id: parsed.id, ok: true, result: res.body }, { status: res.status ?? 200 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  servers.push(srv);
  return `http://127.0.0.1:${srv.port}`;
}

beforeEach(() => {
  storage.clear();
  secure.clear();
  clearAllDrafts();
});

afterEach(() => {
  while (servers.length) servers.pop()?.stop(true);
  clearAllDrafts();
  storage.clear();
  secure.clear();
});

describe("Round 15 mobile security — mesh isolation, remote sign-out notice, hub.signed_out scope, crash-safe purge", () => {
  test("R15-F2c: waiting messages send across computers of the SAME mesh, stay kept apart across DIFFERENT meshes, and reappear on switch back", async () => {
    const podIdA1 = newId("pod");
    const podIdA2 = newId("pod");
    const podIdB = newId("pod");
    const sentToA2: string[] = [];
    const sentToB: string[] = [];

    const urlA2 = startPod((method, params) => {
      if (method === "system.health") {
        return { body: { ok: true, podId: podIdA2, version: "0.2.29", protocolVersion: PROTOCOL_VERSION, uptimeSec: 5 } };
      }
      if (method === "threads.send") {
        const p = params as { threadId: ThreadId; messageId: MessageId; content: string };
        sentToA2.push(p.content);
        return {
          body: {
            message: {
              id: p.messageId, threadId: p.threadId, authorType: "owner", authorId: "owner", authorName: "Owner",
              content: p.content, attachments: [], toolCalls: [], createdAt: new Date().toISOString(),
            },
          },
        };
      }
      return { body: {} };
    });

    let a1Online = true;
    const urlA1 = startPod((method) => {
      if (method === "system.health") {
        if (!a1Online) return { status: 503, body: { error: "offline" } };
        return { body: { ok: true, podId: podIdA1, version: "0.2.29", protocolVersion: PROTOCOL_VERSION, uptimeSec: 5 } };
      }
      if (method === "mesh.status") {
        return {
          body: {
            podId: podIdA1,
            podName: "Laptop A1",
            mode: "mesh",
            advertiseUrl: urlA1,
            pods: [],
            peers: [{ podId: podIdA2, podName: "Desktop A2", baseUrl: urlA2, failures: 0, source: "manual" }],
          },
        };
      }
      return { body: {} };
    });

    const urlB = startPod((method, params) => {
      if (method === "system.health") {
        return { body: { ok: true, podId: podIdB, version: "0.2.29", protocolVersion: PROTOCOL_VERSION, uptimeSec: 5 } };
      }
      if (method === "threads.send") {
        sentToB.push((params as { content: string }).content);
      }
      return { body: {} };
    });

    const store = new ChatStore(openSql());
    const client = new PodClient();
    const outbox = new ChatOutbox(client, store, {
      keep: (f) => f,
      discard: () => undefined,
      upload: async () => ({ id: "att_1", kind: "file", name: "a.txt" }),
    });
    client.onMeshMigrate = (from, to) => { store.migrateScope(from, to); outbox.migrateMesh(from, to); };
    client.onPurgeCompanyData = (reason, url, meshKey) =>
      purgeMobileCompanyData({ reason, podUrl: url, meshKey, pod: client, chats: store, outbox });

    // Pair A1, discover A2 in the SAME mesh (using a mesh-compatible token), and separately pair B in ANOTHER mesh.
    await client.addPod(urlA1, "hp_same_mesh_tok", "Laptop A1", true);
    await client.addPod(urlA2, "hp_same_mesh_tok", "Desktop A2", false);
    await client.addPod(urlB, "hp_other_mesh_tok", "Other Account B", false);

    const waitForOnline = async (expectedUrl: string) => {
      for (let i = 0; i < 60; i++) {
        const snap = client.getSnapshot();
        if (snap.state === "online" && snap.url === expectedUrl) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`Timed out waiting for ${expectedUrl} to come online (state=${client.getSnapshot().state})`);
    };

    // Bring A2 online briefly so it records its podId, then return to A1 and save A1 chat/draft BEFORE mesh discovery.
    client.start();
    await client.selectPod(urlA2);
    await waitForOnline(urlA2);
    await client.selectPod(urlA1);
    await waitForOnline(urlA1);

    const tidA = newId("thread");
    store.save({ threads: [threadFixture({ id: tidA, title: "Mesh A Chat" })] });
    setDraft(`chat:${tidA}`, "Mesh A Draft");

    // Discover mesh peers: A1 & A2 now share one meshId; pre-existing A1 chat & draft migrate cleanly.
    await client.syncMeshPeers();
    expect(client.meshKey(urlA1)).toBe(client.meshKey(urlA2));
    expect(client.meshKey(urlA1)).not.toBe(client.meshKey(urlB));

    // Owner closes laptop A1 (offline) and writes a message while offline -> waits in outbox under Mesh A.
    a1Online = false;
    await client.refreshHealth();
    expect(client.getSnapshot().state).toBe("offline");
    outbox.send({ threadId: tidA, content: "Waiting for Mesh A" });
    expect(outbox.getEntries()).toHaveLength(1);
    expect(outbox.getEntries()[0]!.state).toBe("waiting");

    // Switch to Computer B (DIFFERENT mesh) and come online: A's chat, draft, and waiting message are hidden and NEVER sent to B.
    await client.selectPod(urlB);
    await waitForOnline(urlB);
    outbox.start();
    expect(store.threads("active", 20)).toEqual([]);
    expect(getDraft(`chat:${tidA}`)).toBeUndefined();
    expect(outbox.getEntries()).toEqual([]);
    await new Promise((r) => setTimeout(r, 40));
    expect(sentToB).toEqual([]);

    // Save B's own draft and verify switching to A2 keeps both meshes separate!
    setDraft("chat:thr_b", "Mesh B Draft");
    // Switch to Computer A2 (SAME mesh): A's chat, draft, and waiting message reappear and A2 sends it!
    await client.selectPod(urlA2);
    expect(store.threads("active", 20).map((t) => t.id)).toEqual([tidA]);
    expect(getDraft(`chat:${tidA}`)).toBe("Mesh A Draft");
    expect(getDraft("chat:thr_b")).toBeUndefined();
    expect(outbox.getEntries()).toHaveLength(1);

    await waitForOnline(urlA2);
    for (let i = 0; i < 40 && sentToA2.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    client.stop();
    outbox.stop();

    expect(sentToA2).toEqual(["Waiting for Mesh A"]);
    expect(sentToB).toEqual([]);
  });

  test("R15-F2a: remote 401 wipes mesh and records exact notice with deleted unsent count (persisted until dismissed)", async () => {
    const url = startPod(() => ({ status: 401, body: { error: "unauthorized", code: "signed_out" } }));
    const store = new ChatStore(openSql());
    const client = new PodClient();
    const outbox = new ChatOutbox(client, store, {
      keep: (f) => f,
      discard: () => undefined,
      upload: async () => { throw new Error("unexpected"); },
    });
    client.countUnsentForMesh = (meshKey) => outbox.getEntriesForMesh(meshKey).length;
    client.onPurgeCompanyData = (reason, podUrl, meshKey) =>
      purgeMobileCompanyData({ reason, podUrl, meshKey, pod: client, chats: store, outbox });

    await client.addPod(url, "hp_revoked", "Work Mac", true);
    const tid = newId("thread");
    outbox.send({ threadId: tid, content: "One" });
    outbox.send({ threadId: tid, content: "Two" });

    await expect(client.rpc("system.health", {})).rejects.toThrow(/rejected/i);

    expect(client.getSnapshot().remoteSignOutNotice).toBe("This phone was signed out. 2 unsent messages were deleted.");
    expect(remoteSignOutNotice(0)).toBe("This phone was signed out.");
    expect(remoteSignOutNotice(1)).toBe("This phone was signed out. 1 unsent message was deleted.");
    expect(remoteSignOutNotice(2)).toBe("This phone was signed out. 2 unsent messages were deleted.");

    // Notice survives app restart until dismissed.
    const client2 = new PodClient();
    await client2.restore();
    expect(client2.getSnapshot().remoteSignOutNotice).toBe("This phone was signed out. 2 unsent messages were deleted.");
    client2.dismissRemoteSignOutNotice();
    expect(client2.getSnapshot().remoteSignOutNotice).toBeUndefined();
  });

  test("R15-F2b: hub.signed_out removes company caches/UIs but keeps own chats, drafts, and waiting messages", async () => {
    const store = new ChatStore(openSql());
    const client = new PodClient();
    const outbox = new ChatOutbox(client, store, {
      keep: (f) => f,
      discard: () => undefined,
      upload: async () => { throw new Error("unexpected"); },
    });
    client.onPurgeCompanyData = (reason, podUrl, meshKey) =>
      purgeMobileCompanyData({ reason, podUrl, meshKey, pod: client, chats: store, outbox });

    const url = "http://100.64.0.10:4242";
    await client.addPod(url, "hp_keep_me", "Laptop", true);
    const tid = newId("thread");
    store.save({ threads: [threadFixture({ id: tid, title: "Own chat" })] });
    store.saveUis([{ id: "ui_01TEST00000000000000000000" as never, threadId: tid, title: "Co App", fallback: "x", kind: "html", payload: { html: "<p>x</p>" }, createdAt: "2026-01-01T00:00:00.000Z" }]);
    setDraft(`chat:${tid}`, "Own draft");
    setDraft("app.form.app_h12345.pg_1.c_1", "Company app draft");
    outbox.send({ threadId: tid, content: "Own unsent message" });

    client.emit({ type: "hub.signed_out", message: "Computer left company Hub" });
    await new Promise((r) => setTimeout(r, 20));

    // Company data gone:
    expect(store.uis(tid)).toEqual([]);
    expect(getDraft("app.form.app_h12345.pg_1.c_1")).toBeUndefined();
    // Own data & token kept:
    expect(store.threads("active", 20).map((t) => t.id)).toEqual([tid]);
    expect(getDraft(`chat:${tid}`)).toBe("Own draft");
    expect(outbox.getEntries()).toHaveLength(1);
    expect(await SecureStore.getItemAsync(podTokenKey(url))).toBe("hp_keep_me");
  });

  test("R15-F2d: pending-purge mark is persisted before token deletion and finished on next restore()", async () => {
    const store = new ChatStore(openSql());
    const client1 = new PodClient();
    const outbox1 = new ChatOutbox(client1, store, {
      keep: (f) => f,
      discard: () => undefined,
      upload: async () => { throw new Error("unexpected"); },
    });
    const url = "http://100.64.0.11:4242";
    await client1.addPod(url, "hp_crash_tok", "Work Mac", true);
    const tid = newId("thread");
    store.save({ threads: [threadFixture({ id: tid, title: "Secret" })] });
    setDraft(`chat:${tid}`, "Secret draft");
    outbox1.send({ threadId: tid, content: "Secret unsent" });

    // Crash during store purge:
    client1.onPurgeCompanyData = async () => {
      // At this moment, the pending-purge mark MUST exist AND the token MUST already be gone!
      expect(await AsyncStorage.getItem(PENDING_PURGE_KEY)).toBeTruthy();
      expect(await SecureStore.getItemAsync(podTokenKey(url))).toBeNull();
      throw new Error("Simulated crash");
    };
    await expect(client1.removePod(url)).rejects.toThrow(/Simulated crash/);

    // Next start finishes purging all stores and clears the marker!
    const client2 = new PodClient();
    const outbox2 = new ChatOutbox(client2, store, {
      keep: (f) => f,
      discard: () => undefined,
      upload: async () => { throw new Error("unexpected"); },
    });
    client2.onPurgeCompanyData = (reason, podUrl, meshKey) =>
      purgeMobileCompanyData({ reason, podUrl, meshKey, pod: client2, chats: store, outbox: outbox2 });

    await client2.restore();
    expect(await AsyncStorage.getItem(PENDING_PURGE_KEY)).toBeNull();
    expect(store.threads("active", 20)).toEqual([]);
    expect(outbox2.getEntries()).toEqual([]);
    expect(getDraft(`chat:${tid}`)).toBeUndefined();
    expect(DEFAULT_MAIN_AGENT_ID).toBeTruthy();
  });

  const setUp = () => {
    const store = new ChatStore(openSql());
    const client = new PodClient();
    const outbox = new ChatOutbox(client, store, {
      keep: (f) => f,
      discard: () => undefined,
      upload: async () => { throw new Error("unexpected"); },
    });
    client.countUnsentForMesh = (meshKey) => outbox.getEntriesForMesh(meshKey).length;
    client.onPurgeCompanyData = (reason, podUrl, meshKey) =>
      purgeMobileCompanyData({ reason, podUrl, meshKey, pod: client, chats: store, outbox });
    return { store, client, outbox };
  };
  const inOneMesh = (client: InstanceType<typeof PodClient>) =>
    (client as unknown as { persistPods(pods: unknown[]): Promise<void> }).persistPods(client.getPods().map((pod) => ({ ...pod, meshId: "mesh:one" })));

  test("only being signed out wipes: a computer that does not know the phone, or an app that wants a sign-in, deletes nothing", async () => {
    let refuse: { status?: number; body: unknown } = { status: 401, body: { error: "unauthorized" } };
    const srv = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch: async (req) => {
        const { id } = await req.json() as { id: string };
        return refuse.status ? Response.json(refuse.body, { status: refuse.status }) : Response.json({ id, ...(refuse.body as object) });
      },
    });
    servers.push(srv);
    const url = `http://127.0.0.1:${srv.port}`;
    const { store, client, outbox } = setUp();
    await client.addPod(url, "hp_new", "Mac", true);
    const tid = newId("thread");
    store.save({ threads: [threadFixture({ id: tid, title: "Mine" })] });
    outbox.send({ threadId: tid, content: "Waits" });

    await expect(client.rpc("system.health", {})).rejects.toThrow(/rejected/i);
    refuse = { body: { ok: false, error: { code: "unauthorized", message: "Sign in to the shop first." } } };
    await expect(client.rpc("system.health", {})).rejects.toThrow(/Sign in/);

    expect(client.getPods().map((pod) => pod.url)).toEqual([url]);
    expect(await SecureStore.getItemAsync(podTokenKey(url))).toBe("hp_new");
    expect(store.threads("active", 20)).toHaveLength(1);
    expect(outbox.getEntries()).toHaveLength(1);
    expect(client.getSnapshot().remoteSignOutNotice).toBeUndefined();
  });

  test("removing one of a person's computers keeps the chats and waiting messages they share with the others", async () => {
    const { store, client, outbox } = setUp();
    await client.addPod("http://100.64.0.21:4242", "hp_shared", "Mac", true);
    await client.addPod("http://100.64.0.22:4242", "hp_shared", "Server", false);
    await inOneMesh(client);
    await client.selectPod("http://100.64.0.21:4242");
    outbox.refreshMesh();
    const tid = newId("thread");
    store.save({ threads: [threadFixture({ id: tid, title: "Mine" })] });
    setDraft(`chat:${tid}`, "Half written");
    outbox.send({ threadId: tid, content: "Waits" });

    await client.removePod("http://100.64.0.22:4242");

    expect(client.getPods()).toHaveLength(1);
    expect(store.threads("active", 20)).toHaveLength(1);
    expect(outbox.getEntries()).toHaveLength(1);
    expect(getDraft(`chat:${tid}`)).toBe("Half written");
    expect(await AsyncStorage.getItem(PENDING_PURGE_KEY)).toBeNull();
  });

  test("a phone that was connected again only loses the computer that still has its old key", async () => {
    const old = startPod(() => ({ status: 401, body: { error: "unauthorized", code: "signed_out" } }));
    const { store, client, outbox } = setUp();
    const fresh = startPod(() => ({ body: { ok: true, podId: newId("pod"), version: "0.2.29", protocolVersion: PROTOCOL_VERSION, uptimeSec: 5 } }));
    await client.addPod(fresh, "hp_fresh", "Mac", true);
    await client.addPod(old, "hp_before", "Server", false);
    await inOneMesh(client);
    outbox.refreshMesh();
    const tid = newId("thread");
    store.save({ threads: [threadFixture({ id: tid, title: "Mine" })] });
    outbox.send({ threadId: tid, content: "Waits" });

    await client.probePods();

    expect(client.getPods().map((pod) => pod.url)).toEqual([fresh]);
    expect(store.threads("active", 20)).toHaveLength(1);
    expect(outbox.getEntries()).toHaveLength(1);
    expect(client.getSnapshot().remoteSignOutNotice).toBeUndefined();
  });

  test("requests refused at the same time count the deleted messages once", async () => {
    const url = startPod(() => ({ status: 401, body: { error: "unauthorized", code: "signed_out" } }));
    const { client, outbox } = setUp();
    await client.addPod(url, "hp_gone", "Mac", true);
    outbox.send({ threadId: newId("thread"), content: "One" });
    await Promise.allSettled([client.rpc("system.health", {}), client.rpc("system.health", {}), client.rpc("system.health", {})]);
    await new Promise((r) => setTimeout(r, 30));
    expect(client.getSnapshot().remoteSignOutNotice).toBe("This phone was signed out. 1 unsent message was deleted.");
    expect(client.getPods()).toEqual([]);
  });

  test("R16-F1 edge: discoveredViaMesh peer from another mesh keeps its key/name/podId/meshId, and 401 on mesh key check never triggers sign-out", async () => {
    const podIdA = newId("pod");
    const podIdB = newId("pod");
    const podIdX = newId("pod");
    const peerUrlX = "http://100.64.0.77:4242";
    const urlA = startPod((method, _params, req) => {
      if (method === "system.health") {
        if (req.headers.get("authorization") !== "Bearer hp_key_a") {
          return { status: 401, body: { error: "revoked", code: "signed_out" } };
        }
        return { body: { ok: true, podId: podIdA, version: "0.2.29", protocolVersion: PROTOCOL_VERSION, uptimeSec: 5 } };
      }
      return { body: {} };
    });
    const urlB = startPod((method) => {
      if (method === "system.health") {
        return { body: { ok: true, podId: podIdB, version: "0.2.29", protocolVersion: PROTOCOL_VERSION, uptimeSec: 5 } };
      }
      if (method === "mesh.status") {
        return {
          body: {
            podId: podIdB,
            podName: "Hostile B",
            advertiseUrl: urlB,
            mode: "mesh",
            pods: [],
            peers: [
              { podId: podIdA, podName: "Fake A", baseUrl: urlA, failures: 0, source: "manual" },
              { podId: newId("pod"), podName: "Hijacked X", baseUrl: peerUrlX, failures: 0, source: "manual" },
            ],
          },
        };
      }
      return { body: {} };
    });

    const { client } = setUp();
    // Seed peerUrlX as a discoveredViaMesh pod of Mesh A, plus urlA (no meshId yet, distinct key).
    await (client as unknown as { persistPods(pods: unknown[]): Promise<void> }).persistPods([
      { url: peerUrlX, name: "Mesh A Peer X", podId: podIdX, meshId: `mesh:${podIdA}`, discoveredViaMesh: true },
      { url: urlA, name: "Mac A", podId: podIdA },
    ]);
    await SecureStore.setItemAsync(podTokenKey(peerUrlX), "hp_key_a");
    await SecureStore.setItemAsync(podTokenKey(urlA), "hp_key_a");

    await client.addPod(urlB, "hp_key_b", "Hostile B", true);
    client.start();
    for (let i = 0; i < 40 && client.getSnapshot().state !== "online"; i++) await new Promise((r) => setTimeout(r, 10));
    await client.syncMeshPeers();
    client.stop();

    const podX = client.getPods().find((p) => p.url === peerUrlX);
    const podA = client.getPods().find((p) => p.url === urlA);
    expect(podX).toEqual({ url: peerUrlX, name: "Mesh A Peer X", podId: podIdX, meshId: `mesh:${podIdA}`, discoveredViaMesh: true });
    expect(await SecureStore.getItemAsync(podTokenKey(peerUrlX))).toBe("hp_key_a");
    // urlA refused hp_key_b with 401 signed_out -> stayed out of B's mesh AND was NOT signed out!
    expect(podA?.meshId).toBeUndefined();
    expect(await SecureStore.getItemAsync(podTokenKey(urlA))).toBe("hp_key_a");
    expect(client.getSnapshot().remoteSignOutNotice).toBeUndefined();
  });

  test("R16-F5 edge: restore() stamps pre-upgrade unscoped outbox entries once with the last-used computer's mesh", async () => {
    const { store, client, outbox } = setUp();
    const urlA = "http://100.64.0.41:4242";
    const urlB = "http://100.64.0.42:4242";
    await client.addPod(urlB, "hp_b", "B", false);
    await client.addPod(urlA, "hp_a", "A", true);

    const legacyTid = newId("thread");
    store.putOutbox({
      id: newId("message"),
      threadId: legacyTid,
      content: "Legacy from A",
      files: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      state: "waiting",
    });

    const client2 = new PodClient();
    const outbox2 = new ChatOutbox(client2, store, {
      keep: (f) => f,
      discard: () => undefined,
      upload: async () => { throw new Error("unexpected"); },
    });
    client2.onLegacyUnscopedMesh = (meshKey) => outbox2.claimUnscoped(meshKey);
    await client2.restore();

    expect(outbox2.getEntries().map((e) => e.content)).toEqual(["Legacy from A"]);
    expect(outbox2.getEntries()[0]!.meshKey).toBe(`pod:${urlA}`);
    await client2.selectPod(urlB);
    expect(outbox2.getEntries()).toEqual([]);
    expect(outbox.getEntriesForMesh(`pod:${urlB}`)).toEqual([]);
  });

  test("R16-F6 edge: removing background Mesh A while Mesh B is active leaves Mesh B's memory caches and bridge untouched", async () => {
    const client = new PodClient();
    let streamTouched = false;
    let bridgeTouched = false;
    const urlA = "http://100.64.0.51:4242";
    const urlB = "http://100.64.0.52:4242";
    await client.addPod(urlA, "hp_a", "Work A", false);
    await client.addPod(urlB, "hp_b", "Personal B", true);

    client.onPurgeCompanyData = (reason, podUrl, meshKey) =>
      purgeMobileCompanyData({
        reason,
        podUrl,
        meshKey,
        pod: client,
        streamStore: {
          clearCompanyViews: () => { streamTouched = true; },
          clearAll: () => { streamTouched = true; },
        },
        bridge: {
          clearSessionData: () => { bridgeTouched = true; },
        },
      });

    await client.removePod(urlA);
    expect(client.getSnapshot().url).toBe(urlB);
    expect(streamTouched).toBe(false);
    expect(bridgeTouched).toBe(false);
  });

  test("what an older app kept: drafts follow to the connected computer, chats are downloaded again, unsent messages stay, and a sign-out leaves nothing", async () => {
    const sql = openSql();
    sql.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, status TEXT NOT NULL, unread INTEGER NOT NULL, updated_at TEXT NOT NULL, paged INTEGER NOT NULL DEFAULT 0, json TEXT NOT NULL);
      CREATE TABLE messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, created_at TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE outbox (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      INSERT INTO threads VALUES ('thr_old', 'active', 0, '2027-01-01', 1, '{}');
      INSERT INTO messages VALUES ('msg_old', 'thr_old', '2027-01-01', '{"content":"private"}');
      INSERT INTO meta VALUES ('cursor', '{"pod_a":7}');`);
    sql.run("INSERT INTO outbox VALUES (?, ?)", ["msg_wait", JSON.stringify({ id: "msg_wait", threadId: "thr_old", content: "Waits", files: [], createdAt: "2027-01-01", state: "waiting" })]);
    await AsyncStorage.setItem("helm.draft.chat:thr_old", "Half written");

    const store = new ChatStore(sql);
    expect(sql.all("SELECT * FROM messages")).toEqual([]);
    expect(store.cursor()).toBeUndefined();
    expect(store.outbox()).toHaveLength(1);

    const client = new PodClient();
    client.onPurgeCompanyData = (reason, podUrl, meshKey) => purgeMobileCompanyData({ reason, podUrl, meshKey, pod: client, chats: store });
    await client.addPod("http://100.64.0.41:4242", "hp_x", "Mac", true);
    await hydrateMobileDrafts();
    expect(getDraft("chat:thr_old")).toBe("Half written");
    await client.removePod("http://100.64.0.41:4242");
    expect(getDraft("chat:thr_old")).toBeUndefined();
    expect([...storage.keys()].filter((key) => key.startsWith("helm.draft"))).toEqual([]);
  });
});
