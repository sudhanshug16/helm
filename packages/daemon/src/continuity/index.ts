import { settingKeyOfOp, type HelmCore } from "@helm/core";
import {
  CLAIM_EPOCHS,
  holdKey,
  IDLE_BEAT_MS,
  idTime,
  isTerminalRunStatus,
  LATE_MS,
  MAX_UNSENT_FILES,
  mergeCheckpoint,
  NOBODY,
  orderFromLive,
  outranks,
  pickPod,
  POD_SILENT_MS,
  RUN_HUB_LEFT_PREFIX,
  RUN_PLACEMENT_SETTING_KEY,
  RUN_BEAT_MS,
  sameHold,
  sanitizeDisplayName,
  sanitizeInlineError,
  SLEEP_GAP_MS,
  toolValueBudget,
  type AgentRole,
  type AgentRun,
  type HelmStreamEvent,
  type HubAgentMode,
  type LiveMessage,
  type OpLogEntry,
  type PodId,
  type RunBeatRequest,
  type RunBeatResponse,
  type RunCheckpoint,
  type RunClaimRequest,
  type RunComputer,
  type RunHolder,
  type Thread,
  type UnsentFile,
} from "@helm/protocol";
import { HARNESS_LABEL, hubSupportsHarness, type Harness, type HarnessLoginError } from "../acp/access";
import { LIVE_TOOL_BUDGET_CHARS, type AgentRuntime } from "../agents/runtime";
import { finalizeCancelledToolCalls } from "../agents/tool-call-stream";
import { isAhead } from "../mesh/sync-manager";
import type { SecretRequestManager } from "../secrets/secret-requests";
import type { EventHub } from "../stream/event-hub";
import { errorMessage, type Logger } from "../util/log";
import { growing, pause, systemClock, within, type Clock } from "./clock";
import { triedPair, type Computers } from "./computers";
import { podBefore, podItCameFrom, postEarlierPart } from "./earlier-part";
import { HubLink, type BeatBody, type RunHub } from "./hub-link";
import { ProcessSignals, type Signals } from "./processes";
import { liveDifference, RunRecorder } from "./recorder";
import type { CheckpointStore } from "./store";

export interface RunTiming {
  beatMs: number;
  idleBeatMs: number;
  /** Silence after which a pod counts as gone. */
  silentMs: number;
  /** A timer this late means that the computer slept. */
  gapMs: number;
  /** A turn with a due time begins at most this long after it. */
  lateMs: number;
}

/** `HELM_RUN_TIMING={"beatMs":200,…}` shortens these for simulations. */
export function runTiming(env: Record<string, string | undefined>, given: Partial<RunTiming> = {}): RunTiming {
  return {
    beatMs: RUN_BEAT_MS, idleBeatMs: IDLE_BEAT_MS, silentMs: POD_SILENT_MS, gapMs: SLEEP_GAP_MS, lateMs: LATE_MS,
    ...(env.HELM_RUN_TIMING ? JSON.parse(env.HELM_RUN_TIMING) as Partial<RunTiming> : {}),
    ...given,
  };
}

/** A run held still: its processes are stopped until the Hub has said whether the run is still this pod's. */
interface Held {
  run: AgentRun;
  /** Clients were told. Not for one that waits only for the Hub's next answer. */
  said: boolean;
  /** Starts the run, for one that was not running in this process. */
  go?: () => void;
  /** `stops` when it was told to stand still. Only what the Hub says to a question from after that lets it go on. */
  since: number;
  decided: Promise<void>;
  decide: () => void;
}

/** Without a word from the Helm app that the computer woke up, this much time awake says it too. */
const WOKE_ANYWAY_MS = 60_000;
/** A turn that fails this soon after it was let go on broke because it had stood still (its connections are gone). */
const BROKEN_BY_SLEEP_MS = 3 * 60_000;
/** A queued run older than this was left behind: nobody wants its answer any more, so no pod takes it. */
const QUEUED_FRESH_MS = 24 * 3_600_000;
const HOUSEKEEPING_MS = 60_000;
const SYNC_TIMEOUT_MS = 20_000;
const LAST_WORDS_MS = 1_500;
/** The last word says which files stay behind, if that is known this soon. */
const LOOK_MS = 300;
/** A helmd that stops waits this long for the files its turns wrote. */
const LAST_FILES_MS = 5_000;
/** During a turn, what a step wrote goes up this long after it, but no more often than that. */
const FILES_AFTER_STEP_MS = 1_000;
const FILES_EVERY_MS = 5_000;
/** How long a turn waits for files that its first computer sends while it goes to sleep. */
const FILES_WAIT_MS = 10_000;

/** The synced Cloud folder of this pod. */
export interface SyncedFiles {
  /** What changed here and is not at the Hub yet. Empty when the folder does not sync. `fresh`: always scan disk. */
  unsent(opts?: { fresh?: boolean }): Promise<UnsentFile[]>;
  /** Sync now, with the secrets. Resolves when everything but large files is through. */
  sync(): Promise<unknown>;
  /** Whether the file is here as the other pod had it. */
  has(file: UnsentFile): boolean;
}

/**
 * Turns that outlive their computer (the contract is in `@helm/protocol` `run-continuity.ts`). While this pod works it
 * tells the Hub what it did; when another pod sleeps, stops or falls silent, the Hub lets this one go on with its turns;
 * and after it slept or was cut off itself, its turns stay stopped until the Hub has said which are still its own.
 * Running turns stays the runtime's business: this only moves runs, holds them and lets them go.
 */
export class RunContinuity {
  private readonly link: HubLink;
  /** Other pods' runs, as the Hub told them. */
  private readonly theirs = new Map<string, RunCheckpoint>();
  /** This pod's runs, as they go. */
  private readonly records = new Map<string, RunRecorder>();
  /** Other pods' runs, as far as this pod's clients were shown them. */
  private readonly shown = new Map<string, RunCheckpoint>();
  private readonly held = new Map<string, Held>();
  /** Processes that are stopped. Each one is continued or killed by `thaw` or `stop`. */
  private readonly frozen = new Set<number>();
  /** Runs the Hub gave to another pod, while their row here still says they are ours. */
  private readonly lost = new Map<string, RunHolder>();
  /** What those runs had done here, should the other pod never start. */
  private readonly given = new Map<string, RunCheckpoint>();
  /** Runs of ours that somebody claims, by the Hub's last answer. */
  private claimed: readonly RunHolder[] = [];
  /** Runs this pod asks for right now. */
  private readonly claims = new Set<RunHolder["runId"]>();
  /** Runs this pod could not take, and when to look again. `holder`: who has the run or claims it, as the Hub said. */
  private readonly refused = new Map<string, { until: number; holder?: RunHolder }>();
  /** Runs whose computer works on without the Hub, so that nobody gets them while it is away. */
  private readonly kept = new Map<string, PodId>();
  /** Runs that ended here since the Hub last answered. */
  private readonly ended = new Map<string, RunBeatRequest["ended"][number] & { at: number }>();
  /** Runs that another pod sent here. */
  private readonly sent = new Set<string>();
  private readonly goneSince = new Map<string, number>();
  private triedSync?: { state: string; at: number };
  /** Pods that were online since this one started, by what the Hub said. */
  private readonly met = new Set<string>();
  /** The computers clients know, as JSON. */
  private announced?: string;
  /** What `leads` said last. */
  private led?: boolean;
  private ledHub?: boolean;
  private readonly unsubs: (() => void)[] = [];
  /** Cancels the next tick. */
  private timer?: () => void;
  private nudgeTimer?: () => void;
  private pushTimer?: () => void;
  private filesTimer?: () => void;
  private lastTick: number;
  private network?: string;
  private watched = "";
  private watchedAt = 0;
  private lastBeat = 0;
  /** When something was last said in a chat or a run began, moved or ended. */
  private lastNews = 0;
  private lastHousekeeping = 0;
  private sleptAt = 0;
  private stops = 0;
  /** The Helm app said that the computer goes to sleep, and not yet that it woke up. */
  private asleep?: { ticks: number; over: Promise<void>; end: () => void };
  /** Files in the Cloud folder that only this pod has. */
  private unsent: UnsentFile[] = [];
  private sending?: Promise<void>;
  private sendNext?: Promise<void>;
  private sendAll = false;
  private filesAt = 0;
  /** For runs that came from another pod: what it had not sent, and until when that may still come. */
  private readonly behind = new Map<string, { files: UnsentFile[]; until: number }>();
  /** Runs that their agent cannot finish here, and the pod that can. */
  private readonly waits = new Map<string, PodId>();
  /** Runs the owner let go on without an answer, and when that was last asked. */
  private readonly freed = new Set<string>();
  private freedAt = 0;
  /** Runs that were stopped here or while helmd was started again, until somebody has written down what they did. */
  private readonly cancelled = new Map<string, { run: AgentRun; checkpoint: RunCheckpoint; at: number }>();
  /** When each run that was held went on. */
  private readonly wentOn = new Map<string, number>();
  private settling = false;
  private taking = false;
  private takingDone?: Promise<void>;
  private stopped = false;

  constructor(private readonly deps: {
    core: HelmCore;
    hub: EventHub;
    logger: Logger;
    podName: string;
    store: CheckpointStore;
    runtime: () => AgentRuntime;
    computers: Computers;
    /** The Hub, while data syncs with it. */
    runHub: () => RunHub | undefined;
    /** Some computer of the owner is on a Hub, also when this one cannot reach it. */
    hubSetUp: () => boolean;
    /** `leads` changed. */
    onLeads?: () => void;
    /** Processes that tools started, next to the harnesses, and the run each one works for. None: somebody else started it. */
    toolProcesses: () => { pid: number; runId?: string }[];
    files: SyncedFiles;
    /** The addresses of this computer, to notice that it is on another network. */
    network?: () => string;
    /** What was asked of the Hub before may never be answered. */
    dropRequests?: () => void;
    forms: Pick<SecretRequestManager, "asks" | "answers" | "setForeign" | "receive">;
    /** False while startup harness probing is still running, so this pod does not claim unverified ACP turns. */
    harnessesReady?: () => boolean;
    /** Wait for startup harness probing to finish before running an ACP turn here. */
    ensureHarnessesReady?: () => Promise<boolean>;
    /** Called when a harness login is found missing on this pod so other pods stop routing to it. */
    onHarnessUnavailable?: (harness: Harness) => Promise<void> | void;
    /** Hub connection and AI-account mode, for actionable sign-in guidance when no computer can run a turn. */
    hubAccess?: () => { connected: boolean; mode: HubAgentMode };
    timing: RunTiming;
    clock?: Clock;
    signals?: Signals;
  }) {
    const clock = deps.clock ?? systemClock;
    this.clock = growing(clock, deps.timing.silentMs + deps.timing.gapMs);
    this.signals = deps.signals ?? new ProcessSignals((marks) => deps.store.saveProcesses(marks));
    this.lastTick = this.now;
    this.link = new HubLink({
      podId: deps.core.podId, hub: deps.runHub, silentMs: deps.timing.silentMs, beatMs: deps.timing.beatMs, logger: deps.logger,
      clock: this.clock, wall: () => clock.now(), memory: deps.store,
      leaves: () => { if (!this.stopped) deps.core.settings.set(RUN_HUB_LEFT_PREFIX + deps.core.podId, new Date(clock.now()).toISOString()); },
      moving: () => this.claimed.length > 0 || this.lost.size > 0,
      body: () => this.beatBody(), heard: (answer, sentAt) => this.onAnswer(answer, sentAt),
    });
  }

  private readonly clock: Clock;
  private readonly signals: Signals;

  /** Only grows. `sleptSince` and `brokenBySleep` go by it. */
  get now(): number {
    return this.clock.now();
  }

  /* ------------------------------- lifecycle ------------------------------- */

  /** `loop`: beat and take over. Without it (tests) only this pod's own runs are looked after. */
  start(loop: boolean): void {
    const { core, hub } = this.deps;
    this.unsubs.push(
      core.subscribe((e, remote) => this.onCoreEvent(e, remote)),
      hub.subscribe(({ event }) => {
        if (event.type === "message.delta" || event.type === "message.tool_call") this.onLiveEvent(event);
      }),
      core.oplog.subscribe((entry, origin) => this.onOp(entry, origin)),
    );
    this.link.look();
    core.setRunPlaces({ pick: (thread, { here }) => this.podFor(thread, here), computers: () => this.computers() });
    this.led = this.leads();
    this.ledHub = this.leads("hub");
    this.recover();
    if (!loop) return;
    this.lastTick = this.now;
    this.tickAgain();
    this.nudge();
  }

  /**
   * `restarting`: helmd comes back in a moment and goes on itself. Otherwise the harnesses are killed first, and then
   * the others hear that this pod's runs are free.
   */
  async stop(opts: { restarting?: boolean } = {}): Promise<void> {
    if (this.stopped) return;
    const looped = !!this.timer;
    this.timer?.();
    this.nudgeTimer?.();
    this.pushTimer?.();
    this.filesTimer?.();
    this.deps.core.setRunPlaces(undefined);
    for (const unsub of this.unsubs.splice(0)) unsub();
    this.save();
    this.stopped = true;
    // An idle harness ends by itself. Nothing may stay stopped.
    this.signals.kill([...new Set([...this.processes().filter((p) => p.runIds.length).map((p) => p.pid), ...this.frozen])]);
    this.signals.end();
    if (looped && !opts.restarting && this.link.answers) {
      // Say goodbye first so a quick kill (like quitting the desktop app) does not leave other computers waiting 45 s.
      await within(this.clock, this.look(true), LOOK_MS);
      const files = this.sendFiles(true);
      const told = this.unsent.length;
      await within(this.clock, Promise.all([this.link.beat({ now: true, timeoutMs: LAST_WORDS_MS }), this.syncOps()]), LAST_WORDS_MS);
      await within(this.clock, files, LAST_FILES_MS);
      if (told !== this.unsent.length) await within(this.clock, this.link.beat({ now: true, bare: true, timeoutMs: LAST_WORDS_MS }), LAST_WORDS_MS);
    }
    for (const held of this.held.values()) held.decide();
    this.held.clear();
    this.asleep?.end();
    this.asleep = undefined;
    this.link.end();
  }

  /** Exchange ops with the Hub. False when that failed. */
  private syncOps(): Promise<boolean> {
    return within(this.clock, this.link.sync().then(() => true), SYNC_TIMEOUT_MS).then(Boolean, (e) => {
      this.deps.logger.debug("exchanging ops with the Hub failed", { area: "continuity", error: errorMessage(e) });
      return false;
    });
  }

  /** What the last helmd left behind: its processes, and its runs. */
  private recover(): void {
    const { core, runtime, store } = this.deps;
    this.signals.killMarked(store.leftProcesses());
    const mine = core.listActiveRuns().filter((run) => run.podId === core.podId);
    store.sweep(new Set(mine.map((run) => run.id)));
    for (const run of mine) {
      if (core.getThread(run.threadId)?.kind === "system_internal") core.updateRunStatus(run.id, "failed", { error: "Helm was restarted during this request" });
      else this.hold(run, { go: () => (run.status === "queued" ? runtime().run(run.id) : this.goOnAfterRestart(run)), quiet: true });
    }
    this.settle();
  }

  /**
   * What a turn does is on disk from its first moment. One without that began in a Helm that did not keep it, or the file
   * is gone: nobody knows what it did, so it is not done again.
   */
  private goOnAfterRestart(run: AgentRun): void {
    if (this.deps.store.load(run.id)?.epoch === run.epoch) return this.startAgain(run);
    this.deps.core.updateRunStatus(run.id, "failed", { epoch: run.epoch, error: "Helm was restarted in the middle of this turn, and what it had done so far is not known. Look before you ask for it again." });
  }

  /* ------------------------------ for the runtime --------------------------- */

  /**
   * Before a harness, a tool or a message goes on: waits while this pod does not know whether the run is its own.
   * False when it is not, or helmd stops.
   */
  async clear(run: AgentRun): Promise<boolean> {
    // What waited for the network or a tool may go on before the late timer does.
    this.noticeSleep();
    this.noticeCut();
    while (!this.stopped) {
      // It would be handed to a harness that is stopped for another turn.
      const pid = this.frozen.size ? this.deps.runtime().harnessProcessFor(run) : undefined;
      if (pid !== undefined && this.frozen.has(pid)) this.hold(run);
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

  /** The Hub already gave this run to another computer, while our local row still shows the old hold. */
  hasLost(run: Pick<AgentRun, "id" | "epoch" | "podId">): boolean {
    const lost = this.lost.get(run.id);
    return !!lost && outranks(lost, run);
  }

  /** The Hub did not answer the last time it was asked: nothing should wait for it that can do without. */
  get hubSilent(): boolean {
    return this.link.silent;
  }

  /** The computer slept after `at`. */
  sleptSince(at: number): boolean {
    return this.sleptAt >= at;
  }

  /** A turn that began at `startedAt` failed. True when standing still broke it: then it starts again from its last step. */
  brokenBySleep(run: AgentRun, startedAt: number): boolean {
    const wentOn = Math.max(this.sleptAt, this.wentOn.get(run.id) ?? 0);
    if (wentOn < startedAt || this.now - wentOn > BROKEN_BY_SLEEP_MS) return false;
    this.startAgain(run);
    return true;
  }

  /** Start one of this pod's runs again from its last saved step. One that is held waits until it is let go. */
  startAgain(run: AgentRun): void {
    if (this.lost.has(run.id)) return;
    const held = this.held.get(run.id);
    if (held) {
      held.go = () => this.startAgain(run);
      return;
    }
    // The Hub must hear of the new epoch first: else somebody else could get the run meanwhile.
    if (!this.link.free && !this.freed.has(run.id)) return void this.startAfterClaim(run);
    this.startNow(run);
  }

  private async startAfterClaim(run: AgentRun): Promise<void> {
    if (await this.claim(run, run, (epoch) => this.startNow(run, epoch), () => !this.held.has(run.id))) return;
    if (!this.hasStill(run) || this.lost.has(run.id)) return;
    this.hold(run);
    this.startAgain(run);
    await pause(this.clock, this.deps.timing.beatMs);
    this.settle();
  }

  /** The row has not changed hands since `run` was read. */
  private hasStill(run: AgentRun): boolean {
    if (this.stopped) return false;
    const now = this.deps.core.runs.get(run.id);
    return now?.epoch === run.epoch && now.podId === run.podId && !isTerminalRunStatus(now.status);
  }

  private startNow(run: AgentRun, epoch = run.epoch + 1): void {
    const { core, logger } = this.deps;
    const last = this.records.get(run.id)?.snapshot() ?? this.deps.store.load(run.id);
    const checkpoint = last?.epoch === run.epoch ? last : undefined;
    logger.info("turn starts again from its last step", { area: "continuity", runId: run.id, epoch, steps: checkpoint?.steps.length ?? 0 });
    core.moveRun(run.id, { podId: core.podId, epoch, progressed: madeProgress(checkpoint) }, () => postEarlierPart(core, run, checkpoint));
  }

  /** The last turn of this chat before `run` (default: before a new one) that some pod works on, or will. */
  runBefore({ id, threadId }: { id?: AgentRun["id"]; threadId: string }): AgentRun | undefined {
    const active = this.deps.core.listActiveRuns().filter((run) => run.threadId === threadId);
    const older = id ? active.slice(0, active.findIndex((run) => run.id === id)) : active;
    return this.going(older).at(-1);
  }

  /**
   * A turn waits for a newer one that another computer works on already: the two did not know of each other, or this one
   * came back to its computer (`handBack`) and the chat went on meanwhile. They may be doing the same, and nothing tells
   * them apart. The newer one does not wait, for it found no older one at work.
   */
  waitsForNewer({ id, threadId }: AgentRun): boolean {
    const { core } = this.deps;
    const active = core.listActiveRuns().filter((run) => run.threadId === threadId);
    const newer = new Set(active.slice(active.findIndex((run) => run.id === id) + 1));
    return this.going(active).some((run) => newer.has(run) && run.podId !== core.podId && run.status !== "queued");
  }

  /** The turns of a chat that a new message waits behind or joins: none that was left behind (`going`), or that waits itself (`waitsForNewer`). */
  inChat(threadId: string, active = this.deps.core.listActiveRuns()): AgentRun[] {
    return this.going(active.filter((run) => run.threadId === threadId))
      .filter((run) => !(run.stays && run.status === "queued" && run.podId !== this.deps.core.podId));
  }

  /**
   * Those of `active` that no pod left behind long ago: their pod is there, or another one will go on with them.
   * `active` is in order and has all earlier turns of its chats. It is walked once, for what is true of a turn hangs on
   * the ones before it, and there can be many. A run of `NOBODY` never goes.
   */
  going(active: readonly AgentRun[]): AgentRun[] {
    const online = new Set<string>(this.online());
    const chats = new Set<string>();
    return active.filter((run) => {
      if (run.podId === NOBODY) return false;
      const goes = online.has(run.podId)
        // It may be at work, which the Hub says in a moment.
        || (run.status !== "queued" && !!this.timer && this.link.unsure(run.podId))
        // Without a Hub no turn moves.
        || (!run.stays && this.link.hears && !this.kept.has(run.id) && (this.isWanted(run, () => chats.has(run.threadId)) || this.checkpointOf(run) !== undefined || this.beganElsewhere(run)));
      if (goes) chats.add(run.threadId);
      return goes;
    });
  }

  /** Another pod went on with it already, and only the op that says so is not here yet. */
  private beganElsewhere(run: AgentRun): boolean {
    const checkpoint = this.theirs.get(run.id);
    return !!checkpoint && outranks(checkpoint, run);
  }

  /**
   * A queued turn whose answer is still wanted. What waits behind a turn that goes on is, however long that turn's
   * computer was away. So is one that a trigger started, or that somebody took from another computer or `NOBODY`: its
   * id does not say since when it waits. That it began before, elsewhere, changes nothing: what it did there is in the
   * chat, and it has not begun where it waits now.
   */
  private isWanted(run: AgentRun, behindOne: () => boolean): boolean {
    return run.status === "queued" && (run.epoch > 1 || !!run.triggerId || !!run.topic || this.now - idTime(run.id) < QUEUED_FRESH_MS || behindOne());
  }

  /** The pod for a new run of `thread`: where it is worked on, its own computer, or the first in the owner's order that can. */
  private podFor(thread: Thread, here: boolean): PodId {
    const before = this.runBefore({ threadId: thread.id });
    const atWork = before && (this.lost.get(before.id)?.podId ?? before.podId);
    if (atWork && (!thread.pinnedPodId || thread.pinnedPodId === atWork)) return atWork;
    return thread.pinnedPodId ?? this.first(thread, here);
  }

  /**
   * The first in the owner's order that can (exact harness first, then best stand-in). When none is there: `NOBODY`
   * when a Hub can give the turn away (from phone, when this pod runs no agents, or when another computer exists that
   * may come online), else this pod.
   */
  private first(thread: Thread, here: boolean): PodId {
    const { core, computers } = this.deps;
    const role = core.getRole(core.getDefaultRoleId() ?? thread.roleId);
    const pick = (podIds: string[]) => this.pickBest(thread, role, podIds, here ? core.podId : undefined);
    const now = pick(this.online());
    if (now) return now;
    const otherComputer = this.computers().some((c) => c.podId !== core.podId);
    if (this.deps.hubSetUp() && (!here || !this.runsAgents || (role && !computers.canRunAny(core.podId, role) && otherComputer))) return NOBODY;
    return this.runsAgents ? core.podId : pick(this.computers().map((c) => c.podId)) ?? core.podId;
  }

  /** Among `podIds`, pick by harness tier first (exact before stand-in, better stand-in before worse), then computer order. */
  private pickBest(thread: Thread, role: AgentRole | undefined, podIds: readonly string[], here?: PodId): PodId | undefined {
    if (!role) return undefined;
    const best = this.deps.computers.bestCandidates(podIds, role);
    return best ? this.pick(thread, best.podIds, here) : undefined;
  }

  /** The first of `podIds` for `thread`: its own first computer, the owner's order, the ones that are always on, the others. */
  private pick({ firstPodId }: Thread, podIds: readonly string[], here?: PodId): PodId | undefined {
    const { order, off } = this.deps.core.getRunPlacement();
    return pickPod({ order: firstPodId ? [firstPodId, ...order] : order, off }, podIds, here, this.deps.computers.alwaysOn()) as PodId | undefined;
  }

  private get runsAgents(): boolean {
    const { core } = this.deps;
    return !core.getRunPlacement().off.includes(core.podId);
  }

  /**
   * A fresh run of this pod: move it to another computer if this pod runs no agents or if startup harness probing
   * just revealed this pod cannot run its harness. What already worked here finishes here.
   */
  async allow(run: AgentRun, thread: Thread): Promise<boolean> {
    const { core, computers } = this.deps;
    if (!this.runsAgents && run.epoch <= 1 && this.runBefore(run)?.podId !== core.podId) {
      const to = thread.pinnedPodId ?? this.first(thread, true);
      const off = `"${sanitizeDisplayName(this.deps.podName) || "this computer"}" runs no agents (Settings › Computers)`;
      if (to === core.podId || to === NOBODY) throw new Error(thread.pinnedPodId ? `${off}, and this chat is kept on it. Choose another computer under "Run on".` : `${off}, and no other computer can take this.`);
      core.moveRun(run.id, { podId: to, epoch: run.epoch + 1, progressed: true });
      return false;
    }
    const role = core.getRole(run.agentId);
    if (role && run.epoch <= 1 && this.runBefore(run)?.podId !== core.podId) {
      const mayUseAcp = role.modelConfig.provider === "acp" || !computers.canRun(core.podId, role);
      if (mayUseAcp) {
        await this.deps.ensureHarnessesReady?.();
        const current = core.runs.get(run.id);
        if (!current || current.podId !== core.podId || current.epoch !== run.epoch || isTerminalRunStatus(current.status)) return false;
      }
      if (!thread.pinnedPodId) {
        const ownTier = computers.tierOf(core.podId, role, run.tried);
        const best = computers.bestCandidates(this.online(), role, run.tried);
        if (best && (ownTier === undefined || best.tier < ownTier)) {
          const to = this.pick(thread, best.podIds, core.podId);
          if (to && to !== core.podId) {
            core.moveRun(run.id, { podId: to, epoch: run.epoch + 1, progressed: true });
            this.nudge();
            return false;
          }
        }
        if (ownTier === undefined && !best && !run.startedAt && this.deps.hubSetUp() && this.computers().some((c) => c.podId !== core.podId)) {
          core.moveRun(run.id, { podId: NOBODY, epoch: run.epoch + 1, progressed: true });
          this.nudge();
          return false;
        }
      }
    }
    return true;
  }

  /**
   * Sign-in turned out to be missing as the turn began (nothing was done yet): stop advertising the harness here, record
   * `(this pod, failed harness)` on the run handover record so no computer+AI pair is ever tried twice, and move the turn
   * to the first other online computer with an untried exact harness (posting a note), or else fall back to the best
   * untried stand-in (including locally or on a pinned computer). When every pair is exhausted, returns `false` at once.
   */
  async handOffMissingLogin(run: AgentRun, thread: Thread, role: AgentRole, err: HarnessLoginError): Promise<boolean> {
    const { core, computers } = this.deps;
    if (!err.hubReason) await this.deps.onHarnessUnavailable?.(err.harness);
    if (!(await this.clear(run))) return false;
    const current = core.runs.get(run.id);
    if (!current || current.podId !== core.podId || current.epoch !== run.epoch || isTerminalRunStatus(current.status) || this.hasLost(current)) return false;
    const tried = [...new Set([...(current.tried ?? []), triedPair(core.podId, err.harness)])];
    if (thread.pinnedPodId === core.podId) {
      if (err.hubReason || !computers.standInKeyFor(core.podId, role, tried)) return false;
      this.records.delete(run.id);
      this.deps.store.drop(run.id);
      this.deps.logger.info("retrying pinned turn with a local stand-in after missing harness sign-in", {
        area: "continuity", runId: run.id, harness: err.harness,
      });
      core.moveRun(run.id, { podId: core.podId, epoch: run.epoch + 1, progressed: true, tried });
      this.nudge();
      return true;
    }
    const candidates = this.online().filter((podId) => podId !== core.podId && computers.canRun(podId, role, tried));
    const to = this.pick(thread, candidates, core.podId);
    if (to && to !== core.podId) {
      this.records.delete(run.id);
      this.deps.store.drop(run.id);
      const tool = HARNESS_LABEL[err.harness];
      const fromName = sanitizeDisplayName(core.podName(core.podId) ?? this.deps.podName) || "this computer";
      const toName = sanitizeDisplayName(core.podName(to)) || "another computer";
      const note = err.hubReason
        ? `${tool} could not start on ${fromName} (${sanitizeInlineError(err.message) || "unavailable"}); moved this turn to ${toName}.`
        : `${tool} is not signed in on ${fromName}; moved this turn to ${toName}.`;
      this.deps.logger.info("moved turn to another computer after missing harness sign-in", {
        area: "continuity", runId: run.id, harness: err.harness, from: core.podId, to,
      });
      core.moveRun(run.id, { podId: to, epoch: run.epoch + 1, progressed: true, tried }, () => {
        core.replyToThread(run.threadId, {
          authorType: "system",
          authorId: "helm-continuity",
          authorName: "Helm",
          runId: run.id,
          podId: core.podId,
          content: note,
        });
      });
      this.nudge();
      return true;
    }
    if (err.hubReason) return false;
    const standIn = computers.bestStandInCandidates(this.online(), role, tried);
    if (!standIn) return false;
    const standInPod = this.pick(thread, standIn.podIds, core.podId);
    if (!standInPod) return false;
    this.records.delete(run.id);
    this.deps.store.drop(run.id);
    this.deps.logger.info("falling back to stand-in after missing harness sign-in", {
      area: "continuity", runId: run.id, harness: err.harness, from: core.podId, to: standInPod, tier: standIn.tier,
    });
    core.moveRun(run.id, { podId: standInPod, epoch: run.epoch + 1, progressed: true, tried });
    this.nudge();
    return true;
  }

  /** Plain-English error in Helm's words when no computer can run a harness because sign-in is missing. */
  formatMissingLoginError(err: HarnessLoginError, thread?: Thread): Error {
    if (err.hubReason) return new Error(err.message);
    const { core } = this.deps;
    const tool = HARNESS_LABEL[err.harness];
    const computer = sanitizeDisplayName(core.podName(core.podId) ?? this.deps.podName) || "this computer";
    const pinned = thread?.pinnedPodId === core.podId;
    const hub = this.deps.hubAccess?.();
    const hubAction = hubSupportsHarness(err.harness)
      ? hub?.connected && hub.mode === "never"
        ? "turn on your company's AI accounts in Settings › Company"
        : hub?.connected
          ? "add an account under AI accounts in Settings › Company"
          : "use your company's AI accounts in Settings › Company"
      : "switch models in the chat (or use your company's AI accounts in Settings › Company)";
    if (pinned) {
      return new Error(`${tool} is not signed in on ${computer}, and this chat is kept on ${computer}. Sign in to ${tool} on ${computer}, ${hubAction}, or choose another computer under "Run on" (Settings › Computers).`);
    }
    return new Error(`${tool} is not signed in on ${computer}, and no other online computer can run it. Sign in to ${tool} on ${computer}, ${hubAction}, or bring a signed-in computer online in Settings › Computers.`);
  }

  /* -------------------------- waiting for a computer -------------------------- */

  /** The agent needs the computer that had this run before. Its name, or undefined when there was none, or the run came back to it already. */
  waitForBefore(runId: string): string | undefined {
    const { core } = this.deps;
    const run = core.runs.get(runId);
    const before = run && run.podId === core.podId && !run.stays && podBefore(core, run);
    if (!before) return undefined;
    this.waits.set(run.id, before);
    return sanitizeDisplayName(core.podName(before)) || "the other computer";
  }

  /** The owner said something since: the agent decides again. */
  stayHere(runId: string): void {
    this.waits.delete(runId);
  }

  /** The agent ended its part of the turn here. True when the turn goes on where it was before, as soon as that computer is there. */
  handBack(run: AgentRun): boolean {
    const podId = this.waits.get(run.id);
    if (!podId) return false;
    this.records.delete(run.id);
    this.deps.store.drop(run.id);
    this.deps.logger.info("a turn waits for the computer it came from", { area: "continuity", runId: run.id, podId });
    this.deps.core.moveRun(run.id, { podId, epoch: run.epoch + 1, stays: true, progressed: true });
    return true;
  }

  /** Other turns of the chat that only their own computer goes on with (away or cannot be asked), or earlier turns waiting for any computer (`NOBODY`). */
  leftElsewhere(run: AgentRun): AgentRun[] {
    const active = this.deps.core.listActiveRuns().filter((r) => r.threadId === run.threadId);
    const going = new Set(this.going(active));
    const idx = active.findIndex((r) => r.id === run.id);
    return active.filter((r, i) => r.id !== run.id && r.podId !== run.podId && !going.has(r)
      && (r.podId !== NOBODY || (i < idx && !this.tooLate(r) && this.deps.core.stillWanted(r))));
  }

  /* ------------------------------ for triggers ------------------------------ */

  /** Its due time is over for so long that it must not begin any more. */
  tooLate({ dueAt, startedAt }: AgentRun): boolean {
    return !!dueAt && !startedAt && this.deps.core.clock().getTime() - Date.parse(dueAt) > this.deps.timing.lateMs;
  }

  /** `Desk.leads`. Two that do not see each other may both lead. */
  leads(among?: "hub"): boolean {
    const { podId } = this.deps.core;
    if (among === "hub" && !this.link.answers) return false;
    return (among === "hub" ? this.link.others().map((pod) => pod.podId) : this.online()).every((other) => podId <= other);
  }

  /** `Desk.decides`. */
  async decides(): Promise<"hub" | "home" | "wait"> {
    if (!this.deps.hubSetUp()) return "home";
    return this.link.answers && await this.syncOps() ? "hub" : "wait";
  }

  /** Wait for an in-flight `takeOver` sweep to finish claiming sibling waiting turns of a trigger. */
  waitTakeOver(): Promise<void> {
    return this.takingDone ?? Promise.resolve();
  }

  /** `Desk.sync`. */
  sync(): Promise<boolean> {
    return this.syncOps();
  }

  /** Pods that can take a turn now: this one, the ones the Hub hears, and the ones it reaches directly. */
  online(): string[] {
    const registry = this.deps.core.mesh.listPods().pods.filter((pod) => pod.status !== "offline" && !this.link.away(pod.id)).map((pod) => pod.id);
    return [...new Set([this.deps.core.podId, ...this.link.others().map((pod) => pod.podId), ...registry])];
  }

  /** True when Helm knows of at least one other computer besides this pod. */
  hasOtherComputers(): boolean {
    return this.computers().some((c) => c.podId !== this.deps.core.podId);
  }

  /** True when `podId` is this pod or a computer reported by the Hub or local mesh registry. */
  knowsPod(podId: string): boolean {
    return podId === this.deps.core.podId || this.met.has(podId) || this.online().includes(podId);
  }

  /** For lists: every computer this pod knows, also one that only the Hub connects and that sleeps now. */
  private computers(): RunComputer[] {
    const { core } = this.deps;
    const online = new Set(this.online());
    for (const podId of online) this.met.add(podId);
    const { off } = core.getRunPlacement();
    const alwaysOn = this.deps.computers.alwaysOn();
    return [...new Set([...core.mesh.listPods().pods.map((pod) => pod.id), ...this.met as Set<PodId>])]
      .map((podId) => ({ podId, online: online.has(podId), ...(off.includes(podId) && { off: true as const }), ...(alwaysOn.includes(podId) && { alwaysOn: true as const }) }));
  }

  /** Tell the registry who is gone, and clients who came or went. */
  announceComputers(): void {
    const { core, hub } = this.deps;
    for (const { id, status } of core.mesh.listPods().pods) if (id !== core.podId && status !== "offline" && this.link.word(id)?.leaving) core.podGone(id);
    const computers = this.computers();
    const state = JSON.stringify(computers);
    if (this.announced !== undefined && this.announced !== state) hub.publish({ type: "run.computers", computers });
    this.announced = state;
    const leads = this.leads();
    const leadsHub = this.leads("hub");
    if (leads === this.led && leadsHub === this.ledHub) return;
    this.led = leads;
    this.ledHub = leadsHub;
    this.deps.onLeads?.();
  }

  /* --------------------------------- sleep ---------------------------------- */

  /** The Helm app: this computer is about to sleep. Resolves when the Hub knows, or does not answer in time. */
  async sleeping(): Promise<void> {
    if (this.stopped || this.asleep) return;
    let end!: () => void;
    const over = new Promise<void>((done) => { end = done; });
    this.asleep = { ticks: 0, over, end };
    // Stopped first, then told: nobody may go on with a run while it still works here.
    this.holdAll();
    // All at once, for there may be no time left: the word itself says which runs ended, should it overtake the ops.
    const { asleep } = this;
    const word = async () => {
      await within(this.clock, this.look(true), LOOK_MS);
      const files = this.sendFiles(true);
      await this.link.beat({ now: true, timeoutMs: LAST_WORDS_MS });
      // For as long as the computer is still awake. Then the others need not look for them.
      const told = this.unsent.length;
      void files.then(async () => { if (!this.stopped && told !== this.unsent.length && this.asleep === asleep) await this.link.beat({ now: true, bare: true }); });
    };
    await within(this.clock, Promise.all([word(), this.syncOps()]), LAST_WORDS_MS);
  }

  /* ---------------------------------- files ---------------------------------- */

  /** What is only here. `fresh`: bypass any watcher cache and scan disk. */
  private async look(fresh = false): Promise<void> {
    this.unsent = (await this.deps.files.unsent(fresh ? { fresh: true } : undefined)).slice(0, MAX_UNSENT_FILES);
  }

  /** Send what turns wrote into the Cloud folder until now. `all`: also the secrets, and when no file is new. */
  private sendFiles(all = false): Promise<void> {
    this.sendAll ||= all;
    // The one under way may have looked already.
    if (this.sending) {
      return this.sendNext ??= this.sending.then(() => {
        this.sendNext = undefined;
        return this.sendFiles();
      });
    }
    this.filesAt = this.now;
    return this.sending = (async () => {
      if (!this.sendAll) {
        await this.look();
        if (!this.unsent.length && !this.sendAll) return;
      }
      this.sendAll = false;
      await this.deps.files.sync();
      await this.look(true);
    })().catch((e) => this.deps.logger.warn("could not send new files of the Cloud folder", { area: "continuity", error: errorMessage(e) }))
      .finally(() => { this.sending = undefined; });
  }

  /** Wait for files that the computer this run came from was still sending. */
  async bringFiles(run: AgentRun): Promise<void> {
    while (!this.stopped && this.filesBehind(run.id).length && this.now < (this.behind.get(run.id)?.until ?? 0)) {
      await within(this.clock, this.deps.files.sync().catch(() => undefined), 2_000);
      if (this.filesBehind(run.id).length) await pause(this.clock, 500);
    }
  }

  /** Files that the computer a run came from had changed, and that are not here. */
  filesBehind(runId: string): UnsentFile[] {
    const run = this.deps.core.runs.get(runId);
    // A helmd that was started again asks the Hub, which heard that computer last.
    const files = this.behind.get(runId)?.files ?? (run && run.epoch > 1 ? this.link.word(podItCameFrom(this.deps.core, run) ?? "")?.unsent : undefined) ?? [];
    return files.filter((file) => !this.deps.files.has(file));
  }

  /** The Helm app: this computer woke up. */
  woke(): void {
    if (this.stopped || !this.asleep) return;
    const { end } = this.asleep;
    this.asleep = undefined;
    this.afterSleep();
    end();
  }

  /** The owner does not want to wait for the Hub's answer, or for an offline computer to come back. */
  continueHere(runId: string): boolean {
    const held = this.held.get(runId);
    if (held) {
      this.deps.logger.info("the owner goes on with a turn here", { area: "continuity", runId });
      const all = this.sharing(held);
      this.freedAt = this.now;
      for (const h of all) this.freed.add(h.run.id);
      this.release(all, { anyway: true });
      return true;
    }
    const { core } = this.deps;
    const run = core.runs.get(runId);
    if (!run || isTerminalRunStatus(run.status) || run.podId === core.podId || run.podId === NOBODY) return false;
    if (this.online().includes(run.podId)) return false;
    if (!this.link.free) {
      if (!this.claims.has(run.id)) void this.claimOfflineRun(run);
      return true;
    }
    const latest = this.checkpointOf(run);
    this.deps.logger.info("the owner moves a waiting turn to this computer", { area: "continuity", runId, from: run.podId, epoch: run.epoch + 1 });
    core.moveRun(run.id, { podId: core.podId, epoch: run.epoch + 1, progressed: madeProgress(latest) }, () => postEarlierPart(core, run, latest));
    this.nudge();
    return true;
  }

  /** Async version for RPC: waits for the Hub claim so a race with a waking computer refuses instead of running twice. */
  async continueHereAsync(runId: string): Promise<boolean> {
    if (this.held.has(runId)) return this.continueHere(runId);
    const { core } = this.deps;
    const run = core.runs.get(runId);
    if (!run || isTerminalRunStatus(run.status) || run.podId === core.podId || run.podId === NOBODY) return false;
    if (this.online().includes(run.podId)) return false;
    if (!this.link.free) {
      if (this.claims.has(run.id)) return true;
      return this.claimOfflineRun(run);
    }
    return this.continueHere(runId);
  }

  private async claimOfflineRun(run: AgentRun): Promise<boolean> {
    const { core, logger } = this.deps;
    const asked = this.now;
    const row = { epoch: run.epoch, podId: run.podId };
    const holder = [this.lost.get(run.id), this.claimant(run)]
      .reduce<typeof row>((a, b) => (b && outranks(b, a) ? { epoch: b.epoch, podId: b.podId } : a), row);
    const from = holder.podId === core.podId && run.podId !== core.podId ? row : holder;
    if (from.podId === core.podId) return false;
    let moved = false;
    const ok = await this.claim(
      run,
      from,
      (epoch) => {
        const latest = this.checkpointOf(run);
        this.goneSince.delete(run.id);
        const word = this.link.word(from.podId);
        this.behind.set(run.id, { files: word?.unsent ?? [], until: word?.leaving ? this.now + FILES_WAIT_MS : 0 });
        logger.info("the owner moves a waiting turn to this computer", { area: "continuity", runId: run.id, from: from.podId, epoch, steps: latest?.steps.length ?? 0 });
        core.moveRun(run.id, { podId: core.podId, epoch, progressed: madeProgress(latest) }, () => postEarlierPart(core, run, latest));
        moved = true;
      },
      () => !this.online().includes(from.podId),
    );
    if (ok || moved) return true;
    // If the Hub is down or the other computer left the Hub (Rule 3), honour the owner's override at epoch + 1 (Rule 5).
    // If the Hub answered that the other computer is back or another computer took it, refuse so nothing runs twice.
    if (this.asleep || this.sleptSince(asked) || !this.hasStill(run) || this.online().includes(run.podId)) return false;
    const hubUnreachable = this.link.silent || !(await this.link.beat({ now: true, bare: true }));
    if (!this.asleep && !this.sleptSince(asked) && this.hasStill(run) && !this.online().includes(run.podId) && (hubUnreachable || this.kept.has(run.id))) {
      const latest = this.checkpointOf(run);
      this.freedAt = this.now;
      this.freed.add(run.id);
      logger.info("the owner moves a waiting turn to this computer without the Hub", { area: "continuity", runId: run.id, from: run.podId, epoch: run.epoch + 1, steps: latest?.steps.length ?? 0 });
      core.moveRun(run.id, { podId: core.podId, epoch: run.epoch + 1, progressed: madeProgress(latest) }, () => postEarlierPart(core, run, latest));
      this.nudge();
      return true;
    }
    return false;
  }

  /** `held`, and the other held turns in the same harness process: it cannot go on for one of them alone. */
  private sharing(held: Held): Held[] {
    const process = this.processOf(held.run);
    return [...this.held.values()].filter((h) => h === held || (process !== undefined && this.processOf(h.run) === process));
  }

  private processOf(run: AgentRun): number | undefined {
    return this.harnesses().find((p) => p.runIds.includes(run.id))?.pid ?? this.deps.runtime().harnessProcessFor(run);
  }

  private afterSleep(): void {
    this.sleptAt = this.now;
    this.link.slept();
    this.link.retry();
    this.deps.dropRequests?.();
    this.holdAll();
    this.deps.runtime().dropStreams();
    // At once, for the Hub may think that this pod is gone.
    if (!this.settling) void this.link.beat({ now: true, bare: true });
    this.nudge();
  }

  /** The Hub has not answered for too long: somebody else may soon go on with what runs here. */
  private noticeCut(): void {
    this.link.look();
    if (!this.timer || this.asleep) return;
    if (this.link.permits) return void (this.link.answeredSince(this.freedAt) && this.freed.clear());
    const runs = this.own().filter((run) => !this.held.has(run.id) && !this.freed.has(run.id));
    if (!runs.length) return;
    this.deps.logger.info("the Hub does not answer: turns wait", { area: "continuity", runs: runs.length });
    this.holdAll(runs);
  }

  /** Something the others should hear of soon. */
  news(): void {
    this.nudge();
  }

  /** Stop turns where they are, with their harnesses and tools, until the Hub has answered. */
  private holdAll(runs = this.own()): void {
    // Whoever says goodbye has stopped, also one that needs no answers now: the Hub may name somebody else any moment.
    if (this.link.free && !(this.asleep && this.link.connected)) return this.settle();
    this.sleptAt = this.now;
    const since = ++this.stops;
    for (const run of runs) this.hold(run).since = since;
    this.freeze();
    this.settle();
  }

  private hold(run: AgentRun, { go, quiet = false }: { go?: () => void; quiet?: boolean } = {}): Held {
    const known = this.held.get(run.id);
    if (known) return known;
    let decide!: () => void;
    const decided = new Promise<void>((done) => { decide = done; });
    const held: Held = { run, said: !quiet, ...(go && { go }), since: ++this.stops, decided, decide };
    this.held.set(run.id, held);
    if (!quiet) this.sayHeld();
    return held;
  }

  /** Ask the Hub until it has answered and its ops are here; then every held run goes on, or is let go. */
  private settle(): void {
    if (this.asleep || this.settling || !this.held.size) return;
    if (this.link.free) return this.release([...this.held.values()], { anyway: true });
    this.settling = true;
    const waits = () => this.held.size > 0 && !this.stopped && !this.asleep;
    void (async () => {
      while (waits()) {
        // Meanwhile the computer may sleep and wake, or a turn be let go and held again: then the answer is too old.
        const asked = this.stops;
        // In this order: an op may say what the Hub knew only before it was started again.
        const heard = await this.link.beat({ now: true, bare: true }) && await this.syncOps();
        if (!waits()) return;
        // The Hub was turned off meanwhile, or nobody else is there.
        if (this.link.free) return this.release([...this.held.values()], { anyway: true });
        if (heard && this.link.permits) this.release([...this.held.values()].filter((h) => this.sharing(h).every(({ since }) => since <= asked)));
        const silent = [...this.held.values()].filter((h) => !h.said);
        for (const h of silent) h.said = true;
        if (silent.length) this.sayHeld();
        if (this.held.size) await pause(this.clock, heard ? Math.min(this.deps.timing.beatMs, 500) : this.deps.timing.beatMs);
      }
    })().catch((e) => this.deps.logger.warn("checking turns with the Hub failed", { area: "continuity", error: errorMessage(e) }))
      .finally(() => {
        this.settling = false;
        if (waits()) this.settle();
      });
  }

  /** Let runs go on that are still this pod's, and drop the others. One that somebody claims waits, unless `anyway`. */
  private release(held: Held[], { anyway = false } = {}): void {
    const { core, runtime } = this.deps;
    const done: Held[] = [];
    const mine: Held[] = [];
    try {
      for (const h of held) {
        const now = core.runs.get(h.run.id);
        const lost = this.lost.get(h.run.id);
        const ours = now?.podId === core.podId && now.epoch === h.run.epoch && !isTerminalRunStatus(now.status) && !(lost && outranks(lost, now));
        if (ours && !anyway && this.claimant(now)) continue;
        this.held.delete(h.run.id);
        done.push(h);
        if (ours) {
          mine.push(h);
          this.wentOn.set(h.run.id, this.now);
        }
        else runtime().drop(h.run.id);
      }
    } finally {
      // Only now: a harness that has a lost run was killed above.
      this.thaw();
      for (const h of done) h.decide();
      if (done.some((h) => h.said)) this.sayHeld();
    }
    for (const h of mine) h.go?.();
    if (mine.length && this.deps.forms.asks().some(({ request: { runId } }) => mine.some((h) => h.run.id === runId))) this.nudge();
  }

  /** Stop the processes of held runs, with their tools. */
  private freeze(): void {
    if (!this.held.size) return;
    const working = () => this.processes().filter((p) => p.runIds.some((id) => this.held.has(id)));
    // First the turns that share a process with one of them, for those may have tools elsewhere.
    for (const id of working().flatMap((p) => p.runIds)) {
      const run = this.deps.core.runs.get(id);
      if (run) this.hold(run);
    }
    const pids = working().map((p) => p.pid).filter((pid) => !this.frozen.has(pid));
    if (!pids.length) return;
    for (const pid of pids) this.frozen.add(pid);
    this.signals.freeze(pids);
  }

  /** Rule 6: a process stays stopped only for a held run that works in it. */
  private thaw(): void {
    const keep = new Set(this.processes().filter((p) => p.runIds.some((id) => this.held.has(id))).map((p) => p.pid));
    const free = [...this.frozen].filter((pid) => !keep.has(pid));
    for (const pid of free) this.frozen.delete(pid);
    if (free.length) this.signals.thaw(free);
  }

  /** Event for clients: the runs held still. */
  heldEvent(): Extract<HelmStreamEvent, { type: "run.checking" }> {
    return { type: "run.checking", runIds: [...this.held.values()].flatMap((h) => (h.said ? [h.run.id] : [])) };
  }

  private sayHeld(): void {
    this.deps.hub.publish(this.heldEvent());
  }

  /** So that they can be stopped at once after a sleep, and are killed when helmd is. Tools come and go, so this looks again with every beat. */
  private watchProcesses(): void {
    const all = this.processes();
    const roots = all.map((p) => p.pid).sort().join();
    const working = all.some((p) => p.runIds.length) && this.now - this.watchedAt >= this.deps.timing.beatMs;
    if (roots === this.watched && !working) return;
    this.watched = roots;
    this.watchedAt = this.now;
    this.signals.watch(all.map((p) => p.pid));
  }

  private harnesses(): { pid: number; runIds: string[] }[] {
    return this.deps.runtime().harnessProcesses();
  }

  /** Harnesses, and what tools started, each with the runs it works for. */
  private processes(): { pid: number; runIds: string[] }[] {
    return [...this.harnesses(), ...this.deps.toolProcesses().map(({ pid, runId }) => ({ pid, runIds: runId ? [runId] : [] }))];
  }

  /* --------------------------------- beats ---------------------------------- */

  private get tickMs(): number {
    return Math.min(1000, this.deps.timing.beatMs / 2, this.deps.timing.gapMs / 4);
  }

  private tickAgain(): void {
    this.timer = this.clock.after(this.tickMs, () => {
      try {
        this.tick();
      } finally {
        if (!this.stopped) this.tickAgain();
      }
    });
  }

  private tick(): void {
    const { now } = this;
    this.noticeSleep();
    this.noticeNetwork();
    this.noticeCut();
    // For one that the last round left over.
    this.settle();
    // A harness that was just being started for a turn that is held by now, or one that ended meanwhile.
    this.freeze();
    if (this.frozen.size) this.thaw();
    this.watchProcesses();
    this.lastTick = now;
    if (this.asleep && ++this.asleep.ticks * this.tickMs > WOKE_ANYWAY_MS) this.woke();
    if (now - this.lastHousekeeping > HOUSEKEEPING_MS) {
      this.lastHousekeeping = now;
      this.deps.store.sweep(new Set(this.own().map((run) => run.id)));
      // Of a run that is over, or that never came here.
      const going = new Set<string>(this.deps.core.listActiveRuns().map((run) => run.id));
      for (const id of this.theirs.keys()) if (!going.has(id)) this.theirs.delete(id);
      this.deps.computers.publish();
    }
    if (now - this.lastBeat >= (this.busy(now) ? this.deps.timing.beatMs : this.deps.timing.idleBeatMs)) this.round();
  }

  /** A timer that comes much too late: nothing ran here meanwhile. */
  private noticeSleep(): void {
    const late = this.now - this.lastTick - this.tickMs;
    if (this.stopped || !this.timer || late <= this.deps.timing.gapMs) return;
    this.lastTick = this.now;
    // Awake for a moment while it sleeps (macOS does that) is no reason to go on; a minute without a word is.
    if (this.asleep) {
      this.asleep.ticks = 0;
      return;
    }
    this.deps.logger.info("the computer slept", { area: "continuity", ms: late });
    this.afterSleep();
  }

  /** Another network: connections from before are dead, and nothing says so. */
  private noticeNetwork(): void {
    const network = this.deps.network?.();
    const before = this.network;
    this.network = network;
    if (before === undefined || before === network) return;
    this.deps.dropRequests?.();
    this.link.retry();
    this.nudge();
  }

  private busy(now: number): boolean {
    // An answer often brings the next message.
    if (now - this.lastNews < 30_000) return true;
    const { core } = this.deps;
    const online = this.online();
    // One that only waits for its own computer is no reason to hurry, however long that stays away.
    return this.going(core.listActiveRuns()).some((run) => online.includes(run.podId) || core.getThread(run.threadId)?.pinnedPodId !== run.podId);
  }

  /** Beat soon, for news that should not wait. */
  private nudge(): void {
    if (this.stopped || !this.timer) return;
    this.nudgeTimer ??= this.clock.after(Math.max(50, this.lastBeat + 300 - this.now), () => {
      this.nudgeTimer = undefined;
      this.round();
    });
  }

  private round(): void {
    if (this.stopped) return;
    this.lastBeat = this.now;
    this.save();
    void this.link.beat();
    void this.takeOver();
  }

  private beatBody(): BeatBody {
    const leaving = this.stopped ? "shutdown" : this.asleep && "sleep";
    // Nobody says goodbye before everything stands still, also if this Hub was set up a moment ago.
    if (this.asleep) this.holdAll();
    return {
      podName: sanitizeDisplayName(this.deps.podName),
      ...(leaving && { leaving }),
      working: this.own().filter((run) => !this.lost.has(run.id)).map((run) => ({ runId: run.id, epoch: run.epoch })),
      ended: [...this.ended.values()].map(({ at: _, ...ended }) => ended),
      claims: [...this.claims],
      unsent: this.unsent,
      asks: this.stopped ? [] : this.deps.forms.asks().filter(({ request: { runId } }) => !runId || (!this.held.has(runId) && !this.lost.has(runId))),
      answers: this.deps.forms.answers(),
      checkpoints: [...this.records.values()].map((r) => r.snapshot()),
      have: Object.fromEntries([...this.theirs.values()].map((c) => [holdKey(c), c.rev])),
    };
  }

  private save(): void {
    try {
      for (const record of this.records.values()) this.deps.store.save(record.snapshot());
    } catch (e) {
      this.deps.logger.warn("could not save what running turns did", { area: "continuity", error: errorMessage(e) });
    }
  }

  private onAnswer(answer: RunBeatResponse, sentAt: number): void {
    if (this.stopped) return;
    for (const [id, { at }] of this.ended) if (at < sentAt) this.ended.delete(id);
    this.claimed = answer.lost.flatMap(({ decided, ...holder }) => (decided ? [] : [holder]));
    const gone = answer.lost.flatMap(({ decided, ...holder }) => (decided && this.isLost(holder) ? [holder] : []));
    // All of them are marked before the first is stopped: turns that share its harness process must not start again.
    for (const holder of gone) this.letGo(holder.runId, holder);
    for (const { runId } of this.claimed) this.onClaimed(runId);
    for (const checkpoint of answer.checkpoints) this.onCheckpoint(checkpoint);
    for (const form of answer.answers ?? []) this.deps.forms.receive(form);
    this.hearForms();
    this.syncIfDifferent(answer.opsCursor);
    void this.takeOver();
  }

  /** Show what agents on the other computers ask the owner. */
  private hearForms(): void {
    const pods = this.link.others();
    const owns = (podId: PodId, runId?: string) => {
      const run = runId ? this.deps.core.runs.get(runId) : undefined;
      return !run || (run.podId === podId && !isTerminalRunStatus(run.status));
    };
    this.deps.forms.setForeign(
      pods.flatMap(({ podId, asks = [] }) => asks.filter((ask) => owns(podId, ask.request.runId)).map((ask) => ({ podId, ask }))),
      new Set(pods.map((p) => p.podId)),
    );
  }

  /** The Hub has ops this pod lacks, or the other way round. */
  private syncIfDifferent(opsCursor: RunBeatResponse["opsCursor"]): void {
    if (this.settling) return;
    const own = this.deps.core.getSyncCursor();
    if (!isAhead(opsCursor, own) && !isAhead(own, opsCursor)) return;
    const state = JSON.stringify([opsCursor, own]);
    if (this.triedSync?.state === state && this.now - this.triedSync.at < 30_000) return; // it did not help the last time
    this.triedSync = { state, at: this.now };
    void this.syncOps();
  }

  /** Somebody claims this run of ours, because the Hub took this pod for gone. Wait until that is decided. */
  private onClaimed(runId: string): void {
    const run = this.deps.core.runs.get(runId);
    if (!run || this.held.has(runId) || !this.claimant(run)) return;
    this.hold(run);
    this.freeze();
    this.settle();
  }

  /** Who claims a run of this pod, if somebody does. */
  private claimant(run: AgentRun): RunHolder | undefined {
    return this.claimed.find((h) => h.runId === run.id && h.podId !== this.deps.core.podId && outranks(h, run));
  }

  /** Another pod went on with a run of ours: remember it. */
  private isLost(holder: RunHolder): boolean {
    const run = this.deps.core.runs.get(holder.runId);
    if (!run || run.podId !== this.deps.core.podId || isTerminalRunStatus(run.status) || !outranks(holder, run)) return false;
    this.lost.set(run.id, holder);
    return true;
  }

  /** Stop working on a run. What it did since its last beat stays in a local file and is never shown as an answer. */
  private letGo(runId: string, to: Pick<RunHolder, "podId" | "epoch">): void {
    const record = this.records.get(runId);
    this.records.delete(runId);
    if (record) {
      const last = record.snapshot();
      this.given.set(runId, last);
      this.deps.store.lost(last);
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

  private onCoreEvent(e: HelmStreamEvent, remote?: boolean): void {
    if (e.type !== "run.started" && e.type !== "run.updated" && e.type !== "run.finished") return;
    const { core } = this.deps;
    const { run } = e;
    const lost = this.lost.get(run.id);
    if (lost && !outranks(lost, run)) this.lost.delete(run.id);
    if (isTerminalRunStatus(run.status)) {
      if (run.status === "cancelled") this.keepWhatItDid(run, remote);
      if (run.podId === core.podId && this.link.connected) this.ended.set(run.id, { runId: run.id, epoch: run.epoch, status: run.status, at: this.now });
      for (const map of [this.records, this.theirs, this.shown, this.lost, this.given, this.goneSince, this.refused, this.kept, this.wentOn, this.behind, this.waits, this.freed, this.sent]) map.delete(run.id);
      this.deps.store.drop(run.id);
      const held = this.held.get(run.id);
      if (held) this.release([held]);
      return;
    }
    if (run.podId !== core.podId) {
      this.waits.delete(run.id);
      if (this.records.has(run.id) || this.held.has(run.id)) this.letGo(run.id, run);
      const checkpoint = this.theirs.get(run.id);
      if (checkpoint) this.show(checkpoint);
      return;
    }
    // It starts again from a later hold: what was held is from before.
    const held = this.held.get(run.id);
    if (held && held.run.epoch !== run.epoch) this.release([held]);
    // Somebody else may have got it while it was under way.
    if (this.sent.delete(run.id) && !this.link.free) {
      this.hold(run, { quiet: true });
      this.settle();
    }
    this.shown.delete(run.id);
    this.given.delete(run.id);
    if (run.status === "queued" || this.records.get(run.id)?.of.epoch === run.epoch || core.getThread(run.threadId)?.kind === "system_internal") return;
    this.records.set(run.id, new RunRecorder({ runId: run.id, threadId: run.threadId, podId: run.podId, epoch: run.epoch }));
    this.save();
    this.nudge();
  }

  /**
   * A turn was stopped, and whoever worked on it may not be able to write down what it had done. Then this pod does, so
   * that it does not vanish from the chat: for one of its own that only the file knows, for helmd was started again, and
   * for one that was stopped here while its computer is away (`keepStopped`).
   */
  private keepWhatItDid(run: AgentRun, remote?: boolean): void {
    const { podId } = this.deps.core;
    const checkpoint = run.podId === podId ? (this.records.has(run.id) ? undefined : this.deps.store.load(run.id)) : remote ? undefined : this.checkpointOf(run);
    if (!checkpoint || !sameHold(checkpoint, run)) return;
    this.cancelled.set(run.id, { run, checkpoint, at: this.now });
    // Not while the one who stops it still writes.
    queueMicrotask(() => this.keepStopped());
  }

  private keepStopped(): void {
    const { core, logger } = this.deps;
    for (const [id, { run, checkpoint, at }] of this.cancelled) {
      const word = this.link.word(run.podId);
      // That computer was heard since: it knows, and writes this itself.
      const heard = !!word && !word.leaving && word.silentMs + this.deps.timing.beatMs < this.now - at;
      const post = run.podId === core.podId || this.link.away(run.podId);
      if (this.stopped || (!heard && !post)) continue;
      this.cancelled.delete(id);
      try {
        if (post) postEarlierPart(core, run, checkpoint, finalizeCancelledToolCalls);
      } catch (e) {
        logger.warn("could not keep what a stopped turn had done", { area: "continuity", runId: id, error: errorMessage(e) });
      }
    }
  }

  private onLiveEvent(e: Extract<HelmStreamEvent, { type: "message.delta" | "message.tool_call" }>): void {
    const record = this.records.get(e.runId);
    if (!record?.add(e)) return;
    // On disk before the tool does anything, so that a crash cannot hide that it had started.
    this.save();
    this.nudge();
    if (e.type !== "message.tool_call" || e.toolCall.status === "running" || e.toolCall.status === "pending" || !this.timer) return;
    this.filesTimer ??= this.clock.after(Math.max(FILES_AFTER_STEP_MS, this.filesAt + FILES_EVERY_MS - this.now), () => {
      this.filesTimer = undefined;
      void this.sendFiles();
    });
  }

  private onOp(entry: OpLogEntry, origin: "local" | "remote"): void {
    const { table, fields } = entry.payload as { table: string; fields?: { pod_id?: PodId; key?: unknown } };
    if (table === "agent_runs" || table === "thread_messages") this.lastNews = this.now;
    if (table === "agent_runs" && origin === "remote" && fields?.pod_id === this.deps.core.podId && !this.records.has(entry.entityId)) this.sent.add(entry.entityId);
    // The agent changed: say with the next tick whether this pod can run it.
    if (table === "agent_roles") this.lastHousekeeping = 0;
    // Another computer may take turns now, or none.
    if (settingKeyOfOp(entry) === RUN_PLACEMENT_SETTING_KEY) this.nudge();
    if (origin !== "local" || !this.timer || !this.link.connected) return;
    this.pushTimer ??= this.clock.after(Math.min(500, this.deps.timing.beatMs), () => {
      this.pushTimer = undefined;
      void this.syncOps();
    });
  }

  /* ------------------------------ other pods' runs --------------------------- */

  private onCheckpoint(checkpoint: RunCheckpoint): void {
    const known = this.theirs.get(checkpoint.runId);
    const merged = known && outranks(known, checkpoint) ? undefined : mergeCheckpoint(known, checkpoint);
    if (!merged) return;
    this.theirs.set(merged.runId, merged);
    this.show(merged);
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

  /** What other pods stream now, for a client that comes in the middle. `fit` leaves out what is too much. */
  liveMessages(fit = toolValueBudget(LIVE_TOOL_BUDGET_CHARS)): LiveMessage[] {
    return [...this.shown.values()].flatMap(({ threadId, runId, steps }) => {
      // The newest calls keep their values.
      const calls = new Map(steps.toReversed().flatMap((step) => (step.kind === "tool" ? [[step.id, fit(step.call)]] : [])));
      const messages = new Map<string, LiveMessage>();
      for (const step of steps) {
        let message = messages.get(step.messageId);
        if (!message) messages.set(step.messageId, message = { threadId, runId, messageId: step.messageId, text: "", tools: [] });
        if (step.kind === "tool") message.tools.push({ at: message.text.length, call: calls.get(step.id)! });
        else if (!this.deps.core.threads.getMessage(step.messageId)) message.text += step.text;
      }
      return [...messages.values()]
        .filter((m) => m.text || m.tools.length)
        .map((m) => {
          const order = orderFromLive(m.text.length, m.tools);
          return order.length ? { ...m, order } : m;
        });
    });
  }

  /* -------------------------------- takeover -------------------------------- */

  private async takeOver(): Promise<void> {
    if (this.stopped) return;
    // An answer that was under way while the computer slept comes before the late timer: everybody looks gone then.
    this.noticeSleep();
    if (this.stopped || this.asleep || !this.timer) return;
    const { core } = this.deps;
    this.announceComputers();
    this.keepStopped();
    for (const [runId, podId] of this.kept) if (!this.link.gone(podId)) this.kept.delete(runId);
    if (this.taking || !this.link.answers) return;
    this.taking = true;
    let finish!: () => void;
    this.takingDone = new Promise<void>((resolve) => { finish = resolve; });
    try {
      /** Chats with a run that somebody goes on with, but not this pod now: what came after it has to wait as well. */
      const waiting = new Set<string>();
      const active = core.listActiveRuns();
      const going = new Set(this.going(active));
      for (const run of active) {
        // Nobody will begin it: no reason for the next one to wait.
        if (!run.startedAt && !this.canBegin(run)) continue;
        // One that its agent sent back to its computer, or whose computer left the Hub with it, waits there and does not hold up later turns.
        if (run.podId === core.podId ? !this.claimant(run) : run.stays || this.kept.has(run.id) || waiting.has(run.threadId)) continue;
        if (!(await this.takeRun(run)) && (going.has(run) || run.podId === NOBODY)) waiting.add(run.threadId);
        if (this.stopped) return;
      }
    } catch (e) {
      this.deps.logger.warn("taking over turns failed", { area: "continuity", error: errorMessage(e) });
    } finally {
      this.taking = false;
      this.takingDone = undefined;
      finish();
    }
  }

  /** A turn that `NOBODY` has: its time is not over, and its trigger still wants it. */
  private canBegin(run: AgentRun): boolean {
    return !this.tooLate(run) && this.deps.core.stillWanted(run);
  }

  /** Another computer, which is there, works on the chat of `run`. */
  private chatIsElsewhere(run: AgentRun): boolean {
    const { core } = this.deps;
    const online = this.online();
    return core.listActiveRuns().some((r) => r.threadId === run.threadId && r.podId !== core.podId && online.includes(r.podId));
  }

  /** The newest checkpoint of `run`, if it is from its present holder. */
  private checkpointOf(run: AgentRun): RunCheckpoint | undefined {
    const own = this.records.get(run.id);
    return [this.theirs.get(run.id), this.given.get(run.id), own?.snapshot()].find((c) => c && sameHold(c, run));
  }

  private async takeRun(run: AgentRun): Promise<boolean> {
    const { core, computers, logger, timing } = this.deps;
    const role = core.getRole(run.agentId);
    const thread = core.getThread(run.threadId);
    if (!role || !thread || thread.kind === "system_internal") return false;
    const refused = this.refused.get(run.id);
    if (refused && this.now < refused.until) return false;
    const row = { epoch: run.epoch, podId: run.podId };
    const holder = [this.lost.get(run.id), this.claimant(run), refused && this.now < refused.until + 8 * timing.beatMs ? refused.holder : undefined]
      .reduce<typeof row>((a, b) => (b && outranks(b, a) ? { epoch: b.epoch, podId: b.podId } : a), row);
    // A claim of this pod that it did not use.
    const from = holder.podId === core.podId && run.podId !== core.podId ? row : holder;
    if (from.podId === core.podId || !this.link.gone(from.podId)) {
      this.goneSince.delete(run.id);
      return false;
    }
    const since = this.goneSince.get(run.id) ?? this.now;
    this.goneSince.set(run.id, since);
    const checkpoint = this.checkpointOf(run);
    // One that no computer has yet: whoever has the chat takes it, too.
    const free = run.podId === NOBODY;
    if (!run.startedAt && !this.canBegin(run)) return false;
    if (free && this.chatIsElsewhere(run)) return false;
    // Nobody knows what it did: only its own computer can go on.
    if (!free && !checkpoint && !this.isWanted(run, () => !!this.runBefore(run))) return false;
    const ownTier = computers.tierOf(core.podId, role, run.tried);
    if (ownTier === undefined) return false;
    const standInKey = ownTier > 0 ? computers.standInKeyFor(core.podId, role, run.tried) : undefined;
    const needsProbe = ownTier > 0
      ? !!standInKey && !standInKey.startsWith("api:")
      : role.modelConfig.provider === "acp" && !role.modelConfig.acpCommand && (role.modelConfig.acpPreset ?? "custom") !== "custom";
    if ((thread.pinnedPodId && thread.pinnedPodId !== core.podId)
      || (needsProbe && this.deps.harnessesReady && !this.deps.harnessesReady())) return false;
    // Exact-harness computers outrank stand-ins; within a tier, the first in the owner's order goes at once, the next ones only if it does not.
    const rank = thread.pinnedPodId ? 0 : this.rank(thread, role, this.online().filter((podId) => podId !== from.podId && computers.tierOf(podId, role, run.tried) !== undefined), ownTier, run.tried);
    if (this.now - since < rank * 5 * timing.beatMs) return false;
    return this.claim(run, from, (epoch) => {
      const latest = this.checkpointOf(run);
      this.goneSince.delete(run.id);
      const word = this.link.word(from.podId);
      // Silent for long, it sends nothing any more.
      this.behind.set(run.id, { files: word?.unsent ?? [], until: word?.leaving ? this.now + FILES_WAIT_MS : 0 });
      logger.info("going on with a turn of another computer", { area: "continuity", runId: run.id, from: from.podId, epoch, steps: latest?.steps.length ?? 0 });
      core.moveRun(run.id, { podId: core.podId, epoch, progressed: madeProgress(latest) }, () => postEarlierPart(core, run, latest));
    }, () => (!!run.startedAt || this.canBegin(run)) && (!free || !this.chatIsElsewhere(run)));
  }

  /** Ask the Hub for a run that `from` has, and `use` it when it says yes. A claim that was not used is given back with the next beat. */
  private async claim(run: AgentRun, { epoch, podId }: RunClaimRequest["from"], use: (epoch: number) => void, still: () => boolean = () => true): Promise<boolean> {
    const asked = this.now;
    // Whoever slept since may have said goodbye, and then the run was free again.
    const may = () => !this.asleep && !this.sleptSince(asked) && this.hasStill(run) && still();
    // The log knows runs that ended or moved, also when the Hub was started again and has forgotten them; a full beat brings the newest checkpoint.
    if (!may() || !(await this.syncOps()) || !(await this.link.beat({ now: true })) || !may()) return false;
    this.claims.add(run.id);
    try {
      const answer = await this.link.claim({ ...run, runId: run.id }, { epoch, podId });
      const ok = !!answer?.ok && may();
      if (ok) use(epoch + CLAIM_EPOCHS);
      else this.refused.set(run.id, { until: this.now + 2 * this.deps.timing.beatMs, ...(answer && !answer.ok && { holder: answer.holder }) });
      if (answer?.keeps) this.kept.set(run.id, podId);
      return ok;
    } finally {
      this.claims.delete(run.id);
      this.nudge();
    }
  }

  /** This pod's place among `able`: lower tier (exact before stand-in, better stand-in before worse) wins first, then the owner's order. */
  private rank(thread: Thread, role: AgentRole, able: string[], ownTier: number, tried?: readonly string[]): number {
    const { core, computers } = this.deps;
    const better = able.filter((podId) => {
      const tier = computers.tierOf(podId, role, tried);
      return tier !== undefined && tier < ownTier;
    }).length;
    let left = able.filter((podId) => computers.tierOf(podId, role, tried) === ownTier);
    for (let place = 0; left.length; place++) {
      const first = this.pick(thread, left);
      if (!first || first === core.podId) return better + place;
      left = left.filter((podId) => podId !== first);
    }
    return better;
  }
}

/** Whether a start finished at least one tool step, so moving it does not count as a stall. */
function madeProgress(checkpoint: RunCheckpoint | undefined): boolean {
  if (!checkpoint) return false;
  return checkpoint.base > 0 || checkpoint.steps.some((step) =>
    step.kind === "tool" && step.call.status !== "running" && step.call.status !== "pending",
  );
}
