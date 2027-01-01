/**
 * Randomized continuity & handover fuzzer (not picked up by `bun test` because of `.review.ts`).
 *
 * Run a range of seeds:
 *   TMPDIR=/private/tmp bun packages/daemon/src/__tests__/continuity-fuzz.review.ts --start 7001 --seeds 800
 *
 * Reproduce and shrink a single seed:
 *   TMPDIR=/private/tmp bun packages/daemon/src/__tests__/continuity-fuzz.review.ts --seed 5067 --verbose --shrink
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelmCore } from "@helm/core";
import {
  deterministicId,
  isTerminalRunStatus,
  LATE_MS,
  OWNER_STOPS_MS,
  POD_SILENT_MS,
  RUN_BEAT_MS,
  IDLE_BEAT_MS,
  SLEEP_GAP_MS,
  type ModelConfig,
  type PodId,
  type RunBeatRequest,
  type RunClaimRequest,
  type RunId,
  type ThreadId,
} from "@helm/protocol";
import { HubStore } from "../../../hub/src/db";
import { RunKeepers } from "../../../hub/src/run-keeper";
import { AgentRuntime } from "../agents/runtime";
import { ToolRegistry } from "../agents/tool-registry";
import type { Clock } from "../continuity/clock";
import { Computers } from "../continuity/computers";
import type { RunHub } from "../continuity/hub-link";
import { RunContinuity, type RunTiming } from "../continuity/index";
import type { ProcessMark, Signals } from "../continuity/processes";
import { CheckpointStore } from "../continuity/store";
import { registerWaitTool } from "../continuity/wait-tool";
import { LlmRouter, type LlmProvider, type LlmRequest, type LlmResult } from "../llm/router";
import { SecretStore } from "../secrets";
import { EventHub } from "../stream/event-hub";
import { createLogger } from "../util/log";
import { z } from "zod";

/* -------------------------------------------------------------------------- */
/* Seeded PRNG                                                                */
/* -------------------------------------------------------------------------- */

class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0;
  }
  next(): number {
    let t = (this.s += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  pick<T>(arr: readonly T[]): T {
    return arr[Math.floor(this.next() * arr.length)]!;
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
}

/* -------------------------------------------------------------------------- */
/* Virtual Clock with per-pod CPU sleep + Bun.sleep interception              */
/* -------------------------------------------------------------------------- */

const podContext = new AsyncLocalStorage<string | undefined>();

interface Timer {
  id: number;
  at: number;
  podId?: string;
  fn: () => void;
  cancelled: boolean;
}

class SimClock {
  now: number;
  private nextId = 1;
  private timers: Timer[] = [];
  private isCpuFrozen: (podId: string) => boolean;

  constructor(startMs: number, isCpuFrozen: (podId: string) => boolean) {
    this.now = startMs;
    this.isCpuFrozen = isCpuFrozen;
  }

  after(ms: number, fn: () => void, podId?: string): () => void {
    const t: Timer = {
      id: this.nextId++,
      at: this.now + Math.max(0, ms),
      podId,
      fn,
      cancelled: false,
    };
    this.timers.push(t);
    return () => {
      t.cancelled = true;
    };
  }

  forPod(podId: string): Clock {
    return {
      now: () => this.now,
      after: (ms, fn) => this.after(ms, fn, podId),
    };
  }

  cancelPodTimers(podId: string): void {
    for (const t of this.timers) {
      if (t.podId === podId) t.cancelled = true;
    }
  }

  async flushMicrotasks(rounds = 30): Promise<void> {
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve();
    }
  }

  private popNext(limitMs: number): Timer | undefined {
    let bestIdx = -1;
    let bestAt = Infinity;
    let bestId = Infinity;
    for (let i = 0; i < this.timers.length; i++) {
      const t = this.timers[i]!;
      if (t.cancelled) continue;
      if (t.at > limitMs) continue;
      if (t.podId && this.isCpuFrozen(t.podId)) continue;
      if (t.at < bestAt || (t.at === bestAt && t.id < bestId)) {
        bestAt = t.at;
        bestId = t.id;
        bestIdx = i;
      }
    }
    if (bestIdx === -1) return undefined;
    const [picked] = this.timers.splice(bestIdx, 1);
    return picked;
  }

  async advanceTo(targetMs: number, onStep?: () => void): Promise<void> {
    await this.flushMicrotasks();
    onStep?.();
    let safety = 0;
    while (true) {
      // Periodically compact cancelled timers
      if (this.timers.length > 2000) this.timers = this.timers.filter((t) => !t.cancelled);
      const next = this.popNext(targetMs);
      if (!next) break;
      if (++safety > 50_000) throw new Error(`SimClock infinite timer loop at t=${this.now}`);
      if (next.at > this.now) this.now = next.at;
      podContext.run(next.podId, () => {
        next.fn();
      });
      await this.flushMicrotasks();
      onStep?.();
    }
    if (targetMs > this.now) this.now = targetMs;
    await this.flushMicrotasks();
    onStep?.();
  }
}

/* -------------------------------------------------------------------------- */
/* Fake OS Process Table & Signals (tracks SIGSTOP / SIGCONT / SIGKILL)       */
/* -------------------------------------------------------------------------- */

interface SimProc {
  pid: number;
  runId: string;
  started: string;
  state: "running" | "stopped" | "killed" | "exited";
  stoppedAt?: number;
  onSignal?: (sig: "stop" | "cont" | "kill") => void;
}

class FakeSignals implements Signals {
  private readonly procs = new Map<number, SimProc>();
  private watchedMarks: ProcessMark[] = [];
  private stoppedPids = new Set<number>();
  private nextPid = 10_000;
  private saveFn: (marks: ProcessMark[]) => void = () => {};

  setSave(save: (marks: ProcessMark[]) => void): void {
    this.saveFn = save;
  }

  spawn(runId: string, onSignal?: (sig: "stop" | "cont" | "kill") => void): SimProc {
    const pid = this.nextPid++;
    const proc: SimProc = { pid, runId, started: `s${pid}`, state: "running", onSignal };
    this.procs.set(pid, proc);
    return proc;
  }

  get(pid: number): SimProc | undefined {
    return this.procs.get(pid);
  }

  liveProcs(): SimProc[] {
    return [...this.procs.values()].filter((p) => p.state === "running" || p.state === "stopped");
  }

  stoppedProcs(): SimProc[] {
    return [...this.procs.values()].filter((p) => p.state === "stopped");
  }

  runningProcs(): SimProc[] {
    return [...this.procs.values()].filter((p) => p.state === "running");
  }

  private persistMarks(roots: readonly number[]): void {
    const ids = new Set<number>([...roots, ...this.stoppedPids]);
    const marks: ProcessMark[] = [];
    for (const pid of ids) {
      const p = this.procs.get(pid);
      if (p && (p.state === "running" || p.state === "stopped")) {
        marks.push({ pid: p.pid, started: p.started });
      }
    }
    this.watchedMarks = marks;
    this.saveFn(marks);
  }

  watch(roots: readonly number[]): void {
    this.persistMarks(roots);
  }

  freeze(roots: readonly number[]): void {
    for (const pid of roots) {
      const p = this.procs.get(pid);
      if (p && p.state === "running") {
        p.state = "stopped";
        this.stoppedPids.add(pid);
        p.onSignal?.("stop");
      } else if (p && p.state === "stopped") {
        this.stoppedPids.add(pid);
      }
    }
    this.persistMarks(this.watchedMarks.map((m) => m.pid));
  }

  thaw(roots: readonly number[]): void {
    for (const pid of roots) {
      const p = this.procs.get(pid);
      this.stoppedPids.delete(pid);
      if (p && p.state === "stopped") {
        p.state = "running";
        p.onSignal?.("cont");
      }
    }
  }

  kill(roots: readonly number[]): void {
    for (const pid of roots) {
      this.stoppedPids.delete(pid);
      const p = this.procs.get(pid);
      if (p && (p.state === "running" || p.state === "stopped")) {
        p.state = "killed";
        p.onSignal?.("kill");
      }
    }
  }

  killMarked(marks: readonly ProcessMark[]): void {
    for (const m of marks) {
      const p = this.procs.get(m.pid);
      if (p && p.started === m.started && (p.state === "running" || p.state === "stopped")) {
        this.stoppedPids.delete(m.pid);
        p.state = "killed";
        p.onSignal?.("kill");
      }
    }
  }

  end(): void {
    this.watchedMarks = [];
    this.saveFn([]);
  }

  /** On crash (helmd killed without stop): watcher kills what was watched, leaving anything unwatched until recover(). */
  simulateWatcherOnCrash(watcherWorks: boolean): void {
    if (!watcherWorks) return;
    this.killMarked(this.watchedMarks);
  }
}

/* -------------------------------------------------------------------------- */
/* Real Hub wrapper with restarts & outages                                   */
/* -------------------------------------------------------------------------- */

class SimHub {
  store: HubStore;
  keepers: RunKeepers;
  readonly userId: string;
  up = true;
  bootCount = 1;
  private readonly dbPath: string;
  private readonly clock: SimClock;
  private readonly silentMs: number;

  constructor(dbPath: string, clock: SimClock, silentMs: number) {
    this.dbPath = dbPath;
    this.clock = clock;
    this.silentMs = silentMs;
    this.store = new HubStore(dbPath);
    const user = this.store.createUser({
      email: "owner@helm.test",
      name: "Owner",
      role: "admin",
      allowedProviders: ["anthropic"],
      monthlyTokenLimit: null,
    });
    this.userId = user.id;
    this.keepers = new RunKeepers(this.store, () => this.clock.now, silentMs, () => this.clock.now);
  }

  shutdown(): void {
    if (!this.up) return;
    this.up = false;
    this.store.close();
  }

  boot(): void {
    if (this.up) return;
    this.store = new HubStore(this.dbPath);
    this.keepers = new RunKeepers(this.store, () => this.clock.now, this.silentMs, () => this.clock.now);
    this.bootCount++;
    this.up = true;
  }

  close(): void {
    if (this.up) {
      this.up = false;
      this.store.close();
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Actions (serializable for shrinking!)                                      */
/* -------------------------------------------------------------------------- */

export type Action =
  | { kind: "wait"; ms: number }
  | { kind: "send"; podIdx: number; threadIdx: number; msgTag: string; delivery: "steer" | "followup"; fromPhone?: boolean }
  | { kind: "send_burst"; podIdx: number; threadIdx: number; tags: string[]; delivery: "steer" | "followup" }
  | { kind: "stop_run"; podIdx: number; threadIdx: number; which: "first" | "last" | "queued" }
  | { kind: "sleep_goodbye"; podIdx: number; slamAfterMs?: number }
  | { kind: "sleep_dark"; podIdx: number }
  | { kind: "dark_wake"; podIdx: number; awakeMs: number }
  | { kind: "wake"; podIdx: number; callWoke: boolean }
  | { kind: "helmd_stop"; podIdx: number; restarting: boolean }
  | { kind: "helmd_crash"; podIdx: number; watcherWorks: boolean }
  | { kind: "helmd_start"; podIdx: number }
  | { kind: "hub_down" }
  | { kind: "hub_up" }
  | { kind: "hub_restart" }
  | { kind: "net_mode"; podIdx: number; mode: NetMode }
  | { kind: "direct_sync"; fromIdx: number; toIdx: number }
  | { kind: "hub_detach"; podIdx: number; detached: boolean }
  | { kind: "boot_late_pod"; podIdx: number };

type NetMode = "normal" | "slow" | "lossy" | "partitioned";

/* -------------------------------------------------------------------------- */
/* Scenario Config & World                                                    */
/* -------------------------------------------------------------------------- */

export interface Scenario {
  seed: number;
  profile: number;
  podCount: number;
  /** Pods that start booted at t=0 (others boot on boot_late_pod or quiescence). */
  initialPods: number;
  threadCount: number;
  placementOrder: ("here" | number)[];
  pinnedThread?: { threadIdx: number; podIdx: number };
  /** Tool rounds per message tag (deterministically assigned so shrinking preserves work shape) */
  workProfile: Record<string, { toolRounds: number; chunkMs: number; toolMs: number; callWaitOnMoved?: boolean }>;
  /** Optional pod left asleep at quiescence to verify failover */
  leaveAsleepAtEnd?: number;
  actions: Action[];
}

interface SentRecord {
  tag: string;
  messageId: string;
  threadId: ThreadId;
  sentAt: number;
  sentOnPod: PodId;
  delivery: "steer" | "followup";
  steered: boolean;
  initialRunId?: RunId;
  knownTagsBeforeSend: Set<string>;
  /** Earlier running runs on this chat whose pod was away with no Hub checkpoint when this message was sent (unclaimable by Rule 1). */
  leftWithoutCheckpoint: Set<string>;
}

interface StopRecord {
  runId: string;
  threadId: ThreadId;
  at: number;
  byPod: PodId;
  statusBefore: string;
  waitingBefore: string[];
}

interface CompletionRecord {
  runId: string;
  epoch: number;
  podId: PodId;
  threadId: ThreadId;
  at: number;
  answeredTags: string[];
  messageId: string;
}

interface SimPod {
  idx: number;
  podId: PodId;
  name: string;
  dbPath: string;
  runsDir: string;
  signals: FakeSignals;
  cpuFrozen: boolean;
  /** When CPU was last unfrozen after an unannounced sleep (for the 1-tick wake grace rule) */
  unannouncedWakeAt: number;
  sleptWithGoodbye: boolean;
  netMode: NetMode;
  hubDetached: boolean;
  up: boolean;
  core: HelmCore;
  eventHub: EventHub;
  store: CheckpointStore;
  computers: Computers;
  tools: ToolRegistry;
  runtime: AgentRuntime;
  continuity: RunContinuity;
  toolProcs: Map<number, string>;
  syncInflight?: Promise<void>;
  syncNext?: Promise<void>;
  inflightAborts: Set<AbortController>;
  /** Observed Rule 2 tracking (independent of HubLink internals) */
  lastBeatSentAnsweredAt: number;
  boundToHub: boolean;
  sentLeavingAt: number;
  /** Active LLM iterations on this pod (for overlap checks) */
  activeLlm: Map<string, { epoch: number; startedAt: number }>;
}

const SILENT_MS = POD_SILENT_MS; // 45_000
const TIMING: RunTiming = {
  beatMs: RUN_BEAT_MS,       // 2_000
  idleBeatMs: IDLE_BEAT_MS,  // 10_000
  silentMs: SILENT_MS,       // 45_000
  gapMs: SLEEP_GAP_MS,       // 10_000
  lateMs: LATE_MS,
};

const BASE_TIME = Math.floor(Date.now() / 1000) * 1000;
const silentLogger = createLogger("error");
// Silence console noise during fuzzing
const noopLogger: typeof silentLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => noopLogger,
} as unknown as typeof silentLogger;

/* -------------------------------------------------------------------------- */
/* World Runner & Independent Rule Oracle                                     */
/* -------------------------------------------------------------------------- */

export interface Failure {
  invariant: string;
  detail: string;
  atMs: number;
  trace: string[];
}

export async function runScenario(scenario: Scenario, opts: { verbose?: boolean } = {}): Promise<Failure | null> {
  const dir = mkdtempSync(join(tmpdir(), "helm-cont-fuzz-"));
  const rng = new Rng(scenario.seed ^ 0x9e3779b9);
  const pods: SimPod[] = [];
  const clock = new SimClock(BASE_TIME, (podId) => {
    const p = pods.find((x) => x.podId === podId);
    return !p || !p.up || p.cpuFrozen;
  });

  // Intercept Bun.sleep so AgentRuntime's TURN_BEFORE_MS / WORK_OVER_MS run deterministically on pod's fake clock!
  const origBunSleep = Bun.sleep;
  (Bun as { sleep: typeof Bun.sleep }).sleep = ((msOrDate: number | Date) => {
    const ms = typeof msOrDate === "number" ? msOrDate : Math.max(0, msOrDate.getTime() - clock.now);
    const pid = podContext.getStore();
    return new Promise<void>((resolve) => {
      clock.after(ms, resolve, pid);
    });
  }) as typeof Bun.sleep;

  const trace: string[] = [];
  const log = (msg: string) => {
    const line = `[+${String(clock.now - BASE_TIME).padStart(7, " ")}ms] ${msg}`;
    trace.push(line);
    if (opts.verbose) console.log(line);
  };

  let failure: Failure | null = null;
  const failures: Failure[] = [];
  const fail = (invariant: string, detail: string) => {
    const f: Failure = { invariant, detail, atMs: clock.now - BASE_TIME, trace: [...trace] };
    failures.push(f);
    if (!failure) failure = f;
  };

  const hub = new SimHub(join(dir, "hub.db"), clock, SILENT_MS);
  const sentMessages: SentRecord[] = [];
  const stopRecords: StopRecord[] = [];
  const completions: CompletionRecord[] = [];
  /** Track runs that ever had a checkpoint received by Hub, or were queued, for liveness checks */
  const hubEverGotCheckpoint = new Set<string>();
  /** Track succeeded work_tool step ids the Hub has received per (runId:epoch:podId) for stale-checkpoint checks. */
  const hubSucceededTools = new Map<string, Set<string>>();
  /** Expected minimum completed work_tool steps when a claim is granted, keyed by (runId:epoch:podId). */
  const expectedStepsOnClaim = new Map<string, number>();
  const checkedTakeoverSteps = new Set<string>();
  /** Ended, by the word of their computer, which fell asleep before it had sent the answer. Nobody does them again. */
  const hubHeardEnd = new Set<string>();
  /** Runs the Hub refused to give away with `keeps: true` because their computer left the Hub (Rule 3). */
  const hubKeptRuns = new Set<string>();
  /** Track Hub-side ground truth for Rule 1 independent verification */
  const hubSeenPod = new Map<string, { at: number; leaving: boolean; yields: boolean; bootCount: number }>();
  let hubStartedAt = clock.now;

  // Track active tool work per run across pods for split-brain checks
  const activeToolWork = new Map<string, Map<PodId, { pid: number; epoch: number; startedAt: number }>>();
  // Track LLM work starts / completions per run
  const llmWorkLog: { t: number; podId: PodId; runId: string; epoch: number; kind: "start" | "end" }[] = [];

  const threadIds: ThreadId[] = Array.from({ length: scenario.threadCount }, (_, i) =>
    deterministicId("thread", `fuzz-thread-${i}`, BASE_TIME + i) as ThreadId,
  );

  const modelConfig: ModelConfig = { provider: "anthropic", model: "claude-sonnet-4-6" };

  function makeRunHub(pod: SimPod): RunHub | undefined {
    if (pod.hubDetached) return undefined;
    return {
      id: "sim-hub-1",
      post: (what, body, timeoutMs) => {
        return new Promise((resolve, reject) => {
          const reqClone = structuredClone(body);
          let settled = false;
          const finish = (err: unknown, val?: unknown) => {
            if (settled) return;
            settled = true;
            cancelTimeout();
            if (err) reject(err);
            else resolve(val);
          };
          const cancelTimeout = clock.after(timeoutMs, () => {
            finish(new Error(`timeout after ${timeoutMs}ms`));
          }, pod.podId);

          if (pod.netMode === "partitioned") {
            // Either quick error or timeout
            if (rng.chance(0.5)) {
              clock.after(rng.int(20, 150), () => finish(new Error("network unreachable")), pod.podId);
            }
            return;
          }

          // Determine wire delays & drops
          let reqDelay = rng.int(15, 120);
          let resDelay = rng.int(15, 120);
          let dropReq = false;
          let dropRes = false;

          if (pod.netMode === "slow") {
            reqDelay = rng.int(300, 3500);
            resDelay = rng.int(300, 4500);
          } else if (pod.netMode === "lossy") {
            reqDelay = rng.int(30, 800);
            resDelay = rng.int(30, 2500);
            const r = rng.next();
            if (r < 0.25) dropReq = true;
            else if (r < 0.55) dropRes = true;
          }

          if (dropReq) return; // lets timeout fire

          // Request travels on the network independently of pod CPU (even if pod sleeps right after sending!)
          clock.after(reqDelay, () => {
            if (!hub.up) {
              clock.after(resDelay, () => finish(new Error("hub unavailable")), pod.podId);
              return;
            }
            let response: unknown;
            try {
              if (what === "beat") {
                const beatReq = reqClone as RunBeatRequest;
                response = hub.keepers.beat(hub.userId, beatReq);
                if (response && typeof response === "object" && !("late" in response)) {
                  hubSeenPod.set(beatReq.podId, {
                    at: clock.now,
                    leaving: !!beatReq.leaving,
                    yields: beatReq.yields,
                    bootCount: hub.bootCount,
                  });
                  for (const ended of beatReq.ended ?? []) hubHeardEnd.add(ended.runId);
                  for (const cp of beatReq.checkpoints ?? []) {
                    hubEverGotCheckpoint.add(cp.runId);
                    const key = `${cp.runId}:${cp.epoch}:${cp.podId}`;
                    let set = hubSucceededTools.get(key);
                    if (!set) hubSucceededTools.set(key, (set = new Set()));
                    for (const step of cp.steps) {
                      if (step.kind === "tool" && step.call.tool === "work_tool" && step.call.status === "succeeded") set.add(step.id);
                    }
                  }
                }
              } else {
                const claimReq = reqClone as RunClaimRequest;
                // Independent Rule 1 check BEFORE/AFTER claim
                const resp = hub.keepers.claim(hub.userId, claimReq);
                response = resp;
                if (!resp.ok && resp.keeps) hubKeptRuns.add(claimReq.runId);
                if (resp.ok && claimReq.from.podId !== claimReq.podId) {
                  const priorSteps = hubSucceededTools.get(`${claimReq.runId}:${claimReq.from.epoch}:${claimReq.from.podId}`)?.size ?? 0;
                  if (priorSteps > 0) {
                    const claimKey = `${claimReq.runId}:${claimReq.epoch}:${claimReq.podId}`;
                    expectedStepsOnClaim.set(claimKey, Math.max(expectedStepsOnClaim.get(claimKey) ?? 0, priorSteps));
                  }
                  const prev = hubSeenPod.get(claimReq.from.podId);
                  const listeningMs = clock.now - hubStartedAt;
                  const saidLeavingSinceBoot = !!prev?.leaving && prev.bootCount === hub.bootCount;
                  const silentEnough = listeningMs >= SILENT_MS && (!prev || clock.now - prev.at >= SILENT_MS);
                  if (!saidLeavingSinceBoot && !silentEnough) {
                    fail(
                      "RULE_1_PREMATURE_CLAIM",
                      `Hub granted claim of ${claimReq.runId} to ${claimReq.podId} from ${claimReq.from.podId} ` +
                        `(listeningMs=${listeningMs}, prevAt=${prev ? clock.now - prev.at : "never"}, leaving=${prev?.leaving}, sameBoot=${prev?.bootCount === hub.bootCount})`,
                    );
                  }
                }
              }
            } catch (e) {
              clock.after(resDelay, () => finish(e), pod.podId);
              return;
            }
            if (dropRes) return; // Hub processed it, response lost!
            const resClone = structuredClone(response);
            // Response arrives at pod (runs on pod clock, so waits if CPU frozen)
            clock.after(resDelay, () => {
              if (!pod.up) return;
              if (what === "beat" && resClone && typeof resClone === "object" && !("late" in resClone)) {
                const beatReq = reqClone as RunBeatRequest;
                if (beatReq.yields && !pod.hubDetached) pod.boundToHub = true;
                if (beatReq.leaving) {
                  pod.sentLeavingAt = clock.now;
                } else {
                  // Track independent Rule 2 bound state (ignore parting beats when hubDetached is true)
                  const ans = resClone as { others: boolean; lost: unknown[] };
                  if (!pod.hubDetached) {
                    if (ans.others) pod.boundToHub = true;
                    else if (!beatReq.yields && !ans.lost.length) pod.boundToHub = false;
                  }
                  pod.lastBeatSentAnsweredAt = Math.max(pod.lastBeatSentAnsweredAt, clock.now - reqDelay - resDelay);
                }
              }
              finish(null, resClone);
            }, pod.podId);
          });
        });
      },
      sync: () => {
        if (pod.syncInflight) {
          return (pod.syncNext ??= pod.syncInflight.catch(() => undefined).then(() => {
            pod.syncNext = undefined;
            return makeRunHub(pod)?.sync();
          }).then(() => undefined));
        }
        const run = doPodSync(pod).finally(() => {
          pod.syncInflight = undefined;
        });
        return (pod.syncInflight = run);
      },
    };
  }

  function doPodSync(pod: SimPod): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const ac = new AbortController();
      pod.inflightAborts.add(ac);
      let done = false;
      const finish = (err?: unknown) => {
        if (done) return;
        done = true;
        pod.inflightAborts.delete(ac);
        if (err) reject(err);
        else resolve();
      };
      ac.signal.addEventListener("abort", () => finish(new Error("connection dropped")), { once: true });

      const timeoutCancel = clock.after(15_000, () => finish(new Error("sync timeout")), pod.podId);
      const wrapFinish = (err?: unknown) => {
        timeoutCancel();
        finish(err);
      };

      if (pod.netMode === "partitioned") {
        clock.after(rng.int(20, 200), () => wrapFinish(new Error("partitioned")), pod.podId);
        return;
      }

      const d1 = pod.netMode === "slow" ? rng.int(300, 3000) : rng.int(15, 120);
      const d2 = pod.netMode === "slow" ? rng.int(300, 3000) : rng.int(15, 120);
      if (pod.netMode === "lossy" && rng.chance(0.3)) return; // drop sync, let timeout fire

      // Phase 1: Pull from Hub
      const pullCursor = pod.core.getSyncCursor();
      clock.after(d1, () => {
        if (done || !hub.up) {
          if (!done) clock.after(d2, () => wrapFinish(new Error("hub down")), pod.podId);
          return;
        }
        const pulled = hub.store.syncCloud.pullSyncOps(hub.userId, pullCursor, 500);
        const opsClone = structuredClone(pulled.ops);
        clock.after(d2, () => {
          if (done || !pod.up) return;
          if (opsClone.length > 0) {
            pod.core.applyRemoteOps(opsClone, { reportBulkProgress: false });
          }
          // Phase 2: Push to Hub
          clock.after(d1, () => {
            if (done || !hub.up) {
              if (!done) clock.after(d2, () => wrapFinish(new Error("hub down")), pod.podId);
              return;
            }
            const hubCursor = hub.store.syncCloud.getOpLogCursor(hub.userId).cursor;
            if (!pod.up) return;
            const { ops: toPush } = pod.core.exportOpsPage(hubCursor, 500, 1_000_000);
            const pushClone = structuredClone(toPush);
            if (pushClone.length > 0) {
              hub.store.syncCloud.insertSyncOps(hub.userId, pushClone);
              hub.keepers.learnFromOps(hub.userId, pushClone);
            }
            clock.after(d2, () => wrapFinish(), pod.podId);
          });
        }, pod.podId);
      });
    });
  }

  function makeLlmProvider(pod: SimPod): LlmProvider {
    return {
      id: "anthropic",
      async complete(req: LlmRequest): Promise<LlmResult> {
        const threadMatch = /Thread:\s*(thr_\S+)/.exec(req.system);
        const threadId = threadMatch?.[1] as ThreadId | undefined;
        const run = threadId
          ? pod.core.listActiveRuns().find((r) => r.threadId === threadId && r.podId === pod.podId && r.status === "running")
          : undefined;

        if (!run) {
          throw new Error("no active running run found on pod for LLM request");
        }

        // Check concurrent active tool/LLM work on another pod!
        checkConcurrentWork(pod, run.id, run.epoch, "llm_start");

        pod.activeLlm.set(run.id, { epoch: run.epoch, startedAt: clock.now });
        llmWorkLog.push({ t: clock.now, podId: pod.podId, runId: run.id, epoch: run.epoch, kind: "start" });

        // Extract all MSG:<tag> from user messages, and ANS(<tags>) from assistant messages
        const allUserTags: string[] = [];
        const answeredTags = new Set<string>();
        let completedTools = 0;

        for (const msg of req.messages) {
          const textParts = msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
          if (msg.role === "user") {
            // Check completed tools in tool_result blocks
            for (const b of msg.content) {
              if (b.type === "tool_result" && b.toolName === "work_tool" && !b.isError) completedTools++;
            }
            // Check completed tools in <helm-go-on> note!
            if (textParts.includes("<helm-go-on>")) {
              const m = textParts.match(/- work_tool[\s\S]*?\n\s+succeeded:/g);
              if (m) completedTools += m.length;
            }
            // Extract owner message tags (ignore anything inside <helm-go-on>)
            const withoutGoOn = textParts.replace(/<helm-go-on>[\s\S]*?<\/helm-go-on>/g, "");
            for (const m of withoutGoOn.matchAll(/MSG:(M\d+)/g)) {
              const tag = m[1]!;
              if (!allUserTags.includes(tag)) allUserTags.push(tag);
            }
          } else if (msg.role === "assistant") {
            for (const m of textParts.matchAll(/ANS\(([^()]+)\)/g)) {
              for (const tag of m[1]!.split(",")) answeredTags.add(tag.trim());
            }
          }
        }

        // Verify a pod taking over a run was told of every completed work_tool step the Hub already held when granting the claim.
        const claimKey = `${run.id}:${run.epoch}:${pod.podId}`;
        const expectedPrior = expectedStepsOnClaim.get(claimKey);
        if (expectedPrior !== undefined && !checkedTakeoverSteps.has(claimKey)) {
          checkedTakeoverSteps.add(claimKey);
          if (completedTools < expectedPrior) {
            fail(
              "MISSING_STEPS_ON_TAKEOVER",
              `${pod.name} started ${run.id} (ep ${run.epoch}) with only ${completedTools} completed steps, but Hub already had ${expectedPrior} when granting the claim`,
            );
          }
        }

        // Helm's note names messages that another turn answers on its own computer.
        const left = new Set([...req.system.matchAll(/goes on there by itself once that is online\. It answers ([^.]*)\./g)].flatMap((m) => [...m[1]!.matchAll(/msg_\w+/g)].map((id) => id[0])));
        const elsewhere = new Set(req.messages.flatMap((msg) => msg.content.flatMap((b) => (b.type === "text" ? [...b.text.matchAll(/\[(msg_\w+)\][^\n]*MSG:(M\d+)/g)].flatMap((m) => (left.has(m[1]!) ? [m[2]!] : [])) : []))));
        const unanswered = allUserTags.filter((t) => !answeredTags.has(t) && !elsewhere.has(t));
        const primaryTag = unanswered[0] ?? allUserTags.at(-1) ?? "M0";
        const prof = scenario.workProfile[primaryTag] ?? { toolRounds: 1, chunkMs: 500, toolMs: 2500 };

        // Check if this moved turn should call helm_wait_for_computer (Profile 6!)
        const hasGoOn = req.messages.some((m) => m.role === "user" && m.content.some((b) => b.type === "text" && b.text.includes("<helm-go-on>")));
        const alreadyCalledWait = req.messages.some(
          (m) => m.role === "user" && m.content.some((b) => b.type === "tool_result" && b.toolName === "helm_wait_for_computer" && !b.isError),
        );
        const alreadyTriedWait = req.messages.some(
          (m) => m.role === "user" && m.content.some((b) => b.type === "tool_result" && b.toolName === "helm_wait_for_computer"),
        );
        const shouldCallWait =
          prof.callWaitOnMoved && hasGoOn && !alreadyTriedWait && run.epoch > 1 && !run.stays && completedTools >= 1;

        const waitPodMs = (ms: number): Promise<void> =>
          new Promise((resolve, reject) => {
            if (req.signal?.aborted) return reject(req.signal.reason ?? new Error("aborted"));
            let done = false;
            const onAbort = () => {
              if (done) return;
              done = true;
              cancel();
              reject(req.signal?.reason ?? new Error("aborted"));
            };
            const cancel = clock.after(ms, () => {
              if (done) return;
              done = true;
              req.signal?.removeEventListener("abort", onAbort);
              resolve();
            }, pod.podId);
            req.signal?.addEventListener("abort", onAbort, { once: true });
          });

        try {
          if (shouldCallWait) {
            const part = `WAIT_FOR_COMPUTER(${unanswered.join(",")}) `;
            await waitPodMs(Math.floor(prof.chunkMs / 2));
            req.onTextDelta?.(part);
            const toolCallId = `tc_wait_${run.id}_${run.epoch}`;
            return {
              model: req.config.model,
              stopReason: "tool_use",
              content: [
                { type: "text", text: part },
                { type: "tool_use", id: toolCallId, name: "helm_wait_for_computer", input: {} },
              ],
              usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
              costUsd: 0,
            };
          } else if (alreadyCalledWait) {
            const handoffText = `WAITING_FOR_ORIGINAL(${unanswered.join(",")})`;
            await waitPodMs(Math.floor(prof.chunkMs / 2));
            req.onTextDelta?.(handoffText);
            return {
              model: req.config.model,
              stopReason: "end_turn",
              content: [{ type: "text", text: handoffText }],
              usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
              costUsd: 0,
            };
          } else if (completedTools < prof.toolRounds) {
            const part1 = `WORK(${unanswered.join(",")}) `;
            await waitPodMs(Math.floor(prof.chunkMs / 2));
            req.onTextDelta?.(part1);
            await waitPodMs(Math.floor(prof.chunkMs / 2));
            const toolCallId = `tc_${run.id}_${run.epoch}_${completedTools + 1}`;
            return {
              model: req.config.model,
              stopReason: "tool_use",
              content: [
                { type: "text", text: part1 },
                { type: "tool_use", id: toolCallId, name: "work_tool", input: { step: completedTools + 1, durationMs: prof.toolMs, tag: primaryTag } },
              ],
              usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
              costUsd: 0,
            };
          } else {
            const ans = `ANS(${unanswered.join(",")})`;
            const mid = Math.max(1, Math.floor(ans.length / 2));
            await waitPodMs(Math.floor(prof.chunkMs / 2));
            req.onTextDelta?.(ans.slice(0, mid));
            await waitPodMs(Math.floor(prof.chunkMs / 2));
            req.onTextDelta?.(ans.slice(mid));
            return {
              model: req.config.model,
              stopReason: "end_turn",
              content: [{ type: "text", text: ans }],
              usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
              costUsd: 0,
            };
          }
        } finally {
          pod.activeLlm.delete(run.id);
          llmWorkLog.push({ t: clock.now, podId: pod.podId, runId: run.id, epoch: run.epoch, kind: "end" });
        }
      },
    };
  }

  function checkConcurrentWork(pod: SimPod, runId: string, epoch: number, what: string): void {
    const tickMs = Math.min(1000, TIMING.beatMs / 2, TIMING.gapMs / 4);
    const podInWakeGrace = clock.now - pod.unannouncedWakeAt <= tickMs;
    if (!pod.hubDetached && pod.sleptWithGoodbye && pod.sentLeavingAt > 0 && clock.now > pod.sentLeavingAt) {
      fail("WORK_AFTER_GOODBYE", `${pod.name} did ${what} on ${runId} (ep ${epoch}) while asleep after goodbye`);
    }
    if (!pod.hubDetached && !podInWakeGrace && pod.boundToHub && pod.lastBeatSentAnsweredAt > 0 && clock.now - pod.lastBeatSentAnsweredAt > OWNER_STOPS_MS + 2500) {
      fail(
        "RULE_2_WORK_PAST_CUTOFF",
        `${pod.name} did ${what} on ${runId} (ep ${epoch}) ${clock.now - pod.lastBeatSentAnsweredAt}ms after last answered beat (OWNER_STOPS_MS=${OWNER_STOPS_MS})`,
      );
    }
    // Check if another pod currently has an unfrozen tool process for this SAME runId!
    const map = activeToolWork.get(runId);
    if (map) {
      for (const [otherPodId, info] of map) {
        if (otherPodId === pod.podId) continue;
        const otherPod = pods.find((p) => p.podId === otherPodId);
        if (!otherPod || !otherPod.up || otherPod.cpuFrozen) continue;
        const otherProc = otherPod.signals.get(info.pid);
        if (!otherProc || otherProc.state !== "running") continue;
        // Admitted exception: one of the two pods JUST woke from an unannounced sleep and helmd hasn't ticked yet (<= tickMs)
        const otherInWakeGrace = clock.now - otherPod.unannouncedWakeAt <= tickMs;
        if (!podInWakeGrace && !otherInWakeGrace) {
          fail(
            "CONCURRENT_WORK_ON_RUN",
            `Two computers working on ${runId} at once (${what}): ${pod.name} (epoch ${epoch}) and ${otherPod.name} (epoch ${info.epoch}, tool pid=${info.pid} running)`,
          );
        }
      }
    }
    // Check if another pod ALSO has an active un-held LLM iteration for this SAME runId!
    for (const otherPod of pods) {
      if (otherPod.podId === pod.podId || !otherPod.up || otherPod.cpuFrozen) continue;
      const otherLlm = otherPod.activeLlm.get(runId);
      if (!otherLlm) continue;
      // If otherPod is NOT holding this run (it still thinks it owns it and hasn't been frozen/held)
      if (!otherPod.continuity.holds(runId) && !pod.continuity.holds(runId)) {
        const otherInWakeGrace = clock.now - otherPod.unannouncedWakeAt <= tickMs;
        if (!podInWakeGrace && !otherInWakeGrace) {
          fail(
            "CONCURRENT_LLM_ON_RUN",
            `Two computers un-held in LLM on ${runId} at once (${what}): ${pod.name} (epoch ${epoch}) and ${otherPod.name} (epoch ${otherLlm.epoch})`,
          );
        }
      }
    }
  }

  function registerSimTools(pod: SimPod): void {
    registerWaitTool(pod.tools, () => pod.continuity);
    pod.tools.register({
      name: "work_tool",
      title: "Work Tool",
      description: "Simulated long-running CLI tool process",
      input: z.object({ step: z.number(), durationMs: z.number(), tag: z.string() }),
      readOnly: false,
      run: async ({ step, durationMs, tag }, ctx) => {
        const runId = ctx.runId!;
        const run = pod.core.runs.get(runId);
        const epoch = run?.epoch ?? 1;
        checkConcurrentWork(pod, runId, epoch, "tool_start");

        return await new Promise((resolve, reject) => {
          let remaining = durationMs;
          let finished = false;
          let stepCancel: (() => void) | undefined;

          const proc = pod.signals.spawn(runId, (sig) => {
            if (sig === "kill" && !finished) {
              cleanup();
              reject(new Error("process killed"));
            }
          });
          pod.toolProcs.set(proc.pid, runId);
          let runMap = activeToolWork.get(runId);
          if (!runMap) activeToolWork.set(runId, (runMap = new Map()));
          runMap.set(pod.podId, { pid: proc.pid, epoch, startedAt: clock.now });

          const cleanup = () => {
            finished = true;
            stepCancel?.();
            pod.toolProcs.delete(proc.pid);
            activeToolWork.get(runId)?.delete(pod.podId);
            ctx.signal?.removeEventListener("abort", onAbort);
          };

          const onAbort = () => {
            if (finished) return;
            // Matches CliRunner: aborting signal kills the process tree even if stopped!
            pod.signals.kill([proc.pid]);
            cleanup();
            reject(ctx.signal?.reason ?? new Error("aborted"));
          };
          ctx.signal?.addEventListener("abort", onAbort, { once: true });
          if (ctx.signal?.aborted) return onAbort();

          const scheduleTick = () => {
            if (finished) return;
            stepCancel = clock.after(250, () => {
              if (finished) return;
              if (proc.state === "killed") {
                cleanup();
                reject(new Error("process killed"));
                return;
              }
              if (proc.state === "stopped") {
                // SIGSTOPped: makes no progress while frozen, keeps waiting
                scheduleTick();
                return;
              }
              checkConcurrentWork(pod, runId, epoch, "tool_tick");
              remaining -= 250;
              if (remaining <= 0) {
                proc.state = "exited";
                cleanup();
                resolve({ ok: true, step, tag });
              } else {
                scheduleTick();
              }
            }, pod.podId);
          };
          scheduleTick();
        });
      },
    });
  }

  function bootPod(pod: SimPod): void {
    pod.core = new HelmCore({
      path: pod.dbPath,
      podId: pod.podId,
      clock: () => new Date(clock.now),
    });
    pod.eventHub = new EventHub();
    pod.store = new CheckpointStore(pod.runsDir);
    pod.boundToHub = !!pod.store.boundHub();
    pod.lastBeatSentAnsweredAt = -Infinity;
    pod.sentLeavingAt = -Infinity;
    pod.signals.setSave((marks) => pod.store.saveProcesses(marks));
    pod.toolProcs = new Map();
    pod.inflightAborts = new Set();
    pod.activeLlm = new Map();
    pod.syncInflight = undefined;
    pod.syncNext = undefined;

    const secrets = new SecretStore(undefined, { ANTHROPIC_API_KEY: "test-key" });
    const llm = new LlmRouter({
      secrets,
      providers: { anthropic: makeLlmProvider(pod) },
    });
    pod.tools = new ToolRegistry(pod.core);
    pod.computers = new Computers({
      core: pod.core,
      canRun: (cfg) => cfg.provider === "anthropic",
      cloudFolder: () => undefined,
      alwaysOn: false,
    });

    pod.core.subscribe((e, remote) => {
      pod.eventHub.publish(e);
      if (opts.verbose && (e.type === "run.started" || e.type === "run.updated" || e.type === "run.finished")) {
        log(`  [${pod.name}] ${remote ? "remote" : "local"} ${e.type} ${e.run.id} status=${e.run.status} pod=${e.run.podId} ep=${e.run.epoch} wait=${JSON.stringify(e.run.waiting ?? [])}`);
      }
      if (opts.verbose && e.type === "message.created") {
        log(`  [${pod.name}] ${remote ? "remote" : "local"} msg ${e.message.id} by=${e.message.authorType} run=${e.message.runId} at=${e.message.createdAt} "${e.message.content.slice(0, 60)}"`);
      }
      if (!remote && e.type === "message.created" && e.message.authorType === "agent" && e.message.runId) {
        const ansMatch = /ANS\(([^()]+)\)/.exec(e.message.content);
        if (ansMatch) {
          const run = pod.core.runs.get(e.message.runId);
          completions.push({
            runId: e.message.runId,
            epoch: run?.epoch ?? 1,
            podId: pod.podId,
            threadId: e.message.threadId as ThreadId,
            at: clock.now,
            answeredTags: ansMatch[1]!.split(",").map((s) => s.trim()).filter(Boolean),
            messageId: e.message.id,
          });
        }
      }
    });

    pod.runtime = new AgentRuntime({
      continuity: () => pod.continuity,
      roleHere: (role) => pod.computers.roleHere(role),
      core: pod.core,
      hub: pod.eventHub,
      llm,
      tools: pod.tools,
      logger: noopLogger,
      maxTurns: 12,
      connectorSummary: () => "",
    });

    pod.continuity = new RunContinuity({
      core: pod.core,
      hub: pod.eventHub,
      logger: noopLogger,
      podName: pod.name,
      store: pod.store,
      runtime: () => pod.runtime,
      computers: pod.computers,
      runHub: () => makeRunHub(pod),
      hubSetUp: () => pod.boundToHub,
      toolProcesses: () => [...pod.toolProcs].map(([pid, runId]) => ({ pid, runId })),
      files: {
        unsent: async () => [],
        sync: async () => {},
        has: () => true,
      },
      dropRequests: () => {
        for (const ac of pod.inflightAborts) ac.abort();
      },
      forms: {
        asks: () => [],
        answers: () => [],
        setForeign: () => {},
        receive: () => {},
      },
      timing: TIMING,
      clock: clock.forPod(pod.podId),
      signals: pod.signals,
    });

    registerSimTools(pod);
    pod.core.ensureDefaultMainAgent({ modelConfig });
    pod.core.registerPod({ id: pod.podId, name: pod.name, baseUrl: `http://127.0.0.1:400${pod.idx}`, status: "online", capabilities: { os: "macos", arch: "arm64" } });
    pod.computers.publish();
    pod.up = true;
    pod.runtime.start();
    pod.continuity.start(true);
  }

  // Create pods
  for (let i = 0; i < scenario.podCount; i++) {
    const podId = deterministicId("pod", `fuzz-pod-${i}`, BASE_TIME + i) as PodId;
    const podDir = join(dir, `pod-${i}`);
    mkdirSync(podDir, { recursive: true });
    const pod: SimPod = {
      idx: i,
      podId,
      name: `Mac-${i}`,
      dbPath: join(podDir, "core.db"),
      runsDir: join(podDir, "runs"),
      signals: new FakeSignals(),
      cpuFrozen: false,
      unannouncedWakeAt: -Infinity,
      sleptWithGoodbye: false,
      netMode: "normal",
      hubDetached: false,
      up: false,
      core: null as unknown as HelmCore,
      eventHub: null as unknown as EventHub,
      store: null as unknown as CheckpointStore,
      computers: null as unknown as Computers,
      tools: null as unknown as ToolRegistry,
      runtime: null as unknown as AgentRuntime,
      continuity: null as unknown as RunContinuity,
      toolProcs: new Map(),
      inflightAborts: new Set(),
      lastBeatSentAnsweredAt: -Infinity,
      boundToHub: false,
      sentLeavingAt: -Infinity,
      activeLlm: new Map(),
    };
    pods.push(pod);
    if (i < scenario.initialPods) bootPod(pod);
  }

  // Seed threads & placement on pod 0 and sync everyone initially
  const roleId = pods[0]!.core.getDefaultRoleId()!;
  for (let t = 0; t < scenario.threadCount; t++) {
    const tid = threadIds[t]!;
    pods[0]!.core.oplog.commit("threads", tid, "upsert", {
      id: tid,
      kind: "side_chat",
      title: `Chat ${t}`,
      role_id: roleId,
      task_id: null,
      status: "active",
      pinned_pod_id: scenario.pinnedThread?.threadIdx === t ? pods[scenario.pinnedThread.podIdx]!.podId : null,
      unread_count: 0,
      created_at: new Date(clock.now).toISOString(),
      updated_at: new Date(clock.now).toISOString(),
    });
  }
  const placementOrder = scenario.placementOrder.map((x) => (x === "here" ? "here" : pods[x]!.podId));
  pods[0]!.core.setRunPlacement({ order: placementOrder, off: [] });

  // Continuous invariant checker run on every clock step
  const checkStepInvariants = () => {
    if (failure) return;
    for (const pod of pods) {
      // Check Rule 6: on an awake running pod, no process may be SIGSTOPped unless one of its runs is held (or pod is asleep)
      if (pod.up && !pod.cpuFrozen && !pod.sleptWithGoodbye) {
        for (const proc of pod.signals.stoppedProcs()) {
          // Allow only while continuity holds its run
          if (!pod.continuity.holds(proc.runId)) {
            if (proc.stoppedAt === undefined) proc.stoppedAt = clock.now;
            // Give a 1-tick grace (e.g. during tick thaw); if still stopped after 2500ms, FAIL!
            if (clock.now - proc.stoppedAt > 2500) {
              fail(
                "PROCESS_LEFT_STOPPED",
                `${pod.name} left process pid=${proc.pid} (run=${proc.runId}) in SIGSTOP while run is not held (stopped for ${clock.now - proc.stoppedAt}ms)`,
              );
              return;
            }
          } else {
            proc.stoppedAt = undefined;
          }
        }
      }
      // Check Rule 6 after graceful stop (pod is down without crash)
      if (!pod.up) {
        // Note: on crash, orphan processes might exist until reboot; checked at quiescence.
      }
    }
  };

  try {
    // Initial warmup (15s) so all pods beat to Hub, learn `others: true`, and sync initial threads, capabilities & placement
    await clock.advanceTo(clock.now + 15_000, checkStepInvariants);

    // Execute scenario actions!
    for (let stepIdx = 0; stepIdx < scenario.actions.length && !failure; stepIdx++) {
      const act = scenario.actions[stepIdx]!;
      log(`ACT[${stepIdx}] ${JSON.stringify(act)}`);

      switch (act.kind) {
        case "wait": {
          await clock.advanceTo(clock.now + act.ms, checkStepInvariants);
          break;
        }
        case "send": {
          const pod = pods[act.podIdx]!;
          if (!pod.up || pod.cpuFrozen) break;
          const threadId = threadIds[act.threadIdx]!;
          if (!pod.core.getThread(threadId)) break;
          podContext.run(pod.podId, () => {
            const knownTagsBeforeSend = new Set<string>();
            for (const m of pod.core.threads.recentTranscript(threadId, 500)) {
              if (m.authorType === "owner") {
                const match = /MSG:(M\d+)/.exec(m.content);
                if (match) knownTagsBeforeSend.add(match[1]!);
              }
            }
            const leftWithoutCheckpoint = new Set<string>(
              pod.core.listActiveRuns()
                .filter((r) => r.threadId === threadId && r.status === "running" && r.podId !== pod.podId && !hubEverGotCheckpoint.has(r.id) && !pod.continuity.online().includes(r.podId))
                .map((r) => r.id),
            );
            const res = pod.core.sendToThread(threadId, {
              authorType: "owner",
              authorId: "owner",
              authorName: "Owner",
              content: `MSG:${act.msgTag}`,
              wake: true,
              delivery: act.delivery,
            });
            sentMessages.push({
              tag: act.msgTag,
              messageId: res.message.id,
              threadId,
              sentAt: clock.now,
              sentOnPod: pod.podId,
              delivery: act.delivery,
              steered: !!res.steered,
              initialRunId: res.runId,
              knownTagsBeforeSend,
              leftWithoutCheckpoint,
            });
            log(`  -> sent ${act.msgTag} on ${pod.name} thr=${threadId} run=${res.runId} steered=${res.steered ?? false}`);
          });
          await clock.flushMicrotasks();
          break;
        }
        case "send_burst": {
          const pod = pods[act.podIdx]!;
          if (!pod.up || pod.cpuFrozen) break;
          const threadId = threadIds[act.threadIdx]!;
          if (!pod.core.getThread(threadId)) break;
          for (const tag of act.tags) {
            podContext.run(pod.podId, () => {
              const knownTagsBeforeSend = new Set<string>();
              for (const m of pod.core.threads.recentTranscript(threadId, 500)) {
                if (m.authorType === "owner") {
                  const match = /MSG:(M\d+)/.exec(m.content);
                  if (match) knownTagsBeforeSend.add(match[1]!);
                }
              }
              const leftWithoutCheckpoint = new Set<string>(
                pod.core.listActiveRuns()
                  .filter((r) => r.threadId === threadId && r.status === "running" && r.podId !== pod.podId && !hubEverGotCheckpoint.has(r.id) && !pod.continuity.online().includes(r.podId))
                  .map((r) => r.id),
              );
              const res = pod.core.sendToThread(threadId, {
                authorType: "owner",
                authorId: "owner",
                authorName: "Owner",
                content: `MSG:${tag}`,
                wake: true,
                delivery: act.delivery,
              });
              sentMessages.push({
                tag,
                messageId: res.message.id,
                threadId,
                sentAt: clock.now,
                sentOnPod: pod.podId,
                delivery: act.delivery,
                steered: !!res.steered,
                initialRunId: res.runId,
                knownTagsBeforeSend,
                leftWithoutCheckpoint,
              });
              log(`  -> burst ${tag} on ${pod.name} thr=${threadId} run=${res.runId} steered=${res.steered ?? false}`);
            });
            await clock.advanceTo(clock.now + 50, checkStepInvariants);
          }
          break;
        }
        case "stop_run": {
          const pod = pods[act.podIdx]!;
          if (!pod.up || pod.cpuFrozen) break;
          const threadId = threadIds[act.threadIdx]!;
          const active = pod.core.listActiveRuns().filter((r) => r.threadId === threadId);
          if (!active.length) break;
          const target =
            act.which === "first"
              ? active[0]!
              : act.which === "last"
                ? active[active.length - 1]!
                : active.find((r) => r.status === "queued") ?? active[0]!;
          podContext.run(pod.podId, () => {
            try {
              pod.core.cancelRun(target.id);
              stopRecords.push({
                runId: target.id,
                threadId,
                at: clock.now,
                byPod: pod.podId,
                statusBefore: target.status,
                waitingBefore: target.waiting ?? [],
              });
              log(`  -> STOP ${target.id} (was ${target.status} on ${target.podId}) by ${pod.name}`);
            } catch {
              // already terminal
            }
          });
          await clock.flushMicrotasks();
          break;
        }
        case "sleep_goodbye": {
          const pod = pods[act.podIdx]!;
          if (!pod.up || pod.cpuFrozen) break;
          pod.sleptWithGoodbye = true;
          const p = podContext.run(pod.podId, () => pod.continuity.sleeping());
          if (act.slamAfterMs !== undefined) {
            // Lid slams shut before sleeping() finishes!
            await clock.advanceTo(clock.now + act.slamAfterMs, checkStepInvariants);
            pod.cpuFrozen = true;
          } else {
            // Wait up to 2000ms for sleeping() to finish, then freeze CPU
            let finished = false;
            void p.finally(() => {
              finished = true;
            });
            const deadline = clock.now + 2000;
            while (!finished && clock.now < deadline) {
              await clock.advanceTo(Math.min(deadline, clock.now + 100), checkStepInvariants);
            }
            pod.cpuFrozen = true;
          }
          break;
        }
        case "sleep_dark": {
          const pod = pods[act.podIdx]!;
          if (!pod.up || pod.cpuFrozen) break;
          pod.sleptWithGoodbye = false;
          pod.cpuFrozen = true;
          break;
        }
        case "dark_wake": {
          const pod = pods[act.podIdx]!;
          if (!pod.up || !pod.cpuFrozen) break;
          pod.cpuFrozen = false;
          if (!pod.sleptWithGoodbye) pod.unannouncedWakeAt = clock.now;
          await clock.advanceTo(clock.now + act.awakeMs, checkStepInvariants);
          if (pod.up) pod.cpuFrozen = true;
          break;
        }
        case "wake": {
          const pod = pods[act.podIdx]!;
          if (!pod.up || !pod.cpuFrozen) break;
          pod.cpuFrozen = false;
          pod.sentLeavingAt = -Infinity;
          if (act.callWoke && pod.sleptWithGoodbye) {
            pod.sleptWithGoodbye = false;
            podContext.run(pod.podId, () => pod.continuity.woke());
          } else if (!pod.sleptWithGoodbye) {
            pod.unannouncedWakeAt = clock.now;
          } else {
            // Woke without app calling woke() -> relies on WOKE_ANYWAY_MS (60s)
            pod.sleptWithGoodbye = false;
          }
          await clock.flushMicrotasks();
          break;
        }
        case "helmd_stop": {
          const pod = pods[act.podIdx]!;
          if (!pod.up || pod.cpuFrozen) break;
          const stopP = podContext.run(pod.podId, () => pod.continuity.stop({ restarting: act.restarting }));
          let done = false;
          void stopP.finally(() => {
            done = true;
          });
          const deadline = clock.now + 6000;
          while (!done && clock.now < deadline) {
            await clock.advanceTo(Math.min(deadline, clock.now + 100), checkStepInvariants);
          }
          pod.runtime.stop();
          clock.cancelPodTimers(pod.podId);
          for (const ac of pod.inflightAborts) ac.abort();
          pod.core.close();
          pod.up = false;
          pod.cpuFrozen = false;
          pod.sleptWithGoodbye = false;
          // After graceful stop, ZERO processes of this pod may be stopped or running!
          const leftovers = pod.signals.liveProcs();
          if (leftovers.length > 0) {
            fail(
              "PROCESS_LEFT_AFTER_STOP",
              `${pod.name} left processes after graceful helmd stop: ${leftovers.map((p) => `pid=${p.pid}(${p.state},run=${p.runId})`).join(", ")}`,
            );
          }
          break;
        }
        case "helmd_crash": {
          const pod = pods[act.podIdx]!;
          if (!pod.up) break;
          // Model OS process death: no continuity.stop(), and no further JS timers/microtasks may touch core.db.
          const c = pod.continuity as unknown as { stopped: boolean; link: { end(): void } };
          c.stopped = true;
          c.link.end();
          pod.runtime.stop();
          clock.cancelPodTimers(pod.podId);
          for (const ac of pod.inflightAborts) ac.abort();
          pod.core.close();
          pod.up = false;
          pod.cpuFrozen = false;
          pod.sleptWithGoodbye = false;
          pod.signals.simulateWatcherOnCrash(act.watcherWorks);
          break;
        }
        case "helmd_start": {
          const pod = pods[act.podIdx]!;
          if (pod.up) break;
          pod.cpuFrozen = false;
          pod.sleptWithGoodbye = false;
          podContext.run(pod.podId, () => bootPod(pod));
          await clock.flushMicrotasks();
          break;
        }
        case "hub_down": {
          hub.shutdown();
          break;
        }
        case "hub_up": {
          if (!hub.up) {
            hub.boot();
            hubStartedAt = clock.now;
          }
          break;
        }
        case "hub_restart": {
          hub.shutdown();
          hub.boot();
          hubStartedAt = clock.now;
          break;
        }
        case "net_mode": {
          pods[act.podIdx]!.netMode = act.mode;
          break;
        }
        case "direct_sync": {
          const from = pods[act.fromIdx]!;
          const to = pods[act.toIdx]!;
          if (from.up && !from.cpuFrozen && to.up && !to.cpuFrozen && from.idx !== to.idx) {
            podContext.run(to.podId, () => {
              to.core.pullFrom(from.core);
            });
            await clock.flushMicrotasks();
          }
          break;
        }
        case "hub_detach": {
          pods[act.podIdx]!.hubDetached = act.detached;
          if (act.detached) pods[act.podIdx]!.boundToHub = false;
          break;
        }
        case "boot_late_pod": {
          const pod = pods[act.podIdx]!;
          if (!pod.up) {
            pod.cpuFrozen = false;
            pod.sleptWithGoodbye = false;
            podContext.run(pod.podId, () => bootPod(pod));
            await clock.flushMicrotasks();
          }
          break;
        }
      }
    }

    if (failure) return failure;

    /* ---------------------- Quiescence / Settle Phase ---------------------- */
    log("=== QUIESCENCE: restoring Hub & network ===");
    if (!hub.up) {
      hub.boot();
      hubStartedAt = clock.now;
    }
    for (const pod of pods) {
      pod.netMode = "normal";
      pod.hubDetached = false;
      if (scenario.leaveAsleepAtEnd === pod.idx && pods.length >= 2) {
        // Leave this one computer asleep to verify takeover liveness!
        continue;
      }
      if (!pod.up) {
        pod.cpuFrozen = false;
        pod.sleptWithGoodbye = false;
        podContext.run(pod.podId, () => bootPod(pod));
      } else if (pod.cpuFrozen) {
        pod.cpuFrozen = false;
        pod.sentLeavingAt = -Infinity;
        if (pod.sleptWithGoodbye) {
          pod.sleptWithGoodbye = false;
          podContext.run(pod.podId, () => pod.continuity.woke());
        } else {
          pod.unannouncedWakeAt = clock.now;
        }
      }
    }

    // Advance virtual time generously (240 seconds) so all takeovers, WOKE_ANYWAY, and queued turns finish!
    await clock.advanceTo(clock.now + 240_000, checkStepInvariants);
    if (failure) return failure;

    // Force one final sync among all awake pods so we can check convergence
    const awakePods = pods.filter((p) => p.up && !p.cpuFrozen);
    for (const pod of awakePods) {
      void podContext.run(pod.podId, () => doPodSync(pod).catch(() => undefined));
    }
    await clock.advanceTo(clock.now + 5_000, checkStepInvariants);
    for (const pod of awakePods) {
      void podContext.run(pod.podId, () => doPodSync(pod).catch(() => undefined));
    }
    await clock.advanceTo(clock.now + 5_000, checkStepInvariants);
    if (failure) return failure;

    /* ---------------------- Quiescence Invariant Checks -------------------- */

    // 1. No process left stopped (SIGSTOP) or leaked running on any awake pod!
    for (const pod of awakePods) {
      const stopped = pod.signals.stoppedProcs();
      if (stopped.length > 0) {
        fail("QUIESCENCE_PROCESS_STOPPED", `${pod.name} still has SIGSTOPped processes: ${JSON.stringify(stopped)}`);
        return failure;
      }
      const running = pod.signals.runningProcs();
      if (running.length > 0) {
        fail("QUIESCENCE_PROCESS_RUNNING", `${pod.name} still has running processes at quiescence: ${JSON.stringify(running)}`);
        return failure;
      }
    }

    // 2. Check convergence across all awake pods
    const refPod = awakePods[0]!;
    for (const pod of awakePods.slice(1)) {
      const refRuns = refPod.core.listRuns({ limit: 500 }).items.map((r) => `${r.id}:${r.status}:${r.podId}:${r.epoch}`).sort();
      const podRuns = pod.core.listRuns({ limit: 500 }).items.map((r) => `${r.id}:${r.status}:${r.podId}:${r.epoch}`).sort();
      if (JSON.stringify(refRuns) !== JSON.stringify(podRuns)) {
        fail("DIVERGENT_RUNS", `${refPod.name} vs ${pod.name} disagree on runs:\n  ref=${JSON.stringify(refRuns)}\n  pod=${JSON.stringify(podRuns)}`);
        return failure;
      }
      for (const tid of threadIds) {
        const refMsgs = refPod.core.threads.recentTranscript(tid, 500).map((m) => `${m.id}:${m.content}`);
        const podMsgs = pod.core.threads.recentTranscript(tid, 500).map((m) => `${m.id}:${m.content}`);
        if (JSON.stringify(refMsgs) !== JSON.stringify(podMsgs)) {
          fail("DIVERGENT_TRANSCRIPT", `${refPod.name} vs ${pod.name} disagree on transcript of ${tid}`);
          return failure;
        }
      }
    }

    // 2b. Every run where Stop (cancelRun) succeeded on an awake/synced pod MUST be cancelled at quiescence
    const allRuns = refPod.core.listRuns({ limit: 500 }).items;
    const awakeIds = new Set(awakePods.map((p) => p.podId));
    for (const st of stopRecords) {
      if (!awakeIds.has(st.byPod)) continue;
      const r = allRuns.find((x) => x.id === st.runId);
      if (r && r.status !== "cancelled") {
        fail("CANCELLED_RUN_RESURRECTED", `Run ${st.runId} was cancelled by ${st.byPod} at +${st.at - BASE_TIME}ms but ended with status=${r.status} (ep=${r.epoch}, pod=${r.podId})`);
        return failure;
      }
    }

    // 3. Liveness: no run stuck non-terminal while an able computer reaches the Hub!
    for (const run of allRuns) {
      if (isTerminalRunStatus(run.status)) continue;
      const thread = refPod.core.getThread(run.threadId);
      // Admitted reasons a run might still be non-terminal when ONE pod is left asleep:
      const pinnedToSleeper = thread?.pinnedPodId && !awakeIds.has(thread.pinnedPodId);
      const staysOnSleeper = run.stays && !awakeIds.has(run.podId);
      const keptBySleeper = !awakeIds.has(run.podId) && hubSeenPod.get(run.podId)?.yields === false;
      const startedWithoutHubCheckpoint = run.status === "running" && !awakeIds.has(run.podId) && !hubEverGotCheckpoint.has(run.id);
      if ((!awakeIds.has(run.podId) && hubHeardEnd.has(run.id)) || pinnedToSleeper || staysOnSleeper || keptBySleeper || startedWithoutHubCheckpoint) continue;
      fail(
        "RUN_STUCK_FOREVER",
        `Run ${run.id} (thread=${run.threadId}, status=${run.status}, pod=${run.podId}, epoch=${run.epoch}, waiting=${JSON.stringify(run.waiting)}) ` +
          `stuck non-terminal at quiescence while awakePods=[${awakePods.map((p) => `${p.name}:${p.podId}`).join(",")}]`,
      );
      return failure;
    }

    // 4. Message integrity per chat: no message lost, answered twice, or out of order!
    const cancelledRunIds = new Set(allRuns.filter((r) => r.status === "cancelled").map((r) => r.id));
    const maxEpochFailedRunIds = new Set(
      allRuns.filter((r) => r.status === "failed" && r.error?.includes("started many times")).map((r) => r.id),
    );
    const unexpectedFailed = allRuns.filter((r) => r.status === "failed" && !maxEpochFailedRunIds.has(r.id));
    if (unexpectedFailed.length > 0) {
      fail(
        "UNEXPECTED_RUN_FAILURE",
        `Runs failed unexpectedly: ${unexpectedFailed.map((r) => `${r.id}(epoch=${r.epoch},pod=${r.podId},err=${r.error})`).join("; ")}`,
      );
      return failure;
    }

    for (const threadId of threadIds) {
      const transcript = refPod.core.threads.recentTranscript(threadId, 500);
      const chatSent = sentMessages.filter((m) => m.threadId === threadId);
      const chatStops = stopRecords.filter((s) => s.threadId === threadId);
      const chatRuns = allRuns.filter((r) => r.threadId === threadId);
      const chatHadStop = chatStops.length > 0;
      const chatHadMaxEpoch = chatRuns.some((r) => maxEpochFailedRunIds.has(r.id));

      // Map each message tag to its index in the transcript and its ANS(...) replies
      const msgIndex = new Map<string, number>();
      const ansByTag = new Map<string, { idx: number; msgId: string; runId: string; content: string }[]>();

      transcript.forEach((m, idx) => {
        if (m.authorType === "owner") {
          const match = /MSG:(M\d+)/.exec(m.content);
          if (match) msgIndex.set(match[1]!, idx);
        } else if (m.authorType === "agent") {
          const match = /ANS\(([^()]+)\)/.exec(m.content);
          if (match) {
            for (const tag of match[1]!.split(",").map((s) => s.trim()).filter(Boolean)) {
              const list = ansByTag.get(tag) ?? [];
              list.push({ idx, msgId: m.id, runId: m.runId ?? "", content: m.content });
              ansByTag.set(tag, list);
            }
          }
        }
      });

      for (const s of chatSent) {
        if (!msgIndex.has(s.tag)) {
          // Was the message sent on a pod that was left asleep and never synced?
          if (!awakeIds.has(s.sentOnPod)) continue;
          fail("MESSAGE_MISSING_FROM_TRANSCRIPT", `Sent message ${s.tag} (${s.messageId}) missing from converged transcript of ${threadId}`);
          return failure;
        }
        const mIdx = msgIndex.get(s.tag)!;
        const answers = ansByTag.get(s.tag) ?? [];

        // Check answered twice!
        // Two turns on two computers that did not know of each other both read a message whose own turn was stopped before.
        const alongside = new Set(answers.map((a) => chatRuns.find((r) => r.id === a.runId)?.podId)).size > 1 && chatStops.some((st) => st.waitingBefore.includes(s.messageId));
        // A turn that was stopped elsewhere before anybody heard of its end does not count: the next one reads the message as unanswered.
        if (answers.filter((a) => !chatStops.some((st) => st.runId === a.runId)).length > 1 && !alongside) {
          const distinctRunIds = new Set(answers.map((a) => a.runId));
          if (distinctRunIds.size > 1) {
            fail(
              "MESSAGE_ANSWERED_TWICE_DIFF_RUNS",
              `Message ${s.tag} in ${threadId} answered by multiple runs: ${JSON.stringify(answers)}`,
            );
            return failure;
          }
          // Same runId: check if admitted ("two endings" only if earlier epoch finished BEFORE OWNER_STOPS_MS and NOT after leaving)
          const runComps = completions.filter((c) => c.runId === answers[0]!.runId && c.answeredTags.includes(s.tag));
          const distinctEpochs = new Set(runComps.map((c) => c.epoch));
          if (distinctEpochs.size <= 1) {
            fail(
              "MESSAGE_ANSWERED_TWICE_SAME_EPOCH",
              `Message ${s.tag} in ${threadId} answered twice in same epoch of ${answers[0]!.runId}: ${JSON.stringify(answers)}`,
            );
            return failure;
          }
          // Even for different epochs of same run: verify the earlier pod did NOT finish after leaving or after OWNER_STOPS_MS!
          // (We flag if the earlier pod finished after its own Hub-silence cutoff, or if Hub already knew it ended)
          const sorted = [...runComps].sort((a, b) => a.epoch - b.epoch);
          const earlier = sorted[0]!;
          const earlierPod = pods.find((p) => p.podId === earlier.podId)!;
          if (earlierPod.sentLeavingAt > 0 && earlier.at > earlierPod.sentLeavingAt) {
            fail(
              "ANSWERED_AFTER_GOODBYE",
              `Message ${s.tag} finished on ${earlierPod.name} AFTER goodbye, causing duplicate answer with ${sorted[1]!.podId}`,
            );
            return failure;
          }
        }

        // Check answer order: answer must appear AFTER the message!
        for (const a of answers) {
          if (a.idx <= mIdx) {
            fail(
              "ANSWER_BEFORE_MESSAGE",
              `Answer ${a.msgId} (${a.content}) appeared at idx ${a.idx} BEFORE message ${s.tag} at idx ${mIdx} in ${threadId}`,
            );
            return failure;
          }
        }

        // Check no message lost!
        if (answers.length === 0 && !chatHadMaxEpoch) {
          // Skip if the message's run is legitimately waiting on a pod left asleep at end (pinned / stays / kept / no Hub checkpoint)
          const initRun = s.initialRunId ? chatRuns.find((r) => r.id === s.initialRunId) : undefined;
          const thr = refPod.core.getThread(threadId);
          const waitingOnSleeper =
            (thr?.pinnedPodId && !awakeIds.has(thr.pinnedPodId)) ||
            (initRun && !isTerminalRunStatus(initRun.status) && !awakeIds.has(initRun.podId) && (
              initRun.stays ||
              hubHeardEnd.has(initRun.id) ||
              hubSeenPod.get(initRun.podId)?.yields === false ||
              (initRun.status === "running" && !hubEverGotCheckpoint.has(initRun.id))
            ));
          if (waitingOnSleeper) continue;

          // If no Stop happened in this chat, EVERY message MUST be answered!
          if (!chatHadStop) {
            fail(
              "MESSAGE_LOST",
              `Message ${s.tag} (${s.messageId}, initialRun=${s.initialRunId}) in ${threadId} has NO answer (no Stop in chat). ` +
                `Runs: ${JSON.stringify(chatRuns.map((r) => ({ id: r.id, status: r.status, pod: r.podId, epoch: r.epoch, waiting: r.waiting })))}`,
            );
            return failure;
          }
          // Even if Stop happened in this chat: if s.initialRunId was NOT cancelled (it completed!), then s MUST have been answered!
          if (s.initialRunId && !cancelledRunIds.has(s.initialRunId)) {
            if (initRun?.status === "completed") {
              fail(
                "MESSAGE_LOST_COMPLETED_RUN",
                `Message ${s.tag} (${s.messageId}) belonged to completed run ${s.initialRunId} in ${threadId} but was never answered! ` +
                  `Transcript: ${JSON.stringify(transcript.map((m) => ({ id: m.id, by: m.authorType, runId: m.runId, c: m.content })))}`,
              );
              return failure;
            }
          }
          // Also if a message was sent strictly AFTER the last Stop in this chat, it MUST be answered!
          const lastStopAt = Math.max(...chatStops.map((st) => st.at));
          if (s.sentAt > lastStopAt + 1000) {
            fail(
              "MESSAGE_LOST_AFTER_STOP",
              `Message ${s.tag} (${s.messageId}) sent at +${s.sentAt - BASE_TIME}ms AFTER last Stop (+${lastStopAt - BASE_TIME}ms) in ${threadId} was never answered! ` +
                `Runs: ${JSON.stringify(chatRuns.map((r) => ({ id: r.id, status: r.status, pod: r.podId, epoch: r.epoch, waiting: r.waiting })))}`,
            );
            return failure;
          }
        }
      }

      // Check relative causal answer ordering: if M_a was ALREADY known on M_b's pod when M_b was sent,
      // and M_b was NOT steered into an already-running turn (nor did M_a's run handBack with stays:true),
      // and they were answered by different messages/runs, ANS(M_a) must appear before ANS(M_b)!
      const ordered = chatSent
        .filter((s) => msgIndex.has(s.tag) && (ansByTag.get(s.tag)?.length ?? 0) > 0)
        .sort((a, b) => msgIndex.get(a.tag)! - msgIndex.get(b.tag)!);
      for (let i = 0; i < ordered.length; i++) {
        for (let j = i + 1; j < ordered.length; j++) {
          const a = ordered[i]!;
          const b = ordered[j]!;
          if (!b.knownTagsBeforeSend.has(a.tag)) continue;
          if (b.steered) continue;
          // A computer that is off the Hub does not wait for the others.
          if (scenario.actions.some((x) => x.kind === "hub_detach" && x.detached && pods[x.podIdx]!.podId === b.sentOnPod)) continue;
          const ansA = ansByTag.get(a.tag)![0]!;
          const ansB = ansByTag.get(b.tag)![0]!;
          const runA = allRuns.find((r) => r.id === ansA.runId);
          const initRunA = a.initialRunId ? allRuns.find((r) => r.id === a.initialRunId) : undefined;
          const handedBackA = transcript.some((m) => {
            if (m.authorType !== "agent") return false;
            const match = /WAITING_FOR_ORIGINAL\(([^()]+)\)/.exec(m.content);
            return !!match && match[1]!.split(",").map((t) => t.trim()).includes(a.tag);
          });
          if (runA?.stays || initRunA?.stays || handedBackA) continue;
          // Rule 3 + lid-open: a run the Hub refused to give away because its computer left the Hub does not hold up the chat.
          if ((a.initialRunId && hubKeptRuns.has(a.initialRunId)) || (runA && hubKeptRuns.has(runA.id))) continue;
          // Rule 1: a running turn whose computer went offline before any checkpoint reached the Hub cannot be taken over,
          // so later turns proceed with a leftNote rather than deadlocking the chat until that computer wakes.
          if ((a.initialRunId && b.leftWithoutCheckpoint.has(a.initialRunId)) || (runA && b.leftWithoutCheckpoint.has(runA.id))) continue;
          if (ansA.msgId !== ansB.msgId && ansA.idx > ansB.idx) {
            fail(
              "WRONG_ANSWER_ORDER",
              `In ${threadId}, ${b.tag} (msg idx ${msgIndex.get(b.tag)}, causally after ${a.tag}) was answered at idx ${ansB.idx} BEFORE earlier ${a.tag} (msg idx ${msgIndex.get(a.tag)}) answered at idx ${ansA.idx}`,
            );
            return failure;
          }
        }
      }
    }

    return failure;
  } finally {
    (Bun as { sleep: typeof Bun.sleep }).sleep = origBunSleep;
    for (const pod of pods) {
      if (pod.up) {
        try {
          const c = pod.continuity as unknown as { stopped: boolean; link: { end(): void } };
          c.stopped = true;
          c.link.end();
          pod.runtime.stop();
          clock.cancelPodTimers(pod.podId);
          for (const ac of pod.inflightAborts) ac.abort();
          pod.core.close();
        } catch {
          // ignore cleanup errors
        }
      }
    }
    hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/* -------------------------------------------------------------------------- */
/* Random Scenario Generator                                                  */
/* -------------------------------------------------------------------------- */

export function generateScenario(seed: number): Scenario {
  const rng = new Rng(seed);
  const profile = Math.abs(seed) % 8;
  const podCount = profile === 5 ? rng.int(2, 3) : profile === 7 ? rng.int(2, 3) : rng.int(2, 4);
  const initialPods = profile === 5 ? 1 : podCount;
  const threadCount = profile === 7 ? 2 : rng.int(2, 3);
  const actionCount = profile === 7 ? rng.int(12, 22) : rng.int(20, 42);

  // Randomize placement order
  const placementOrder: ("here" | number)[] = rng.chance(0.5)
    ? ["here"]
    : [rng.int(0, podCount - 1), "here"];

  const pinnedThread = profile !== 7 && rng.chance(0.12)
    ? { threadIdx: rng.int(0, threadCount - 1), podIdx: rng.int(0, podCount - 1) }
    : undefined;

  const workProfile: Scenario["workProfile"] = {};
  let msgSeq = 1;
  const nextTag = (overrides?: Partial<{ toolRounds: number; chunkMs: number; toolMs: number; callWaitOnMoved: boolean }>) => {
    const tag = `M${msgSeq++}`;
    workProfile[tag] = {
      toolRounds: profile === 6 ? rng.pick([1, 2]) : rng.pick([0, 1, 1, 2]),
      chunkMs: rng.int(300, 2000),
      toolMs: rng.int(1200, 7000),
      ...(profile === 6 && rng.chance(0.5) ? { callWaitOnMoved: true } : {}),
      ...overrides,
    };
    return tag;
  };

  const actions: Action[] = [];

  // Profile 7: Two-computer real-world edge cases:
  // (a) two queued runs from two computers + steer after takeover,
  // (b) goodbye after many steps that a sleeping computer never saw,
  // (c) messages typed within 0.2 s of waking after a turn moved on.
  if (profile === 7) {
    const mode = rng.int(0, 2);
    const thr = 0;
    if (mode === 0) {
      // (a) Two queued runs from two computers, then takeover and a third message.
      actions.push({ kind: "send", podIdx: 0, threadIdx: thr, msgTag: nextTag({ toolRounds: 3, toolMs: 3000, chunkMs: 600 }), delivery: "followup" });
      actions.push({ kind: "wait", ms: rng.int(400, 1200) });
      actions.push({ kind: "send", podIdx: 0, threadIdx: thr, msgTag: nextTag({ toolRounds: 1, toolMs: 1500 }), delivery: "followup" });
      actions.push({ kind: "wait", ms: rng.int(200, 800) });
      actions.push({ kind: "send", podIdx: 1, threadIdx: thr, msgTag: nextTag({ toolRounds: 1, toolMs: 1500 }), delivery: "followup" });
      actions.push({ kind: "wait", ms: rng.int(300, 1000) });
      actions.push(rng.chance(0.5) ? { kind: "sleep_goodbye", podIdx: 0 } : { kind: "sleep_dark", podIdx: 0 });
      actions.push({ kind: "wait", ms: rng.int(2500, 50_000) });
      actions.push({ kind: "send", podIdx: 1, threadIdx: thr, msgTag: nextTag({ toolRounds: 0, chunkMs: 400 }), delivery: "steer" });
      actions.push({ kind: "wait", ms: rng.int(500, 3000) });
    } else if (mode === 1) {
      // (b) Sleeper sees step 1, sleeps while pod 0 completes many more steps and says goodbye, then sleeper wakes and takes over.
      actions.push({ kind: "send", podIdx: 0, threadIdx: thr, msgTag: nextTag({ toolRounds: 5, toolMs: 2000, chunkMs: 400 }), delivery: "followup" });
      actions.push({ kind: "wait", ms: rng.int(3000, 5500) });
      actions.push(rng.chance(0.5) ? { kind: "sleep_goodbye", podIdx: 1 } : { kind: "sleep_dark", podIdx: 1 });
      actions.push({ kind: "wait", ms: rng.int(6000, 9000) });
      if (rng.chance(0.5)) actions.push({ kind: "hub_restart" });
      actions.push({ kind: "sleep_goodbye", podIdx: 0 });
      actions.push({ kind: "wait", ms: rng.int(200, 1500) });
      actions.push({ kind: "wake", podIdx: 1, callWoke: true });
      actions.push({ kind: "wait", ms: rng.int(1000, 4000) });
    } else {
      // (c) Message typed within 10-200 ms after waking while the other computer is running the taken-over turn.
      actions.push({ kind: "send", podIdx: 0, threadIdx: thr, msgTag: nextTag({ toolRounds: 4, toolMs: 2500, chunkMs: 500 }), delivery: "followup" });
      actions.push({ kind: "wait", ms: rng.int(2000, 4500) });
      actions.push(rng.chance(0.5) ? { kind: "sleep_goodbye", podIdx: 0 } : { kind: "sleep_dark", podIdx: 0 });
      actions.push({ kind: "wait", ms: rng.int(3000, 52_000) });
      actions.push({ kind: "wake", podIdx: 0, callWoke: rng.chance(0.8) });
      actions.push({ kind: "wait", ms: rng.int(10, 200) });
      actions.push({ kind: "send", podIdx: 0, threadIdx: thr, msgTag: nextTag({ toolRounds: 1, toolMs: 1200 }), delivery: "steer" });
      actions.push({ kind: "wait", ms: rng.int(50, 200) });
      if (rng.chance(0.5)) {
        actions.push({ kind: "send", podIdx: 0, threadIdx: thr, msgTag: nextTag({ toolRounds: 0, chunkMs: 400 }), delivery: "steer" });
      }
      actions.push({ kind: "wait", ms: rng.int(500, 2000) });
    }
  } else {
    // Always start with 1-3 messages across chats so turns are immediately in flight
    const initialMsgs = rng.int(1, 3);
    for (let i = 0; i < initialMsgs; i++) {
      actions.push({
        kind: "send",
        podIdx: rng.int(0, initialPods - 1),
        threadIdx: rng.int(0, threadCount - 1),
        msgTag: nextTag(),
        delivery: rng.chance(0.75) ? "steer" : "followup",
      });
      actions.push({ kind: "wait", ms: rng.int(200, 2500) });
    }
  }

  // Profile 5: Rule 3 transitions — boot late pod after pod 0 has already started working (or slept!)
  if (profile === 5) {
    if (rng.chance(0.5)) {
      actions.push({ kind: "sleep_goodbye", podIdx: 0 });
      actions.push({ kind: "wait", ms: rng.int(500, 5000) });
    } else {
      actions.push({ kind: "wait", ms: rng.int(500, 3000) });
    }
    for (let p = 1; p < podCount; p++) {
      actions.push({ kind: "boot_late_pod", podIdx: p });
    }
    actions.push({ kind: "wait", ms: rng.int(1000, 8000) });
  }

  for (let i = 0; i < actionCount; i++) {
    const roll = rng.next();
    if (profile === 1) {
      // Sleep / Dark-Wake / Goodbye Storm
      if (roll < 0.18) {
        actions.push({ kind: "send", podIdx: rng.int(0, podCount - 1), threadIdx: rng.int(0, threadCount - 1), msgTag: nextTag(), delivery: rng.chance(0.7) ? "steer" : "followup" });
      } else if (roll < 0.36) {
        actions.push({ kind: "sleep_goodbye", podIdx: rng.int(0, podCount - 1), ...(rng.chance(0.45) ? { slamAfterMs: rng.int(30, 900) } : {}) });
      } else if (roll < 0.54) {
        actions.push({ kind: "sleep_dark", podIdx: rng.int(0, podCount - 1) });
      } else if (roll < 0.76) {
        actions.push({ kind: "dark_wake", podIdx: rng.int(0, podCount - 1), awakeMs: rng.int(1000, 6000) });
      } else if (roll < 0.90) {
        actions.push({ kind: "wake", podIdx: rng.int(0, podCount - 1), callWoke: rng.chance(0.65) });
      } else {
        actions.push({ kind: "stop_run", podIdx: rng.int(0, podCount - 1), threadIdx: rng.int(0, threadCount - 1), which: rng.pick(["first", "last", "queued"]) });
      }
    } else if (profile === 2) {
      // Hub Restart / Outage / Slow & Lossy Network Storm
      if (roll < 0.22) {
        actions.push({ kind: "send", podIdx: rng.int(0, podCount - 1), threadIdx: rng.int(0, threadCount - 1), msgTag: nextTag(), delivery: rng.chance(0.7) ? "steer" : "followup" });
      } else if (roll < 0.36) {
        actions.push({ kind: "hub_restart" });
      } else if (roll < 0.48) {
        actions.push({ kind: "hub_down" });
      } else if (roll < 0.60) {
        actions.push({ kind: "hub_up" });
      } else if (roll < 0.80) {
        actions.push({ kind: "net_mode", podIdx: rng.int(0, podCount - 1), mode: rng.pick(["normal", "slow", "lossy", "partitioned"]) });
      } else if (roll < 0.90) {
        actions.push({ kind: "sleep_goodbye", podIdx: rng.int(0, podCount - 1) });
      } else {
        const a = rng.int(0, podCount - 1);
        actions.push({ kind: "direct_sync", fromIdx: a, toIdx: (a + 1) % podCount });
      }
    } else if (profile === 3) {
      // helmd Restart & Crash Storm
      if (roll < 0.20) {
        actions.push({ kind: "send", podIdx: rng.int(0, podCount - 1), threadIdx: rng.int(0, threadCount - 1), msgTag: nextTag(), delivery: rng.chance(0.7) ? "steer" : "followup" });
      } else if (roll < 0.38) {
        actions.push({ kind: "helmd_stop", podIdx: rng.int(0, podCount - 1), restarting: rng.chance(0.5) });
      } else if (roll < 0.56) {
        actions.push({ kind: "helmd_crash", podIdx: rng.int(0, podCount - 1), watcherWorks: rng.chance(0.5) });
      } else if (roll < 0.82) {
        actions.push({ kind: "helmd_start", podIdx: rng.int(0, podCount - 1) });
      } else if (roll < 0.92) {
        actions.push({ kind: "stop_run", podIdx: rng.int(0, podCount - 1), threadIdx: rng.int(0, threadCount - 1), which: rng.pick(["first", "last", "queued"]) });
      } else {
        actions.push({ kind: "hub_restart" });
      }
    } else if (profile === 4) {
      // Multi-Message Queueing + Phone/Remote Stop Storm
      if (roll < 0.25) {
        actions.push({ kind: "send", podIdx: rng.int(0, podCount - 1), threadIdx: rng.int(0, threadCount - 1), msgTag: nextTag(), delivery: rng.chance(0.6) ? "steer" : "followup", fromPhone: true });
      } else if (roll < 0.50) {
        actions.push({ kind: "send_burst", podIdx: rng.int(0, podCount - 1), threadIdx: rng.int(0, threadCount - 1), tags: Array.from({ length: rng.int(2, 4) }, nextTag), delivery: rng.chance(0.5) ? "steer" : "followup" });
      } else if (roll < 0.72) {
        actions.push({ kind: "stop_run", podIdx: rng.int(0, podCount - 1), threadIdx: rng.int(0, threadCount - 1), which: rng.pick(["first", "last", "queued"]) });
      } else if (roll < 0.84) {
        actions.push({ kind: "sleep_goodbye", podIdx: rng.int(0, podCount - 1) });
      } else if (roll < 0.94) {
        actions.push({ kind: "wake", podIdx: rng.int(0, podCount - 1), callWoke: true });
      } else {
        actions.push({ kind: "helmd_stop", podIdx: rng.int(0, podCount - 1), restarting: false });
      }
    } else {
      // General Chaos (Profiles 0, 5, 6)
      if (roll < 0.16) {
        actions.push({
          kind: "send",
          podIdx: rng.int(0, podCount - 1),
          threadIdx: rng.int(0, threadCount - 1),
          msgTag: nextTag(),
          delivery: rng.chance(0.7) ? "steer" : "followup",
          fromPhone: rng.chance(0.4),
        });
      } else if (roll < 0.24) {
        const count = rng.int(2, 3);
        actions.push({
          kind: "send_burst",
          podIdx: rng.int(0, podCount - 1),
          threadIdx: rng.int(0, threadCount - 1),
          tags: Array.from({ length: count }, nextTag),
          delivery: rng.chance(0.6) ? "steer" : "followup",
        });
      } else if (roll < 0.34) {
        actions.push({
          kind: "stop_run",
          podIdx: rng.int(0, podCount - 1),
          threadIdx: rng.int(0, threadCount - 1),
          which: rng.pick(["first", "last", "queued"]),
        });
      } else if (roll < 0.44) {
        actions.push({
          kind: "sleep_goodbye",
          podIdx: rng.int(0, podCount - 1),
          ...(rng.chance(0.35) ? { slamAfterMs: rng.int(50, 800) } : {}),
        });
      } else if (roll < 0.52) {
        actions.push({ kind: "sleep_dark", podIdx: rng.int(0, podCount - 1) });
      } else if (roll < 0.60) {
        actions.push({
          kind: "dark_wake",
          podIdx: rng.int(0, podCount - 1),
          awakeMs: rng.int(1500, 7000),
        });
      } else if (roll < 0.70) {
        const wokePod = rng.int(0, podCount - 1);
        actions.push({
          kind: "wake",
          podIdx: wokePod,
          callWoke: rng.chance(0.75),
        });
        // Occasionally type a message within 10-200 ms of waking.
        if (rng.chance(0.25)) {
          actions.push({ kind: "wait", ms: rng.int(10, 200) });
          actions.push({ kind: "send", podIdx: wokePod, threadIdx: rng.int(0, threadCount - 1), msgTag: nextTag(), delivery: "steer" });
        }
      } else if (roll < 0.76) {
        actions.push({
          kind: "helmd_stop",
          podIdx: rng.int(0, podCount - 1),
          restarting: rng.chance(0.5),
        });
      } else if (roll < 0.80) {
        actions.push({
          kind: "helmd_crash",
          podIdx: rng.int(0, podCount - 1),
          watcherWorks: rng.chance(0.6),
        });
      } else if (roll < 0.85) {
        actions.push({ kind: "helmd_start", podIdx: rng.int(0, podCount - 1) });
      } else if (roll < 0.89) {
        actions.push(rng.pick([{ kind: "hub_down" }, { kind: "hub_up" }, { kind: "hub_restart" }]));
      } else if (roll < 0.95) {
        actions.push({
          kind: "net_mode",
          podIdx: rng.int(0, podCount - 1),
          mode: rng.pick(["normal", "slow", "lossy", "partitioned"]),
        });
      } else if (roll < 0.98) {
        const a = rng.int(0, podCount - 1);
        const b = (a + rng.int(1, podCount - 1)) % podCount;
        actions.push({ kind: "direct_sync", fromIdx: a, toIdx: b });
      } else {
        actions.push({ kind: "hub_detach", podIdx: rng.int(0, podCount - 1), detached: rng.chance(0.5) });
      }
    }

    // Advance virtual time between actions!
    const waitRoll = rng.next();
    const waitMs =
      waitRoll < 0.35
        ? rng.int(100, 1500)
        : waitRoll < 0.75
          ? rng.int(1500, 12_000)
          : rng.int(12_000, 55_000);
    actions.push({ kind: "wait", ms: waitMs });
  }

  return {
    seed,
    profile,
    podCount,
    initialPods,
    threadCount,
    placementOrder,
    pinnedThread,
    workProfile,
    ...(rng.chance(0.25) ? { leaveAsleepAtEnd: rng.int(0, podCount - 1) } : {}),
    actions,
  };
}

/* -------------------------------------------------------------------------- */
/* Automatic Shrinker                                                         */
/* -------------------------------------------------------------------------- */

export async function shrinkScenario(scenario: Scenario, targetInvariant: string): Promise<{ scenario: Scenario; failure: Failure }> {
  let best = structuredClone(scenario);
  let bestFail = (await runScenario(best))!;
  if (!bestFail || bestFail.invariant !== targetInvariant) {
    throw new Error(`Scenario did not reproduce ${targetInvariant} (got ${bestFail?.invariant ?? "pass"})`);
  }

  const test = async (cand: Scenario): Promise<boolean> => {
    const res = await runScenario(cand);
    if (res && res.invariant === targetInvariant) {
      best = cand;
      bestFail = res;
      return true;
    }
    return false;
  };

  // 1. Try removing leaveAsleepAtEnd & pinnedThread
  if (best.leaveAsleepAtEnd !== undefined) {
    const c = structuredClone(best);
    delete c.leaveAsleepAtEnd;
    await test(c);
  }
  if (best.pinnedThread !== undefined) {
    const c = structuredClone(best);
    delete c.pinnedThread;
    await test(c);
  }

  // 2. Binary / delta-debugging removal of action chunks
  let chunk = Math.max(1, Math.floor(best.actions.length / 2));
  while (chunk >= 1) {
    let i = 0;
    while (i < best.actions.length) {
      const cand = structuredClone(best);
      cand.actions.splice(i, chunk);
      if (await test(cand)) {
        // stayed at i since elements shifted
      } else {
        i += chunk;
      }
    }
    chunk = Math.floor(chunk / 2);
  }

  // 3. Merge adjacent waits & try reducing wait durations
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < best.actions.length; i++) {
      const a = best.actions[i]!;
      if (a.kind === "wait" && a.ms > 500) {
        for (const shorter of [0, Math.floor(a.ms / 4), Math.floor(a.ms / 2)]) {
          const cand = structuredClone(best);
          if (shorter === 0) cand.actions.splice(i, 1);
          else (cand.actions[i] as { kind: "wait"; ms: number }).ms = shorter;
          if (await test(cand)) break;
        }
      }
    }
  }

  return { scenario: best, failure: bestFail };
}

/* -------------------------------------------------------------------------- */
/* CLI Entrypoint                                                             */
/* -------------------------------------------------------------------------- */

if (import.meta.main) {
  const args = process.argv.slice(2);
  const getArg = (name: string): string | undefined => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const startSeed = Number(getArg("--start") ?? 1);
  const count = Number(getArg("--seeds") ?? 200);
  const singleSeed = getArg("--seed") !== undefined ? Number(getArg("--seed")) : undefined;
  const doShrink = args.includes("--shrink");
  const verbose = args.includes("--verbose");

  if (singleSeed !== undefined) {
    const sc = generateScenario(singleSeed);
    const res = await runScenario(sc, { verbose });
    if (!res) {
      console.log(`Seed ${singleSeed}: PASS`);
    } else {
      console.log(`Seed ${singleSeed}: FAIL [${res.invariant}] ${res.detail}`);
      if (doShrink) {
        console.log("Shrinking...");
        const shrunk = await shrinkScenario(sc, res.invariant);
        console.log(`Shrunk to ${shrunk.scenario.actions.length} actions:`);
        console.log(JSON.stringify(shrunk.scenario, null, 2));
        console.log(`Failure: [${shrunk.failure.invariant}] ${shrunk.failure.detail}`);
        console.log("Trace:\n" + shrunk.failure.trace.join("\n"));
      }
    }
    process.exit(res ? 1 : 0);
  }

  const byInvariant = new Map<string, { seeds: number[]; firstDetail: string }>();
  let passed = 0;
  let failed = 0;
  const t0 = Date.now();

  for (let s = startSeed; s < startSeed + count; s++) {
    const sc = generateScenario(s);
    const res = await runScenario(sc);
    if (!res) {
      passed++;
    } else {
      failed++;
      const entry = byInvariant.get(res.invariant) ?? { seeds: [], firstDetail: res.detail };
      entry.seeds.push(s);
      byInvariant.set(res.invariant, entry);
      if (entry.seeds.length <= 3) {
        console.log(`[FAIL] seed=${s} invariant=${res.invariant}: ${res.detail}`);
      }
    }
    if ((s - startSeed + 1) % 50 === 0) {
      console.log(`Progress: ${s - startSeed + 1}/${count} (${passed} pass, ${failed} fail) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    }
  }

  console.log(`\nSummary: ${count} seeds (${passed} pass, ${failed} fail) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  for (const [inv, info] of byInvariant) {
    console.log(`  ${inv}: ${info.seeds.length} seeds (e.g. ${info.seeds.slice(0, 8).join(", ")})`);
    console.log(`    sample: ${info.firstDetail}`);
  }
}
