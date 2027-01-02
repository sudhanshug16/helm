import { dueKey, HelmCore } from "@helm/core";
import {
  isTerminalRunStatus, LATE_MS, NOBODY, RunBeatRequest, RunClaimRequest,
  type AgentRun, type MessageId, type ModelConfig, type OpLogEntry, type PodId, type RunCheckpoint, type Trigger,
} from "@helm/protocol";
import { HubStore } from "../../../hub/src/db";
import { RunKeepers } from "../../../hub/src/run-keeper";
import type { AgentRuntime } from "../agents/runtime";
import { RunContinuity } from "../continuity";
import type { Clock } from "../continuity/clock";
import { Computers, harnessKey } from "../continuity/computers";
import type { RunHub } from "../continuity/hub-link";
import { CheckpointStore } from "../continuity/store";
import { EventHub } from "../stream/event-hub";
import { Triggers } from "../triggers";
import { silentLogger } from "../util/log";

/**
 * Computers, a Hub, the network between them and the harness processes on them, in a time of their own. Helm's own code
 * (`RunContinuity`, `RunKeepers` with its database, `HelmCore` with its op log) is real; only time, network and processes are played.
 * Everything random comes from one seed.
 */

const SECOND = 1_000;
const TIMING = { beatMs: 2 * SECOND, idleBeatMs: 10 * SECOND, silentMs: 45 * SECOND, gapMs: 10 * SECOND, lateMs: LATE_MS };
const MODEL = { provider: "anthropic", model: "claude-opus-4-8" } as ModelConfig;

export function dice(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

interface Task { at: number; n: number; fn: () => void; on?: Computer; cancelled?: boolean }

export interface WorldOptions {
  pods: number;
  /** Which pods exchange ops directly, too. */
  linked: (a: number, b: number) => boolean;
  /** One harness process for all turns of a pod, one for each, or none (turns in helmd itself). */
  harness?: (pod: number) => "shared" | "own" | "none";
  able?: (pod: number) => boolean;
  /** Signed-in `harnessKey`s per pod (e.g. `["antigravity-acp"]`, `["claude-acp", "codex-acp"]`). Uses the real `Computers` class. */
  harnesses?: (pod: number) => readonly string[];
  /** Model config for the seeded agent role (default: Anthropic API). */
  model?: ModelConfig;
  /** Containers in the cloud. */
  alwaysOn?: (pod: number) => boolean;
  /** The Hub is turned on in Helm's settings there. */
  usesHub?: (pod: Computer) => boolean;
  /** The owner also takes computers off the Hub and back. */
  moody?: boolean;
  /** No message gets lost for a while on its way. */
  steady?: boolean;
  /** Steps of a turn, and how long each one takes. */
  work?: { steps: number; stepMs: number };
  /** Run the real `Triggers` clock on every computer. */
  clock?: boolean;
}

export class World {
  now = Date.now();
  readonly start = this.now;
  readonly pods: Computer[];
  readonly hub: Hub;
  /** Broken ways, `from>to`. */
  readonly cuts = new Set<string>();
  readonly trail: string[] = [];
  readonly random: () => number;
  /** Extra time for some answers, by what was asked. */
  delay: (from: string, to: string, what: string) => number = () => 0;
  /** What the Hub should not have done. */
  readonly wrong: string[] = [];
  /** Called whenever all events of a moment are done. */
  watch: () => void = () => undefined;
  private tasks: Task[] = [];
  private n = 0;

  constructor(readonly seed: number, readonly opts: WorldOptions) {
    this.random = dice(seed);
    this.hub = new Hub(this);
    this.pods = Array.from({ length: opts.pods }, (_, i) => new Computer(this, i));
    const [first, ...others] = this.pods;
    first!.core.ensureDefaultMainAgent({ modelConfig: opts.model ?? MODEL });
    for (const pod of others) pod.core.applyRemoteOps(first!.core.exportOpsPage({}).ops);
    for (const pod of this.pods) pod.boot();
    // Share initial `run_pod.*` advertisements so computers know each other's harnesses at t=0.
    if (opts.harnesses) {
      const ops = this.pods.flatMap((pod) => pod.core.exportOpsPage({}).ops);
      for (const pod of this.pods) pod.core.applyRemoteOps(ops);
    }
  }

  between(a: number, b: number): number {
    return a + this.random() * (b - a);
  }

  note(what: string): void {
    this.trail.push(`${((this.now - this.start) / 1000).toFixed(1).padStart(7)} ${what}`);
  }

  after(ms: number, fn: () => void, on?: Computer): Task {
    const task: Task = { at: this.now + Math.max(0, ms), n: this.n++, fn, ...(on && { on }) };
    this.add(task);
    return task;
  }

  /** What was to happen while its computer slept happens now. */
  later(task: Task): void {
    this.add(Object.assign(task, { at: Math.max(task.at, this.now), n: this.n++ }));
  }

  add(task: Task): void {
    let lo = 0;
    for (let hi = this.tasks.length; lo < hi;) {
      const mid = (lo + hi) >> 1;
      const t = this.tasks[mid]!;
      if (t.at < task.at || (t.at === task.at && t.n < task.n)) lo = mid + 1;
      else hi = mid;
    }
    this.tasks.splice(lo, 0, task);
  }

  async play(ms: number, until: () => boolean = () => false): Promise<void> {
    const end = this.now + ms;
    while (!until()) {
      const next = this.tasks[0];
      if (!next || next.at > end) {
        this.now = end;
        return;
      }
      this.tasks.shift();
      if (next.cancelled) continue;
      if (next.on?.asleep) {
        next.on.parked.push(next);
        continue;
      }
      this.now = next.at;
      next.fn();
      await new Promise((done) => setImmediate(done));
      if (this.tasks[0]?.at !== this.now) this.watch();
    }
  }

  open(from: string, to: string): boolean {
    return !this.cuts.has(`${from}>${to}`);
  }

  cut(a: string, b: string, oneWay = false): void {
    this.cuts.add(`${a}>${b}`);
    if (!oneWay) this.cuts.add(`${b}>${a}`);
  }

  /** One request over the network. It may get lost on either way, and arrive after the sender gave up. */
  ask(from: Helmd, to: Computer | Hub, what: string, body: unknown, timeoutMs: number): Promise<unknown> {
    const me = from.computer;
    return new Promise((done, failed) => {
      let over = false;
      const end = (fn: () => void) => { if (!over) { over = true; cancel(); fn(); } };
      const cancel = from.clock.after(timeoutMs, () => end(() => failed(new Error("timed out"))));
      const way = () => this.between(5, 200) + this.delay(me.id, to.id, what) + (!this.opts.steady && this.random() < 0.02 ? this.between(0, 20 * SECOND) : 0);
      const text = JSON.stringify(body);
      const { life } = to;
      if (!this.open(me.id, to.id) && this.random() < 0.5) return void from.clock.after(way(), () => end(() => failed(new Error("refused"))));
      this.after(way(), () => {
        // A connection ends with the program it went to.
        if (!this.open(me.id, to.id) || to.asleep || to.life !== life) return;
        let reply: string | undefined;
        let error = "down";
        try {
          reply = JSON.stringify(to.answer(what, JSON.parse(text)));
        } catch (e) {
          error = String(e);
        }
        this.after(way(), () => {
          if (this.open(to.id, me.id) && to.life === life) from.clock.after(0, () => end(() => (reply === undefined ? failed(new Error(error)) : done(JSON.parse(reply)))));
        });
      });
    });
  }

  /** Who works on a run at this moment: a process that runs, or a step inside helmd. */
  workers(runId: string): Computer[] {
    return this.pods.filter((pod) => !pod.asleep && pod.processes.some((p) => p.works(runId)));
  }

  heal(): void {
    this.cuts.clear();
    this.hub.asleep = false;
    for (const pod of this.pods) {
      pod.wake();
      if (!pod.helmd) pod.boot();
    }
  }

  close(): void {
    this.tasks = [];
    for (const pod of this.pods) {
      pod.helmd?.crash();
      pod.core.close();
    }
    this.hub.store.close();
  }
}

/** Helm's own Hub code for turns and ops. Its database outlives a restart. */
export class Hub {
  readonly id = "hub";
  /** Down. */
  asleep = false;
  life = 0;
  readonly store = new HubStore(":memory:");
  private keepers!: RunKeepers;
  private readonly user = this.store.createUser({ email: "me@example.com", name: "Me", role: "member", allowedProviders: [], monthlyTokenLimit: null }).id;

  constructor(private readonly world: World) {
    this.restart();
  }

  restart(): void {
    this.life++;
    this.keepers = new RunKeepers(this.store, () => this.world.now, undefined, () => this.world.now);
  }

  /** The Hub's op log says that it ended, in that epoch or later. */
  private knowsEnd(runId: string, epoch: number): boolean {
    return !!this.store.raw.query("SELECT 1 FROM hub_sync_ops WHERE entity_id = ? AND json_extract(payload_json, '$.fields.status') = 'completed' AND json_extract(payload_json, '$.fields.epoch') >= ?").get(runId, epoch);
  }

  answer(what: string, body: any): unknown {
    const { syncCloud } = this.store;
    switch (what) {
      case "beat": return this.keepers.beat(this.user, RunBeatRequest.parse(body));
      case "claim": {
        const claim = RunClaimRequest.parse(body);
        const answer = this.keepers.claim(this.user, claim);
        if (answer.ok && this.knowsEnd(claim.runId, claim.from.epoch)) this.world.wrong.push(`the Hub gave ${claim.runId.slice(-4)} away, which had ended`);
        return answer;
      }
      case "ops": return syncCloud.pullSyncOps(this.user, body.cursor, 2_000);
      default: {
        syncCloud.insertSyncOps(this.user, body.ops);
        this.keepers.learnFromOps(this.user, body.ops);
        return {};
      }
    }
  }
}

export class Computer {
  readonly id: PodId;
  readonly name: string;
  readonly core: HelmCore;
  readonly disk = new Disk();
  asleep = false;
  /** How far its clock is ahead of the real time. */
  clockOff = 0;
  /** In Helm's settings there. */
  usesHub = true;
  life = 0;
  parked: Task[] = [];
  processes: Process[] = [];
  helmd?: Helmd;

  constructor(readonly world: World, readonly index: number) {
    this.name = "ABCDEF"[index]!;
    // The order of the ids is part of the game.
    const order = Math.floor(world.random() * 1_000_000).toString().padStart(7, "0");
    this.id = `pod_01MB6QTA25T4ZCYSVC${order}${index}` as PodId;
    this.core = new HelmCore({ podId: this.id, clock: () => new Date(world.now + this.clockOff), seedDefaults: false });
  }

  boot(): void {
    // A command that no turn started: it is never stopped.
    if (!this.processes.some((p) => p.name === "tool")) new Process(this, "tool");
    this.helmd = new Helmd(this);
  }

  /** kill -9. Its harness processes end a moment later (`watchOver`). */
  crash(): void {
    this.life++;
    this.helmd?.crash();
    this.helmd = undefined;
    const left = this.processes.filter((p) => !p.isTool);
    this.world.after(200, () => left.forEach((p) => p.kill()), this);
  }

  async shutDown(opts?: { restarting: boolean }): Promise<void> {
    const { helmd } = this;
    this.helmd = undefined;
    this.life++;
    helmd?.triggers?.stop();
    helmd?.runtime.stop();
    await helmd?.continuity.stop(opts);
    helmd?.crash();
  }

  /** Helm is updated. */
  async restart(): Promise<void> {
    await this.shutDown({ restarting: true });
    this.boot();
  }

  sleep(): void {
    this.asleep = true;
  }

  wake(): void {
    if (!this.asleep) return;
    this.asleep = false;
    // Everything that is overdue happens at once, in order.
    for (const task of this.parked.splice(0).sort((a, b) => a.at - b.at || a.n - b.n)) this.world.later(task);
  }

  answer(what: string, body: any): unknown {
    if (!this.helmd) throw new Error("connection refused");
    return this.helmd.answer(what, body);
  }

  /** A message to a new chat, or to the one of `after`. Returns its run. */
  say(after?: string): string {
    const thread = after ? { id: this.core.runs.get(after)!.threadId } : this.core.createThread({ title: "Chat" });
    return this.core.sendToThread(thread.id, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "Go" }).runId!;
  }

  /** The same from the phone, which is connected to this computer. */
  sayFromPhone(threadId: string): string {
    return this.core.sendToThread(threadId, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "Go", fromPhone: true }).runId!;
  }

  /** A schedule. Only what starts its turns is played (`due`). */
  schedule(threadId = this.core.createThread({ title: "Schedule" }).id): Trigger {
    return this.core.saveTrigger({ when: { kind: "repeat", cron: "0 9 * * *", timezone: "UTC" }, say: "Do it", threadId });
  }

  /** What the clock on a computer does with a Hub when a time is due. Undefined when that turn is there already. */
  due(trigger: Trigger, at = this.core.clock()): string | undefined {
    return this.core.startOnce({
      threadId: trigger.threadId, key: dueKey(trigger.id, at), triggerId: trigger.id, dueAt: at.toISOString(), podId: NOBODY,
      message: { content: trigger.say, authorType: "system", authorId: trigger.id, authorName: trigger.name },
    })?.id;
  }

  /** What every computer does with something that happened. */
  event(trigger: Trigger, key: string): string | undefined {
    return this.core.startOnce({
      threadId: trigger.threadId, key: `${trigger.id}:${key}`, triggerId: trigger.id, topic: "test.event", podId: NOBODY,
      message: { content: key, authorType: "system", authorId: "test", authorName: "Test" },
    })?.id;
  }
}

/** What one helmd keeps on its computer. */
class Disk extends CheckpointStore {
  private readonly checkpoints = new Map<string, RunCheckpoint>();
  private pidsLeft: number[] = [];
  private hub?: string;
  override save(c: RunCheckpoint): void { this.checkpoints.set(c.runId, c); }
  override load(runId: string): RunCheckpoint | undefined { return this.checkpoints.get(runId); }
  override drop(runId: string): void { this.checkpoints.delete(runId); }
  override lost(c: RunCheckpoint): void { this.checkpoints.delete(c.runId); }
  override saveProcesses(marks: readonly { pid: number }[]): void { this.pidsLeft = marks.map((m) => m.pid); }
  override leftProcesses() { return this.pidsLeft.map((pid) => ({ pid, started: "" })); }
  override bindHub(id: string | undefined): void { this.hub = id; }
  override boundHub(): string | undefined { return this.hub; }
}

let pids = 1_000_000;

/** A process on a computer. What it does takes time only while it is neither stopped nor killed. "tool": helmd's own command line, maybe for a run. */
export class Process {
  readonly pid = ++pids;
  alive = true;
  frozen = false;
  readonly turns = new Set<Turn>();
  private readonly tasks = new Map<Task, { fn: () => void }>();
  private readonly waiting: { left: number; fn: () => void }[] = [];

  constructor(private readonly computer: Computer, readonly name: string, readonly forRun?: string) {
    computer.processes.push(this);
  }

  get isTool(): boolean {
    return this.name === "tool";
  }

  after(ms: number, fn: () => void): void {
    if (!this.alive) return;
    if (this.frozen) return void this.waiting.push({ left: ms, fn });
    const task: Task = this.computer.world.after(ms, () => { this.tasks.delete(task); fn(); }, this.computer);
    this.tasks.set(task, { fn });
  }

  works(runId: string): boolean {
    return this.alive && !this.frozen && [...this.turns].some((t) => t.run.id === runId && !t.over);
  }

  freeze(): void {
    if (!this.alive || this.frozen) return;
    this.frozen = true;
    for (const [task, { fn }] of this.tasks) {
      task.cancelled = true;
      this.waiting.push({ left: Math.max(0, task.at - this.computer.world.now), fn });
    }
    this.tasks.clear();
  }

  thaw(): void {
    if (!this.alive || !this.frozen) return;
    this.frozen = false;
    for (const { left, fn } of this.waiting.splice(0)) this.after(left, fn);
  }

  kill(): void {
    this.alive = false;
    for (const task of this.tasks.keys()) task.cancelled = true;
    this.computer.processes = this.computer.processes.filter((p) => p !== this);
  }
}

interface Turn { run: AgentRun; over: boolean; process?: Process }

/** One life of helmd on a computer. */
export class Helmd {
  readonly clock: Clock;
  readonly computers: Computers;
  readonly continuity: RunContinuity;
  readonly runtime: Runtime;
  readonly triggers?: Triggers;
  private dead = false;
  private readonly unsub: () => void;

  constructor(readonly computer: Computer) {
    const { world, core, disk } = computer;
    this.clock = {
      now: () => world.now + computer.clockOff,
      after: (ms, fn) => {
        const task = world.after(ms, () => { if (!this.dead) fn(); }, computer);
        return () => { task.cancelled = true; };
      },
    };
    const find = (roots: readonly number[]) => computer.processes.filter((p) => roots.includes(p.pid));
    this.runtime = new Runtime(this);
    const say = (message: string, about?: object) => world.note(`${computer.name}: ${message} ${JSON.stringify(about ?? {}).replace(/"area":"continuity",?/, "")}`);
    if (world.opts.harnesses) {
      this.computers = new Computers({
        core,
        canRun: (cfg) => world.opts.harnesses!(computer.index).includes(harnessKey(cfg)) && (world.opts.able?.(computer.index) ?? true),
        cloudFolder: () => undefined,
        knownPod: (podId) => world.pods.some((p) => p.id === podId),
        alwaysOn: Boolean(world.opts.alwaysOn?.(computer.index)),
      });
      this.computers.publish();
    } else {
      const canRun = (podId: PodId) => !core.getRunPlacement().off.includes(podId) && (world.opts.able?.(world.pods.findIndex((p) => p.id === podId)) ?? true);
      const tierOf = (podId: PodId) => (canRun(podId) ? 0 : undefined);
      this.computers = {
        publish: () => undefined,
        canRun,
        canRunAny: canRun,
        standInKeyFor: () => undefined,
        tierOf,
        bestCandidates: (podIds: readonly PodId[]) => {
          const able = podIds.filter((podId) => canRun(podId));
          return able.length ? { tier: 0, podIds: able } : undefined;
        },
        bestStandInCandidates: () => undefined,
        resolveStandIn: () => undefined,
        alwaysOn: () => world.pods.filter((p) => world.opts.alwaysOn?.(p.index)).map((p) => p.id),
      } as unknown as Computers;
    }
    this.continuity = new RunContinuity({
      core, hub: this.runtime.hub, podName: computer.name, store: disk,
      runtime: () => this.runtime as unknown as AgentRuntime,
      computers: this.computers,
      runHub: () => (computer.usesHub ? this.hub : undefined), hubSetUp: () => computer.usesHub,
      toolProcesses: () => computer.processes.filter((p) => p.isTool).map((p) => ({ pid: p.pid, ...(p.forRun && { runId: p.forRun }) })), files: { unsent: async () => [], sync: async () => undefined, has: () => true },
      forms: { asks: () => [], answers: () => [], setForeign: () => undefined, receive: () => undefined },
      timing: TIMING, clock: this.clock, logger: { ...silentLogger, info: say, warn: say },
      signals: {
        end: () => undefined,
        watch: (roots) => disk.saveProcesses(roots.map((pid) => ({ pid, started: "" }))),
        freeze: (roots) => find(roots).forEach((p) => p.freeze()),
        thaw: (roots) => find(roots).forEach((p) => p.thaw()),
        kill: (roots) => find(roots).forEach((p) => p.kill()),
        killMarked: (marks) => find(marks.map((m) => m.pid)).forEach((p) => p.kill()),
      },
    });
    this.continuity.start(true);
    if (world.opts.clock) {
      this.triggers = new Triggers({
        core,
        lateMs: TIMING.lateMs,
        after: this.clock.after,
        logger: { ...silentLogger, info: say, warn: say },
        desk: {
          hubSetUp: () => computer.usesHub,
          decides: () => this.continuity.decides(),
          leads: (among) => this.continuity.leads(among),
          sync: () => this.continuity.sync(),
        },
      });
      this.triggers.start();
    }
    // Direct connections know nothing of who works on what: they only carry ops.
    let soon = false;
    const exchange = () => { soon = false; for (const pod of world.pods) if (pod !== computer && world.opts.linked(computer.index, pod.index)) void this.exchange(pod).catch(() => undefined); };
    this.unsub = core.oplog.subscribe((_entry, origin) => {
      if (origin === "local" && !soon) { soon = true; this.clock.after(300, exchange); }
    });
    const again = () => { exchange(); this.clock.after(world.between(5 * SECOND, 15 * SECOND), again); };
    this.clock.after(SECOND, again);
  }

  /** It said that its computer goes to sleep. */
  get leaves(): boolean {
    return !!(this.continuity as unknown as { asleep?: object }).asleep;
  }

  private readonly hub: RunHub = {
    id: "hub",
    post: (what, body, timeoutMs) => this.computer.world.ask(this, this.computer.world.hub, what, body, timeoutMs),
    sync: () => this.exchange(this.computer.world.hub),
  };

  private async exchange(node: Computer | Hub): Promise<void> {
    const { world, core } = this.computer;
    const { ops, cursor } = await world.ask(this, node, "ops", { cursor: core.getSyncCursor() }, 15 * SECOND) as { ops: OpLogEntry[]; cursor: Record<string, number> };
    if (this.dead) throw new Error("gone");
    core.applyRemoteOps(ops);
    const mine = core.exportOpsPage(cursor).ops;
    if (mine.length) await world.ask(this, node, "push", { ops: mine }, 15 * SECOND);
  }

  answer(what: string, body: any): unknown {
    const { core } = this.computer;
    return what === "ops" ? { cursor: core.getSyncCursor(), ops: core.exportOpsPage(body.cursor).ops } : void core.applyRemoteOps(body.ops);
  }

  crash(): void {
    if (this.dead) return;
    this.dead = true;
    this.unsub();
    this.triggers?.stop();
    this.runtime.stop();
    for (const unsub of (this.continuity as unknown as { unsubs: (() => void)[] }).unsubs.splice(0)) unsub();
    // These are helmd itself.
    for (const p of [...this.computer.processes]) if (p.name === "step") p.kill();
  }
}

/** Plays turns the way `AgentRuntime` does: every step is checked, or done by a process that can be stopped. */
class Runtime {
  readonly hub = new EventHub();
  private readonly turns = new Map<string, Turn>();
  private shared?: Process;
  private unsub?: () => void;
  private readonly mode: "shared" | "own" | "none";

  constructor(private readonly helmd: Helmd) {
    const { core, world, index } = helmd.computer;
    this.mode = world.opts.harness?.(index) ?? "own";
    this.unsub = core.subscribe((e) => {
      if (e.type !== "run.started" && e.type !== "run.updated" && e.type !== "run.finished") return;
      const { run } = e;
      if (run.podId !== core.podId) return this.drop(run.id);
      if (e.type === "run.started" && run.status === "queued") {
        if (run.epoch > 1) this.drop(run.id);
        this.run(run.id);
      } else if (isTerminalRunStatus(run.status)) this.drop(run.id);
    });
  }

  stop(): void {
    this.unsub?.();
    this.unsub = undefined;
  }

  run(runId: string): void {
    queueMicrotask(() => { if (this.unsub) void this.execute(runId); });
  }

  harnessProcesses() {
    return this.helmd.computer.processes.filter((p) => !p.isTool).map((p) => ({ pid: p.pid, runIds: [...p.turns].filter((t) => !t.over).map((t) => t.run.id as string) }));
  }

  harnessProcessFor(): number | undefined {
    return this.mode === "shared" && this.shared?.alive ? this.shared.pid : undefined;
  }

  dropStreams(): void {}

  drop(runId: string): void {
    const turn = this.turns.get(runId);
    if (!turn) return;
    this.turns.delete(runId);
    turn.over = true;
    const { process } = turn;
    if (!process) return;
    const others = [...process.turns].filter((t) => !t.over);
    process.kill();
    const { core } = this.helmd.computer;
    for (const other of others) {
      const run = core.runs.get(other.run.id);
      if (run?.podId === core.podId && !isTerminalRunStatus(run.status)) this.helmd.continuity.startAgain(run);
    }
  }

  private async mine(run: AgentRun): Promise<boolean> {
    if (!(await this.helmd.continuity.clear(run))) return false;
    const now = this.helmd.computer.core.runs.get(run.id);
    return now?.podId === run.podId && now.epoch === run.epoch;
  }

  private async execute(runId: string): Promise<void> {
    const { computer, clock } = this.helmd;
    const { core, world } = computer;
    let run = core.runs.get(runId)!;
    const ready = () => { const now = core.runs.get(runId); return now?.status === "queued" && now.podId === core.podId && now.epoch === run?.epoch; };
    if (!run || !ready() || this.turns.get(runId)?.run.epoch === run.epoch) return;
    const turn: Turn = { run, over: false };
    this.turns.set(runId, turn);
    await new Promise<void>((done) => void clock.after(world.between(10, 2_000), done));
    if (!this.unsub || turn.over || !(await this.mine(run)) || !ready()) {
      if (this.turns.get(runId) === turn) this.turns.delete(runId);
      return;
    }
    run = turn.run = core.runs.get(runId)!;
    if (!run.startedAt) run = turn.run = core.joinQueued(run);
    if (this.helmd.continuity.tooLate(run)) return core.skipRun(runId, { error: "Missed" });
    const role = core.getRole(run.agentId);
    const standIn = role ? this.helmd.computers.resolveStandIn(core.podId, role) : undefined;
    if (standIn && standIn.runModel !== run.model) core.runs.setRoutedModel(runId, standIn.runModel);
    core.updateRunStatus(runId, "running", { epoch: run.epoch });
    world.note(`${computer.name} starts ${runId.slice(-4)} at epoch ${run.epoch}`);
    const { work } = world.opts;
    const steps = work?.steps ?? 2 + Math.floor(world.random() * 8);
    let n = 0;
    const tell = (status: "running" | "succeeded") => {
      if (this.unsub) this.hub.publish({ type: "message.tool_call", threadId: run.threadId, runId: run.id, messageId: `msg_${runId.slice(4)}` as MessageId, toolCall: { id: `${run.epoch}-${n}`, tool: "step", input: { n }, status } });
    };
    const finish = async () => {
      turn.over = true;
      if (!this.unsub || !(await this.mine(run))) return;
      this.turns.delete(runId);
      if (isTerminalRunStatus(core.runs.get(runId)!.status)) return;
      world.note(`${computer.name} finished ${runId.slice(-4)} at epoch ${run.epoch}`);
      core.updateRunStatus(runId, "completed", { epoch: run.epoch, summary: `done by ${computer.name}` });
    };
    if (this.mode === "none") {
      // A step that began is not stopped, but it is short; the next one is checked.
      for (; n < steps; n++) {
        if (turn.over || !(await this.mine(run)) || turn.over) return;
        const step = new Process(computer, "step");
        step.turns.add(turn);
        turn.process = step;
        tell("running");
        await new Promise<void>((done) => step.after(work?.stepMs ?? world.between(200, 8_000), done));
        step.kill();
        turn.process = undefined;
        if (turn.over) return;
        tell("succeeded");
      }
      return finish();
    }
    const process = this.mode === "own" ? new Process(computer, "harness") : this.shared?.alive ? this.shared : (this.shared = new Process(computer, "harness"));
    turn.process = process;
    process.turns.add(turn);
    const step = () => {
      if (turn.over) return;
      if (n++ === steps) return void finish();
      tell("running");
      process.after(work?.stepMs ?? world.between(200, 20_000), () => { if (!turn.over) { tell("succeeded"); process.after(300, step); } });
    };
    step();
  }
}
