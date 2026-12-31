import { describe, expect, test } from "bun:test";
import { newId, pickPod, RunBeatRequest, RunPlacement, RunWitness, WITNESS_MAX_CHARS, WITNESS_MAX_PODS, WITNESS_MAX_RUNS, type PodId, type RunCheckpoint } from "../index";

const laptop = newId("pod") as PodId;
const server = newId("pod") as PodId;
const checkpoint = (over: Partial<RunCheckpoint> = {}): RunCheckpoint => ({
  runId: newId("run") as RunCheckpoint["runId"], threadId: newId("thread") as RunCheckpoint["threadId"],
  podId: laptop, epoch: 1, rev: 1, movable: true, steps: [], ...over,
});
const beat = (over: Partial<RunBeatRequest>) => RunBeatRequest.parse({ podId: laptop, ...over });

describe("run witness", () => {
  test("a pod that wakes up learns that another one took its run, and its late checkpoint is ignored", () => {
    let now = 0;
    const w = new RunWitness(() => now);
    const c = checkpoint();
    const working = [{ runId: c.runId, epoch: 1 }];
    expect(w.beat(beat({ checkpoints: [c], working })).lost).toEqual([]);
    now = 60_000;
    expect(w.podList()).toEqual([{ podId: laptop, silentMs: 60_000, leaving: false }]);
    expect(w.claim({ runId: c.runId, epoch: 2, podId: server }).ok).toBe(true);
    const back = w.beat(beat({ checkpoints: [{ ...c, rev: 9 }], working }));
    expect(back.lost).toEqual([{ runId: c.runId, epoch: 2, podId: server }]);
    expect(w.checkpoint(c.runId)?.rev).toBe(1);
  });

  test("only the first claim of an epoch wins", () => {
    const w = new RunWitness();
    const { runId } = checkpoint();
    const third = newId("pod") as PodId;
    expect(w.claim({ runId, epoch: 2, podId: server }).ok).toBe(true);
    expect(w.claim({ runId, epoch: 2, podId: server }).ok).toBe(true);
    expect(w.claim({ runId, epoch: 2, podId: third })).toEqual({ ok: false, holder: { runId, epoch: 2, podId: server } });
  });

  test("two pods that took the same epoch apart from each other: every witness names the same one, whoever it heard first", () => {
    const [low, high] = [laptop, server].sort() as [PodId, PodId];
    const { runId } = checkpoint();
    const working = [{ runId, epoch: 2 }];
    for (const order of [[low, high], [high, low]]) {
      const w = new RunWitness();
      expect(w.claim({ runId, epoch: 2, podId: order[0]! }).ok).toBe(true);
      for (const podId of order) w.beat(beat({ podId, working }));
      expect(w.beat(beat({ podId: low, working })).lost).toEqual([{ runId, epoch: 2, podId: high }]);
      expect(w.beat(beat({ podId: high, working })).lost).toEqual([]);
    }
  });

  test("runs nobody works on any more are dropped, also those that never had a checkpoint", () => {
    let now = 0;
    const w = new RunWitness(() => now);
    const [idle, busy] = [checkpoint(), checkpoint()];
    w.claim({ runId: idle.runId, epoch: 2, podId: server });
    w.beat(beat({ checkpoints: [busy] }));
    now = 2_000;
    w.beat(beat({ working: [{ runId: busy.runId, epoch: 1 }] }));
    w.prune(1_000);
    expect(w.checkpoint(busy.runId)).toEqual(busy);
    expect(w.claim({ runId: idle.runId, epoch: 2, podId: laptop }).ok).toBe(true);
  });

  test("a run that ended goes to nobody, but one that went on elsewhere is not over because its old holder says so", () => {
    const w = new RunWitness();
    const c = checkpoint();
    w.beat(beat({ checkpoints: [c] }));
    w.learn({ runId: c.runId, epoch: 1, podId: laptop }, "running");
    expect(w.checkpoint(c.runId)).toEqual(c);
    w.learn({ runId: c.runId, epoch: 1, podId: laptop }, "completed");
    expect(w.record({ ...c, rev: 2 })).toBe(false);
    expect(w.checkpoint(c.runId)).toBeUndefined();
    expect(w.claim({ runId: c.runId, epoch: 2, podId: server }).ok).toBe(false);

    // It had gone on at a pod that could not ask this witness.
    const later = { ...c, podId: server, epoch: 2 };
    expect(w.record(later)).toBe(true);
    w.learn({ runId: c.runId, epoch: 1, podId: laptop }, "completed");
    expect(w.checkpoint(c.runId)).toEqual(later);
    w.learn({ runId: c.runId, epoch: 1, podId: laptop }, "cancelled");
    expect(w.checkpoint(c.runId)).toBeUndefined();
  });

  test("a cancelled run stays cancelled, also for a pod that took it over without knowing", () => {
    const w = new RunWitness();
    const { runId } = checkpoint();
    w.learn({ runId, epoch: 1, podId: laptop }, "cancelled");
    w.learn({ runId, epoch: 2, podId: server }, "queued");
    expect(w.record(checkpoint({ runId, podId: server, epoch: 2 }))).toBe(false);
    expect(w.claim({ runId, epoch: 3, podId: laptop }).ok).toBe(false);
  });

  test("a witness keeps a limited number of runs, pods and characters: what is worked on now stays", () => {
    let now = 0;
    const w = new RunWitness(() => now);
    const text = (chars: number) => [{ kind: "text" as const, id: "t", messageId: newId("message") as never, text: "x".repeat(chars) }];
    const [old, busy] = [checkpoint({ steps: text(WITNESS_MAX_CHARS / 2) }), checkpoint({ steps: text(WITNESS_MAX_CHARS / 2) })];
    w.record(old);
    now = 1;
    w.record(busy);
    w.prune();
    expect(w.checkpoint(old.runId)).toBeUndefined();
    expect(w.checkpoint(busy.runId)).toEqual(busy);

    now = 2;
    for (let i = 0; i < WITNESS_MAX_RUNS; i++) w.learn({ runId: newId("run") as RunCheckpoint["runId"], epoch: 1, podId: laptop }, "completed");
    for (let i = 0; i <= WITNESS_MAX_PODS; i++) w.saw(newId("pod"));
    w.prune();
    expect(w.checkpoint(busy.runId)).toEqual(busy);
    expect(w.podList()).toHaveLength(WITNESS_MAX_PODS);
  });

  test("the answer has only what the reader does not have, never its own", () => {
    const w = new RunWitness();
    const c = checkpoint({ rev: 3 });
    w.beat(beat({ checkpoints: [c] }));
    const ask = (rev?: number) => w.beat(beat({ podId: server, have: rev === undefined ? {} : { [`${c.runId}:1`]: rev } })).checkpoints;
    expect(ask()).toEqual([c]);
    expect(ask(2)).toEqual([c]);
    expect(ask(3)).toEqual([]);
    expect(w.beat(beat({})).checkpoints).toEqual([]);
  });

  test("a pod that says it goes to sleep is leaving until it is heard again", () => {
    const w = new RunWitness(() => 0);
    w.beat(beat({ leaving: "sleep" }));
    expect(w.podList()[0]!.leaving).toBe(true);
    w.beat(beat({}));
    expect(w.podList()[0]!.leaving).toBe(false);
  });
});

test("every pod picks the same one: the owner's order first, then by id", () => {
  const online = ["pod_b", "pod_a"];
  expect(pickPod(RunPlacement.parse({}), online, "pod_b")).toBe("pod_b");
  expect(pickPod(RunPlacement.parse({}), online)).toBe("pod_a");
  expect(pickPod({ order: ["pod_x" as PodId, "pod_b" as PodId] }, online)).toBe("pod_b");
  expect(pickPod(RunPlacement.parse({}), [])).toBeUndefined();
});
