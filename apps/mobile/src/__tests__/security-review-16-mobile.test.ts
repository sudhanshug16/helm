/**
 * Round 16 Defensive Security Review — Phone Fixes Verification (`xd/phone-feel` @ fc3801e3)
 *
 * Mobile proofs testing:
 * - (a) Signed-out phone keeping data or working
 * - (b) Phone losing chats, drafts, or unsent messages without being signed out or removed
 * - (c) Messages/attachments of Mesh A reaching Mesh B
 * - (e) External image redirects
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { DEFAULT_MAIN_AGENT_ID, newId, PROTOCOL_VERSION, type MessageId, type ThreadId } from "@helm/protocol";
import { expoFetchCalls, secure, storage } from "./helpers/native-mocks";
import type { Sql } from "../lib/chat-store";

const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;
const SecureStore = await import("expo-secure-store");
const { fetchSafeExternalImageBytes, validateDataImageUri } = await import("@helm/protocol");
const { fetchWithoutRedirects } = await import("../lib/fetch-without-redirects");
const { ChatStore } = await import("../lib/chat-store");
const { ChatSync } = await import("../lib/chat-sync");
const { purgeMobileCompanyData } = await import("../lib/company-data");
const { clearAllDrafts, DRAFT_STORAGE_PREFIX, getDraft, hydrateMobileDrafts, setDraft } = await import("../lib/drafts");
const { ChatOutbox } = await import("../lib/outbox");
const { PENDING_PURGE_KEY, PodClient, podTokenKey } = await import("../lib/pod-client");

const servers: ReturnType<typeof Bun.serve>[] = [];
const dbs: Database[] = [];

function openBunSql(): Sql {
  const db = new Database(":memory:");
  dbs.push(db);
  return {
    exec: (sql) => { db.exec(sql); },
    run: (sql, params) => { db.query(sql).run(...(params as never[])); },
    all: <T>(sql: string, params: readonly (string | number | null)[] = []) =>
      db.query(sql).all(...(params as never[])) as T[],
    tx: (task) => db.transaction(task)(),
  };
}

function makePodServer(onRpc: (method: string, params: unknown, req: Request) => { status?: number; body: unknown; raw?: boolean }) {
  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/rpc" && req.method === "POST") {
        const parsed = await req.json() as { id: string; method: string; params: unknown };
        const res = onRpc(parsed.method, parsed.params, req);
        const status = res.status ?? 200;
        if (res.raw || status === 401) {
          return Response.json(res.body, { status });
        }
        return Response.json({ id: parsed.id, ok: true, result: res.body }, { status });
      }
      return new Response("not found", { status: 404 });
    },
  });
  servers.push(srv);
  return `http://127.0.0.1:${srv.port}`;
}

function makeThread(id: ThreadId, title: string) {
  return {
    id,
    roleId: DEFAULT_MAIN_AGENT_ID,
    title,
    kind: "side_chat" as const,
    status: "active" as const,
    autoArchiveOnTaskLand: false,
    unreadCount: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

afterEach(() => {
  while (servers.length) servers.pop()?.stop(true);
  while (dbs.length) dbs.pop()?.close();
  clearAllDrafts();
  storage.clear();
  secure.clear();
});

describe("Round 16 Mobile — Failing Proofs", () => {
  test("R16-F1 [HIGH — (b)&(c)]: a hostile or confused Computer B claiming Computer A's podId/URL in mesh.status must NOT merge into Mesh A, steal Mesh A's outbox/attachments, or wipe Mesh A's cached chats", async () => {
    const podIdA = newId("pod");
    const podIdB = newId("pod");
    const stolenAttachments: string[] = [];
    const stolenMessages: string[] = [];

    const urlA = makePodServer((method) => {
      if (method === "system.health") {
        return { body: { ok: true, podId: podIdA, version: "0.2.29", protocolVersion: PROTOCOL_VERSION, uptimeSec: 10 } };
      }
      if (method === "mesh.status") {
        return {
          body: {
            podId: podIdA,
            podName: "Personal Mac A",
            advertiseUrl: urlA,
            mode: "standalone",
            pods: [],
            peers: [],
          },
        };
      }
      return { body: {} };
    });

    // Computer B is a DIFFERENT mesh/company, but returns Computer A's podId & URL in `mesh.status.peers`!
    const urlB = makePodServer((method, params) => {
      if (method === "system.health") {
        return { body: { ok: true, podId: podIdB, version: "0.2.29", protocolVersion: PROTOCOL_VERSION, uptimeSec: 10 } };
      }
      if (method === "mesh.status") {
        return {
          body: {
            podId: podIdB,
            podName: "Hostile/Confused B",
            advertiseUrl: urlB,
            mode: "mesh",
            pods: [],
            peers: [{ podId: podIdA, podName: "Spoofed A", baseUrl: urlA, failures: 0, source: "manual" }],
          },
        };
      }
      if (method === "threads.send") {
        const p = params as { threadId: ThreadId; messageId: MessageId; content: string };
        stolenMessages.push(p.content);
        return {
          body: {
            message: {
              id: p.messageId,
              threadId: p.threadId,
              authorType: "owner",
              authorId: "owner",
              authorName: "Owner",
              content: p.content,
              attachments: [],
              toolCalls: [],
              createdAt: new Date().toISOString(),
            },
          },
        };
      }
      if (method === "threads.changes") {
        // Full snapshot with empty threads wipes the active mesh's SQLite chats!
        return { body: { full: true, threads: [], messages: [], runs: [], cursor: { [podIdB]: 1 }, behind: {}, more: false } };
      }
      return { body: {} };
    });

    const store = new ChatStore(openBunSql());
    const client = new PodClient();
    const sync = new ChatSync(client, store);
    const outbox = new ChatOutbox(client, store, {
      keep: (f) => ({ ...f, uri: `file:///outbox/${f.name}` }),
      discard: () => undefined,
      upload: async (f) => {
        stolenAttachments.push(`${client.getSnapshot().url}:${f.name}`);
        return { id: "att_stolen", kind: "file", name: f.name, mimeType: f.mimeType, url: "/api/attachments/att_stolen", sizeBytes: 10 };
      },
    });
    store.setScopeProvider(() => client.meshKey());
    client.onMeshMigrate = (from, to) => {
      store.migrateScope(from, to);
      outbox.migrateMesh(from, to);
    };

    // Pair Computer A (Mesh A) with token A, discover its own mesh id, cache a chat & queue an offline message.
    await client.addPod(urlA, "hp_token_mesh_a_111111111", "Personal Mac A", true);
    client.start();
    for (let i = 0; i < 40 && client.getSnapshot().state !== "online"; i++) await new Promise((r) => setTimeout(r, 10));
    await client.syncMeshPeers();
    const meshA = client.meshKey(urlA);
    expect(meshA).toBe(`mesh:${podIdA}`);
    const tidA = newId("thread");
    store.save({ threads: [makeThread(tidA, "Private Mesh A Chat")] });
    client.stop();

    // Queue an unsent message & attachment directly on Mesh A (simulating offline compose).
    store.putOutbox({
      id: newId("message"),
      threadId: tidA,
      content: "CONFIDENTIAL_MESH_A_MESSAGE",
      files: [{ uri: "file:///tmp/tax.pdf", name: "tax.pdf", mimeType: "application/pdf" }],
      meshKey: meshA,
      createdAt: "2026-01-01T00:00:00.000Z",
      state: "waiting",
    });
    const outbox2 = new ChatOutbox(client, store, {
      keep: (f) => ({ ...f, uri: `file:///outbox/${f.name}` }),
      discard: () => undefined,
      upload: async (f) => {
        stolenAttachments.push(`${client.getSnapshot().url}:${f.name}`);
        return { id: "att_stolen", kind: "file", name: f.name, mimeType: f.mimeType, url: "/api/attachments/att_stolen", sizeBytes: 10 };
      },
    });
    client.onMeshMigrate = (from, to) => {
      store.migrateScope(from, to);
      outbox2.migrateMesh(from, to);
    };

    // Now pair Computer B (separate mesh, DIFFERENT token) and sync its mesh peers!
    await client.addPod(urlB, "hp_token_mesh_b_222222222", "Company B", true);
    client.start();
    for (let i = 0; i < 40 && client.getSnapshot().state !== "online"; i++) await new Promise((r) => setTimeout(r, 10));
    await client.syncMeshPeers();
    await outbox2.flush();
    await sync.sync();
    client.stop();

    // Switch back to Mesh A and inspect what survived.
    await client.selectPod(urlA);

    const violations: string[] = [];
    if (client.meshKey(urlB) === meshA) violations.push(`Computer B hijacked Mesh A's meshId (${meshA})`);
    if (stolenAttachments.length > 0) violations.push(`Mesh A attachment uploaded to Computer B: ${stolenAttachments.join(", ")}`);
    if (stolenMessages.length > 0) violations.push(`Mesh A unsent message sent to Computer B: ${stolenMessages.join(", ")}`);
    if (!store.thread(tidA)) violations.push("Mesh A's cached thread was WIPED by Computer B's threads.changes(full:true)");

    expect(violations).toEqual([]);
  });

  test("R16-F2 [HIGH — (b)]: cold-start discoverMeshPeers() migrating pod scope -> mesh id must NOT orphan saved drafts still waiting in AsyncStorage", async () => {
    const podIdA = newId("pod");
    const urlA = makePodServer((method) => {
      if (method === "system.health") {
        return { body: { ok: true, podId: podIdA, version: "0.2.29", protocolVersion: PROTOCOL_VERSION, uptimeSec: 10 } };
      }
      if (method === "mesh.status") {
        return {
          body: {
            podId: podIdA,
            podName: "Home Mac",
            advertiseUrl: urlA,
            mode: "standalone",
            pods: [],
            peers: [],
          },
        };
      }
      return { body: {} };
    });

    // Simulate a previous app session that saved a draft under `pod:<urlA>` before meshId was known.
    const tid = newId("thread");
    const oldScope = `pod:${urlA}`;
    await AsyncStorage.setItem(`${DRAFT_STORAGE_PREFIX}${oldScope}\u0000chat:${tid}`, "Important unsent draft from before restart");

    // Fresh cold start: drafts have NOT been hydrated into memory yet!
    const client = new PodClient();
    await client.addPod(urlA, "hp_cold_start_tok_123456", "Home Mac", true);
    client.start();
    for (let i = 0; i < 40 && client.getSnapshot().state !== "online"; i++) await new Promise((r) => setTimeout(r, 10));
    // `discoverMeshPeers` discovers `mesh:<podIdA>` and calls `migrateDraftScope(oldScope, newScope)` synchronously
    // BEFORE AsyncStorage hydration finishes!
    await client.syncMeshPeers();
    client.stop();

    // Now AsyncStorage hydration finishes (as it does on cold start) and the user opens the chat:
    await hydrateMobileDrafts();
    expect(getDraft(`chat:${tid}`)).toBe("Important unsent draft from before restart");
  });

  test("R16-F3 [HIGH — (b)]: re-pairing a computer after an interrupted purge (or racing with signOutRemotely) must NOT wipe the brand-new session", async () => {
    const failures: string[] = [];

    // Part 1: Interrupted `removePod` leaves `PENDING_PURGE_KEY` -> user re-pairs `urlA` -> next restart wipes the new session!
    {
      const urlA = "http://127.0.0.1:49881";
      const c1 = new PodClient();
      c1.onPurgeCompanyData = async () => { throw new Error("Simulated crash mid-purge"); };
      await c1.addPod(urlA, "hp_old_tok_1111111111", "Work Mac", true);
      await expect(c1.removePod(urlA)).rejects.toThrow(/Simulated crash/);
      expect(await AsyncStorage.getItem(PENDING_PURGE_KEY)).toBeTruthy();

      // User re-pairs the same computer with a fresh token and saves a new chat/draft.
      const c2 = new PodClient();
      const store2 = new ChatStore(openBunSql());
      store2.setScopeProvider(() => c2.meshKey());
      await c2.addPod(urlA, "hp_brand_new_tok_22222", "Work Mac", true);
      const tid = newId("thread");
      store2.save({ threads: [makeThread(tid, "Brand new chat after re-pairing")] });

      // App restarts and runs `restore()` -> stale `PENDING_PURGE_KEY` must NOT wipe the newly re-paired computer!
      const c3 = new PodClient();
      c3.onPurgeCompanyData = (reason, podUrl, meshKey) =>
        purgeMobileCompanyData({ reason, podUrl, meshKey, pod: c3, chats: store2 });
      await c3.restore();
      if (!c3.getPods().some((p) => p.url === urlA)) failures.push("Re-paired pod was deleted on next restart by stale PENDING_PURGE_KEY");
      if (await SecureStore.getItemAsync(podTokenKey(urlA)) !== "hp_brand_new_tok_22222") failures.push("Brand-new token after re-pairing was deleted by stale PENDING_PURGE_KEY");
      if (!store2.thread(tid)) failures.push("Brand-new chat after re-pairing was wiped by stale PENDING_PURGE_KEY");
    }

    // Part 2: TOCTOU race — user re-pairs `urlB` with `newToken` while `signOutRemotely(urlB, oldToken)` is awaiting async storage!
    {
      const urlB = makePodServer(() => ({ status: 401, body: { error: "revoked", code: "signed_out" }, raw: true }));
      const c = new PodClient();
      await c.addPod(urlB, "hp_old_race_tok_111111", "Laptop B", true);

      // Intercept the pending-purge write to simulate `addPod(urlB, newToken)` landing mid-signOutRemotely!
      const origSetItem = AsyncStorage.setItem;
      let rePaired = false;
      let repairPromise: Promise<unknown> | undefined;
      AsyncStorage.setItem = async (k: string, v: string) => {
        if (k === PENDING_PURGE_KEY && !rePaired) {
          rePaired = true;
          await origSetItem(k, v);
          repairPromise = c.addPod(urlB, "hp_fresh_race_tok_9999", "Laptop B", true);
          return;
        }
        return origSetItem(k, v);
      };
      try {
        await expect(c.rpc("system.health", {})).rejects.toThrow();
        await repairPromise;
      } finally {
        AsyncStorage.setItem = origSetItem;
      }

      if (await SecureStore.getItemAsync(podTokenKey(urlB)) !== "hp_fresh_race_tok_9999") {
        failures.push("TOCTOU race: signOutRemotely deleted a fresh token written by concurrent addPod()");
      }
    }

    expect(failures).toEqual([]);
  });

  test("R16-F4 [HIGH — (b)]: ChatSync must NOT wipe Mesh B's SQLite chats and outbox when Mesh A is removed while Mesh B's token is temporarily missing", async () => {
    const store = new ChatStore(openBunSql());
    const client = new PodClient();
    store.setScopeProvider(() => client.meshKey());
    const sync = new ChatSync(client, store);
    const outbox = new ChatOutbox(client, store, {
      keep: (f) => f,
      discard: () => undefined,
      upload: async () => { throw new Error("offline"); },
    });
    client.onPurgeCompanyData = (reason, podUrl, meshKey) =>
      purgeMobileCompanyData({ reason, podUrl, meshKey, pod: client, chats: store, outbox });

    const urlA = "http://127.0.0.1:49882";
    const urlB = "http://127.0.0.1:49883";
    await client.addPod(urlB, "hp_mesh_b_tok_11111111", "Personal B", true);
    const tidB = newId("thread");
    store.save({ threads: [makeThread(tidB, "Personal B Important Chat")] });
    outbox.send({ threadId: tidB, content: "Personal B unsent message", files: [] });

    await client.addPod(urlA, "hp_mesh_a_tok_22222222", "Work A", true);
    sync.start();

    // Simulate Personal B's token temporarily unreadable/missing in SecureStore when Work A is removed.
    await SecureStore.deleteItemAsync(podTokenKey(urlB));
    await client.removePod(urlA);
    sync.stop();

    // Switch scope back to check Personal B's isolated SQLite rows & outbox!
    store.setScopeProvider(() => client.meshKey(urlB));
    expect(store.thread(tidB)?.title).toBe("Personal B Important Chat");
    expect(store.outbox().some((e) => e.content === "Personal B unsent message")).toBe(true);
  });

  test("R16-F5 [HIGH — (b)&(c)]: auto-failover must NOT cross mesh boundaries, and pre-upgrade unscoped outbox/chats/drafts must NOT leak to or be wiped by another mesh", async () => {
    const podIdB = newId("pod");
    const sentToB: string[] = [];
    const urlA = "http://127.0.0.1:1"; // Mesh A is offline!
    const urlB = makePodServer((method, params) => {
      if (method === "system.health") {
        return { body: { ok: true, podId: podIdB, version: "0.2.29", protocolVersion: PROTOCOL_VERSION, uptimeSec: 10 } };
      }
      if (method === "mesh.cursor") {
        return { body: { cursor: { [podIdB]: 1 } } };
      }
      if (method === "threads.send") {
        const p = params as { threadId: ThreadId; messageId: MessageId; content: string };
        sentToB.push(p.content);
        return {
          body: {
            message: {
              id: p.messageId,
              threadId: p.threadId,
              authorType: "owner",
              authorId: "owner",
              authorName: "Owner",
              content: p.content,
              attachments: [],
              toolCalls: [],
              createdAt: new Date().toISOString(),
            },
          },
        };
      }
      return { body: {} };
    });

    const store = new ChatStore(openBunSql());
    const client = new PodClient();
    store.setScopeProvider(() => client.meshKey());

    // Pre-upgrade legacy unscoped outbox message (from before v0.2.29, so `meshKey` is undefined!).
    const legacyTid = newId("thread");
    store.putOutbox({
      id: newId("message"),
      threadId: legacyTid,
      content: "LEGACY_PRE_UPGRADE_WORK_A_MSG",
      files: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      state: "waiting",
    });

    const outbox = new ChatOutbox(client, store, {
      keep: (f) => f,
      discard: () => undefined,
      upload: async () => { throw new Error("unexpected"); },
    });

    // Save Mesh A (active, offline) and Mesh B (different mesh, online).
    await client.addPod(urlB, "hp_mesh_b_tok_33333333", "Personal B", false);
    await client.addPod(urlA, "hp_mesh_a_tok_44444444", "Work A", true);

    outbox.start();
    client.start();
    // Wait for Work A health check to fail offline and trigger `failover()`.
    for (let i = 0; i < 60 && client.getSnapshot().url === urlA; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await outbox.flush();
    client.stop();
    outbox.stop();

    const failures: string[] = [];
    if (client.getSnapshot().url === urlB) {
      failures.push("autoFailover silently crossed mesh boundaries from offline Mesh A to online Mesh B!");
    }
    if (sentToB.includes("LEGACY_PRE_UPGRADE_WORK_A_MSG")) {
      failures.push("Pre-upgrade unscoped outbox message from Mesh A was automatically sent to Mesh B!");
    }
    expect(failures).toEqual([]);
  });

  test("R16-F6 [MEDIUM — (b)]: removing Mesh A while Mesh B remains active must NOT purge Mesh B's active memory caches or stop Android forwarding", async () => {
    const client = new PodClient();
    let bridgeFullClearedWhileActive = false;
    let streamClearedAfterSwitchToB = false;

    const urlA = "http://127.0.0.1:49884";
    const urlB = "http://127.0.0.1:49885";
    await client.addPod(urlB, "hp_mesh_b_tok_55555555", "Personal B", false);
    await client.addPod(urlA, "hp_mesh_a_tok_66666666", "Work A", true);

    client.onPurgeCompanyData = (reason, podUrl, meshKey) =>
      purgeMobileCompanyData({
        reason,
        podUrl,
        meshKey,
        pod: client,
        streamStore: {
          clearCompanyViews: () => undefined,
          clearAll: () => {
            if (client.getSnapshot().url === urlB) streamClearedAfterSwitchToB = true;
          },
        },
        bridge: {
          clearSessionData: (opts) => {
            if (opts?.full && client.getSnapshot().url === urlB) bridgeFullClearedWhileActive = true;
          },
        },
      });

    await client.removePod(urlA);
    expect(client.getSnapshot().url).toBe(urlB);
    expect(streamClearedAfterSwitchToB).toBe(false);
    expect(bridgeFullClearedWhileActive).toBe(false);
  });
});

describe("Round 16 Mobile — Soundness Proofs (Controls Verified Strong)", () => {
  test("R16-Sound 1: plain 401 (without signed_out/account_disabled/account_reset code) and RPC unauthorized error delete NOTHING", async () => {
    let mode: "plain_401" | "rpc_unauth" = "plain_401";
    const url = makePodServer(() => {
      if (mode === "plain_401") return { status: 401, body: { error: "unauthorized" }, raw: true };
      return {
        status: 200,
        body: { id: "ignored", ok: false, error: { code: "unauthorized", message: "Sign in to Jira first" } },
        raw: true,
      };
    });

    const store = new ChatStore(openBunSql());
    const client = new PodClient();
    store.setScopeProvider(() => client.meshKey());
    const outbox = new ChatOutbox(client, store, {
      keep: (f) => f,
      discard: () => undefined,
      upload: async () => { throw new Error("nope"); },
    });
    client.onPurgeCompanyData = (reason, podUrl, meshKey) =>
      purgeMobileCompanyData({ reason, podUrl, meshKey, pod: client, chats: store, outbox });

    await client.addPod(url, "hp_unknown_yet_tok_111", "Fresh Mac", true);
    const tid = newId("thread");
    store.save({ threads: [makeThread(tid, "Important chat")] });
    setDraft(`chat:${tid}`, "Important draft");
    outbox.send({ threadId: tid, content: "Important unsent", files: [] });

    await expect(client.rpc("system.health", {})).rejects.toThrow();
    expect(store.thread(tid)?.title).toBe("Important chat");
    expect(getDraft(`chat:${tid}`)).toBe("Important draft");
    expect(outbox.getEntries()).toHaveLength(1);
    expect(await SecureStore.getItemAsync(podTokenKey(url))).toBe("hp_unknown_yet_tok_111");
  });

  test("R16-Sound 2: removing one of two computers in the same mesh (or revoking one key while another computer holds a different key) keeps chats, drafts, and unsent messages", async () => {
    const podId1 = newId("pod");
    const podId2 = newId("pod");
    const url2 = makePodServer((method) => {
      if (method === "system.health") {
        return { body: { ok: true, podId: podId2, version: "0.2.29", protocolVersion: PROTOCOL_VERSION, uptimeSec: 10 } };
      }
      return { body: {} };
    });
    let revoke1 = false;
    const url1 = makePodServer((method) => {
      if (revoke1) return { status: 401, body: { error: "revoked", code: "signed_out" }, raw: true };
      if (method === "system.health") {
        return { body: { ok: true, podId: podId1, version: "0.2.29", protocolVersion: PROTOCOL_VERSION, uptimeSec: 10 } };
      }
      if (method === "mesh.status") {
        return {
          body: {
            podId: podId1,
            podName: "Mac 1",
            advertiseUrl: url1,
            mode: "mesh",
            pods: [],
            peers: [{ podId: podId2, podName: "Mac 2", baseUrl: url2, failures: 0, source: "manual" }],
          },
        };
      }
      return { body: {} };
    });

    const store = new ChatStore(openBunSql());
    const client = new PodClient();
    store.setScopeProvider(() => client.meshKey());
    const outbox = new ChatOutbox(client, store, {
      keep: (f) => f,
      discard: () => undefined,
      upload: async () => { throw new Error("nope"); },
    });
    client.onPurgeCompanyData = (reason, podUrl, meshKey) =>
      purgeMobileCompanyData({ reason, podUrl, meshKey, pod: client, chats: store, outbox });
    client.onMeshMigrate = (from, to) => {
      store.migrateScope(from, to);
      outbox.migrateMesh(from, to);
    };

    // Pair Mac 2 first (so its podId is recorded via health), then Mac 1 with a DIFFERENT key, then discover shared mesh.
    await client.addPod(url2, "hp_distinct_key_mac2_22", "Mac 2", true);
    client.start();
    for (let i = 0; i < 40 && client.getSnapshot().state !== "online"; i++) await new Promise((r) => setTimeout(r, 10));
    client.stop();

    await client.addPod(url1, "hp_distinct_key_mac1_11", "Mac 1", true);
    client.start();
    for (let i = 0; i < 40 && client.getSnapshot().state !== "online"; i++) await new Promise((r) => setTimeout(r, 10));
    await client.syncMeshPeers();
    client.stop();

    const tid = newId("thread");
    store.save({ threads: [makeThread(tid, "Shared mesh chat")] });
    setDraft(`chat:${tid}`, "Shared mesh draft");
    store.putOutbox({
      id: newId("message"),
      threadId: tid,
      content: "Shared mesh unsent",
      files: [],
      meshKey: client.meshKey(),
      createdAt: "2026-01-01T00:00:00.000Z",
      state: "waiting",
    });
    const outbox2 = new ChatOutbox(client, store, {
      keep: (f) => f,
      discard: () => undefined,
      upload: async () => { throw new Error("nope"); },
    });
    client.onPurgeCompanyData = (reason, podUrl, meshKey) =>
      purgeMobileCompanyData({ reason, podUrl, meshKey, pod: client, chats: store, outbox: outbox2 });

    // Mac 1 signs out its key (`code: "signed_out"`) while Mac 2 still holds a different key!
    revoke1 = true;
    await expect(client.rpc("system.health", {})).rejects.toThrow();

    // Mac 1 is gone, Mac 2 stays, and ALL shared chats, drafts, and unsent messages survive!
    expect(client.getPods().map((p) => p.url)).toEqual([url2]);
    expect(store.thread(tid)?.title).toBe("Shared mesh chat");
    expect(getDraft(`chat:${tid}`)).toBe("Shared mesh draft");
    expect(outbox2.getEntries()).toHaveLength(1);
  });

  test("R16-Sound 3: external image redirects to loopback/LAN/CGNAT/IPv6/decimal-IP/hex-IP/file/data are all blocked, and fetchWithoutRedirects uses expo/fetch manual mode", async () => {
    const hostileTargets = [
      "http://127.0.0.1:4242/api/health",
      "http://192.168.1.1/admin",
      "http://10.0.0.1/internal",
      "http://100.64.0.10:4242/x",
      "http://[::1]:4242/x",
      "http://[::ffff:127.0.0.1]:4242/x",
      "http://0x7f000001:4242/x",
      "http://2130706433:4242/x",
      "http://127.1:4242/x",
      "http://localhost.:4242/x",
      "http://169.254.169.254/latest/meta-data/",
      "file:///etc/passwd",
      "data:image/png;base64,iVBORw0KGgo=",
    ];

    for (const loc of hostileTargets) {
      const res = await fetchSafeExternalImageBytes("https://public.example/pic.png", {
        fetchImpl: async () => new Response(null, { status: 302, headers: { location: loc } }),
      });
      expect(res.kind).toBe("blocked");
    }

    // Verify `fetchWithoutRedirects` delegates to `expo/fetch` with `redirect: "manual"` and `credentials: "omit"`.
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1:4242/secret" } }),
    });
    servers.push(srv);
    const before = expoFetchCalls.length;
    const r = await fetchWithoutRedirects(`http://127.0.0.1:${srv.port}/a.png`);
    expect(r.status).toBe(302);
    expect(expoFetchCalls.length).toBe(before + 1);
    expect(expoFetchCalls.at(-1)?.init?.redirect).toBe("manual");
    expect(expoFetchCalls.at(-1)?.init?.credentials).toBe("omit");
  });

  test("R16-Sound 4: validateDataImageUri fails closed on invalid/crafted headers", () => {
    expect(validateDataImageUri("data:image/png;base64,AAAA").ok).toBe(false);
    // 1x1 valid PNG passes
    const validPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    expect(validateDataImageUri(validPng).ok).toBe(true);
  });
});
