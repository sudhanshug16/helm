import { HelmCore } from "@helm/core";
import {
  isTerminalRunStatus, RunBeatRequest, RunClaimRequest,
  type AgentRun, type MessageId, type ModelConfig, type OpLogEntry, type PodId, type RunCheckpoint,
} from "@helm/protocol";
import { RunWitnesses } from "../../../hub/src/run-witnesses";
import type { AgentRuntime } from "../agents/runtime";
import { RunContinuity } from "../continuity";
import type { Clock } from "../continuity/clock";
import type { Computers } from "../continuity/computers";
import { CheckpointStore } from "../continuity/store";
import type { KnownWitness, Witness } from "../continuity/witnesses";
import { EventHub } from "../stream/event-hub";
import { silentLogger } from "../util/log";

/**
 * Computers, a Hub, the network between them and the harness processes on them, in a time of their own. Helm's own code
 * (`RunContinuity`, `RunWitnesses`, `HelmCore` with its op log) is real; only time, network and processes are played.
 * Everything random comes from one seed.
 */

const SECOND = 1_000;
const TIMING = { beatMs: 2 * SECOND, idleBeatMs: 10 * SECOND, silentMs: 45 * SECOND, gapMs: 10 * SECOND };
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
  hub: boolean;
  /** Which pods reach each other directly. */
  linked: (a: number, b: number) => boolean;
  /** One harness process for all turns of a pod, one for each, or none (turns in helmd itself). */
  harness?: (pod: number) => "shared" | "own" | "none";
  able?: (pod: number) => boolean;
  /** The Hub is turned on in Helm's settings there. */
  usesHub?: (pod: Computer) => boolean;
  /** More happens: helmd is now and then started again in good order, and the owner also writes to chats of other pods, or wants one computer to take all turns. */
  lively?: boolean;
  /** How long after its start helmd knows of the pods it reaches directly (found through Tailscale). */
  findsPeersMs?: () => number;
  /** Steps of a turn, and how long each one takes. */
  work?: { steps: number; stepMs: number };
}

export class World {
  now = Date.now();
  readonly start = this.now;
  readonly pods: Computer[];
  readonly hub?: Hub;
  /** Broken ways, `from>to`. */
  readonly cuts = new Set<string>();
  readonly trail: string[] = [];
  readonly random: () => number;
  /** Extra time for some answers, by what was asked. */
  delay: (from: string, to: string, what: string) => number = () => 0;
  /** Who brought each turn to its end, and when. */
  readonly finished = new Map<string, { pod: Computer; at: number }[]>();
  /** Called whenever all events of a moment are done. */
  watch: () => void = () => undefined;
  private tasks: Task[] = [];
  private n = 0;

  constructor(readonly seed: number, readonly opts: WorldOptions) {
    this.random = dice(seed);
    if (opts.hub) this.hub = new Hub(this);
    this.pods = Array.from({ length: opts.pods }, (_, i) => new Computer(this, i));
    const [first, ...others] = this.pods;
    first!.core.ensureDefaultMainAgent({ modelConfig: MODEL });
    for (const pod of others) pod.core.applyRemoteOps(first!.core.exportOpsPage({}).ops);
    for (const pod of this.pods) pod.boot();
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
      const way = () => this.between(5, 200) + this.delay(me.id, to.id, what) + (this.random() < 0.02 ? this.between(0, 20 * SECOND) : 0);
      const text = JSON.stringify(body);
      if (!this.open(me.id, to.id) && this.random() < 0.5) return void from.clock.after(way(), () => end(() => failed(new Error("refused"))));
      this.after(way(), () => {
        if (!this.open(me.id, to.id) || to.asleep) return;
        let reply: string | undefined;
        let error = "down";
        try {
          reply = JSON.stringify(to.answer(what, JSON.parse(text)));
        } catch (e) {
          error = String(e);
        }
        this.after(way(), () => {
          if (this.open(to.id, me.id)) from.clock.after(0, () => end(() => (reply === undefined ? failed(new Error(error)) : done(JSON.parse(reply)))));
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
    if (this.hub) this.hub.asleep = false;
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
  }
}

/** Helm's own Hub code around the witness, and a log that outlives a restart. */
export class Hub {
  readonly id = "hub";
  /** Down. */
  asleep = false;
  private witnesses!: RunWitnesses;
  private readonly log = new Map<string, OpLogEntry[]>();

  constructor(private readonly world: World) {
    this.restart();
  }

  restart(): void {
    this.witnesses = new RunWitnesses({ getUser: () => ({}) } as never, () => this.world.now);
  }

  private get cursor(): Record<string, number> {
    return Object.fromEntries([...this.log].map(([pod, ops]) => [pod, ops.at(-1)!.seq]));
  }

  answer(what: string, body: any): unknown {
    switch (what) {
      case "beat": return { ...this.witnesses.beat("me", RunBeatRequest.parse(body)), opsCursor: this.cursor };
      case "claim": return this.witnesses.claim("me", RunClaimRequest.parse(body));
      case "ops": return { cursor: this.cursor, ops: [...this.log.values()].flatMap((ops) => ops.filter((op) => op.seq > (body.cursor[op.podId] ?? 0))) };
      default: {
        const fresh = (body.ops as OpLogEntry[]).filter((op) => op.seq > (this.log.get(op.podId)?.at(-1)?.seq ?? 0));
        for (const op of fresh) this.log.set(op.podId, [...(this.log.get(op.podId) ?? []), op]);
        this.witnesses.learnFromOps("me", fresh);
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

  /** kill -9: its harness processes go on. */
  crash(): void {
    this.helmd?.crash();
    this.helmd = undefined;
  }

  async shutDown(opts?: { restarting: boolean }): Promise<void> {
    const { helmd } = this;
    this.helmd = undefined;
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
    for (const task of this.parked.splice(0)) this.world.add({ ...task, at: Math.max(task.at, this.world.now) });
  }

  answer(what: string, body: any): unknown {
    if (!this.helmd) throw new Error("connection refused");
    return this.helmd.answer(what, body);
  }

  /** A message to a new chat, or to the one of `after`. Returns its run. */
  say(after?: string): string {
    const thread = after ? { id: this.core.runs.get(after)!.threadId } : this.core.createThread({ title: "Chat" });
    return this.core.sendToThread(thread.id, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "Go" } as never).runId!;
  }
}

/** What one helmd keeps on its computer. */
class Disk extends CheckpointStore {
  private readonly checkpoints = new Map<string, RunCheckpoint>();
  private pidsLeft: number[] = [];
  private known = "{}";
  override save(c: RunCheckpoint): void { this.checkpoints.set(c.runId, c); }
  override load(runId: string): RunCheckpoint | undefined { return this.checkpoints.get(runId); }
  override drop(runId: string): void { this.checkpoints.delete(runId); }
  override lost(c: RunCheckpoint): void { this.checkpoints.delete(c.runId); }
  override saveProcesses(pids: readonly number[]): void { this.pidsLeft = [...pids]; }
  override leftProcesses() { return this.pidsLeft.map((pid) => ({ pid, started: "" })); }
  override saveWitnesses(known: Record<string, KnownWitness>): void { this.known = JSON.stringify(known); }
  override knownWitnesses(): Record<string, KnownWitness> { return JSON.parse(this.known); }
}

let pids = 1_000_000;

/** A process on a computer. What it does takes time only while it is neither stopped nor killed. */
class Process {
  readonly pid = ++pids;
  alive = true;
  frozen = false;
  readonly turns = new Set<Turn>();
  private readonly tasks = new Map<Task, { fn: () => void }>();
  private readonly waiting: { left: number; fn: () => void }[] = [];

  constructor(private readonly computer: Computer, readonly name: string) {
    computer.processes.push(this);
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
  readonly continuity: RunContinuity;
  readonly runtime: Runtime;
  private dead = false;
  private readonly knowsPeersAt: number;

  constructor(readonly computer: Computer) {
    const { world, core, disk } = computer;
    this.knowsPeersAt = world.now + (world.opts.findsPeersMs?.() ?? 0);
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
    this.continuity = new RunContinuity({
      core, hub: this.runtime.hub, podName: computer.name, store: disk,
      runtime: () => this.runtime as unknown as AgentRuntime,
      computers: { publish: () => undefined, canRun: (podId: string) => world.opts.able?.(world.pods.findIndex((p) => p.id === podId)) ?? true } as unknown as Computers,
      targets: () => this.targets(), toolProcesses: () => computer.processes.filter((p) => p.name === "tool").map((p) => ({ pid: p.pid })), watched: () => false, files: { unsent: async () => [], sync: async () => undefined, has: () => true },
      forms: { asks: () => [], answers: () => [], setForeign: () => undefined, receive: () => undefined },
      timing: TIMING, clock: this.clock, logger: { ...silentLogger, info: say, warn: say },
      signals: {
        freeze: (roots) => find(roots).forEach((p) => p.freeze()),
        thaw: (roots) => find(roots).forEach((p) => p.thaw()),
        kill: (roots) => find(roots).forEach((p) => p.kill()),
        killMarked: (marks) => find(marks.map((m) => m.pid)).forEach((p) => p.kill()),
      },
    });
    this.continuity.start(true);
  }

  /** It said that its computer goes to sleep. */
  get leaves(): boolean {
    return !!(this.continuity as unknown as { asleep?: object }).asleep;
  }

  private targets(): Witness[] {
    const { world, core, index } = this.computer;
    const to = (id: string, node: Computer | Hub, podId?: string): Witness => ({
      id, ...(podId && { podId }),
      post: (what, body, timeoutMs) => world.ask(this, node, what, body, timeoutMs),
      sync: async () => {
        const { ops, cursor } = await world.ask(this, node, "ops", { cursor: core.getSyncCursor() }, 15 * SECOND) as { ops: OpLogEntry[]; cursor: Record<string, number> };
        if (this.dead) throw new Error("gone");
        core.applyRemoteOps(ops);
        const mine = core.exportOpsPage(cursor).ops;
        if (mine.length) await world.ask(this, node, "push", { ops: mine }, 15 * SECOND);
      },
    });
    return [
      ...(world.hub && (world.opts.usesHub?.(this.computer) ?? true) ? [to("hub", world.hub)] : []),
      ...(world.now < this.knowsPeersAt ? [] : world.pods).filter((p) => p !== this.computer && world.opts.linked(index, p.index)).map((p) => to(`http://${p.name}`, p, p.id)),
    ];
  }

  answer(what: string, body: any): unknown {
    const { core } = this.computer;
    switch (what) {
      case "beat": {
        const answer = this.continuity.answerBeat(RunBeatRequest.parse(body));
        if (!answer) throw new Error("503");
        return answer;
      }
      case "claim": return this.continuity.answerClaim(RunClaimRequest.parse(body));
      case "ops": this.continuity.contact(); return { cursor: core.getSyncCursor(), ops: core.exportOpsPage(body.cursor).ops };
      default: return void core.applyRemoteOps(body.ops);
    }
  }

  crash(): void {
    if (this.dead) return;
    this.dead = true;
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
    return this.helmd.computer.processes.filter((p) => p.name !== "tool").map((p) => ({ pid: p.pid, runIds: [...p.turns].filter((t) => !t.over).map((t) => t.run.id as string) }));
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
    const run = core.runs.get(runId);
    const ready = () => { const now = core.runs.get(runId); return now?.status === "queued" && now.podId === core.podId && now.epoch === run?.epoch; };
    if (!run || !ready() || this.turns.get(runId)?.run.epoch === run.epoch) return;
    const turn: Turn = { run, over: false };
    this.turns.set(runId, turn);
    await new Promise<void>((done) => void clock.after(world.between(10, 2_000), done));
    if (!this.unsub || turn.over || !(await this.mine(run)) || !ready()) {
      if (this.turns.get(runId) === turn) this.turns.delete(runId);
      return;
    }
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
      world.finished.set(runId, [...(world.finished.get(runId) ?? []), { pod: computer, at: world.now }]);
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
