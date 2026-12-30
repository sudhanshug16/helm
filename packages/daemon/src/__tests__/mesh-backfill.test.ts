import { afterAll, describe, expect, test } from "bun:test";
import { oldEpisode } from "../../../core/src/__tests__/old-memory";
import { DaemonSystemMethods, HelmStreamEvent, type PeerSyncProgress } from "@helm/protocol";
import { cleanupDirs, MESH_TOKEN, startDaemon, until, type TestDaemon } from "./helpers";

const started: TestDaemon[] = [];
afterAll(async () => {
  for (const d of started.splice(0)) await d.stop().catch(() => undefined);
  cleanupDirs();
});

/** Two daemons start and sync over real HTTP: about 1 s of CPU, but up to 4.5 s on a busy machine. */
const TWO_PODS_TIMEOUT_MS = 20_000;
/** Small pages keep the backfills many chunks long with few ops. Above the 50 ops one sync may stream as single events. */
const CHUNK = 60;

async function pod(name: string, extra: { addPeerWaitMs?: number } = {}) {
  const d = await startDaemon({
    config: { podName: name },
    meshSync: { pullChunk: CHUNK, pushChunk: CHUNK, progressIntervalMs: 0 },
    addPeerWaitMs: extra.addPeerWaitMs ?? 30_000,
  });
  started.push(d);
  return d;
}

/** `n` single-op writes (Tier 1 episodes) on a pod. */
function seedOps(d: TestDaemon, n: number, label: string) {
  d.daemon.core.db.tx(() => {
    for (let i = 0; i < n; i++) oldEpisode(d.daemon.core, `${label} historical note ${i}`);
  });
}

function progressEvents(d: TestDaemon, peerUrl: string): PeerSyncProgress[] {
  const seen: PeerSyncProgress[] = [];
  d.daemon.hub.subscribe((frame) => {
    const event = HelmStreamEvent.parse(frame.event);
    if (event.type === "mesh.sync.progress" && event.progress.peerUrl === peerUrl) seen.push(event.progress);
  });
  return seen;
}

const nonDecreasing = (values: number[]) => values.every((v, i) => i === 0 || v >= values[i - 1]!);

describe("chunked op-log backfill", () => {
  test("GET /api/mesh/ops pages with remaining + totalAvailable", async () => {
    const a = await pod("pager");
    seedOps(a, 300, "pager");
    const total = a.daemon.core.countOpsSince({});
    const res = await fetch(`${a.url}/api/mesh/ops?cursors=${encodeURIComponent("{}")}&limit=100`, { headers: { "x-helm-mesh-token": MESH_TOKEN } });
    const body = (await res.json()) as { ops: unknown[]; more: boolean; remaining: number; totalAvailable: number };
    expect(body.ops).toHaveLength(100);
    expect(body.totalAvailable).toBe(total);
    expect(body.remaining).toBe(total - 100);
    expect(body.more).toBe(true);

    const cursor = a.daemon.core.getSyncCursor();
    const done = await fetch(`${a.url}/api/mesh/ops?cursors=${encodeURIComponent(JSON.stringify(cursor))}&limit=100`, { headers: { "x-helm-mesh-token": MESH_TOKEN } });
    expect(await done.json()).toMatchObject({ ops: [], more: false, remaining: 0, totalAvailable: 0 });
  });

  test("300+ ops pull and push in chunks with monotonic live progress and full convergence", async () => {
    const a = await pod("jalebi");
    const b = await pod("newcomer");
    seedOps(a, 300, "A");
    seedOps(b, 150, "B");
    const remoteTotal = a.daemon.core.countOpsSince(b.daemon.core.getSyncCursor());
    const pushTotal = b.daemon.core.countOpsSince(a.daemon.core.getSyncCursor());
    expect(remoteTotal).toBeGreaterThan(300);

    // A sync under 50 ms reports no speed, and an idle machine is that fast: make every page take a moment.
    const exportOps = a.daemon.mesh.exportOps.bind(a.daemon.mesh);
    a.daemon.mesh.exportOps = (...args) => {
      Bun.sleepSync(15);
      return exportOps(...args);
    };

    const events = progressEvents(b, a.url);
    const added = DaemonSystemMethods["mesh.add_peer"].output.parse(await b.rpc("mesh.add_peer", { url: a.url }));
    expect(added.syncing).toBe(false);
    expect(added.syncedOps.pulled).toBe(remoteTotal);
    expect(added.syncedOps.pushed).toBe(pushTotal);

    // Converged both ways: identical cursors and op logs.
    expect(b.daemon.core.getSyncCursor()).toEqual(a.daemon.core.getSyncCursor());
    expect(b.daemon.core.oplog.count()).toBe(a.daemon.core.oplog.count());
    const episodes = (d: TestDaemon) => d.daemon.core.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM memory_episodes")?.n;
    expect(episodes(b)).toBe(450);
    expect(episodes(a)).toBe(450);

    // Progress streamed per chunk: connecting → pulling/applying → pushing → idle.
    expect(events[0]?.phase).toBe("connecting");
    const phases = new Set(events.map((e) => e.phase));
    for (const phase of ["pulling", "applying", "pushing", "idle"] as const) expect(phases.has(phase)).toBe(true);
    const pulled = events.map((e) => e.pulledOps);
    expect(nonDecreasing(pulled)).toBe(true);
    expect(new Set(pulled).size).toBeGreaterThanOrEqual(Math.ceil(remoteTotal / CHUNK));
    expect(nonDecreasing(events.map((e) => e.pushedOps))).toBe(true);
    expect(new Set(events.map((e) => e.pushedOps)).size).toBeGreaterThanOrEqual(Math.ceil(pushTotal / CHUNK));
    const percents = events.map((e) => e.percent ?? 0);
    expect(nonDecreasing(percents)).toBe(true);
    // The denominator is known from page 1.
    expect(events.find((e) => e.phase === "applying")?.totalRemoteOps).toBe(remoteTotal);
    expect(events.find((e) => e.phase === "applying")?.totalPushOps).toBe(pushTotal);
    const last = events.at(-1)!;
    expect(last).toMatchObject({ phase: "idle", percent: 100, pulledOps: remoteTotal, appliedOps: remoteTotal, pushedOps: pushTotal, peerName: "jalebi" });
    expect(last.lastSyncedAt).toBeString();
    expect(last.opsPerSec).toBeGreaterThan(0);

    const status = DaemonSystemMethods["mesh.sync_status"].output.parse(await b.rpc("mesh.sync_status"));
    expect(status.active).toBe(false);
    expect(status.peers).toContainEqual(expect.objectContaining({ peerUrl: a.url, phase: "idle", pulledOps: remoteTotal, percent: 100 }));

    await b.rpc("mesh.sync");
    const again = DaemonSystemMethods["mesh.sync_status"].output.parse(await b.rpc("mesh.sync_status"));
    expect(again.peers.find((p) => p.peerUrl === a.url)).toMatchObject({ phase: "idle" });
  }, TWO_PODS_TIMEOUT_MS);

  test("add_peer returns fast with syncing: true and the backfill keeps streaming to convergence", async () => {
    const a = await pod("big-mesh");
    const b = await pod("joiner", { addPeerWaitMs: 0 });
    seedOps(a, 360, "big");
    const events = progressEvents(b, a.url);

    const added = DaemonSystemMethods["mesh.add_peer"].output.parse(await b.rpc("mesh.add_peer", { url: a.url }));
    expect(added.syncing).toBe(true);
    expect(added.podName).toBe("big-mesh");

    await until(async () => !DaemonSystemMethods["mesh.sync_status"].output.parse(await b.rpc("mesh.sync_status")).active, 15_000);
    expect(b.daemon.core.getSyncCursor()).toEqual(a.daemon.core.getSyncCursor());
    expect(events.at(-1)).toMatchObject({ phase: "idle", percent: 100 });
    expect(nonDecreasing(events.map((e) => e.pulledOps))).toBe(true);
    // The peer was persisted even though the backfill finished after the RPC returned.
    expect((await b.rpc("mesh.status")).peers).toContainEqual(expect.objectContaining({ baseUrl: a.url, source: "manual" }));
  }, TWO_PODS_TIMEOUT_MS);

  test("an unreachable peer reports an error phase once in sync_status", async () => {
    const b = await pod("lonely");
    b.daemon.mesh.addPeer("http://127.0.0.1:1", "config");
    await b.rpc("mesh.sync");
    const status = DaemonSystemMethods["mesh.sync_status"].output.parse(await b.rpc("mesh.sync_status"));
    expect(status.active).toBe(false);
    expect(status.peers.find((p) => p.peerUrl === "http://127.0.0.1:1")).toMatchObject({ phase: "error", error: expect.stringContaining("Can't reach") });
  });
});
