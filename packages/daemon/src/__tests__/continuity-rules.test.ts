import { isTerminalRunStatus, RUN_BEAT_MAX_BYTES, RunWitness, type MessageId, type RunBeatRequest, type RunCheckpoint } from "@helm/protocol";
import { afterEach, describe, expect, test } from "bun:test";
import { RunRecorder } from "../continuity/recorder";
import { Witnesses } from "../continuity/witnesses";
import { silentLogger } from "../util/log";
import { World, type Computer, type Hub, type WorldOptions } from "./continuity-world";

/**
 * The rules at the top of `run-continuity.ts`, played with several computers, a Hub and a broken network in a time of
 * their own. A failure names its seed: `SIM_SEED=7 bun test continuity-rules` plays that one alone and prints what
 * happened, `SIM_SEEDS=500` plays more of them, `SIM_SEEDS=501-900` others.
 */

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const pair = (a: number, b: number) => a !== b;

const PLACES: Record<string, WorldOptions> = {
  "three computers that only the Hub connects": { pods: 3, hub: true, linked: () => false },
  "three computers connected to each other and to the Hub": { pods: 3, hub: true, linked: pair, harness: (i) => (["shared", "own", "none"] as const)[i]! },
  "four computers, one of them only on the Hub": { pods: 4, hub: true, linked: (a, b) => a < 3 && b < 3, harness: (i) => (i % 2 ? "shared" : "own"), findsPeersMs: () => 5 * SECOND },
  "four computers without a Hub": { pods: 4, hub: false, linked: pair, harness: (i) => (i ? "own" : "shared"), findsPeersMs: () => 2 * SECOND },
  "two computers without a Hub": { pods: 2, hub: false, linked: pair, harness: () => "shared" },
  "a chain of four computers without a Hub": { pods: 4, hub: false, linked: (a, b) => Math.abs(a - b) === 1, harness: (i) => (i % 2 ? "own" : "shared") },
  "three computers that hear of the Hub later, one after the other": { pods: 3, hub: true, linked: pair, harness: () => "own", usesHub: ({ index, world: w }) => w.now - w.start > (1 + index) * MINUTE, lively: true },
  "four computers without a Hub, and the owner writes at any of them": { pods: 4, hub: false, linked: pair, harness: (i) => (i % 2 ? "own" : "none"), lively: true },
  "two computers and a Hub": { pods: 2, hub: true, linked: pair, harness: (i) => (i ? "none" : "shared") },
};

let world: World | undefined;
afterEach(() => {
  world?.close();
  world = undefined;
});

/**
 * `left`: runs whose owner said that it leaves while it had them: only these may be worked on twice, in parts of the
 * network that are apart. `untold`: runs that ended where nobody could hear it.
 */
function checkWork(w: World): { left: Set<string>; untold: Set<string> } {
  const left = new Set<string>();
  const untold = new Set<string>();
  const runs = () => new Set(w.pods.flatMap((p) => p.core.listActiveRuns().map((r) => r.id as string)));
  const together = new Map<string, number>();
  const reach = (from: Computer): Set<string> => {
    if (from.asleep || !from.helmd) return new Set();
    const up = (n: Computer | Hub) => !n.asleep && (!("helmd" in n) || !!n.helmd);
    const nodes = [...w.pods, ...(w.hub ? [w.hub] : [])].filter(up);
    const seen = new Set<string>([from.id]);
    const todo: (Computer | Hub)[] = [from];
    for (let node = todo.pop(); node; node = todo.pop()) {
      for (const next of nodes) {
        const uses = (n: Computer | Hub) => w.opts.usesHub?.(n as Computer) ?? true;
        const wired = node === w.hub ? uses(next) : next === w.hub ? uses(node) : w.opts.linked((node as Computer).index, (next as Computer).index);
        if (!seen.has(next.id) && wired && w.open(node.id, next.id) && w.open(next.id, node.id)) { seen.add(next.id); todo.push(next); }
      }
    }
    return seen;
  };
  w.watch = () => {
    // Also what comes in between the word and the sleep.
    for (const pod of w.pods) if (pod.helmd?.leaves) for (const run of pod.core.listActiveRuns()) if (run.podId === pod.id) left.add(run.id);
    for (const [runId, ends] of w.finished) if (ends.some((end) => w.now - end.at < 20 * SECOND && reach(end.pod).size < 2)) untold.add(runId);
    for (const a of w.pods) {
      const near = reach(a);
      for (const b of w.pods) if (a.index < b.index) {
        const key = `${a.name}${b.name}`;
        if (!near.has(b.id)) together.delete(key);
        else if (!together.has(key)) together.set(key, w.now);
      }
    }
    for (const runId of runs()) {
      const at = w.workers(runId);
      if (at.length < 2) continue;
      const [a, b] = at;
      const since = together.get(`${a!.name}${b!.name}`);
      if (left.has(runId) && (since === undefined || w.now - since < 20 * SECOND)) continue;
      throw new Error(`${a!.name} and ${b!.name} both work on ${runId.slice(-4)}${left.has(runId) ? ", although they reach each other" : ""}`);
    }
  };
  return { left, untold };
}

/** The lid is open again; `warned`: the app says so a moment later. */
function openLid(w: World, pod: Computer, warned: boolean): void {
  pod.wake();
  if (warned) w.after(w.between(10, 1_500), () => pod.helmd?.continuity.woke(), pod);
}

/** Something breaks, or comes back later. */
function trouble(w: World, left: Set<string>): void {
  const some = <T>(list: T[]): T => list[Math.floor(w.random() * list.length)]!;
  const pod = some(w.pods);
  const later = (ms: number, fn: () => void) => w.after(ms, fn);
  const dice = w.random();
  const nodes: (Computer | Hub)[] = [...w.pods, ...(w.hub ? [w.hub] : [])];
  if (pod.asleep || !pod.helmd) return;
  if (w.random() < 0.06) {
    const ms = w.between(-300 * SECOND, 300 * SECOND);
    w.note(`${pod.name}'s clock is set ${ms < 0 ? "back" : "forward"} by ${(Math.abs(ms) / 1000).toFixed(0)} s`);
    pod.clockOff += ms;
    return;
  }
  if (dice < 0.22) {
    const ms = w.between(SECOND, 150 * SECOND);
    w.note(`${pod.name} says it sleeps, for ${(ms / 1000).toFixed(0)} s`);
    void closeLidNow(ms);
  } else if (dice < 0.4) {
    const ms = w.between(SECOND, 150 * SECOND);
    w.note(`${pod.name} sleeps without a word, for ${(ms / 1000).toFixed(0)} s`);
    pod.sleep();
    later(ms, () => { w.note(`${pod.name} wakes`); openLid(w, pod, false); });
  } else if (dice < 0.72) {
    const other = some(nodes.filter((n) => n !== pod));
    const oneWay = w.random() < 0.3;
    const [a, b] = w.random() < 0.5 ? [pod.id, other.id] : [other.id, pod.id];
    const ms = w.between(SECOND, 120 * SECOND);
    const name = (id: string) => w.pods.find((p) => p.id === id)?.name ?? "Hub";
    w.note(`${name(a)} ${oneWay ? "no longer reaches" : "and the other lose each other:"} ${name(b)}, for ${(ms / 1000).toFixed(0)} s`);
    w.cut(a, b, oneWay);
    later(ms, () => { w.cuts.delete(`${a}>${b}`); if (!oneWay) w.cuts.delete(`${b}>${a}`); });
  } else if (dice < 0.84) {
    const ms = w.between(SECOND, 120 * SECOND);
    w.note(`${pod.name} loses its network, for ${(ms / 1000).toFixed(0)} s`);
    for (const n of nodes) if (n !== pod) w.cut(pod.id, n.id);
    later(ms, () => { for (const n of nodes) { w.cuts.delete(`${pod.id}>${n.id}`); w.cuts.delete(`${n.id}>${pod.id}`); } });
  } else if (dice < 0.9) {
    const killed = !w.opts.lively || w.random() < 0.5;
    w.note(`${pod.name}'s helmd is ${killed ? "killed" : "updated"}`);
    if (killed) pod.crash();
    else void pod.shutDown({ restarting: true });
    later(w.between(200, 10 * SECOND), () => { if (!pod.helmd) pod.boot(); });
  } else if (dice < 0.94) {
    w.note(`${pod.name}'s helmd stops`);
    for (const run of pod.core.listActiveRuns()) if (run.podId === pod.id) left.add(run.id);
    void pod.shutDown();
    later(w.between(5 * SECOND, 100 * SECOND), () => { if (!pod.helmd) pod.boot(); });
  } else if (w.hub && dice < 0.97) {
    w.note("the Hub forgets");
    w.hub.restart();
  } else if (w.hub) {
    const ms = w.between(5 * SECOND, 100 * SECOND);
    w.note(`the Hub is down, for ${(ms / 1000).toFixed(0)} s`);
    w.hub.asleep = true;
    later(ms, () => { w.hub!.restart(); w.hub!.asleep = false; });
  }
  async function closeLidNow(ms: number) {
    for (const run of pod.core.listActiveRuns()) if (run.podId === pod.id) left.add(run.id);
    void pod.helmd!.continuity.sleeping();
    later(w.between(100, 1_500), () => pod.sleep());
    later(ms + 1_500, () => { w.note(`${pod.name} wakes`); openLid(w, pod, true); });
  }
}

async function playSeed(seed: number, name: string, options: WorldOptions): Promise<void> {
  const w = world = new World(seed, options);
  try {
    const { left, untold } = checkWork(w);
    await w.play(20 * SECOND);
    if (w.opts.lively && w.random() < 0.6) {
      const first = w.pods[Math.floor(w.random() * w.pods.length)]!;
      w.note(`new messages go to ${first.name}`);
      w.pods[0]!.core.setRunPlacement({ order: [first.id] });
    }
    for (let i = 0; i < 6; i++) {
      for (const pod of w.pods) if (pod.helmd && !pod.asleep && w.random() < 0.5) w.note(`${pod.name} gets ${pod.say().slice(-4)}`);
      if (w.opts.lively) {
        const pod = w.pods[Math.floor(w.random() * w.pods.length)]!;
        const other = pod.core.listActiveRuns().find((r) => r.podId !== pod.id);
        if (pod.helmd && !pod.asleep && other) w.note(`${pod.name} gets ${pod.say(other.id).slice(-4)} after ${other.id.slice(-4)}`);
      }
      for (let j = 0; j < 5; j++) {
        await w.play(w.between(SECOND, 20 * SECOND));
        trouble(w, left);
      }
    }
    await w.play(150 * SECOND);
    if (w.hub) {
      const [away, ...here] = w.pods as [Computer, ...Computer[]];
      w.note(`everything is well again, but ${away.name} stays asleep`);
      w.heal();
      await w.play(SECOND);
      if (w.random() < 0.5) void away.helmd!.continuity.sleeping();
      await w.play(SECOND);
      away.sleep();
      const open = () => here.flatMap((p) => p.core.listActiveRuns().filter((r) => r.podId === p.id).map((r) => `${p.name}'s ${r.id.slice(-4)}`));
      await w.play(12 * MINUTE, () => !open().length);
      if (open().length) throw new Error(`waits for a computer that is away: ${open().join(", ")}`);
    }
    w.note("everything is well again");
    w.heal();
    const rows = (pod: Computer) => pod.core.listRuns({ limit: 200 }).items.map((r) => [r.id, r.status, r.podId, r.epoch, r.summary]).sort();
    const over = () => w.pods.every((p) => p.helmd && p.core.listActiveRuns().length === 0 && JSON.stringify(rows(p)) === JSON.stringify(rows(w.pods[0]!)));
    await w.play(12 * MINUTE, over);
    if (!over()) throw new Error(`not every turn ended the same everywhere:\n${w.pods.map((p) => `${p.name} ${p.id.slice(-4)} held ${p.helmd?.continuity.heldEvent().runIds.map((id) => id.slice(-4))} ${JSON.stringify(rows(p).filter((r) => !isTerminalRunStatus(r[1] as never)).map((r) => [String(r[0]).slice(-4), r[1], String(r[2]).slice(-4), r[3]]))}`).join("\n")}`);
    for (const [runId, ends] of w.finished) if (ends.length > 1 && !left.has(runId) && !untold.has(runId)) throw new Error(`${runId.slice(-4)} was finished ${ends.length} times`);
    await w.play(30 * SECOND);
    const stuck = w.pods.flatMap((p) => p.processes.filter((x) => x.frozen).map((x) => `${p.name}'s ${x.name}`));
    if (one !== undefined) console.log(w.trail.join("\n"));
    if (stuck.length) throw new Error(`still stopped: ${stuck.join(", ")}`);
  } catch (e) {
    const trail = process.env.SIM_SEED ? `\n${w.trail.join("\n")}` : `\n${w.trail.slice(-25).join("\n")}`;
    throw new Error(`SIM_SEED=${seed} (${name}): ${e instanceof Error ? e.message : e}\nat ${((w.now - w.start) / 1000).toFixed(1)} s${trail}`);
  } finally {
    w.close();
    world = undefined;
  }
}

const one = process.env.SIM_SEED;

describe("whatever breaks, one computer works on a turn and every turn ends", () => {
  const [last, first = 1] = (process.env.SIM_SEEDS ?? "8").split("-").map(Number).reverse() as [number, number?];
  const count = last - first + 1;
  for (const [name, options] of Object.entries(PLACES)) {
    test(name, async () => {
      for (const seed of one ? [Number(one)] : Array.from({ length: count }, (_, i) => first + i)) await playSeed(seed, name, options);
    }, Math.max(60_000, count * 5_000));
  }
});

/* ------------------------------ one trouble at a time ------------------------------ */

const LONG = { steps: 40, stepMs: 5 * SECOND };

function stage(options: Partial<WorldOptions> = {}): { w: World; A: Computer; B: Computer; C: Computer; left: Set<string> } {
  const w = world = new World(1, { pods: 3, hub: true, linked: () => false, work: LONG, ...options });
  // Whoever comes first in the owner's order would change with the ids.
  const [A, B, C] = w.pods as [Computer, Computer, Computer];
  const { left } = checkWork(w);
  return { w, A, B, C, left };
}
/** A message on `pod`, and its turn has done a few steps that the others know of. */
async function begin(w: World, pod: Computer): Promise<string> {
  await w.play(15 * SECOND);
  const runId = pod.say();
  await w.play(20 * SECOND);
  return runId;
}
const at = (pod: Computer, runId: string) => {
  const run = pod.core.runs.get(runId)!;
  return `${pod.world.pods.find((p) => p.id === run.podId)!.name}${run.epoch} ${run.status}`;
};
const held = (pod: Computer) => pod.helmd!.continuity.heldEvent().runIds.length;
const apart = (w: World, pod: Computer) => { for (const n of [...w.pods, ...(w.hub ? [w.hub] : [])]) if (n !== pod) w.cut(pod.id, n.id); };

describe("who goes on, and who does not", () => {
  test("a computer that is cut off takes nothing from an owner that works, with a Hub and without", async () => {
    for (const hub of [true, false]) {
      const { w, A, B, C } = stage({ hub, linked: pair, pods: 3 });
      const runId = await begin(w, A);
      const other = B.say();
      await w.play(5 * SECOND);
      apart(w, B);
      await w.play(3 * MINUTE);
      expect(at(B, runId)).toBe("A1 running");
      expect(at(A, runId)).toBe("A1 running");
      expect(held(A)).toBe(0);
      // Its own turn waited, and then went on at a computer that hears the others.
      expect(held(B)).toBe(1);
      expect(at(A, other)).toMatch(/^[AC]2 running$/);
      w.heal();
      await w.play(5 * MINUTE);
      expect(at(B, other)).toMatch(/^[AC]2 completed$/);
      expect(at(C, runId)).toBe("A1 completed");
    }
  });

  test("an owner that reaches nobody stops in time; once back it goes on, or learns that the turn went on", async () => {
    const { w, A, B } = stage();
    const runId = await begin(w, A);
    apart(w, A);
    await w.play(25 * SECOND);
    expect(w.workers(runId)).toEqual([A]);
    await w.play(8 * SECOND);
    expect([w.workers(runId), held(A), at(B, runId)]).toEqual([[], 1, "A1 running"]);
    // Its own new turn is known to nobody, so it may run.
    const alone = A.say();
    await w.play(MINUTE);
    expect(w.workers(alone)).toEqual([A]);
    expect(at(B, runId)).toMatch(/^[BC]2 running$/);
    w.cuts.clear();
    await w.play(6 * MINUTE);
    expect(at(A, runId)).toMatch(/^[BC]2 completed$/);
    expect(at(B, alone)).toBe("A1 completed");

    const again = A.say();
    await w.play(10 * SECOND);
    apart(w, A);
    await w.play(33 * SECOND);
    w.cuts.clear();
    // Back before the others may take it, and it says so before they can.
    await w.play(60 * SECOND);
    expect([at(B, again), held(A)]).toEqual(["A1 running", 0]);
  });

  test("a Hub that is down stops nobody who still hears another computer, nor does a lone second computer that is switched off", async () => {
    const { w, A } = stage({ linked: pair });
    const runId = await begin(w, A);
    w.hub!.asleep = true;
    await w.play(2 * MINUTE);
    expect([at(A, runId), held(A)]).toEqual(["A1 running", 0]);

    const two = stage({ hub: false, linked: pair, pods: 2 });
    const second = await begin(two.w, two.A);
    two.B.sleep();
    await two.w.play(2 * MINUTE);
    expect([at(two.A, second), held(two.A), two.w.workers(second)]).toEqual(["A1 running", 0, [two.A]]);
  });

  test("a link that works in one direction only takes no turn away", async () => {
    for (const back of [true, false]) {
      const { w, A, B } = stage({ hub: false, linked: pair });
      const runId = await begin(w, A);
      w.cut(back ? B.id : A.id, back ? A.id : B.id, true);
      await w.play(2 * MINUTE);
      expect([at(B, runId), held(A)]).toEqual(["A1 running", 0]);
    }
  });

  test("the lid is closed and opened again while somebody gets ready to go on: the turn stays", async () => {
    for (const linked of [pair, () => false]) {
      const { w, A, B } = stage({ linked });
      const runId = await begin(w, A);
      // Getting the ops takes the others a while.
      w.delay = (_from, _to, what) => (what === "ops" ? 700 : 0);
      void A.helmd!.continuity.sleeping();
      await w.play(900);
      A.sleep();
      await w.play(200);
      A.wake();
      A.helmd!.continuity.woke();
      await w.play(MINUTE);
      expect([at(B, runId), held(A)]).toEqual(["A1 running", 0]);
    }
  });

  test("computers that slept and wake together take nothing from the one that worked all the time", async () => {
    for (const hub of [true, false]) for (let ms = 46; ms < 56; ms++) {
      const { w, A, B, C } = stage({ hub, linked: pair });
      const runId = await begin(w, A);
      await w.play(ms * 100);
      // Their beats are under way, and answered right after they wake.
      w.delay = (from) => (from === A.id ? 0 : 400);
      await w.play(3 * SECOND);
      for (const pod of [B, C]) pod.sleep();
      await w.play(ms * SECOND);
      for (const pod of [B, C]) pod.wake();
      // Without a Hub nobody answered A meanwhile, so it waits for them. An answer can take 20 s.
      await w.play(40 * SECOND);
      expect([at(A, runId), at(B, runId), held(A)]).toEqual(["A1 running", "A1 running", 0]);
      w.close();
    }
  });

  test("whoever cannot ask the Hub leaves the turn to those who can; when nobody can, they go on without it", async () => {
    // A, B and C reach each other, D only the Hub.
    const places = { pods: 4, linked: (a: number, b: number) => a !== b && a < 3 && b < 3 };
    for (const down of [false, true]) {
      const { w, A, B, C } = stage(places);
      const D = w.pods[3]!;
      const runId = await begin(w, A);
      // C is the first in line, and cut off from the Hub.
      for (const pod of w.pods) (pod.helmd!.continuity as unknown as { rank: () => number }).rank = () => (pod === C || pod === D ? 0 : 1);
      w.cut(C.id, "hub");
      await w.play(20 * SECOND);
      if (down) w.hub!.asleep = true;
      void A.helmd!.continuity.sleeping();
      await w.play(SECOND);
      A.sleep();
      await w.play(40 * SECOND);
      expect(w.workers(runId)).toEqual([down ? C : D]);
      w.heal();
      await w.play(6 * MINUTE);
      expect(w.pods.map((p) => at(p, runId))).toEqual(Array(4).fill(`${down ? "C" : "D"}2 completed`));
      expect(B.core.listRuns({}).items).toHaveLength(1);
    }
  });

  test("turns of one harness process that all went on elsewhere are stopped together, and none starts again", async () => {
    const { w, A, B, C } = stage({ linked: pair, harness: () => "shared", work: { steps: 4, stepMs: 5 * SECOND } });
    await w.play(15 * SECOND);
    const runs = [A.say(), A.say(), A.say()];
    await w.play(12 * SECOND);
    void A.helmd!.continuity.sleeping();
    await w.play(SECOND);
    A.sleep();
    await w.play(2 * MINUTE);
    openLid(w, A, true);
    await w.play(MINUTE);
    for (const runId of runs) {
      expect(at(B, runId)).toMatch(/^[BC]2 completed$/);
      expect([at(A, runId), at(C, runId)]).toEqual([at(B, runId), at(B, runId)]);
    }
    expect(w.trail.filter((line) => line.includes("A starts"))).toHaveLength(3);
  });

  test("a turn that ended right before the lid closed is not done again, although the ops that say so came too late", async () => {
    const { w, A, B } = stage({ work: { steps: 3, stepMs: 5 * SECOND } });
    await w.play(15 * SECOND);
    const runId = A.say();
    await w.play(MINUTE, () => at(A, runId) === "A1 completed");
    w.delay = (from, _to, what) => (from === A.id && what !== "beat" ? 10 * SECOND : 0);
    void A.helmd!.continuity.sleeping();
    await w.play(SECOND);
    A.sleep();
    await w.play(5 * MINUTE);
    expect(at(B, runId)).toBe("A1 running");
    w.delay = () => 0;
    openLid(w, A, true);
    await w.play(MINUTE);
    expect(at(B, runId)).toBe("A1 completed");
  });

  test("two that claim at the same time end with one winner, however long the answers take", async () => {
    for (const hub of [true, false]) for (const slow of [0, 1]) {
      const { w, A, B, C, left } = stage({ hub, linked: pair });
      const runId = await begin(w, A);
      w.delay = (from, _to, what) => (what === "claim" ? (from === w.pods[1 + slow]!.id ? 900 : 300) : 0);
      for (const pod of [B, C]) (pod.helmd!.continuity as unknown as { rank: () => number }).rank = () => 0;
      left.add(runId);
      void A.helmd!.continuity.sleeping();
      await w.play(SECOND);
      A.sleep();
      await w.play(40 * SECOND);
      expect(at(B, runId)).toMatch(/^[BC]2 running$/);
      expect(at(C, runId)).toBe(at(B, runId));
      expect(w.workers(runId)).toHaveLength(1);
      openLid(w, A, true);
      await w.play(6 * MINUTE);
      expect(at(A, runId)).toMatch(/^[BC]2 completed$/);
    }
  });

  test("a message sent from elsewhere to a computer that is just gone is answered by another one", async () => {
    for (const hub of [true, false]) {
      const { w, A, B } = stage({ hub, linked: pair });
      const runId = await begin(w, A);
      A.sleep();
      const next = B.say(runId);
      expect(at(B, next)).toBe("A1 queued");
      await w.play(2 * MINUTE);
      expect([at(B, runId), at(B, next)].map((s) => s.slice(1))).toEqual(["2 running", expect.stringMatching(/^2 (queued|running)$/)]);
      await w.play(10 * MINUTE);
      expect([at(B, runId), at(B, next)].map((s) => s.slice(1))).toEqual(["2 completed", "2 completed"]);
      w.close();
    }
  });

  test("a claimer that vanishes before it begins keeps nobody from going on", async () => {
    const { w, A, B, C, left } = stage();
    const runId = await begin(w, A);
    const first = B.id < C.id ? B : C;
    const second = first === B ? C : B;
    // Its claim arrives, and then nothing more of it does.
    w.delay = (_from, to, what) => {
      if (what === "claim" && to === "hub") w.after(SECOND, () => first.sleep());
      return 0;
    };
    left.add(runId);
    w.after(0, () => { const ask = w.ask.bind(w); w.ask = (from, to, what, body, ms) => ask(from, to, what, body, ms).then((r) => (what === "claim" && from.computer === first ? new Promise(() => undefined) : r)); });
    void A.helmd!.continuity.sleeping();
    await w.play(SECOND);
    A.sleep();
    await w.play(2 * MINUTE);
    expect(at(second, runId)).toBe(`${second.name}3 running`);
    w.heal();
    await w.play(6 * MINUTE);
    expect(w.pods.map((p) => at(p, runId))).toEqual(Array(3).fill(`${second.name}3 completed`));
  });

  test("a helmd that is started again asks whose its turns are, also when it has yet to find the others", async () => {
    const { w, A, B, left } = stage({ hub: false, linked: pair, findsPeersMs: () => 8 * SECOND });
    const runId = await begin(w, A);
    A.crash();
    left.add(runId);
    await w.play(6 * MINUTE, () => isTerminalRunStatus(B.core.runs.get(runId)!.status));
    const done = at(B, runId);
    expect(done).toMatch(/^[BC]2 completed$/);
    apart(w, A);
    A.boot();
    await w.play(5 * SECOND);
    w.cuts.clear();
    expect([at(A, runId), held(A)]).toEqual(["A1 running", 1]);
    await w.play(MINUTE);
    expect([at(A, runId), at(B, runId), held(A)]).toEqual([done, done, 0]);
  });

  test("when nobody answers after waking, \"go on here\" continues every turn of that process, and no process stays stopped", async () => {
    const { w, A } = stage({ harness: () => "shared" });
    const [one, two] = [await begin(w, A), A.say()];
    await w.play(5 * SECOND);
    A.sleep();
    w.hub!.asleep = true;
    await w.play(30 * SECOND);
    A.wake();
    await w.play(20 * SECOND);
    expect([held(A), w.workers(one), w.workers(two)]).toEqual([2, [], []]);
    // A new turn would be handed to the stopped process: it waits as well, and says so.
    const three = A.say();
    await w.play(3 * SECOND);
    expect(held(A)).toBe(3);
    expect(A.helmd!.continuity.continueHere(one)).toBe(true);
    await w.play(10 * SECOND);
    expect([held(A), ...[one, two, three].map((id) => w.workers(id).length)]).toEqual([0, 1, 1, 1]);
    await w.play(2 * MINUTE);
    expect(held(A)).toBe(0);
  });
});

describe("who may work on", () => {
  test("a computer that fell asleep while the Hub was away holds no turn up once the Hub is back", async () => {
    const { w, A, B } = stage({ pods: 2, linked: pair });
    const runId = await begin(w, A);
    w.hub!.asleep = true;
    await w.play(36 * SECOND);
    B.sleep();
    await w.play(10 * SECOND);
    w.hub!.asleep = false;
    await w.play(2 * MINUTE);
    expect([at(A, runId), held(A)]).toEqual(["A1 running", 0]);
    const next = A.say();
    await w.play(10 * SECOND);
    expect([at(A, next), held(A)]).toEqual(["A1 running", 0]);
    await w.play(5 * MINUTE);
    expect(at(A, runId)).toBe("A1 completed");
  });

  test("a new turn is not held up by what a computer that is away was told before", async () => {
    // B does not answer for a while, C hears so and falls asleep, B is back.
    const { w, A, B, C } = stage({ hub: false, linked: pair });
    await w.play(15 * SECOND);
    w.cut(A.id, B.id);
    await w.play(40 * SECOND);
    C.sleep();
    w.cuts.clear();
    await w.play(20 * SECOND);
    const runId = A.say();
    await w.play(2 * MINUTE);
    expect([at(A, runId), held(A)]).toEqual(["A1 running", 0]);
  });

  test("what an owner said before it had the turn is no proof that nobody lets it work", async () => {
    // A square: A reaches B and C, and D reaches them too.
    const { w, A, B, C } = stage({ pods: 4, hub: false, linked: (a, b) => a !== b && a + b !== 3 });
    const D = w.pods[3]!;
    await w.play(15 * SECOND);
    w.cut(A.id, B.id);
    await w.play(40 * SECOND);
    // C was told that nobody but C counts. Now it loses A, and B is back.
    w.cut(A.id, C.id);
    w.cuts.delete(`${A.id}>${B.id}`);
    w.cuts.delete(`${B.id}>${A.id}`);
    await w.play(20 * SECOND);
    const runId = A.say();
    await w.play(2 * MINUTE);
    // C hears of the turn through D.
    expect([at(D, runId), at(C, runId), held(A), w.workers(runId)]).toEqual(["A1 running", "A1 running", 0, [A]]);
    expect(C.helmd!.continuity.witness.checkpoint(runId)?.steps.length).toBeGreaterThan(0);
  });

  test("the Hub is turned on after everybody said goodbye: the next turn is not held", async () => {
    let on = false;
    const { w, A, B, C } = stage({ linked: pair, usesHub: () => on });
    await begin(w, A);
    for (const pod of [B, C]) void pod.helmd!.continuity.sleeping();
    await w.play(2 * SECOND);
    for (const pod of [B, C]) pod.sleep();
    await w.play(6 * MINUTE);
    on = true;
    await w.play(MINUTE);
    const next = A.say();
    await w.play(MINUTE);
    expect([at(A, next), held(A)]).toEqual(["A1 running", 0]);
  });

  /** B and C fell asleep before anybody knew of the Hub, which is there now. */
  async function hubAfterGoodbye(): Promise<ReturnType<typeof stage>> {
    let on = false;
    const all = stage({ linked: pair, usesHub: () => on, work: { steps: 500, stepMs: 5 * SECOND } });
    const { w, B, C } = all;
    await w.play(15 * SECOND);
    for (const pod of [B, C]) void pod.helmd!.continuity.sleeping();
    await w.play(2 * SECOND);
    for (const pod of [B, C]) pod.sleep();
    await w.play(6 * MINUTE);
    on = true;
    await w.play(MINUTE);
    return all;
  }

  test("a turn goes on after helmd was started again, whatever computers that are away were told before it began", async () => {
    for (const again of ["updated", "killed"]) {
      const { w, A } = await hubAfterGoodbye();
      const runId = A.say();
      await w.play(MINUTE);
      expect([at(A, runId), held(A)]).toEqual(["A1 running", 0]);
      for (const epoch of [2, 3]) {
        if (again === "updated") await A.restart();
        else {
          A.crash();
          A.boot();
        }
        await w.play(MINUTE);
        expect([again, at(A, runId), held(A)]).toEqual([again, `A${epoch} running`, 0]);
      }
      w.close();
    }
  });

  test("the same without a Hub, when the one that answers was away while the one that sleeps was told", async () => {
    const { w, A, B, C } = stage({ hub: false, linked: pair, work: { steps: 500, stepMs: 5 * SECOND } });
    await w.play(15 * SECOND);
    C.sleep();
    await w.play(2 * MINUTE);
    B.sleep();
    await w.play(MINUTE);
    C.wake();
    await w.play(MINUTE);
    const runId = A.say();
    await w.play(MINUTE);
    expect([at(A, runId), held(A)]).toEqual(["A1 running", 0]);
    await A.restart();
    await w.play(MINUTE);
    expect([at(A, runId), held(A)]).toEqual(["A2 running", 0]);
  });

  test("the same when a nap broke the turn, and when it went on at another computer", async () => {
    const { w, A, B } = await hubAfterGoodbye();
    const startedAt = A.helmd!.continuity.now;
    const runId = A.say();
    await w.play(MINUTE);
    A.sleep();
    await w.play(MINUTE);
    A.wake();
    await w.play(20 * SECOND);
    expect(A.helmd!.continuity.brokenBySleep(A.core.runs.get(runId)!, startedAt)).toBe(true);
    await w.play(MINUTE);
    expect([at(A, runId), held(A)]).toEqual(["A2 running", 0]);

    // C still sleeps, with what B told it before all this.
    B.wake();
    B.helmd!.continuity.woke();
    await w.play(MINUTE);
    void A.helmd!.continuity.sleeping();
    await w.play(SECOND);
    A.sleep();
    await w.play(2 * MINUTE);
    expect([at(B, runId), held(B)]).toEqual(["B3 running", 0]);
  });

  /** C slept before A heard of the Hub, and everybody goes on with A, which B reaches over the Hub only. */
  async function sentOverTheHub(): Promise<ReturnType<typeof stage>> {
    let on = false;
    const all = stage({ linked: (a, b) => a + b === 2 && a !== b, usesHub: ({ index }) => on && index < 2 });
    const { w, A, C } = all;
    await w.play(15 * SECOND);
    void C.helmd!.continuity.sleeping();
    await w.play(2 * SECOND);
    C.sleep();
    await w.play(6 * MINUTE);
    on = true;
    await w.play(MINUTE);
    A.core.setRunPlacement({ order: [A.id] });
    await w.play(MINUTE);
    return all;
  }

  /** B slept after C, so nobody told B that C counts as well. C is back. */
  async function sentByTheOneThatIsBack(): Promise<ReturnType<typeof stage>> {
    const all = stage({ hub: false, linked: pair });
    const { w, A, B, C } = all;
    await w.play(15 * SECOND);
    A.core.setRunPlacement({ order: [A.id] });
    await w.play(5 * SECOND);
    C.sleep();
    await w.play(2 * MINUTE);
    B.sleep();
    await w.play(MINUTE);
    C.wake();
    await w.play(MINUTE);
    return all;
  }

  test("a message that another computer sent is no more held up than one written here", async () => {
    for (const before of [sentOverTheHub, sentByTheOneThatIsBack]) for (const sent of [false, true]) {
      const { w, A, B, C } = await before();
      const from = !sent ? A : before === sentOverTheHub ? B : C;
      const runId = from.say();
      expect(at(from, runId)).toBe("A1 queued");
      await w.play(20 * SECOND);
      expect([before.name, sent, at(A, runId), held(A)]).toEqual([before.name, sent, "A1 running", 0]);
      // Also after it was stopped for a while.
      await A.restart();
      await w.play(MINUTE);
      expect([before.name, sent, at(A, runId), held(A)]).toEqual([before.name, sent, "A2 running", 0]);
      await w.play(6 * MINUTE);
      expect(at(from, runId)).toBe("A2 completed");
      w.close();
    }
  });

  test("a turn that somebody who sleeps may take stays held after helmd was started again", async () => {
    // C is told of the turn and that only B and C count, then the Hub comes, and B and C are away.
    let on = false;
    const { w, A, B, C } = stage({ linked: pair, usesHub: () => on, work: { steps: 500, stepMs: 5 * SECOND } });
    const runId = await begin(w, A);
    for (const pod of [B, C]) pod.sleep();
    await w.play(MINUTE);
    on = true;
    await w.play(MINUTE);
    expect([at(A, runId), held(A)]).toEqual(["A1 running", 1]);
    await A.restart();
    await w.play(3 * MINUTE);
    expect([at(A, runId), held(A)]).toEqual(["A1 running", 1]);
    C.wake();
    await w.play(MINUTE);
    expect([at(A, runId), held(A)]).toEqual(["A2 running", 0]);
  });

  test("the Hub is turned off during a turn of the only computer: the turn goes on", async () => {
    let on = true;
    const { w, A } = stage({ pods: 1, usesHub: () => on });
    const runId = await begin(w, A);
    on = false;
    await w.play(2 * MINUTE);
    expect([at(A, runId), held(A)]).toEqual(["A1 running", 0]);
    A.sleep();
    await w.play(MINUTE);
    A.wake();
    await w.play(5 * MINUTE);
    expect(at(A, runId)).toBe("A1 completed");

    on = true;
    await w.play(MINUTE);
    const next = A.say();
    await w.play(10 * SECOND);
    w.hub!.asleep = true;
    await w.play(MINUTE);
    expect([at(A, next), held(A)]).toEqual(["A1 running", 1]);
    on = false;
    await w.play(30 * SECOND);
    expect([at(A, next), held(A)]).toEqual(["A1 running", 0]);
  });

  test("a clock that is set back or forward takes no turn away from the computer that works on it", async () => {
    for (const places of [{}, { linked: pair }]) for (const seconds of [-30, -60, -120, -600, -7_200, 600]) {
      const { w, A, B } = stage(places);
      const runId = await begin(w, A);
      A.clockOff += seconds * SECOND;
      await w.play(3 * SECOND);
      await w.play(2 * MINUTE);
      expect([seconds, at(B, runId), held(A), w.workers(runId)]).toEqual([seconds, "A1 running", 0, [A]]);
      await w.play(4 * MINUTE);
      expect(w.pods.map((p) => at(p, runId))).toEqual(Array(3).fill("A1 completed"));
      w.close();
    }
  });
});

test("an hour of one busy turn sends what changed, not everything again and again", async () => {
  let now = 1_000_000;
  const clock = { now: () => now, after: () => () => undefined };
  const hub = new RunWitness(clock.now);
  let sent = 0;
  let largest = 0;
  const witnesses = new Witnesses({
    podId: "pod_01MB6QTA25T4ZCYSVC00000001", own: new RunWitness(clock.now), silentMs: 45_000, beatMs: 2_000, logger: silentLogger, clock, wall: clock.now,
    targets: () => [{ id: "hub", sync: async () => undefined, post: async (_what, body) => {
      const size = JSON.stringify(body).length;
      sent += size;
      largest = Math.max(largest, size);
      return hub.beat(structuredClone(body) as RunBeatRequest);
    } }],
  });
  const of = { runId: "run_01MB6QTA25T4ZCYSVC430ZVR9S", threadId: "thr_01MB6QTA25T4ZCYSVC430ZVR9S", podId: "pod_01MB6QTA25T4ZCYSVC00000001", epoch: 1 } as unknown as RunCheckpoint;
  const record = new RunRecorder(of);
  const beat = () => witnesses.beat({ podName: "A", working: [{ runId: of.runId, epoch: 1 }], ended: [], claims: [], checkpoints: [record.snapshot()] });
  for (let n = 0; n < 900; n++) {
    const call = { id: `c${n}`, tool: "Bash", input: { command: `step ${n}` } };
    const event = { type: "message.tool_call" as const, threadId: of.threadId, runId: of.runId, messageId: "msg_01MB6QTA25T4ZCYSVC430ZVR9S" as MessageId };
    record.add({ ...event, toolCall: { ...call, status: "running" } });
    now += 2_000;
    await beat();
    record.add({ ...event, toolCall: { ...call, status: "succeeded", output: "x".repeat(8_000) } });
    now += 2_000;
    await beat();
  }
  const has = hub.checkpoint(of.runId)!;
  expect(has.rev).toBe(record.rev);
  expect(has.steps).toEqual(record.snapshot().steps);
  // 7 MB of results, and now and then the shortened old ones.
  expect(sent).toBeLessThan(20_000_000);
  expect(largest).toBeLessThan(RUN_BEAT_MAX_BYTES / 4);
  // A witness that was restarted gets all of it, once.
  const before = sent;
  hub.prune(0);
  now += 2_000;
  await beat();
  await beat();
  expect(hub.checkpoint(of.runId)?.rev).toBe(record.rev);
  expect(sent - before).toBeLessThan(1_500_000);
});

test("a goodbye is the last word, also when a beat was under way", async () => {
  let now = 1_000_000;
  const clock = { now: () => now, after: () => () => undefined };
  const hub = new RunWitness(clock.now);
  const answers: (() => void)[] = [];
  const podId = "pod_01MB6QTA25T4ZCYSVC00000001";
  const witnesses = new Witnesses({
    podId, own: new RunWitness(clock.now), silentMs: 45_000, beatMs: 2_000, logger: silentLogger, clock, wall: clock.now,
    targets: () => [{ id: "hub", sync: async () => undefined, post: async (_what, body) => {
      const answer = hub.beat(structuredClone(body) as RunBeatRequest);
      await new Promise<void>((done) => answers.push(done));
      return answer;
    } }],
  });
  const body = { podName: "A", working: [], ended: [], claims: [], checkpoints: [] };
  // The Hub is new to it, so a small beat goes first, and the rest after its answer.
  const before = witnesses.beat(body);
  now += 100;
  const goodbye = witnesses.beat({ ...body, leaving: "sleep" }, { now: true });
  for (let i = 0; i < 20; i++) {
    now += 100;
    // The answer that the first beat waits for is the last to come.
    answers.pop()?.();
    await Bun.sleep(0);
  }
  await Promise.all([before, goodbye]);
  expect(hub.podList()).toMatchObject([{ podId, leaving: true }]);
});
