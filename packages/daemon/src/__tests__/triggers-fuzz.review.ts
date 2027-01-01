import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dueKey, HelmCore, MAX_JOINED_MESSAGES, sourceId } from "@helm/core";
import {
  deterministicId,
  dueBetween,
  HUB_SETTING_KEY,
  IDLE_BEAT_MS,
  isTerminalRunStatus,
  LATE_MS,
  matchesEvent,
  NOBODY,
  OWNER_STOPS_MS,
  POD_SILENT_MS,
  RUN_BEAT_MS,
  RUN_TAKEN_UP_SUMMARY,
  SLEEP_GAP_MS,
  type HubQueuedEvent,
  type ModelConfig,
  type PodId,
  type RunBeatRequest,
  type RunClaimRequest,
  type RunId,
  type TaskId,
  type ThreadId,
  type TriggerId,
  type When,
} from "@helm/protocol";
import { z } from "zod";
import { HubStore } from "../../../hub/src/db";
import { toQueuedEvent } from "../../../hub/src/routes/events";
import { RunKeepers } from "../../../hub/src/run-keeper";
import { HarnessLoginError } from "../acp/access";
import { AgentRuntime } from "../agents/runtime";
import { ToolRegistry } from "../agents/tool-registry";
import type { Clock } from "../continuity/clock";
import { Computers } from "../continuity/computers";
import type { RunHub } from "../continuity/hub-link";
import { RunContinuity, type RunTiming } from "../continuity/index";
import type { ProcessMark, Signals } from "../continuity/processes";
import { CheckpointStore } from "../continuity/store";
import { registerWaitTool } from "../continuity/wait-tool";
import { GithubConnector } from "../events/connectors/github";
import { SlackConnector } from "../events/connectors/slack";
import { InternalEvents } from "../events/internal-events";
import { HubClient } from "../hub/client";
import { HubEventRouter } from "../hub/event-router";
import { GithubPrWatcher } from "../integrations/github-pr-watcher";
import { LlmRouter, type LlmProvider, type LlmRequest, type LlmResult } from "../llm/router";
import { SecretStore } from "../secrets";
import { EventHub } from "../stream/event-hub";
import { homeOf } from "../triggers/clock";
import type { Desk } from "../triggers/desk";
import { TriggerEvents, type TriggerEvent } from "../triggers/events";
import { Triggers } from "../triggers/index";
import { createLogger } from "../util/log";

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
/* Virtual Clock with per-pod CPU freeze, Bun.sleep intercept & loop guard    */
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

  async flushMicrotasks(rounds = 12): Promise<void> {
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
    let totalSteps = 0;
    let sameMsCount = 0;
    let lastMs = this.now;
    while (true) {
      if (this.timers.length > 2000) this.timers = this.timers.filter((t) => !t.cancelled);
      const next = this.popNext(targetMs);
      if (!next) break;
      if (next.at > this.now) {
        this.now = next.at;
        sameMsCount = 0;
        lastMs = this.now;
      } else {
        if (this.now === lastMs) sameMsCount++;
        else {
          sameMsCount = 1;
          lastMs = this.now;
        }
      }
      if (sameMsCount > 600) {
        throw new Error(`INFINITE_LOOP_NO_PROGRESS: >600 timer firings without time advancing at t=${new Date(this.now).toISOString()}`);
      }
      if (++totalSteps > 400_000) {
        throw new Error(`INFINITE_LOOP_NO_PROGRESS: >400000 timer firings advancing to ${new Date(targetMs).toISOString()}`);
      }
      podContext.run(next.podId, () => {
        next.fn();
      });
      await this.flushMicrotasks();
      if (totalSteps <= 200 || totalSteps % 20 === 0) onStep?.();
    }
    if (targetMs > this.now) this.now = targetMs;
    await this.flushMicrotasks();
    onStep?.();
  }
}

/* -------------------------------------------------------------------------- */
/* Fake Signals (process tracking for continuity)                             */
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

  simulateWatcherOnCrash(watcherWorks: boolean): void {
    if (!watcherWorks) return;
    this.killMarked(this.watchedMarks);
  }
}

/* -------------------------------------------------------------------------- */
/* Fake Slack WebSocket (for real SlackConnector Socket Mode testing - S15)   */
/* -------------------------------------------------------------------------- */

class FakeSlackSocket {
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  ackedEnvelopes: string[] = [];

  constructor(
    readonly url: string,
    readonly onOpen: (sock: FakeSlackSocket) => void,
    readonly onCloseCb: (sock: FakeSlackSocket) => void,
  ) {
    onOpen(this);
  }

  send(data: string): void {
    try {
      const parsed = JSON.parse(data) as { envelope_id?: string };
      if (parsed.envelope_id) this.ackedEnvelopes.push(parsed.envelope_id);
    } catch {
      // ignore
    }
  }

  deliver(payload: unknown): void {
    if (this.closed) return;
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onCloseCb(this);
    this.onclose?.();
  }
}

/* -------------------------------------------------------------------------- */
/* Real Hub wrapper (HubStore + RunKeepers + real event queue)                */
/* -------------------------------------------------------------------------- */

class SimHub {
  store: HubStore;
  keepers: RunKeepers;
  readonly userId: string;
  readonly webhookIds: { generic: string; github: string; slack: string };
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
    const whGeneric = this.store.createWebhook({ userId: user.id, name: "alerts", kind: "generic", secret: "sec-generic" });
    const whGithub = this.store.createWebhook({ userId: user.id, name: "github", kind: "github", secret: "sec-github" });
    const whSlack = this.store.createWebhook({ userId: user.id, name: "slack", kind: "slack", secret: "sec-slack" });
    this.webhookIds = { generic: whGeneric.id, github: whGithub.id, slack: whSlack.id };
    this.keepers = new RunKeepers(this.store, () => this.clock.now, silentMs, () => this.clock.now);
  }

  enqueueAt(input: {
    webhookId: string;
    topic: string;
    source: string;
    payload: Record<string, unknown>;
    headers: Record<string, string>;
    dedupeKey: string | null;
    receivedAtIso: string;
  }): { event: HubQueuedEvent; duplicate: boolean } {
    const res = this.store.enqueueEvent({
      userId: this.userId,
      webhookId: input.webhookId,
      topic: input.topic,
      source: input.source,
      payload: input.payload,
      headers: input.headers,
      dedupeKey: input.dedupeKey,
    });
    if (!res.duplicate) {
      // Align received_at with virtual clock so late/3-day-old events work accurately
      this.store.raw.query("UPDATE hub_events SET received_at = ? WHERE id = ?").run(input.receivedAtIso, res.event.id);
      res.event.receivedAt = input.receivedAtIso;
    }
    return { event: toQueuedEvent(res.event), duplicate: res.duplicate };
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
/* Serializable Scenario & Actions (for shrinking!)                           */
/* -------------------------------------------------------------------------- */

type NetMode = "normal" | "slow" | "lossy" | "partitioned";

export interface TriggerSpec {
  trigKey: string;
  name: string;
  when: When;
  say: string;
  enabled?: boolean;
  /** "own" = trigger creates its own chat; "shared" = shared chat 0; "main" = Helm main chat */
  chatMode: "own" | "shared" | "main";
  runOn?: { podIdx: number; only: boolean } | null;
}

export type SimEventSpec =
  | {
      kind: "generic";
      evtTag: string;
      dedupeKey: string;
      topic: string;
      webhookName: string;
      /** Offset from current clock.now (e.g. negative for late/3-day-old event!) */
      atOffsetMs?: number;
      body?: string;
    }
  | {
      kind: "slack";
      evtTag: string;
      channel: string;
      tsSec: number;
      eventType: "message" | "app_mention";
      mentionHelm: boolean;
      isOwner?: boolean;
      atOffsetMs?: number;
    }
  | {
      kind: "github";
      evtTag: string;
      delivery: string;
      eventName: "pull_request" | "issue_comment";
      topic: string;
      repo: string;
      prNumber: number;
      merged?: boolean;
      atOffsetMs?: number;
    };

export type Action =
  | { kind: "wait"; ms: number }
  | { kind: "create_trigger"; podIdx: number; spec: TriggerSpec }
  | {
      kind: "edit_trigger";
      podIdx: number;
      trigKey: string;
      patch: {
        when?: When;
        say?: string;
        name?: string;
        enabled?: boolean;
        runOn?: { podIdx: number; only: boolean } | null;
      };
    }
  | { kind: "delete_trigger"; podIdx: number; trigKey: string }
  | { kind: "run_now"; podIdx: number; trigKey: string }
  | { kind: "emit_hub_event"; event: SimEventSpec }
  | { kind: "emit_hub_event_burst"; events: SimEventSpec[]; spacingMs: number }
  | { kind: "emit_direct_event"; podIdx: number; via: "slack_socket" | "slack_envelope" | "offer"; event: SimEventSpec; redeliverUnacked?: boolean }
  | { kind: "emit_internal_task"; podIdx: number; taskIdx: number; status: "blocked" | "in_review" }
  | { kind: "create_overdue_task"; podIdx: number; title: string; dueOffsetMs: number }
  | { kind: "pad_chat_messages"; podIdx: number; target: "shared" | { trigKey: string }; count: number }
  | { kind: "send_owner"; podIdx: number; target: "shared" | { trigKey: string }; msgTag: string; delivery: "steer" | "followup"; fromPhone?: boolean; timezone?: string }
  | { kind: "stop_run"; podIdx: number; target: "shared" | { trigKey: string } }
  | { kind: "sleep_goodbye"; podIdx: number; slamAfterMs?: number }
  | { kind: "sleep_dark"; podIdx: number }
  | { kind: "dark_wake"; podIdx: number; awakeMs: number }
  | { kind: "wake"; podIdx: number; callWoke: boolean }
  | { kind: "helmd_stop"; podIdx: number; restarting: boolean }
  | { kind: "helmd_crash"; podIdx: number; watcherWorks: boolean }
  | { kind: "helmd_start"; podIdx: number }
  | { kind: "arm_poll_crash"; podIdx: number; stage: "before_write" | "after_write" | "after_sync" }
  | { kind: "hub_down" }
  | { kind: "hub_up" }
  | { kind: "hub_restart" }
  | { kind: "net_mode"; podIdx: number; mode: NetMode }
  | { kind: "direct_sync"; fromIdx: number; toIdx: number }
  | { kind: "set_pod_off"; podIdx: number; targetPodIdx: number; off: boolean }
  | { kind: "set_login"; podIdx: number; signedIn: boolean; loginLost?: boolean }
  | { kind: "set_harnesses_ready"; podIdx: number; ready: boolean }
  | { kind: "check_waits"; podIdx: number; trigKey: string; expectWaits: boolean };

export interface Scenario {
  seed: number;
  profile: number;
  baseTimeMs: number;
  hubMode: "hub" | "no_hub";
  podCount: number;
  /** Which pod indices are cloud containers (`alwaysOn: true`) */
  alwaysOnPods: number[];
  /** Which pod indices start with `off` in placement (run no agents, e.g. phone-connected laptop) */
  offPods: number[];
  /** Pod indices that lack a Hub API key (only know `integration.hub` via sync!) */
  noHubKeyPods: number[];
  /** Pod indices that start without tool sign-in (`signedIn: false`) */
  unsignedPods?: number[];
  /** Pod indices that look signed in at claim time but lose sign-in when a turn starts (`HarnessLoginError`) */
  loginLostPods?: number[];
  /** Pod indices whose startup harness check has not finished yet (`harnessesReady: false`) */
  unreadyPods?: number[];
  placementOrder: ("here" | number)[];
  ownerTimezone: string;
  lateMs: number;
  hubEventLimits: { maxEventsPerBatch: number; maxEventsPerMinute: number };
  /** Work duration/tool config per tag (trigger key, msg tag, or evt tag) */
  workProfile: Record<string, { toolRounds: number; chunkMs: number; toolMs: number; callWaitOnMoved?: boolean }>;
  /** Initial triggers seeded before warmup */
  initialTriggers: { podIdx: number; spec: TriggerSpec }[];
  /** Optional pod left asleep at quiescence (for failover / pinned / no-hub home checks) */
  leaveAsleepAtEnd?: number;
  /** Leave Hub down at quiescence (for silent-Hub waits checks) */
  leaveHubDownAtEnd?: boolean;
  actions: Action[];
}

/* -------------------------------------------------------------------------- */
/* Pod State & Tracking                                                       */
/* -------------------------------------------------------------------------- */

interface SimPod {
  idx: number;
  podId: PodId;
  name: string;
  alwaysOn: boolean;
  hasHubKey: boolean;
  signedIn: boolean;
  loginLost: boolean;
  harnessesReady: boolean;
  dbPath: string;
  runsDir: string;
  signals: FakeSignals;
  cpuFrozen: boolean;
  unannouncedWakeAt: number;
  sleptWithGoodbye: boolean;
  netMode: NetMode;
  up: boolean;
  core: HelmCore;
  eventHub: EventHub;
  store: CheckpointStore;
  secrets: SecretStore;
  computers: Computers;
  tools: ToolRegistry;
  runtime: AgentRuntime;
  continuity: RunContinuity;
  desk: Desk;
  triggers: Triggers;
  triggerEvents: TriggerEvents;
  internalEvents: InternalEvents;
  slack: SlackConnector;
  githubPrWatcher: GithubPrWatcher;
  github: GithubConnector;
  hubEventRouter: HubEventRouter;
  hubClient: HubClient;
  toolProcs: Map<number, string>;
  syncInflight?: Promise<void>;
  syncNext?: Promise<void>;
  inflightAborts: Set<AbortController>;
  lastBeatSentAnsweredAt: number;
  lastHubSyncAt: number;
  lastHubAnswerAt: number;
  boundToHub: boolean;
  sentLeavingAt: number;
  activeLlm: Map<string, { epoch: number; startedAt: number }>;
  slackSockets: Set<FakeSlackSocket>;
  crashOnPollStage?: "before_write" | "after_write" | "after_sync";
}

export interface Failure {
  invariant: string;
  detail: string;
  atMs: number;
  trace: string[];
}

const silentLogger = createLogger("error");
const noopLogger: typeof silentLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => noopLogger,
} as unknown as typeof silentLogger;

/* -------------------------------------------------------------------------- */
/* World Runner & Independent Contract Oracle                                 */
/* -------------------------------------------------------------------------- */

export async function runScenario(scenario: Scenario, opts: { verbose?: boolean } = {}): Promise<Failure | null> {
  const dir = mkdtempSync(join(tmpdir(), "helm-sched-fuzz-"));
  const rng = new Rng(scenario.seed ^ 0x9e3779b9);
  const pods: SimPod[] = [];
  const baseTime = scenario.baseTimeMs;

  const clock = new SimClock(baseTime, (podId) => {
    const p = pods.find((x) => x.podId === podId);
    return !p || !p.up || p.cpuFrozen;
  });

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
    const line = `[+${String(clock.now - baseTime).padStart(9, " ")}ms ${new Date(clock.now).toISOString().slice(11, 23)}] ${msg}`;
    trace.push(line);
    if (opts.verbose) console.log(line);
  };

  let failure: Failure | null = null;
  const fail = (invariant: string, detail: string) => {
    if (!failure) {
      failure = { invariant, detail, atMs: clock.now - baseTime, trace: [...trace] };
      if (opts.verbose) console.log(`!!! FAIL [${invariant}] ${detail}`);
    }
  };

  const TIMING: RunTiming = {
    beatMs: RUN_BEAT_MS,       // 2_000
    idleBeatMs: IDLE_BEAT_MS,  // 10_000
    silentMs: POD_SILENT_MS,   // 45_000
    gapMs: SLEEP_GAP_MS,       // 10_000
    lateMs: scenario.lateMs,
  };

  const hub = scenario.hubMode === "hub" ? new SimHub(join(dir, "hub.db"), clock, POD_SILENT_MS) : undefined;
  const hubEverGotCheckpoint = new Set<string>();
  const hubSeenPod = new Map<string, { at: number; leaving: boolean; yields: boolean; bootCount: number }>();
  let hubStartedAt = clock.now;

  // Ground truth registries
  const triggerIdsByKey = new Map<string, TriggerId>();
  const triggerKeyById = new Map<TriggerId, string>();
  const threadIdShared = deterministicId("thread", `sched-shared`, baseTime) as ThreadId;
  const taskIds: TaskId[] = [];
  const modelConfig: ModelConfig = { provider: "anthropic", model: "claude-sonnet-4-6" };

  // Ground truth: messageId -> dueAt (for due runs)
  const msgToDue = new Map<string, { triggerId: TriggerId; dueAt: string }>();
  const runNowIds = new Map<RunId, { triggerId: TriggerId; threadId: ThreadId; requestedAt: number; podId: PodId }>();

  // Ground truth: Owner messages sent
  interface SentOwnerMsg {
    tag: string;
    messageId: string;
    threadId: ThreadId;
    sentAt: number;
    sentOnPod: PodId;
    fromPhone: boolean;
    steered: boolean;
    initialRunId?: string;
    knownTagsBeforeSend: Set<string>;
  }
  const sentOwnerMsgs: SentOwnerMsg[] = [];
  const stopRecords: { runId: string; threadId: ThreadId; at: number; byPod: PodId }[] = [];

  // Ground truth: External events emitted
  interface EmittedEvent {
    evtTag: string;
    canonicalKey: string; // e.g. slack:C1:ts, github:delivery, hub:evt_id
    topic: string;
    about: string;
    atIso: string;
    via: "hub" | "slack_socket" | "slack_envelope" | "offer";
    emittedOnPod?: PodId;
    duplicate?: boolean;
  }
  const emittedEvents: EmittedEvent[] = [];

  // Ground truth: Played agent executions (measured INSIDE llm.complete, NOT from DB rows!)
  const everStartedRuns = new Set<string>();
  const activeToolWork = new Map<string, Map<PodId, { pid: number; epoch: number; startedAt: number }>>();
  interface AgentCompletion {
    runId: string;
    epoch: number;
    podId: PodId;
    threadId: ThreadId;
    triggerId?: TriggerId;
    dueAt?: string;
    topic?: string;
    at: number;
    answeredMsgTags: string[];
    answeredEvtTags: string[];
    coveredDueAts: { triggerId: TriggerId; dueAt: string }[];
    messageId: string;
  }
  const completions: AgentCompletion[] = [];
  /** Every (triggerId, dueAt) whose execution began in LLM (by runId) */
  const dueExecStarts = new Map<string, { runId: string; podId: PodId; epoch: number; at: number }[]>();
  /** Every (triggerId, dueAt) that the played agent completed */
  const dueExecDone = new Map<string, { runId: string; podId: PodId; epoch: number; at: number }[]>();
  /** Every (threadId, evtTag) that the played agent saw in its LLM prompt */
  const evtSeenByAgent = new Map<string, { runId: string; podId: PodId; at: number }[]>();
  /** Every (threadId, evtTag) that the played agent completed */
  const evtDoneByAgent = new Map<string, { runId: string; podId: PodId; epoch: number; at: number }[]>();
  /** Track `helm.*` executions per triggerId for endless-chain / 6-per-hour check */
  const helmTriggerExecTimes = new Map<TriggerId, number[]>();
  /** Track when Hub learned a trigger was paused/deleted (via sync push to Hub) */
  const hubKnowsTriggerOffAt = new Map<TriggerId, { at: number; since?: string; deleted?: boolean; disabled?: boolean }>();
  /** Track which triggers have already run their first slow turn (for SLOW_FIRST:<ms>) */
  const slowFirstUsed = new Set<string>();

  // Helper: map a trigger's `dueAt` message IDs on demand
  function indexDueMessage(triggerId: TriggerId, dueAtIso: string): string {
    const msgId = sourceId("message", dueKey(triggerId, new Date(dueAtIso)));
    msgToDue.set(msgId, { triggerId, dueAt: dueAtIso });
    return msgId;
  }

  function resolveThreadTarget(pod: SimPod, target: "shared" | { trigKey: string }): ThreadId | undefined {
    if (target === "shared") return pod.core.getThread(threadIdShared) ? threadIdShared : undefined;
    const tid = triggerIdsByKey.get(target.trigKey);
    if (!tid) return undefined;
    const trig = pod.core.getTrigger(tid);
    return trig?.threadId;
  }

  function crashPodNow(pod: SimPod, watcherWorks = true): void {
    if (!pod.up) return;
    log(`  [CRASH] ${pod.name}`);
    pod.triggers.stop();
    pod.internalEvents.stop();
    pod.slack.stop();
    pod.runtime.stop();
    clock.cancelPodTimers(pod.podId);
    for (const ac of pod.inflightAborts) ac.abort();
    pod.core.close();
    pod.up = false;
    pod.cpuFrozen = false;
    pod.sleptWithGoodbye = false;
    pod.crashOnPollStage = undefined;
    for (const s of pod.slackSockets) s.close();
    pod.slackSockets.clear();
    pod.signals.simulateWatcherOnCrash(watcherWorks);
  }

  function makeRunHub(pod: SimPod): RunHub | undefined {
    if (!hub || !pod.hasHubKey) return undefined;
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
            if (rng.chance(0.5)) {
              clock.after(rng.int(20, 150), () => finish(new Error("network unreachable")), pod.podId);
            }
            return;
          }

          let reqDelay = rng.int(15, 100);
          let resDelay = rng.int(15, 100);
          let dropReq = false;
          let dropRes = false;
          if (pod.netMode === "slow") {
            reqDelay = rng.int(300, 3000);
            resDelay = rng.int(300, 3500);
          } else if (pod.netMode === "lossy") {
            reqDelay = rng.int(30, 600);
            resDelay = rng.int(30, 1800);
            const r = rng.next();
            if (r < 0.2) dropReq = true;
            else if (r < 0.45) dropRes = true;
          }
          if (dropReq) return;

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
                  for (const cp of beatReq.checkpoints ?? []) hubEverGotCheckpoint.add(cp.runId);
                }
              } else {
                const claimReq = reqClone as RunClaimRequest;
                const resp = hub.keepers.claim(hub.userId, claimReq);
                response = resp;
                if (resp.ok && claimReq.from.podId !== claimReq.podId) {
                  const prev = hubSeenPod.get(claimReq.from.podId);
                  const listeningMs = clock.now - hubStartedAt;
                  const saidLeavingSinceBoot = !!prev?.leaving && prev.bootCount === hub.bootCount;
                  const silentEnough = listeningMs >= POD_SILENT_MS && (!prev || clock.now - prev.at >= POD_SILENT_MS);
                  if (!saidLeavingSinceBoot && !silentEnough) {
                    fail(
                      "RULE_1_PREMATURE_CLAIM",
                      `Hub granted claim of ${claimReq.runId} to ${claimReq.podId} from ${claimReq.from.podId} ` +
                        `(listeningMs=${listeningMs}, prevAt=${prev ? clock.now - prev.at : "never"}, leaving=${prev?.leaving})`,
                    );
                  }
                }
              }
            } catch (e) {
              clock.after(resDelay, () => finish(e), pod.podId);
              return;
            }
            if (dropRes) return;
            const resClone = structuredClone(response);
            clock.after(resDelay, () => {
              if (!pod.up) return;
              if (what === "beat" && resClone && typeof resClone === "object" && !("late" in resClone)) {
                const beatReq = reqClone as RunBeatRequest;
                pod.lastHubAnswerAt = clock.now;
                if (beatReq.yields) pod.boundToHub = true;
                if (beatReq.leaving) {
                  pod.sentLeavingAt = clock.now;
                } else {
                  const ans = resClone as { others: boolean; lost: unknown[] };
                  if (ans.others) pod.boundToHub = true;
                  else if (!beatReq.yields && !ans.lost.length) pod.boundToHub = false;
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
          return (pod.syncNext ??= pod.syncInflight.catch(() => undefined).then(async () => {
            pod.syncNext = undefined;
            await makeRunHub(pod)?.sync();
          }));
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
      if (!hub || !pod.hasHubKey) {
        reject(new Error("no hub"));
        return;
      }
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
        clock.after(rng.int(20, 150), () => wrapFinish(new Error("partitioned")), pod.podId);
        return;
      }

      const d1 = pod.netMode === "slow" ? rng.int(300, 2500) : rng.int(15, 100);
      const d2 = pod.netMode === "slow" ? rng.int(300, 2500) : rng.int(15, 100);
      if (pod.netMode === "lossy" && rng.chance(0.25)) return;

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
          clock.after(d1, () => {
            if (done || !hub.up) {
              if (!done) clock.after(d2, () => wrapFinish(new Error("hub down")), pod.podId);
              return;
            }
            if (!pod.up) return;
            const hubCursor = hub.store.syncCloud.getOpLogCursor(hub.userId).cursor;
            const { ops: toPush } = pod.core.exportOpsPage(hubCursor, 500, 1_000_000);
            const pushClone = structuredClone(toPush);
            if (pushClone.length > 0) {
              hub.store.syncCloud.insertSyncOps(hub.userId, pushClone);
              hub.keepers.learnFromOps(hub.userId, pushClone);
              // Record when Hub learned a trigger was paused/deleted/changed
              for (const op of pushClone) {
                const payload = op.payload as { table?: string; fields?: Record<string, unknown> };
                if (payload.table === "triggers" && payload.fields) {
                  const tid = op.entityId as TriggerId;
                  const f = payload.fields;
                  if (f.deleted_at || f.enabled === 0 || typeof f.since === "string") {
                    const prev = hubKnowsTriggerOffAt.get(tid);
                    hubKnowsTriggerOffAt.set(tid, {
                      at: clock.now,
                      deleted: !!f.deleted_at || prev?.deleted,
                      disabled: f.enabled === 0 ? true : f.enabled === 1 ? false : prev?.disabled,
                      since: typeof f.since === "string" ? f.since : prev?.since,
                    });
                  }
                }
              }
            }
            clock.after(d2, () => {
              if (pod.up) {
                pod.lastHubSyncAt = clock.now;
                pod.lastHubAnswerAt = clock.now;
              }
              wrapFinish();
            }, pod.podId);
          });
        }, pod.podId);
      });
    });
  }

  /** Fake fetch for HubClient (events poll/done) and SlackConnector (apps.connections.open). */
  function makePodFetch(pod: SimPod): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

      // Slack Socket Mode apps.connections.open
      if (url.includes("apps.connections.open")) {
        return new Response(JSON.stringify({ ok: true, url: `wss://sim-slack.local/${pod.podId}` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      // Hub HTTP API (/api/events/poll, /api/events/done)
      if (!hub) throw new Error("no hub configured");
      return await new Promise<Response>((resolve, reject) => {
        let settled = false;
        const finish = (err: unknown, res?: Response) => {
          if (settled) return;
          settled = true;
          cancelTimeout();
          init?.signal?.removeEventListener("abort", onAbort);
          if (err) reject(err);
          else resolve(res!);
        };
        const onAbort = () => finish(init?.signal?.reason ?? new Error("aborted"));
        init?.signal?.addEventListener("abort", onAbort, { once: true });
        if (init?.signal?.aborted) return onAbort();

        const cancelTimeout = clock.after(12_000, () => finish(new Error("hub request timed out")), pod.podId);

        if (pod.netMode === "partitioned") {
          clock.after(rng.int(20, 150), () => finish(new Error("network unreachable")), pod.podId);
          return;
        }
        const reqDelay = pod.netMode === "slow" ? rng.int(250, 2000) : rng.int(15, 80);
        const resDelay = pod.netMode === "slow" ? rng.int(250, 2000) : rng.int(15, 80);
        if (pod.netMode === "lossy" && rng.chance(0.2)) return;

        clock.after(reqDelay, () => {
          if (!hub.up) {
            clock.after(resDelay, () => finish(new Error("hub unavailable")), pod.podId);
            return;
          }
          if (url.includes("/api/events/poll")) {
            const parsedUrl = new URL(url);
            const limit = Math.max(1, Math.min(100, Number(parsedUrl.searchParams.get("limit") ?? 50)));
            const { events, remainingCount } = hub.store.waitingEvents(hub.userId, limit);
            const body = JSON.stringify({ events: events.map(toQueuedEvent), remainingCount });
            clock.after(resDelay, () => {
              if (!pod.up) return;
              finish(null, new Response(body, { status: 200, headers: { "content-type": "application/json" } }));
            }, pod.podId);
            return;
          }
          if (url.includes("/api/events/done")) {
            // S17: crash after sync, right before Hub marks events done!
            if (pod.crashOnPollStage === "after_sync") {
              pod.crashOnPollStage = undefined;
              crashPodNow(pod, true);
              return;
            }
            const parsed = JSON.parse(String(init?.body ?? "{}")) as { ids?: string[] };
            const done = hub.store.eventsDone(hub.userId, parsed.ids ?? []);
            const body = JSON.stringify({ done });
            clock.after(resDelay, () => {
              if (!pod.up) return;
              finish(null, new Response(body, { status: 200, headers: { "content-type": "application/json" } }));
            }, pod.podId);
            return;
          }
          clock.after(resDelay, () => finish(null, new Response("{}", { status: 200 })), pod.podId);
        });
      });
    }) as typeof fetch;
  }

  function checkConcurrentWork(pod: SimPod, runId: string, epoch: number, what: string): void {
    const tickMs = Math.min(1000, TIMING.beatMs / 2, TIMING.gapMs / 4);
    const podInWakeGrace = clock.now - pod.unannouncedWakeAt <= tickMs;
    if (hub && pod.hasHubKey && pod.sleptWithGoodbye && pod.sentLeavingAt > 0 && clock.now > pod.sentLeavingAt) {
      fail("WORK_AFTER_GOODBYE", `${pod.name} did ${what} on ${runId} (ep ${epoch}) while asleep after goodbye`);
    }
    if (hub && pod.hasHubKey && !podInWakeGrace && pod.boundToHub && pod.lastBeatSentAnsweredAt > 0 && clock.now - pod.lastBeatSentAnsweredAt > OWNER_STOPS_MS + 2500) {
      fail(
        "RULE_2_WORK_PAST_CUTOFF",
        `${pod.name} did ${what} on ${runId} (ep ${epoch}) ${clock.now - pod.lastBeatSentAnsweredAt}ms after last answered beat`,
      );
    }
    const map = activeToolWork.get(runId);
    if (map) {
      for (const [otherPodId, info] of map) {
        if (otherPodId === pod.podId) continue;
        const otherPod = pods.find((p) => p.podId === otherPodId);
        if (!otherPod || !otherPod.up || otherPod.cpuFrozen) continue;
        const otherProc = otherPod.signals.get(info.pid);
        if (!otherProc || otherProc.state !== "running") continue;
        const otherInWakeGrace = clock.now - otherPod.unannouncedWakeAt <= tickMs;
        if (!podInWakeGrace && !otherInWakeGrace) {
          fail(
            "CONCURRENT_WORK_ON_RUN",
            `Two computers working on ${runId} at once (${what}): ${pod.name} (ep ${epoch}) and ${otherPod.name} (ep ${info.epoch})`,
          );
        }
      }
    }
    for (const otherPod of pods) {
      if (otherPod.podId === pod.podId || !otherPod.up || otherPod.cpuFrozen) continue;
      const otherLlm = otherPod.activeLlm.get(runId);
      if (!otherLlm) continue;
      if (!otherPod.continuity.holds(runId) && !pod.continuity.holds(runId)) {
        const otherInWakeGrace = clock.now - otherPod.unannouncedWakeAt <= tickMs;
        if (!podInWakeGrace && !otherInWakeGrace) {
          fail(
            "CONCURRENT_LLM_ON_RUN",
            `Two computers un-held in LLM on ${runId} at once (${what}): ${pod.name} (ep ${epoch}) and ${otherPod.name} (ep ${otherLlm.epoch})`,
          );
        }
      }
    }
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

        checkConcurrentWork(pod, run.id, run.epoch, "llm_start");

        // New-computer case: computer looked signed in when it claimed the turn, then sign-in is missing before any work began!
        if (pod.loginLost) {
          throw new HarnessLoginError("claude-acp", "Not signed in");
        }

        // Is this the VERY FIRST execution of this runId across the entire cluster?
        const isFirstForRun = !everStartedRuns.has(run.id);
        if (isFirstForRun) {
          everStartedRuns.add(run.id);

          // Check Rule 4: Nothing with a due time begins later than lateMs (2h) after its due time!
          if (run.dueAt) {
            const latenessMs = clock.now - Date.parse(run.dueAt);
            if (latenessMs > scenario.lateMs) {
              fail(
                "BEGAN_TOO_LATE",
                `Run ${run.id} (trigger=${run.triggerId}, dueAt=${run.dueAt}) began on ${pod.name} at ${new Date(clock.now).toISOString()} (${latenessMs}ms > lateMs=${scenario.lateMs}ms)`,
              );
            }
          }

          // Check No-Hub Rule: without a Hub, only the home computer starts a time trigger (epoch 1);
          // epoch > 1 is only allowed if home handed off because it runs no agents (`off`) or lacked harness sign-in.
          if (scenario.hubMode === "no_hub" && run.triggerId && run.dueAt) {
            const trig = pod.core.getTrigger(run.triggerId);
            if (trig) {
              const home = homeOf(pod.core, trig);
              const handedOffByHome =
                run.epoch > 1 &&
                (pod.core.getRunPlacement().off.includes(home) ||
                  pod.core.threads
                    .recentTranscript(run.threadId, 100)
                    .some((m) => m.authorType === "system" && m.authorId === "helm-continuity" && m.runId === run.id));
              if (home !== pod.podId && !handedOffByHome) {
                fail(
                  "NO_HUB_WRONG_POD_STARTED",
                  `No-Hub: ${pod.name} (${pod.podId}) started due run ${run.id} (ep=${run.epoch}) of ${trig.id}, but homeOf is ${home}`,
                );
              }
            }
          }

          // Check Paused / Deleted / Stale `since` trigger never starts a due turn!
          if (run.triggerId && run.dueAt) {
            const trig = pod.core.getTrigger(run.triggerId);
            if (!trig || trig.deletedAt || !trig.enabled || Date.parse(trig.since) > Date.parse(run.dueAt)) {
              fail(
                "PAUSED_OR_DELETED_STARTED",
                `${pod.name} began due run ${run.id} (dueAt=${run.dueAt}) for trigger ${run.triggerId} which is paused/deleted/stale on this pod (enabled=${trig?.enabled}, deleted=${trig?.deletedAt}, since=${trig?.since})`,
              );
            }
            // In Hub mode: if Hub ALREADY knew the trigger was paused/deleted before this pod synced, it must not start!
            const hubOff = hubKnowsTriggerOffAt.get(run.triggerId);
            if (hub && hubOff && (hubOff.deleted || hubOff.disabled || (hubOff.since && Date.parse(hubOff.since) > Date.parse(run.dueAt)))) {
              if (hubOff.at < pod.lastHubSyncAt) {
                fail(
                  "PAUSED_OR_DELETED_STARTED",
                  `${pod.name} began due run ${run.id} (dueAt=${run.dueAt}) for trigger ${run.triggerId} AFTER Hub already had pause/delete at +${hubOff.at - baseTime}ms (pod synced at +${pod.lastHubSyncAt - baseTime}ms)`,
                );
              }
            }
          }

          // Check joinQueued batch size <= MAX_JOINED_MESSAGES (50)
          if (run.triggerId && (run.waiting?.length ?? 0) > MAX_JOINED_MESSAGES) {
            fail(
              "JOIN_BATCH_TOO_BIG",
              `Run ${run.id} of ${run.triggerId} joined ${run.waiting?.length} waiting messages (max ${MAX_JOINED_MESSAGES})`,
            );
          }

          // Check prompt notices!
          const allPromptUserText = req.messages
            .filter((m) => m.role === "user")
            .flatMap((m) => m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])))
            .join("\n");

          // Late notice check (> 2 min late -> must mention late!)
          if (run.dueAt && clock.now - Date.parse(run.dueAt) >= 2 * 60_000) {
            if (!allPromptUserText.includes("late")) {
              fail(
                "MISSING_LATE_NOTICE",
                `Run ${run.id} began ${Math.round((clock.now - Date.parse(run.dueAt)) / 60_000)}m late for dueAt=${run.dueAt} but prompt did not mention lateness`,
              );
            }
          }

          // Rule 6: Event trigger with non-empty `say` must have data-from-outside warning
          if (run.triggerId && run.topic) {
            const trig = pod.core.getTrigger(run.triggerId);
            if (trig && trig.say.trim() && !allPromptUserText.includes("data from outside")) {
              fail(
                "MISSING_DATA_BOUNDARY",
                `Event trigger ${trig.id} has non-empty say="${trig.say.slice(0, 40)}" but prompt lacked "data from outside" warning`,
              );
            }
          }

          // Record dueAt starts (including any joined waiting due messages)
          if (run.triggerId && run.dueAt) {
            const covered = new Set<string>([run.dueAt]);
            for (const mid of run.waiting ?? []) {
              const info = msgToDue.get(mid);
              if (info && info.triggerId === run.triggerId) covered.add(info.dueAt);
            }
            for (const d of covered) {
              const k = `${run.triggerId}@${d}`;
              const list = dueExecStarts.get(k) ?? [];
              list.push({ runId: run.id, podId: pod.podId, epoch: run.epoch, at: clock.now });
              dueExecStarts.set(k, list);
            }
          }

          // Record helm.* trigger execution times for endless-chain / 6-per-hour check!
          if (run.triggerId && run.topic?.startsWith("helm.")) {
            const times = helmTriggerExecTimes.get(run.triggerId) ?? [];
            times.push(clock.now);
            helmTriggerExecTimes.set(run.triggerId, times);
            // Count how many executions of this helm.* trigger occurred within a rolling 1-hour window
            const inLastHour = times.filter((t) => clock.now - t < 3_600_000).length;
            if (inLastHour > 6) {
              fail(
                "ENDLESS_EVENT_CHAIN",
                `Trigger ${run.triggerId} (${run.topic}) executed ${inLastHour} times within 1 hour (limit is 6)`,
              );
            }
          }
        }

        pod.activeLlm.set(run.id, { epoch: run.epoch, startedAt: clock.now });

        // Parse prompt messages: owner MSG:<tag>, event EVT:<tag>, answered ANS(...), and special directives
        const allUserMsgTags: string[] = [];
        const allUserEvtTags: string[] = [];
        const answeredMsgTags = new Set<string>();
        const answeredEvtTags = new Set<string>();
        let completedTools = 0;
        let promptDirectiveText = "";

        for (const msg of req.messages) {
          const textParts = msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
          if (msg.role === "user") {
            promptDirectiveText += "\n" + textParts;
            for (const b of msg.content) {
              if (b.type === "tool_result" && b.toolName === "work_tool" && !b.isError) completedTools++;
            }
            if (textParts.includes("<helm-go-on>")) {
              const m = textParts.match(/- work_tool[\s\S]*?\n\s+succeeded:/g);
              if (m) completedTools += m.length;
            }
            const withoutGoOn = textParts.replace(/<helm-go-on>[\s\S]*?<\/helm-go-on>/g, "");
            for (const m of withoutGoOn.matchAll(/MSG:(M\d+)/g)) {
              if (!allUserMsgTags.includes(m[1]!)) allUserMsgTags.push(m[1]!);
            }
            for (const m of withoutGoOn.matchAll(/EVT:(E\d+)/g)) {
              if (!allUserEvtTags.includes(m[1]!)) allUserEvtTags.push(m[1]!);
            }
          } else if (msg.role === "assistant") {
            for (const m of textParts.matchAll(/ANS_MSG\(([^)]+)\)/g)) {
              for (const t of m[1]!.split(",")) answeredMsgTags.add(t.trim());
            }
            for (const m of textParts.matchAll(/ANS_EVT\(([^)]+)\)/g)) {
              for (const t of m[1]!.split(",")) answeredEvtTags.add(t.trim());
            }
          }
        }

        const unansweredMsgs = allUserMsgTags.filter((t) => !answeredMsgTags.has(t));
        const unansweredEvts = allUserEvtTags.filter((t) => !answeredEvtTags.has(t));

        // Record every EVT tag actually SEEN by the played agent in its prompt!
        for (const et of unansweredEvts) {
          const k = `${run.threadId}:${et}`;
          const list = evtSeenByAgent.get(k) ?? [];
          list.push({ runId: run.id, podId: pod.podId, at: clock.now });
          evtSeenByAgent.set(k, list);
        }

        // Determine work profile (slow turns, tools, failing runs, chain triggers!)
        const slowFirstMatch = /SLOW_FIRST:(\d+)/.exec(promptDirectiveText);
        const slowMatch = /SLOW:(\d+)/.exec(promptDirectiveText);
        const trigKey = run.triggerId ? triggerKeyById.get(run.triggerId) : undefined;
        const primaryKey = unansweredMsgs[0] ?? trigKey ?? unansweredEvts[0] ?? "default";
        const baseProf = scenario.workProfile[primaryKey] ?? { toolRounds: 0, chunkMs: 200, toolMs: 1000 };
        let useSlowMs: number | undefined;
        if (slowFirstMatch && run.triggerId) {
          const firstKey = `${run.triggerId}`;
          if (!slowFirstUsed.has(firstKey) || slowFirstUsed.has(`run:${run.id}`)) {
            slowFirstUsed.add(firstKey);
            slowFirstUsed.add(`run:${run.id}`);
            useSlowMs = Number(slowFirstMatch[1]);
          }
        } else if (slowMatch) {
          useSlowMs = Number(slowMatch[1]);
        }
        const toolRounds = useSlowMs !== undefined ? 1 : baseProf.toolRounds;
        const toolMs = useSlowMs !== undefined ? useSlowMs : baseProf.toolMs;
        const chunkMs = baseProf.chunkMs;

        // Special S20 directives!
        const shouldFailRun = !!run.triggerId && promptDirectiveText.includes("DIRECTIVE:FAIL_RUN");
        const blockTaskMatch = /DIRECTIVE:BLOCK_TASK:(\d+)/.exec(promptDirectiveText);
        const chainChatMatch = /DIRECTIVE:CHAIN_OTHER_CHAT:(\d+)/.exec(promptDirectiveText);
        const alreadyBlockedTask = req.messages.some(
          (m) => m.role === "user" && m.content.some((b) => b.type === "tool_result" && b.toolName === "block_task_tool"),
        );
        const alreadyChainedChat = req.messages.some(
          (m) => m.role === "user" && m.content.some((b) => b.type === "tool_result" && b.toolName === "chain_chat_tool"),
        );

        const hasGoOn = req.messages.some((m) => m.role === "user" && m.content.some((b) => b.type === "text" && b.text.includes("<helm-go-on>")));
        const alreadyCalledWait = req.messages.some(
          (m) => m.role === "user" && m.content.some((b) => b.type === "tool_result" && b.toolName === "helm_wait_for_computer" && !b.isError),
        );
        const alreadyTriedWait = req.messages.some(
          (m) => m.role === "user" && m.content.some((b) => b.type === "tool_result" && b.toolName === "helm_wait_for_computer"),
        );
        const shouldCallWait =
          baseProf.callWaitOnMoved && hasGoOn && !alreadyTriedWait && run.epoch > 1 && !run.stays && completedTools >= 1;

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
          if (shouldFailRun) {
            await waitPodMs(100);
            throw new Error("Simulated expired auth token");
          }
          if (blockTaskMatch && !alreadyBlockedTask && completedTools === 0) {
            await waitPodMs(100);
            return {
              model: req.config.model,
              stopReason: "tool_use",
              content: [
                { type: "text", text: "Blocking task..." },
                { type: "tool_use", id: `tc_blk_${run.id}_${run.epoch}`, name: "block_task_tool", input: { taskIdx: Number(blockTaskMatch[1]) } },
              ],
              usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0,
            };
          }
          if (chainChatMatch && !alreadyChainedChat && completedTools === 0) {
            await waitPodMs(100);
            return {
              model: req.config.model,
              stopReason: "tool_use",
              content: [
                { type: "text", text: "Posting to other chat..." },
                { type: "tool_use", id: `tc_chn_${run.id}_${run.epoch}`, name: "chain_chat_tool", input: { taskIdx: Number(chainChatMatch[1]) } },
              ],
              usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0,
            };
          }
          if (shouldCallWait) {
            const part = `WAIT_FOR_COMPUTER `;
            await waitPodMs(Math.floor(chunkMs / 2));
            req.onTextDelta?.(part);
            return {
              model: req.config.model,
              stopReason: "tool_use",
              content: [
                { type: "text", text: part },
                { type: "tool_use", id: `tc_wait_${run.id}_${run.epoch}`, name: "helm_wait_for_computer", input: {} },
              ],
              usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0,
            };
          }
          if (alreadyCalledWait) {
            const handoffText = `WAITING_FOR_ORIGINAL`;
            await waitPodMs(Math.floor(chunkMs / 2));
            req.onTextDelta?.(handoffText);
            return {
              model: req.config.model,
              stopReason: "end_turn",
              content: [{ type: "text", text: handoffText }],
              usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0,
            };
          }
          if (completedTools < toolRounds) {
            const part1 = `WORK `;
            await waitPodMs(Math.floor(chunkMs / 2));
            req.onTextDelta?.(part1);
            await waitPodMs(Math.floor(chunkMs / 2));
            return {
              model: req.config.model,
              stopReason: "tool_use",
              content: [
                { type: "text", text: part1 },
                { type: "tool_use", id: `tc_${run.id}_${run.epoch}_${completedTools + 1}`, name: "work_tool", input: { step: completedTools + 1, durationMs: toolMs } },
              ],
              usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0,
            };
          }
          const parts: string[] = [];
          if (unansweredMsgs.length) parts.push(`ANS_MSG(${unansweredMsgs.join(",")})`);
          if (unansweredEvts.length) parts.push(`ANS_EVT(${unansweredEvts.join(",")})`);
          if (run.dueAt) parts.push(`ANS_DUE(${run.dueAt})`);
          if (!parts.length) parts.push(`ANS_OK(${run.id})`);
          const ans = parts.join(" ");
          const mid = Math.max(1, Math.floor(ans.length / 2));
          await waitPodMs(Math.floor(chunkMs / 2));
          req.onTextDelta?.(ans.slice(0, mid));
          await waitPodMs(Math.floor(chunkMs / 2));
          req.onTextDelta?.(ans.slice(mid));
          return {
            model: req.config.model,
            stopReason: "end_turn",
            content: [{ type: "text", text: ans }],
            usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0,
          };
        } finally {
          pod.activeLlm.delete(run.id);
        }
      },
    };
  }

  function registerSimTools(pod: SimPod): void {
    registerWaitTool(pod.tools, () => pod.continuity);
    pod.tools.register({
      name: "work_tool",
      title: "Work Tool",
      description: "Simulated CLI tool process",
      input: z.object({ step: z.number(), durationMs: z.number() }),
      readOnly: false,
      run: async ({ step, durationMs }, ctx) => {
        const runId = ctx.runId!;
        const run = pod.core.runs.get(runId);
        const epoch = run?.epoch ?? 1;
        checkConcurrentWork(pod, runId, epoch, "tool_start");

        return await new Promise((resolve, reject) => {
          let remaining = durationMs;
          let finished = false;
          let stepCancel: (() => void) | undefined;
          const stepSize = durationMs > 60_000 ? 5_000 : 250;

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
            pod.signals.kill([proc.pid]);
            cleanup();
            reject(ctx.signal?.reason ?? new Error("aborted"));
          };
          ctx.signal?.addEventListener("abort", onAbort, { once: true });
          if (ctx.signal?.aborted) return onAbort();

          const scheduleTick = () => {
            if (finished) return;
            const wait = Math.min(stepSize, Math.max(1, remaining));
            stepCancel = clock.after(wait, () => {
              if (finished) return;
              if (proc.state === "killed") {
                cleanup();
                reject(new Error("process killed"));
                return;
              }
              if (proc.state === "stopped") {
                scheduleTick();
                return;
              }
              checkConcurrentWork(pod, runId, epoch, "tool_tick");
              remaining -= wait;
              if (remaining <= 0) {
                proc.state = "exited";
                cleanup();
                resolve({ ok: true, step });
              } else {
                scheduleTick();
              }
            }, pod.podId);
          };
          scheduleTick();
        });
      },
    });

    // S20: Direct chain tool (passes ctx.runId as byRunId!)
    pod.tools.register({
      name: "block_task_tool",
      title: "Block Task Tool",
      description: "Marks a task blocked with byRunId",
      input: z.object({ taskIdx: z.number() }),
      readOnly: false,
      run: async ({ taskIdx }, ctx) => {
        const tid = taskIds[taskIdx];
        if (!tid) return { ok: false };
        const t = pod.core.tasks.get(tid);
        if (!t) return { ok: false };
        // Bounce to working first if already blocked so status change emits task.updated
        if (t.status === "blocked") pod.core.moveTaskStatus(tid, "working", "agent", undefined, ctx.runId);
        pod.core.moveTaskStatus(tid, "blocked", "agent", "auto-blocked", ctx.runId);
        return { ok: true, taskId: tid };
      },
    });

    // S20: Indirect chain tool (posts to another chat whose agent blocks the task -> stopped by 6/hour limit!)
    pod.tools.register({
      name: "chain_chat_tool",
      title: "Chain Chat Tool",
      description: "Posts a message to another chat that blocks a task",
      input: z.object({ taskIdx: z.number() }),
      readOnly: false,
      run: async ({ taskIdx }) => {
        const tid = taskIds[taskIdx];
        if (!tid) return { ok: false };
        const side = pod.core.createThread({ kind: "side_chat", title: `Chain ${clock.now}` });
        pod.core.sendToThread(side.id, {
          authorType: "owner",
          authorId: "owner",
          authorName: "Owner",
          content: `DIRECTIVE:BLOCK_TASK:${taskIdx}`,
          wake: true,
        });
        return { ok: true, threadId: side.id };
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
    pod.lastHubSyncAt = -Infinity;
    pod.lastHubAnswerAt = -Infinity;
    pod.sentLeavingAt = -Infinity;
    pod.signals.setSave((marks) => pod.store.saveProcesses(marks));
    pod.toolProcs = new Map();
    pod.inflightAborts = new Set();
    pod.activeLlm = new Map();
    pod.syncInflight = undefined;
    pod.syncNext = undefined;
    pod.slackSockets = new Set();

    pod.secrets = new SecretStore(undefined, {
      ANTHROPIC_API_KEY: "test-key",
      ...(hub && pod.hasHubKey ? { HUB_API_KEY: "hk_sim_test_key" } : {}),
      SLACK_APP_TOKEN: "xapp-sim-test-token",
      SLACK_BOT_TOKEN: "xoxb-sim-test-token",
    });

    const llm = new LlmRouter({
      secrets: pod.secrets,
      providers: { anthropic: makeLlmProvider(pod) },
    });
    pod.tools = new ToolRegistry(pod.core);
    pod.computers = new Computers({
      core: pod.core,
      canRun: (cfg) => cfg.provider === "anthropic" && pod.signedIn && pod.harnessesReady,
      canPublish: (cfg) => cfg.provider === "anthropic" && pod.signedIn && pod.harnessesReady,
      cloudFolder: () => undefined,
      alwaysOn: pod.alwaysOn,
    });

    const fetchImpl = makePodFetch(pod);
    const deskRef = (): Desk => pod.desk;

    pod.hubClient = new HubClient({
      core: pod.core,
      secrets: pod.secrets,
      fetch: fetchImpl,
      logger: noopLogger,
      now: () => clock.now,
      desk: () => pod.desk,
      onEvent: (event) => {
        // S17: crash hooks mid-pollOnce!
        if (pod.crashOnPollStage === "before_write") {
          pod.crashOnPollStage = undefined;
          crashPodNow(pod, true);
          throw new Error("pod crashed before_write");
        }
        pod.hubEventRouter.handleEvent(event);
        if (pod.crashOnPollStage === "after_write") {
          pod.crashOnPollStage = undefined;
          crashPodNow(pod, true);
          throw new Error("pod crashed after_write");
        }
      },
    });

    pod.triggerEvents = new TriggerEvents({
      core: pod.core,
      logger: noopLogger,
      get desk() {
        return deskRef();
      },
    });

    pod.internalEvents = new InternalEvents({
      core: pod.core,
      events: pod.triggerEvents,
      logger: noopLogger,
      leads: () => !pod.desk.hubSetUp() || pod.desk.leads("hub"),
    });

    const FakeWS = class extends FakeSlackSocket {
      constructor(url: string) {
        super(
          url,
          (sock) => {
            pod.slackSockets.add(sock);
            clock.after(10, () => sock.deliver({ type: "hello" }), pod.podId);
          },
          (sock) => {
            pod.slackSockets.delete(sock);
          },
        );
      }
    } as unknown as typeof WebSocket;

    pod.slack = new SlackConnector({
      core: pod.core,
      secrets: pod.secrets,
      leads: () => pod.desk.leads(),
      socketMode: scenario.hubMode === "no_hub",
      events: pod.triggerEvents,
      logger: noopLogger,
      fetch: fetchImpl,
      appToken: "xapp-sim-test-token",
      botToken: "xoxb-sim-test-token",
      ownerUserId: "U_OWNER",
      botUserId: "U_BOT",
      WebSocketImpl: FakeWS,
    });

    pod.githubPrWatcher = new GithubPrWatcher({
      core: pod.core,
      secrets: pod.secrets,
      fetch: fetchImpl,
      logger: noopLogger,
      chats: pod.triggerEvents,
      leads: () => pod.desk.leads(),
    });

    pod.github = new GithubConnector({
      core: pod.core,
      events: pod.triggerEvents,
      prs: pod.githubPrWatcher,
      logger: noopLogger,
    });

    pod.hubEventRouter = new HubEventRouter({
      events: pod.triggerEvents,
      github: pod.github,
      slack: pod.slack,
    });

    const hubSetUp = () => {
      const { enabled, url, syncData } = pod.hubClient.getConfig();
      return enabled && !!url && syncData !== false;
    };

    pod.desk = {
      hubSetUp,
      decides: () => pod.continuity.decides(),
      leads: (among) => pod.continuity.leads(among),
      sync: () => pod.continuity.sync(),
    };

    pod.triggers = new Triggers({
      core: pod.core,
      desk: pod.desk,
      logger: noopLogger,
      lateMs: TIMING.lateMs,
      after: (ms, fn) => clock.after(ms, fn, pod.podId),
    });

    pod.core.subscribe((e, remote) => {
      pod.eventHub.publish(e);

      // Check Rule 3: NOBODY must never appear as a computer!
      if (e.type === "run.computers") {
        if (e.computers.some((c) => c.podId === NOBODY)) {
          fail("NOBODY_TREATED_AS_COMPUTER", `${pod.name} included NOBODY in run.computers`);
        }
      }

      // Check local writes of due-time runs!
      if (!remote && (e.type === "run.started" || e.type === "run.finished")) {
        const run = e.run;
        if (run.triggerId && run.dueAt) {
          indexDueMessage(run.triggerId, run.dueAt);

          // Rule 2 / Promises: with Hub set up, nobody writes a due-time run without hearing from the Hub!
          if (e.type === "run.started" && run.status === "queued" && run.epoch === 1 && pod.desk.hubSetUp()) {
            const dueMs = Date.parse(run.dueAt);
            if (pod.lastHubSyncAt < dueMs) {
              fail(
                "STARTED_WHILE_HUB_SILENT",
                `${pod.name} wrote due run ${run.id} (dueAt=${run.dueAt}) at ${new Date(clock.now).toISOString()} while lastHubSyncAt=${pod.lastHubSyncAt > 0 ? new Date(pod.lastHubSyncAt).toISOString() : "never"}`,
              );
            }
          }

          // No-Hub promise: without a Hub, only the home computer writes or misses a due run!
          if (scenario.hubMode === "no_hub" && (e.type === "run.started" || (e.type === "run.finished" && run.status === "skipped"))) {
            const trig = pod.core.getTrigger(run.triggerId);
            if (trig) {
              const home = homeOf(pod.core, trig);
              if (home !== pod.podId && run.status !== "cancelled") {
                fail(
                  "NO_HUB_WRONG_POD_STARTED",
                  `No-Hub: ${pod.name} (${pod.podId}) wrote ${run.status} run ${run.id} for trigger ${trig.id}, but homeOf is ${home}`,
                );
              }
            }
          }
        }

        // Rule 4: a turn without dueAt NEVER expires as missed/tooLate!
        if (e.type === "run.finished" && run.status === "skipped" && !run.dueAt && run.error?.toLowerCase().includes("missed")) {
          fail(
            "NON_DUE_EXPIRED",
            `Run ${run.id} (no dueAt, triggerId=${run.triggerId}, topic=${run.topic}) was skipped with missed error: ${run.error}`,
          );
        }
      }

      if (opts.verbose && (e.type === "run.started" || e.type === "run.updated" || e.type === "run.finished")) {
        log(`  [${pod.name}] ${remote ? "rem" : "loc"} ${e.type} ${e.run.id} st=${e.run.status} pod=${e.run.podId.slice(-6)} ep=${e.run.epoch} trg=${e.run.triggerId?.slice(-6) ?? "-"} due=${e.run.dueAt?.slice(11, 19) ?? "-"} err=${e.run.error?.slice(0, 40) ?? "-"}`);
      }

      // Record played agent replies!
      if (!remote && e.type === "message.created" && e.message.authorType === "agent" && e.message.runId) {
        const run = pod.core.runs.get(e.message.runId);
        const msgMatch = /ANS_MSG\(([^)]+)\)/.exec(e.message.content);
        const evtMatch = /ANS_EVT\(([^)]+)\)/.exec(e.message.content);
        const dueMatch = /ANS_DUE\(([^)]+)\)/.exec(e.message.content);
        const okMatch = /ANS_OK\(([^)]+)\)/.exec(e.message.content);
        const isFinalReply = !!(msgMatch || evtMatch || dueMatch || okMatch);
        const answeredMsgTags = msgMatch ? msgMatch[1]!.split(",").map((s) => s.trim()).filter(Boolean) : [];
        const answeredEvtTags = evtMatch ? evtMatch[1]!.split(",").map((s) => s.trim()).filter(Boolean) : [];
        const coveredDueAts: { triggerId: TriggerId; dueAt: string }[] = [];
        if (dueMatch && run?.triggerId && run.dueAt) {
          const seen = new Set<string>([run.dueAt]);
          for (const mid of run.waiting ?? []) {
            const info = msgToDue.get(mid);
            if (info && info.triggerId === run.triggerId) seen.add(info.dueAt);
          }
          for (const d of seen) coveredDueAts.push({ triggerId: run.triggerId, dueAt: d });
        }

        if (isFinalReply) {
          completions.push({
            runId: e.message.runId,
            epoch: run?.epoch ?? 1,
            podId: pod.podId,
            threadId: e.message.threadId as ThreadId,
            triggerId: run?.triggerId,
            dueAt: run?.dueAt,
            topic: run?.topic,
            at: clock.now,
            answeredMsgTags,
            answeredEvtTags,
            coveredDueAts,
            messageId: e.message.id,
          });
        }

        for (const c of coveredDueAts) {
          const k = `${c.triggerId}@${c.dueAt}`;
          const list = dueExecDone.get(k) ?? [];
          list.push({ runId: e.message.runId, podId: pod.podId, epoch: run?.epoch ?? 1, at: clock.now });
          dueExecDone.set(k, list);
        }

        for (const et of answeredEvtTags) {
          const k = `${e.message.threadId}:${et}`;
          const list = evtDoneByAgent.get(k) ?? [];
          list.push({ runId: e.message.runId, podId: pod.podId, epoch: run?.epoch ?? 1, at: clock.now });
          evtDoneByAgent.set(k, list);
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
      hubSetUp,
      onLeads: () => {
        if (scenario.hubMode === "no_hub") void pod.slack.reload();
      },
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
      harnessesReady: () => pod.harnessesReady,
      onHarnessUnavailable: async () => {
        pod.signedIn = false;
        pod.loginLost = false;
        pod.computers.publish();
      },
      timing: TIMING,
      clock: clock.forPod(pod.podId),
      signals: pod.signals,
    });

    registerSimTools(pod);
    pod.core.ensureDefaultMainAgent({ modelConfig });
    pod.core.seedSlackTrigger();
    pod.core.registerPod({
      id: pod.podId,
      name: pod.name,
      baseUrl: `http://127.0.0.1:400${pod.idx}`,
      status: "online",
      capabilities: { os: pod.alwaysOn ? "linux" : "macos", arch: "arm64" },
    });
    // Enable Slack connector so Slack events can be processed
    const slackConn = pod.slack.connector;
    if (slackConn && !slackConn.enabled) {
      pod.core.events.upsertConnector({ connector: { ...slackConn, enabled: true } });
    }
    pod.computers.publish();
    pod.up = true;
    pod.runtime.start();
    pod.continuity.start(true);
    pod.triggers.start();
    pod.internalEvents.start(false);
    if (scenario.hubMode === "no_hub") void pod.slack.startSocketMode();

    // Schedule HubClient event polling every 10s on pod's virtual clock!
    if (hub) {
      const scheduleHubPoll = () => {
        clock.after(10_000, () => {
          if (!pod.up) return;
          void pod.hubClient.pollEvents();
          scheduleHubPoll();
        }, pod.podId);
      };
      scheduleHubPoll();
    }

    // Schedule InternalEvents periodic checks (peers every 15s, overdue every 5m)
    const schedulePeerCheck = () => {
      clock.after(15_000, () => {
        if (!pod.up) return;
        pod.core.announcePods();
        pod.internalEvents.checkPeers();
        schedulePeerCheck();
      }, pod.podId);
    };
    schedulePeerCheck();
    const scheduleOverdueCheck = () => {
      clock.after(5 * 60_000, () => {
        if (!pod.up) return;
        pod.internalEvents.checkOverdue();
        scheduleOverdueCheck();
      }, pod.podId);
    };
    scheduleOverdueCheck();
  }

  // Create pods
  for (let i = 0; i < scenario.podCount; i++) {
    const podId = deterministicId("pod", `sched-pod-${i}`, baseTime + i) as PodId;
    const podDir = join(dir, `pod-${i}`);
    mkdirSync(podDir, { recursive: true });
    const pod: SimPod = {
      idx: i,
      podId,
      name: scenario.alwaysOnPods.includes(i) ? `Cloud-${i}` : `Mac-${i}`,
      alwaysOn: scenario.alwaysOnPods.includes(i),
      hasHubKey: !scenario.noHubKeyPods.includes(i),
      signedIn: !(scenario.unsignedPods?.includes(i) ?? false),
      loginLost: scenario.loginLostPods?.includes(i) ?? false,
      harnessesReady: !(scenario.unreadyPods?.includes(i) ?? false),
      dbPath: join(podDir, "core.db"),
      runsDir: join(podDir, "runs"),
      signals: new FakeSignals(),
      cpuFrozen: false,
      unannouncedWakeAt: -Infinity,
      sleptWithGoodbye: false,
      netMode: "normal",
      up: false,
      core: null as unknown as HelmCore,
      eventHub: null as unknown as EventHub,
      store: null as unknown as CheckpointStore,
      secrets: null as unknown as SecretStore,
      computers: null as unknown as Computers,
      tools: null as unknown as ToolRegistry,
      runtime: null as unknown as AgentRuntime,
      continuity: null as unknown as RunContinuity,
      desk: null as unknown as Desk,
      triggers: null as unknown as Triggers,
      triggerEvents: null as unknown as TriggerEvents,
      internalEvents: null as unknown as InternalEvents,
      slack: null as unknown as SlackConnector,
      githubPrWatcher: null as unknown as GithubPrWatcher,
      github: null as unknown as GithubConnector,
      hubEventRouter: null as unknown as HubEventRouter,
      hubClient: null as unknown as HubClient,
      toolProcs: new Map(),
      inflightAborts: new Set(),
      lastBeatSentAnsweredAt: -Infinity,
      lastHubSyncAt: -Infinity,
      lastHubAnswerAt: -Infinity,
      boundToHub: false,
      sentLeavingAt: -Infinity,
      activeLlm: new Map(),
      slackSockets: new Set(),
    };
    pods.push(pod);
    podContext.run(pod.podId, () => bootPod(pod));
  }

  // Seed shared settings, shared thread, tasks & initial triggers on pod 0!
  podContext.run(pods[0]!.podId, () => {
    const core0 = pods[0]!.core;
    const roleId = core0.getDefaultRoleId()!;
    core0.noteTimezone(scenario.ownerTimezone);
    if (hub) {
      core0.settings.set(HUB_SETTING_KEY, {
        enabled: true,
        url: "http://sim-hub.local",
        apiKeyRef: "env:HUB_API_KEY",
        syncData: true,
        pollIntervalMs: 10_000,
        maxEventsPerBatch: scenario.hubEventLimits.maxEventsPerBatch,
        maxEventsPerMinute: scenario.hubEventLimits.maxEventsPerMinute,
      });
    } else {
      core0.settings.set(HUB_SETTING_KEY, { enabled: false, url: "", syncData: false });
    }
    const placementOrder = scenario.placementOrder.map((x) => (x === "here" ? "here" : pods[x]!.podId));
    const offIds = scenario.offPods.map((i) => pods[i]!.podId);
    core0.setRunPlacement({ order: placementOrder, off: offIds });

    core0.oplog.commit("threads", threadIdShared, "upsert", {
      id: threadIdShared,
      kind: "side_chat",
      title: "Shared Chat",
      role_id: roleId,
      task_id: null,
      status: "active",
      pinned_pod_id: null,
      unread_count: 0,
      created_at: new Date(clock.now).toISOString(),
      updated_at: new Date(clock.now).toISOString(),
    });

    // Create 2 tasks for S20 internal events testing
    for (let i = 0; i < 2; i++) {
      const task = core0.createTask({ title: `Task ${i}`, status: "working" });
      taskIds.push(task.id);
    }
  });

  // Helper to create/save a trigger via real Triggers.save()
  function createTriggerOnPod(pod: SimPod, spec: TriggerSpec): void {
    podContext.run(pod.podId, () => {
      try {
        const threadId =
          spec.chatMode === "shared"
            ? threadIdShared
            : spec.chatMode === "main"
              ? pod.core.ensureRoleMainThread(pod.core.getDefaultRoleId()!).id
              : undefined;
        const runOn =
          spec.runOn === undefined
            ? undefined
            : spec.runOn === null
              ? null
              : { podId: pods[spec.runOn.podIdx]!.podId, only: spec.runOn.only };
        const view = pod.triggers.save({
          name: spec.name,
          when: spec.when,
          say: spec.say,
          enabled: spec.enabled ?? true,
          ...(threadId ? { threadId } : {}),
          ...(runOn !== undefined ? { runOn } : {}),
        });
        triggerIdsByKey.set(spec.trigKey, view.id);
        triggerKeyById.set(view.id, spec.trigKey);
        log(`  -> created trigger ${spec.trigKey}=${view.id} (${view.inWords}) thr=${view.threadId} home=${view.homePodId.slice(-6)} on ${pod.name}`);
      } catch (e) {
        log(`  -> create_trigger ${spec.trigKey} rejected: ${(e as Error).message}`);
      }
    });
  }

  function enqueueSimEventToHub(ev: SimEventSpec): void {
    if (!hub || !hub.up) return;
    const atIso = new Date(clock.now + (ev.atOffsetMs ?? 0)).toISOString();
    if (ev.kind === "generic") {
      const { event, duplicate } = hub.enqueueAt({
        webhookId: hub.webhookIds.generic,
        topic: ev.topic,
        source: "generic",
        dedupeKey: ev.dedupeKey,
        receivedAtIso: atIso,
        headers: { "x-helm-webhook-name": ev.webhookName },
        payload: { summary: `EVT:${ev.evtTag} ${ev.body ?? "alert"}` },
      });
      emittedEvents.push({
        evtTag: ev.evtTag,
        canonicalKey: `hub:${event.id}`,
        topic: ev.topic,
        about: ev.webhookName,
        atIso,
        via: "hub",
        duplicate,
      });
    } else if (ev.kind === "slack") {
      const text = `${ev.mentionHelm ? "@helm " : ""}EVT:${ev.evtTag}`;
      const tsStr = `${ev.tsSec}.000100`;
      const { duplicate } = hub.enqueueAt({
        webhookId: hub.webhookIds.slack,
        topic: ev.mentionHelm ? "slack.mention" : "slack.message",
        source: "slack",
        dedupeKey: `slack:${ev.channel}:${tsStr}:${ev.eventType}`,
        receivedAtIso: atIso,
        headers: { "x-helm-webhook-kind": "slack" },
        payload: {
          type: "event_callback",
          event: {
            type: ev.eventType,
            channel: ev.channel,
            ts: tsStr,
            thread_ts: tsStr,
            user: ev.isOwner ? "U_OWNER" : "U_TEAM",
            text,
          },
        },
      });
      emittedEvents.push({
        evtTag: ev.evtTag,
        canonicalKey: `slack:${ev.channel}:${tsStr}`,
        topic: ev.mentionHelm ? "slack.mention" : "slack.message",
        about: ev.channel,
        atIso: new Date(Number(tsStr) * 1000).toISOString(),
        via: "hub",
        duplicate,
      });
    } else {
      const { duplicate } = hub.enqueueAt({
        webhookId: hub.webhookIds.github,
        topic: ev.topic,
        source: "github",
        dedupeKey: ev.delivery,
        receivedAtIso: atIso,
        headers: { "x-helm-webhook-kind": "github", "x-github-event": ev.eventName },
        payload:
          ev.eventName === "pull_request"
            ? {
                action: ev.merged ? "closed" : "opened",
                repository: { full_name: ev.repo },
                sender: { login: "alice" },
                pull_request: {
                  number: ev.prNumber,
                  title: `EVT:${ev.evtTag} PR #${ev.prNumber}`,
                  merged: !!ev.merged,
                  head: { sha: "abc1234", ref: "feat" },
                  html_url: `https://github.com/${ev.repo}/pull/${ev.prNumber}`,
                },
              }
            : {
                action: "created",
                repository: { full_name: ev.repo },
                sender: { login: "alice" },
                issue: { number: ev.prNumber, title: `Issue #${ev.prNumber}` },
                comment: { id: ev.prNumber * 100, user: { login: "alice" }, body: `EVT:${ev.evtTag}` },
              },
      });
      emittedEvents.push({
        evtTag: ev.evtTag,
        canonicalKey: `github:${ev.delivery}`,
        topic: ev.topic,
        about: ev.repo,
        atIso,
        via: "hub",
        duplicate,
      });
    }
  }

  // In No-Hub mode, track the highest dueAt that `home` handled under an older `when` before an unsynced non-home `when` edit arrived.
  const noHubOldWhenLastDue = new Map<string, number>();

  function directSyncPair(from: SimPod, to: SimPod): void {
    if (!from.up || from.cpuFrozen || !to.up || to.cpuFrozen || from.idx === to.idx) return;
    podContext.run(to.podId, () => {
      // Real SyncManager heartbeats each peer on mesh sync, registering it in the local pods table.
      to.core.registerPod({
        id: from.podId,
        name: from.name,
        baseUrl: `http://127.0.0.1:400${from.idx}`,
        status: "online",
        capabilities: { os: from.alwaysOn ? "linux" : "macos", arch: "arm64" },
      });
      const beforeWhen = scenario.hubMode === "no_hub"
        ? new Map(to.core.listTriggers().map((t) => [t.id, { when: JSON.stringify(t.when), lastDue: to.core.runs.lastDue(t.id), home: homeOf(to.core, t) }]))
        : undefined;
      to.core.pullFrom(from.core);
      if (beforeWhen) {
        for (const t of to.core.listTriggers()) {
          const prev = beforeWhen.get(t.id);
          if (prev && prev.home === to.podId && prev.when !== JSON.stringify(t.when) && prev.lastDue) {
            const prevMs = Date.parse(prev.lastDue);
            noHubOldWhenLastDue.set(t.id, Math.max(noHubOldWhenLastDue.get(t.id) ?? 0, prevMs));
          }
        }
      }
    });
  }

  function checkStepInvariants(): void {
    if (failure) return;
    for (const pod of pods) {
      if (pod.up && !pod.cpuFrozen && !pod.sleptWithGoodbye) {
        for (const proc of pod.signals.stoppedProcs()) {
          if (!pod.continuity.holds(proc.runId)) {
            if (proc.stoppedAt === undefined) proc.stoppedAt = clock.now;
            if (clock.now - proc.stoppedAt > 2500) {
              fail(
                "PROCESS_LEFT_STOPPED",
                `${pod.name} left pid=${proc.pid} (run=${proc.runId}) in SIGSTOP while not held`,
              );
              return;
            }
          } else {
            proc.stoppedAt = undefined;
          }
        }
      }
      // Rule 3 check: NOBODY never in online()
      if (pod.up && !pod.cpuFrozen) {
        if (pod.continuity.online().includes(NOBODY)) {
          fail("NOBODY_TREATED_AS_COMPUTER", `${pod.name} included NOBODY in continuity.online()`);
          return;
        }
      }
    }
  }

  // Track S22 concurrent edits (edit `when` on one pod, pause on another before sync)
  const concurrentEditChecks: { trigKey: string; expectedWhen: When; expectedEnabled: boolean }[] = [];
  // Track overdue task trigger executions to detect No-Hub double starts
  const overdueTaskKeys = new Set<string>();

  try {
    // Initial sync warmup: let pods exchange settings/placement/threads (and beat to Hub if Hub mode)
    if (scenario.hubMode === "hub") {
      // Sync pods with Hub and wait 50s (> POD_SILENT_MS=45s) so Hub has listened for 45s and knows all pods!
      await clock.advanceTo(clock.now + 50_000, checkStepInvariants);
      // Sync any no-Hub-key pod directly with pod 0 so it knows `integration.hub`
      for (const p of pods) {
        if (!p.hasHubKey && p.idx !== 0) directSyncPair(pods[0]!, p);
      }
    } else {
      // No-Hub: sync all pods with pod 0 so everyone has settings, threads & peer registry
      for (const p of pods) {
        if (p.idx !== 0) {
          directSyncPair(pods[0]!, p);
          directSyncPair(p, pods[0]!);
        }
      }
      for (const p of pods) {
        if (p.idx !== 0) directSyncPair(pods[0]!, p);
      }
      await clock.advanceTo(clock.now + 5_000, checkStepInvariants);
    }

    // Create initial triggers (and sync them across pods)
    for (const init of scenario.initialTriggers) {
      createTriggerOnPod(pods[init.podIdx]!, init.spec);
    }
    if (scenario.hubMode === "hub") {
      for (const p of pods) {
        if (p.up && p.hasHubKey) void podContext.run(p.podId, () => doPodSync(p).catch(() => undefined));
      }
      await clock.advanceTo(clock.now + 3_000, checkStepInvariants);
      for (const p of pods) {
        if (p.up && p.hasHubKey) void podContext.run(p.podId, () => doPodSync(p).catch(() => undefined));
        else if (p.up && !p.hasHubKey) directSyncPair(pods[0]!, p);
      }
      await clock.advanceTo(clock.now + 2_000, checkStepInvariants);
    } else {
      for (const p of pods) {
        for (const q of pods) directSyncPair(p, q);
      }
      await clock.advanceTo(clock.now + 1_000, checkStepInvariants);
    }

    /* ---------------------- Execute Scenario Actions ----------------------- */
    for (let stepIdx = 0; stepIdx < scenario.actions.length && !failure; stepIdx++) {
      const act = scenario.actions[stepIdx]!;
      log(`ACT[${stepIdx}] ${JSON.stringify(act)}`);

      switch (act.kind) {
        case "wait": {
          await clock.advanceTo(clock.now + act.ms, checkStepInvariants);
          break;
        }
        case "create_trigger": {
          const pod = pods[act.podIdx]!;
          if (!pod.up || pod.cpuFrozen) break;
          createTriggerOnPod(pod, act.spec);
          await clock.flushMicrotasks();
          break;
        }
        case "edit_trigger": {
          const pod = pods[act.podIdx]!;
          if (!pod.up || pod.cpuFrozen) break;
          const tid = triggerIdsByKey.get(act.trigKey);
          if (!tid) break;
          podContext.run(pod.podId, () => {
            try {
              const runOn =
                act.patch.runOn === undefined
                  ? undefined
                  : act.patch.runOn === null
                    ? null
                    : { podId: pods[act.patch.runOn.podIdx]!.podId, only: act.patch.runOn.only };
              pod.triggers.save({
                id: tid,
                ...(act.patch.when ? { when: act.patch.when } : {}),
                ...(act.patch.say !== undefined ? { say: act.patch.say } : {}),
                ...(act.patch.name !== undefined ? { name: act.patch.name } : {}),
                ...(act.patch.enabled !== undefined ? { enabled: act.patch.enabled } : {}),
                ...(runOn !== undefined ? { runOn } : {}),
              });
              log(`  -> edited ${act.trigKey} on ${pod.name}`);
            } catch (e) {
              log(`  -> edit_trigger ${act.trigKey} rejected: ${(e as Error).message}`);
            }
          });
          await clock.flushMicrotasks();
          break;
        }
        case "delete_trigger": {
          const pod = pods[act.podIdx]!;
          if (!pod.up || pod.cpuFrozen) break;
          const tid = triggerIdsByKey.get(act.trigKey);
          if (!tid) break;
          podContext.run(pod.podId, () => {
            try {
              pod.triggers.remove(tid);
              log(`  -> deleted ${act.trigKey} on ${pod.name}`);
            } catch {
              // already deleted or not yet synced
            }
          });
          await clock.flushMicrotasks();
          break;
        }
        case "run_now": {
          const pod = pods[act.podIdx]!;
          if (!pod.up || pod.cpuFrozen) break;
          const tid = triggerIdsByKey.get(act.trigKey);
          if (!tid) break;
          podContext.run(pod.podId, () => {
            const trig = pod.core.getTrigger(tid);
            if (!trig || trig.deletedAt || !trig.say.trim()) return;
            try {
              const res = pod.triggers.runNow(tid);
              runNowIds.set(res.runId, { triggerId: tid, threadId: res.threadId, requestedAt: clock.now, podId: pod.podId });
              log(`  -> runNow ${act.trigKey} on ${pod.name} => run=${res.runId}`);
            } catch (e) {
              fail("RUN_NOW_FAILED", `triggers.runNow(${tid}) threw unexpectedly on ${pod.name}: ${(e as Error).message}`);
            }
          });
          await clock.flushMicrotasks();
          break;
        }
        case "emit_hub_event": {
          enqueueSimEventToHub(act.event);
          break;
        }
        case "emit_hub_event_burst": {
          for (const ev of act.events) {
            enqueueSimEventToHub(ev);
            if (act.spacingMs > 0) await clock.advanceTo(clock.now + act.spacingMs, checkStepInvariants);
          }
          break;
        }
        case "emit_direct_event": {
          const pod = pods[act.podIdx]!;
          if (!pod.up || pod.cpuFrozen) break;
          const ev = act.event;
          const atIso = new Date(clock.now + (ev.atOffsetMs ?? 0)).toISOString();
          podContext.run(pod.podId, () => {
            if (act.via === "slack_socket" && ev.kind === "slack") {
              const sock = [...pod.slackSockets][0];
              if (!sock) return;
              const tsStr = `${ev.tsSec}.000100`;
              const text = `${ev.mentionHelm ? "@helm " : ""}EVT:${ev.evtTag}`;
              const env = {
                type: "events_api",
                envelope_id: `env_${ev.evtTag}_${clock.now}`,
                payload: {
                  type: "event_callback",
                  event: {
                    type: ev.eventType,
                    channel: ev.channel,
                    ts: tsStr,
                    thread_ts: tsStr,
                    user: ev.isOwner ? "U_OWNER" : "U_TEAM",
                    text,
                  },
                },
              };
              sock.deliver(env);
              if (act.redeliverUnacked) {
                // Simulate Slack redelivering an unconfirmed envelope!
                sock.deliver({ ...env, envelope_id: `env_${ev.evtTag}_retry` });
              }
              emittedEvents.push({
                evtTag: ev.evtTag,
                canonicalKey: `slack:${ev.channel}:${tsStr}`,
                topic: ev.mentionHelm ? "slack.mention" : "slack.message",
                about: ev.channel,
                atIso: new Date(Number(tsStr) * 1000).toISOString(),
                via: "slack_socket",
                emittedOnPod: pod.podId,
              });
            } else if (act.via === "slack_envelope" && ev.kind === "slack") {
              const tsStr = `${ev.tsSec}.000100`;
              const text = `${ev.mentionHelm ? "@helm " : ""}EVT:${ev.evtTag}`;
              pod.slack.handleEnvelope(
                {
                  type: "event_callback",
                  event: {
                    type: ev.eventType,
                    channel: ev.channel,
                    ts: tsStr,
                    thread_ts: tsStr,
                    user: ev.isOwner ? "U_OWNER" : "U_TEAM",
                    text,
                  },
                },
                atIso,
              );
              emittedEvents.push({
                evtTag: ev.evtTag,
                canonicalKey: `slack:${ev.channel}:${tsStr}`,
                topic: ev.mentionHelm ? "slack.mention" : "slack.message",
                about: ev.channel,
                atIso: new Date(Number(tsStr) * 1000).toISOString(),
                via: "slack_envelope",
                emittedOnPod: pod.podId,
              });
            } else if (act.via === "offer" && ev.kind === "generic") {
              const te: TriggerEvent = {
                key: ev.dedupeKey,
                topic: ev.topic,
                about: ev.webhookName,
                at: atIso,
                author: { type: "team_member", id: "ext", name: ev.webhookName },
                text: `[ext ${ev.webhookName}] EVT:${ev.evtTag}`,
              };
              pod.triggerEvents.offer(te);
              emittedEvents.push({
                evtTag: ev.evtTag,
                canonicalKey: ev.dedupeKey,
                topic: ev.topic,
                about: ev.webhookName,
                atIso,
                via: "offer",
                emittedOnPod: pod.podId,
              });
            }
          });
          await clock.flushMicrotasks();
          break;
        }
        case "emit_internal_task": {
          const pod = pods[act.podIdx]!;
          if (!pod.up || pod.cpuFrozen) break;
          const tid = taskIds[act.taskIdx];
          if (!tid) break;
          podContext.run(pod.podId, () => {
            const t = pod.core.tasks.get(tid);
            if (!t) return;
            if (t.status === act.status) pod.core.moveTaskStatus(tid, "working", "owner");
            pod.core.moveTaskStatus(tid, act.status, "owner");
          });
          await clock.flushMicrotasks();
          break;
        }
        case "create_overdue_task": {
          const pod = pods[act.podIdx]!;
          if (!pod.up || pod.cpuFrozen) break;
          podContext.run(pod.podId, () => {
            const dueAt = new Date(clock.now + act.dueOffsetMs).toISOString();
            const task = pod.core.createTask({ title: act.title, status: "working", dueAt });
            taskIds.push(task.id);
            overdueTaskKeys.add(task.key);
            log(`  -> created overdue task ${task.key} dueAt=${dueAt} on ${pod.name}`);
          });
          await clock.flushMicrotasks();
          break;
        }
        case "pad_chat_messages": {
          const pod = pods[act.podIdx]!;
          if (!pod.up || pod.cpuFrozen) break;
          const threadId = resolveThreadTarget(pod, act.target);
          if (!threadId) break;
          podContext.run(pod.podId, () => {
            for (let i = 0; i < act.count; i++) {
              pod.core.replyToThread(threadId, {
                authorType: "system",
                authorId: "pad",
                authorName: "Pad",
                content: `padding message ${i}`,
              });
            }
          });
          await clock.flushMicrotasks();
          break;
        }
        case "send_owner": {
          const pod = pods[act.podIdx]!;
          if (!pod.up || pod.cpuFrozen) break;
          const threadId = resolveThreadTarget(pod, act.target);
          if (!threadId) break;
          podContext.run(pod.podId, () => {
            if (act.timezone) pod.core.noteTimezone(act.timezone);
            const knownTagsBeforeSend = new Set<string>();
            for (const m of pod.core.threads.recentTranscript(threadId, 500)) {
              if (m.authorType === "owner") {
                const match = /MSG:(M\d+)/.exec(m.content);
                if (match) knownTagsBeforeSend.add(match[1]!);
              }
            }
            const res = pod.core.sendToThread(threadId, {
              authorType: "owner",
              authorId: "owner",
              authorName: "Owner",
              content: `MSG:${act.msgTag}`,
              wake: true,
              delivery: act.delivery,
              fromPhone: act.fromPhone,
            });
            sentOwnerMsgs.push({
              tag: act.msgTag,
              messageId: res.message.id,
              threadId,
              sentAt: clock.now,
              sentOnPod: pod.podId,
              fromPhone: !!act.fromPhone,
              steered: !!res.steered,
              initialRunId: res.runId,
              knownTagsBeforeSend,
            });
            log(`  -> owner sent ${act.msgTag} on ${pod.name} phone=${!!act.fromPhone} thr=${threadId} run=${res.runId}`);
          });
          await clock.flushMicrotasks();
          break;
        }
        case "stop_run": {
          const pod = pods[act.podIdx]!;
          if (!pod.up || pod.cpuFrozen) break;
          const threadId = resolveThreadTarget(pod, act.target);
          if (!threadId) break;
          const active = pod.core.listActiveRuns().filter((r) => r.threadId === threadId);
          if (!active.length) break;
          const target = active[0]!;
          podContext.run(pod.podId, () => {
            try {
              pod.core.cancelRun(target.id);
              stopRecords.push({ runId: target.id, threadId, at: clock.now, byPod: pod.podId });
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
            await clock.advanceTo(clock.now + act.slamAfterMs, checkStepInvariants);
            pod.cpuFrozen = true;
          } else {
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
            pod.sleptWithGoodbye = false;
          }
          await clock.flushMicrotasks();
          break;
        }
        case "helmd_stop": {
          const pod = pods[act.podIdx]!;
          if (!pod.up || pod.cpuFrozen) break;
          pod.triggers.stop();
          pod.internalEvents.stop();
          pod.slack.stop();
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
          const leftovers = pod.signals.liveProcs();
          if (leftovers.length > 0) {
            fail("PROCESS_LEFT_AFTER_STOP", `${pod.name} left processes after stop: ${leftovers.map((p) => p.pid).join(",")}`);
          }
          break;
        }
        case "helmd_crash": {
          crashPodNow(pods[act.podIdx]!, act.watcherWorks);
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
        case "arm_poll_crash": {
          const pod = pods[act.podIdx]!;
          if (pod.up) pod.crashOnPollStage = act.stage;
          break;
        }
        case "hub_down": {
          hub?.shutdown();
          break;
        }
        case "hub_up": {
          if (hub && !hub.up) {
            hub.boot();
            hubStartedAt = clock.now;
          }
          break;
        }
        case "hub_restart": {
          if (hub) {
            hub.shutdown();
            hub.boot();
            hubStartedAt = clock.now;
          }
          break;
        }
        case "net_mode": {
          pods[act.podIdx]!.netMode = act.mode;
          break;
        }
        case "direct_sync": {
          directSyncPair(pods[act.fromIdx]!, pods[act.toIdx]!);
          await clock.flushMicrotasks();
          break;
        }
        case "set_pod_off": {
          const pod = pods[act.podIdx]!;
          if (!pod.up || pod.cpuFrozen) break;
          const targetId = pods[act.targetPodIdx]!.podId;
          podContext.run(pod.podId, () => {
            const p = pod.core.getRunPlacement();
            const off = act.off ? [...new Set([...p.off, targetId])] : p.off.filter((id) => id !== targetId);
            pod.core.setRunPlacement({ ...p, off });
          });
          await clock.flushMicrotasks();
          break;
        }
        case "set_login": {
          const pod = pods[act.podIdx]!;
          pod.signedIn = act.signedIn;
          pod.loginLost = act.loginLost ?? false;
          if (pod.up && !pod.cpuFrozen) {
            podContext.run(pod.podId, () => {
              pod.computers.publish();
              pod.continuity.news();
            });
          }
          await clock.flushMicrotasks();
          break;
        }
        case "set_harnesses_ready": {
          const pod = pods[act.podIdx]!;
          pod.harnessesReady = act.ready;
          if (pod.up && !pod.cpuFrozen) {
            podContext.run(pod.podId, () => {
              pod.computers.publish();
              pod.continuity.news();
            });
          }
          await clock.flushMicrotasks();
          break;
        }
        case "check_waits": {
          const pod = pods[act.podIdx]!;
          if (!pod.up || pod.cpuFrozen) break;
          const tid = triggerIdsByKey.get(act.trigKey);
          if (!tid) break;
          const view = pod.triggers.list().find((v) => v.id === tid);
          const trig = pod.core.getTrigger(tid);
          const actuallyWaiting = scenario.hubMode === "hub" ? !hub?.up : !!trig && homeOf(pod.core, trig) !== pod.podId;
          if (view && act.expectWaits && actuallyWaiting && !view.waits) {
            fail(
              "MISSING_WAITS_REASON",
              `On ${pod.name}, trigger ${act.trigKey} (${tid}) is due while Hub/home is unavailable, but triggers.list() reported no waits reason`,
            );
          }
          break;
        }
      }
    }

    if (failure) return failure;

    /* ---------------------- Quiescence / Settle Phase ---------------------- */
    log("=== QUIESCENCE ===");
    if (hub && !hub.up && !scenario.leaveHubDownAtEnd) {
      hub.boot();
      hubStartedAt = clock.now;
    }
    for (const pod of pods) {
      pod.netMode = "normal";
      pod.crashOnPollStage = undefined;
      if (scenario.leaveAsleepAtEnd === pod.idx && pods.length >= 2) {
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

    // Phase A: let Hub listen, TriggerClock tick, Hub event queue drain, and any `toEnd()` grace window pass
    let settleBudgetMs = 240_000;
    if (hub && hub.up && hub.store.countWaitingEvents(hub.userId) > 0) {
      const waitingCount = hub.store.countWaitingEvents(hub.userId);
      const drainMs = Math.ceil((waitingCount / Math.max(1, scenario.hubEventLimits.maxEventsPerMinute)) * 60_000) + 120_000;
      settleBudgetMs = Math.max(settleBudgetMs, Math.min(drainMs, 15 * 60_000));
    }
    const maxGraceMs = Math.ceil(scenario.lateMs / 12) + 90_000;
    const quiescenceStart = clock.now;
    const phaseAEnd = quiescenceStart + Math.max(settleBudgetMs, maxGraceMs);
    while (clock.now < phaseAEnd && !failure) {
      const step = Math.min(30_000, phaseAEnd - clock.now);
      await clock.advanceTo(clock.now + step, checkStepInvariants);
      if (scenario.hubMode === "no_hub") {
        const awake = pods.filter((p) => p.up && !p.cpuFrozen);
        for (const a of awake) for (const b of awake) directSyncPair(a, b);
      }
      const awake = pods.filter((p) => p.up && !p.cpuFrozen);
      const hubDrained = !hub || !hub.up || hub.store.countWaitingEvents(hub.userId) === 0;
      const anyRunning = awake.some((p) =>
        p.core.listActiveRuns().some((r) => r.status === "running" || (r.status === "queued" && r.podId === p.podId)),
      );
      const anyInGraceNobody = awake.some((p) =>
        p.core.listActiveRuns().some(
          (r) =>
            r.podId === NOBODY &&
            r.status === "queued" &&
            r.dueAt &&
            clock.now - Date.parse(r.dueAt) > scenario.lateMs &&
            clock.now - Date.parse(r.dueAt) <= scenario.lateMs + Math.ceil(scenario.lateMs / 12) + 65_000,
        ),
      );
      const elapsed = clock.now - quiescenceStart;
      if (elapsed >= 95_000 && hubDrained && !anyRunning && !anyInGraceNobody) break;
    }
    if (failure) return failure;

    // Phase B: stop TriggerClocks so no brand-new periodic turns spawn, then let any in-flight/queued turns finish!
    const quiescenceCheckTime = clock.now;
    const awakePods = pods.filter((p) => p.up && !p.cpuFrozen);
    for (const pod of awakePods) {
      pod.triggers.stop();
    }

    const drainDeadline = clock.now + 180 * 60_000;
    while (clock.now < drainDeadline && !failure) {
      const anyGoing = awakePods.some((p) =>
        p.core.listActiveRuns().some((r) => r.status === "running" || (r.status === "queued" && r.podId === p.podId)),
      );
      if (!anyGoing) break;
      await clock.advanceTo(clock.now + 30_000, checkStepInvariants);
    }
    await clock.advanceTo(clock.now + 15_000, checkStepInvariants);
    if (failure) return failure;

    // Final sync convergence across all awake pods
    if (hub && hub.up) {
      // First pull any keyless pods into a keyed pod so Hub sync carries their ops everywhere!
      for (const pod of awakePods) {
        if (!pod.hasHubKey) {
          const keyed = awakePods.find((p) => p.hasHubKey);
          if (keyed) directSyncPair(pod, keyed);
        }
      }
      for (let round = 0; round < 2; round++) {
        for (const pod of awakePods) {
          if (pod.hasHubKey) void podContext.run(pod.podId, () => doPodSync(pod).catch(() => undefined));
        }
        await clock.advanceTo(clock.now + 4_000, checkStepInvariants);
      }
      for (const pod of awakePods) {
        if (!pod.hasHubKey) {
          const keyed = awakePods.find((p) => p.hasHubKey);
          if (keyed) directSyncPair(keyed, pod);
        }
      }
    } else {
      for (let round = 0; round < 2; round++) {
        for (const a of awakePods) for (const b of awakePods) directSyncPair(a, b);
      }
      await clock.advanceTo(clock.now + 2_000, checkStepInvariants);
    }
    if (failure) return failure;

    /* ---------------------- Quiescence Independent Checks ------------------ */

    const awakeIds = new Set(awakePods.map((p) => p.podId));
    const ableAwakeIds = new Set(
      awakePods
        .filter((p) => !p.core.getRunPlacement().off.includes(p.podId) && p.signedIn && !p.loginLost && p.harnessesReady && (!hub || p.hasHubKey))
        .map((p) => p.podId),
    );
    const refPod = awakePods[0]!;
    const allRuns = refPod.core.listRuns({ limit: 2000 }).items;
    const allTriggers = refPod.core.listTriggers();

    // 0. Missing-login handoffs must never ping-pong: no run is handed off by the same pod twice.
    for (const trig of allTriggers) {
      const notes = refPod.core.threads.recentTranscript(trig.threadId, 500)
        .filter((m) => m.authorType === "system" && m.authorId === "helm-continuity" && m.runId && m.podId);
      const byRun = new Map<string, Set<string>>();
      for (const n of notes) {
        const set = byRun.get(n.runId!) ?? new Set<string>();
        if (set.has(n.podId!)) {
          fail("LOGIN_HANDOFF_PING_PONG", `Run ${n.runId} was handed off for missing login twice by ${n.podId}`);
          return failure;
        }
        set.add(n.podId!);
        byRun.set(n.runId!, set);
      }
    }

    // 1. No leaked / stopped processes on awake pods
    for (const pod of awakePods) {
      if (pod.signals.stoppedProcs().length > 0) {
        fail("QUIESCENCE_PROCESS_STOPPED", `${pod.name} still has SIGSTOPped processes`);
        return failure;
      }
      if (pod.signals.runningProcs().length > 0) {
        fail("QUIESCENCE_PROCESS_RUNNING", `${pod.name} still has running processes at quiescence`);
        return failure;
      }
    }

    // 2. Convergence across awake pods (skip if Hub is left down in Hub mode since pods can't sync)
    if (!scenario.leaveHubDownAtEnd) {
      const refRuns = allRuns.map((r) => `${r.id}:${r.status}:${r.podId}:${r.epoch}`).sort();
      const refTrigs = allTriggers.map((t) => `${t.id}:${t.enabled}:${t.since}:${JSON.stringify(t.when)}`).sort();
      for (const pod of awakePods.slice(1)) {
        const podRuns = pod.core.listRuns({ limit: 2000 }).items.map((r) => `${r.id}:${r.status}:${r.podId}:${r.epoch}`).sort();
        if (JSON.stringify(refRuns) !== JSON.stringify(podRuns)) {
          fail("DIVERGENT_STATE", `${refPod.name} vs ${pod.name} disagree on runs`);
          return failure;
        }
        const podTrigs = pod.core.listTriggers().map((t) => `${t.id}:${t.enabled}:${t.since}:${JSON.stringify(t.when)}`).sort();
        if (JSON.stringify(refTrigs) !== JSON.stringify(podTrigs)) {
          fail("DIVERGENT_STATE", `${refPod.name} vs ${pod.name} disagree on triggers`);
          return failure;
        }
      }
    }

    // 3. Check NO due time was executed twice by the played agent!
    for (const [k, doneList] of dueExecDone) {
      if (doneList.length > 1) {
        const distinctRuns = new Set(doneList.map((d) => d.runId));
        const distinctEpochs = new Set(doneList.map((d) => `${d.runId}:${d.epoch}`));
        if (distinctRuns.size > 1 || distinctEpochs.size === 1) {
          fail("DUPLICATE_DUE_EXECUTION", `Due time ${k} was completed ${doneList.length} times by played agent: ${JSON.stringify(doneList)}`);
          return failure;
        }
        // Even across epochs of the same run: verify earlier pod didn't finish after goodbye!
        const sorted = [...doneList].sort((a, b) => a.epoch - b.epoch);
        const earlier = sorted[0]!;
        const earlierPod = pods.find((p) => p.podId === earlier.podId)!;
        if (earlierPod.sentLeavingAt > 0 && earlier.at > earlierPod.sentLeavingAt) {
          fail("DUPLICATE_DUE_EXECUTION", `Due time ${k} completed on ${earlierPod.name} after goodbye and again on ${sorted[1]!.podId}`);
          return failure;
        }
      }
    }

    // 4. Check NO event was answered twice for the same (threadId, evtTag) OR same runId for helm.* internal events!
    for (const [k, doneList] of evtDoneByAgent) {
      if (doneList.length > 1) {
        const distinctRuns = new Set(doneList.map((d) => d.runId));
        const distinctEpochs = new Set(doneList.map((d) => `${d.runId}:${d.epoch}`));
        if (distinctRuns.size > 1 || distinctEpochs.size === 1) {
          fail("DUPLICATE_EVENT_EXECUTION", `Event ${k} was answered ${doneList.length} times by played agent: ${JSON.stringify(doneList)}`);
          return failure;
        }
      }
    }
    // Also check any event-triggered run (including helm.task.overdue, helm.computer.offline) never completed twice!
    const eventCompletionsByRun = new Map<string, AgentCompletion[]>();
    for (const comp of completions) {
      if (comp.topic && comp.triggerId) {
        const list = eventCompletionsByRun.get(comp.runId) ?? [];
        list.push(comp);
        eventCompletionsByRun.set(comp.runId, list);
      }
    }
    for (const [rid, list] of eventCompletionsByRun) {
      if (list.length > 1) {
        const distinctPodsOrSameEpoch = new Set(list.map((c) => `${c.podId}:${c.epoch}`));
        if (distinctPodsOrSameEpoch.size > 1 || list.every((c) => c.epoch === 1)) {
          fail(
            "DUPLICATE_EVENT_EXECUTION",
            `Event run ${rid} (topic=${list[0]!.topic}, trigger=${list[0]!.triggerId}) was completed ${list.length} times by played agent: ${JSON.stringify(list.map((c) => ({ pod: c.podId, ep: c.epoch, at: c.at })))}`,
          );
          return failure;
        }
      }
    }

    // 5. DUE-TIME ACCOUNTING ORACLE (Contract Promises + Rule 1, 4, 5):
    // Every due time in every active (enabled, non-deleted) time trigger's window (since -> quiescenceCheckTime - 15s)
    // MUST have: an actual played-agent turn, OR be counted in EXACLTY ONE missed line, OR be legitimately waiting with `waits`!
    const safeHorizonMs = quiescenceCheckTime - 20_000;
    for (const trig of allTriggers) {
      if (!trig.enabled || trig.deletedAt || trig.when.kind === "event") continue;
      const sinceMs = Math.max(Date.parse(trig.since), scenario.hubMode === "no_hub" ? (noHubOldWhenLastDue.get(trig.id) ?? 0) : 0);
      if (safeHorizonMs <= sinceMs) continue;
      let expectedDue: Date[];
      try {
        expectedDue = dueBetween(trig.when, new Date(sinceMs), new Date(safeHorizonMs), 5000);
      } catch {
        continue;
      }
      if (!expectedDue.length) continue;

      const trigRuns = allRuns.filter((r) => r.triggerId === trig.id && r.dueAt);
      const thread = refPod.core.getThread(trig.threadId);
      const pinnedPod = thread?.pinnedPodId;
      const home = homeOf(refPod.core, trig);
      const pinnedUnavailable = !!pinnedPod && !ableAwakeIds.has(pinnedPod);
      const noHubHomeUnavailable = scenario.hubMode === "no_hub" && !ableAwakeIds.has(home);
      const hubLeftDown = !!scenario.leaveHubDownAtEnd;
      const noAblePod = ableAwakeIds.size === 0;
      const mayWait = pinnedUnavailable || noHubHomeUnavailable || hubLeftDown || noAblePod;

      // Map each expected due time index to its coverage!
      const executedSet = new Set<string>();
      const missedCountByDue = new Map<string, number>();

      // (a) Mark due times executed by played agent (or intentionally failed in S20 / cancelled by Stop)
      for (const d of expectedDue) {
        const dIso = d.toISOString();
        const k = `${trig.id}@${dIso}`;
        if ((dueExecDone.get(k)?.length ?? 0) > 0 || (dueExecStarts.get(k)?.length ?? 0) > 0) {
          executedSet.add(dIso);
        }
      }

      // (b) Account for skipped (missed) lines!
      const expectedIsos = expectedDue.map((d) => d.toISOString());
      for (const r of trigRuns) {
        if (r.status !== "skipped" || !r.error || !r.dueAt) continue;
        // Case 1: joined run that was skipped with tooLate -> covers all due messages in r.waiting + r.dueAt
        const covered = new Set<string>();
        for (const mid of r.waiting ?? []) {
          const info = msgToDue.get(mid);
          if (info && info.triggerId === trig.id) covered.add(info.dueAt);
        }
        // Case 2: multi-miss line written by TriggerClock.missRun ("Missed N times since ...")
        const multiMatch = /^Missed (\d+) times\b/.exec(r.error);
        if (multiMatch) {
          const n = Number(multiMatch[1]);
          const idx = expectedIsos.indexOf(r.dueAt);
          if (idx >= 0) {
            for (let j = Math.max(0, idx - n + 1); j <= idx; j++) {
              covered.add(expectedIsos[j]!);
            }
          } else {
            covered.add(r.dueAt);
          }
        } else {
          covered.add(r.dueAt);
        }
        for (const dIso of covered) {
          missedCountByDue.set(dIso, (missedCountByDue.get(dIso) ?? 0) + 1);
        }
      }

      // Also check runs explicitly cancelled by user Stop (not RUN_TAKEN_UP_SUMMARY) or failed with a reason (Rule 5)
      const stoppedOrFailedDue = new Set<string>();
      for (const r of trigRuns) {
        if (r.dueAt && ((r.status === "cancelled" && r.summary !== RUN_TAKEN_UP_SUMMARY) || (r.status === "failed" && !!r.error))) {
          stoppedOrFailedDue.add(r.dueAt);
        }
      }

      // Also check runs legitimately still queued (only if mayWait!)
      const waitingDue = new Set<string>();
      for (const r of trigRuns) {
        if (!isTerminalRunStatus(r.status) && r.dueAt) {
          waitingDue.add(r.dueAt);
          for (const mid of r.waiting ?? []) {
            const info = msgToDue.get(mid);
            if (info && info.triggerId === trig.id) waitingDue.add(info.dueAt);
          }
        }
      }

      for (const d of expectedDue) {
        const dIso = d.toISOString();
        const exec = executedSet.has(dIso);
        const missedCnt = missedCountByDue.get(dIso) ?? 0;
        const stoppedOrFailed = stoppedOrFailedDue.has(dIso);
        const waiting = waitingDue.has(dIso);

        if (exec && missedCnt > 0) {
          fail(
            "DOUBLE_COUNTED_DUE_TIME",
            `Trigger ${trig.id} dueAt=${dIso} was BOTH executed by the played agent AND counted in ${missedCnt} missed line(s)!`,
          );
          return failure;
        }
        if (missedCnt > 1) {
          fail(
            "DOUBLE_COUNTED_DUE_TIME",
            `Trigger ${trig.id} dueAt=${dIso} was counted in ${missedCnt} missed lines!`,
          );
          return failure;
        }
        if (!exec && missedCnt === 0 && !stoppedOrFailed) {
          if (mayWait) {
            // Must either have a waiting run OR triggers.list() shows `waits`!
            if (!waiting) {
              const view = refPod.triggers.list().find((v) => v.id === trig.id);
              if (!view?.waits && !hubLeftDown) {
                // Note: if Hub was left down, silentSince is set when clock ticks
                fail(
                  "MISSING_WAITS_REASON",
                  `Trigger ${trig.id} dueAt=${dIso} did not run and is not missed, and triggers.list() shows no waits reason`,
                );
                return failure;
              }
            }
            continue;
          }
          fail(
            "MISSING_DUE_TIME",
            `Trigger ${trig.id} (${trig.name}, when=${JSON.stringify(trig.when)}) dueAt=${dIso} was NEITHER executed by played agent NOR counted in a missed line! ` +
              `Runs: ${JSON.stringify(trigRuns.map((r) => ({ id: r.id, st: r.status, pod: r.podId, due: r.dueAt, err: r.error, sum: r.summary })))}`,
          );
          return failure;
        }
      }
    }

    // 6. EVENT READING ORACLE: every matching external event was actually READ by the played agent!
    if (!scenario.leaveHubDownAtEnd && ableAwakeIds.size > 0) {
      // Deduplicate emitted events by (evtTag) — skip duplicates since they map to the same canonicalKey
      const seenCanonical = new Set<string>();
      for (const ev of emittedEvents) {
        if (ev.duplicate) continue;
        if (seenCanonical.has(ev.canonicalKey)) continue;
        seenCanonical.add(ev.canonicalKey);

        // If emitted directly on a pod left asleep without syncing, skip
        if (ev.emittedOnPod && !awakeIds.has(ev.emittedOnPod) && scenario.hubMode === "no_hub") continue;

        for (const trig of allTriggers) {
          if (!trig.enabled || trig.deletedAt || trig.when.kind !== "event") continue;
          if (!matchesEvent(trig.when, { topic: ev.topic, about: ev.about })) continue;
          if (Date.parse(ev.atIso) < Date.parse(trig.since)) continue;

          const thr = refPod.core.getThread(trig.threadId);
          if (thr?.pinnedPodId && !ableAwakeIds.has(thr.pinnedPodId)) continue;
          // If a Stop happened in this thread, a cancelled run could drop it
          if (stopRecords.some((s) => s.threadId === trig.threadId)) continue;
          // Check if the played agent actually saw this EVT tag in this chat!
          const seen = evtSeenByAgent.get(`${trig.threadId}:${ev.evtTag}`);
          if (!seen || seen.length === 0) {
            fail(
              "EVENT_NOT_READ",
              `Event ${ev.evtTag} (${ev.canonicalKey}, topic=${ev.topic}, about=${ev.about}, at=${ev.atIso}) matched trigger ${trig.id} (${trig.name}) in ${trig.threadId} but was NEVER read by the played agent!`,
            );
            return failure;
          }
        }
      }
    }

    // 7. RUN NOW ORACLE: every runNow completed (unless Stop, pod left asleep unsynced, or no able computer)
    for (const [runId, info] of runNowIds) {
      if (!awakeIds.has(info.podId)) continue;
      if (scenario.leaveHubDownAtEnd) continue;
      const r = allRuns.find((x) => x.id === runId);
      const thr = refPod.core.getThread(info.threadId);
      if (thr?.pinnedPodId && !ableAwakeIds.has(thr.pinnedPodId)) continue;
      if (scenario.hubMode === "no_hub" && r && !awakeIds.has(r.podId)) continue;
      if (ableAwakeIds.size === 0) continue;
      if (stopRecords.some((s) => s.runId === runId)) continue;
      if (!r || !isTerminalRunStatus(r.status)) {
        fail("RUN_NOW_FAILED", `runNow ${runId} (trigger=${info.triggerId}) did not finish (status=${r?.status}, pod=${r?.podId})`);
        return failure;
      }
      if (r.status === "skipped") {
        fail("NON_DUE_EXPIRED", `runNow ${runId} was skipped: ${r.error ?? r.summary}`);
        return failure;
      }
    }

    // 8. OWNER & PHONE MESSAGES ORACLE: nothing lost, nothing answered twice, causal order kept!
    if (!scenario.leaveHubDownAtEnd) {
      const cancelledRunIds = new Set<string>(allRuns.filter((r) => r.status === "cancelled").map((r) => r.id));
      const maxEpochFailedRunIds = new Set(
        allRuns.filter((r) => r.status === "failed" && r.error?.includes("started many times")).map((r) => r.id),
      );
      const threadsWithOwner = [...new Set(sentOwnerMsgs.map((m) => m.threadId))];
      for (const threadId of threadsWithOwner) {
        const transcript = refPod.core.threads.recentTranscript(threadId, 1000);
        const chatSent = sentOwnerMsgs.filter((m) => m.threadId === threadId);
        const chatStops = stopRecords.filter((s) => s.threadId === threadId);
        const chatRuns = allRuns.filter((r) => r.threadId === threadId);
        const chatHadMaxEpoch = chatRuns.some((r) => maxEpochFailedRunIds.has(r.id));

        const msgIndex = new Map<string, number>();
        const ansByTag = new Map<string, { idx: number; msgId: string; runId: string }[]>();
        transcript.forEach((m, idx) => {
          if (m.authorType === "owner") {
            const match = /MSG:(M\d+)/.exec(m.content);
            if (match) msgIndex.set(match[1]!, idx);
          } else if (m.authorType === "agent") {
            const match = /ANS_MSG\(([^)]+)\)/.exec(m.content);
            if (match) {
              for (const tag of match[1]!.split(",").map((s) => s.trim()).filter(Boolean)) {
                const list = ansByTag.get(tag) ?? [];
                list.push({ idx, msgId: m.id, runId: m.runId ?? "" });
                ansByTag.set(tag, list);
              }
            }
          }
        });

        for (const s of chatSent) {
          if (!msgIndex.has(s.tag)) {
            if (!awakeIds.has(s.sentOnPod)) continue;
            fail("OWNER_MSG_LOST", `Owner message ${s.tag} (${s.messageId}) missing from transcript of ${threadId}`);
            return failure;
          }
          const answers = ansByTag.get(s.tag) ?? [];
          if (answers.length > 1) {
            const distinctRunIds = new Set(answers.map((a) => a.runId));
            if (distinctRunIds.size > 1) {
              fail("OWNER_MSG_ANSWERED_TWICE", `Owner message ${s.tag} answered by multiple runs: ${JSON.stringify(answers)}`);
              return failure;
            }
          }
          if (answers.length === 0 && !chatHadMaxEpoch && chatStops.length === 0) {
            const initRun = s.initialRunId ? chatRuns.find((r) => r.id === s.initialRunId) : undefined;
            const thr = refPod.core.getThread(threadId);
            const waitingOnUnavailable =
              ableAwakeIds.size === 0 ||
              (thr?.pinnedPodId && !ableAwakeIds.has(thr.pinnedPodId)) ||
              (initRun && !isTerminalRunStatus(initRun.status) && !awakeIds.has(initRun.podId) && (
                initRun.stays ||
                hubSeenPod.get(initRun.podId)?.yields === false ||
                scenario.hubMode === "no_hub" ||
                (initRun.status === "running" && !hubEverGotCheckpoint.has(initRun.id))
              ));
            if (!waitingOnUnavailable && (!s.initialRunId || !cancelledRunIds.has(s.initialRunId))) {
              fail(
                "OWNER_MSG_LOST",
                `Owner message ${s.tag} (fromPhone=${s.fromPhone}, initRun=${s.initialRunId}) in ${threadId} was never answered! ` +
                  `Runs: ${JSON.stringify(chatRuns.map((r) => ({ id: r.id, st: r.status, pod: r.podId, ep: r.epoch, err: r.error })))}`,
              );
              return failure;
            }
          }
        }
      }
    }

    // 9. LIVENESS: no run stuck non-terminal when able computer + Hub available!
    if (!scenario.leaveHubDownAtEnd && ableAwakeIds.size > 0) {
      for (const run of allRuns) {
        if (isTerminalRunStatus(run.status)) continue;
        const thread = refPod.core.getThread(run.threadId);
        const pinnedToSleeper = thread?.pinnedPodId && !ableAwakeIds.has(thread.pinnedPodId);
        const staysOnSleeper = run.stays && !awakeIds.has(run.podId);
        const keptBySleeper = !awakeIds.has(run.podId) && hubSeenPod.get(run.podId)?.yields === false;
        const noHubOnSleeper = scenario.hubMode === "no_hub" && !awakeIds.has(run.podId);
        const startedWithoutHubCheckpoint = run.status === "running" && !awakeIds.has(run.podId) && !hubEverGotCheckpoint.has(run.id);
        if (pinnedToSleeper || staysOnSleeper || keptBySleeper || noHubOnSleeper || startedWithoutHubCheckpoint) continue;
        fail(
          "RUN_STUCK_FOREVER",
          `Run ${run.id} (thr=${run.threadId}, st=${run.status}, pod=${run.podId}, ep=${run.epoch}, trg=${run.triggerId}, due=${run.dueAt}) stuck non-terminal at quiescence`,
        );
        return failure;
      }
    }

    // 10. S22 concurrent edit check (if any recorded)
    for (const chk of concurrentEditChecks) {
      const tid = triggerIdsByKey.get(chk.trigKey);
      if (!tid) continue;
      const t = refPod.core.getTrigger(tid);
      if (t && (t.enabled !== chk.expectedEnabled || JSON.stringify(t.when) !== JSON.stringify(chk.expectedWhen))) {
        fail("CONCURRENT_EDIT_LOST", `Concurrent edit lost on ${chk.trigKey}: got enabled=${t.enabled} when=${JSON.stringify(t.when)}`);
        return failure;
      }
    }

    return failure;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("INFINITE_LOOP_NO_PROGRESS")) {
      fail("INFINITE_LOOP_NO_PROGRESS", msg);
    } else {
      fail("UNCAUGHT_ERROR", msg);
    }
    return failure;
  } finally {
    (Bun as { sleep: typeof Bun.sleep }).sleep = origBunSleep;
    for (const pod of pods) {
      if (pod.up) {
        try {
          pod.triggers.stop();
          pod.internalEvents.stop();
          pod.slack.stop();
          void pod.continuity.stop({ restarting: true });
          pod.runtime.stop();
          clock.cancelPodTimers(pod.podId);
          for (const ac of pod.inflightAborts) ac.abort();
          pod.core.close();
        } catch {
          // ignore
        }
      }
    }
    hub?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/* -------------------------------------------------------------------------- */
/* Random Scenario Generator (10 Profiles covering S1-S25 + chaos)            */
/* -------------------------------------------------------------------------- */

const TIMEZONES = ["UTC", "Europe/Berlin", "Asia/Kolkata", "America/New_York"] as const;

export function generateScenario(seed: number): Scenario {
  const rng = new Rng(seed);
  const profile = Math.abs(seed) % 11;

  // Base time: aligned to a clean minute boundary, or right before Berlin DST for Profile 3!
  let baseTimeMs = Date.parse("2027-01-04T08:55:00.000Z"); // Monday 08:55 UTC
  if (profile === 3) {
    // DST transitions in Europe/Berlin 2027:
    // Spring forward: 2027-03-28 02:00 CET -> 03:00 CEST (01:00Z)
    // Autumn fall-back: 2027-10-31 03:00 CEST -> 02:00 CET (01:00Z)
    baseTimeMs = rng.chance(0.5)
      ? Date.parse("2027-03-28T00:52:00.000Z")
      : Date.parse("2027-10-31T00:22:00.000Z");
  }

  const hubMode: "hub" | "no_hub" =
    profile === 1 ? "no_hub" : profile === 9 ? (rng.chance(0.3) ? "no_hub" : "hub") : "hub";

  const podCount =
    profile === 1
      ? rng.int(1, 3)
      : profile === 8 || profile === 10
        ? 3
        : profile === 6
          ? rng.int(2, 3)
          : rng.int(2, 4);

  const alwaysOnPods = podCount >= 2 && rng.chance(0.6) ? [podCount - 1] : [];
  const offPods = profile === 6 && podCount >= 2 ? [0] : [];
  const noHubKeyPods = hubMode === "hub" && podCount >= 3 && profile === 0 && rng.chance(0.25) ? [1] : [];
  let unsignedPods: number[] = [];
  let loginLostPods: number[] = [];
  let unreadyPods: number[] = [];

  const placementOrder: ("here" | number)[] = profile === 10
    ? [0, 1, "here"]
    : rng.chance(0.5)
      ? ["here"]
      : [rng.int(0, podCount - 1), "here"];

  const ownerTimezone = profile === 3 ? "Asia/Kolkata" : rng.pick(TIMEZONES);
  const lateMs = LATE_MS; // Real 2 hours!
  const hubEventLimits =
    profile === 4
      ? { maxEventsPerBatch: rng.pick([10, 25, 50]), maxEventsPerMinute: rng.pick([30, 120, 300]) }
      : { maxEventsPerBatch: 25, maxEventsPerMinute: 120 };

  const workProfile: Scenario["workProfile"] = {};
  const initialTriggers: Scenario["initialTriggers"] = [];
  const actions: Action[] = [];

  let msgSeq = 1;
  let evtSeq = 1;
  let trigSeq = 1;
  const nextMsg = () => {
    const tag = `M${msgSeq++}`;
    workProfile[tag] = {
      toolRounds: rng.pick([0, 0, 1]),
      chunkMs: rng.int(150, 600),
      toolMs: rng.int(500, 3000),
    };
    return tag;
  };
  const nextEvt = () => `E${evtSeq++}`;
  const nextTrig = () => {
    const k = `T${trigSeq++}`;
    workProfile[k] = {
      toolRounds: rng.pick([0, 0, 1]),
      chunkMs: rng.int(150, 600),
      toolMs: rng.int(500, 3000),
      ...(rng.chance(0.15) ? { callWaitOnMoved: true } : {}),
    };
    return k;
  };

  let leaveAsleepAtEnd: number | undefined;
  let leaveHubDownAtEnd: boolean | undefined;

  if (profile === 1) {
    // Profile 1: No-Hub mode (S6, S7, S15)
    const t1 = nextTrig();
    const homePodIdx = 0;
    initialTriggers.push({
      podIdx: homePodIdx,
      spec: {
        trigKey: t1,
        name: "Local Repeat",
        when: { kind: "repeat", cron: "*/5 * * * *", timezone: "UTC" },
        say: `SAY:${t1}`,
        chatMode: "own",
      },
    });
    const tSlack = nextTrig();
    initialTriggers.push({
      podIdx: homePodIdx,
      spec: {
        trigKey: tSlack,
        name: "Local Slack Watch",
        when: { kind: "event", topic: "slack.*", about: ["C_OPS"] },
        say: `Watch ops channel`,
        chatMode: "own",
      },
    });
    const tOverdue = nextTrig();
    if (podCount >= 2 && rng.chance(0.4)) {
      initialTriggers.push({
        podIdx: homePodIdx,
        spec: {
          trigKey: tOverdue,
          name: "Local Overdue Watch",
          when: { kind: "event", topic: "helm.task.overdue", about: [] },
          say: `Check overdue task`,
          chatMode: "own",
        },
      });
    }

    // Home pod sleeps/stops for <2h or >2h while other pod stays awake!
    const longOutage = rng.chance(0.45);
    if (podCount >= 2 && initialTriggers.some((it) => it.spec.trigKey === tOverdue)) {
      // Seed an overdue task on pod 0 and sync to pod 1 BEFORE pod 0 goes offline!
      actions.push({ kind: "create_overdue_task", podIdx: 0, title: "Overdue item", dueOffsetMs: -60_000 });
      actions.push({ kind: "direct_sync", fromIdx: 0, toIdx: 1 });
    }
    actions.push({ kind: rng.chance(0.5) ? "sleep_dark" : "helmd_stop", podIdx: homePodIdx, restarting: false } as Action);
    actions.push({ kind: "wait", ms: 6 * 60_000 });
    if (podCount >= 2) {
      actions.push({ kind: "check_waits", podIdx: 1, trigKey: t1, expectWaits: true });
      // Adversarial edit on non-home pod while home pod is offline (rename / say / runOn move)!
      const editRoll = rng.next();
      if (editRoll < 0.35) actions.push({ kind: "edit_trigger", podIdx: 1, trigKey: t1, patch: { name: "Renamed Offline" } });
      else if (editRoll < 0.65) actions.push({ kind: "edit_trigger", podIdx: 1, trigKey: t1, patch: { say: `SAY:${t1} updated` } });
      else if (editRoll < 0.85) actions.push({ kind: "edit_trigger", podIdx: 1, trigKey: t1, patch: { runOn: { podIdx: 1, only: rng.chance(0.5) } } });
    }
    // Emit Slack socket event with unconfirmed redelivery!
    const e1 = nextEvt();
    const activeSlackPod = podCount >= 2 ? 1 : 0;
    actions.push({
      kind: "emit_direct_event",
      podIdx: activeSlackPod,
      via: "slack_socket",
      event: { kind: "slack", evtTag: e1, channel: "C_OPS", tsSec: Math.floor(baseTimeMs / 1000) + 400, eventType: "message", mentionHelm: true },
      redeliverUnacked: true,
    });
    // Also send app_mention for the EXACT same ts!
    actions.push({
      kind: "emit_direct_event",
      podIdx: activeSlackPod,
      via: "slack_envelope",
      event: { kind: "slack", evtTag: e1, channel: "C_OPS", tsSec: Math.floor(baseTimeMs / 1000) + 400, eventType: "app_mention", mentionHelm: true },
    });
    actions.push({ kind: "wait", ms: longOutage ? 130 * 60_000 : 12 * 60_000 });
    actions.push({ kind: "run_now", podIdx: podCount >= 2 ? 1 : 0, trigKey: t1 });
    actions.push({ kind: "helmd_start", podIdx: homePodIdx });
    actions.push({ kind: "wake", podIdx: homePodIdx, callWoke: true });
    actions.push({ kind: "wait", ms: 6 * 60_000 });
    if (podCount >= 2 && rng.chance(0.25)) leaveAsleepAtEnd = homePodIdx;
  } else if (profile === 2) {
    // Profile 2: Silent / Restarting Hub + Kill at due second / 100ms after claim (S3, S4, S8, S9, S10)
    const t1 = nextTrig();
    const tOnce = nextTrig();
    initialTriggers.push({
      podIdx: 0,
      spec: {
        trigKey: t1,
        name: "Hub Repeat",
        when: { kind: "repeat", cron: "*/10 * * * *", timezone: "UTC" },
        say: `SAY:${t1}`,
        chatMode: "own",
      },
    });
    initialTriggers.push({
      podIdx: 0,
      spec: {
        trigKey: tOnce,
        name: "One-Time Reminder",
        when: { kind: "once", at: new Date(baseTimeMs + 8 * 60_000).toISOString(), timezone: "UTC" },
        say: `SAY:${tOnce}`,
        chatMode: "shared",
      },
    });

    const variant = rng.int(0, 4);
    if (variant === 0) {
      // Hub silent for 10 min around due time, runNow + owner chat work meanwhile!
      actions.push({ kind: "hub_down" });
      actions.push({ kind: "wait", ms: 6 * 60_000 });
      actions.push({ kind: "check_waits", podIdx: 0, trigKey: t1, expectWaits: true });
      actions.push({ kind: "run_now", podIdx: 0, trigKey: t1 });
      actions.push({ kind: "send_owner", podIdx: 0, target: "shared", msgTag: nextMsg(), delivery: "followup" });
      actions.push({ kind: "wait", ms: 5 * 60_000 });
      actions.push({ kind: "hub_up" });
      actions.push({ kind: "wait", ms: 6 * 60_000 });
    } else if (variant === 1) {
      // Hub silent for 3 hours -> missed!
      actions.push({ kind: "hub_down" });
      actions.push({ kind: "wait", ms: 185 * 60_000 });
      actions.push({ kind: "hub_up" });
      actions.push({ kind: "wait", ms: 6 * 60_000 });
    } else if (variant === 2) {
      // S3 & S9: Hub restarts 100ms around due time + crash pod 0 right at due second!
      actions.push({ kind: "wait", ms: 4 * 60_000 + 5_000 }); // right at 09:00:00!
      actions.push({ kind: "helmd_crash", podIdx: 0, watcherWorks: rng.chance(0.5) });
      actions.push({ kind: "wait", ms: 100 });
      actions.push({ kind: "hub_restart" });
      actions.push({ kind: "wait", ms: 55_000 });
      actions.push({ kind: "helmd_start", podIdx: 0 });
      actions.push({ kind: "wait", ms: 6 * 60_000 });
    } else if (variant === 3) {
      // S9b: Hub restarts 100ms after claim while holder's network is partitioned!
      actions.push({ kind: "wait", ms: 4 * 60_000 + 6_200 }); // right after claim!
      actions.push({ kind: "net_mode", podIdx: 0, mode: "partitioned" });
      actions.push({ kind: "wait", ms: 100 });
      actions.push({ kind: "hub_restart" });
      actions.push({ kind: "wait", ms: 60_000 });
      actions.push({ kind: "net_mode", podIdx: 0, mode: "normal" });
      actions.push({ kind: "wait", ms: 60_000 });
    } else {
      // S4: All pods asleep past 2h, then one wakes at 11:00:05!
      for (let i = 0; i < podCount; i++) actions.push({ kind: "sleep_dark", podIdx: i });
      actions.push({ kind: "wait", ms: 130 * 60_000 });
      actions.push({ kind: "wake", podIdx: 0, callWoke: false });
      actions.push({ kind: "wait", ms: 120_000 });
    }
  } else if (profile === 3) {
    // Profile 3: DST transitions (Europe/Berlin 02:30 spring & autumn) + Kolkata timezone (S24)
    const tBerlin = nextTrig();
    const tKolkata = nextTrig();
    initialTriggers.push({
      podIdx: 0,
      spec: {
        trigKey: tBerlin,
        name: "Berlin 2:30",
        when: { kind: "repeat", cron: "30 2 * * *", timezone: "Europe/Berlin" },
        say: `SAY:${tBerlin}`,
        chatMode: "own",
      },
    });
    initialTriggers.push({
      podIdx: 0,
      spec: {
        trigKey: tKolkata,
        name: "Kolkata Quarter",
        when: { kind: "repeat", cron: "*/30 * * * *", timezone: "Asia/Kolkata" },
        say: `SAY:${tKolkata}`,
        chatMode: "own",
      },
    });
    // Step across the entire DST window (2 hours) with random sleep/restart/hub_restart!
    for (let step = 0; step < 6; step++) {
      actions.push({ kind: "wait", ms: 20 * 60_000 });
      if (rng.chance(0.4)) actions.push({ kind: "hub_restart" });
      if (rng.chance(0.4)) {
        const p = rng.int(0, podCount - 1);
        actions.push({ kind: "sleep_goodbye", podIdx: p });
        actions.push({ kind: "wait", ms: 60_000 });
        actions.push({ kind: "wake", podIdx: p, callWoke: true });
      }
    }
  } else if (profile === 4) {
    // Profile 4: 40 events in 10s + duplicates + 3-day-old events + crash mid-poll (S16, S17, S19)
    const tBurst = nextTrig();
    const tOther = nextTrig();
    initialTriggers.push({
      podIdx: 0,
      spec: {
        trigKey: tBurst,
        name: "Alert Storm",
        when: { kind: "event", topic: "alerts.*", about: ["alerts"] },
        say: `Handle alerts`,
        chatMode: "own",
      },
    });
    initialTriggers.push({
      podIdx: 0,
      spec: {
        trigKey: tOther,
        name: "Other Trigger",
        when: { kind: "event", topic: "github.*", about: ["acme/*"] },
        say: `Handle PR`,
        chatMode: "own",
      },
    });

    const variant = rng.int(0, 4);
    if (variant === 0) {
      // 40-65 events in 10 seconds + another trigger meanwhile! (exercises >50 multi-batch joinQueued!)
      const count = rng.int(35, 65);
      const burst: SimEventSpec[] = [];
      for (let i = 0; i < count; i++) {
        const et = nextEvt();
        burst.push({ kind: "generic", evtTag: et, dedupeKey: `burst-${seed}-${i}`, topic: "alerts.fired", webhookName: "alerts" });
      }
      actions.push({ kind: "emit_hub_event_burst", events: burst, spacingMs: 200 });
      // Also emit duplicate of event #0!
      actions.push({ kind: "emit_hub_event", event: burst[0]! });
      // Also emit an event for the other trigger!
      actions.push({
        kind: "emit_hub_event",
        event: { kind: "github", evtTag: nextEvt(), delivery: `gh-${seed}-1`, eventName: "pull_request", topic: "github.pull_request.opened", repo: "acme/app", prNumber: 42 },
      });
      // Crash or sleep leader mid-poll on some seeds!
      if (rng.chance(0.5)) {
        actions.push({ kind: "arm_poll_crash", podIdx: 0, stage: rng.pick(["before_write", "after_write", "after_sync"]) });
      } else if (rng.chance(0.4)) {
        actions.push({ kind: "sleep_goodbye", podIdx: 0 });
      }
      actions.push({ kind: "wait", ms: 2 * 60_000 });
      actions.push({ kind: "helmd_start", podIdx: 0 });
      actions.push({ kind: "wake", podIdx: 0, callWoke: true });
    } else if (variant === 1) {
      // S17: crash leader at all 3 stages across 3 events!
      for (const stage of ["before_write", "after_write", "after_sync"] as const) {
        const et = nextEvt();
        actions.push({ kind: "arm_poll_crash", podIdx: 0, stage });
        actions.push({
          kind: "emit_hub_event",
          event: { kind: "generic", evtTag: et, dedupeKey: `crash-${stage}-${seed}`, topic: "alerts.fired", webhookName: "alerts" },
        });
        actions.push({ kind: "wait", ms: 15_000 });
        actions.push({ kind: "helmd_start", podIdx: 0 });
        actions.push({ kind: "wait", ms: 20_000 });
      }
    } else if (variant === 2) {
      // S19: 3 days of events waited while all computers were off!
      for (let i = 0; i < podCount; i++) actions.push({ kind: "sleep_dark", podIdx: i });
      for (let day = 0; day < 3; day++) {
        actions.push({ kind: "wait", ms: 24 * 60 * 60_000 });
        const et = nextEvt();
        actions.push({
          kind: "emit_hub_event",
          event: { kind: "generic", evtTag: et, dedupeKey: `day-${day}-${seed}`, topic: "alerts.daily", webhookName: "alerts" },
        });
      }
      actions.push({ kind: "wake", podIdx: 0, callWoke: false });
      actions.push({ kind: "wait", ms: 30_000 });
    } else if (variant === 3) {
      // Duplicate event with two different `at` offered on two partitioned pods (with Hub -> NOBODY dedupe!)
      const eDup = nextEvt();
      actions.push({ kind: "net_mode", podIdx: 0, mode: "partitioned" });
      actions.push({ kind: "net_mode", podIdx: 1, mode: "partitioned" });
      actions.push({
        kind: "emit_direct_event",
        podIdx: 0,
        via: "offer",
        event: { kind: "generic", evtTag: eDup, dedupeKey: `split-evt-${seed}`, topic: "alerts.split", webhookName: "alerts", atOffsetMs: 0 },
      });
      actions.push({
        kind: "emit_direct_event",
        podIdx: 1,
        via: "offer",
        event: { kind: "generic", evtTag: eDup, dedupeKey: `split-evt-${seed}`, topic: "alerts.split", webhookName: "alerts", atOffsetMs: 120_000 },
      });
      actions.push({ kind: "wait", ms: 5_000 });
      actions.push({ kind: "net_mode", podIdx: 0, mode: "normal" });
      actions.push({ kind: "net_mode", podIdx: 1, mode: "normal" });
      actions.push({ kind: "wait", ms: 60_000 });
    } else {
      // 5.4: > 210 messages in chat so waiting event messages stand behind the 200-message window!
      for (let i = 0; i < podCount; i++) actions.push({ kind: "sleep_dark", podIdx: i });
      const etEarly = nextEvt();
      actions.push({
        kind: "emit_hub_event",
        event: { kind: "generic", evtTag: etEarly, dedupeKey: `deep-${seed}-early`, topic: "alerts.deep", webhookName: "alerts" },
      });
      actions.push({ kind: "wait", ms: 1000 });
      actions.push({ kind: "wake", podIdx: 0, callWoke: false });
      actions.push({ kind: "wait", ms: 12_000 });
      actions.push({ kind: "pad_chat_messages", podIdx: 0, target: { trigKey: tBurst }, count: 215 });
      actions.push({ kind: "wait", ms: 60_000 });
    }
  } else if (profile === 5) {
    // Profile 5: Long turn > interval (S23) + Pause/Delete 3s before due or while partitioned (S21, S22)
    const tFast = nextTrig();
    const slowMs = rng.pick([16 * 60_000, 35 * 60_000, 140 * 60_000]);
    initialTriggers.push({
      podIdx: 0,
      spec: {
        trigKey: tFast,
        name: "Every 5 Min Slow",
        when: { kind: "repeat", cron: "*/5 * * * *", timezone: "UTC" },
        say: `SAY:${tFast} SLOW_FIRST:${slowMs}`,
        chatMode: "own",
      },
    });
    const tEdit = nextTrig();
    initialTriggers.push({
      podIdx: 0,
      spec: {
        trigKey: tEdit,
        name: "Edit Target",
        when: { kind: "repeat", cron: "*/10 * * * *", timezone: "UTC" },
        say: `SAY:${tEdit}`,
        chatMode: "own",
      },
    });

    const variant = rng.int(0, 3);
    if (variant === 0) {
      // S23: let slow first turn run across multiple 5-minute due times, optionally send steer/followup owner msg in same chat!
      actions.push({ kind: "wait", ms: 12 * 60_000 });
      if (rng.chance(0.6)) {
        actions.push({ kind: "send_owner", podIdx: 0, target: { trigKey: tFast }, msgTag: nextMsg(), delivery: rng.chance(0.5) ? "steer" : "followup" });
      }
      actions.push({ kind: "wait", ms: slowMs + 5 * 60_000 });
    } else if (variant === 1) {
      // S21: pause or delete 3s before due time (09:00:00), once normally and once while pod 0 is partitioned!
      actions.push({ kind: "wait", ms: 4 * 60_000 + 2_000 }); // 08:59:57!
      if (rng.chance(0.5)) actions.push({ kind: "net_mode", podIdx: 0, mode: "partitioned" });
      if (rng.chance(0.5)) {
        actions.push({ kind: "edit_trigger", podIdx: podCount - 1, trigKey: tEdit, patch: { enabled: false } });
      } else {
        actions.push({ kind: "delete_trigger", podIdx: podCount - 1, trigKey: tEdit });
      }
      actions.push({ kind: "wait", ms: 30_000 });
      actions.push({ kind: "net_mode", podIdx: 0, mode: "normal" });
      actions.push({ kind: "wait", ms: 60_000 });
    } else if (variant === 2) {
      // S22: concurrent edit `when` on pod 0 and pause on pod 1 while partitioned!
      actions.push({ kind: "net_mode", podIdx: 0, mode: "partitioned" });
      actions.push({ kind: "net_mode", podIdx: 1, mode: "partitioned" });
      actions.push({ kind: "edit_trigger", podIdx: 0, trigKey: tEdit, patch: { when: { kind: "repeat", cron: "*/15 * * * *", timezone: "UTC" } } });
      actions.push({ kind: "edit_trigger", podIdx: 1, trigKey: tEdit, patch: { enabled: false } });
      actions.push({ kind: "wait", ms: 10_000 });
      actions.push({ kind: "net_mode", podIdx: 0, mode: "normal" });
      actions.push({ kind: "net_mode", podIdx: 1, mode: "normal" });
      actions.push({ kind: "wait", ms: 3 * 60_000 });
    } else {
      // Attack 2: pause, delete, or change `when` on tFast WHILE its next due run is queued behind the slow first turn!
      actions.push({ kind: "wait", ms: 12 * 60_000 }); // 09:00 running slow, 09:05 & 09:10 queued!
      const actRoll = rng.next();
      if (actRoll < 0.35) {
        actions.push({ kind: "edit_trigger", podIdx: podCount - 1, trigKey: tFast, patch: { enabled: false } });
      } else if (actRoll < 0.70) {
        actions.push({ kind: "delete_trigger", podIdx: podCount - 1, trigKey: tFast });
      } else {
        actions.push({ kind: "edit_trigger", podIdx: podCount - 1, trigKey: tFast, patch: { when: { kind: "repeat", cron: "*/30 * * * *", timezone: "UTC" } } });
      }
      actions.push({ kind: "wait", ms: slowMs });
    }
  } else if (profile === 6) {
    // Profile 6: Phone + Laptop-runs-no-agents (S13, S14) + Pinned Server off (S11) + Owner in same chat (S12)
    const serverIdx = podCount - 1;
    const tPinned = nextTrig();
    initialTriggers.push({
      podIdx: 0,
      spec: {
        trigKey: tPinned,
        name: "Server Only",
        when: { kind: "repeat", cron: "*/10 * * * *", timezone: "UTC" },
        say: `SAY:${tPinned}`,
        chatMode: "own",
        runOn: { podIdx: serverIdx, only: true },
      },
    });

    // Server goes offline!
    actions.push({ kind: "sleep_goodbye", podIdx: serverIdx });
    // Phone sends 2 messages to laptop (which has `off: [0]` = runs no agents!)
    actions.push({ kind: "send_owner", podIdx: 0, target: "shared", msgTag: nextMsg(), delivery: "followup", fromPhone: true, timezone: "Asia/Kolkata" });
    actions.push({ kind: "wait", ms: 2000 });
    actions.push({ kind: "send_owner", podIdx: 0, target: "shared", msgTag: nextMsg(), delivery: "followup", fromPhone: true });
    if (rng.chance(0.35)) {
      // S13: Server off for 60 hours! Put laptop to sleep after syncing phone msgs to Hub so 60h passes fast!
      actions.push({ kind: "wait", ms: 5_000 });
      for (let i = 0; i < podCount; i++) actions.push({ kind: "sleep_dark", podIdx: i });
      actions.push({ kind: "wait", ms: 60 * 3_600_000 });
      // Wake two computers at once (S14)!
      for (let i = 0; i < podCount; i++) actions.push({ kind: "wake", podIdx: i, callWoke: false });
      actions.push({ kind: "wait", ms: 2 * 60_000 });
    } else {
      // Wait either 40m (within 2h) or 3h (past 2h: pinned trigger missed, phone messages MUST NOT expire!)
      const waitMs = rng.chance(0.5) ? 40 * 60_000 : 185 * 60_000;
      actions.push({ kind: "wait", ms: waitMs });
      // Owner also writes in the pinned trigger's chat!
      actions.push({ kind: "send_owner", podIdx: 0, target: { trigKey: tPinned }, msgTag: nextMsg(), delivery: "followup", fromPhone: true });
      // Server wakes up!
      actions.push({ kind: "wake", podIdx: serverIdx, callWoke: true });
      actions.push({ kind: "wait", ms: 2 * 60_000 });
    }
  } else if (profile === 7) {
    // Profile 7: Internal Helm Events & Endless-Chain Prevention (S20)
    const variant = rng.int(0, 2);
    if (variant === 0) {
      // Direct self-loop: helm.run.failed trigger whose agent fails!
      const tFail = nextTrig();
      initialTriggers.push({
        podIdx: 0,
        spec: {
          trigKey: tFail,
          name: "On Run Failed",
          when: { kind: "event", topic: "helm.run.failed", about: [] },
          say: `DIRECTIVE:FAIL_RUN`,
          chatMode: "own",
        },
      });
      // Start a trigger that fails once -> fires helm.run.failed -> tFail fails ONCE, then MUST STOP!
      const tStarter = nextTrig();
      initialTriggers.push({
        podIdx: 0,
        spec: {
          trigKey: tStarter,
          name: "Failing Job",
          when: { kind: "once", at: new Date(baseTimeMs + 3 * 60_000).toISOString(), timezone: "UTC" },
          say: `DIRECTIVE:FAIL_RUN`,
          chatMode: "own",
        },
      });
      actions.push({ kind: "wait", ms: 6 * 60_000 });
    } else if (variant === 1) {
      // Direct two-trigger ping-pong: task.blocked -> blocks task 1 -> task.blocked -> blocks task 0!
      const tA = nextTrig();
      const tB = nextTrig();
      initialTriggers.push({
        podIdx: 0,
        spec: {
          trigKey: tA,
          name: "Blocked A",
          when: { kind: "event", topic: "helm.task.blocked", about: [] },
          say: `DIRECTIVE:BLOCK_TASK:1`,
          chatMode: "own",
        },
      });
      initialTriggers.push({
        podIdx: 0,
        spec: {
          trigKey: tB,
          name: "Blocked B",
          when: { kind: "event", topic: "helm.task.blocked", about: [] },
          say: `DIRECTIVE:BLOCK_TASK:0`,
          chatMode: "own",
        },
      });
      actions.push({ kind: "emit_internal_task", podIdx: 0, taskIdx: 0, status: "blocked" });
      actions.push({ kind: "wait", ms: 3 * 60_000 });
    } else {
      // Indirect chain through another chat -> MUST be capped at 6/hour!
      const tIndirect = nextTrig();
      initialTriggers.push({
        podIdx: 0,
        spec: {
          trigKey: tIndirect,
          name: "Indirect Chain",
          when: { kind: "event", topic: "helm.task.blocked", about: [] },
          say: `DIRECTIVE:CHAIN_OTHER_CHAT:0`,
          chatMode: "own",
        },
      });
      actions.push({ kind: "emit_internal_task", podIdx: 0, taskIdx: 0, status: "blocked" });
      actions.push({ kind: "wait", ms: 5 * 60_000 });
    }
  } else if (profile === 8) {
    // Profile 8: Multi-day sleep (S2) & Split-brain container (S5)!
    const tDaily = nextTrig();
    if (rng.chance(0.5)) {
      // S2: All computers asleep for 3 days -> wake either at 9:30 day 3 (1 turn + 1 missed line for 2 before) or 11:30 (1 missed line for 3)!
      initialTriggers.push({
        podIdx: 0,
        spec: {
          trigKey: tDaily,
          name: "Daily 9:00",
          when: { kind: "repeat", cron: "0 9 * * *", timezone: "UTC" },
          say: `SAY:${tDaily}`,
          chatMode: "own",
        },
      });
      for (let i = 0; i < podCount; i++) actions.push({ kind: "sleep_dark", podIdx: i });
      const wakeInTimeDay3 = rng.chance(0.5);
      // baseTime is 08:55 + 50s warmup + 5s sync ≈ 08:55:55.
      // Day 1 09:00 is ~4m ahead; Day 3 09:00 is 48h + 4m ahead.
      const sleepMs = wakeInTimeDay3 ? 48 * 3_600_000 + 35 * 60_000 : 48 * 3_600_000 + 155 * 60_000;
      actions.push({ kind: "wait", ms: sleepMs });
      actions.push({ kind: "wake", podIdx: 0, callWoke: false });
      actions.push({ kind: "wait", ms: 3 * 60_000 });
    } else {
      // S5: Laptop (0) & Server (1) lose internet (partitioned from Hub) while direct-syncing with each other;
      // Cloud Container (2) stays connected to Hub and runs it!
      initialTriggers.push({
        podIdx: 0,
        spec: {
          trigKey: tDaily,
          name: "Every 10m Split",
          when: { kind: "repeat", cron: "*/10 * * * *", timezone: "UTC" },
          say: `SAY:${tDaily}`,
          chatMode: "own",
        },
      });
      actions.push({ kind: "net_mode", podIdx: 0, mode: "partitioned" });
      actions.push({ kind: "net_mode", podIdx: 1, mode: "partitioned" });
      actions.push({ kind: "wait", ms: 6 * 60_000 });
      actions.push({ kind: "direct_sync", fromIdx: 0, toIdx: 1 });
      actions.push({ kind: "direct_sync", fromIdx: 1, toIdx: 0 });
      actions.push({ kind: "wait", ms: 6 * 60_000 });
      actions.push({ kind: "net_mode", podIdx: 0, mode: "normal" });
      actions.push({ kind: "net_mode", podIdx: 1, mode: "normal" });
      actions.push({ kind: "wait", ms: 2 * 60_000 });
    }
  } else if (profile !== 10) {
    // Profiles 0 & 9: Full Random Chaos!
    const tRep = nextTrig();
    const tOnce = nextTrig();
    const tEvt = nextTrig();
    const interval = rng.pick(["*/5 * * * *", "*/10 * * * *", "*/15 * * * *"]);
    initialTriggers.push({
      podIdx: 0,
      spec: {
        trigKey: tRep,
        name: "Chaos Repeat",
        when: { kind: "repeat", cron: interval, timezone: rng.pick(TIMEZONES) },
        say: `SAY:${tRep}`,
        chatMode: rng.chance(0.7) ? "own" : "shared",
        ...(rng.chance(0.2) ? { runOn: { podIdx: rng.int(0, podCount - 1), only: rng.chance(0.5) } } : {}),
      },
    });
    initialTriggers.push({
      podIdx: 0,
      spec: {
        trigKey: tOnce,
        name: "Chaos Once",
        when: { kind: "once", at: new Date(baseTimeMs + rng.int(4, 25) * 60_000).toISOString(), timezone: rng.pick(TIMEZONES) },
        say: `SAY:${tOnce}`,
        chatMode: rng.chance(0.5) ? "own" : "shared",
      },
    });
    initialTriggers.push({
      podIdx: 0,
      spec: {
        trigKey: tEvt,
        name: "Chaos Events",
        when: { kind: "event", topic: "alerts.*", about: ["alerts"] },
        say: `Check alert`,
        chatMode: "own",
      },
    });

    const trigKeys = [tRep, tOnce, tEvt];
    const numActions = rng.int(14, 28);
    for (let i = 0; i < numActions; i++) {
      const r = rng.next();
      const p = rng.int(0, podCount - 1);
      if (r < 0.14) {
        actions.push({
          kind: "send_owner",
          podIdx: p,
          target: rng.chance(0.5) ? "shared" : { trigKey: rng.pick(trigKeys) },
          msgTag: nextMsg(),
          delivery: rng.chance(0.6) ? "steer" : "followup",
          fromPhone: rng.chance(0.4),
        });
      } else if (r < 0.24 && hubMode === "hub") {
        const et = nextEvt();
        actions.push({
          kind: "emit_hub_event",
          event: { kind: "generic", evtTag: et, dedupeKey: `chaos-${seed}-${et}`, topic: "alerts.ping", webhookName: "alerts" },
        });
      } else if (r < 0.30) {
        actions.push({ kind: "run_now", podIdx: p, trigKey: rng.pick(trigKeys) });
      } else if (r < 0.38) {
        const tk = rng.pick(trigKeys);
        const editRoll = rng.next();
        if (editRoll < 0.35) actions.push({ kind: "edit_trigger", podIdx: p, trigKey: tk, patch: { enabled: rng.chance(0.5) } });
        else if (editRoll < 0.60) actions.push({ kind: "edit_trigger", podIdx: p, trigKey: tk, patch: { say: `SAY:${tk} v${i}` } });
        else if (editRoll < 0.80 && tk === tRep) actions.push({ kind: "edit_trigger", podIdx: p, trigKey: tk, patch: { when: { kind: "repeat", cron: rng.pick(["*/5 * * * *", "*/10 * * * *", "*/20 * * * *"]), timezone: rng.pick(TIMEZONES) } } });
        else actions.push({ kind: "delete_trigger", podIdx: p, trigKey: tk });
      } else if (r < 0.41) {
        actions.push({ kind: "set_pod_off", podIdx: p, targetPodIdx: rng.int(0, podCount - 1), off: rng.chance(0.5) });
      } else if (r < 0.48) {
        actions.push({ kind: "sleep_goodbye", podIdx: p, ...(rng.chance(0.4) ? { slamAfterMs: rng.int(30, 800) } : {}) });
      } else if (r < 0.56) {
        actions.push({ kind: "sleep_dark", podIdx: p });
      } else if (r < 0.66) {
        actions.push({ kind: "wake", podIdx: p, callWoke: rng.chance(0.7) });
      } else if (r < 0.72) {
        actions.push({ kind: "helmd_crash", podIdx: p, watcherWorks: rng.chance(0.5) });
      } else if (r < 0.78) {
        actions.push({ kind: "helmd_stop", podIdx: p, restarting: rng.chance(0.5) });
      } else if (r < 0.84) {
        actions.push({ kind: "helmd_start", podIdx: p });
      } else if (r < 0.90 && hubMode === "hub") {
        actions.push(rng.pick([{ kind: "hub_down" }, { kind: "hub_up" }, { kind: "hub_restart" }]));
      } else if (r < 0.96) {
        actions.push({ kind: "net_mode", podIdx: p, mode: rng.pick(["normal", "slow", "lossy", "partitioned"]) });
      } else {
        actions.push({ kind: "direct_sync", fromIdx: p, toIdx: (p + 1) % podCount });
      }

      const wRoll = rng.next();
      const waitMs =
        wRoll < 0.30
          ? rng.int(500, 15_000)
          : wRoll < 0.75
            ? rng.int(30_000, 5 * 60_000)
            : rng.int(6 * 60_000, 20 * 60_000);
      actions.push({ kind: "wait", ms: waitMs });
    }
    if (podCount >= 2 && rng.chance(0.15)) leaveAsleepAtEnd = rng.int(0, podCount - 1);
  } else if (profile === 10) {
    // Profile 10: New computer & missing/lost sign-in with schedules!
    // Computers with and without sign-in, unready startup probe, and sign-in lost mid-flight.
    const tSched = nextTrig();
    initialTriggers.push({
      podIdx: 0,
      spec: {
        trigKey: tSched,
        name: "Signed-In Schedule",
        when: { kind: "repeat", cron: "*/5 * * * *", timezone: "UTC" },
        say: `SAY:${tSched}`,
        chatMode: "own",
      },
    });
    const variant = rng.int(0, 2);
    if (variant === 0) {
      // Pod 0 is unready (or unsigned-in) despite being first in placement; pod 1 is signed in; pod 2 may be unsigned.
      if (rng.chance(0.5)) unreadyPods = [0];
      else unsignedPods = [0];
      if (rng.chance(0.5)) unsignedPods = [...new Set([...unsignedPods, 2])];
      actions.push({ kind: "wait", ms: 6 * 60_000 });
      if (unreadyPods.includes(0)) {
        // Pod 0 finishes probing and discovers it is not signed in (or is now signed in).
        actions.push({ kind: "set_login", podIdx: 0, signedIn: rng.chance(0.3) });
        actions.push({ kind: "set_harnesses_ready", podIdx: 0, ready: true });
      }
      actions.push({ kind: "wait", ms: 6 * 60_000 });
    } else if (variant === 1) {
      // Pod 0 thinks it is signed in but fails login as the turn begins -> hands off once to pod 1 (signed in).
      loginLostPods = [0];
      if (rng.chance(0.4)) unsignedPods = [2];
      actions.push({ kind: "wait", ms: 6 * 60_000 });
      // Optionally pod 1 also loses sign-in before the next due time while pod 2 is signed in!
      if (!unsignedPods.includes(2) && rng.chance(0.5)) {
        actions.push({ kind: "set_login", podIdx: 1, signedIn: true, loginLost: true });
      }
      actions.push({ kind: "wait", ms: 6 * 60_000 });
    } else {
      // Both pod 0 and pod 1 lose sign-in; pod 2 is unsigned -> moves once (0 -> 1), then fails cleanly without bouncing back!
      loginLostPods = [0, 1];
      unsignedPods = [2];
      actions.push({ kind: "wait", ms: 7 * 60_000 });
      // Later pod 2 signs in and handles the next due time cleanly.
      if (rng.chance(0.5)) {
        actions.push({ kind: "set_login", podIdx: 2, signedIn: true, loginLost: false });
        actions.push({ kind: "wait", ms: 6 * 60_000 });
      }
    }
  }

  return {
    seed,
    profile,
    baseTimeMs,
    hubMode,
    podCount,
    alwaysOnPods,
    offPods,
    noHubKeyPods,
    ...(unsignedPods.length ? { unsignedPods } : {}),
    ...(loginLostPods.length ? { loginLostPods } : {}),
    ...(unreadyPods.length ? { unreadyPods } : {}),
    placementOrder,
    ownerTimezone,
    lateMs,
    hubEventLimits,
    workProfile,
    initialTriggers,
    ...(leaveAsleepAtEnd !== undefined ? { leaveAsleepAtEnd } : {}),
    ...(leaveHubDownAtEnd !== undefined ? { leaveHubDownAtEnd } : {}),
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

  if (best.leaveAsleepAtEnd !== undefined) {
    const c = structuredClone(best);
    delete c.leaveAsleepAtEnd;
    await test(c);
  }
  if (best.leaveHubDownAtEnd !== undefined) {
    const c = structuredClone(best);
    delete c.leaveHubDownAtEnd;
    await test(c);
  }

  // Try removing initialTriggers one by one
  for (let i = best.initialTriggers.length - 1; i >= 0; i--) {
    const c = structuredClone(best);
    c.initialTriggers.splice(i, 1);
    await test(c);
  }

  // Delta-debugging removal of action chunks
  let chunk = Math.max(1, Math.floor(best.actions.length / 2));
  while (chunk >= 1) {
    let i = 0;
    while (i < best.actions.length) {
      const cand = structuredClone(best);
      cand.actions.splice(i, chunk);
      if (!(await test(cand))) i += chunk;
    }
    chunk = Math.floor(chunk / 2);
  }

  // Shorten wait durations
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < best.actions.length; i++) {
      const a = best.actions[i]!;
      if (a.kind === "wait" && a.ms > 1000) {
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
      console.log(`Seed ${singleSeed} (profile ${sc.profile}): PASS`);
    } else {
      console.log(`Seed ${singleSeed} (profile ${sc.profile}): FAIL [${res.invariant}] ${res.detail}`);
      if (doShrink) {
        console.log("Shrinking...");
        const shrunk = await shrinkScenario(sc, res.invariant);
        console.log(`Shrunk to ${shrunk.scenario.actions.length} actions (initialTriggers=${shrunk.scenario.initialTriggers.length}):`);
        console.log(JSON.stringify(shrunk.scenario, null, 2));
        console.log(`Failure: [${shrunk.failure.invariant}] ${shrunk.failure.detail}`);
        if (verbose) console.log("Trace:\n" + shrunk.failure.trace.join("\n"));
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
        console.log(`[FAIL] seed=${s} (p${sc.profile}) invariant=${res.invariant}: ${res.detail}`);
      }
    }
    if ((s - startSeed + 1) % 25 === 0) {
      console.log(`Progress: ${s - startSeed + 1}/${count} (${passed} pass, ${failed} fail) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    }
  }

  console.log(`\nSummary: ${count} seeds (${passed} pass, ${failed} fail) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  for (const [inv, info] of byInvariant) {
    console.log(`  ${inv}: ${info.seeds.length} seeds (e.g. ${info.seeds.slice(0, 10).join(", ")})`);
    console.log(`    sample: ${info.firstDetail}`);
  }
}
