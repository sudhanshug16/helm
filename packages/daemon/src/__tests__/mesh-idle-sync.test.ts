import { afterEach, describe, expect, test } from "bun:test";
import { oldEpisode } from "../../../core/src/__tests__/old-memory";
import { cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";

const started: TestDaemon[] = [];
afterEach(async () => {
  for (const d of started.splice(0)) await d.stop().catch(() => undefined);
  cleanupDirs();
});

async function pod(name: string) {
  const d = await startDaemon({ config: { podName: name }, addPeerWaitMs: 30_000 });
  started.push(d);
  return d;
}

/** Background rounds only: `tick()` is what the 5s timer runs. */
const tick = (d: TestDaemon) => d.daemon.mesh.tick();
const cursor = (d: TestDaemon) => d.daemon.core.getSyncCursor();
const write = (d: TestDaemon, content: string) => oldEpisode(d.daemon.core, content);
const has = (d: TestDaemon, content: string) => !!d.daemon.core.db.get("SELECT 1 FROM memory_episodes WHERE content = ?", content);

/** Tick `from` until both pods hold the same ops. */
const settle = (from: TestDaemon, to: TestDaemon) =>
  until(async () => {
    await tick(from);
    return Bun.deepEquals(cursor(from), cursor(to));
  });

/** Two converged pods; both know each other. */
async function pair() {
  const a = await pod("alpha");
  const b = await pod("bravo");
  await b.rpc("mesh.add_peer", { url: a.url });
  await settle(b, a);
  return { a, b };
}

/** Requests `d` sends, plus op-log count/export queries on every pod in `pods`. */
function meter(d: TestDaemon, pods: TestDaemon[]) {
  const calls = { requests: [] as string[], count: 0, export: 0 };
  const { mesh } = d.daemon;
  const post = mesh.postToPeer.bind(mesh);
  const get = mesh.getFromPeer.bind(mesh);
  mesh.postToPeer = (url, path, ...rest) => (calls.requests.push(`POST ${path}`), post(url, path, ...rest));
  mesh.getFromPeer = (url, path, ...rest) => (calls.requests.push(`GET ${path.split("?")[0]}`), get(url, path, ...rest));
  for (const { daemon } of pods) {
    const { oplog } = daemon.core;
    const count = oplog.countOpsSince.bind(oplog);
    const exportPage = oplog.exportPage.bind(oplog);
    oplog.countOpsSince = (...args) => (calls.count++, count(...args));
    oplog.exportPage = (...args) => (calls.export++, exportPage(...args));
  }
  return calls;
}

const HEARTBEAT = "POST /api/mesh/heartbeat";
const SECRETS = "POST /api/mesh/secrets";
const PULL = "GET /api/mesh/ops";
const PUSH = "POST /api/mesh/ops";

describe("idle mesh rounds", () => {
  test("an idle pair only heartbeats and exchanges secrets", async () => {
    const { a, b } = await pair();
    const calls = meter(b, [a, b]);
    for (let i = 0; i < 3; i++) await tick(b);
    expect(calls).toEqual({ requests: [HEARTBEAT, SECRETS, HEARTBEAT, SECRETS, HEARTBEAT, SECRETS], count: 0, export: 0 });
    expect(b.daemon.mesh.peerStates()[0]).toMatchObject({ failures: 0 });
  });

  test("new ops on either side still arrive, moving only in the direction needed", async () => {
    const { a, b } = await pair();
    const calls = meter(b, [a, b]);
    write(a, "from alpha");
    await tick(b);
    expect(has(b, "from alpha")).toBe(true);
    expect(calls.requests).toEqual([HEARTBEAT, PULL, SECRETS]);

    await settle(b, a);
    calls.requests.length = 0;
    write(b, "from bravo");
    await tick(b);
    expect(has(a, "from bravo")).toBe(true);
    expect(calls.requests).toEqual([HEARTBEAT, PUSH, SECRETS]);

    await settle(b, a);
    write(a, "both: alpha");
    write(b, "both: bravo");
    await tick(b);
    expect(has(b, "both: alpha")).toBe(true);
    expect(has(a, "both: bravo")).toBe(true);
  });

  test("a first backfill works from a background round", async () => {
    const a = await pod("alpha");
    const b = await pod("bravo");
    write(a, "old alpha note");
    write(b, "old bravo note");
    b.daemon.mesh.addPeer(a.url);
    await tick(b);
    expect(has(b, "old alpha note")).toBe(true);
    expect(has(a, "old bravo note")).toBe(true);
  });

  test("ops relay A-B-C both ways when A and C only know B", async () => {
    const a = await pod("alpha");
    const b = await pod("bravo");
    const c = await pod("charlie");
    await a.rpc("mesh.add_peer", { url: b.url });
    await c.rpc("mesh.add_peer", { url: b.url });
    await until(async () => {
      await tick(a);
      await tick(c);
      return Bun.deepEquals(cursor(a), cursor(b)) && Bun.deepEquals(cursor(c), cursor(b));
    });
    for (const end of [a, c]) expect(end.daemon.mesh.peerStates().map((p) => p.baseUrl)).toEqual([b.url]);

    write(a, "alpha to charlie");
    await tick(a);
    await tick(c);
    expect(has(c, "alpha to charlie")).toBe(true);

    write(c, "charlie to alpha");
    await tick(c);
    await tick(a);
    expect(has(a, "charlie to alpha")).toBe(true);
  });

  test("rejected ops are retried on the next round, pulled or pushed", async () => {
    const { a, b } = await pair();
    /** Run `fn` while `d` receives every op corrupted, and so rejects it. */
    const rejecting = async (d: TestDaemon, fn: () => Promise<void>) => {
      const { core } = d.daemon;
      const real = core.applyRemoteOps;
      let rejected = 0;
      core.applyRemoteOps = (ops, opts) => {
        const result = real.call(core, ops.map((op) => ({ ...(op as object), hash: "0".repeat(64) })), opts);
        rejected += result.rejected.length;
        return result;
      };
      try {
        await fn();
      } finally {
        core.applyRemoteOps = real;
      }
      expect(rejected).toBeGreaterThan(0);
    };

    write(a, "pull me");
    await rejecting(b, () => tick(b));
    expect(has(b, "pull me")).toBe(false);
    await tick(b);
    expect(has(b, "pull me")).toBe(true);

    await settle(b, a);
    write(b, "push me");
    await rejecting(a, () => tick(b));
    expect(has(a, "push me")).toBe(false);
    await tick(b);
    expect(has(a, "push me")).toBe(true);
  });

  test.each([
    ["missing", undefined],
    ["not whole numbers", { pod_x: 1.5 }],
  ])("a heartbeat reply whose cursor is %s gets the full round", async (_label, badCursor) => {
    const { a, b } = await pair();
    const { mesh } = b.daemon;
    const post = mesh.postToPeer.bind(mesh);
    mesh.postToPeer = async (url, path, ...rest) => {
      const res = await post(url, path, ...rest);
      if (path !== "/api/mesh/heartbeat") return res;
      return Response.json({ ...((await res.json()) as object), cursor: badCursor });
    };
    const calls = meter(b, [a, b]);
    write(a, "from an old pod");
    write(b, "to an old pod");
    await tick(b);
    expect(has(b, "from an old pod")).toBe(true);
    expect(has(a, "to an old pod")).toBe(true);
    expect(calls.requests).toEqual([HEARTBEAT, PULL, PUSH, SECRETS]);
  });

  test("an owner sync does a full round, even when it lands on an idle background round", async () => {
    const { a, b } = await pair();
    const calls = meter(b, [a, b]);
    await b.daemon.mesh.syncNow();
    expect(calls.requests).toEqual([HEARTBEAT, PULL, SECRETS]);
    expect(calls.count).toBeGreaterThan(0);

    // Hold a background round in its secrets exchange, after it skipped the pull.
    calls.requests.length = 0;
    const { mesh } = b.daemon;
    const post = mesh.postToPeer;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    mesh.postToPeer = async (url, path, ...rest) => {
      const res = await post(url, path, ...rest);
      if (path === "/api/mesh/secrets") await held;
      return res;
    };
    const background = tick(b);
    await until(() => calls.requests.includes(SECRETS));
    write(a, "written just before the owner sync");
    const owner = mesh.syncNow();
    release();
    await Promise.all([background, owner]);
    expect(calls.requests).toEqual([HEARTBEAT, SECRETS, HEARTBEAT, PULL, SECRETS]);
    expect(has(b, "written just before the owner sync")).toBe(true);
  });
});
