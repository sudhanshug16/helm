import { afterEach, describe, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import {
  CLAIM_EPOCHS, dueBetween, helmAgentTemplate, LATE_MS, newId, NOBODY, PodId, SLACK_TRIGGER_ID, type AgentRun, type TriggerInput, type TriggerView, type When,
} from "@helm/protocol";
import { Triggers, type Desk } from "../triggers";
import { silentLogger } from "../util/log";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAILY: When = { kind: "repeat", cron: "0 9 * * *", timezone: "UTC" };
const PODS = Array.from({ length: 3 }, () => newId("pod")).sort().map((id) => PodId.parse(id));

const open: HelmCore[] = [];
afterEach(() => { for (const core of open.splice(0)) core.close(); });

const iso = (text: string) => new Date(text.length === 16 ? `${text}:00.000Z` : text);

/**
 * Computers with a clock of their own each and one played time. The Hub is a core that only passes ops on. What the
 * handover code does in the real helmd, taking a turn of NOBODY, is `take`.
 */
class World {
  time: number;
  hub?: { core: HelmCore; up: boolean };
  readonly computers: Computer[] = [];
  private timers: { at: number; order: number; of: Computer; fn: () => void }[] = [];
  private order = 0;

  constructor(names: string[], opts: { hub?: boolean; at?: string } = {}) {
    this.time = opts.at ? iso(opts.at).getTime() : Date.parse("2026-12-07T08:00:00.000Z");
    for (const [i, name] of names.entries()) this.computers.push(new Computer(this, name, PODS[i]!));
    const [first, ...others] = this.computers as [Computer, ...Computer[]];
    first.core.upsertRole({ role: helmAgentTemplate() });
    for (const other of others) meet(first.core, other.core);
    for (const a of this.computers) for (const b of this.computers) {
      a.core.registerPod({ id: b.pod, name: b.name, baseUrl: "http://127.0.0.1:1", capabilities: { os: "linux", arch: "x64", browsers: [], hasAndroidControl: false, hasT3: false, labels: [] } });
    }
    if (opts.hub) this.connectHub();
  }

  connectHub(): void {
    this.hub = { core: this.newCore(newId("pod") as PodId), up: true };
    for (const computer of this.computers) meet(computer.core, this.hub.core);
  }

  newCore(podId: PodId): HelmCore {
    const core = new HelmCore({ podId, clock: () => new Date(this.time) });
    open.push(core);
    return core;
  }

  after(of: Computer, ms: number, fn: () => void): () => void {
    const timer = { at: this.time + Math.max(0, ms), order: this.order++, of, fn };
    this.timers.push(timer);
    return () => { this.timers = this.timers.filter((t) => t !== timer); };
  }

  forget(of: Computer): void {
    this.timers = this.timers.filter((t) => t.of !== of);
  }

  /** Let the time pass. The timers of a computer that sleeps fire when it wakes. */
  async until(at: Date | string | number): Promise<void> {
    const end = typeof at === "number" ? at : (typeof at === "string" ? iso(at) : at).getTime();
    for (;;) {
      await this.quiet();
      const [next] = this.timers.filter((t) => t.of.awake && t.at <= end).sort((a, b) => a.at - b.at || a.order - b.order);
      if (!next) break;
      this.timers = this.timers.filter((t) => t !== next);
      this.time = Math.max(this.time, next.at);
      next.fn();
    }
    this.time = end;
  }

  pass(ms: number): Promise<void> {
    return this.until(this.time + ms);
  }

  async quiet(): Promise<void> {
    for (let i = 0; i < 12; i++) await Promise.resolve();
  }
}

class Computer {
  readonly core: HelmCore;
  triggers!: Triggers;
  awake = true;
  online = true;
  asked = 0;
  readonly missed: string[] = [];

  constructor(readonly world: World, readonly name: string, readonly pod: PodId) {
    this.core = world.newCore(pod);
    this.core.setRunPlaces({
      pick: (thread) => (thread.pinnedPodId ?? thread.firstPodId ?? pod) as PodId,
      computers: () => world.computers.map((c) => ({ podId: c.pod, online: c.awake && c.online })),
    });
    this.boot();
  }

  /** helmd starts, with the data it had. */
  boot(): void {
    this.awake = true;
    const desk: Desk = {
      hubSetUp: () => !!this.world.hub,
      sync: async () => this.exchange(),
      decides: async () => {
        this.asked++;
        await Promise.resolve();
        return !this.world.hub ? "home" : this.exchange() ? "hub" : "wait";
      },
      leads: () => true,
    };
    this.triggers = new Triggers({ core: this.core, desk, logger: silentLogger, lateMs: LATE_MS, after: (ms, fn) => this.world.after(this, ms, fn) });
    this.triggers.start();
  }

  kill(): void {
    this.triggers.stop();
    this.world.forget(this);
    this.awake = false;
  }

  private exchange(): boolean {
    const { hub } = this.world;
    if (!hub?.up || !this.online || !this.awake) return false;
    meet(this.core, hub.core);
    return true;
  }

  save(input: TriggerInput): TriggerView {
    return this.triggers.save({ ...(!input.id && { when: DAILY, say: "Look at the pull requests", name: "Morning" }), ...input });
  }

  view(id: string): TriggerView {
    return this.triggers.list().find((t) => t.id === id)!;
  }

  /** Oldest first. */
  runs(id: string): AgentRun[] {
    const all: AgentRun[] = [];
    let cursor: string | undefined;
    do {
      const page = this.core.runs.list({ triggerId: id, limit: 200, cursor });
      all.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    return all.sort((a, b) => (a.dueAt ?? "").localeCompare(b.dueAt ?? ""));
  }

  /** What is to be seen of it: the due time without the date and seconds, the status, and why. */
  seen(id: string): string[] {
    return this.runs(id).map((r) => [r.dueAt?.slice(5, 16), r.podId === NOBODY ? "nobody" : this.core.podName(r.podId), r.status, r.error ?? r.summary].filter(Boolean).join(" "));
  }

  /** What the Hub's yes leads to. */
  take(run: AgentRun): AgentRun {
    return this.core.moveRun(run.id, { podId: this.pod, epoch: run.epoch + CLAIM_EPOCHS });
  }
}

function meet(a: HelmCore, b: HelmCore): void {
  for (let i = 0; i < 5; i++) if (!a.pullFrom(b).applied && !b.pullFrom(a).applied) return;
}

describe("without a Hub", () => {
  test("the home computer starts it at its time, with the words of the owner, in the chat of the trigger", async () => {
    const world = new World(["laptop"]);
    const [laptop] = world.computers as [Computer];
    const made = laptop.save({});
    await world.until("2026-12-07T08:59");
    expect(laptop.runs(made.id)).toEqual([]);
    expect([laptop.asked, laptop.view(made.id).next]).toEqual([0, "2026-12-07T09:00:00.000Z"]);
    await world.until("2026-12-07T09:00");
    const [run] = laptop.runs(made.id) as [AgentRun];
    expect(run).toMatchObject({ podId: laptop.pod, epoch: 1, status: "queued", threadId: made.threadId, dueAt: "2026-12-07T09:00:00.000Z" });
    expect(laptop.core.threads.getMessage(run.waiting![0]!)).toMatchObject({ content: "Look at the pull requests", authorType: "system", authorId: made.id, authorName: "Morning", threadId: made.threadId });
    await world.until("2026-12-09T10:00");
    expect(laptop.seen(made.id)).toEqual(["12-07T09:00 laptop queued", "12-08T09:00 laptop queued", "12-09T09:00 laptop queued"]);
    expect(laptop.view(made.id)).toMatchObject({ next: "2026-12-10T09:00:00.000Z", lastRun: { dueAt: "2026-12-09T09:00:00.000Z" } });
    expect(laptop.view(made.id).waits).toBeUndefined();
  });

  test("S2: after a sleep it is done late, or one line tells how many were missed", async () => {
    const world = new World(["laptop"]);
    const [laptop] = world.computers as [Computer];
    const made = laptop.save({});
    const sleep = async (from: string, to: string) => {
      await world.until(from);
      laptop.awake = false;
      await world.until(to);
      laptop.awake = true;
      await world.pass(1);
    };
    await sleep("2026-12-07T08:59", "2026-12-07T09:20");
    expect(laptop.seen(made.id)).toEqual(["12-07T09:00 laptop queued"]);
    await sleep("2026-12-08T08:59", "2026-12-08T11:30");
    expect(laptop.seen(made.id).slice(1)).toEqual(["12-08T09:00 nobody skipped Missed Tue 8 December, 9:00: no computer was there."]);
    await sleep("2026-12-09T08:59", "2026-12-11T15:00");
    expect(laptop.seen(made.id).slice(2)).toEqual(["12-11T09:00 nobody skipped Missed 3 times since Wed 9 December, 9:00: no computer was there."]);
    await sleep("2026-12-12T08:59", "2026-12-14T09:30");
    expect(laptop.seen(made.id).slice(3)).toEqual([
      "12-13T09:00 nobody skipped Missed 2 times since Sat 12 December, 9:00: no computer was there.",
      "12-14T09:00 laptop queued",
    ]);
    // Both were written in the same moment. The turn is the last one.
    expect(laptop.view(made.id).lastRun?.status).toBe("queued");
  });

  test("two hours late is in time, and a millisecond more is not", async () => {
    for (const [late, status] of [[LATE_MS, "queued"], [LATE_MS + 1, "skipped"]] as const) {
      const world = new World(["laptop"]);
      const [laptop] = world.computers as [Computer];
      const made = laptop.save({});
      laptop.awake = false;
      await world.until(Date.parse("2026-12-07T09:00:00.000Z") + late);
      laptop.awake = true;
      await world.pass(0);
      expect(laptop.runs(made.id).map((run) => run.status)).toEqual([status]);
    }
  });

  test("S3: a restart right at the due time, before and after the turn is written, makes one turn", async () => {
    const world = new World(["laptop"]);
    const [laptop] = world.computers as [Computer];
    const made = laptop.save({});
    await world.until(Date.parse("2026-12-07T08:59:59.999Z"));
    laptop.kill();
    await world.pass(1);
    laptop.boot();
    await world.pass(0);
    laptop.kill();
    laptop.boot();
    await world.pass(HOUR);
    expect(laptop.seen(made.id)).toEqual(["12-07T09:00 laptop queued"]);
    expect(laptop.core.listThreadMessages(made.threadId).items).toHaveLength(1);
  });

  test("a clock that is stopped while it asks writes nothing any more", async () => {
    const world = new World(["laptop"]);
    const [laptop] = world.computers as [Computer];
    const made = laptop.save({});
    world.time = Date.parse("2026-12-07T09:00:00.000Z");
    const tick = laptop.triggers.tick();
    laptop.kill();
    await tick;
    expect(laptop.runs(made.id)).toEqual([]);
  });

  test("S6: another computer never does it. It says for whom it waits", async () => {
    const world = new World(["laptop", "studio"]);
    const [laptop, studio] = world.computers as [Computer, Computer];
    const made = studio.save({});
    meet(laptop.core, studio.core);
    expect([made.homePodId, laptop.view(made.id).waits]).toEqual([studio.pod, undefined]);
    studio.awake = false;
    await world.until("2026-12-07T10:30");
    expect([laptop.runs(made.id), laptop.view(made.id).waits]).toEqual([[], "Waits for studio, which does not answer."]);
    studio.awake = true;
    await world.pass(0);
    meet(laptop.core, studio.core);
    expect(laptop.seen(made.id)).toEqual(["12-07T09:00 studio queued"]);
    expect(laptop.view(made.id).waits).toBeUndefined();

    studio.awake = false;
    await world.until("2026-12-08T12:00");
    expect(laptop.runs(made.id)).toHaveLength(1);
    studio.awake = true;
    await world.pass(0);
    meet(laptop.core, studio.core);
    expect(laptop.seen(made.id).slice(1)).toEqual(["12-08T09:00 nobody skipped Missed Tue 8 December, 9:00: no computer was there."]);

    // Kept on the laptop, it is at home there, whatever was so when it was saved.
    laptop.core.setThreadPod(made.threadId, laptop.pod);
    meet(laptop.core, studio.core);
    await world.until("2026-12-09T09:30");
    meet(laptop.core, studio.core);
    expect(studio.seen(made.id).slice(2)).toEqual(["12-09T09:00 laptop queued"]);
  });

  /** Two computers, and a trigger that is at home at the studio. Each one's turns are counted before they meet again. */
  const atTheStudio = (input: TriggerInput = {}) => {
    const world = new World(["laptop", "studio"]);
    const [laptop, studio] = world.computers as [Computer, Computer];
    const made = studio.save(input);
    meet(laptop.core, studio.core);
    const turns = () => [laptop, studio].map((c) => c.runs(made.id).map((run) => `${run.dueAt?.slice(5, 16)} ${c.core.podName(run.podId)}`));
    return { world, laptop, studio, made, turns };
  };

  test("a change on another computer does not move the home while that one sleeps, so nothing starts twice", async () => {
    for (const change of [{ name: "Early" }, { say: "Look at the issues" }, { enabled: true }, { name: "Early", runOn: null }] as TriggerInput[]) {
      const { world, laptop, studio, made, turns } = atTheStudio();
      await world.until("2026-12-07T08:59");
      studio.awake = false;
      await world.until("2026-12-07T09:30");
      expect(laptop.save({ ...change, id: made.id })).toMatchObject({ homePodId: studio.pod, waits: "Waits for studio, which does not answer." });
      await world.pass(5 * MINUTE);
      studio.awake = true;
      await world.pass(MINUTE);
      expect(turns()).toEqual([[], ["12-07T09:00 studio"]]);
      meet(laptop.core, studio.core);
      await world.until("2026-12-08T09:01");
      expect(turns()).toEqual([["12-07T09:00 studio"], ["12-07T09:00 studio", "12-08T09:00 studio"]]);
    }
  });

  test("nor while both are awake and the change has not arrived, whether the home counts as online or not", async () => {
    for (const online of [false, true]) {
      const { world, laptop, studio, made, turns } = atTheStudio();
      studio.online = online;
      laptop.save({ id: made.id, say: "Look at the issues" });
      laptop.save({ id: made.id, when: { ...DAILY, cron: "0,30 9 * * *" } as When });
      await world.until("2026-12-07T09:01");
      expect(turns()).toEqual([[], ["12-07T09:00 studio"]]);
      meet(laptop.core, studio.core);
      await world.until("2026-12-07T09:31");
      expect(turns()).toEqual([["12-07T09:00 studio"], ["12-07T09:00 studio", "12-07T09:30 studio"]]);
    }
  });

  test("without a Hub, moving a trigger while its registered home is unreachable is refused; unchanged runOn or an unregistered home is allowed", async () => {
    for (const move of ["order", "only", "chat", "no longer only there", "setPod"] as const) {
      const { world, laptop, studio, made, turns } = atTheStudio();
      if (move === "no longer only there" || move === "setPod") {
        laptop.core.setThreadPod(made.threadId, studio.pod);
        meet(laptop.core, studio.core);
      }
      studio.awake = false;
      const chat = laptop.core.createThread({ title: "Plans" });
      // An editor sending the unchanged runOn on a rename is NOT a move and succeeds without moving the home.
      const unchangedRunOn = move === "no longer only there" || move === "setPod" ? { podId: studio.pod, only: true } : null;
      expect(laptop.save({ id: made.id, name: "Renamed", runOn: unchangedRunOn }).homePodId).toBe(studio.pod);

      // Moving on purpose while studio is registered and unreachable is refused with a plain sentence naming studio.
      const attempt = () => move === "order" ? laptop.save({ id: made.id, runOn: { podId: laptop.pod, only: false } })
        : move === "only" ? laptop.save({ id: made.id, runOn: { podId: laptop.pod, only: true } })
          : move === "chat" ? laptop.save({ id: made.id, threadId: chat.id })
            : move === "no longer only there" ? laptop.save({ id: made.id, runOn: null })
              : laptop.triggers.setThreadPod(made.threadId, laptop.pod, true);
      expect(attempt).toThrow(/studio.*Switch studio on, or remove it from Helm/i);

      // Nothing ran on laptop; once studio wakes, studio still owns 9:00, and moving now succeeds.
      await world.until("2026-12-07T09:30");
      studio.awake = true;
      await world.pass(MINUTE);
      expect([move, turns()]).toEqual([move, [[], ["12-07T09:00 studio"]]]);
      expect(() => attempt()).not.toThrow();
      if (move !== "setPod") expect(laptop.core.getTrigger(made.id)!.homePodId).toBe(laptop.pod);
    }

    // When the old home is no longer registered, saving or moving takes it here.
    const { laptop, studio, made } = atTheStudio();
    studio.awake = false;
    laptop.core.unregisterPod(studio.pod);
    expect(laptop.save({ id: made.id, name: "Adopted" }).homePodId).toBe(laptop.pod);

    // With a Hub, nothing of this applies: moving while studio is offline succeeds.
    const hubWorld = new World(["laptop", "studio"], { hub: true });
    const [hubLaptop, hubStudio] = hubWorld.computers as [Computer, Computer];
    const hubMade = hubStudio.save({});
    meet(hubStudio.core, hubWorld.hub!.core);
    meet(hubLaptop.core, hubWorld.hub!.core);
    hubStudio.awake = false;
    expect(() => hubLaptop.save({ id: hubMade.id, runOn: { podId: hubLaptop.pod, only: true } })).not.toThrow();
  });

  test("S7: the home computer restarts at night while the other one sleeps for three days: every turn happens", async () => {
    const world = new World(["laptop", "server"]);
    const [laptop, server] = world.computers as [Computer, Computer];
    const made = server.save({ when: { kind: "repeat", cron: "0 2 * * *", timezone: "UTC" } });
    meet(laptop.core, server.core);
    laptop.awake = false;
    for (const day of ["08", "09", "10"]) {
      await world.until(`2026-12-${day}T01:00`);
      server.kill();
      await world.pass(MINUTE);
      server.boot();
    }
    await world.until("2026-12-10T12:00");
    laptop.awake = true;
    await world.pass(MINUTE);
    meet(laptop.core, server.core);
    expect(laptop.seen(made.id)).toEqual(["12-08T02:00 server queued", "12-09T02:00 server queued", "12-10T02:00 server queued"]);
  });

  test("S21: switched off or deleted three seconds before, or set to another time: no turn", async () => {
    const world = new World(["laptop"]);
    const [laptop] = world.computers as [Computer];
    const [off, gone, later] = [laptop.save({}), laptop.save({}), laptop.save({})];
    await world.until(Date.parse("2026-12-07T08:59:57.000Z"));
    laptop.save({ id: off.id, enabled: false });
    laptop.triggers.remove(gone.id);
    laptop.save({ id: later.id, when: { ...DAILY, cron: "30 9 * * *" } as When });
    await world.until("2026-12-07T09:29");
    expect([off, gone, later].flatMap((t) => laptop.runs(t.id))).toEqual([]);
    await world.until("2026-12-07T12:00");
    expect(laptop.seen(later.id)).toEqual(["12-07T09:30 laptop queued"]);
    // What was not done while it was off is not missed.
    await world.until("2026-12-09T09:30");
    laptop.save({ id: off.id, enabled: true });
    await world.until("2026-12-10T09:30");
    expect(laptop.seen(off.id)).toEqual(["12-10T09:00 laptop queued"]);
  });

  test("without a Hub, moving a schedule to another computer while the old home is online waits until the old home hears of the move", async () => {
    const world = new World(["studio", "laptop"]);
    const [studio, laptop] = world.computers as [Computer, Computer];
    const made = studio.save({});
    meet(studio.core, laptop.core);
    await world.until("2026-12-07T08:59");
    // Move to laptop while studio is online, before syncing back to studio.
    laptop.save({ id: made.id, runOn: { podId: laptop.core.podId, only: true } });
    await world.until("2026-12-07T09:01");
    // Studio (old home, has not heard yet) ran 09:00; laptop (new home) waited and reported why.
    expect(studio.seen(made.id)).toEqual(["12-07T09:00 studio queued"]);
    expect(laptop.runs(made.id)).toEqual([]);
    expect(laptop.view(made.id).waits).toContain("studio");
    // Sync both ways: studio acknowledges the move and laptop receives studio's 09:00 run + ACK.
    meet(studio.core, laptop.core);
    await world.pass(MINUTE);
    meet(studio.core, laptop.core);
    await world.until("2026-12-08T09:01");
    // Next day runs on laptop only; studio never starts it again.
    expect(studio.seen(made.id)).toEqual(["12-07T09:00 studio queued"]);
    expect(laptop.seen(made.id)).toEqual(["12-07T09:00 studio queued", "12-08T09:00 laptop queued"]);
  });

  test("a reminder comes once, also one that is made for the next few seconds", async () => {
    const world = new World(["laptop"]);
    const [laptop] = world.computers as [Computer];
    await world.pass(30 * MINUTE + 1_234);
    const at = new Date(world.time + 7_000).toISOString();
    const made = laptop.save({ when: { kind: "once", at, timezone: "Asia/Kolkata" }, say: "Call the bank" });
    await world.pass(6_999);
    expect(laptop.runs(made.id)).toEqual([]);
    await world.pass(1);
    expect(laptop.runs(made.id)).toMatchObject([{ dueAt: at, status: "queued" }]);
    await world.pass(72 * HOUR);
    expect(laptop.runs(made.id)).toHaveLength(1);
    expect(laptop.view(made.id).next).toBeUndefined();
    // Unchanged `when` still allows a rename; changing `when` to another past time or switching it back on is refused.
    expect(laptop.save({ id: made.id, name: "Bank", when: { kind: "once", at, timezone: "Asia/Kolkata" } }).name).toBe("Bank");
    const earlier = new Date(Date.parse(at) - 1_000).toISOString();
    expect(() => laptop.save({ id: made.id, when: { kind: "once", at: earlier, timezone: "Asia/Kolkata" } })).toThrow("This time is over already.");
    laptop.save({ id: made.id, enabled: false });
    expect(() => laptop.save({ id: made.id, enabled: true })).toThrow("This time is over already.");
  });

  test("S24: a time at 2:30 in Berlin, when the clocks change, on a computer that only knows UTC", async () => {
    for (const [from, to, times] of [
      ["2027-03-27T12:00", "2027-03-29T12:00", ["2027-03-28T01:00:00.000Z", "2027-03-29T00:30:00.000Z"]],
      ["2027-10-30T12:00", "2027-11-01T12:00", ["2027-10-31T00:30:00.000Z", "2027-11-01T01:30:00.000Z"]],
    ] as const) {
      const world = new World(["server"], { at: from });
      const [server] = world.computers as [Computer];
      const made = server.save({ when: { kind: "repeat", cron: "30 2 * * *", timezone: "Europe/Berlin" } });
      await world.until(to);
      expect(server.runs(made.id).map((run) => [run.dueAt, server.core.threads.getMessage(run.waiting![0]!)?.createdAt])).toEqual(times.map((at) => [at, at]));
    }
  });

  test("a time that this computer can not read stops no other one, and the list says so", async () => {
    const world = new World(["laptop"]);
    const [laptop] = world.computers as [Computer];
    const chat = laptop.core.createThread({ title: "Chat" });
    const odd = laptop.core.saveTrigger({ name: "Odd", say: "Hi", threadId: chat.id, when: { kind: "repeat", cron: "0 9 * * *", timezone: "Mars/Base" } });
    const made = laptop.save({});
    await world.until("2026-12-07T09:00");
    expect(laptop.runs(made.id)).toHaveLength(1);
    expect(laptop.view(odd.id)).toMatchObject({ inWords: "Every day at 9:00 (Base)", waits: expect.stringContaining("This computer can not read the time") });
  });

  test("one run that throws in skipRun does not stop other runs from ending or due triggers from starting", async () => {
    const world = new World(["laptop"], { hub: true });
    const [laptop] = world.computers as [Computer];
    const [first, second] = [laptop.save({ name: "First" }), laptop.save({ name: "Second" })];
    await world.until("2026-12-07T09:01");
    const [r1, r2] = [laptop.runs(first.id)[0]!, laptop.runs(second.id)[0]!];
    laptop.save({ id: first.id, enabled: false });
    laptop.save({ id: second.id, enabled: false });
    // Put both back as stale NOBODY runs so the clock's toEnd() picks them up together with a third due trigger.
    const third = laptop.save({ name: "Third", when: { kind: "repeat", cron: "5 10 * * *", timezone: "Europe/Berlin" } });
    // Re-queue both stale runs directly (since saveTrigger called them off).
    const stale1 = laptop.core.startOnce({
      threadId: first.threadId, key: `${first.id}@stale1`, triggerId: first.id, dueAt: "2026-12-07T08:00:00.000Z", podId: NOBODY,
      message: { content: "x", authorType: "system", authorId: first.id, authorName: first.name },
    })!;
    const stale2 = laptop.core.startOnce({
      threadId: second.threadId, key: `${second.id}@stale2`, triggerId: second.id, dueAt: "2026-12-07T08:00:00.000Z", podId: NOBODY,
      message: { content: "x", authorType: "system", authorId: second.id, authorName: second.name },
    })!;
    expect([r1.id, r2.id]).not.toEqual([stale1.id, stale2.id]);
    const realSkip = laptop.core.skipRun.bind(laptop.core);
    laptop.core.skipRun = (id, why) => {
      if (id === stale1.id) throw new Error("missing task row");
      return realSkip(id, why);
    };
    await world.until("2026-12-07T09:06");
    expect(laptop.core.runs.require(stale2.id).status).toBe("skipped");
    expect(laptop.runs(third.id)).toHaveLength(1);
  });
});

describe("with a Hub", () => {
  test("every computer writes the same turn, and nobody has it", async () => {
    const world = new World(["laptop", "server"], { hub: true });
    const [laptop, server] = world.computers as [Computer, Computer];
    const made = laptop.save({});
    await laptop.triggers.tick();
    await world.until("2026-12-07T08:59");
    meet(laptop.core, world.hub!.core);
    meet(server.core, world.hub!.core);
    await world.until("2026-12-07T09:01");
    for (const computer of [laptop, server]) expect(computer.seen(made.id)).toEqual(["12-07T09:00 nobody queued"]);
    expect(laptop.runs(made.id)[0]!.id).toBe(server.runs(made.id)[0]!.id);
    for (let i = 0; i < 2; i++) for (const computer of [laptop, server]) meet(computer.core, world.hub!.core);
    for (const computer of [laptop, server]) {
      expect(computer.seen(made.id)).toEqual(["12-07T09:00 nobody queued"]);
      expect(computer.core.listThreadMessages(made.threadId).items).toHaveLength(1);
    }
  });

  test("S8: while the Hub is silent nobody starts it. Afterwards it is done late, or was missed. `Run now` always works", async () => {
    const world = new World(["laptop", "server"], { hub: true });
    const [laptop, server] = world.computers as [Computer, Computer];
    const made = laptop.save({});
    meet(laptop.core, world.hub!.core);
    meet(server.core, world.hub!.core);
    await world.until("2026-12-07T08:55");
    world.hub!.up = false;
    expect(laptop.view(made.id).waits).toBeUndefined();
    await world.until("2026-12-07T09:05");
    for (const computer of [laptop, server]) {
      expect([computer.runs(made.id), computer.view(made.id).waits]).toEqual([[], "Waits for Helm Hub, which does not answer."]);
      // Every five seconds, and no more often.
      expect(computer.asked).toBe(61);
    }
    const now = laptop.triggers.runNow(made.id);
    expect(laptop.core.runs.require(now.runId)).toMatchObject({ status: "queued", podId: laptop.pod, triggerId: made.id });
    world.hub!.up = true;
    await world.pass(5_000);
    expect(server.seen(made.id)).toContain("12-07T09:00 nobody queued");
    expect(laptop.view(made.id).waits).toBeUndefined();
    server.take(server.runs(made.id).find((run) => run.dueAt)!);

    await world.until("2026-12-08T08:30");
    world.hub!.up = false;
    await world.until("2026-12-08T11:30");
    world.hub!.up = true;
    await world.pass(MINUTE);
    for (const computer of [laptop, server]) {
      expect(computer.seen(made.id).filter((line) => line.startsWith("12-08"))).toEqual(["12-08T09:00 nobody skipped Missed Tue 8 December, 9:00: Helm Hub did not answer."]);
    }
  });

  test("a laptop that wakes before its network does not blame the Hub", async () => {
    const world = new World(["laptop"], { hub: true });
    const [laptop] = world.computers as [Computer];
    const made = laptop.save({});
    laptop.awake = laptop.online = false;
    await world.until("2026-12-07T12:00");
    laptop.awake = true;
    await world.pass(10_000);
    laptop.online = true;
    await world.pass(5_000);
    expect(laptop.seen(made.id)).toEqual(["12-07T09:00 nobody skipped Missed Mon 7 December, 9:00: no computer was there."]);
  });

  test("S11 and S4: a turn that nobody takes ends two hours and ten minutes after its time, and not before", async () => {
    const world = new World(["laptop", "server"], { hub: true });
    const [laptop, server] = world.computers as [Computer, Computer];
    const made = laptop.save({ runOn: { podId: server.pod, only: true } });
    meet(laptop.core, world.hub!.core);
    meet(server.core, world.hub!.core);
    server.awake = false;
    await world.until("2026-12-07T10:00");
    // One hour late: the server finds the turn and takes it.
    server.awake = true;
    await world.pass(MINUTE);
    const [found] = server.runs(made.id) as [AgentRun];
    expect(found).toMatchObject({ podId: NOBODY, status: "queued" });
    server.take(found);
    meet(server.core, world.hub!.core);
    await world.until("2026-12-08T08:00");
    meet(laptop.core, world.hub!.core);
    expect(laptop.seen(made.id)).toEqual(["12-07T09:00 server queued"]);

    server.awake = false;
    await world.until("2026-12-08T11:10");
    expect(laptop.seen(made.id)[1]).toBe("12-08T09:00 nobody queued");
    await world.pass(2 * MINUTE);
    expect(laptop.seen(made.id)[1]).toBe("12-08T09:00 nobody skipped Missed: no computer could do it in time.");
    meet(laptop.core, world.hub!.core);
    server.awake = true;
    await world.until("2026-12-08T12:00");
    meet(server.core, world.hub!.core);
    expect(server.seen(made.id)).toEqual(laptop.seen(made.id));
    expect(server.runs(made.id)).toHaveLength(2);
  });

  test("S21: switched off elsewhere, also while the Hub is asked: no turn, and one that waits is called off", async () => {
    const world = new World(["laptop", "server"], { hub: true });
    const [laptop, server] = world.computers as [Computer, Computer];
    const [off, paused, event] = [laptop.save({}), laptop.save({ when: { ...DAILY, cron: "0 8 * * *" } as When }), laptop.save({ when: { kind: "event", topic: "helm.**", about: [] } })];
    meet(laptop.core, world.hub!.core);
    meet(server.core, world.hub!.core);
    await world.until(Date.parse("2026-12-07T08:59:57.000Z"));
    // The server is cut off, and does not hear of it until after nine.
    server.online = false;
    laptop.save({ id: off.id, enabled: false });
    meet(laptop.core, world.hub!.core);
    await world.until("2026-12-07T09:03");
    expect(server.runs(off.id)).toEqual([]);
    server.online = true;
    await world.pass(MINUTE);
    expect([server.runs(off.id), laptop.runs(off.id), server.core.getTrigger(off.id)?.enabled]).toEqual([[], [], false]);

    // Two turns are there already when the laptop, cut off itself, switches their triggers off.
    await world.until("2026-12-08T07:59");
    laptop.online = false;
    for (const t of [paused, event]) laptop.save({ id: t.id, enabled: false });
    await world.until("2026-12-08T08:01");
    server.core.startOnce({
      threadId: event.threadId, key: "x", podId: NOBODY, triggerId: event.id, topic: "helm.run.failed",
      message: { content: "[helm] failed", authorType: "system", authorId: event.id, authorName: "Failed" },
    });
    // A linked chat was told something. That turn has no trigger, and waits for as long as it takes.
    const told = server.core.startOnce({
      threadId: paused.threadId, key: "y", podId: NOBODY, topic: "github.issue_comment",
      message: { content: "[github] hi", authorType: "system", authorId: "github", authorName: "GitHub" },
    })!;
    expect([...server.seen(paused.id), ...server.seen(event.id)]).toEqual(["12-08T08:00 nobody queued", "nobody queued"]);
    laptop.online = true;
    meet(laptop.core, world.hub!.core);
    meet(server.core, world.hub!.core);
    await world.until("2026-12-11T00:00");
    for (const t of [paused, event]) expect(server.runs(t.id)).toMatchObject([{ status: "skipped", summary: "Called off" }]);
    expect(server.runs(paused.id)[0]!.error).toBeUndefined();
    expect(server.core.runs.require(told.id).status).toBe("queued");
  });

  test("when the Hub is taken away, the turn that waited is missed, and the next ones are done at home", async () => {
    const world = new World(["laptop"], { hub: true });
    const [laptop] = world.computers as [Computer];
    const made = laptop.save({});
    await world.until("2026-12-07T09:30");
    world.hub = undefined;
    await world.until("2026-12-08T10:00");
    expect(laptop.seen(made.id)).toEqual(["12-07T09:00 nobody skipped Missed: no computer could do it in time.", "12-08T09:00 laptop queued"]);
  });
});

/** The number in the line, which stands for that many due times. */
const counted = (run: AgentRun): number => {
  const text = /^Missed(?: (\d+) times since)? /.exec(run.error ?? "");
  expect([run.error, !!text]).toEqual([run.error, true]);
  return Number(text![1] ?? 1);
};

/** The same for the same seed. */
const dice = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};

describe("with sleep and restarts at random moments", () => {
  for (const hub of [false, true]) {
    test(`every due time ends as one turn, or is counted in one missed line (${hub ? "with" : "without"} a Hub)`, async () => {
      for (let seed = 1; seed <= (hub ? 3 : 6); seed++) {
        const random = dice(seed);
        const world = new World(hub ? ["laptop", "server"] : ["laptop"], { hub });
        const [laptop] = world.computers as [Computer];
        const made = [laptop.save({}), laptop.save({ when: { kind: "repeat", cron: "0 * * * *", timezone: "Asia/Kolkata" } }), laptop.save({ when: { kind: "repeat", cron: "30 2 * * 1-5", timezone: "Europe/Berlin" } })];
        for (const computer of world.computers) if (hub) meet(computer.core, world.hub!.core);
        const began = world.time;
        /** Every turn is done at once by who has it or finds it, in order that none is ended for being late. */
        const work = () => {
          for (const computer of world.computers) {
            if (!computer.awake || !computer.core.listActiveRuns().length) continue;
            if (hub && world.hub!.up) meet(computer.core, world.hub!.core);
            for (const { id } of made) for (const run of computer.runs(id)) {
              if (run.status !== "queued" || (run.podId === NOBODY ? !world.hub!.up : run.podId !== computer.pod)) continue;
              const mine = run.podId === NOBODY ? computer.take(run) : run;
              computer.core.updateRunStatus(mine.id, "running");
              computer.core.updateRunStatus(mine.id, "completed");
            }
            if (hub && world.hub!.up) meet(computer.core, world.hub!.core);
          }
        };
        for (let step = 0; step < 30; step++) {
          const computer = world.computers[Math.floor(random() * world.computers.length)]!;
          const what = random();
          if (what < 0.25) computer.awake = false;
          else if (what < 0.45) computer.kill();
          else if (computer.awake && what < 0.6) { computer.kill(); computer.boot(); }
          else if (!computer.awake) { computer.kill(); computer.boot(); }
          else if (hub && what < 0.7) world.hub!.up = !world.hub!.up;
          // Often right at a due time, or around the two hours.
          const asleep = world.computers.every((c) => !c.awake);
          const length = random() * [20 * MINUTE, 4 * HOUR, asleep ? 50 * HOUR : 4 * HOUR][Math.floor(random() * 3)]!;
          const end = random() < 0.3 ? Math.round((world.time + length) / (30 * MINUTE)) * 30 * MINUTE : Math.floor(world.time + length);
          // What is written is passed on within a minute, as the sync does.
          while (world.time < end) {
            await world.until(Math.min(end, world.time + (world.computers.some((c) => c.awake) ? MINUTE : HOUR)));
            await world.quiet();
            work();
          }
        }
        if (hub) world.hub!.up = true;
        for (const computer of world.computers) { computer.kill(); computer.boot(); }
        await world.pass(1);
        work();
        work();
        for (const trigger of made) {
          const all: string[] = [];
          const view = laptop.runs(trigger.id);
          for (const run of view) {
            expect(run.status === "completed" || run.status === "skipped").toBe(true);
            if (run.status === "completed") {
              all.push(run.dueAt!);
              expect(Date.parse(run.startedAt!) - Date.parse(run.dueAt!)).toBeLessThanOrEqual(LATE_MS + MINUTE);
            } else all.push(...dueBetween(trigger.when, new Date(0), new Date(run.dueAt!), counted(run)).map((d) => d.toISOString()));
          }
          expect([seed, all.sort()]).toEqual([seed, dueBetween(trigger.when, new Date(began), new Date(world.time), Infinity).map((d) => d.toISOString())]);
        }
        for (const core of open.splice(0)) core.close();
      }
    }, 60_000);
  }
});

test("Slack is there from the start, and no clock looks at it", async () => {
  const world = new World(["laptop"]);
  const [laptop] = world.computers as [Computer];
  laptop.core.seedSlackTrigger();
  await world.pass(HOUR);
  expect([laptop.asked, laptop.runs(SLACK_TRIGGER_ID)]).toEqual([0, []]);
});
