import { afterEach, describe, expect, test } from "bun:test";
import { HelmStreamEvent, type PeerSyncProgress } from "@helm/protocol";
import type { SyncTuning } from "../mesh/sync-manager";
import { SIGNATURE_HEADER, signBody, verifyBody } from "../mesh/sync-manager";
import { cleanupDirs, MESH_TOKEN, startDaemon, until, type TestDaemon } from "./helpers";

const started: TestDaemon[] = [];
const servers: { stop(force?: boolean): unknown }[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) s.stop(true);
  for (const d of started.splice(0)) await d.stop().catch(() => undefined);
  cleanupDirs();
});

const PAGE_BYTES = 30_000;
type Fetch = (input: string, init: RequestInit) => Promise<Response>;

async function pod(name: string, sync: Partial<SyncTuning> = {}, fetchImpl?: Fetch) {
  const d = await startDaemon({
    config: { podName: name },
    addPeerWaitMs: 30_000,
    meshSync: { pageBytes: PAGE_BYTES, progressIntervalMs: 0, ...sync },
    ...(fetchImpl ? { fetch: fetchImpl as unknown as typeof fetch } : {}),
  });
  started.push(d);
  return d;
}

/** Small notes, notes that fill a page after a few, and one far above the page size. */
function seed(d: TestDaemon, label: string) {
  for (let i = 0; i < 120; i++) d.daemon.core.memory.recordEpisode({ content: `${label} ${i} ${"y".repeat(i === 60 ? PAGE_BYTES * 5 : i % 4 ? 30 : 9_000)}`, kind: "note" });
}

/** Every op by origin pod, whatever order it arrived in. */
const ops = (d: TestDaemon) => d.daemon.core.db.all("SELECT pod_id, pod_seq, op_id, hash, payload_json FROM op_log ORDER BY pod_id, pod_seq");
const isPage = (url: string) => url.includes("/api/mesh/ops?");
const getPage = (d: TestDaemon, headers: Record<string, string>, init: BunFetchRequestInit = {}) =>
  fetch(`${d.url}/api/mesh/ops?cursors=%7B%7D&limit=500`, { ...init, headers: { "x-helm-mesh-token": MESH_TOKEN, ...headers } });

/** A server on loopback answering every request with `reply`. */
function serve(reply: (req: Request) => Response | Promise<Response>) {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 30, fetch: reply });
  servers.push(s);
  return `http://127.0.0.1:${s.port}`;
}

describe("sync in byte-capped pages", () => {
  test("pull and push both finish across short pages, with correct totals", async () => {
    const a = await pod("alpha");
    const b = await pod("bravo");
    seed(a, "A");
    seed(b, "B");
    const pullTotal = a.daemon.core.countOpsSince(b.daemon.core.getSyncCursor());
    const pushTotal = b.daemon.core.countOpsSince(a.daemon.core.getSyncCursor());
    const events: PeerSyncProgress[] = [];
    b.daemon.hub.subscribe((frame) => {
      const event = HelmStreamEvent.parse(frame.event);
      if (event.type === "mesh.sync.progress" && event.progress.peerUrl === a.url) events.push(event.progress);
    });

    const added = await b.rpc("mesh.add_peer", { url: a.url });

    expect(added.syncedOps).toEqual({ pulled: pullTotal, pushed: pushTotal });
    expect(ops(b)).toEqual(ops(a));
    // Both directions took several pages although every page was far below the 500-op limit.
    expect(new Set(events.map((e) => e.pulledOps)).size).toBeGreaterThan(5);
    expect(new Set(events.map((e) => e.pushedOps)).size).toBeGreaterThan(5);
    for (const e of events.filter((e) => e.phase === "applying" || e.phase === "pushing")) {
      expect(e).toMatchObject({ totalRemoteOps: pullTotal, totalPushOps: pushTotal });
    }
    expect(events.at(-1)).toMatchObject({ phase: "idle", percent: 100, pulledOps: pullTotal, pushedOps: pushTotal });
  });

  for (const [who, oldPuller] of [["an old pod pulls from and pushes to a new one", true], ["a new pod pulls from and pushes to an old one", false]] as const) {
    test(who, async () => {
      // An old pod sends 500-op pages of any size, uncompressed.
      const old = { pageBytes: Infinity };
      const encodings: (string | null)[] = [];
      const plain: Fetch = async (url, init) => {
        const res = await fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), "accept-encoding": "identity" } });
        if (isPage(url)) encodings.push(res.headers.get("content-encoding"));
        return res;
      };
      const a = await pod("alpha", oldPuller ? {} : old);
      const b = await pod("bravo", oldPuller ? old : {}, plain);
      seed(a, "A");
      seed(b, "B");
      await b.rpc("mesh.add_peer", { url: a.url });
      expect(ops(b)).toEqual(ops(a));
      expect(encodings.length).toBeGreaterThan(0);
      expect(encodings.every((e) => e === null)).toBe(true);
    });
  }

  test("a connection dropped mid-page loses nothing and repeats only that page", async () => {
    const requested: string[] = [];
    let drop = true;
    const flaky: Fetch = async (url, init) => {
      const res = await fetch(url, init);
      if (!isPage(url)) return res;
      requested.push(new URL(url).searchParams.get("cursors")!);
      if (!drop || requested.length !== 3) return res;
      drop = false;
      const half = (await res.bytes()).slice(0, 500);
      const body = new ReadableStream({
        start(c) {
          c.enqueue(half);
          queueMicrotask(() => c.error(new Error("connection reset")));
        },
      });
      return new Response(body, { headers: { [SIGNATURE_HEADER]: res.headers.get(SIGNATURE_HEADER)! } });
    };
    const a = await pod("alpha");
    const b = await pod("bravo", {}, flaky);
    seed(a, "A");
    b.daemon.mesh.addPeer(a.url);
    await b.daemon.mesh.tick();
    expect(b.daemon.mesh.peerStates()[0]).toMatchObject({ failures: 1, lastError: "connection reset" });
    await b.daemon.mesh.tick();
    expect(ops(b)).toEqual(ops(a));
    const repeated = requested.filter((c, i) => requested.indexOf(c) !== i);
    expect(repeated).toEqual([requested[2]!]);
  });
});

describe("compressed op pages", () => {
  test("a caller that accepts zstd gets a smaller page whose signature covers the text", async () => {
    const a = await pod("alpha", { pageBytes: 1_000_000 });
    seed(a, "A");
    const plain = await getPage(a, { "accept-encoding": "identity" });
    const text = await plain.text();
    expect(plain.headers.get("content-encoding")).toBeNull();

    const raw = await getPage(a, { "accept-encoding": "gzip, deflate, br, zstd" }, { decompress: false });
    const wire = await raw.bytes();
    expect(raw.headers.get("content-encoding")).toBe("zstd");
    expect(wire.length).toBeLessThan(text.length / 3);
    const decoded = Buffer.from(await Bun.zstdDecompress(wire)).toString("utf8");
    expect(decoded).toBe(text);
    expect(verifyBody(MESH_TOKEN, decoded, raw.headers.get(SIGNATURE_HEADER))).toBe(true);
  });

  test("other callers and tiny replies stay uncompressed", async () => {
    const a = await pod("alpha");
    seed(a, "A");
    for (const accept of ["gzip, deflate", "zstd;q=0, gzip"]) {
      expect((await getPage(a, { "accept-encoding": accept }, { decompress: false })).headers.get("content-encoding")).toBeNull();
    }
    const upToDate = encodeURIComponent(JSON.stringify(a.daemon.core.getSyncCursor()));
    const empty = await fetch(`${a.url}/api/mesh/ops?cursors=${upToDate}`, { headers: { "x-helm-mesh-token": MESH_TOKEN }, decompress: false });
    expect(empty.headers.get("content-encoding")).toBeNull();
    expect(await empty.json()).toMatchObject({ ops: [], more: false });
  });

  test("a compressed page signed with another token is rejected", async () => {
    const b = await pod("bravo");
    const text = JSON.stringify({ ops: [], pad: "z".repeat(5000) });
    const url = serve(async () => new Response(await Bun.zstdCompress(text), { headers: { "content-encoding": "zstd", [SIGNATURE_HEADER]: signBody("other", text) } }));
    await expect(b.daemon.mesh.getFromPeer(url, "/api/mesh/ops")).rejects.toThrow("signature invalid");
  });
});

describe("timeouts on a slow link", () => {
  /** Random and larger than several zstd blocks (128 KB): the reader sees progress one block at a time. */
  const noise = Array.from({ length: 20 }, () => Buffer.from(crypto.getRandomValues(new Uint8Array(48_000))).toString("base64"));
  const text = JSON.stringify({ noise });
  const trickle = (wire: Uint8Array, headers: Record<string, string>, stopAfter = Infinity) =>
    serve(() => {
      const step = Math.ceil(wire.length / 10);
      const body = new ReadableStream({
        async start(c) {
          for (let i = 0; i < 10 && i < stopAfter; i++) {
            c.enqueue(wire.slice(i * step, (i + 1) * step));
            await Bun.sleep(100);
          }
          if (stopAfter === Infinity) c.close();
        },
      });
      return new Response(body, { headers: { ...headers, [SIGNATURE_HEADER]: signBody(MESH_TOKEN, text) } });
    });

  test("a reply that keeps arriving may take longer than the timeout", async () => {
    const b = await pod("bravo");
    const plain = trickle(Buffer.from(text), {});
    const zstd = trickle(await Bun.zstdCompress(text), { "content-encoding": "zstd" });
    for (const url of [plain, zstd]) {
      const t0 = performance.now();
      expect(await b.daemon.mesh.getFromPeer(url, "/x", 600)).toEqual(JSON.parse(text));
      expect(performance.now() - t0).toBeGreaterThan(800);
    }
  });

  test("a reply that stops arriving, or never starts, still times out", async () => {
    const b = await pod("bravo");
    const stalled = trickle(Buffer.from(text), {}, 2);
    const silent = serve(() => new Promise<Response>(() => undefined));
    for (const url of [stalled, silent]) await expect(b.daemon.mesh.getFromPeer(url, "/x", 300)).rejects.toThrow("timed out");
  });

  test("the time allowed for a push grows with its size", async () => {
    const a = await pod("alpha");
    const b = await pod("bravo");
    seed(b, "B");
    const allowed: { bytes: number; ms: number }[] = [];
    const post = b.daemon.mesh.postToPeer.bind(b.daemon.mesh);
    b.daemon.mesh.postToPeer = (url, path, body, timeout) => {
      const bytes = JSON.stringify(body).length;
      if (path === "/api/mesh/ops") allowed.push({ bytes, ms: typeof timeout === "function" ? timeout(bytes) : timeout! });
      return post(url, path, body, timeout);
    };
    await b.rpc("mesh.add_peer", { url: a.url });
    expect(allowed.length).toBeGreaterThan(5);
    // Enough for 256 kbit/s (32 KB/s) with room to spare, and never below the old fixed minute.
    for (const { bytes, ms } of allowed) expect(ms).toBeGreaterThanOrEqual(60_000 + (bytes / 32_000) * 2000);
  });

  test("a peer on a slow link does not hold up the others", async () => {
    const slow = await pod("slow");
    const fast = await pod("fast");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const b = await pod("bravo", {}, async (url, init) => {
      if (url.startsWith(slow.url) && isPage(url)) await gate;
      return fetch(url, init);
    });
    for (const d of [slow, fast]) {
      seed(d, d === slow ? "S" : "F");
      b.daemon.mesh.addPeer(d.url);
    }
    const holds = (d: TestDaemon) => d.daemon.core.countOpsSince(b.daemon.core.getSyncCursor()) === 0;
    const first = b.daemon.mesh.tick();
    await until(async () => holds(fast), 10_000);
    fast.daemon.core.memory.recordEpisode({ content: "written later", kind: "note" });
    await until(async () => {
      await b.daemon.mesh.tick();
      return holds(fast);
    });
    expect(holds(slow)).toBe(false);
    release();
    await first;
    expect(holds(slow)).toBe(true);
  }, 20_000);
});
