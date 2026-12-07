import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonSystemMethods, RpcMethods } from "@helm/protocol";
import { authenticateOwner, isOwnerToken } from "../auth";
import { resolveConfig } from "../config";
import {
  emptySharedPodConfig, mergeSharedPodConfig, readSharedPodConfig, SharedPodConfigStore,
} from "../mesh/shared-pod-config";
import { cleanupDirs, MESH_TOKEN, OWNER_TOKEN, startDaemon, type TestDaemon } from "./helpers";

const started: TestDaemon[] = [];
afterAll(async () => {
  for (const d of started.splice(0)) await d.stop().catch(() => undefined);
  cleanupDirs();
});

const tmp = () => mkdtempSync(join(tmpdir(), "helm-shared-pods-"));

describe("owner auth accepts the shared mesh token", () => {
  const config = resolveConfig({ dataDir: tmp(), ownerToken: "owner-secret-0001", chromeToken: "chrome-secret-001", meshToken: "mesh-secret-00001" }, {});
  const remote = (headers: Record<string, string> = {}, url = "http://100.75.158.99:4242/api/rpc") =>
    new Request(url, { headers: { host: "100.75.158.99:4242", ...headers } });

  test("bearer owner token or mesh token authenticate; anything else is rejected", () => {
    expect(authenticateOwner(remote({ authorization: "Bearer owner-secret-0001" }), "100.64.0.2", config)).toBe(true);
    expect(authenticateOwner(remote({ authorization: "Bearer mesh-secret-00001" }), "100.64.0.2", config)).toBe(true);
    expect(authenticateOwner(remote({ authorization: "Bearer mesh-secret-00002" }), "100.64.0.2", config)).toBe(false);
    expect(authenticateOwner(remote({ authorization: "Bearer chrome-secret-001" }), "100.64.0.2", config)).toBe(false);
    expect(authenticateOwner(remote(), "100.64.0.2", config)).toBe(false);
  });

  test("?token= on WebSocket upgrades accepts the mesh token only when query tokens are allowed", () => {
    const ws = remote({}, "http://100.75.158.99:4242/ws/events?token=mesh-secret-00001");
    expect(authenticateOwner(ws, "100.64.0.2", config, { allowQueryToken: true })).toBe(true);
    expect(authenticateOwner(ws, "100.64.0.2", config)).toBe(false);
    const wrong = remote({}, "http://100.75.158.99:4242/ws/events?token=nope");
    expect(authenticateOwner(wrong, "100.64.0.2", config, { allowQueryToken: true })).toBe(false);
  });

  test("an empty mesh token never matches", () => {
    expect(isOwnerToken("", { ownerToken: "owner-secret-0001", meshToken: "" })).toBe(false);
    expect(isOwnerToken("owner-secret-0001", { ownerToken: "owner-secret-0001", meshToken: "" })).toBe(true);
  });

  test("a remote Desktop thin client reaches RPC with the mesh token over HTTP", async () => {
    const d = await startDaemon({ config: { allowLoopbackNoAuth: false } });
    started.push(d);
    expect((await d.rpcRaw("system.health", {})).status).toBe(401);
    expect((await d.rpcRaw("system.health", {}, { authorization: `Bearer ${MESH_TOKEN}` })).status).toBe(200);
    expect((await d.rpcRaw("system.health", {}, { authorization: `Bearer ${OWNER_TOKEN}` })).status).toBe(200);
    expect((await d.rpcRaw("system.health", {}, { authorization: "Bearer not-a-token" })).status).toBe(401);
  });
});

describe("shared pod config (pods.json)", () => {
  test("reads missing or corrupt files as the empty default", () => {
    const dir = tmp();
    expect(readSharedPodConfig(join(dir, "pods.json"))).toEqual(emptySharedPodConfig());
    writeFileSync(join(dir, "pods.json"), "{ not json");
    expect(readSharedPodConfig(join(dir, "pods.json"))).toEqual(emptySharedPodConfig());
  });

  test("merge keeps Desktop's mode, pin, tokens and custom pods while refreshing helmd's entries", () => {
    const existing = {
      version: 1 as const, mode: "pinned" as const, pinnedUrl: "http://100.75.158.99:4242", meshToken: "old-mesh",
      pods: [
        { name: "custom", baseUrl: "https://pod.example/", token: "hand-entered" },
        { podId: "pod_jalebi", name: "old-name", baseUrl: "http://100.75.158.99:4242", lastSeenAt: "2026-12-01T00:00:00.000Z" },
        { podId: "pod_gone", name: "gone", baseUrl: "http://100.64.0.9:4242" },
      ],
    };
    const merged = mergeSharedPodConfig(existing, {
      local: { podId: "pod_mba", name: "sudhanshu-mba", urls: ["http://127.0.0.1:4242", "http://100.123.160.13:4242"] },
      pods: [{ podId: "pod_jalebi", name: "jalebi", baseUrl: "http://100.75.158.99:4242/" }, { podId: "pod_mba", name: "self", baseUrl: "http://100.123.160.13:4242" }],
      remove: [{ podId: "pod_gone" }],
      meshToken: "new-mesh",
    });
    expect(merged.mode).toBe("pinned");
    expect(merged.pinnedUrl).toBe("http://100.75.158.99:4242");
    expect(merged.meshToken).toBe("new-mesh");
    expect(merged.pods).toEqual([
      { name: "custom", baseUrl: "https://pod.example", token: "hand-entered" },
      { podId: "pod_jalebi", name: "jalebi", baseUrl: "http://100.75.158.99:4242", lastSeenAt: "2026-12-01T00:00:00.000Z" },
      { podId: "pod_mba", name: "sudhanshu-mba", baseUrl: "http://127.0.0.1:4242", isLocal: true },
      { podId: "pod_mba", name: "sudhanshu-mba", baseUrl: "http://100.123.160.13:4242", isLocal: true },
    ]);
  });

  test("the store writes 0600 and only rewrites on change", () => {
    const store = SharedPodConfigStore.forDataDir(tmp());
    store.update({ meshToken: "m", pods: [{ baseUrl: "http://100.1.2.3:4242", name: "a" }] });
    expect(statSync(store.file).mode & 0o777).toBe(0o600);
    const before = statSync(store.file).mtimeMs;
    store.update({ meshToken: "m", pods: [{ baseUrl: "http://100.1.2.3:4242", name: "a" }] });
    expect(statSync(store.file).mtimeMs).toBe(before);
    expect(store.read().pods).toEqual([{ baseUrl: "http://100.1.2.3:4242", name: "a" }]);
  });

  test("helmd records itself on start, peers on add_peer, and drops them on remove_peer", async () => {
    const a = await startDaemon({ config: { podName: "jalebi", meshToken: undefined } });
    const b = await startDaemon({ config: { podName: "mba", meshToken: undefined } });
    started.push(a, b);
    const file = join(b.daemon.config.dataDir, "pods.json");
    const read = () => JSON.parse(readFileSync(file, "utf8"));
    expect(read().pods).toEqual([{ podId: b.daemon.core.podId, name: "mba", baseUrl: b.url, isLocal: true }]);
    expect(read().meshToken).toBe(b.daemon.config.meshToken);
    expect(statSync(file).mode & 0o777).toBe(0o600);

    const info = DaemonSystemMethods["mesh.join_info"].output.parse(await a.rpc("mesh.join_info"));
    await b.rpc("mesh.add_peer", { joinCode: info.joinCode });
    const paired = read();
    expect(paired.meshToken).toBe(a.daemon.config.meshToken);
    expect(paired.pods).toContainEqual(expect.objectContaining({ podId: a.daemon.core.podId, name: "jalebi", baseUrl: a.url }));

    // A learned B from its heartbeat and recorded it too.
    const aPods = JSON.parse(readFileSync(join(a.daemon.config.dataDir, "pods.json"), "utf8")).pods as { podId?: string }[];
    expect(aPods.map((p) => p.podId)).toContain(b.daemon.core.podId);

    // The mesh token now authenticates the Desktop thin client on A directly.
    expect((await a.rpcRaw("mesh.pods.list", {}, { authorization: `Bearer ${paired.meshToken}` })).status).toBe(200);

    await b.rpc("mesh.remove_peer", { url: a.url });
    expect(read().pods.map((p: { podId?: string }) => p.podId)).toEqual([b.daemon.core.podId]);
  });
});

describe("memory browsing over HTTP", () => {
  test("memory.episodes.list, memory.facts.list and memory.search episodes", async () => {
    const d = await startDaemon();
    started.push(d);
    d.daemon.core.memory.recordEpisode({ kind: "note", content: "Deploy freeze every Friday afternoon.", metadata: { title: "MEMORY.md", path: "MEMORY.md" } });
    d.daemon.core.memory.upsertFact({ entity: "deploys", predicate: "frozen_on", object: "Friday afternoons" });
    const episodes = RpcMethods["memory.episodes.list"].output.parse(await d.rpc("memory.episodes.list", {}));
    expect(episodes.total).toBe(1);
    expect(episodes.episodes[0]?.metadata.title).toBe("MEMORY.md");
    const facts = RpcMethods["memory.facts.list"].output.parse(await d.rpc("memory.facts.list", {}));
    expect(facts).toMatchObject({ total: 1, entities: [{ entity: "deploys", count: 1 }] });
    const search = RpcMethods["memory.search"].output.parse(await d.rpc("memory.search", { query: "friday deploy" }));
    expect(search.hits.length).toBeGreaterThan(0);
    expect(search.episodes?.[0]?.metadata.path).toBe("MEMORY.md");
  });
});
