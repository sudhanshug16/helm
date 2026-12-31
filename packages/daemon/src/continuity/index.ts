import type { HelmCore } from "@helm/core";
import {
  IDLE_BEAT_MS,
  idTime,
  isTerminalRunStatus,
  outranks,
  pickPod,
  POD_SILENT_MS,
  RUN_BEAT_MS,
  RunWitness,
  SLEEP_GAP_MS,
  type AgentRun,
  type HelmStreamEvent,
  type LiveMessage,
  type OpLogEntry,
  type PodId,
  type RunBeatRequest,
  type RunBeatResponse,
  type RunCheckpoint,
  type RunClaimRequest,
  type RunClaimResponse,
  type RunComputer,
  type RunHolder,
  type Thread,
} from "@helm/protocol";
import type { AgentRuntime } from "../agents/runtime";
import { isAhead } from "../mesh/sync-manager";
import type { EventHub } from "../stream/event-hub";
import { errorMessage, type Logger } from "../util/log";
import type { Computers } from "./computers";
import { postEarlierPart } from "./earlier-part";
import { freezeTrees, killMarked, killTrees, thawTrees } from "./processes";
import { liveDifference, RunRecorder } from "./recorder";
import { CheckpointStore } from "./store";
import { Witnesses, type Answer, type Witness } from "./witnesses";

export interface RunTiming {
  beatMs: number;
  idleBeatMs: number;
  /** Silence after which a pod counts as gone. */
  silentMs: number;
  /** A timer this late means that the computer slept. */
  gapMs: number;
}

/** `HELM_RUN_TIMING={"beatMs":200,…}` shortens these for simulations. */
export function runTiming(env: Record<string, string | undefined>, given: Partial<RunTiming> = {}): RunTiming {
  return {
    beatMs: RUN_BEAT_MS, idleBeatMs: IDLE_BEAT_MS, silentMs: POD_SILENT_MS, gapMs: SLEEP_GAP_MS,
    ...(env.HELM_RUN_TIMING ? JSON.parse(env.HELM_RUN_TIMING) as Partial<RunTiming> : {}),
    ...given,
  };
}

/** A run held still: its harness is stopped until somebody can say whether the run is still this pod's. */
interface Held {
  run: AgentRun;
  /** Starts the run, for one that was not running in this process. */
  go?: () => void;
  decided: Promise<void>;
  decide: () => void;
}

/** Without a word from the Helm app that the computer woke up, this much time awake says it too. */
const WOKE_ANYWAY_MS = 60_000;
/** A turn that fails this soon after the computer slept broke because of it (its connections are gone). */
const BROKEN_BY_SLEEP_MS = 3 * 60_000;
/** A queued run older than this was left behind: nobody wants its answer any more, so no pod takes it. */
const QUEUED_FRESH_MS = 24 * 3_600_000;
const freshlyQueued = (run: AgentRun): boolean => run.status === "queued" && Date.now() - idTime(run.id) < QUEUED_FRESH_MS;
const HOUSEKEEPING_MS = 60_000;
const SYNC_TIMEOUT_MS = 20_000;
const LAST_WORDS_MS = 1_500;

const within = <T>(work: Promise<T>, ms: number): Promise<T | undefined> => {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([work, new Promise<undefined>((done) => { timer = setTimeout(() => done(undefined), ms); })]).finally(() => clearTimeout(timer));
};

/**
 * Turns that outlive their computer (the contract is in `@helm/protocol` `run-continuity.ts`). While this pod works it
 * tells its witnesses what it did; when another pod sleeps, stops or falls silent, this one may go on with its turns;
 * and after it slept itself, its harnesses stay stopped until a witness has said which turns are still its own.
 * Running turns stays the runtime's business: this only moves runs, holds them and lets them go.
 */
export class RunContinuity {
  /** What this pod knows as a witness for others, and what it was told about them. */
  readonly witness = new RunWitness();
  private readonly witnesses: Witnesses;
  private readonly store: CheckpointStore;
  /** This pod's runs, as they go. */
  private readonly records = new Map<string, RunRecorder>();
  /** Other pods' runs, as far as this pod's clients were shown them. */
  private readonly shown = new Map<string, RunCheckpoint>();
  private readonly held = new Map<string, Held>();
  /** Runs a witness gave to another pod, while their row here still says they are ours. */
  private readonly lost = new Map<string, RunHolder>();
  /** What those runs had done here, should the other pod never start. */
  private readonly given = new Map<string, RunCheckpoint>();
  private readonly goneSince = new Map<string, number>();
  private readonly triedSync = new Map<string, { state: string; at: number }>();
  /** Pods that were online since this one started, by what the witnesses said. */
  private readonly met = new Set<string>();
  /** The computers clients know, as JSON. */
  private announced?: string;
  private readonly unsubs: (() => void)[] = [];
  private timer?: ReturnType<typeof setInterval>;
  private nudgeTimer?: ReturnType<typeof setTimeout>;
  private pushTimer?: ReturnType<typeof setTimeout>;
  private lastTick = Date.now();
  private lastBeat = 0;
  private lastOp = 0;
  private lastHousekeeping = 0;
  private sleptAt = 0;
  /** The Helm app said that the computer goes to sleep, and not yet that it woke up. */
  private asleep?: { ticks: number; over: Promise<void>; end: () => void };
  private settling = false;
  private taking = false;
  private stopped = false;

  constructor(private readonly deps: {
    core: HelmCore;
    hub: EventHub;
    logger: Logger;
    podName: string;
    /** Where checkpoints are kept; none for a pod in memory. */
    dir?: string;
    runtime: () => AgentRuntime;
    computers: Computers;
    targets: () => Witness[];
    /** Processes that tools started, next to the harnesses. */
    toolProcesses: () => number[];
    /** Somebody has this pod's chats open. */
    watched: () => boolean;
    timing: RunTiming;
  }) {
    this.store = new CheckpointStore(deps.dir);
    this.witnesses = new Witnesses({ podId: deps.core.podId, own: this.witness, targets: deps.targets, silentMs: deps.timing.silentMs, beatMs: deps.timing.beatMs, logger: deps.logger });
  }

  /* ------------------------------- lifecycle ------------------------------- */

  /** `loop`: beat, take over and push. Without it (tests) only this pod's own runs are looked after. */
  start(loop: boolean): void {
    const { core, hub } = this.deps;
    this.unsubs.push(
      core.subscribe((e) => this.onCoreEvent(e)),
      hub.subscribe(({ event }) => {
        if (event.type === "message.delta" || event.type === "message.tool_call") this.onLiveEvent(event);
      }),
      core.oplog.subscribe((entry, origin) => this.onOp(entry, origin)),
    );
    core.setRunPlaces({ pick: (thread) => this.podFor(thread), computers: () => this.computers() });
    this.recover();
    if (!loop) return;
    this.lastTick = Date.now();
    this.timer = setInterval(() => this.tick(), this.tickMs);
    this.nudge();
  }

  /**
   * `restarting`: helmd comes back in a moment and goes on itself. Otherwise the harnesses are killed first, and then
   * the others hear that this pod's runs are free.
   */
  async stop(opts: { restarting?: boolean } = {}): Promise<void> {
    if (this.stopped) return;
    const looped = !!this.timer;
    clearInterval(this.timer);
    clearTimeout(this.nudgeTimer);
    clearTimeout(this.pushTimer);
    this.deps.core.setRunPlaces(undefined);
    for (const unsub of this.unsubs.splice(0)) unsub();
    this.save();
    this.stopped = true;
    // An idle harness ends by itself, unless it is stopped.
    const frozen = !!this.asleep || this.held.size > 0;
    killTrees(this.processes().filter((p) => frozen || p.runIds.length).map((p) => p.pid));
    if (looped && !opts.restarting && this.witnesses.any) {
      await within(this.witnesses.sync(), LAST_WORDS_MS);
      await within(this.witnesses.beat(this.beatBody("shutdown"), { now: true, timeoutMs: LAST_WORDS_MS }), LAST_WORDS_MS);
    }
    for (const held of this.held.values()) held.decide();
    this.held.clear();
    this.asleep?.end();
  }

  /** What the last helmd left behind: its harness processes, and its runs. */
  private recover(): void {
    const { core, runtime } = this.deps;
    killMarked(this.store.leftProcesses());
    const mine = core.listActiveRuns().filter((run) => run.podId === core.podId);
    this.store.sweep(new Set(mine.map((run) => run.id)));
    for (const run of mine) {
      if (core.getThread(run.threadId)?.kind === "system_internal") core.updateRunStatus(run.id, "failed", { error: "Helm was restarted during this request" });
      else this.hold(run, () => (run.status === "queued" ? runtime().run(run.id) : this.startAgain(run)));
    }
    this.settle();
  }

  /* ------------------------------ for the runtime --------------------------- */

  /**
   * Before a harness, a tool or a message goes on: waits while this pod does not know whether the run is its own.
   * False when it is not, or helmd stops.
   */
  async clear(run: AgentRun): Promise<boolean> {
    // What waited for the network or a tool may go on before the late timer does.
    this.noticeSleep();
    while (!this.stopped) {
      const wait = this.asleep?.over ?? this.held.get(run.id)?.decided;
      if (!wait) break;
      await wait;
    }
    const lost = this.lost.get(run.id);
    return !this.stopped && !(lost && outranks(lost, run));
  }

  /** The run is held still right now. */
  holds(runId: string): boolean {
    return this.held.has(runId);
  }

  /** The computer slept after `at`. */
  sleptSince(at: number): boolean {
    return this.sleptAt >= at;
  }

  /** A turn that began at `startedAt` failed. True when sleep broke it: then it starts again from its last step. */
  brokenBySleep(run: AgentRun, startedAt: number): boolean {
    if (!this.sleptSince(startedAt) || Date.now() - this.sleptAt > BROKEN_BY_SLEEP_MS) return false;
    this.startAgain(run);
    return true;
  }

  /** Start one of this pod's runs again from its last saved step. */
  startAgain(run: AgentRun): void {
    const { core, logger } = this.deps;
    const last = this.records.get(run.id)?.snapshot(true) ?? this.store.load(run.id);
    const checkpoint = last?.epoch === run.epoch ? last : undefined;
    logger.info("turn starts again from its last step", { area: "continuity", runId: run.id, epoch: run.epoch + 1, steps: checkpoint?.steps.length ?? 0 });
    core.moveRun(run.id, { podId: core.podId, epoch: run.epoch + 1 }, () => postEarlierPart(core, run, checkpoint));
  }

  /** The pod that works on this chat, when the run `before` (default: any new one) has to wait for it there. */
  podAtWork(threadId: string, before?: AgentRun): PodId | undefined {
    const active = this.deps.core.listActiveRuns().filter((run) => run.threadId === threadId);
    const older = before ? active.slice(0, active.findIndex((run) => run.id === before.id)) : active;
    return older.findLast((run) => this.waitsOrWorks(run))?.podId;
  }

  /** Not a run that some pod left behind long ago: its pod is there, or another one will go on with it. */
  waitsOrWorks(run: AgentRun): boolean {
    return run.podId === this.deps.core.podId || this.online().includes(run.podId) || this.checkpointOf(run) !== undefined || freshlyQueued(run);
  }

  /** The pod for a new run of `thread`: where it is worked on, its own computer, or the first in the owner's order that can. */
  private podFor(thread: Thread): PodId {
    const { core, computers } = this.deps;
    const atWork = this.podAtWork(thread.id);
    if (atWork && (!thread.pinnedPodId || thread.pinnedPodId === atWork)) return atWork;
    if (thread.pinnedPodId) return thread.pinnedPodId;
    const role = core.getRole(core.getDefaultRoleId() ?? thread.roleId);
    const able = role ? this.online().filter((podId) => computers.canRun(podId, role)) : [];
    return (able.length ? pickPod(core.getRunPlacement(), able, core.podId) : core.podId) as PodId;
  }

  /** Pods that can take a turn now: this one, the ones it reaches, and the ones only the Hub reaches. */
  online(): string[] {
    const registry = this.deps.core.mesh.listPods().pods.filter((pod) => pod.status !== "offline").map((pod) => pod.id);
    return [...new Set([...this.witnesses.online(), ...registry.filter((podId) => !this.witnesses.gone(podId))])];
  }

  /** For lists: every computer this pod knows, also one that only the Hub connects and that sleeps now. */
  private computers(): RunComputer[] {
    const { core } = this.deps;
    for (const podId of this.witnesses.online()) this.met.add(podId);
    const online = new Set(this.online());
    return [...new Set([...core.mesh.listPods().pods.map((pod) => pod.id as string), ...this.met])].map((podId) => ({ podId: podId as PodId, online: online.has(podId) }));
  }

  /** Tell the registry who is gone, and clients who came or went. */
  private announceComputers(): void {
    const { core, hub } = this.deps;
    for (const { id, status } of core.mesh.listPods().pods) if (id !== core.podId && status !== "offline" && this.witnesses.gone(id)) core.podGone(id);
    const computers = this.computers();
    const state = JSON.stringify(computers);
    if (this.announced !== undefined && this.announced !== state) hub.publish({ type: "run.computers", computers });
    this.announced = state;
  }

  /* --------------------------------- sleep ---------------------------------- */

  /** The Helm app: this computer is about to sleep. Resolves when the others know, or do not answer in time. */
  async sleeping(): Promise<void> {
    if (this.stopped || this.asleep) return;
    let end!: () => void;
    const over = new Promise<void>((done) => { end = done; });
    this.asleep = { ticks: 0, over, end };
    // Stopped first, then told: nobody may go on with a run while it still works here.
    this.holdAll();
    await within(this.beat({ now: true }), LAST_WORDS_MS);
  }

  /** The Helm app: this computer woke up. */
  woke(): void {
    if (this.stopped || !this.asleep) return;
    const { end } = this.asleep;
    this.asleep = undefined;
    this.afterSleep();
    end();
  }

  /** The owner does not want to wait for another computer's answer. */
  continueHere(runId: string): boolean {
    const held = this.held.get(runId);
    if (held) this.release([held]);
    return !!held;
  }

  private afterSleep(): void {
    this.sleptAt = Date.now();
    this.witnesses.woke();
    this.holdAll();
    this.deps.runtime().dropStreams();
    this.settle();
    this.nudge();
  }

  /** Stop every harness where it is, with its tools. */
  private holdAll(): void {
    const { core } = this.deps;
    if (!this.witnesses.any) return;
    this.sleptAt = Date.now();
    freezeTrees([...this.processes().map((p) => p.pid), ...this.deps.toolProcesses()]);
    this.save();
    for (const run of this.own()) this.hold(core.runs.get(run.id) ?? run);
  }

  private hold(run: AgentRun, go?: () => void): void {
    if (this.held.has(run.id)) return;
    let decide!: () => void;
    const decided = new Promise<void>((done) => { decide = done; });
    this.held.set(run.id, { run, ...(go && { go }), decided, decide });
    if (this.witnesses.any) this.sayHeld();
  }

  /** Ask the witnesses until one has answered and its ops are here; then every held run goes on, or is let go. */
  private settle(): void {
    if (!this.witnesses.any) return this.release([...this.held.values()]);
    if (this.settling) return;
    this.settling = true;
    void (async () => {
      while (this.held.size && !this.stopped && !this.asleep) {
        const answers = await this.beat({ now: true });
        const synced = await Promise.all(answers.map((a) => within(a.witness.sync().then(() => true, () => false), SYNC_TIMEOUT_MS)));
        if (this.stopped || this.asleep) break;
        if (synced.some(Boolean)) this.release([...this.held.values()]);
        else await Bun.sleep(this.deps.timing.beatMs);
      }
    })().catch((e) => this.deps.logger.warn("checking turns after sleep failed", { area: "continuity", error: errorMessage(e) }))
      .finally(() => {
        this.settling = false;
        if (this.held.size && !this.stopped && !this.asleep) this.settle();
      });
  }

  private release(held: Held[]): void {
    const { core, runtime } = this.deps;
    const mine: Held[] = [];
    for (const h of held) {
      this.held.delete(h.run.id);
      const now = core.runs.get(h.run.id);
      const lost = this.lost.get(h.run.id);
      if (now?.podId === core.podId && now.epoch === h.run.epoch && !isTerminalRunStatus(now.status) && !(lost && outranks(lost, now))) mine.push(h);
      else runtime().drop(h.run.id);
    }
    // Only now: a harness that has a lost run was killed above.
    const still = (runIds: string[]) => runIds.some((id) => this.held.has(id));
    thawTrees(this.processes().filter((p) => !still(p.runIds)).map((p) => p.pid));
    if (!this.held.size) thawTrees(this.deps.toolProcesses());
    for (const h of held) h.decide();
    if (this.witnesses.any) this.sayHeld();
    for (const h of mine) h.go?.();
  }

  /** Event for clients: the runs held still. */
  heldEvent(): Extract<HelmStreamEvent, { type: "run.checking" }> {
    return { type: "run.checking", runIds: [...this.held.values()].map((h) => h.run.id) };
  }

  private sayHeld(): void {
    this.deps.hub.publish(this.heldEvent());
  }

  private processes(): { pid: number; runIds: string[] }[] {
    return this.deps.runtime().harnessProcesses();
  }

  /* --------------------------------- beats ---------------------------------- */

  private get tickMs(): number {
    return Math.min(1000, this.deps.timing.beatMs / 2, this.deps.timing.gapMs / 4);
  }

  private tick(): void {
    const now = Date.now();
    this.noticeSleep();
    this.lastTick = now;
    if (this.asleep && ++this.asleep.ticks * this.tickMs > WOKE_ANYWAY_MS) this.woke();
    if (now - this.lastHousekeeping > HOUSEKEEPING_MS) {
      this.lastHousekeeping = now;
      this.witness.prune();
      this.store.sweep(new Set(this.own().map((run) => run.id)));
      this.deps.computers.publish();
    }
    if (now - this.lastBeat >= (this.busy(now) ? this.deps.timing.beatMs : this.deps.timing.idleBeatMs)) this.round();
  }

  /** A timer that comes much too late: nothing ran here meanwhile. */
  private noticeSleep(): void {
    const late = Date.now() - this.lastTick - this.tickMs;
    if (!this.timer || late <= this.deps.timing.gapMs) return;
    this.lastTick = Date.now();
    // Awake for a moment while it sleeps (macOS does that) is no reason to go on; a minute without a word is.
    if (this.asleep) {
      this.asleep.ticks = 0;
      return;
    }
    this.deps.logger.info("the computer slept", { area: "continuity", ms: late });
    this.afterSleep();
  }

  private busy(now: number): boolean {
    return now - this.lastOp < 30_000 || this.deps.watched() || this.deps.core.listActiveRuns().some((run) => this.waitsOrWorks(run));
  }

  /** Beat now, for news that should not wait. */
  private nudge(): void {
    if (this.stopped || !this.timer) return;
    this.nudgeTimer ??= setTimeout(() => {
      this.nudgeTimer = undefined;
      this.round();
    }, Math.max(50, this.lastBeat + 300 - Date.now()));
  }

  private round(): void {
    this.lastBeat = Date.now();
    this.save();
    if (!this.settling) void this.beat({});
    void this.takeOver();
  }

  private beat(opts: { now?: boolean }): Promise<Answer[]> {
    return this.witnesses.beat(this.beatBody(this.asleep ? "sleep" : undefined), { ...opts, heard: (answer) => this.onAnswer(answer) });
  }

  private beatBody(leaving?: RunBeatRequest["leaving"]) {
    const working = this.own().filter((run) => !this.lost.has(run.id)).map((run) => ({ runId: run.id, epoch: run.epoch }));
    const checkpoints = [...this.records.values()].map((r) => this.snapshot(r));
    return { podName: this.deps.podName, ...(leaving && { leaving }), working, checkpoints };
  }

  private snapshot(record: RunRecorder): RunCheckpoint {
    return record.snapshot(this.deps.core.getThread(record.of.threadId)?.pinnedPodId !== record.of.podId);
  }

  private save(): void {
    try {
      for (const record of this.records.values()) this.store.save(this.snapshot(record));
      this.store.saveProcesses(this.processes().map((p) => p.pid));
    } catch (e) {
      this.deps.logger.warn("could not save what running turns did", { area: "continuity", error: errorMessage(e) });
    }
  }

  private onAnswer(answer: Answer): void {
    if (this.stopped) return;
    for (const holder of answer.lost) this.onLost(holder);
    for (const checkpoint of answer.checkpoints) this.onCheckpoint(checkpoint);
    this.syncIfDifferent(answer);
    void this.takeOver();
  }

  /** The witness has ops this pod lacks, or the other way round. */
  private syncIfDifferent({ witness, opsCursor }: Answer): void {
    if (!opsCursor || this.settling) return;
    const own = this.deps.core.getSyncCursor();
    if (!isAhead(opsCursor, own) && !isAhead(own, opsCursor)) return;
    const state = JSON.stringify([opsCursor, own]);
    const tried = this.triedSync.get(witness.id);
    if (tried?.state === state && Date.now() - tried.at < 30_000) return; // it did not help the last time
    this.triedSync.set(witness.id, { state, at: Date.now() });
    witness.sync().catch((e) => this.deps.logger.debug("sync after a beat failed", { witness: witness.id, error: errorMessage(e) }));
  }

  /** Another pod went on with a run of ours. */
  private onLost(holder: RunHolder): void {
    const run = this.deps.core.runs.get(holder.runId);
    if (!run || run.podId !== this.deps.core.podId || isTerminalRunStatus(run.status) || !outranks(holder, run)) return;
    this.lost.set(run.id, holder);
    this.letGo(run.id, holder);
  }

  /** Stop working on a run. What it did since its last beat stays in a local file and is never shown as an answer. */
  private letGo(runId: string, to: Pick<RunHolder, "podId" | "epoch">): void {
    const record = this.records.get(runId);
    this.records.delete(runId);
    if (record) {
      const last = this.snapshot(record);
      this.given.set(runId, last);
      this.store.lost(last);
      this.deps.logger.info("another computer went on with this turn", { area: "continuity", runId, podId: to.podId, epoch: to.epoch });
    }
    const held = this.held.get(runId);
    if (held) this.release([held]);
    else this.deps.runtime().drop(runId);
  }

  /* --------------------------------- events --------------------------------- */

  private own(): AgentRun[] {
    const { core } = this.deps;
    return core.listActiveRuns().filter((run) => run.podId === core.podId && core.getThread(run.threadId)?.kind !== "system_internal");
  }

  private onCoreEvent(e: HelmStreamEvent): void {
    if (e.type !== "run.started" && e.type !== "run.updated" && e.type !== "run.finished") return;
    const { core } = this.deps;
    const { run } = e;
    const lost = this.lost.get(run.id);
    if (lost && !outranks(lost, run)) this.lost.delete(run.id);
    if (isTerminalRunStatus(run.status)) {
      for (const map of [this.records, this.shown, this.lost, this.given, this.goneSince]) map.delete(run.id);
      this.store.drop(run.id);
      const held = this.held.get(run.id);
      if (held) this.release([held]);
      return;
    }
    if (run.podId !== core.podId) {
      if (this.records.has(run.id) || this.held.has(run.id)) this.letGo(run.id, run);
      const checkpoint = this.witness.checkpoint(run.id);
      if (checkpoint) this.show(checkpoint);
      return;
    }
    this.shown.delete(run.id);
    this.given.delete(run.id);
    if (run.status === "queued" || this.records.get(run.id)?.of.epoch === run.epoch || core.getThread(run.threadId)?.kind === "system_internal") return;
    this.records.set(run.id, new RunRecorder({ runId: run.id, threadId: run.threadId, podId: run.podId, epoch: run.epoch }));
    this.save();
    this.nudge();
  }

  private onLiveEvent(e: Extract<HelmStreamEvent, { type: "message.delta" | "message.tool_call" }>): void {
    const record = this.records.get(e.runId);
    if (!record?.add(e)) return;
    // On disk before the tool does anything, so that a crash cannot hide that it had started.
    this.save();
    this.nudge();
  }

  private onOp(entry: OpLogEntry, origin: "local" | "remote"): void {
    this.lastOp = Date.now();
    if (entry.payload.table === "agent_runs") {
      const { epoch, pod_id, status } = (entry.payload.fields ?? {}) as { epoch?: number; pod_id?: PodId; status?: AgentRun["status"] };
      this.witness.learn({ runId: entry.entityId as AgentRun["id"], epoch: epoch ?? 1, podId: pod_id ?? entry.podId }, status);
    }
    // The agent changed: say with the next tick whether this pod can run it.
    if (entry.payload.table === "agent_roles") this.lastHousekeeping = 0;
    if (origin !== "local" || !this.timer) return;
    this.pushTimer ??= setTimeout(() => {
      this.pushTimer = undefined;
      void this.witnesses.sync();
    }, Math.min(500, this.deps.timing.beatMs));
  }

  /* ------------------------------ other pods' runs --------------------------- */

  private onCheckpoint(checkpoint: RunCheckpoint): void {
    if (checkpoint.podId !== this.deps.core.podId && this.witness.record(checkpoint)) this.show(checkpoint);
  }

  /** Let this pod's clients see another pod's turn as it goes. */
  private show(checkpoint: RunCheckpoint): void {
    const { core, hub } = this.deps;
    const run = core.runs.get(checkpoint.runId);
    // Not before the move is here as well: until then the run looks like somebody else's.
    if (!run || run.podId !== checkpoint.podId || run.epoch !== checkpoint.epoch || isTerminalRunStatus(run.status)) return;
    const before = this.shown.get(run.id);
    if (before?.epoch === checkpoint.epoch && before.rev >= checkpoint.rev) return;
    this.shown.set(run.id, checkpoint);
    for (const event of liveDifference(before, checkpoint)) {
      if (event.type === "message.tool_call" || !core.threads.getMessage(event.messageId)) hub.publish(event);
    }
  }

  /** What other pods stream now, for a client that comes in the middle. */
  liveMessages(): LiveMessage[] {
    return [...this.shown.values()].flatMap(({ threadId, runId, steps }) => {
      const messages = new Map<string, LiveMessage>();
      for (const step of steps) {
        let message = messages.get(step.messageId);
        if (!message) messages.set(step.messageId, message = { threadId, runId, messageId: step.messageId, text: "", tools: [] });
        if (step.kind === "tool") message.tools.push({ at: message.text.length, call: step.call });
        else if (!this.deps.core.threads.getMessage(step.messageId)) message.text += step.text;
      }
      return [...messages.values()].filter((m) => m.text || m.tools.length);
    });
  }

  /** `POST /api/mesh/runs/beat`: this pod is the witness. */
  answerBeat(beat: RunBeatRequest): RunBeatResponse {
    const { core } = this.deps;
    const before = new Map(beat.checkpoints.map((c) => [c.runId as string, this.witness.checkpoint(c.runId)?.rev]));
    const answer = this.witness.beat(beat);
    for (const c of beat.checkpoints) if (this.witness.checkpoint(c.runId) === c && before.get(c.runId) !== c.rev) this.show(c);
    if (beat.leaving) this.nudge();
    // It cannot have missed a pod for longer than it was awake itself.
    return { ...answer, pods: this.witnesses.ownPods(), opsCursor: core.getSyncCursor() };
  }

  /** `POST /api/mesh/runs/claim`: this pod is the witness. */
  answerClaim(claim: RunClaimRequest): RunClaimResponse {
    const run = this.deps.core.runs.get(claim.runId);
    if (run) {
      const mine = run.podId === this.deps.core.podId && !this.asleep && !this.held.has(run.id) && !this.lost.has(run.id);
      if (mine || isTerminalRunStatus(run.status) || outranks(run, claim)) return { ok: false, holder: { runId: run.id, epoch: run.epoch, podId: run.podId } };
    }
    return this.witness.claim(claim);
  }

  /* -------------------------------- takeover -------------------------------- */

  private async takeOver(): Promise<void> {
    if (this.stopped || this.asleep || this.held.size || !this.timer) return;
    const { core } = this.deps;
    this.announceComputers();
    if (this.taking) return;
    this.taking = true;
    try {
      /** Chats with a run that stays where it is: what came after it has to wait as well. */
      const waiting = new Set<string>();
      for (const run of core.listActiveRuns()) {
        const holder = this.lost.get(run.id) ?? { runId: run.id, epoch: run.epoch, podId: run.podId };
        if (holder.podId === core.podId || waiting.has(run.threadId)) continue;
        if (!(await this.takeRun(run, holder))) waiting.add(run.threadId);
      }
    } catch (e) {
      this.deps.logger.warn("taking over turns failed", { area: "continuity", error: errorMessage(e) });
    } finally {
      this.taking = false;
    }
  }

  /** The newest checkpoint of `run`, if it is from its present holder. */
  private checkpointOf(run: AgentRun): RunCheckpoint | undefined {
    return [this.witness.checkpoint(run.id), this.given.get(run.id)].find((c) => c?.epoch === run.epoch && c.podId === run.podId);
  }

  private async takeRun(run: AgentRun, holder: RunHolder): Promise<boolean> {
    const { core, computers, logger } = this.deps;
    const role = core.getRole(run.agentId);
    const thread = core.getThread(run.threadId);
    if (!role || !thread || thread.kind === "system_internal") return false;
    if (!this.witnesses.gone(holder.podId)) {
      this.goneSince.delete(run.id);
      return false;
    }
    const since = this.goneSince.get(run.id) ?? Date.now();
    this.goneSince.set(run.id, since);
    // A newer checkpoint than the row: the move that led to it is not here yet, and neither is what was stored with it.
    if ((this.witness.checkpoint(run.id)?.epoch ?? 0) > run.epoch) {
      await this.witnesses.sync();
      return false;
    }
    const checkpoint = this.checkpointOf(run);
    // Nobody knows what it did: only its own computer can go on.
    if (!checkpoint && !freshlyQueued(run)) return false;
    const kept = thread.pinnedPodId ? thread.pinnedPodId !== core.podId : checkpoint?.movable === false;
    if (kept || !computers.canRun(core.podId, role)) return false;
    // The first in the owner's order goes at once, the next ones only if it does not.
    const rank = this.rank(this.online().filter((podId) => podId !== holder.podId && computers.canRun(podId, role)));
    if (Date.now() - since < rank * 5 * this.deps.timing.beatMs) return false;

    // The log knows runs that ended or moved, also when a restarted Hub has forgotten them.
    await within(this.witnesses.sync(), SYNC_TIMEOUT_MS);
    const unchanged = () => {
      const now = core.runs.get(run.id);
      return !this.stopped && !this.asleep && now?.epoch === run.epoch && now.podId === run.podId && !isTerminalRunStatus(now.status);
    };
    if (!unchanged()) return false;
    const claim = { runId: run.id, podId: core.podId, epoch: Math.max(holder.epoch, run.epoch) + 1 };
    const answer = await this.witnesses.claim(claim);
    if (!answer?.ok || !unchanged()) return false;
    this.goneSince.delete(run.id);
    logger.info("going on with a turn of another computer", { area: "continuity", runId: run.id, from: holder.podId, epoch: claim.epoch, steps: checkpoint?.steps.length ?? 0 });
    core.moveRun(run.id, claim, () => postEarlierPart(core, run, checkpoint));
    this.nudge();
    return true;
  }

  /** This pod's place in the owner's order among `able`. */
  private rank(able: string[]): number {
    const { core } = this.deps;
    const placement = core.getRunPlacement();
    let left = able;
    for (let place = 0; left.length; place++) {
      const first = pickPod(placement, left);
      if (first === core.podId) return place;
      left = left.filter((podId) => podId !== first);
    }
    return 0;
  }
}
