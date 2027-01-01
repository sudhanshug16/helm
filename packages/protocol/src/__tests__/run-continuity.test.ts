import { describe, expect, test } from "bun:test";
import { checkpointAfter, mergeCheckpoint, newId, pickPod, POD_SILENT_MS, RunBeatRequest, RunPlacement, RunWitness, WITNESS_MAX_CHARS, WITNESS_MAX_PODS, WITNESS_MAX_RUNS, type PodId, type RunCheckpoint, type RunHolder } from "../index";

const laptop = newId("pod") as PodId;
const server = newId("pod") as PodId;
const checkpoint = (over: Partial<RunCheckpoint> = {}): RunCheckpoint => ({
  runId: newId("run") as RunCheckpoint["runId"], threadId: newId("thread") as RunCheckpoint["threadId"],
  podId: laptop, epoch: 1, rev: 1, base: 0, after: 0, movable: true, steps: [], ...over,
});
let sent = 0;
const beat = (over: Partial<RunBeatRequest>) => RunBeatRequest.parse({ podId: laptop, sentAt: ++sent, ...over });
/** `podId` claims the epoch after `from`. */
const claim = (w: RunWitness, runId: RunHolder["runId"], podId: PodId, from: Omit<RunHolder, "runId"> = { epoch: 1, podId: laptop }) =>
  w.claim({ runId, podId, epoch: from.epoch + 1, from, sentAt: ++sent, silentMs: POD_SILENT_MS });

describe("run witness", () => {
  test("a pod that wakes up learns that another one took its run, and its late checkpoint is ignored", () => {
    let now = 0;
    const w = new RunWitness(() => now);
    const c = checkpoint();
    const working = [{ runId: c.runId, epoch: 1 }];
    expect(w.beat(beat({ checkpoints: [c], working })).lost).toEqual([]);
    now = 60_000;
    expect(w.podList()).toMatchObject([{ podId: laptop, silentMs: 60_000, leaving: false }]);
    expect(claim(w, c.runId, server).ok).toBe(true);
    w.beat(beat({ podId: server, working: [{ runId: c.runId, epoch: 2 }] }));
    const back = w.beat(beat({ checkpoints: [{ ...c, rev: 9 }], working }));
    expect(back.lost).toEqual([{ runId: c.runId, epoch: 2, podId: server, decided: true }]);
    expect(w.checkpoint(c.runId)?.rev).toBe(1);
  });

  test("nobody gets a run whose owner was heard since, whatever the claimer believes", () => {
    let now = 0;
    const w = new RunWitness(() => now);
    const { runId } = checkpoint();
    const working = [{ runId, epoch: 1 }];
    w.beat(beat({ working, leaving: "sleep" }));
    w.beat(beat({ working }));
    expect(claim(w, runId, server)).toEqual({ ok: false, holder: { runId, epoch: 1, podId: laptop } });
    now = POD_SILENT_MS;
    expect(claim(w, runId, server).ok).toBe(true);
  });

  test("a claim makes the old owner wait, and is free again when the claimer does not use it", () => {
    const w = new RunWitness();
    const { runId } = checkpoint();
    const third = newId("pod") as PodId;
    const working = [{ runId, epoch: 1 }];
    w.beat(beat({ working, leaving: "sleep" }));
    const late = beat({ podId: server });
    expect(claim(w, runId, server).ok).toBe(true);
    expect(w.beat(beat({ working })).lost).toEqual([{ runId, epoch: 2, podId: server, decided: false }]);
    // Sent before the claim, or while it goes on: says nothing about it.
    w.beat(late);
    w.beat(beat({ podId: server, claims: [runId] }));
    expect(claim(w, runId, third).ok).toBe(false);
    w.beat(beat({ podId: server }));
    expect(w.beat(beat({ working })).lost).toEqual([]);
    w.beat(beat({ working, leaving: "sleep" }));
    expect(claim(w, runId, third).ok).toBe(true);
  });

  test("a claimer that vanishes is gone like any other: the next one claims above it", () => {
    let now = 0;
    const w = new RunWitness(() => now);
    const { runId } = checkpoint();
    const third = newId("pod") as PodId;
    w.beat(beat({ podId: server }));
    expect(claim(w, runId, server).ok).toBe(true);
    const { holder } = claim(w, runId, third);
    expect(holder).toEqual({ runId, epoch: 2, podId: server });
    expect(claim(w, runId, third, holder).ok).toBe(false);
    now = POD_SILENT_MS;
    expect(claim(w, runId, third, holder)).toEqual({ ok: true, holder: { runId, epoch: 3, podId: third } });
  });

  test("a beat that arrives after a later one changes nothing", () => {
    const w = new RunWitness();
    const late = beat({ leaving: "sleep" });
    w.beat(beat({}));
    w.beat(late);
    expect(w.podList()[0]!.leaving).toBe(false);
  });

  test("a run that ended is given to nobody, also when its last checkpoint was left behind and the op is not here yet", () => {
    const w = new RunWitness();
    const c = checkpoint();
    w.beat(beat({ checkpoints: [c], working: [{ runId: c.runId, epoch: 1 }] }));
    w.beat(beat({ leaving: "sleep", ended: [{ runId: c.runId, epoch: 1, status: "completed" }] }));
    expect(claim(w, c.runId, server).ok).toBe(false);
    expect(w.beat(beat({ podId: server, have: {} })).checkpoints).toEqual([]);
  });

  test("only the first claim of an epoch wins", () => {
    const w = new RunWitness();
    const { runId } = checkpoint();
    const third = newId("pod") as PodId;
    expect(claim(w, runId, server).ok).toBe(true);
    expect(claim(w, runId, server).ok).toBe(true);
    expect(claim(w, runId, third)).toEqual({ ok: false, holder: { runId, epoch: 2, podId: server } });
  });

  test("two pods that took the same epoch apart from each other: every witness names the same one, whoever it heard first", () => {
    const [low, high] = [laptop, server].sort() as [PodId, PodId];
    const { runId } = checkpoint();
    const working = [{ runId, epoch: 2 }];
    for (const order of [[low, high], [high, low]]) {
      const w = new RunWitness();
      for (const podId of order) w.beat(beat({ podId, working }));
      expect(w.beat(beat({ podId: low, working })).lost).toEqual([{ runId, epoch: 2, podId: high, decided: true }]);
      expect(w.beat(beat({ podId: high, working })).lost).toEqual([]);
    }
  });

  test("runs nobody works on any more are dropped, also those that never had a checkpoint", () => {
    let now = 0;
    const w = new RunWitness(() => now);
    const [idle, busy] = [checkpoint(), checkpoint()];
    claim(w, idle.runId, server);
    w.beat(beat({ checkpoints: [busy] }));
    now = 2_000;
    w.beat(beat({ working: [{ runId: busy.runId, epoch: 1 }] }));
    w.prune(1_000);
    expect(w.checkpoint(busy.runId)).toEqual(busy);
    expect(claim(w, idle.runId, newId("pod") as PodId, { epoch: 1, podId: newId("pod") as PodId }).ok).toBe(true);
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
    expect(claim(w, c.runId, server).ok).toBe(false);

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
    expect(claim(w, runId, laptop, { epoch: 2, podId: server }).ok).toBe(false);
  });

  test("a witness keeps a limited number of runs, pods and characters: what is worked on now stays", () => {
    let now = 0;
    const w = new RunWitness(() => now);
    const text = (chars: number) => [{ kind: "text" as const, id: "t", rev: 1, messageId: newId("message") as never, text: "x".repeat(chars) }];
    const [old, busy] = [checkpoint({ steps: text(WITNESS_MAX_CHARS / 2) }), checkpoint({ steps: text(WITNESS_MAX_CHARS / 2) })];
    w.record(old);
    now = 1;
    w.record(busy);
    w.prune();
    expect(w.checkpoint(old.runId)).toBeUndefined();
    expect(w.checkpoint(busy.runId)).toEqual(busy);

    now = 2;
    for (let i = 0; i < WITNESS_MAX_RUNS; i++) w.learn({ runId: newId("run") as RunCheckpoint["runId"], epoch: 1, podId: laptop }, "completed");
    for (let i = 0; i <= WITNESS_MAX_PODS; i++) w.saw(newId("pod"), 1);
    w.prune();
    expect(w.checkpoint(busy.runId)).toEqual(busy);
    expect(w.podList()).toHaveLength(WITNESS_MAX_PODS);
  });

  test("the answer has only what the reader does not have, never its own", () => {
    const w = new RunWitness();
    const c = checkpoint({ rev: 3 });
    w.beat(beat({ checkpoints: [c] }));
    const ask = (rev?: number) => w.beat(beat({ podId: server, have: rev === undefined ? {} : { [`${c.runId}:1:${laptop}`]: rev } })).checkpoints;
    expect(ask()).toEqual([c]);
    expect(ask(2)).toEqual([{ ...c, after: 2 }]);
    expect(ask(3)).toEqual([]);
    expect(w.beat(beat({ have: {} })).checkpoints).toEqual([]);
    expect(w.beat(beat({ podId: server })).checkpoints).toEqual([]);
    // Once it moved, the old one helps nobody.
    w.learn({ runId: c.runId, epoch: 2, podId: server }, "queued");
    expect(w.beat(beat({ podId: newId("pod") as PodId, have: {} })).checkpoints).toEqual([]);
  });

  test("only what changed travels, and it is the same checkpoint again on the other side", () => {
    const text = (id: string, rev: number, words: string) => ({ kind: "text" as const, id, rev, messageId: newId("message") as never, text: words });
    const first = checkpoint({ rev: 2, steps: [text("a", 1, "one"), text("b", 2, "two")] });
    const later = { ...first, rev: 4, steps: [first.steps[0]!, { ...first.steps[1]!, rev: 3, text: "two and more" } as never, text("c", 4, "three")] };
    const news = checkpointAfter(later, 2);
    expect(news.steps.map((s) => s.id)).toEqual(["b", "c"]);
    expect(mergeCheckpoint(first, news)).toEqual(later);
    // Something in between is missing, or steps were left out since: all of it again.
    expect(mergeCheckpoint({ ...first, rev: 1 }, news)).toBeUndefined();
    expect(checkpointAfter({ ...later, base: 3 }, 2)).toEqual({ ...later, base: 3 });
    // The witness says what it has.
    const w = new RunWitness();
    const working = [{ runId: first.runId, epoch: 1 }];
    const key = `${first.runId}:1:${laptop}`;
    expect(w.beat(beat({ working, checkpoints: [news] })).got).toEqual({});
    expect(w.beat(beat({ working, checkpoints: [first] })).got).toEqual({ [key]: 2 });
    expect(w.beat(beat({ working, checkpoints: [news] })).got).toEqual({ [key]: 4 });
    expect(w.checkpoint(first.runId)).toEqual(later);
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
  const placement: RunPlacement = { order: ["pod_x" as PodId, "pod_b" as PodId], off: [] };
  expect(pickPod(placement, online)).toBe("pod_b");
  expect(pickPod({ ...placement, off: ["pod_b" as PodId] }, online, "pod_b")).toBe("pod_a");
  expect(pickPod({ ...placement, off: online as PodId[] }, online)).toBeUndefined();
  expect(pickPod(RunPlacement.parse({}), [])).toBeUndefined();
});
