import { dueBetween, isTerminalRunStatus, NOBODY, RUN_BEAT_MAX_BYTES, RUN_TAKEN_UP_SUMMARY, type MessageId, type RunBeatRequest, type RunCheckpoint, type Trigger } from "@helm/protocol";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { HubStore } from "../../../hub/src/db";
import { RunKeepers } from "../../../hub/src/run-keeper";
import { HubLink, type BeatBody, type RunHub } from "../continuity/hub-link";
import { RunRecorder } from "../continuity/recorder";
import { silentLogger } from "../util/log";
import { Process, World, type Computer, type WorldOptions } from "./continuity-world";

// Days of played time take seconds, and more of them on a busy computer.
setDefaultTimeout(30_000);

/**
 * The rules at the top of `run-continuity.ts`, played with several computers, one Hub and a broken network in a time of
 * their own. A failure names its seed: `SIM_SEED=7 bun test continuity-rules` plays that one alone and prints what
 * happened, `SIM_SEEDS=500` plays more of them, `SIM_SEEDS=501-900` others.
 */

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const pair = (a: number, b: number) => a !== b;
const nobody = () => false;

const PLACES: Record<string, WorldOptions> = {
  "two computers that only the Hub connects": { pods: 2, linked: nobody },
  "two computers connected to each other, too": { pods: 2, linked: pair, harness: (i) => (i ? "none" : "shared"), moody: true },
  "three computers that only the Hub connects": { pods: 3, linked: nobody, harness: () => "shared" },
  "three computers connected to each other, too": { pods: 3, linked: pair, harness: (i) => (["shared", "own", "none"] as const)[i]! },
  "four computers, one of them only on the Hub": { pods: 4, linked: (a, b) => a < 3 && b < 3 && a !== b, harness: (i) => (i % 2 ? "shared" : "own"), moody: true },
  "four computers with different harnesses (exact, same-family, always-on, opencode)": {
    pods: 4,
    linked: (a, b) => a < 3 && b < 3 && a !== b,
    harness: (i) => (i % 2 ? "shared" : "own"),
    model: { provider: "acp", model: "gemini-4-neon", acpPreset: "antigravity-acp" },
    harnesses: (i) => ([
      ["antigravity-acp"],
      ["claude-acp", "codex-acp", "gemini-acp"],
      ["claude-acp", "codex-acp"],
      ["claude-acp", "codex-acp", "gemini-acp", "opencode"],
    ] as const)[i]!,
    alwaysOn: (i) => i === 2,
    moody: true,
  },
};

let world: World | undefined;
afterEach(() => {
  world?.close();
  world = undefined;
});

const reachesHub = (w: World, pod: Computer) => !pod.asleep && !!pod.helmd && pod.usesHub && !w.hub.asleep && w.open(pod.id, "hub") && w.open("hub", pod.id);

/**
 * No run has two workers, at no moment, but for the ones in the answer: their owner was told to go on, or taken off the
 * Hub, which has not heard so. And none that the Hub knows has ended is given away.
 */
function checkWork(w: World): Set<string> {
  const own = new Set<string>();
  w.watch = () => {
    if (w.wrong.length) throw new Error(w.wrong.join("; "));
    for (const pod of w.pods) {
      if (pod.usesHub || !w.hub.store.raw.query("SELECT 1 FROM hub_run_pods WHERE pod_id = ?").get(pod.id)) continue;
      for (const { core } of w.pods) for (const run of core.listActiveRuns()) if (run.podId === pod.id) own.add(run.id);
    }
    for (const runId of new Set(w.pods.flatMap((p) => p.core.listActiveRuns().map((r) => r.id as string)))) {
      const at = w.workers(runId);
      if (at.length > 1 && !own.has(runId)) throw new Error(`${at.map((p) => p.name).join(" and ")} work on ${runId.slice(-4)}`);
    }
  };
  return own;
}

/** The lid is open again; `warned`: the app says so a moment later. */
function openLid(w: World, pod: Computer, warned: boolean): void {
  pod.wake();
  if (warned) w.after(w.between(10, 1_500), () => pod.helmd?.continuity.woke(), pod);
}

function closeLid(w: World, pod: Computer): void {
  void pod.helmd!.continuity.sleeping();
  w.after(w.between(100, 1_500), () => pod.sleep());
}

/** Something breaks, or comes back later. */
function trouble(w: World): void {
  const some = <T>(list: T[]): T => list[Math.floor(w.random() * list.length)]!;
  const pod = some(w.pods);
  const later = (ms: number, fn: () => void) => w.after(ms, fn);
  if (pod.asleep || !pod.helmd) return;
  if (w.random() < 0.06) {
    const ms = w.between(-300 * SECOND, 300 * SECOND);
    w.note(`${pod.name}'s clock is set ${ms < 0 ? "back" : "forward"} by ${(Math.abs(ms) / 1000).toFixed(0)} s`);
    pod.clockOff += ms;
    return;
  }
  if (w.opts.moody && w.random() < 0.08) {
    w.note(`${pod.name} is taken off the Hub${reachesHub(w, pod) ? "" : ", which does not hear so"}`);
    pod.usesHub = false;
    later(w.between(SECOND, 200 * SECOND), () => { w.note(`${pod.name} is on the Hub again`); pod.usesHub = true; });
    return;
  }
  const dice = w.random();
  const ms = w.between(SECOND, 150 * SECOND);
  const time = `for ${(ms / 1000).toFixed(0)} s`;
  if (dice < 0.24) {
    w.note(`${pod.name} says it sleeps, ${time}`);
    closeLid(w, pod);
    later(ms + 1_500, () => { w.note(`${pod.name} wakes`); openLid(w, pod, true); });
  } else if (dice < 0.46) {
    w.note(`${pod.name} sleeps without a word, ${time}`);
    pod.sleep();
    later(ms, () => { w.note(`${pod.name} wakes`); openLid(w, pod, false); });
  } else if (dice < 0.64) {
    const oneWay = w.random() < 0.4;
    const [a, b] = w.random() < 0.5 ? [pod.id, "hub"] : ["hub", pod.id];
    w.note(`${a === "hub" ? "the Hub" : pod.name} ${oneWay ? "no longer reaches" : "and the other lose each other:"} ${b === "hub" ? "the Hub" : pod.name}, ${time}`);
    w.cut(a, b, oneWay);
    later(ms, () => { w.cuts.delete(`${a}>${b}`); if (!oneWay) w.cuts.delete(`${b}>${a}`); });
  } else if (dice < 0.7) {
    const other = some(w.pods.filter((p) => p !== pod));
    w.cut(pod.id, other.id);
    later(ms, () => { w.cuts.delete(`${pod.id}>${other.id}`); w.cuts.delete(`${other.id}>${pod.id}`); });
  } else if (dice < 0.8) {
    const killed = w.random() < 0.5;
    w.note(`${pod.name}'s helmd is ${killed ? "killed" : "updated"}`);
    if (killed) pod.crash();
    else void pod.shutDown({ restarting: true });
    later(w.random() < 0.7 ? w.between(200, 10 * SECOND) : ms, () => { if (!pod.helmd) pod.boot(); });
  } else if (dice < 0.86) {
    w.note(`${pod.name}'s helmd stops`);
    void pod.shutDown();
    later(w.between(5 * SECOND, 100 * SECOND), () => { if (!pod.helmd) pod.boot(); });
  } else if (dice < 0.94) {
    w.note("the Hub is started again");
    w.hub.restart();
  } else {
    w.note(`the Hub is down, ${time}`);
    w.hub.asleep = true;
    later(ms, () => { w.hub.restart(); w.hub.asleep = false; });
  }
}

/** What one helmd knows, for a wait that is allowed. */
const inside = (pod: Computer) => pod.helmd!.continuity as unknown as { theirs: Map<string, RunCheckpoint>; kept: Map<string, string> };

async function playSeed(seed: number, name: string, options: WorldOptions): Promise<void> {
  const w = world = new World(seed, options);
  try {
    const own = checkWork(w);
    const schedule = w.pods[0]!.schedule();
    await w.play(20 * SECOND);
    if (w.random() < 0.4) {
      const first = w.pods[Math.floor(w.random() * w.pods.length)]!;
      w.note(`new messages go to ${first.name}`);
      w.pods[0]!.core.setRunPlacement({ order: [first.id] });
    }
    for (let i = 0; i < 6; i++) {
      for (const pod of w.pods) if (pod.helmd && !pod.asleep && w.random() < 0.5) w.note(`${pod.name} gets ${pod.say().slice(-4)}`);
      // A time of the schedule, which any number of computers write down, and maybe some of them later.
      const time = new Date(w.now);
      for (const pod of w.pods) {
        if (w.random() < 0.6) w.after(w.random() < 0.7 ? 0 : w.between(0, 30 * SECOND), () => { if (pod.helmd && pod.usesHub && pod.core.getTrigger(schedule.id)) w.note(`${pod.name} hears that it is time${pod.due(schedule, time) ? "" : ", again"}`); }, pod);
      }
      const pod = w.pods[Math.floor(w.random() * w.pods.length)]!;
      const other = pod.core.listActiveRuns().find((r) => r.podId !== pod.id);
      if (pod.helmd && !pod.asleep && other) w.note(`${pod.name} gets ${pod.say(other.id).slice(-4)} after ${other.id.slice(-4)}`);
      for (let j = 0; j < 5; j++) {
        await w.play(w.between(SECOND, 20 * SECOND));
        // Occasionally exercise "Run it here instead" on a turn waiting for an offline computer while connected to the Hub.
        if (w.random() < 0.25) {
          const taker = w.pods[Math.floor(w.random() * w.pods.length)]!;
          if (taker.helmd && !taker.asleep && taker.usesHub && !w.hub.asleep && w.open(taker.id, "hub") && w.open("hub", taker.id)) {
            const online = new Set(taker.helmd.continuity.online());
            const waiting = taker.core.listActiveRuns().find((r) => r.podId !== taker.id && r.podId !== NOBODY && !online.has(r.podId));
            if (waiting) {
              w.note(`${taker.name} clicks Run it here instead on ${waiting.id.slice(-4)}`);
              void taker.helmd.continuity.continueHereAsync(waiting.id).then((ok) => {
                // Only an offline override (epoch + 1 without Hub) is allowed by Rule 5 to overlap briefly until Hub hears.
                if (ok && (taker.core.runs.get(waiting.id)?.epoch ?? 0) === waiting.epoch + 1) own.add(waiting.id);
              });
            }
          }
        }
        trouble(w);
      }
    }
    await w.play(210 * SECOND);

    const [away, ...here] = w.pods as [Computer, ...Computer[]];
    w.note(`everything is well again, but ${away.name} stays asleep`);
    for (const pod of w.pods) pod.usesHub = true;
    w.heal();
    await w.play(SECOND);
    if (w.random() < 0.5) void away.helmd!.continuity.sleeping();
    await w.play(SECOND);
    away.sleep();
    // Nobody can know how far it got, or it may work on without the Hub.
    const waits = (runId: string) => here.every((p) => { const c = inside(p).theirs.get(runId); return !c || c.podId !== away.id; }) || here.some((p) => inside(p).kept.has(runId));
    const open = () => here.flatMap((p) => p.core.listActiveRuns().filter((r) => r.podId !== away.id || (r.status !== "queued" && !waits(r.id))).map((r) => `${p.name}'s ${r.id.slice(-4)}`));
    await w.play(15 * MINUTE, () => !open().length);
    if (open().length) throw new Error(`waits for a computer that is away: ${open().join(", ")}`);

    w.note("everything is well again");
    w.heal();
    const rows = (pod: Computer) => pod.core.listRuns({ limit: 200 }).items.map((r) => [r.id, r.status, r.podId, r.epoch, r.summary]).sort();
    const over = () => w.pods.every((p) => p.helmd && p.core.listActiveRuns().length === 0 && JSON.stringify(rows(p)) === JSON.stringify(rows(w.pods[0]!)));
    await w.play(12 * MINUTE, over);
    if (!over()) throw new Error(`not every turn ended the same everywhere:\n${w.pods.map((p) => `${p.name} ${p.id.slice(-4)} held ${p.helmd?.continuity.heldEvent().runIds.map((id) => id.slice(-4))} ${JSON.stringify(rows(p).filter((r) => !isTerminalRunStatus(r[1] as never)).map((r) => [String(r[0]).slice(-4), r[1], String(r[2]).slice(-4), r[3]]))}`).join("\n")}`);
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

describe("S25: random play with the real clock, due times and events", () => {
  async function playClockSeed(seed: number): Promise<void> {
    const w = world = new World(seed, { pods: 3, linked: (a, b) => a + b === 1, clock: true, work: { steps: 2, stepMs: 400 } });
    try {
      checkWork(w);
      await w.play(15 * SECOND);
      const schedule = w.pods[0]!.core.saveTrigger({
        name: "Every 5m", when: { kind: "repeat", cron: "*/5 * * * *", timezone: "UTC" }, say: "Check status",
        threadId: w.pods[0]!.core.createThread({ title: "Clock schedule" }).id,
      });
      const events = w.pods[0]!.core.saveTrigger({
        name: "Alerts", when: { kind: "event", topic: "test.event", about: [] }, say: "Handle alert",
        threadId: w.pods[0]!.core.createThread({ title: "Clock events" }).id,
      });
      await w.play(20 * SECOND);
      // Advance 25 minutes with random sleeps, cuts, kills, Hub restarts and events.
      for (let i = 0; i < 15; i++) {
        if (w.random() < 0.6) {
          const pod = w.pods[Math.floor(w.random() * w.pods.length)]!;
          if (pod.helmd && !pod.asleep && pod.core.getTrigger(events.id) && pod.core.getThread(events.threadId)) pod.event(events, `ev-${i}`);
        }
        trouble(w);
        await w.play(100 * SECOND);
      }
      const untilAt = new Date(w.now);
      w.heal();
      await w.play(20 * SECOND);
      const rows = (pod: Computer) => pod.core.listRuns({ limit: 200 }).items.map((r) => [r.id, r.status, r.podId, r.epoch, r.summary]).sort();
      const settled = () => w.pods.every((p) => p.helmd && p.core.listActiveRuns().length === 0 && JSON.stringify(rows(p)) === JSON.stringify(rows(w.pods[0]!)));
      // Pausing calls off what still waits, and rightly: so the schedule is paused when nothing does.
      await w.play(10 * MINUTE, settled);
      expect(settled()).toBe(true);
      w.pods[0]!.core.saveTrigger({ id: schedule.id, enabled: false });
      await w.play(10 * MINUTE, settled);
      expect(settled()).toBe(true);
      expect(w.wrong).toEqual([]);
      // Every due time before we paused ended as a completed turn, was taken up into one, or left a missed line.
      const dueTimes = dueBetween(schedule.when, new Date(schedule.since), untilAt);
      const runs = w.pods[0]!.core.runs.list({ triggerId: schedule.id, limit: 200 }).items;
      expect(dueTimes.length).toBeGreaterThanOrEqual(3);
      for (const at of dueTimes) {
        const iso = at.toISOString();
        const covered = runs.some((r) =>
          (r.status === "completed" && r.dueAt && r.dueAt >= iso)
          || (r.status === "cancelled" && r.summary === RUN_TAKEN_UP_SUMMARY && r.dueAt === iso)
          || (r.status === "skipped" && !!r.error && r.dueAt && r.dueAt >= iso),
        );
        if (!covered) throw new Error(`SIM_SEED=${seed}: due time ${iso} has no turn or missed line (${JSON.stringify(runs.map((r) => [r.status, r.dueAt, r.error, r.summary]))})`);
      }
    } finally {
      w.close();
      world = undefined;
    }
  }

  test("never two starts, and every due time ends as a turn or missed line", async () => {
    for (const seed of [101, 102, 103, 104, 105]) await playClockSeed(seed);
  }, 60_000);
});

/* ------------------------------ one trouble at a time ------------------------------ */

const LONG = { steps: 40, stepMs: 5 * SECOND };
/** Far longer than anything here takes. */
const ENDLESS = { steps: 500, stepMs: 5 * SECOND };

function stage(options: Partial<WorldOptions> = {}): { w: World; A: Computer; B: Computer; C: Computer; own: Set<string> } {
  world?.close();
  const w = world = new World(1, { pods: 3, linked: nobody, work: LONG, steady: true, ...options });
  const [A, B, C] = w.pods as [Computer, Computer, Computer];
  return { w, A, B, C, own: checkWork(w) };
}
/** A message on `pod`, and its turn has done a few steps that the others know of. */
async function begin(w: World, pod: Computer): Promise<string> {
  await w.play(MINUTE);
  const runId = pod.say();
  await w.play(20 * SECOND);
  return runId;
}
const at = (pod: Computer, runId: string) => {
  const run = pod.core.runs.get(runId)!;
  return `${pod.world.pods.find((p) => p.id === run.podId)?.name ?? "-"}${run.epoch} ${run.status}`;
};
/** Who works on the run right now. */
const works = (w: World, runId: string) => w.workers(runId).map((p) => p.name).join();
const held = (pod: Computer) => pod.helmd!.continuity.heldEvent().runIds.length;
const places = [{ linked: pair }, { linked: nobody }];
const firstInLine = (...pods: Computer[]) => { for (const pod of pods) (pod.helmd!.continuity as unknown as { rank: () => number }).rank = () => 0; };

describe("who goes on, and who does not", () => {
  test("a computer that loses the Hub takes nothing and stops in time, also when it still reaches the others; its turn goes on there", async () => {
    for (const place of places) {
      const { w, A, B, C } = stage(place);
      const runId = await begin(w, A);
      const other = B.say();
      await w.play(5 * SECOND);
      w.cut(B.id, "hub");
      await w.play(25 * SECOND);
      expect(works(w, other)).toBe("B");
      await w.play(10 * SECOND);
      expect([works(w, other), held(B), at(A, other)]).toEqual(["", 1, "B1 running"]);
      // A new one waits as well: nobody can say who has it. Where the others hear of it directly, one of them answers.
      const next = B.say();
      await w.play(2 * MINUTE);
      expect([works(w, next), held(B)]).toEqual(place.linked === pair ? [expect.stringMatching(/^[AC]$/), 0] : ["", 2]);
      expect([at(A, runId), held(A)]).toEqual(["A1 running", 0]);
      expect(at(A, other)).toMatch(/^[AC]3 running$/);
      w.heal();
      await w.play(6 * MINUTE);
      expect(at(B, other)).toMatch(/^[AC]3 completed$/);
      expect([at(C, runId), at(C, next)]).toEqual(["A1 completed", place.linked === pair ? expect.stringMatching(/^[AC]3 completed$/) : "B1 completed"]);
    }
  });

  test("a computer that is back before the others may take its turn goes on with it", async () => {
    const { w, A, B } = stage();
    const runId = await begin(w, A);
    w.cut(A.id, "hub");
    await w.play(32 * SECOND);
    expect(held(A)).toBe(1);
    w.cuts.clear();
    await w.play(MINUTE);
    expect([at(B, runId), held(A), works(w, runId)]).toEqual(["A1 running", 0, "A"]);
  });

  test("while the Hub is down every turn waits and none moves; then they go on where they were", async () => {
    for (const place of places) {
      const { w, A, B } = stage(place);
      const [one, two] = [await begin(w, A), B.say()];
      await w.play(10 * SECOND);
      w.hub.asleep = true;
      await w.play(5 * MINUTE);
      expect([held(A), held(B), works(w, one), works(w, two)]).toEqual([1, 1, "", ""]);
      w.hub.restart();
      w.hub.asleep = false;
      await w.play(20 * SECOND);
      expect([at(B, one), at(A, two), held(A), held(B)]).toEqual(["A1 running", "B1 running", 0, 0]);
    }
  });

  test("a Hub that was started again gives a silent computer's turn away only after it has listened for long enough", async () => {
    const { w, A, B } = stage();
    const runId = await begin(w, A);
    A.sleep();
    await w.play(30 * SECOND);
    w.hub.restart();
    await w.play(40 * SECOND);
    expect(at(B, runId)).toBe("A1 running");
    await w.play(20 * SECOND);
    expect(at(B, runId)).toMatch(/^[BC]3 running$/);
  });

  test("the Hub remembers over a restart whom it gave a turn, before the op that says so has come", async () => {
    const { w, A, B, C } = stage();
    const runId = await begin(w, A);
    firstInLine(B);
    // B hears the yes, and nothing of B comes through after that.
    let claimed = false;
    w.delay = (from, _to, what) => (from === B.id && (claimed ||= what === "claim") && what !== "claim" ? 20 * SECOND : 0);
    void A.helmd!.continuity.sleeping();
    await w.play(SECOND);
    A.sleep();
    await w.play(10 * SECOND, () => at(B, runId) === "B3 queued" || at(B, runId) === "B3 running");
    expect(at(C, runId)).toBe("A1 running");
    w.hub.restart();
    openLid(w, A, true);
    await w.play(5 * SECOND);
    expect([held(A), works(w, runId).includes("A")]).toEqual([1, false]);
    w.delay = () => 0;
    await w.play(8 * MINUTE);
    expect(w.pods.map((p) => at(p, runId))).toEqual(Array(3).fill("B3 completed"));
  });

  test("a way that works in one direction only is none", async () => {
    for (const back of [true, false]) {
      const { w, A, B } = stage();
      const runId = await begin(w, A);
      w.cut(back ? "hub" : A.id, back ? A.id : "hub", true);
      await w.play(2 * MINUTE);
      expect([held(A), at(B, runId)]).toEqual([1, back ? "A1 running" : expect.stringMatching(/^[BC]3 running$/)]);
    }
  });

  test("the lid is closed and opened again while somebody gets ready to go on: one of them has the turn", async () => {
    for (const place of places) for (const opened of [200, 900, 1_500]) {
      const { w, A, B } = stage(place);
      const runId = await begin(w, A);
      // Getting the ops takes the others a while.
      w.delay = (_from, _to, what) => (what === "ops" ? 700 : 0);
      void A.helmd!.continuity.sleeping();
      await w.play(900);
      A.sleep();
      await w.play(opened);
      A.wake();
      A.helmd!.continuity.woke();
      await w.play(MINUTE);
      expect(w.workers(runId)).toHaveLength(1);
      expect([at(A, runId), held(A)]).toEqual([at(B, runId), 0]);
    }
  });

  test("after a goodbye a new turn waits until the Hub has heard that the computer is back", async () => {
    const { w, A, B } = stage({ linked: pair, work: ENDLESS });
    await w.play(MINUTE);
    void A.helmd!.continuity.sleeping();
    await w.play(SECOND);
    A.sleep();
    w.cut(A.id, "hub");
    await w.play(SECOND);
    openLid(w, A, true);
    await w.play(2 * SECOND);
    const runId = A.say();
    await w.play(10 * SECOND);
    expect([works(w, runId), at(B, runId)]).toEqual([expect.stringMatching(/^[BC]$/), expect.stringMatching(/^[BC]3 running$/)]);
    expect(w.trail.some((line) => line.includes("A starts"))).toBe(false);
  });

  /** The answer to `what` that `pod` asks for now takes `ms`; what it asks for later comes soon. Call it right after the question. */
  function slowAnswer(w: World, pod: Computer, what: string, ms: number): void {
    w.delay = (from, _to, asked) => {
      if (from !== pod.id || asked !== what) return 0;
      w.delay = () => 0;
      return ms;
    };
  }

  test("what the Hub said before the lid was closed again lets nothing go on afterwards", async () => {
    const { w, A, B } = stage({ work: ENDLESS });
    const runId = await begin(w, A);
    firstInLine(B);
    void A.helmd!.continuity.sleeping();
    await w.play(500);
    w.cut(B.id, "hub");
    w.cut(w.pods[2]!.id, "hub");
    A.helmd!.continuity.woke();
    slowAnswer(w, A, "beat", 4 * SECOND);
    await w.play(SECOND);
    w.cuts.clear();
    expect(held(A)).toBe(1);
    // Closed again before the answer came, and somebody goes on. The answer waits for the lid to open.
    void A.helmd!.continuity.sleeping();
    await w.play(SECOND);
    A.sleep();
    await w.play(15 * SECOND);
    expect(at(B, runId)).toMatch(/^[BC]\d running$/);
    A.wake();
    A.helmd!.continuity.woke();
    await w.play(MINUTE);
    expect(works(w, runId)).toMatch(/^[BC]$/);
  });

  test("after a sleep the Hub is asked again, also when its answer came right before", async () => {
    const { w, A } = stage({ work: ENDLESS });
    const runId = await begin(w, A);
    void A.helmd!.continuity.sleeping();
    await w.play(SECOND);
    // The newest ops are still on their way when it falls asleep.
    w.delay = (from, _to, what) => (from === A.id && what === "ops" ? 1_500 : 0);
    A.helmd!.continuity.woke();
    await w.play(SECOND);
    A.sleep();
    await w.play(5 * SECOND);
    w.cut(A.id, "hub");
    await w.play(8 * SECOND);
    A.wake();
    await w.play(3 * SECOND);
    expect([held(A), works(w, runId)]).toEqual([1, ""]);
  });

  test("a claim that the Hub granted before the lid was closed is not used afterwards", async () => {
    const { w, A, B, C } = stage({ work: ENDLESS });
    const runId = await begin(w, A);
    firstInLine(B);
    (C.helmd!.continuity as unknown as { rank: () => number }).rank = () => 1_000;
    let ways = 0;
    w.delay = (from, _to, what) => (from === B.id && what === "claim" && ways++ === 1 ? 3 * SECOND : 0);
    void A.helmd!.continuity.sleeping();
    await w.play(SECOND);
    A.sleep();
    await w.play(20 * SECOND, () => ways === 2);
    void B.helmd!.continuity.sleeping();
    await w.play(500);
    B.sleep();
    firstInLine(C);
    await w.play(20 * SECOND, () => at(C, runId).startsWith("C"));
    // The answer waited for the lid to open.
    let taken = false;
    const unsub = B.core.subscribe(() => { taken ||= at(B, runId).startsWith("B"); });
    B.wake();
    B.helmd!.continuity.woke();
    await w.play(MINUTE);
    unsub();
    expect([taken, works(w, runId), at(B, runId)]).toEqual([false, "C", at(C, runId)]);
  });

  test("a new message goes to the computer that is at work on the chat, also while the Hub cannot say yet that it is there", async () => {
    for (const started of ["the Hub", "helmd"] as const) {
      const { w, A, B } = stage({ linked: pair, work: ENDLESS });
      await w.play(MINUTE);
      if (started === "the Hub") {
        w.cut(A.id, "hub");
        w.hub.restart();
      }
      const runId = A.say();
      await w.play(4 * SECOND);
      expect(at(B, runId)).toBe("A1 running");
      if (started === "helmd") await B.restart();
      expect(at(B, B.say(runId))).toBe("A1 queued");
    }
  });

  test("a new message does not run beside a turn that went on elsewhere, when only the Hub has said so yet", async () => {
    const { w, A, B, C } = stage({ work: ENDLESS });
    const runId = await begin(w, A);
    firstInLine(B);
    void A.helmd!.continuity.sleeping();
    await w.play(SECOND);
    A.sleep();
    w.delay = (from, _to, what) => (from === C.id && what === "ops" ? 8 * SECOND : 0);
    await w.play(20 * SECOND, () => inside(C).theirs.get(runId)?.podId === B.id);
    expect([at(C, runId), at(C, C.say(runId))]).toEqual(["A1 running", "A1 queued"]);
  });

  test("computers that slept and wake together take nothing from the one that worked all the time", async () => {
    for (const place of places) for (let ms = 46; ms < 56; ms++) {
      const { w, A, B, C } = stage(place);
      const runId = await begin(w, A);
      await w.play(ms * 100);
      // Their beats are under way, and answered right after they wake.
      w.delay = (from) => (from === A.id ? 0 : 400);
      await w.play(3 * SECOND);
      for (const pod of [B, C]) pod.sleep();
      await w.play(ms * SECOND);
      for (const pod of [B, C]) pod.wake();
      await w.play(40 * SECOND);
      expect([at(A, runId), at(B, runId), held(A)]).toEqual(["A1 running", "A1 running", 0]);
    }
  });

  test("turns of one harness process that all went on elsewhere are stopped together, and none starts again", async () => {
    const { w, A, B, C } = stage({ linked: pair, harness: () => "shared", work: { steps: 4, stepMs: 5 * SECOND } });
    await w.play(MINUTE);
    const runs = [A.say(), A.say(), A.say()];
    await w.play(12 * SECOND);
    void A.helmd!.continuity.sleeping();
    await w.play(SECOND);
    A.sleep();
    await w.play(2 * MINUTE);
    openLid(w, A, true);
    await w.play(MINUTE);
    for (const runId of runs) {
      expect(at(B, runId)).toMatch(/^[BC]3 completed$/);
      expect([at(A, runId), at(C, runId)]).toEqual([at(B, runId), at(B, runId)]);
    }
    expect(w.trail.filter((line) => line.includes("A starts"))).toHaveLength(3);
  });

  test("a turn that waits only because its harness process does stops its own commands, too", async () => {
    const { w, A, B } = stage({ harness: () => "shared", work: ENDLESS });
    const [one, two] = [await begin(w, A), A.say()];
    await w.play(5 * SECOND);
    const [cli, other] = [new Process(A, "tool", two), new Process(A, "tool")];
    // Somebody claims the first one alone.
    const inside = A.helmd!.continuity as unknown as { claimed: object[]; onClaimed(runId: string): void };
    inside.claimed = [{ runId: one, epoch: 3, podId: B.id }];
    inside.onClaimed(one);
    expect([held(A), cli.frozen, other.frozen]).toEqual([2, true, false]);
    await w.play(20 * SECOND);
    expect([held(A), cli.frozen]).toEqual([0, false]);
  });

  test("a turn that ended right before the lid closed is not done again, although the ops that say so came too late", async () => {
    const { w, A, B } = stage({ work: { steps: 3, stepMs: 5 * SECOND } });
    await w.play(MINUTE);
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
    for (const place of places) for (const slow of [1, 2]) {
      const { w, A, B, C } = stage(place);
      const runId = await begin(w, A);
      w.delay = (from, _to, what) => (what === "claim" ? (from === w.pods[slow]!.id ? 900 : 300) : 0);
      firstInLine(B, C);
      void A.helmd!.continuity.sleeping();
      await w.play(SECOND);
      A.sleep();
      await w.play(40 * SECOND);
      expect(at(B, runId)).toMatch(/^[BC]3 running$/);
      expect([at(C, runId), w.workers(runId).length]).toEqual([at(B, runId), 1]);
      openLid(w, A, true);
      await w.play(6 * MINUTE);
      expect(at(A, runId)).toMatch(/^[BC]3 completed$/);
    }
  });

  test("a message sent from elsewhere to a computer that is just gone is answered by another one", async () => {
    for (const place of places) {
      const { w, A, B } = stage(place);
      const runId = await begin(w, A);
      A.sleep();
      const next = B.say(runId);
      expect(at(B, next)).toBe("A1 queued");
      await w.play(2 * MINUTE);
      expect([at(B, runId), at(B, next)].map((s) => s.slice(1))).toEqual(["3 running", expect.stringMatching(/^3 (queued|running)$/)]);
      await w.play(10 * MINUTE);
      expect([at(B, runId), at(B, next)].map((s) => s.slice(1))).toEqual(["3 completed", "3 completed"]);
    }
  });

  test("many messages that wait for more than a day cost the other computer nothing, and move with the turn before them", async () => {
    for (const kept of [true, false]) {
      // B may not work on the chat: it is kept on A, or B cannot run the agent.
      const { w, A, B } = stage({ pods: 2, work: ENDLESS, able: (i) => kept || i === 0 });
      const thread = A.core.createThread({ title: "Chat", ...(kept && { pinnedPodId: A.id }) });
      await w.play(MINUTE);
      A.sleep();
      const say = () => B.core.sendToThread(thread.id, { authorType: "system", authorId: "watcher", content: "A comment", delivery: "followup", targetPodId: A.id }).runId!;
      const waiting = Array.from({ length: 12 }, say);
      await w.play(MINUTE);
      B.sleep();
      await w.play(25 * 60 * MINUTE);
      B.wake();
      await w.play(MINUTE);
      let reads = 0;
      const list = B.core.listActiveRuns.bind(B.core);
      B.core.listActiveRuns = () => { reads++; return list(); };
      const cost = (fn: () => unknown) => { reads = 0; fn(); return reads; };
      const { continuity } = B.helmd!;
      const last = B.core.runs.get(waiting.at(-1)!)!;
      expect(cost(() => continuity.runBefore(last))).toBe(1);
      expect(cost(() => continuity.inChat(thread.id))).toBe(1);
      expect(cost(() => (continuity as unknown as { busy: (now: number) => boolean }).busy(continuity.now + MINUTE))).toBe(1);
      expect(cost(() => B.core.sendToThread(thread.id, { authorType: "owner", authorId: "owner", content: "Go" }))).toBeLessThan(10);
      // Nobody wants the old ones any more, unless one before them goes on.
      expect(continuity.inChat(thread.id).map((r) => r.id as string).filter((id) => (waiting as string[]).includes(id))).toEqual([]);
      B.core.listActiveRuns = list;
    }

    const { w, A, B } = stage({ pods: 2, work: ENDLESS });
    const runId = await begin(w, A);
    A.sleep();
    const next = Array.from({ length: 12 }, () => B.say(runId));
    expect(next.map((id) => at(B, id))).toEqual(Array(12).fill("A1 queued"));
    B.sleep();
    await w.play(25 * 60 * MINUTE);
    B.wake();
    await w.play(5 * MINUTE);
    expect([runId, ...next].map((id) => at(B, id).slice(0, 1))).toEqual(Array(13).fill("B"));
  }, 30_000);

  test("a turn that was sent to a computer and given away meanwhile is not started there, whoever brings the message", async () => {
    // B writes to the chat of A, which hears this from B directly, and only later from the Hub that C has the turn.
    const { w, A, B, C } = stage({ linked: (a, b) => a + b === 1 });
    const runId = await begin(w, A);
    A.sleep();
    firstInLine(C);
    (B.helmd!.continuity as unknown as { rank: () => number }).rank = () => 9;
    const next = B.say(runId);
    await w.play(5 * SECOND);
    w.cut(B.id, "hub");
    await w.play(2 * MINUTE);
    expect(at(C, next)).toMatch(/^C3 /);
    w.cut("hub", A.id, true);
    openLid(w, A, false);
    await w.play(MINUTE);
    expect([held(A) > 0, w.trail.some((line) => line.includes(`A starts ${next.slice(-4)}`))]).toEqual([true, false]);
    w.heal();
    await w.play(8 * MINUTE);
    expect(w.pods.map((p) => at(p, next))).toEqual(Array(3).fill("C3 completed"));
  });

  test("a message that arrives right after its turn was given away is not started for a moment either", async () => {
    // A is away. C is cut off from the Hub, and writes to A. B hears of it from C, and the Hub gives it to B.
    const { w, A, B, C } = stage({ linked: (a, b) => a + b === 3 });
    await w.play(MINUTE);
    void A.helmd!.continuity.sleeping();
    await w.play(SECOND);
    A.sleep();
    w.cut(C.id, "hub");
    A.core.setRunPlacement({ order: [A.id] });
    const next = C.core.startRun({ agentId: C.core.getDefaultRoleId()!, threadId: C.core.createThread({ title: "Chat" }).id, targetPodId: A.id }).id;
    // Nothing of B comes through after the yes, so A can know only from the Hub.
    let claimed = false;
    w.delay = (from, _to, what) => (from === B.id && (claimed ||= what === "claim") && what !== "claim" ? 20 * SECOND : from === A.id && what === "ops" ? 2 * SECOND : 0);
    await w.play(20 * SECOND, () => !!B.core.runs.get(next));
    w.cut(B.id, C.id);
    await w.play(20 * SECOND, () => !!B.core.runs.get(next) && at(B, next).startsWith("B3"));
    openLid(w, A, true);
    // B brought the Hub the message, but not yet that it has the turn. The Hub's next answers do not come through.
    await w.play(20 * SECOND, () => !!A.core.runs.get(next));
    w.cut("hub", A.id, true);
    expect(at(A, next)).toBe("A1 queued");
    await w.play(3 * SECOND);
    expect(w.trail.some((line) => line.includes(`A starts ${next.slice(-4)}`))).toBe(false);
    w.delay = () => 0;
    w.heal();
    await w.play(8 * MINUTE);
    expect(w.pods.map((p) => at(p, next))).toEqual(Array(3).fill("B3 completed"));
  });

  test("a turn that its computer sent on without being heard stays with the one that the Hub gave it to", async () => {
    const { w, A, B, C } = stage();
    const runId = await begin(w, A);
    w.cut(A.id, "hub");
    await w.play(SECOND);
    A.core.moveRun(runId, { podId: B.id, epoch: 2 });
    firstInLine(C);
    (B.helmd!.continuity as unknown as { rank: () => number }).rank = () => 9;
    await w.play(8 * MINUTE);
    expect(at(B, runId)).toBe("C3 completed");
    w.heal();
    await w.play(5 * MINUTE);
    expect(w.pods.map((p) => at(p, runId))).toEqual(Array(3).fill("C3 completed"));
    expect(w.trail.some((line) => line.includes("B starts"))).toBe(false);
  });

  test("a claimer that vanishes before it begins keeps nobody from going on", async () => {
    const { w, A, B, C } = stage();
    const runId = await begin(w, A);
    firstInLine(B);
    // Its claim arrives, and then nothing more of it does.
    const ask = w.ask.bind(w);
    w.ask = (from, to, what, body, ms) => ask(from, to, what, body, ms).then((r) => (what === "claim" && from.computer === B ? (B.sleep(), new Promise(() => undefined)) : r));
    void A.helmd!.continuity.sleeping();
    await w.play(SECOND);
    A.sleep();
    await w.play(2 * MINUTE);
    expect(at(C, runId)).toBe("C5 running");
    w.heal();
    await w.play(6 * MINUTE);
    expect(w.pods.map((p) => at(p, runId))).toEqual(Array(3).fill("C5 completed"));
  });

  test("a helmd that is started again asks whose its turns are", async () => {
    const { w, A, B } = stage();
    const runId = await begin(w, A);
    A.crash();
    await w.play(8 * MINUTE, () => isTerminalRunStatus(B.core.runs.get(runId)!.status));
    const done = at(B, runId);
    expect(done).toMatch(/^[BC]3 completed$/);
    w.cut(A.id, "hub");
    A.boot();
    await w.play(6 * SECOND);
    w.cuts.clear();
    expect([at(A, runId), held(A)]).toEqual(["A1 running", 1]);
    await w.play(MINUTE);
    expect([at(A, runId), at(B, runId), held(A)]).toEqual([done, done, 0]);
  });

  test("when the Hub does not answer after waking, \"go on here\" continues every turn of that process, and no process stays stopped", async () => {
    const { w, A, own } = stage({ harness: () => "shared", work: ENDLESS });
    const [one, two] = [await begin(w, A), A.say()];
    await w.play(5 * SECOND);
    A.sleep();
    w.hub.asleep = true;
    await w.play(30 * SECOND);
    A.wake();
    await w.play(20 * SECOND);
    expect([held(A), works(w, one), works(w, two)]).toEqual([2, "", ""]);
    // A new turn would be handed to the stopped process: it waits as well, and says so.
    const three = A.say();
    await w.play(3 * SECOND);
    expect(held(A)).toBe(3);
    for (const id of [one, two, three]) own.add(id);
    expect(A.helmd!.continuity.continueHere(one)).toBe(true);
    await w.play(10 * SECOND);
    expect([held(A), ...[one, two, three].map((id) => w.workers(id).length)]).toEqual([0, 1, 1, 1]);
    await w.play(2 * MINUTE);
    expect(held(A)).toBe(0);
    w.hub.asleep = false;
    await w.play(MINUTE);
    expect([held(A), ...[one, two, three].map((id) => at(A, id))]).toEqual([0, "A1 running", "A1 running", "A1 running"]);
  });

  test("six ordinary handovers that each finish a step do not fail the turn", async () => {
    const { w, A, B } = stage({ pods: 2, work: { steps: 20, stepMs: 3 * SECOND } });
    const runId = await begin(w, A);
    let [cur, other] = [A, B];
    for (let i = 0; i < 6; i++) {
      void cur.helmd!.continuity.sleeping();
      await w.play(SECOND);
      cur.sleep();
      await w.play(15 * SECOND, () => other.core.runs.get(runId)?.podId === other.id && other.core.runs.get(runId)?.status === "running");
      expect(other.core.runs.get(runId)!.podId).toBe(other.id);
      // Let at least one step finish on `other` and reach the Hub before handing back.
      await w.play(8 * SECOND);
      openLid(w, cur, true);
      await w.play(5 * SECOND);
      [cur, other] = [other, cur];
    }
    await w.play(3 * MINUTE);
    expect(cur.core.runs.get(runId)).toMatchObject({ status: "completed", epoch: 13 });
  });

  test("a turn that nobody goes on with does not hold up a queued message behind it", async () => {
    const { w, A, B } = stage({ pods: 2, work: ENDLESS });
    const runId = await begin(w, A);
    // Drop the checkpoint from Hub and B so A's running turn is left to A (nobody else can take it).
    inside(B).theirs.delete(runId);
    w.hub.store.raw.query("DELETE FROM hub_runs").run();
    w.hub.restart();
    A.sleep();
    // Send a queued follow-up targeted to A while A is asleep.
    const threadId = B.core.runs.get(runId)!.threadId;
    const next = B.core.sendToThread(threadId, { authorType: "owner", authorId: "owner", content: "Follow up", delivery: "followup", targetPodId: A.id }).runId!;
    expect(at(B, next)).toBe("A1 queued");
    await w.play(2 * MINUTE);
    // Even though `runId` stays on A (no checkpoint), `next` moves to B instead of being held up behind it.
    expect([at(B, runId), at(B, next)]).toEqual(["A1 running", "B3 running"]);
  });

  test("a waking computer fetches the newest checkpoint before claiming a turn it saw earlier", async () => {
    const { w, A, B } = stage({ pods: 2, work: { steps: 12, stepMs: 4 * SECOND } });
    await w.play(MINUTE);
    const runId = A.say();
    // B sees step 1 of A's turn, then falls asleep.
    await w.play(12 * SECOND, () => (inside(B).theirs.get(runId)?.steps.length ?? 0) >= 1);
    const beforeSleep = inside(B).theirs.get(runId)!.steps.length;
    B.sleep();
    // While B sleeps, A finishes several more steps, sends them to the Hub, says goodbye and sleeps.
    await w.play(26 * SECOND);
    const stepsOnA = A.helmd!.continuity["records"].get(runId)!.snapshot().steps.filter((s) => s.kind === "tool" && s.call.status === "succeeded").length;
    expect(stepsOnA).toBeGreaterThan(beforeSleep);
    void A.helmd!.continuity.sleeping();
    await w.play(SECOND);
    A.sleep();
    // B wakes up (bare beat first) and takes over immediately: it must bring all finished steps from the Hub.
    openLid(w, B, true);
    await w.play(10 * SECOND, () => B.core.runs.get(runId)?.podId === B.id);
    expect(B.core.runs.get(runId)?.podId).toBe(B.id);
    const recorded = B.core.threads.transcript(B.core.runs.get(runId)!.threadId).flatMap((m) => m.toolCalls).filter((c) => c.status === "succeeded");
    expect(recorded.length).toBeGreaterThanOrEqual(stepsOnA);
  });

  test("\"go on here\" after a short sleep while the Hub is down is not undone when the old permit expires", async () => {
    const { w, A, own } = stage({ pods: 2, work: ENDLESS });
    const runId = await begin(w, A);
    // Hub goes down, A sleeps briefly (< OWNER_STOPS_MS = 30 s) and wakes up.
    w.hub.asleep = true;
    await w.play(SECOND);
    A.sleep();
    await w.play(15 * SECOND);
    A.wake();
    await w.play(5 * SECOND);
    expect(held(A)).toBe(1);
    own.add(runId);
    expect(A.helmd!.continuity.continueHere(runId)).toBe(true);
    // Well past the 30 s window from the pre-sleep answer: the turn must stay running without being re-held.
    for (let i = 0; i < 6; i++) {
      await w.play(20 * SECOND);
      expect([held(A), works(w, runId)]).toEqual([0, "A"]);
    }
  });

  test("a waking computer that only sent a bare beat waits for checkpoints before letting a newer message jump ahead", async () => {
    const { w, A, B } = stage({ pods: 2, work: ENDLESS });
    const run1 = await begin(w, A);
    // Let A complete a full beat before sleeping so `HubLink.told` is already true.
    await w.play(3 * SECOND);
    // A sleeps with goodbye; B takes over run1, works on it, and sleeps with goodbye too.
    void A.helmd!.continuity.sleeping();
    await w.play(SECOND);
    A.sleep();
    await w.play(5 * SECOND);
    expect(at(B, run1)).toBe("B3 running");
    void B.helmd!.continuity.sleeping();
    await w.play(SECOND);
    B.sleep();
    // A wakes with typical WAN latency (100 ms each way): nudge fires while the bare beat is in flight,
    // so after settle's bare beat + sync, A knows B is leaving and run1 moved to B3, with no checkpoints yet.
    w.delay = () => 100;
    A.wake();
    A.helmd!.continuity.woke();
    const run2 = A.say(run1);
    await w.play(1500, () => at(A, run1) === "B3 running" && !A.helmd!.continuity.online().includes(B.id));
    expect(at(A, run1)).toBe("B3 running");
    expect(A.helmd!.continuity.online()).not.toContain(B.id);
    expect(inside(A).theirs.get(run1)).toBeUndefined();
    expect<string | undefined>(A.helmd!.continuity.runBefore(A.core.runs.get(run2)!)?.id).toBe(run1);
    // Once A's full beat fetches checkpoints, A takes over run1.
    await w.play(5 * SECOND);
    expect(at(A, run1)).toBe("A5 running");
  });

  test("\"Run it here instead\" takes over a turn waiting for an offline computer, and when that computer comes back it stops its own turn", async () => {
    const { w, A, B } = stage({ pods: 2, work: { steps: 10, stepMs: 4 * SECOND } });
    await w.play(MINUTE);
    // Pin the chat to A so B does NOT take it over automatically while A sleeps.
    const thread = A.core.createThread({ title: "Pinned", pinnedPodId: A.id });
    const runId = A.core.sendToThread(thread.id, { authorType: "owner", authorId: "owner", content: "Do work" }).runId!;
    await w.play(10 * SECOND);
    expect(at(B, runId)).toBe("A1 running");
    // A sleeps without a word; after POD_SILENT_MS B sees A offline, and the turn still waits for A.
    A.sleep();
    await w.play(60 * SECOND);
    expect(at(B, runId)).toBe("A1 running");
    expect(B.helmd!.continuity.online()).not.toContain(A.id);
    // Owner clicks "Run it here instead" on B.
    const moved = B.helmd!.continuity.continueHereAsync(runId);
    await w.play(5 * SECOND);
    expect(await moved).toBe(true);
    expect(at(B, runId)).toBe("B3 running");
    expect(works(w, runId)).toBe("B");
    // A wakes up mid-turn: A MUST drop its own epoch 1 turn and never work alongside B.
    openLid(w, A, true);
    await w.play(10 * SECOND);
    expect(works(w, runId)).toBe("B");
    expect(at(A, runId)).toBe("B3 running");
    await w.play(2 * MINUTE, () => [A, B].every((p) => isTerminalRunStatus(p.core.runs.get(runId)!.status)));
    expect([at(A, runId), at(B, runId)]).toEqual(["B3 completed", "B3 completed"]);
  });

  test("\"Run it here instead\" racing with the offline computer waking up never runs two workers at once", async () => {
    const { w, A, B } = stage({ pods: 2, work: ENDLESS });
    await w.play(MINUTE);
    const thread = A.core.createThread({ title: "Pinned race", pinnedPodId: A.id });
    const runId = A.core.sendToThread(thread.id, { authorType: "owner", authorId: "owner", content: "Do work" }).runId!;
    await w.play(10 * SECOND);
    A.sleep();
    await w.play(60 * SECOND);
    expect(B.helmd!.continuity.online()).not.toContain(A.id);
    // Start "Run it here instead" on B AND wake A at the exact same moment with realistic network latency.
    w.delay = () => 120;
    const moved = B.helmd!.continuity.continueHereAsync(runId);
    w.after(10, () => openLid(w, A, true));
    await w.play(15 * SECOND);
    const ok = await moved;
    // Whichever computer won the Hub decision, ONLY ONE works on the turn (checkWork also enforces this at every tick).
    expect(w.workers(runId)).toHaveLength(1);
    if (ok) expect([at(A, runId), at(B, runId)]).toEqual(["B3 running", "B3 running"]);
    else expect([at(A, runId), at(B, runId)]).toEqual(["A1 running", "A1 running"]);
  });

  test("\"Run it here instead\" while the Hub is down moves the turn at epoch + 1, and when the Hub and offline computer return the old computer stops", async () => {
    const { w, A, B, own } = stage({ pods: 2, work: ENDLESS });
    await w.play(MINUTE);
    const thread = A.core.createThread({ title: "Pinned Hub down", pinnedPodId: A.id });
    const runId = A.core.sendToThread(thread.id, { authorType: "owner", authorId: "owner", content: "Do work" }).runId!;
    await w.play(10 * SECOND);
    A.sleep();
    await w.play(60 * SECOND);
    // Hub goes down, then owner clicks "Run it here instead" on B (Rule 5 override).
    w.hub.asleep = true;
    await w.play(10 * SECOND);
    own.add(runId);
    const moved = B.helmd!.continuity.continueHereAsync(runId);
    await w.play(30 * SECOND);
    expect(await moved).toBe(true);
    expect(at(B, runId)).toBe("B2 running");
    // Hub and A come back: A learns B2 from the Hub and stops its own epoch 1 turn.
    w.hub.asleep = false;
    await w.play(10 * SECOND);
    openLid(w, A, true);
    await w.play(20 * SECOND);
    expect([at(A, runId), at(B, runId), works(w, runId)]).toEqual(["B2 running", "B2 running", "B"]);
  });
});

describe("a turn that no computer has yet", () => {
  const SHORT = { steps: 4, stepMs: 5 * SECOND };
  const starts = (w: World, runId: string) => w.trail.filter((line) => line.includes(` starts ${runId.slice(-4)} `)).map((line) => /(\w) starts/.exec(line)![1]).join("");
  /** It is time, and every computer that is there says so. */
  const due = (w: World, schedule: Trigger) => {
    const time = w.pods[0]!.core.clock();
    const ids = w.pods.flatMap((p) => (p.asleep || !p.helmd ? [] : p.due(schedule, time) ?? []));
    expect(new Set(ids).size).toBe(1);
    return ids[0]!;
  };
  async function scheduled(options: Partial<WorldOptions> = {}) {
    const s = stage({ work: SHORT, ...options });
    const schedule = s.A.schedule();
    await s.w.play(MINUTE);
    return { ...s, schedule };
  }

  test("all computers are there and say that it is time: the first in the owner's order does it, once", async () => {
    for (const place of places) {
      const { w, B, schedule } = await scheduled(place);
      B.core.setRunPlacement({ order: [B.id] });
      await w.play(5 * SECOND);
      const runId = due(w, schedule);
      expect(at(B, runId)).toBe("-1 queued");
      await w.play(5 * SECOND);
      expect(works(w, runId)).toBe("B");
      await w.play(2 * MINUTE);
      expect([starts(w, runId), ...w.pods.map((p) => at(p, runId))]).toEqual(["B", ...Array(3).fill("B3 completed")]);
    }
  });

  test("without an order a container in the cloud comes first, and a chat's own first computer before all", async () => {
    const { w, A, C, schedule } = await scheduled({ alwaysOn: (i) => i === 2 });
    const first = due(w, schedule);
    await w.play(MINUTE);
    expect(starts(w, first)).toBe("C");
    expect(A.core.listPods().computers.filter((c) => c.alwaysOn).map((c) => c.podId)).toEqual([C.id]);
    A.core.setRunPlacement({ order: [C.id] });
    A.core.setThreadPod(schedule.threadId, A.id, false);
    await w.play(5 * SECOND);
    const second = due(w, schedule);
    await w.play(MINUTE);
    expect(starts(w, second)).toBe("A");
    // That one is away: the next one does it, for it was only the first choice.
    A.sleep();
    await w.play(MINUTE);
    const third = due(w, schedule);
    await w.play(MINUTE);
    expect(starts(w, third)).toBe("C");
  });

  test("a computer that wakes in the same minute starts no second one", async () => {
    const { w, A, B, schedule } = await scheduled({ pods: 2 });
    B.sleep();
    await w.play(2 * MINUTE);
    const time = A.core.clock();
    const runId = A.due(schedule, time)!;
    await w.play(8 * SECOND);
    expect(works(w, runId)).toBe("A");
    openLid(w, B, true);
    B.due(schedule, time);
    await w.play(2 * MINUTE);
    expect([starts(w, runId), at(A, runId), at(B, runId)]).toEqual(["A", "A3 completed", "A3 completed"]);
  });

  test("nobody begins it more than two hours after its time, and the chat does not wait for it", async () => {
    for (const late of [-30 * SECOND, 5 * SECOND]) {
      const { w, A, B, schedule } = await scheduled({ pods: 2 });
      w.hub.asleep = true;
      await w.play(MINUTE);
      const runId = A.due(schedule)!;
      await w.play(SECOND);
      for (const pod of [A, B]) pod.sleep();
      await w.play(2 * 60 * MINUTE + late - SECOND);
      w.hub.asleep = false;
      for (const pod of [A, B]) openLid(w, pod, true);
      const next = A.due(schedule)!;
      await w.play(5 * MINUTE);
      expect([starts(w, runId).length, at(A, next).slice(-9)]).toEqual([late < 0 ? 1 : 0, "completed"]);
      if (late > 0) expect(A.core.runs.require(runId)).toMatchObject({ podId: NOBODY, status: "queued" });
    }
  });

  test("the Hub decides: two that lost it wait although they see each other, and show the turn of the third one later", async () => {
    const { w, A, B, C, schedule } = await scheduled({ linked: (a, b) => a < 2 && b < 2 && a !== b });
    for (const pod of [A, B]) w.cut(pod.id, "hub");
    await w.play(2 * MINUTE);
    const runId = due(w, schedule);
    await w.play(3 * MINUTE);
    expect([starts(w, runId), at(C, runId)]).toEqual(["C", "C3 completed"]);
    expect([A, B].map((p) => p.core.runs.require(runId).podId)).toEqual([NOBODY, NOBODY]);
    w.heal();
    await w.play(2 * MINUTE);
    expect([starts(w, runId), at(A, runId), at(B, runId)]).toEqual(["C", "C3 completed", "C3 completed"]);
  });

  test("while the Hub is silent nobody starts it, and one does afterwards; what somebody asks for now can go on here, like any message", async () => {
    for (const place of places) {
      const { w, A, schedule } = await scheduled(place);
      w.hub.asleep = true;
      await w.play(MINUTE);
      const runId = due(w, schedule);
      const now = A.core.sendToThread(A.core.createThread({ title: "Now" }).id, { authorType: "system", authorId: schedule.id, authorName: "", content: "Do it", triggerId: schedule.id }).runId!;
      await w.play(10 * MINUTE);
      expect([starts(w, runId), A.helmd!.continuity.continueHere(now), A.helmd!.continuity.continueHere(runId)]).toEqual(["", true, false]);
      await w.play(10 * SECOND);
      expect([starts(w, runId), starts(w, now)]).toEqual(["", "A"]);
      w.hub.restart();
      w.hub.asleep = false;
      await w.play(40 * SECOND);
      expect(starts(w, runId)).toBe("");
      await w.play(5 * MINUTE);
      expect([starts(w, runId).length, new Set(w.pods.map((p) => at(p, runId))).size]).toEqual([1, 1]);
    }
  });

  test("the Hub is started again right after it gave the turn away: still one computer does it, also when that one is gone", async () => {
    for (const gone of [false, true]) {
      const { w, A, schedule } = await scheduled();
      const ask = w.ask.bind(w);
      let claimer: Computer | undefined;
      w.ask = (from, to, what, body, ms) => {
        if (what === "claim" && !claimer) {
          claimer = from.computer;
          // The answer is under way, and nothing else of the one that gets the turn arrives any more.
          if (gone) w.after(500, () => { claimer!.sleep(); });
          w.after(600, () => w.hub.restart());
        }
        return ask(from, to, what, body, ms);
      };
      const runId = due(w, schedule);
      await w.play(6 * MINUTE);
      const other = w.pods.find((p) => p !== claimer)!;
      const did = gone ? w.pods.find((p) => p.id === other.core.runs.require(runId).podId)! : claimer!;
      if (gone) expect(did).not.toBe(claimer);
      expect(starts(w, runId).replace(claimer!.name, "")).toBe(gone ? did.name : "");
      w.heal();
      await w.play(3 * MINUTE);
      expect(at(A, runId)).toBe(`${did.name}${gone ? 5 : 3} completed`);
      expect(new Set(w.pods.map((p) => at(p, runId))).size).toBe(1);
    }
  });

  test("one that gets the turn and dies before it begins: the next one does it, once", async () => {
    for (const heard of [false, true]) {
      const { w, A, B, schedule } = await scheduled({ pods: 2 });
      B.core.setRunPlacement({ order: [A.id] });
      A.helmd!.runtime.run = () => undefined; // it takes too long to begin
      await w.play(5 * SECOND);
      const runId = due(w, schedule);
      // Killed as soon as it has the turn, or when the Hub has heard so as well.
      await w.play(MINUTE, () => (heard ? at(B, runId) : at(A, runId)) === "A3 queued");
      expect(at(A, runId)).toBe("A3 queued");
      A.crash();
      await w.play(3 * MINUTE);
      expect([starts(w, runId), at(B, runId)]).toEqual(["B", "B5 completed"]);
      A.boot();
      await w.play(2 * MINUTE);
      expect([starts(w, runId), at(A, runId)]).toEqual(["B", "B5 completed"]);
    }
  });

  test("one that began, went on elsewhere and lost that computer, too, before it began there: the next one goes on with it, and with what came after it", async () => {
    let able = true;
    const write: Record<string, (w: World, schedule: Trigger) => string | Promise<string>> = {
      "a time": due,
      "an event": ({ pods: [A] }, { threadId }) => A!.event(A!.core.saveTrigger({ when: { kind: "event", topic: "test.*", about: [] }, say: "Look at it", threadId }), "it")!,
      "a message from the phone that waited for more than a day": async (w, { threadId }) => {
        able = false;
        const runId = w.pods[0]!.sayFromPhone(threadId);
        await w.play(MINUTE);
        for (const pod of w.pods) pod.sleep();
        await w.play(25 * 60 * MINUTE);
        able = true;
        openLid(w, w.pods[0]!, true);
        return runId;
      },
    };
    for (const [what, writeTurn] of Object.entries(write)) {
      const { w, A, B, C, schedule } = await scheduled({ work: LONG, able: () => able });
      A.core.setRunPlacement({ order: [A.id, B.id, C.id] });
      await w.play(5 * SECOND);
      const runId = await writeTurn(w, schedule);
      await w.play(3 * MINUTE, () => at(A, runId) === "A3 running");
      for (const pod of [B, C]) if (pod.asleep) openLid(w, pod, true);
      await w.play(20 * SECOND);
      expect([what, at(C, runId)]).toEqual([what, "A3 running"]);
      B.helmd!.runtime.run = () => undefined; // it still fetches files
      void A.helmd!.continuity.sleeping();
      await w.play(SECOND);
      A.sleep();
      await w.play(3 * MINUTE, () => at(C, runId) === "B5 queued");
      expect([what, at(C, runId)]).toEqual([what, "B5 queued"]);
      B.crash();
      const next = due(w, schedule);
      await w.play(15 * MINUTE);
      expect([what, at(C, runId), at(C, next), starts(w, runId), starts(w, next)]).toEqual([what, "C7 completed", "C3 completed", "AC", "C"]);
    }
  });

  test("an older one and the turn of a laptop that is closed do not wait for each other", async () => {
    const { w, A, B, schedule } = await scheduled({ pods: 2, work: LONG });
    w.hub.restart(); // nobody can take anything for 45 s
    const older = due(w, schedule);
    await w.play(10 * SECOND);
    const newer = A.core.sendToThread(schedule.threadId, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "Go" }).runId!;
    await w.play(20 * SECOND);
    expect([at(B, older), at(B, newer)]).toEqual(["-1 queued", "A1 running"]);
    A.sleep();
    await w.play(10 * MINUTE);
    expect([at(B, older), at(B, newer)]).toEqual(["B3 completed", "B3 completed"]);
  });

  test("it goes to the computer that works on its chat", async () => {
    const { w, A, B, schedule } = await scheduled({ work: LONG });
    const before = A.core.sendToThread(schedule.threadId, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "Go" }).runId!;
    await w.play(20 * SECOND);
    B.core.setRunPlacement({ order: [B.id] });
    const runId = due(w, schedule);
    await w.play(MINUTE);
    expect([at(B, before), at(B, runId)]).toEqual(["A1 running", "A3 running"]);
  });

  test("a message from the phone goes to a computer that can answer, or waits for one without expiring", async () => {
    const { w, A, B, C } = stage({ work: SHORT, able: (i) => i !== 2 });
    await w.play(MINUTE);
    // The phone is connected to C.
    C.core.setRunPlacement({ order: ["here"], off: [C.id] });
    const chat = C.core.createThread({ title: "Chat" }).id;
    await w.play(5 * SECOND);
    const first = C.sayFromPhone(chat);
    await w.play(MINUTE);
    expect(at(C, first)).toMatch(/^[AB]1 completed$/);
    for (const pod of [A, B]) pod.sleep();
    await w.play(2 * MINUTE);
    const [second, third] = [C.sayFromPhone(chat), C.sayFromPhone(C.core.createThread({ title: "Another" }).id)];
    expect([second, third].map((id) => C.core.runs.require(id).podId)).toEqual([NOBODY, NOBODY]);
    await w.play(MINUTE);
    C.sleep();
    await w.play(60 * 60 * MINUTE);
    for (const pod of w.pods) openLid(w, pod, true);
    await w.play(5 * MINUTE);
    for (const id of [second, third]) expect([at(C, id), starts(w, id).length]).toEqual([expect.stringMatching(/^[AB]3 completed$/), 1]);
  });

  test("three days of turns wait, and a laptop that takes them closes again after the first: the other computer does the rest", async () => {
    const { w, A, B, C } = stage({ work: LONG, able: (i) => i !== 2 });
    const watch = C.core.saveTrigger({ when: { kind: "event", topic: "test.*", about: [] }, say: "Look at it", threadId: C.core.createThread({ title: "Watch" }).id });
    await w.play(MINUTE);
    for (const pod of [A, B]) pod.sleep();
    const chat = C.core.createThread({ title: "Phone" }).id;
    await w.play(2 * MINUTE);
    const ids: string[] = [];
    for (let day = 0; day < 3; day++) {
      ids.push(C.event(watch, `event ${day}`)!, C.sayFromPhone(chat));
      await w.play(MINUTE);
      C.sleep();
      await w.play(24 * 60 * MINUTE);
      openLid(w, C, true);
    }
    openLid(w, A, true);
    await w.play(10 * MINUTE, () => ids.every((id) => C.core.runs.require(id).podId === A.id || isTerminalRunStatus(C.core.runs.require(id).status)));
    expect(ids.filter((id) => at(C, id) === "A3 queued" || at(C, id) === "A3 running").length).toBeGreaterThan(1);
    void A.helmd!.continuity.sleeping();
    await w.play(SECOND);
    A.sleep();
    openLid(w, B, true);
    await w.play(20 * MINUTE);
    const left = ids.filter((id) => !/^(A3|B5) (completed|cancelled)$/.test(at(C, id))).map((id) => at(C, id));
    expect(left).toEqual([]);
    // Each message of the schedule is in one turn that went through.
    const messages = ids.flatMap((id) => { const run = C.core.runs.require(id); return run.status === "completed" ? run.waiting! : []; });
    expect([messages.length, new Set(messages).size]).toEqual([6, 6]);
  });

  test("one computer of those that are there leads, and the next one when it is gone", async () => {
    const { w, A } = stage();
    const order = [...w.pods].sort((a, b) => (a.id < b.id ? -1 : 1));
    await w.play(MINUTE);
    const leads = (among?: "hub") => w.pods.filter((p) => !p.asleep && p.helmd!.continuity.leads(among)).map((p) => p.name);
    expect([leads(), leads("hub")]).toEqual([[order[0]!.name], [order[0]!.name]]);
    order[0]!.sleep();
    await w.play(2 * MINUTE);
    expect([leads(), leads("hub")]).toEqual([[order[1]!.name], [order[1]!.name]]);
    w.hub.asleep = true;
    await w.play(MINUTE);
    expect(leads("hub")).toEqual([]);
    expect(await Promise.race([A.asleep ? "wait" : A.helmd!.continuity.decides(), w.play(MINUTE)])).toBe("wait");
  });

  test("a turn kept on a computer that left the Hub does not hold up later turns of NOBODY in that chat", async () => {
    const { w, A, B, schedule } = await scheduled({ linked: nobody, work: SHORT });
    A.core.setRunPlacement({ order: [A.id] });
    await w.play(5 * SECOND);
    const first = due(w, schedule);
    await w.play(20 * SECOND, () => at(B, first) === "A3 running");
    expect([works(w, first), at(B, first)]).toEqual(["A", "A3 running"]);
    // A leaves the Hub while working on `first`, so B and C keep seeing `first` as running on A and mark it `kept`.
    A.usesHub = false;
    await w.play(2 * MINUTE);
    expect(inside(B).kept.has(first)).toBe(true);
    // A later due time arrives held by NOBODY in the same chat: B or C must claim and finish it instead of waiting behind `first`.
    const next = B.due(schedule, B.core.clock())!;
    await w.play(2 * MINUTE);
    expect(B.core.runs.require(next).status).toBe("completed");
    expect(["B", "C"]).toContain(starts(w, next));
  });
});

describe("who waits for nobody", () => {
  const restartedDuring = async (w: World, pod: Computer) => { await pod.restart(); await w.play(5 * SECOND); };

  test("a single computer works on while the Hub is down, asleep in between or not", async () => {
    const { w, A } = stage({ pods: 1, work: ENDLESS });
    const runId = await begin(w, A);
    w.hub.asleep = true;
    await w.play(5 * MINUTE);
    expect([held(A), works(w, runId)]).toEqual([0, "A"]);
    A.sleep();
    await w.play(MINUTE);
    A.wake();
    await w.play(SECOND);
    expect([held(A), works(w, runId)]).toEqual([0, "A"]);
    await restartedDuring(w, A);
    expect([at(A, runId), held(A), works(w, runId)]).toEqual(["A2 running", 0, "A"]);
  });

  test("a Hub that just restarted does not bind a lonely computer", async () => {
    const { w, A } = stage({ pods: 1, work: ENDLESS });
    const runId = await begin(w, A);
    w.hub.restart();
    await w.play(20 * SECOND);
    w.hub.asleep = true;
    await w.play(2 * MINUTE);
    expect([held(A), works(w, runId)]).toEqual([0, "A"]);
  });

  test("a second computer gets no turn of one that works on without the Hub, also not from a Hub that was started again; once that one is back it can", async () => {
    const { w, A, B } = stage({ pods: 2, work: ENDLESS });
    // The Hub never heard of it.
    B.sleep();
    await w.play(2 * MINUTE);
    const runId = A.say();
    await w.play(MINUTE);
    w.cut(A.id, "hub");
    await w.play(MINUTE);
    expect([held(A), works(w, runId)]).toEqual([0, "A"]);
    // It learns of the turn from the Hub's log.
    B.wake();
    await w.play(2 * MINUTE);
    w.hub.restart();
    await w.play(3 * MINUTE);
    expect([at(B, runId), works(w, runId)]).toEqual(["A1 running", "A"]);
    w.cuts.clear();
    await w.play(30 * SECOND);
    A.sleep();
    await w.play(2 * MINUTE);
    expect(at(B, runId)).toBe("B3 running");
  });

  test("a single computer that says goodbye stops all the same, for another one may come any moment", async () => {
    const { w, A } = stage({ pods: 1, work: ENDLESS });
    const runId = await begin(w, A);
    void A.helmd!.continuity.sleeping();
    await w.play(SECOND);
    expect(works(w, runId)).toBe("");
    A.helmd!.continuity.woke();
    await w.play(SECOND);
    expect([held(A), works(w, runId)]).toEqual([0, "A"]);
  });

  test("a turn is there for whoever is opened next, however long everything was asleep, and whatever became of the Hub", async () => {
    for (const before of ["new", "asleep"]) for (const after of ["nothing", "restart", "long"]) {
      // B was never here before, or the Hub was started again since it was.
      const { w, A, B } = stage({ pods: 2, work: ENDLESS });
      if (before === "asleep") await w.play(MINUTE);
      B.sleep();
      w.hub.restart();
      const runId = await begin(w, A);
      const next = A.say(runId);
      await w.play(SECOND);
      void A.helmd!.continuity.sleeping();
      await w.play(SECOND);
      A.sleep();
      if (after === "long") await w.play(26 * 60 * MINUTE);
      if (after !== "nothing") w.hub.restart();
      await w.play(30 * SECOND);
      B.wake();
      await w.play(2 * MINUTE);
      const steps = B.core.threads.transcript(B.core.runs.get(runId)!.threadId).flatMap((m) => m.toolCalls);
      expect([before, after, at(B, runId), at(B, next), steps.length > 2]).toEqual([before, after, "B3 running", expect.stringMatching(/^B3 /), true]);
      openLid(w, A, true);
      await w.play(MINUTE);
      expect([at(A, runId), works(w, runId), held(A)]).toEqual(["B3 running", "B", 0]);
    }
  });

  test("a computer that closed its lid without a turn needs no Hub afterwards, when it is the only one", async () => {
    const { w, A } = stage({ pods: 1, work: ENDLESS });
    await w.play(MINUTE);
    void A.helmd!.continuity.sleeping();
    await w.play(SECOND);
    A.sleep();
    w.hub.asleep = true;
    await w.play(MINUTE);
    openLid(w, A, true);
    await w.play(SECOND);
    const runId = A.say();
    await w.play(10 * SECOND);
    expect([held(A), works(w, runId)]).toEqual([0, "A"]);
  });

  test("a single computer that closed its lid during a turn goes on once the Hub has said that nobody took it", async () => {
    const { w, A } = stage({ pods: 1, work: ENDLESS });
    const runId = await begin(w, A);
    void A.helmd!.continuity.sleeping();
    await w.play(SECOND);
    A.sleep();
    w.hub.asleep = true;
    await w.play(MINUTE);
    openLid(w, A, true);
    await w.play(MINUTE);
    expect([held(A), works(w, runId)]).toEqual([1, ""]);
    w.hub.asleep = false;
    await w.play(20 * SECOND);
    w.hub.asleep = true;
    await w.play(2 * MINUTE);
    expect([held(A), works(w, runId)]).toEqual([0, "A"]);
  });

  test("a computer that was put on the Hub right before it sleeps says goodbye only with everything stopped", async () => {
    const { w, A, B } = stage({ work: ENDLESS });
    A.usesHub = false;
    const runId = await begin(w, A);
    A.usesHub = true;
    void A.helmd!.continuity.sleeping();
    await w.play(3 * SECOND);
    expect([works(w, runId), A.helmd!.continuity.holds(runId)]).toEqual(["", true]);
    A.sleep();
    await w.play(MINUTE);
    expect(at(B, runId)).toMatch(/^[BC]3 running$/);
    openLid(w, A, true);
    await w.play(MINUTE);
    expect(at(A, runId)).toBe(at(B, runId));
  });

  test("a computer whose turn was given away does not count itself alone because the Hub has forgotten the other one", async () => {
    const { w, A, B } = stage({ pods: 2, work: ENDLESS });
    const runId = await begin(w, A);
    // B hears the yes, and nothing of B comes through after that.
    let claimed = false;
    w.delay = (from, _to, what) => (from === B.id && (claimed ||= what === "claim") && what !== "claim" ? 20 * SECOND : 0);
    void A.helmd!.continuity.sleeping();
    await w.play(SECOND);
    A.sleep();
    await w.play(20 * SECOND, () => at(B, runId).startsWith("B3"));
    B.sleep();
    w.hub.restart();
    await w.play(2 * MINUTE);
    w.delay = (_from, _to, what) => (what === "claim" ? 2 * SECOND : 0);
    openLid(w, A, true);
    await w.play(2 * SECOND);
    expect([works(w, runId), held(A)]).toEqual(["", 1]);
    await w.play(12 * SECOND);
    expect(at(A, runId)).toBe("A5 running");
  });

  test("a Hub that never answered holds nobody up", async () => {
    const { w, A } = stage({ work: ENDLESS });
    w.hub.asleep = true;
    const runId = await begin(w, A);
    await w.play(5 * MINUTE);
    expect([held(A), works(w, runId)]).toEqual([0, "A"]);
  });

  test("a computer that is taken off the Hub keeps its turns, and they run on", async () => {
    for (const place of places) {
      const { w, A, B } = stage({ ...place, work: ENDLESS });
      const runId = await begin(w, A);
      A.usesHub = false;
      await w.play(3 * MINUTE);
      expect([held(A), at(B, runId), works(w, runId)]).toEqual([0, "A1 running", "A"]);
      // A new message to that chat does not wait for a computer that nobody hears.
      if (place.linked === pair) continue;
      const next = B.say(runId);
      await w.play(MINUTE);
      expect(at(B, next)).toMatch(/^[ABC]\d running$/);
    }
  });

  test("one that was taken off a Hub which did not hear it keeps its later turns, for those bring the Hub this news", async () => {
    const { w, A, B } = stage({ linked: pair, work: ENDLESS });
    await w.play(MINUTE);
    w.cut(A.id, "hub");
    A.usesHub = false;
    await w.play(MINUTE);
    const runId = A.say();
    // All that B ever hears of it is that it waits for A, which would be reason enough.
    await w.play(5 * SECOND, () => !!B.core.runs.get(runId));
    expect(at(B, runId)).toBe("A1 queued");
    w.cut(A.id, B.id);
    w.cut(A.id, w.pods[2]!.id);
    await w.play(5 * MINUTE);
    expect([at(B, runId), works(w, runId)]).toEqual(["A1 queued", "A"]);
  });

  test("a computer that wakes and is taken off the Hub hears first what went on elsewhere", async () => {
    const { w, A, B } = stage({ work: ENDLESS });
    const runId = await begin(w, A);
    A.sleep();
    await w.play(MINUTE);
    expect(at(B, runId)).toMatch(/^[BC]3 running$/);
    // The Hub knows it only from its log by now.
    w.hub.restart();
    A.usesHub = false;
    openLid(w, A, false);
    await w.play(MINUTE);
    expect([at(A, runId), works(w, runId)]).toEqual([at(B, runId), expect.stringMatching(/^[BC]$/)]);
  });

  test("a computer that is taken off the Hub while somebody claims its turn waits until that is decided", async () => {
    const { w, A, B } = stage({ work: ENDLESS });
    const runId = await begin(w, A);
    firstInLine(B);
    let claimed = false;
    w.delay = (from, _to, what) => (from === B.id && (claimed ||= what === "claim") && what !== "claim" ? 1_500 : 0);
    void A.helmd!.continuity.sleeping();
    await w.play(SECOND);
    A.sleep();
    await w.play(20 * SECOND, () => at(B, runId).startsWith("B3"));
    A.usesHub = false;
    openLid(w, A, true);
    await w.play(MINUTE);
    expect([at(A, runId), works(w, runId)]).toEqual(["B3 running", "B"]);
  });

  test("taken off a Hub that does not answer, a computer waits no longer", async () => {
    const { w, A, own } = stage({ work: ENDLESS });
    const runId = await begin(w, A);
    w.hub.asleep = true;
    await w.play(MINUTE);
    expect(held(A)).toBe(1);
    own.add(runId);
    A.usesHub = false;
    await w.play(30 * SECOND);
    expect([held(A), works(w, runId)]).toEqual([0, "A"]);
  });

  test("a clock that is set back or forward takes no turn away from the computer that works on it", async () => {
    for (const place of places) for (const seconds of [-30, -60, -120, -600, -7_200, 600]) {
      const { w, A, B } = stage(place);
      const runId = await begin(w, A);
      A.clockOff += seconds * SECOND;
      await w.play(3 * SECOND);
      await w.play(2 * MINUTE);
      expect([seconds, at(B, runId), held(A), works(w, runId)]).toEqual([seconds, "A1 running", 0, "A"]);
      // The Hub still knows the time of its last beat.
      await restartedDuring(w, A);
      await w.play(20 * SECOND);
      expect([seconds, at(B, runId), held(A)]).toEqual([seconds, "A3 running", 0]);
      await w.play(6 * MINUTE);
      expect(w.pods.map((p) => at(p, runId))).toEqual(Array(3).fill("A3 completed"));
    }
  }, 20_000);
});

/* ------------------------------------ what is sent ------------------------------------ */

const PODS = ["pod_01MB6QTA25T4ZCYSVC00000001", "pod_01MB6QTA25T4ZCYSVC00000002"] as const;

/** A Hub with its clock, and how a pod reaches it. */
function desk(post: (answer: unknown) => unknown = (answer) => answer) {
  const time = { now: 1_000_000 };
  const store = new HubStore(":memory:");
  const user = store.createUser({ email: "me@example.com", name: "Me", role: "member", allowedProviders: [], monthlyTokenLimit: null }).id;
  let keepers = new RunKeepers(store, () => time.now, undefined, () => time.now);
  const sent: number[] = [];
  const bodies: RunBeatRequest[] = [];
  const hub: RunHub = { id: "hub", sync: async () => undefined, post: async (_what, body) => {
    const text = JSON.stringify(body);
    sent.push(text.length);
    bodies.push(JSON.parse(text));
    return post(keepers.beat(user, JSON.parse(text) as RunBeatRequest));
  } };
  const clock = { now: () => time.now, after: (_ms: number, fn: () => void) => { const timer = setTimeout(fn); return () => clearTimeout(timer); } };
  const link = (podId: string, body = () => SAY_NOTHING, on = () => true, moving = () => false) => new HubLink({
    podId: podId as never, body, hub: () => (on() ? hub : undefined), silentMs: 45_000, beatMs: 2_000, logger: silentLogger, clock, wall: clock.now,
    memory: { boundHub: () => undefined, bindHub: () => undefined }, leaves: () => undefined, moving, heard: () => undefined,
  });
  const ask = (podId: string, have = {}) => {
    const answer = keepers.beat(user, { podId: podId as never, sentAt: time.now, yields: true, checkpoints: [], working: [], ended: [], claims: [], have });
    if ("late" in answer) throw new Error("late");
    return answer;
  };
  return { time, sent, bodies, link, ask, restart: () => { keepers = new RunKeepers(store, () => time.now, undefined, () => time.now); } };
}
const SAY_NOTHING: BeatBody = { podName: "A", working: [], ended: [], claims: [], checkpoints: [] };

test("an hour of one busy turn sends what changed, not everything again and again", async () => {
  const { time, sent, link, ask, restart } = desk();
  const of = { runId: "run_01MB6QTA25T4ZCYSVC430ZVR9S", threadId: "thr_01MB6QTA25T4ZCYSVC430ZVR9S", podId: PODS[0], epoch: 1 } as unknown as RunCheckpoint;
  const record = new RunRecorder(of);
  const hubLink = link(PODS[0], () => ({ ...SAY_NOTHING, working: [{ runId: of.runId, epoch: 1 }], checkpoints: [record.snapshot()] }));
  const beat = () => hubLink.beat();
  for (let n = 0; n < 900; n++) {
    const call = { id: `c${n}`, tool: "Bash", input: { command: `step ${n}` } };
    const event = { type: "message.tool_call" as const, threadId: of.threadId, runId: of.runId, messageId: "msg_01MB6QTA25T4ZCYSVC430ZVR9S" as MessageId };
    record.add({ ...event, toolCall: { ...call, status: "running" } });
    time.now += 2_000;
    await beat();
    record.add({ ...event, toolCall: { ...call, status: "succeeded", output: "x".repeat(8_000) } });
    time.now += 2_000;
    await beat();
  }
  const all = () => sent.reduce((a, b) => a + b, 0);
  const has = ask(PODS[1]).checkpoints[0]!;
  expect(has.rev).toBe(record.rev);
  expect(has.steps).toEqual(record.snapshot().steps);
  // 7 MB of results, and now and then the shortened old ones.
  expect(all()).toBeLessThan(20_000_000);
  expect(Math.max(...sent)).toBeLessThan(RUN_BEAT_MAX_BYTES / 4);
  // A Hub that was restarted gets all of it, once.
  const before = all();
  restart();
  for (let i = 0; i < 2; i++) { time.now += 2_000; await beat(); }
  expect(ask(PODS[1]).checkpoints[0]?.rev).toBe(record.rev);
  expect(all() - before).toBeLessThan(1_500_000);
});

test("a goodbye is the last word, also when a beat was under way", async () => {
  const answers: (() => void)[] = [];
  const { time, link, ask } = desk(async (answer) => {
    await new Promise<void>((done) => answers.push(done));
    return answer;
  });
  let leaving = false;
  const working = [{ runId: "run_01MB6QTA25T4ZCYSVC430ZVR9S" as never, epoch: 1 }];
  const hubLink = link(PODS[0], () => ({ ...SAY_NOTHING, working, ...(leaving && { leaving: "sleep" }) }));
  // The Hub is new to it, so a small beat goes first, and the rest after its answer.
  const before = hubLink.beat();
  time.now += 100;
  leaving = true;
  const goodbye = hubLink.beat({ now: true });
  for (let i = 0; i < 20; i++) {
    time.now += 100;
    // The answer that the first beat waits for is the last to come.
    answers.pop()?.();
    await Bun.sleep(0);
  }
  await Promise.all([before, goodbye]);
  expect(ask(PODS[1]).pods[0]).toMatchObject({ podId: PODS[0], leaving: true });
  // It allows no work: from then on the Hub may give everything away, also to a computer that it never heard of.
  expect([hubLink.free, hubLink.permits]).toEqual([false, false]);
});

test("the answer to a question from before a goodbye is none", async () => {
  const answers: (() => void)[] = [];
  const { time, link, ask } = desk(async (answer) => {
    await new Promise<void>((done) => answers.push(done));
    return answer;
  });
  ask(PODS[1]);
  let leaving = false;
  const working = [{ runId: "run_01MB6QTA25T4ZCYSVC430ZVR9S" as never, epoch: 1 }];
  const hubLink = link(PODS[0], () => ({ ...SAY_NOTHING, working, ...(leaving && { leaving: "sleep" }) }));
  const before = hubLink.beat({ now: true, bare: true });
  time.now += 100;
  leaving = true;
  // Nobody hears what the Hub says to this one: the computer sleeps.
  void hubLink.beat({ now: true, bare: true });
  time.now += 5_000;
  leaving = false;
  answers[0]!();
  expect([await before, hubLink.permits]).toEqual([false, false]);
});

test("a computer that leaves a Hub says no more once helmd has stopped", async () => {
  const { time, bodies, link, ask } = desk();
  let on = true;
  // Somebody claims a turn of it, so it keeps asking what becomes of that.
  const hubLink = link(PODS[0], undefined, () => on, () => true);
  ask(PODS[1]);
  for (let i = 0; i < 2; i++) { time.now += 2_000; await hubLink.beat({ bare: true }); }
  on = false;
  hubLink.look();
  await Bun.sleep(10);
  const before = bodies.length;
  hubLink.end();
  await Bun.sleep(10);
  expect([before > 4, bodies.length]).toEqual([true, before]);
});

test("the first word to a Hub that a computer leaves says so", async () => {
  const { time, bodies, link, ask } = desk();
  let on = true;
  const hubLink = link(PODS[0], undefined, () => on);
  ask(PODS[1]);
  for (let i = 0; i < 2; i++) { time.now += 2_000; await hubLink.beat({ bare: true }); }
  expect(bodies.at(-1)!.yields).toBe(true);
  const before = bodies.length;
  on = false;
  time.now += 2_000;
  hubLink.look();
  await Bun.sleep(1);
  expect(bodies.slice(before).map((b) => b.yields)).toEqual([false]);
  expect([hubLink.free, hubLink.connected]).toEqual([true, false]);
});

test("a computer goes on without the Hub only after the Hub has heard that it will", async () => {
  const { time, bodies, link, ask } = desk();
  const hubLink = link(PODS[0]);
  const beat = async () => { time.now += 2_000; await hubLink.beat({ bare: true }); return [bodies.at(-1)!.yields, hubLink.free]; };
  // Until the Hub names somebody else, it says that it needs no answers. Then it says at once that it does.
  expect(await beat()).toEqual([false, true]);
  ask(PODS[1]);
  const before = bodies.length;
  expect(await beat()).toEqual([true, false]);
  expect(bodies.slice(before).map((b) => b.yields)).toEqual([false, true]);
  // The other one was not seen for a week.
  time.now += 7 * 24 * 60 * MINUTE;
  expect(await beat()).toEqual([true, false]);
  expect(await beat()).toEqual([false, true]);
  ask(PODS[1]);
  await beat();
  expect(hubLink.permits).toBe(true);
  time.now += 30_000;
  expect(hubLink.permits).toBe(false);
});

test("a goodbye after a failed beat sends active checkpoints in its first request", async () => {
  let fail = true;
  const { time, bodies, link } = desk(async (answer) => {
    if (fail) throw new Error("network dropped");
    return answer;
  });
  const of = { runId: "run_01MB6QTA25T4ZCYSVC430ZVR9S", threadId: "thr_01MB6QTA25T4ZCYSVC430ZVR9S", podId: PODS[0], epoch: 1 } as unknown as RunCheckpoint;
  const record = new RunRecorder(of);
  let leaving = false;
  const hubLink = link(PODS[0], () => ({
    ...SAY_NOTHING,
    working: [{ runId: of.runId, epoch: 1 }],
    checkpoints: [record.snapshot()],
    ...(leaving && { leaving: "sleep" as const }),
  }));
  // Prior failure clears `got`.
  expect(await hubLink.beat({ now: true })).toBe(false);
  const before = bodies.length;
  fail = false;
  leaving = true;
  time.now += 1_000;
  expect(await hubLink.beat({ now: true })).toBe(true);
  const goodbyeBeats = bodies.slice(before);
  expect(goodbyeBeats[0]?.leaving).toBe("sleep");
  expect(goodbyeBeats[0]?.checkpoints).toHaveLength(1);
});

test("computers with different harnesses: exact first, then same model family, then claude/codex, and back to exact on wake", async () => {
  const w = world = new World(77, {
    pods: 3,
    linked: nobody,
    work: { steps: 1, stepMs: 200 },
    model: { provider: "acp", model: "gemini-4-neon", acpPreset: "antigravity-acp" },
    harnesses: (i) => ([
      ["antigravity-acp"],
      ["claude-acp", "codex-acp", "gemini-acp"],
      ["claude-acp", "codex-acp"],
    ] as const)[i]!,
    alwaysOn: (i) => i === 2,
    steady: true,
  });
  checkWork(w);
  const [air, workMac, cloud] = w.pods as [Computer, Computer, Computer];
  await w.play(MINUTE);
  const chat = cloud.core.createThread({ title: "Phone" }).id;
  await w.play(5 * SECOND);

  // 1. Air awake -> Air answers with exact harness.
  const r1 = cloud.sayFromPhone(chat);
  await w.play(MINUTE, () => cloud.core.runs.get(r1)?.status === "completed");
  expect(cloud.core.runs.get(r1)).toMatchObject({ podId: air.id, status: "completed", model: "gemini-4-neon" });

  // 2. Air sleeps -> workMac (same family gemini-acp) answers over cloud (claude/codex).
  closeLid(w, air);
  await w.play(2 * MINUTE);
  const r2 = cloud.sayFromPhone(chat);
  await w.play(MINUTE, () => cloud.core.runs.get(r2)?.status === "completed");
  expect(cloud.core.runs.get(r2)).toMatchObject({ podId: workMac.id, status: "completed", model: "gemini-acp:gemini-4-neon" });

  // 3. workMac also sleeps -> always-on cloud (claude-acp) answers.
  closeLid(w, workMac);
  await w.play(2 * MINUTE);
  const r3 = cloud.sayFromPhone(chat);
  await w.play(MINUTE, () => cloud.core.runs.get(r3)?.status === "completed");
  expect(cloud.core.runs.get(r3)).toMatchObject({ podId: cloud.id, status: "completed", model: "claude-acp" });

  // 4. Air wakes -> next turn returns to Air with exact harness.
  openLid(w, air, true);
  await w.play(MINUTE);
  const r4 = cloud.sayFromPhone(chat);
  await w.play(MINUTE, () => cloud.core.runs.get(r4)?.status === "completed");
  expect(cloud.core.runs.get(r4)).toMatchObject({ podId: air.id, status: "completed", model: "gemini-4-neon" });
});
