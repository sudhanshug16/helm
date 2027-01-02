import type { Database } from "bun:sqlite";
import {
  checkpointAfter, holdKey, isTerminalRunStatus, mergeCheckpoint, NOBODY, outranks, POD_SILENT_MS, RUN_HUB_LEFT_PREFIX, sameHold,
  type AgentRunStatus, type OpLogEntry, type PodId, type PodWord, type RunBeatLate, type RunBeatRequest, type RunBeatResponse, type RunCheckpoint,
  type RunClaimRequest, type RunClaimResponse, type RunHolder, type RunId, type RunStep, type SecretAnswer,
} from "@helm/protocol";
import type { HubStore } from "./db";

const SWEEP_MS = 60_000;
/** Per user: 15 computers that beat every 2 s need 75 in this time; the rest is for tools that start in quick succession. */
const WINDOW_MS = 10_000;
export const MAX_BEATS_PER_WINDOW = 400;
/** Runs nobody works on, and pods nobody hears, are forgotten after this: a laptop may stay closed over a long weekend. */
const KEEPS_MS = 7 * 24 * 3_600_000;
/** How often the database hears that a pod is still there. */
const SEEN_MS = 3_600_000;
/** What is kept for one user at most. Ended runs go first, then the ones nobody worked on for longest. */
export const MAX_RUNS = 2_000;
export const MAX_PODS = 50;
export const MAX_CHECKPOINT_CHARS = 32_000_000;
/** For what pods said of themselves (files, forms), and for answers to forms. */
export const MAX_WORD_CHARS = 2_000_000;

interface KeptPod extends Omit<PodWord, "silentMs"> {
  sentAt: number;
  at: number;
  /** Size of `unsent` and `asks` as JSON. */
  chars: number;
}

interface KeptWork {
  /** Who works on it, by its own word or the op log. */
  holder: RunHolder;
  /** Who was given it and did not begin yet. */
  claim?: RunClaimRequest;
  checkpoint?: RunCheckpoint;
  /** How it ended. Kept, so that nobody who missed the end claims the run and does it again. */
  ended?: AgentRunStatus;
}

interface KeptRun extends KeptWork {
  /** Size of `checkpoint` as JSON, roughly. */
  chars: number;
  at: number;
}

const holdOf = ({ runId, epoch, podId }: RunHolder): RunHolder => ({ runId, epoch, podId });
const sizeOf = (steps: readonly RunStep[]): number => JSON.stringify(steps).length;

/** What the Hub still knows of a computer that said goodbye. */
type Goodbye = Pick<KeptPod, "name" | "sentAt" | "unsent">;
interface KnownPod {
  /** It stops without the Hub (rule 3). */
  yields: boolean;
  /** By the time of day, as all times in the database. */
  seenAt: number;
  goodbye?: Goodbye;
}

/**
 * The part of `RunKeeper` that outlives a restart of the Hub, for one user: which computers there are, and the turns. A
 * computer that sleeps tells nothing again, so what it did and that it left may be known nowhere else.
 */
export class RunMemory {
  private readonly pods = new Map<string, KnownPod>();

  constructor(private readonly db: Database, private readonly userId: string, private readonly time: () => number) {
    const rows = db.query("SELECT * FROM hub_run_pods WHERE user_id = ?").all(userId) as { pod_id: string; yields: number; seen_at: number; goodbye_json: string | null }[];
    for (const r of rows) this.pods.set(r.pod_id, { yields: !!r.yields, seenAt: r.seen_at, ...(r.goodbye_json && { goodbye: JSON.parse(r.goodbye_json) as Goodbye }) });
  }

  private ago(at: number): number {
    return Math.max(0, this.time() - at);
  }

  yields(podId: string): boolean {
    return !!this.pods.get(podId)?.yields;
  }

  /** Some other computer was here lately. */
  others(podId: string): boolean {
    return [...this.pods].some(([id, { seenAt }]) => id !== podId && this.ago(seenAt) < KEEPS_MS);
  }

  /** Those that left, and how long ago. */
  goodbyes(): (Goodbye & { podId: PodId; ago: number })[] {
    return [...this.pods].flatMap(([podId, { goodbye, seenAt }]) => (goodbye && this.ago(seenAt) < KEEPS_MS ? [{ ...goodbye, podId: podId as PodId, ago: this.ago(seenAt) }] : []));
  }

  heard(podId: string, yields: boolean, goodbye?: Goodbye): void {
    const before = this.pods.get(podId);
    if (before?.yields === yields && !before.goodbye && !goodbye && this.ago(before.seenAt) < SEEN_MS) return;
    this.setPod(podId, { yields, seenAt: this.time(), ...(goodbye && { goodbye }) });
  }

  /** It works on without this Hub. */
  left(podId: string): void {
    const pod = this.pods.get(podId);
    if (pod?.yields) this.setPod(podId, { ...pod, yields: false });
  }

  private setPod(podId: string, pod: KnownPod): void {
    this.db.query("INSERT OR REPLACE INTO hub_run_pods (user_id, pod_id, yields, seen_at, goodbye_json) VALUES (?, ?, ?, ?, ?)")
      .run(this.userId, podId, pod.yields ? 1 : 0, pod.seenAt, pod.goodbye ? JSON.stringify(pod.goodbye) : null);
    this.pods.delete(podId);
    this.pods.set(podId, pod);
  }

  dropPod(podId: string): void {
    if (!this.pods.delete(podId)) return;
    this.db.query("DELETE FROM hub_run_pods WHERE user_id = ? AND pod_id = ?").run(this.userId, podId);
  }

  /** Drop pods older than `KEEPS_MS` or beyond `MAX_PODS` (keeping the newest) from memory and `hub_run_pods`. */
  prunePods(): void {
    let kept = 0;
    for (const [id, { seenAt }] of [...this.pods].reverse().sort(([, a], [, b]) => b.seenAt - a.seenAt)) {
      if (this.ago(seenAt) >= KEEPS_MS || ++kept > MAX_PODS) this.dropPod(id);
    }
  }

  /** Every turn, and how long ago something about it changed. */
  runs(): (KeptWork & { ago: number })[] {
    const steps = new Map<string, RunStep[]>();
    for (const r of this.db.query("SELECT run_id, step_json FROM hub_run_steps WHERE user_id = ? ORDER BY n").all(this.userId) as { run_id: string; step_json: string }[]) {
      const list = steps.get(r.run_id) ?? [];
      list.push(JSON.parse(r.step_json) as RunStep);
      steps.set(r.run_id, list);
    }
    return (this.db.query("SELECT run_id, run_json, changed_at FROM hub_runs WHERE user_id = ?").all(this.userId) as { run_id: string; run_json: string; changed_at: number }[]).map((r) => {
      const run = JSON.parse(r.run_json) as KeptWork;
      return { ...run, ...(run.checkpoint && { checkpoint: { ...run.checkpoint, steps: steps.get(r.run_id) ?? [] } }), ago: this.ago(r.changed_at) };
    });
  }

  /** `news`: what changed in the checkpoint. */
  saveRun({ holder, claim, checkpoint, ended }: KeptWork, news?: RunCheckpoint): void {
    const { runId } = holder;
    const work: KeptWork = { holder, claim, ended, checkpoint: checkpoint && { ...checkpoint, steps: [] } };
    this.db.query("INSERT INTO hub_runs (user_id, run_id, run_json, changed_at) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET run_json = excluded.run_json, changed_at = excluded.changed_at")
      .run(this.userId, runId, JSON.stringify(work), this.time());
    if (!checkpoint || (news && !news.after)) this.db.query("DELETE FROM hub_run_steps WHERE user_id = ? AND run_id = ?").run(this.userId, runId);
    const save = this.db.query("INSERT INTO hub_run_steps (user_id, run_id, step_id, step_json) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET step_json = excluded.step_json");
    for (const step of news?.steps ?? []) save.run(this.userId, runId, step.id, JSON.stringify(step));
  }

  dropRun(runId: string): void {
    this.db.query("DELETE FROM hub_runs WHERE user_id = ? AND run_id = ?").run(this.userId, runId);
  }
}

/** Decides for one user which computer works on which turn, by the rules in `run-continuity.ts` of @helm/protocol. */
export class RunKeeper {
  private readonly pods = new Map<string, KeptPod>();
  private readonly runs = new Map<string, KeptRun>();
  private readonly answers = new Map<string, SecretAnswer>();

  constructor(private readonly deps: {
    memory: RunMemory;
    now: () => number;
    /** When the Hub began to listen. */
    since: number;
    silentMs: number;
  }) {
    for (const { ago, ...goodbye } of deps.memory.goodbyes()) {
      this.pods.set(goodbye.podId, { ...goodbye, leaving: true, at: Math.min(this.deps.since - 1, this.now - ago), chars: JSON.stringify(goodbye.unsent ?? []).length });
    }
    for (const { ago, ...run } of deps.memory.runs()) this.runs.set(run.holder.runId, { ...run, chars: sizeOf(run.checkpoint?.steps ?? []), at: this.now - ago });
  }

  private get now(): number {
    return this.deps.now();
  }

  private get listeningMs(): number {
    return Math.max(0, this.now - this.deps.since);
  }

  beat(req: RunBeatRequest): Omit<RunBeatResponse, "opsCursor"> | RunBeatLate {
    const { podId, working, have } = req;
    const before = this.pods.get(podId);
    if (before && req.sentAt <= before.sentAt) return { late: before.sentAt };
    const { unsent = [], asks = [] } = req;
    const name = req.podName ?? before?.name;
    this.pods.set(podId, { podId, name, sentAt: req.sentAt, at: this.now, leaving: !!req.leaving, unsent, asks, chars: JSON.stringify([unsent, asks]).length });
    this.deps.memory.heard(podId, req.yields, req.leaving && { name, sentAt: req.sentAt, unsent });
    for (const { status, ...hold } of req.ended) this.learn({ ...hold, podId }, status);
    for (const w of working) this.hold({ ...w, podId });
    for (const c of req.checkpoints) if (c.podId === podId) this.record(c);
    for (const [runId, { claim }] of this.runs) {
      if (claim?.podId === podId && claim.sentAt < req.sentAt && !req.claims.includes(runId as RunId)) this.giveBack(runId);
    }
    for (const answer of req.answers ?? []) if (this.asked(answer)) this.answers.set(answer.requestId, answer);

    const lost: RunBeatResponse["lost"] = [];
    const got: Record<string, number> = {};
    for (const w of working) {
      const mine = { ...w, podId };
      const run = this.runs.get(w.runId)!;
      const top = run.claim ?? run.holder;
      if (outranks(top, mine)) lost.push({ ...holdOf(top), decided: !run.claim });
      if (run.checkpoint && sameHold(run.checkpoint, mine)) got[holdKey(mine)] = run.checkpoint.rev;
    }
    const checkpoints = !have ? [] : [...this.runs.values()].flatMap(({ checkpoint: c, holder }) => {
      if (!c || c.podId === podId || !sameHold(c, holder)) return []; // one from before the run moved helps nobody
      const rev = have[holdKey(c)];
      return c.rev > (rev ?? -1) ? [checkpointAfter(c, rev)] : [];
    });
    const answers = this.answersFor(req);
    this.prune();
    return { pods: this.words(), listeningMs: this.listeningMs, others: this.deps.memory.others(podId), lost, checkpoints, got, ...(answers.length && { answers }) };
  }

  claim(req: RunClaimRequest): RunClaimResponse {
    const { sentAt: _, from, ...asked } = req;
    const { memory, silentMs } = this.deps;
    const run = this.runs.get(asked.runId);
    const top = run && holdOf(run.claim ?? run.holder);
    const owner = { runId: asked.runId, ...from };
    const no = (holder = top ?? owner, keeps = false): RunClaimResponse => ({ ok: false, holder, ...(keeps && { keeps: true }) });
    // `from` is who has it, or somebody later whom this Hub has not heard of yet.
    if (top && !sameHold(top, asked) && !sameHold(top, from) && top.epoch >= from.epoch) return no();
    if (!outranks(asked, from) || (run?.ended && (run.ended === "cancelled" || !outranks(owner, run.holder)))) return no();
    if (from.podId !== asked.podId) {
      // `NOBODY` works on nothing without the Hub.
      if (from.podId !== NOBODY && !memory.yields(from.podId)) return no(owner, true);
      const word = this.pods.get(from.podId);
      // What the database says of a goodbye is only as new as the last write that a crash left in it.
      const left = !!word?.leaving && word.at >= this.deps.since;
      if (!left && (this.listeningMs < silentMs || (word && this.now - word.at < silentMs))) return no(owner);
    }
    if (top && sameHold(top, asked) && !run.claim) return { ok: true, holder: top };
    const given = run ?? this.hold(owner);
    given.claim = req;
    memory.saveRun(given);
    return { ok: true, holder: asked };
  }

  /** What an op says about a run: who had it when the op was written, and maybe that it ended. */
  learnOp(by: RunHolder, status?: AgentRunStatus): void {
    // From now on the log says so, also after a restart.
    if (this.learn(by, status)) this.deps.memory.dropRun(by.runId);
  }

  /** That pod works on without this Hub (rule 3). If it is back already, its next beat says so. */
  hasLeft(podId: PodId): void {
    this.deps.memory.left(podId);
  }

  /** True when the run is over by what `by` says. */
  private learn(by: RunHolder, status?: AgentRunStatus): boolean {
    const ended = status && isTerminalRunStatus(status) ? status : undefined;
    if (!ended && by.epoch === 1) return false; // where every run starts
    const run = this.hold(by);
    // A run that went on elsewhere is not over because its old holder says so, but a cancellation always counts.
    if (!ended || (ended !== "cancelled" && outranks(run.holder, by))) return false;
    if (run.ended === ended) return true;
    Object.assign(run, { ended, checkpoint: undefined, chars: 0 });
    this.deps.memory.saveRun(run);
    return true;
  }

  private record(c: RunCheckpoint): void {
    const run = this.hold(holdOf(c));
    if (run.ended || !sameHold(run.holder, c)) return;
    const merged = mergeCheckpoint(run.checkpoint, c);
    if (!merged) return;
    const replaced = c.after ? new Set(c.steps.map((step) => step.id)) : undefined;
    run.chars = sizeOf(c.steps) + (replaced ? run.chars - sizeOf(run.checkpoint!.steps.filter((step) => replaced.has(step.id))) : 0);
    run.checkpoint = merged;
    this.deps.memory.saveRun(run, c);
  }

  /** The claimer does not use its claim. */
  private giveBack(runId: string): void {
    const run = this.runs.get(runId)!;
    run.claim = undefined;
    this.deps.memory.saveRun(run);
  }

  /** The run with whoever works on it now that `by` says it does. */
  private hold(by: RunHolder): KeptRun {
    const known = this.runs.get(by.runId);
    const run: KeptRun = known ?? { holder: by, chars: 0, at: this.now };
    const moved = known ? outranks(by, known.holder) : by.epoch > 1;
    if (!known) this.runs.set(by.runId, run);
    else if (moved) {
      run.holder = by;
      if (run.ended !== "cancelled") run.ended = undefined;
      if (run.claim && !outranks(run.claim, by)) run.claim = undefined;
    }
    if (moved) this.deps.memory.saveRun(run);
    if (sameHold(run.holder, by)) run.at = this.now;
    return run;
  }

  private words(): PodWord[] {
    return [...this.pods.values()].map(({ at, chars: _c, sentAt: _s, name, ...word }) => ({ ...word, ...(name && { name }), silentMs: Math.max(0, this.now - at) }));
  }

  private asked(answer: SecretAnswer): boolean {
    return !!this.pods.get(answer.podId)?.asks?.some(({ request }) => request.id === answer.requestId);
  }

  /** What the sender of a beat is told to its forms. Answers to forms that it no longer names have arrived. */
  private answersFor({ podId }: RunBeatRequest): SecretAnswer[] {
    return [...this.answers.values()].filter((answer) => {
      if (answer.podId !== podId) return false;
      if (this.asked(answer)) return true;
      this.answers.delete(answer.requestId);
      return false;
    });
  }

  get empty(): boolean {
    return !this.runs.size && !this.pods.size;
  }

  /** Drop runs nobody worked on, and pods nobody heard from, for `KEEPS_MS`, and what is over the limits. */
  prune(): void {
    const before = this.now - KEEPS_MS;
    let runs = 0;
    let chars = 0;
    for (const [id, r] of [...this.runs].sort(([, a], [, b]) => Number(!!a.ended) - Number(!!b.ended) || b.at - a.at)) {
      if (r.at < before || ++runs > MAX_RUNS) {
        this.runs.delete(id);
        this.deps.memory.dropRun(id);
      } else if ((chars += r.chars) > MAX_CHECKPOINT_CHARS && r.checkpoint) {
        r.checkpoint = undefined;
        r.chars = 0;
        this.deps.memory.saveRun(r);
      }
    }
    let pods = 0;
    let said = 0;
    for (const [id, p] of [...this.pods].sort(([, a], [, b]) => b.at - a.at)) {
      if (p.at < before || ++pods > MAX_PODS) {
        this.pods.delete(id);
        this.deps.memory.dropPod(id);
      } else if ((said += p.chars) > MAX_WORD_CHARS) Object.assign(p, { unsent: [], asks: [], chars: 0 });
    }
    this.deps.memory.prunePods();
    let answered = 0;
    for (const [id, answer] of [...this.answers].reverse()) if (!this.asked(answer) || (answered += answer.sealed.length) > MAX_WORD_CHARS) this.answers.delete(id);
  }
}

/** One `RunKeeper` for each user. */
export class RunKeepers {
  private readonly users = new Map<string, RunKeeper>();
  private readonly beats = new Map<string, number>();
  private readonly since: number;
  private windowStart = 0;
  private sweptAt = 0;

  constructor(
    private readonly store: HubStore,
    /** Only grows. If it followed a clock that is set forward, every computer would look silent at once. */
    private readonly now: () => number = () => performance.now(),
    private readonly silentMs = POD_SILENT_MS,
    /** The time of day. */
    private readonly time: () => number = Date.now,
  ) {
    this.since = now();
    // Also of users who never come back. Not later: what a clock that was set says is old may be in use.
    store.raw.query("DELETE FROM hub_runs WHERE changed_at < ?").run(time() - KEEPS_MS);
    store.raw.query("DELETE FROM hub_run_pods WHERE seen_at < ?").run(time() - KEEPS_MS);
  }

  /** False when this user asks too often. */
  admit(userId: string): boolean {
    if (this.now() - this.windowStart >= WINDOW_MS) {
      this.beats.clear();
      this.windowStart = this.now();
    }
    const count = (this.beats.get(userId) ?? 0) + 1;
    this.beats.set(userId, count);
    return count <= MAX_BEATS_PER_WINDOW;
  }

  beat(userId: string, req: RunBeatRequest): RunBeatResponse | RunBeatLate {
    const answer = this.use(userId, (keeper) => keeper.beat(req));
    return "late" in answer ? answer : { ...answer, opsCursor: this.store.syncCloud.getOpLogCursor(userId).cursor };
  }

  claim(userId: string, req: RunClaimRequest): RunClaimResponse {
    return this.use(userId, (keeper) => keeper.claim(req));
  }

  /** Ops tell which runs ended or moved, and who left the Hub. */
  learnFromOps(userId: string, ops: readonly OpLogEntry[]): void {
    const left = (op: OpLogEntry) =>
      op.kind !== "delete"
      && op.payload.table === "settings"
      && op.entityId === `setting:${RUN_HUB_LEFT_PREFIX}${op.podId}`;
    const news = ops.filter((op) => op.payload.table === "agent_runs" || left(op));
    if (!news.length) return;
    this.use(userId, (keeper) => {
      for (const op of news) {
        const { epoch, pod_id, status } = (op.payload.fields ?? {}) as { epoch?: number; pod_id?: PodId; status?: AgentRunStatus };
        if (left(op)) keeper.hasLeft(op.podId);
        else keeper.learnOp({ runId: op.entityId as RunId, epoch: epoch ?? 1, podId: pod_id ?? op.podId }, status);
      }
    });
  }

  /** What `fn` learns is in the database before anybody is told. */
  private use<T>(userId: string, fn: (keeper: RunKeeper) => T): T {
    return this.store.raw.transaction(() => this.with(userId, fn))();
  }

  private with<T>(userId: string, fn: (keeper: RunKeeper) => T): T {
    this.sweep();
    let keeper = this.users.get(userId);
    if (!keeper) {
      keeper = new RunKeeper({ memory: new RunMemory(this.store.raw, userId, this.time), now: this.now, since: this.since, silentMs: this.silentMs });
      this.users.set(userId, keeper);
    }
    const out = fn(keeper);
    keeper.prune();
    return out;
  }

  /** Users who went away take no room here. */
  private sweep(): void {
    if (this.now() - this.sweptAt < SWEEP_MS) return;
    this.sweptAt = this.now();
    for (const [userId, keeper] of this.users) {
      keeper.prune();
      if (keeper.empty || !this.store.getUser(userId)) this.users.delete(userId);
    }
  }
}
