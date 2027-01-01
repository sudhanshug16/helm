import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GENESIS_HASH, HUB_RUN_BEAT_PATH, HUB_RUN_CLAIM_PATH, newId, RUN_BEAT_MAX_BYTES, RunBeatRequest, RunBeatResponse, RunClaimResponse,
  type OpLogEntry, type PodId, type RunCheckpoint, type RunId, type ThreadId,
} from "@helm/protocol";
import { MAX_BEATS_PER_WINDOW, RunWitnesses } from "../run-witnesses";
import { createHubServer, type HubServer } from "../server";
import { call, createUser, type Json } from "./helpers";

const laptop = newId("pod") as PodId;
const server = newId("pod") as PodId;
const third = newId("pod") as PodId;

let dir: string;
let hub: HubServer;
let alice: { userId: string; key: string };
let bob: { userId: string; key: string };

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "helm-hub-runs-"));
  hub = createHubServer({ dataDir: dir, dbPath: ":memory:", env: {}, log: () => {} });
  alice = await createUser(hub, "alice@example.com");
  bob = await createUser(hub, "bob@example.com");
});
afterEach(async () => {
  await hub.close();
  rmSync(dir, { recursive: true, force: true });
});

const checkpoint = (over: Partial<RunCheckpoint> = {}): RunCheckpoint => ({
  runId: newId("run") as RunId, threadId: newId("thread") as ThreadId, podId: laptop, epoch: 1, rev: 1, base: 0, after: 0, movable: true, steps: [], ...over,
});
let sent = 0;
const beat = async (key: string, body: Json) => {
  const res = await call(hub, "POST", HUB_RUN_BEAT_PATH, { key, body: { sentAt: ++sent, have: {}, ...body } });
  expect(res.status).toBe(200);
  return RunBeatResponse.parse(res.json);
};
/** `podId` claims epoch `epoch`, above the laptop's. */
const claim = async (key: string, runId: string, epoch: number, podId: string) => {
  const res = await call(hub, "POST", HUB_RUN_CLAIM_PATH, { key, body: { runId, epoch, podId, sentAt: ++sent, from: { epoch: epoch - 1, podId: laptop }, silentMs: 0 } });
  expect(res.status).toBe(200);
  return RunClaimResponse.parse(res.json);
};

let seq = 0;
const op = (podId: PodId, entityId: string, table: string, fields: Json, at = ++seq): OpLogEntry => ({
  seq: at, podId, hlc: `${1_730_000_000_000 + ++seq}.0000.${podId}` as OpLogEntry["hlc"], opId: newId("op") as OpLogEntry["opId"],
  kind: "patch", entityId, payload: { table, fields }, prevHash: GENESIS_HASH, hash: "a".repeat(64),
});
const push = async (key: string, ops: OpLogEntry[]) => expect((await call(hub, "POST", "/api/sync/ops", { key, body: { ops } })).status).toBe(200);
const pull = async (key: string, cursor: Json, limit = 500) =>
  (await call(hub, "GET", `/api/sync/ops?limit=${limit}&cursor=${encodeURIComponent(JSON.stringify(cursor))}`, { key })).json as { ops: OpLogEntry[]; hasMore: boolean };

describe("runs on several computers, witnessed by the Hub", () => {
  test("a lid closes, another computer goes on, and the first one learns it when it wakes", async () => {
    const c = checkpoint({ steps: [{ kind: "text", id: "t1", rev: 1, messageId: newId("message") as never, text: "half an ans" }] });
    const working = [{ runId: c.runId, epoch: 1 }];
    await beat(alice.key, { podId: laptop, podName: "Laptop", checkpoints: [c], working });
    await beat(alice.key, { podId: laptop, leaving: "sleep", working });

    const seen = await beat(alice.key, { podId: server });
    expect(seen.pods.find((p) => p.podId === laptop)).toMatchObject({ name: "Laptop", leaving: true });
    expect(seen.checkpoints).toEqual([c]);
    expect((await claim(alice.key, c.runId, 2, server)).ok).toBe(true);

    await beat(alice.key, { podId: server, working: [{ runId: c.runId, epoch: 2 }] });
    const woke = await beat(alice.key, { podId: laptop, working, checkpoints: [{ ...c, rev: 2 }] });
    expect(woke.lost).toEqual([{ runId: c.runId, epoch: 2, podId: server, decided: true }]);
  });

  test("one user's runs, computers and ops are nothing to another user, even with the same ids", async () => {
    const c = checkpoint();
    const working = [{ runId: c.runId, epoch: 1 }];
    await beat(alice.key, { podId: laptop, podName: "Alice's laptop", checkpoints: [c], working });
    await push(alice.key, [op(laptop, newId("task"), "tasks", { title: "Alice's" }, 1)]);

    const bobSees = await beat(bob.key, { podId: server });
    expect(bobSees.pods.map((p) => p.podId)).toEqual([server]);
    expect(bobSees.checkpoints).toEqual([]);
    expect(bobSees.opsCursor).toEqual({});

    // Bob takes, moves and ends a run with that id, and says that pod sleeps. Alice's stays as it was.
    expect((await claim(bob.key, c.runId, 5, server)).ok).toBe(true);
    await beat(bob.key, { podId: laptop, podName: "Bob's", leaving: "sleep" });
    await push(bob.key, [op(server, c.runId, "agent_runs", { status: "cancelled", epoch: 5, pod_id: server })]);
    expect((await beat(alice.key, { podId: laptop, working })).lost).toEqual([]);
    const aliceSees = await beat(alice.key, { podId: third });
    expect(aliceSees.checkpoints).toEqual([c]);
    expect(aliceSees.pods.find((p) => p.podId === laptop)).toMatchObject({ name: "Alice's laptop", leaving: false });
    expect(aliceSees.opsCursor).toEqual({ [laptop]: 1 });
    expect(await claim(alice.key, c.runId, 2, server)).toEqual({ ok: true, holder: { runId: c.runId, epoch: 2, podId: server } });
  });

  test("of many computers that claim a run at once exactly one gets it, for each user", async () => {
    const { runId } = checkpoint();
    const pods = Array.from({ length: 20 }, () => newId("pod") as PodId);
    for (const answers of await Promise.all([alice, bob].map((u) => Promise.all(pods.map((p) => claim(u.key, runId, 2, p)))))) {
      const winners = pods.filter((_, i) => answers[i]!.ok);
      expect(winners).toHaveLength(1);
      expect(new Set(answers.map((a) => a.holder.podId))).toEqual(new Set(winners));
    }
  });

  test("a run that ended by its ops is shown and given to nobody, also when a late beat still has it", async () => {
    for (const status of ["completed", "failed", "cancelled"]) {
      const c = checkpoint();
      await beat(alice.key, { podId: laptop, checkpoints: [c] });
      await push(alice.key, [op(laptop, c.runId, "agent_runs", { status, epoch: 1, pod_id: laptop })]);
      await beat(alice.key, { podId: laptop, checkpoints: [{ ...c, rev: 2 }] });
      expect((await beat(alice.key, { podId: server })).checkpoints).toEqual([]);
      expect((await claim(alice.key, c.runId, 2, server)).ok).toBe(false);
    }
    // A queued run that no beat ever named.
    const unseen = newId("run");
    await push(alice.key, [op(laptop, unseen, "agent_runs", { status: "completed", epoch: 1, pod_id: laptop })]);
    expect((await claim(alice.key, unseen, 2, server)).ok).toBe(false);
  });

  test("the end an old holder reports does not end the run where it went on, but a cancellation does", async () => {
    const c = checkpoint({ podId: server, epoch: 2 });
    await beat(alice.key, { podId: server, checkpoints: [c] });
    await push(alice.key, [op(laptop, c.runId, "agent_runs", { status: "completed", epoch: 1, pod_id: laptop })]);
    expect((await beat(alice.key, { podId: third })).checkpoints).toEqual([c]);
    await push(alice.key, [op(laptop, c.runId, "agent_runs", { status: "cancelled", epoch: 1, pod_id: laptop })]);
    expect((await beat(alice.key, { podId: third })).checkpoints).toEqual([]);
  });

  test("a move the Hub was not asked about reaches the old computer through the ops", async () => {
    const c = checkpoint();
    const working = [{ runId: c.runId, epoch: 1 }];
    await beat(alice.key, { podId: laptop, checkpoints: [c], working });
    await push(alice.key, [op(server, c.runId, "agent_runs", { status: "queued", epoch: 2, pod_id: server })]);
    expect((await beat(alice.key, { podId: laptop, working })).lost).toEqual([{ runId: c.runId, epoch: 2, podId: server, decided: true }]);
  });

  test("only a user's own valid key gets in, and no longer once the user is disabled", async () => {
    const send = (key?: string) => Promise.all([
      call(hub, "POST", HUB_RUN_BEAT_PATH, { key, body: { podId: laptop, sentAt: 1 } }),
      call(hub, "POST", HUB_RUN_CLAIM_PATH, { key, body: { runId: newId("run"), epoch: 2, podId: laptop, sentAt: 2, from: { epoch: 1, podId: laptop }, silentMs: 0 } }),
    ]).then((r) => r.map((x) => x.status));
    expect(await send()).toEqual([401, 401]);
    expect(await send("hk_wrong")).toEqual([401, 401]);
    expect(await send(hub.adminKey)).toEqual([403, 403]);
    expect(await send(alice.key)).toEqual([200, 200]);
    hub.store.updateUser(alice.userId, { disabled: true });
    expect(await send(alice.key)).toEqual([401, 401]);
    expect(await send(bob.key)).toEqual([200, 200]);
  });

  test("a beat that is too large or malformed is refused and changes nothing", async () => {
    const big = checkpoint({ steps: [{ kind: "text", id: "t", rev: 1, messageId: newId("message") as never, text: "x".repeat(RUN_BEAT_MAX_BYTES) }] });
    expect((await call(hub, "POST", HUB_RUN_BEAT_PATH, { key: alice.key, body: { podId: laptop, sentAt: 1, checkpoints: [big] } })).status).toBe(413);
    expect((await call(hub, "POST", HUB_RUN_BEAT_PATH, { key: alice.key, body: { podId: "laptop", sentAt: 1 } })).status).toBe(400);
    expect((await call(hub, "POST", HUB_RUN_CLAIM_PATH, { key: alice.key, body: { runId: big.runId, epoch: 0, podId: laptop, sentAt: 1, from: { epoch: 1, podId: laptop }, silentMs: 0 } })).status).toBe(400);
    const seen = await beat(alice.key, { podId: server });
    expect(seen.pods.map((p) => p.podId)).toEqual([server]);
    expect(seen.checkpoints).toEqual([]);
  });

  test("a beat names the newest op of every computer, and a pull then brings just what is missing, in the order it came", async () => {
    await push(alice.key, [op(laptop, "task_a", "tasks", {}, 1), op(laptop, "task_b", "tasks", {}, 2)]);
    await push(alice.key, [op(server, "task_c", "tasks", {}, 1)]);
    await push(alice.key, [op(laptop, "task_d", "tasks", {}, 3)]);
    await push(bob.key, [op(laptop, "task_bob", "tasks", {}, 9)]);
    const { opsCursor } = await beat(alice.key, { podId: server });
    expect(opsCursor).toEqual({ [laptop]: 3, [server]: 1 });

    const ids = async (cursor: Json, limit?: number) => {
      const { ops, hasMore } = await pull(alice.key, cursor, limit);
      return [ops.map((o) => o.entityId).join(" "), hasMore];
    };
    expect(await ids({})).toEqual(["task_a task_b task_c task_d", false]);
    expect(await ids({}, 2)).toEqual(["task_a task_b", true]);
    expect(await ids({ [laptop]: 2 }, 1)).toEqual(["task_c", true]);
    expect(await ids({ [laptop]: 2, [server]: 1 })).toEqual(["task_d", false]);
    expect(await ids(opsCursor!)).toEqual(["", false]);
  });
});

describe("what the Hub keeps for each user", () => {
  test("too many beats from one user do not hold up another", () => {
    let now = 1_000_000;
    const w = new RunWitnesses(hub.store, () => now);
    for (let i = 0; i < MAX_BEATS_PER_WINDOW; i++) expect(w.admit(alice.userId)).toBe(true);
    expect(w.admit(alice.userId)).toBe(false);
    expect(w.admit(bob.userId)).toBe(true);
    now += 10_000;
    expect(w.admit(alice.userId)).toBe(true);
  });

  test("a disabled user's runs are dropped, and everybody's after a day of silence", () => {
    let now = 1_000_000;
    const w = new RunWitnesses(hub.store, () => now);
    const see = (userId: string) => w.beat(userId, RunBeatRequest.parse({ podId: server, sentAt: ++sent, have: {} })).checkpoints.length;
    const work = (userId: string) => w.beat(userId, RunBeatRequest.parse({ podId: laptop, sentAt: ++sent, checkpoints: [checkpoint()] }));
    work(alice.userId);
    work(bob.userId);
    hub.store.updateUser(alice.userId, { disabled: true });
    now += 60_000;
    expect(see(bob.userId)).toBe(1);
    hub.store.updateUser(alice.userId, { disabled: false });
    expect(see(alice.userId)).toBe(0);
    now += 25 * 3_600_000;
    expect(see(bob.userId)).toBe(0);
  });
});
