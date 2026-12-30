import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { SyncCursor } from "@helm/core";
import { oldEpisode } from "../../../core/src/__tests__/old-memory";
import { DICTATION_HISTORY_SETTING_KEY, type PeerSyncProgress } from "@helm/protocol";
import { PULL_GAP_MS } from "../mesh/sync-manager";
import { cleanupDirs, MESH_TOKEN, startDaemon, until, type TestDaemon } from "./helpers";

const started: TestDaemon[] = [];
afterEach(async () => {
  setSystemTime();
  for (const d of started.splice(0)) await d.stop().catch(() => undefined);
  cleanupDirs();
});

const CHUNK = 50;
type Fetch = (input: string, init: RequestInit) => Promise<Response>;

/** A pod that counts the batches pushed to it and the ops it was sent twice. */
async function pod(name: string, fetchImpl?: Fetch) {
  const d = await startDaemon({
    config: { podName: name },
    addPeerWaitMs: 30_000,
    meshSync: { pullChunk: CHUNK, pushChunk: CHUNK, progressIntervalMs: 0 },
    ...(fetchImpl ? { fetch: fetchImpl as unknown as typeof fetch } : {}),
  });
  started.push(d);
  const got = { pushes: 0, duplicates: 0 };
  const { mesh, core } = d.daemon;
  const importOps = mesh.importOps.bind(mesh);
  mesh.importOps = (ops) => (got.pushes++, importOps(ops));
  const apply = core.applyRemoteOps.bind(core);
  core.applyRemoteOps = (ops, opts) => {
    const result = apply(ops, opts);
    got.duplicates += result.duplicates;
    return result;
  };
  return Object.assign(d, { got });
}

const tick = (d: TestDaemon) => d.daemon.mesh.tick();
const cursor = (d: TestDaemon) => d.daemon.core.getSyncCursor();
const write = (d: TestDaemon, content: string) => oldEpisode(d.daemon.core, content);
const has = (d: TestDaemon, content: string) => !!d.daemon.core.db.get("SELECT 1 FROM memory_episodes WHERE content = ?", content);
const holdsAllOf = (d: TestDaemon, source: TestDaemon) => source.daemon.core.countOpsSince(cursor(d)) === 0;
const seed = (d: TestDaemon, n = 300) => d.daemon.core.db.tx(() => {
  for (let i = 0; i < n; i++) write(d, `${d.daemon.core.podId} old note ${i}`);
});
const isPull = (url: string) => url.includes("/api/mesh/ops?");

/** One pull request as pod `as` sends it. The reply is returned, not applied. */
async function pull(from: TestDaemon, at: SyncCursor, as?: TestDaemon) {
  const res = await fetch(`${from.url}/api/mesh/ops?cursors=${encodeURIComponent(JSON.stringify(at))}&limit=${CHUNK}${as ? `&pod=${as.daemon.core.podId}` : ""}`, {
    headers: { "x-helm-mesh-token": MESH_TOKEN },
  });
  return (await res.json()) as { ops: unknown[]; more: boolean };
}
/** One pull that lands. */
const pullAndApply = async (to: TestDaemon, from: TestDaemon) => to.daemon.core.applyRemoteOps((await pull(from, cursor(to), to)).ops);

/** `a` has a long log and knows `b`, which has none of it. Only `a` runs rounds; `b` pulls when the test says so. */
async function behind() {
  const a = await pod("alpha");
  const b = await pod("bravo");
  seed(a);
  a.daemon.mesh.addPeer(b.url);
  return { a, b };
}

/** `b` pulls from `a` over a link where the test holds the third page until `release()`. */
async function longPull() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let pages = 0;
  const a = await pod("alpha");
  const b = await pod("bravo", async (url, init) => {
    const res = await fetch(url, init);
    if (url.startsWith(a.url) && isPull(url) && ++pages === 3) await gate;
    return res;
  });
  seed(a);
  b.daemon.mesh.addPeer(a.url);
  a.daemon.mesh.addPeer(b.url);
  const pulling = tick(b);
  await until(() => pages === 3);
  return { a, b, release, pulling };
}

describe("a peer that is pulling our log is not pushed the same ops", () => {
  test("a first sync with both pods ticking sends every op once", async () => {
    const { a, b, release, pulling } = await longPull();
    for (let i = 0; i < 3; i++) await tick(a);
    expect(b.got.pushes).toBe(0);
    release();
    await pulling;
    expect(holdsAllOf(b, a)).toBe(true);
    expect(b.got.duplicates).toBe(0);
  });

  test("a push that already started stops once the peer pulls", async () => {
    const { a, b } = await behind();
    const importOps = b.daemon.mesh.importOps;
    b.daemon.mesh.importOps = (ops) => {
      const reply = importOps(ops);
      // What `b`'s own round does meanwhile.
      if (b.got.pushes === 1) a.daemon.mesh.exportOps(cursor(b), CHUNK, b.daemon.core.podId);
      return reply;
    };
    await tick(a);
    expect(b.got.pushes).toBe(1);
  });

  test("during a long pull, new ops still arrive both ways", async () => {
    const { a, b, release, pulling } = await longPull();
    write(a, "new on alpha");
    write(b, "new on bravo");
    await tick(a);
    // `b`'s own round is stuck in its pull; `a`'s rounds are not held up by it.
    expect(has(a, "new on bravo")).toBe(true);
    release();
    await pulling;
    expect(has(b, "new on alpha")).toBe(true);
  });

  test("a pod a few ops behind is pushed to at once, even right after it pulled", async () => {
    const { a, b } = await behind();
    await a.daemon.mesh.syncNow();
    write(a, "one");
    await pullAndApply(b, a);
    write(a, "two");
    await tick(a);
    expect(has(b, "two")).toBe(true);
  });

  test("an owner sync pushes whatever the peer is doing", async () => {
    const { a, b } = await behind();
    await pull(a, cursor(b), b);
    await a.daemon.mesh.syncNow();
    expect(holdsAllOf(b, a)).toBe(true);
  });

  test("an owner sync that lands on a round that left its push out still pushes", async () => {
    const { a, b } = await behind();
    await pull(a, cursor(b), b);
    const { mesh } = a.daemon;
    const post = mesh.postToPeer.bind(mesh);
    let owner: Promise<unknown> | undefined;
    mesh.postToPeer = (url, path, ...rest) => {
      if (path === "/api/mesh/secrets") owner ??= mesh.syncNow();
      return post(url, path, ...rest);
    };
    await tick(a);
    await owner;
    expect(holdsAllOf(b, a)).toBe(true);
  });
});

describe("pushes come back when pulling does not deliver", () => {
  test("the pod stops mid-pull", async () => {
    const { a, b } = await behind();
    await pullAndApply(b, a);
    await pull(a, cursor(b), b);
    const asked = Date.now();
    setSystemTime(asked + PULL_GAP_MS - 5_000);
    await tick(a);
    expect(b.got.pushes).toBe(0);
    setSystemTime(asked + PULL_GAP_MS + 5_000);
    await tick(a);
    expect(holdsAllOf(b, a)).toBe(true);
  });

  test("one dropped connection does not bring duplicates; the retry finishes", async () => {
    let pages = 0;
    const a = await pod("alpha");
    const b = await pod("bravo", async (url, init) => {
      const res = await fetch(url, init);
      if (isPull(url) && ++pages === 3) throw new Error("connection reset");
      return res;
    });
    seed(a);
    b.daemon.mesh.addPeer(a.url);
    a.daemon.mesh.addPeer(b.url);
    await tick(b);
    expect(b.daemon.mesh.peerStates()[0]).toMatchObject({ failures: 1 });
    await tick(a);
    expect(b.got.pushes).toBe(0);
    await tick(b);
    expect(holdsAllOf(b, a)).toBe(true);
    expect(b.got.duplicates).toBe(0);
  });

  test("pulls that never deliver, although a third pod keeps moving the cursor", async () => {
    const { a, b } = await behind();
    const c = await pod("charlie");
    for (let i = 0; i < 3; i++) {
      // The reply is lost on the way to `b`, which meanwhile gets something new from `c`.
      await pull(a, cursor(b), b);
      if (i < 2) await tick(a);
      expect(b.got.pushes).toBe(0);
      write(c, `from charlie ${i}`);
      b.daemon.core.applyRemoteOps(c.daemon.core.exportOpsSince(cursor(b)));
    }
    await tick(a);
    expect(holdsAllOf(b, a)).toBe(true);
  });

  test("a pod whose pulls failed is not trusted again until it is caught up", async () => {
    const { a, b } = await behind();
    for (let i = 0; i < 3; i++) await pull(a, cursor(b), b);
    // Our push moved its cursor, not its own pull.
    await a.daemon.mesh.postToPeer(b.url, "/api/mesh/ops", { ops: a.daemon.core.exportOpsSince(cursor(b), CHUNK) });
    await pull(a, cursor(b), b);
    await tick(a);
    expect(holdsAllOf(b, a)).toBe(true);

    await tick(a);
    seed(a, 200);
    await pull(a, cursor(b), b);
    const before = b.got.pushes;
    await tick(a);
    expect(b.got.pushes).toBe(before);
  });

  test("a pod that cannot reach us, or is too old to say who is pulling, is pushed to as before", async () => {
    const { a, b } = await behind();
    await pull(a, cursor(b));
    await tick(a);
    expect(holdsAllOf(b, a)).toBe(true);
  });
});

describe("more than two pods", () => {
  test("only the pulling pod is skipped, not others at the same address, and it still gets their ops", async () => {
    const { a, b } = await behind();
    const c = await pod("charlie");
    write(c, "only on charlie");
    a.daemon.mesh.addPeer(c.url);
    await pullAndApply(b, a);
    await tick(a);
    expect(b.got.pushes).toBe(0);
    expect(holdsAllOf(c, a)).toBe(true);
    expect(has(a, "only on charlie")).toBe(true);

    // `b` does not know `c`: the op reaches it at the end of the same pull.
    for (let more = true; more; ) {
      const page = await pull(a, cursor(b), b);
      b.daemon.core.applyRemoteOps(page.ops);
      more = page.more;
    }
    expect(has(b, "only on charlie")).toBe(true);
    expect(b.got.pushes).toBe(0);
  });

  test("a third pod still pushes what it has", async () => {
    const { a, b } = await behind();
    const c = await pod("charlie");
    write(c, "only on charlie");
    c.daemon.mesh.addPeer(b.url);
    await pull(a, cursor(b), b);
    await tick(c);
    expect(has(b, "only on charlie")).toBe(true);
  });
});

describe("progress on the pod being pulled from", () => {
  test("it shows how far the peer is until the peer is done", async () => {
    const { a, b } = await behind();
    const events: PeerSyncProgress[] = [];
    a.daemon.hub.subscribe(({ event }) => {
      if (event.type === "mesh.sync.progress") events.push(event.progress);
    });
    const total = a.daemon.core.countOpsSince(cursor(b));
    await pullAndApply(b, a);
    await tick(a);
    expect(events.at(-1)).toMatchObject({ peerUrl: b.url, peerName: "bravo", phase: "pushing", pushedOps: CHUNK, totalPushOps: total, percent: Math.floor((CHUNK / total) * 1000) / 10 });
    expect(a.daemon.mesh.syncStatus()).toMatchObject({ active: true, peers: [{ phase: "pushing", pushedOps: CHUNK }] });

    events.length = 0;
    await pullAndApply(b, a);
    // A small change the other way, which streams as events, must neither end the progress nor reload clients.
    b.daemon.core.settings.set(DICTATION_HISTORY_SETTING_KEY, []);
    await tick(a);
    expect(holdsAllOf(a, b)).toBe(true);
    expect(events.map((e) => [e.phase, e.appliedOps])).toEqual([["pushing", 0]]);
    expect(events[0]!.pushedOps).toBe(CHUNK * 2);

    while (!holdsAllOf(b, a)) await pullAndApply(b, a);
    await tick(a);
    expect(events.at(-1)).toMatchObject({ phase: "idle", percent: 100, appliedOps: 0 });
    expect(events.at(-1)!.pushedOps).toBe(events.at(-1)!.totalPushOps!);
    expect(a.daemon.mesh.syncStatus().active).toBe(false);
    const seen = events.length;
    await tick(a);
    expect(events).toHaveLength(seen);
  });

  test("ops pulled from the peer in bulk meanwhile still make clients reload", async () => {
    const { a, b } = await behind();
    const phases: string[] = [];
    a.daemon.hub.subscribe(({ event }) => {
      if (event.type === "mesh.sync.progress") phases.push(`${event.progress.phase} ${event.progress.appliedOps > 0}`);
    });
    await pull(a, cursor(b), b);
    seed(b, 100);
    await tick(a);
    expect(phases.slice(-2)).toEqual(["idle true", "pushing false"]);
  });
});
