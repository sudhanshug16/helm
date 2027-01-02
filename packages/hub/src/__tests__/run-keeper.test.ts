import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GENESIS_HASH, HUB_RUN_BEAT_PATH, HUB_RUN_CLAIM_PATH, newId, NOBODY, POD_SILENT_MS, RUN_BEAT_MAX_BYTES, RUN_HUB_LEFT_PREFIX, RunBeatRequest, RunBeatResponse, RunClaimResponse,
  type OpLogEntry, type PodId, type RunCheckpoint, type RunHolder, type RunId, type ThreadId,
} from "@helm/protocol";
import { HubStore } from "../db";
import { MAX_BEATS_PER_WINDOW, MAX_CHECKPOINT_CHARS, MAX_PODS, MAX_RUNS, MAX_WORD_CHARS, RunKeepers } from "../run-keeper";
import { createHubServer, type HubServer } from "../server";
import { call, createUser, type Json } from "./helpers";

const laptop = newId("pod") as PodId;
const server = newId("pod") as PodId;
const third = newId("pod") as PodId;

const checkpoint = (over: Partial<RunCheckpoint> = {}): RunCheckpoint => ({
  runId: newId("run") as RunId, threadId: newId("thread") as ThreadId, podId: laptop, epoch: 1, rev: 1, base: 0, after: 0, steps: [], ...over,
});
const text = (chars: number) => [{ kind: "text" as const, id: "t", rev: 1, messageId: newId("message") as never, text: "x".repeat(chars) }];
let sent = 0;
let seq = 0;
const op = (podId: PodId, entityId: string, table: string, fields: Json, at = ++seq): OpLogEntry => ({
  seq: at, podId, hlc: `${1_730_000_000_000 + ++seq}.0000.${podId}` as OpLogEntry["hlc"], opId: newId("op") as OpLogEntry["opId"],
  kind: "patch", entityId, payload: { table, fields }, prevHash: GENESIS_HASH, hash: "a".repeat(64),
});

/** The Hub's part without the network, in a time of its own. */
function keeper() {
  const store = new HubStore(":memory:");
  const addUser = (email: string) => store.createUser({ email, name: "", role: "member", allowedProviders: [], monthlyTokenLimit: null }).id;
  const users = [addUser("alice@example.com"), addUser("bob@example.com")] as const;
  const time = { now: 1_000_000 };
  const start = () => new RunKeepers(store, () => time.now, undefined, () => time.now);
  let keepers = start();
  const beat = (over: Partial<RunBeatRequest> = {}, user: string = users[0]) => {
    const answer = keepers.beat(user, RunBeatRequest.parse({ podId: laptop, sentAt: ++sent, yields: true, have: {}, ...over }));
    if ("late" in answer) throw new Error(`late: ${answer.late}`);
    return answer;
  };
  /** `podId` claims the run from the laptop, or from `from`. */
  const claim = (runId: RunId, podId: PodId, from: Omit<RunHolder, "runId"> = { epoch: 1, podId: laptop }, user: string = users[0]) =>
    keepers.claim(user, { runId, podId, epoch: from.epoch + 2, from, sentAt: ++sent });
  const t = {
    store, users, time, beat, claim,
    get keepers() { return keepers; },
    learn: (ops: OpLogEntry[]) => keepers.learnFromOps(users[0], ops),
    /** Started again a moment ago, or `ms` ago. */
    restart: (ms = 0) => { time.now++; keepers = start(); time.now += ms; },
  };
  time.now += POD_SILENT_MS; // it has listened for a while
  return t;
}

describe("who gets a run", () => {
  test("a computer that wakes up learns that another one took its run, and its late checkpoint is ignored", () => {
    const { time, beat, claim } = keeper();
    const c = checkpoint();
    const working = [{ runId: c.runId, epoch: 1 }];
    expect(beat({ checkpoints: [c], working }).lost).toEqual([]);
    time.now += POD_SILENT_MS - 1;
    expect(claim(c.runId, server)).toEqual({ ok: false, holder: { runId: c.runId, epoch: 1, podId: laptop } });
    time.now += 1;
    expect(claim(c.runId, server)).toEqual({ ok: true, holder: { runId: c.runId, epoch: 3, podId: server } });
    beat({ podId: server, working: [{ runId: c.runId, epoch: 3 }] });
    expect(beat({ checkpoints: [{ ...c, rev: 9 }], working }).lost).toEqual([{ runId: c.runId, epoch: 3, podId: server, decided: true }]);
    expect(beat({ podId: third }).checkpoints).toEqual([]);
  });

  test("a goodbye frees a run at once, until its computer is heard again", () => {
    const { beat, claim } = keeper();
    const { runId } = checkpoint();
    const working = [{ runId, epoch: 1 }];
    beat({ working, leaving: "sleep" });
    beat({ working });
    expect(claim(runId, server).ok).toBe(false);
    beat({ working, leaving: "sleep" });
    expect(claim(runId, server).ok).toBe(true);
  });

  test("a Hub that just started waits before it takes silence for an answer; a goodbye that it heard itself is one", () => {
    const { time, beat, claim, restart } = keeper();
    const [silent, leaving] = [checkpoint(), checkpoint({ podId: third })];
    beat();
    time.now += 2 * POD_SILENT_MS;
    restart(POD_SILENT_MS - 1);
    beat({ podId: third, leaving: "shutdown" });
    expect(claim(silent.runId, server).ok).toBe(false);
    expect(claim(leaving.runId, server, { epoch: 1, podId: third }).ok).toBe(true);
    time.now += 1;
    expect(claim(silent.runId, server).ok).toBe(true);
  });

  test("a claim makes the old owner wait, and is free again when the claimer does not use it", () => {
    const { beat, claim } = keeper();
    const { runId } = checkpoint();
    const working = [{ runId, epoch: 1 }];
    beat({ working, leaving: "sleep" });
    const late = ++sent;
    expect(claim(runId, server).ok).toBe(true);
    expect(beat({ working }).lost).toEqual([{ runId, epoch: 3, podId: server, decided: false }]);
    // Sent before the claim, or while it goes on: says nothing about it.
    beat({ podId: server, sentAt: late });
    beat({ podId: server, claims: [runId] });
    expect(claim(runId, third).ok).toBe(false);
    beat({ podId: server });
    expect(beat({ working }).lost).toEqual([]);
    beat({ working, leaving: "sleep" });
    expect(claim(runId, third).ok).toBe(true);
  });

  test("a claimer that vanishes is gone like any other: the next one claims above it", () => {
    const { time, beat, claim } = keeper();
    const { runId } = checkpoint();
    beat({ leaving: "sleep" });
    beat({ podId: server });
    expect(claim(runId, server).ok).toBe(true);
    const { holder } = claim(runId, third);
    expect(holder).toEqual({ runId, epoch: 3, podId: server });
    expect(claim(runId, third, holder).ok).toBe(false);
    time.now += POD_SILENT_MS;
    expect(claim(runId, third, holder)).toEqual({ ok: true, holder: { runId, epoch: 5, podId: third } });
  });

  test("who asks for the run of a claimer that gave it back does not get it from the one that has it now", () => {
    const { beat, claim } = keeper();
    const { runId } = checkpoint();
    beat({ leaving: "sleep" });
    for (const claimer of [server, third].sort().reverse()) {
      // The one with the higher id claims first, gives it back and leaves; the other one gets the same epoch.
      expect(claim(runId, claimer).ok).toBe(true);
      if (claimer === [server, third].sort()[1]) beat({ podId: claimer, leaving: "sleep" });
      else beat({ podId: claimer, working: [{ runId, epoch: 3 }] });
    }
    const [now, before] = [server, third].sort() as [PodId, PodId];
    expect(claim(runId, newId("pod") as PodId, { epoch: 3, podId: before })).toEqual({ ok: false, holder: { runId, epoch: 3, podId: now } });
  });

  test("of many that claim a run at once exactly one gets it, and may ask again", () => {
    const { beat, claim } = keeper();
    const { runId } = checkpoint();
    beat({ leaving: "sleep" });
    const pods = Array.from({ length: 20 }, () => newId("pod") as PodId);
    const answers = pods.map((p) => claim(runId, p));
    expect(answers.map((a) => a.ok)).toEqual(pods.map((_, i) => i === 0));
    expect(new Set(answers.map((a) => a.holder.podId))).toEqual(new Set([pods[0]!]));
    expect(claim(runId, pods[0]!).ok).toBe(true);
  });

  test("a claim outlives a restart of the Hub, and so does who works on a run", () => {
    const { beat, claim, learn, restart } = keeper();
    const { runId } = checkpoint();
    const working = [{ runId, epoch: 1 }];
    beat({ working, leaving: "sleep" });
    beat({ podId: server });
    claim(runId, server);
    restart();
    expect(beat({ working }).lost).toEqual([{ runId, epoch: 3, podId: server, decided: false }]);
    // One that is given back stays so.
    beat({ podId: server });
    restart();
    expect(beat({ working }).lost).toEqual([]);
    beat({ working, leaving: "sleep" });
    expect(claim(runId, third).ok).toBe(true);
    // The claimer began, and the Hub is started again before the op is here.
    beat({ podId: third, working: [{ runId, epoch: 3 }] });
    // What the old owner wrote before says nothing about it, however late it comes.
    learn([op(laptop, runId, "agent_runs", { epoch: 2, pod_id: laptop, status: "running" })]);
    restart();
    expect(beat({ working }).lost).toEqual([{ runId, epoch: 3, podId: third, decided: true }]);
  });

  test("what a sleeping computer did, and that it left, outlives restarts of the Hub and more than a day", () => {
    const { time, beat, claim, restart } = keeper();
    const step = (id: string, rev: number, words = id) => ({ kind: "text" as const, id, rev, messageId: newId("message") as never, text: words });
    const [b, a] = [step("b", 1), step("a", 2)];
    const c = checkpoint({ rev: 2, steps: [b, a] });
    const working = [{ runId: c.runId, epoch: 1 }];
    const unsent = [{ path: "report.md", sizeBytes: 1, mtimeMs: 1 }];
    beat({ checkpoints: [checkpoint({ ...c, rev: 1, steps: [b, step("gone", 1)] })], working });
    beat({ checkpoints: [c], working });
    const [more, d] = [{ ...b, rev: 3, text: "b and more" }, step("d", 3)];
    beat({ checkpoints: [{ ...c, rev: 3, after: 2, steps: [more, d] }], working });
    beat({ podName: "Laptop", working, leaving: "sleep", unsent });
    for (const sleeps of [0, 25 * 3_600_000]) {
      time.now += sleeps;
      restart();
      const seen = beat({ podId: server });
      expect(seen.checkpoints).toEqual([{ ...c, rev: 3, steps: [more, a, d] }]);
      expect(seen.pods.find((p) => p.podId === laptop)).toMatchObject({ name: "Laptop", leaving: true, unsent });
    }
    // The database may lack what the laptop said last before the Hub broke down: it is waited for, like one that is silent.
    expect(claim(c.runId, server).ok).toBe(false);
    time.now += POD_SILENT_MS;
    expect(claim(c.runId, server).ok).toBe(true);
  });

  test("a computer that is back is no longer one that left, over a restart too", () => {
    const { time, beat, claim, restart } = keeper();
    const { runId } = checkpoint();
    beat({ leaving: "sleep" });
    beat();
    restart(POD_SILENT_MS);
    expect(beat({ podId: server }).pods.map((p) => p.podId)).toEqual([server]);
    beat();
    time.now += POD_SILENT_MS - 1;
    expect(claim(runId, server).ok).toBe(false);
  });

  test("a run that ended is given to nobody after a restart, until the op log knows the end; then the database forgets it", () => {
    const { store, beat, claim, learn, restart } = keeper();
    const c = checkpoint({ steps: text(10) });
    const rows = () => ["hub_runs", "hub_run_steps"].map((table) => (store.raw.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
    beat({ checkpoints: [c], working: [{ runId: c.runId, epoch: 1 }] });
    expect(rows()).toEqual([1, 1]);
    beat({ leaving: "sleep", ended: [{ runId: c.runId, epoch: 1, status: "completed" }] });
    restart(POD_SILENT_MS);
    expect(claim(c.runId, server).ok).toBe(false);
    expect(rows()).toEqual([1, 0]);
    learn([op(laptop, c.runId, "agent_runs", { epoch: 1, pod_id: laptop, status: "completed" })]);
    expect([rows(), claim(c.runId, server).ok]).toEqual([[0, 0], false]);
  });

  test("a run that ended is given to nobody, also when the op is not here yet; only a cancellation counts from an old holder", () => {
    const { time, beat, claim, learn } = keeper();
    const c = checkpoint();
    beat({ checkpoints: [c], working: [{ runId: c.runId, epoch: 1 }] });
    beat({ leaving: "sleep", ended: [{ runId: c.runId, epoch: 1, status: "completed" }] });
    expect(claim(c.runId, server).ok).toBe(false);
    expect(beat({ podId: server }).checkpoints).toEqual([]);

    const moved = checkpoint();
    claim(moved.runId, server);
    const later = { ...moved, podId: server, epoch: 3 };
    beat({ podId: server, checkpoints: [later], working: [{ runId: moved.runId, epoch: 3 }] });
    learn([op(laptop, moved.runId, "agent_runs", { epoch: 1, pod_id: laptop, status: "completed" })]);
    expect(beat({ podId: third }).checkpoints).toEqual([later]);
    learn([op(laptop, moved.runId, "agent_runs", { epoch: 1, pod_id: laptop, status: "cancelled" })]);
    time.now += POD_SILENT_MS;
    expect(beat({ podId: third }).checkpoints).toEqual([]);
    expect(claim(moved.runId, third, { epoch: 3, podId: server }).ok).toBe(false);
  });
});

describe("a run that no computer has yet", () => {
  const free = { epoch: 1, podId: NOBODY };

  test("the first one that asks gets it, and nobody else, over a restart of the Hub too", () => {
    const { time, beat, claim, restart } = keeper();
    const runId = newId("run") as RunId;
    beat({ podId: server });
    expect(claim(runId, server, free)).toEqual({ ok: true, holder: { runId, epoch: 3, podId: server } });
    const no = { ok: false, holder: { runId, epoch: 3, podId: server } };
    expect(claim(runId, laptop, free)).toEqual(no);
    restart(100);
    expect(claim(runId, laptop, free)).toEqual(no);
    time.now += POD_SILENT_MS;
    expect(claim(runId, laptop, free)).toEqual(no);
    // Who got it was never heard again: it is gone like any owner.
    beat({ podId: laptop });
    expect(claim(runId, laptop, no.holder)).toEqual({ ok: true, holder: { runId, epoch: 5, podId: laptop } });
  });

  test("a Hub that just started gives none away: it may have been given to somebody in the meantime", () => {
    const { time, claim, restart } = keeper();
    const runId = newId("run") as RunId;
    restart(POD_SILENT_MS - 1);
    // Not `keeps`: no computer works on it without the Hub.
    expect(claim(runId, server, free)).toEqual({ ok: false, holder: { runId, ...free } });
    time.now += 1;
    expect(claim(runId, server, free).ok).toBe(true);
  });

  test("a claim that is not used frees it", () => {
    const { beat, claim } = keeper();
    const runId = newId("run") as RunId;
    expect(claim(runId, server, free).ok).toBe(true);
    beat({ podId: server });
    expect(claim(runId, laptop, free)).toEqual({ ok: true, holder: { runId, epoch: 3, podId: laptop } });
  });

  test("one that was missed or called off is given to nobody, and who works on it loses it to no such word that comes late", () => {
    const { beat, claim, learn, restart } = keeper();
    const [missed, given] = [newId("run") as RunId, newId("run") as RunId];
    const skipped = (runId: RunId) => learn([op(laptop, runId, "agent_runs", { status: "skipped", epoch: 1, pod_id: NOBODY })]);
    skipped(missed);
    expect(claim(missed, server, free).ok).toBe(false);
    expect(claim(given, server, free).ok).toBe(true);
    skipped(given);
    const working = [{ runId: given, epoch: 3 }];
    expect(beat({ podId: server, working }).lost).toEqual([]);
    for (const again of [false, true]) {
      if (again) restart(POD_SILENT_MS);
      expect(claim(given, laptop, free).ok).toBe(false);
      expect(beat({ podId: server, working }).lost).toEqual([]);
    }
  });
});

describe("who stops without the Hub", () => {
  test("nobody gets the runs of a computer that works on without it, over a restart too; once it stops for the Hub they do", () => {
    const { time, beat, claim, restart } = keeper();
    const { runId } = checkpoint();
    const keeps = { ok: false, holder: { runId, epoch: 1, podId: laptop }, keeps: true as const };
    // Never heard: a computer without a Hub, or on another one.
    expect(claim(runId, server)).toEqual(keeps);
    beat({ yields: false });
    time.now += 2 * POD_SILENT_MS;
    expect(claim(runId, server)).toEqual(keeps);
    restart(2 * POD_SILENT_MS);
    expect(claim(runId, server)).toEqual(keeps);
    beat();
    restart(2 * POD_SILENT_MS);
    expect(claim(runId, server).ok).toBe(true);
  });

  test("one that left the Hub says so in its op log, which another one may bring", () => {
    const { time, beat, claim, learn } = keeper();
    beat();
    const leaves = (by: PodId) => op(by, `setting:${RUN_HUB_LEFT_PREFIX}${laptop}`, "settings", { key: RUN_HUB_LEFT_PREFIX + laptop, value_json: '"now"' });
    learn([leaves(server)]); // only its own word counts
    time.now += POD_SILENT_MS;
    expect(claim(checkpoint().runId, server).ok).toBe(true);
    learn([leaves(laptop)]);
    expect(claim(checkpoint().runId, server)).toMatchObject({ ok: false, keeps: true });
  });

  test("a computer is told whether there are others, which were here within a week", () => {
    const { time, beat, restart } = keeper();
    expect(beat().others).toBe(false);
    beat({ podId: server, leaving: "sleep" });
    expect(beat().others).toBe(true);
    restart();
    expect(beat().others).toBe(true);
    time.now += 6 * 24 * 3_600_000;
    expect(beat().others).toBe(true);
    time.now += 24 * 3_600_000;
    expect(beat().others).toBe(false);
  });
});

describe("what is passed on", () => {
  test("a beat that arrives after a later one is not counted, and hears from when that was", () => {
    const { beat, keepers, users } = keeper();
    const late = ++sent;
    beat();
    const last = sent;
    expect(keepers.beat(users[0], RunBeatRequest.parse({ podId: laptop, sentAt: late, yields: true, leaving: "sleep" }))).toEqual({ late: last });
    expect(beat({ podId: server }).pods[0]).toMatchObject({ podId: laptop, leaving: false });
  });

  test("the answer has only what the reader does not have, never its own, and says what the Hub has of the sender", () => {
    const { beat, learn } = keeper();
    const c = checkpoint({ rev: 3 });
    const working = [{ runId: c.runId, epoch: 1 }];
    expect(beat({ checkpoints: [c], working }).got).toEqual({ [`${c.runId}:1:${laptop}`]: 3 });
    const ask = (rev?: number) => beat({ podId: server, have: rev === undefined ? {} : { [`${c.runId}:1:${laptop}`]: rev } }).checkpoints;
    expect(ask()).toEqual([c]);
    expect(ask(2)).toEqual([{ ...c, after: 2 }]);
    expect(ask(3)).toEqual([]);
    expect(beat().checkpoints).toEqual([]);
    expect(beat({ podId: server, have: undefined }).checkpoints).toEqual([]);
    // Once it moved, the old one helps nobody.
    learn([op(server, c.runId, "agent_runs", { epoch: 3, pod_id: server, status: "queued" })]);
    expect(beat({ podId: third }).checkpoints).toEqual([]);
  });
});

describe("what the Hub keeps for each user", () => {
  test("a limited number of runs, computers and characters: what is worked on now stays", () => {
    const { store, time, beat, restart } = keeper();
    const [old, busy] = [checkpoint({ steps: text(MAX_CHECKPOINT_CHARS / 2) }), checkpoint({ steps: text(MAX_CHECKPOINT_CHARS / 2), podId: server })];
    const seen = () => beat({ podId: third }).checkpoints.map((c) => c.runId);
    const podRows = () => (store.raw.query("SELECT COUNT(*) AS n FROM hub_run_pods").get() as { n: number }).n;
    beat({ checkpoints: [old] });
    time.now++;
    beat({ podId: server, checkpoints: [busy] });
    expect(seen()).toEqual([busy.runId]);

    time.now++;
    for (let i = 0; i < MAX_RUNS; i += 500) beat({ ended: Array.from({ length: 500 }, () => ({ runId: newId("run") as RunId, epoch: 1, status: "completed" as const })) });
    for (let i = 0; i <= MAX_PODS + 10; i++) {
      time.now++;
      beat({ podId: newId("pod") as PodId });
    }
    expect(seen()).toEqual([busy.runId]);
    expect(beat().pods).toHaveLength(MAX_PODS);
    expect(podRows()).toBe(MAX_PODS);
    // Across a restart, old pods in hub_run_pods still stay bounded by MAX_PODS.
    restart();
    for (let i = 0; i < 10; i++) {
      time.now++;
      beat({ podId: newId("pod") as PodId });
    }
    expect(podRows()).toBe(MAX_PODS);
  });

  test("what computers say of themselves is limited as well, and answers to forms nobody asks for are not kept", () => {
    const { beat } = keeper();
    const now = "2027-01-01T00:00:00.000Z";
    const ask = (id: string) => ({ key: "k", request: { id, roleId: newId("agent"), title: "x".repeat(200), reason: "r", delivery: "secretRef" as const, fields: [{ name: "key", label: "Key", secret: true, required: true }], status: "pending" as const, createdAt: now } });
    const filled = (podId: PodId, n: number) => beat({ podId, asks: Array.from({ length: 20 }, (_, i) => ask(`sreq_${n}_${i}`)) as never, unsent: Array.from({ length: 20 }, () => ({ path: "p".repeat(1_024), sizeBytes: 1, mtimeMs: 1 })) });
    const pods = Array.from({ length: MAX_PODS - 1 }, () => newId("pod") as PodId);
    for (const [n, podId] of pods.entries()) filled(podId, n);
    for (const podId of pods) beat({ podId: laptop, answers: Array.from({ length: 20 }, (_, i) => ({ requestId: `sreq_${pods.indexOf(podId)}_${i}`, podId, sealed: "s".repeat(200_000) })) });
    const size = JSON.stringify(pods.map((podId, n) => filled(podId, n).answers ?? [])).length;
    expect(size).toBeLessThan(1.2 * MAX_WORD_CHARS);
    expect(size).toBeGreaterThan(MAX_WORD_CHARS / 2);
    expect(JSON.stringify(beat().pods).length).toBeLessThan(1.2 * MAX_WORD_CHARS);
    expect(() => RunBeatRequest.parse({ podId: laptop, sentAt: 1, yields: true, podName: "n".repeat(201) })).toThrow();
    beat({ podId: server });
    beat({ answers: [{ requestId: "sreq_none", podId: server, sealed: "s" }] });
    expect(beat({ podId: server }).answers).toBeUndefined();
  });

  test("too many beats from one user do not hold up another, also after the clock went on", () => {
    const { keepers, users, time } = keeper();
    for (let i = 0; i < MAX_BEATS_PER_WINDOW; i++) expect(keepers.admit(users[0])).toBe(true);
    expect(keepers.admit(users[0])).toBe(false);
    expect(keepers.admit(users[1])).toBe(true);
    time.now += 10_000;
    expect(keepers.admit(users[0])).toBe(true);
  });

  test("a deleted user's runs are dropped, and everybody's after a week of silence, also of who never comes back", () => {
    const { store, users: [alice, bob], time, beat, restart } = keeper();
    const see = (user: string) => beat({ podId: server }, user).checkpoints.length;
    const rows = () => ["hub_runs", "hub_run_steps", "hub_run_pods"].map((table) => (store.raw.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
    for (const user of [alice, bob]) beat({ checkpoints: [checkpoint({ steps: text(10) })] }, user);
    store.deleteUser(alice);
    time.now += 60_000;
    expect([see(bob), ...rows()]).toEqual([1, 1, 1, 2]);
    time.now += 7 * 24 * 3_600_000;
    // `see(bob)` beats for `server`, so only `server` remains in hub_run_pods while `laptop` is pruned.
    expect([see(bob), ...rows()]).toEqual([0, 0, 0, 1]);
    beat({ checkpoints: [checkpoint({ steps: text(10) })] }, bob);
    time.now += 8 * 24 * 3_600_000;
    restart();
    expect(rows()).toEqual([0, 0, 0]);
  });
});

describe("over the network", () => {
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
  const beat = async (key: string, body: Json) => {
    const res = await call(hub, "POST", HUB_RUN_BEAT_PATH, { key, body: { sentAt: ++sent, yields: true, have: {}, ...body } });
    expect(res.status).toBe(200);
    return RunBeatResponse.parse(res.json);
  };
  const claim = async (key: string, runId: string, podId: string) => {
    const res = await call(hub, "POST", HUB_RUN_CLAIM_PATH, { key, body: { runId, epoch: 3, podId, sentAt: ++sent, from: { epoch: 1, podId: laptop } } });
    expect(res.status).toBe(200);
    return RunClaimResponse.parse(res.json);
  };
  const push = async (key: string, ops: OpLogEntry[]) => expect((await call(hub, "POST", "/api/sync/ops", { key, body: { ops } })).status).toBe(200);
  const pull = async (key: string, cursor: Json, limit = 500) =>
    (await call(hub, "GET", `/api/sync/ops?limit=${limit}&cursor=${encodeURIComponent(JSON.stringify(cursor))}`, { key })).json as { ops: OpLogEntry[]; hasMore: boolean };

  test("a lid closes, another computer goes on, and the first one learns it when it wakes", async () => {
    const c = checkpoint({ steps: [{ kind: "text", id: "t1", rev: 1, messageId: newId("message") as never, text: "half an ans" }] });
    const working = [{ runId: c.runId, epoch: 1 }];
    await beat(alice.key, { podId: laptop, podName: "Laptop", checkpoints: [c], working });
    await beat(alice.key, { podId: laptop, leaving: "sleep", working });
    const seen = await beat(alice.key, { podId: server });
    expect(seen.pods.find((p) => p.podId === laptop)).toMatchObject({ name: "Laptop", leaving: true });
    expect(seen.checkpoints).toEqual([c]);
    expect((await claim(alice.key, c.runId, server)).ok).toBe(true);
    await push(alice.key, [op(server, c.runId, "agent_runs", { status: "queued", epoch: 3, pod_id: server })]);
    expect((await beat(alice.key, { podId: laptop, working })).lost).toEqual([{ runId: c.runId, epoch: 3, podId: server, decided: true }]);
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

    // Bob says that pod sleeps, and takes, moves and ends a run with that id. Alice's stays as it was.
    await beat(bob.key, { podId: laptop, podName: "Bob's", leaving: "sleep" });
    expect((await claim(bob.key, c.runId, server)).ok).toBe(true);
    await push(bob.key, [op(server, c.runId, "agent_runs", { status: "cancelled", epoch: 5, pod_id: server })]);
    expect((await claim(alice.key, c.runId, server)).ok).toBe(false);
    expect((await beat(alice.key, { podId: laptop, working })).lost).toEqual([]);
    const aliceSees = await beat(alice.key, { podId: third });
    expect(aliceSees.checkpoints).toEqual([c]);
    expect(aliceSees.pods.find((p) => p.podId === laptop)).toMatchObject({ name: "Alice's laptop", leaving: false });
    expect(aliceSees.opsCursor).toEqual({ [laptop]: 1 });
  });

  test("only a user's own valid key gets in, and no longer once the user is disabled", async () => {
    const send = (key?: string) => Promise.all([
      call(hub, "POST", HUB_RUN_BEAT_PATH, { key, body: { podId: laptop, sentAt: ++sent, yields: true } }),
      call(hub, "POST", HUB_RUN_CLAIM_PATH, { key, body: { runId: newId("run"), epoch: 3, podId: laptop, sentAt: ++sent, from: { epoch: 1, podId: laptop } } }),
    ]).then((r) => r.map((x) => x.status));
    expect(await send()).toEqual([401, 401]);
    expect(await send("hk_wrong")).toEqual([401, 401]);
    expect(await send(hub.adminKey)).toEqual([403, 403]);
    expect(await send(alice.key)).toEqual([200, 200]);
    hub.store.setUserDisabled(alice.userId, true, null);
    expect(await send(alice.key)).toEqual([401, 401]);
    expect(await send(bob.key)).toEqual([200, 200]);
  });

  test("a beat that is too large or malformed is refused and changes nothing", async () => {
    const big = checkpoint({ steps: text(RUN_BEAT_MAX_BYTES) });
    const status = async (path: string, body: Json) => (await call(hub, "POST", path, { key: alice.key, body })).status;
    expect(await status(HUB_RUN_BEAT_PATH, { podId: laptop, sentAt: ++sent, yields: true, checkpoints: [big] })).toBe(413);
    expect(await status(HUB_RUN_BEAT_PATH, { podId: "laptop", sentAt: ++sent, yields: true })).toBe(400);
    expect(await status(HUB_RUN_CLAIM_PATH, { runId: big.runId, epoch: 0, podId: laptop, sentAt: ++sent, from: { epoch: 1, podId: laptop } })).toBe(400);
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
    expect(await ids(opsCursor)).toEqual(["", false]);
  });
});
