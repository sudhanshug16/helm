import type { Database } from "bun:sqlite";
import {
  checkpointAfter, holdKey, isTerminalRunStatus, mergeCheckpoint, outranks, POD_SILENT_MS, RUN_HUB_LEFT_PREFIX, RunClaimRequest, sameHold,
  type AgentRunStatus, type OpLogEntry, type PodId, type PodWord, type RunBeatLate, type RunBeatRequest, type RunBeatResponse, type RunCheckpoint,
  type RunClaimResponse, type RunHolder, type RunId, type RunStep, type SecretAnswer,
} from "@helm/protocol";
import type { HubStore } from "./db";

const SWEEP_MS = 60_000;
/** Per user: 15 computers that beat every 2 s need 75 in this time; the rest is for tools that start in quick succession. */
const WINDOW_MS = 10_000;
export const MAX_BEATS_PER_WINDOW = 400;
/** Runs nobody works on, and pods nobody hears, are forgotten after this. */
const KEEPS_MS = 24 * 3_600_000;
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

interface KeptRun {
  /** Who works on it, by its own word or the op log. */
  holder: RunHolder;
  /** Who was given it and did not begin yet. */
  claim?: RunClaimRequest;
  checkpoint?: RunCheckpoint;
  /** Size of `checkpoint` as JSON, roughly. */
  chars: number;
  /** How it ended. Kept, so that nobody who missed the end claims the run and does it again. */
  ended?: AgentRunStatus;
  at: number;
}

const holdOf = ({ runId, epoch, podId }: RunHolder): RunHolder => ({ runId, epoch, podId });
const sizeOf = (steps: readonly RunStep[]): number => JSON.stringify(steps).length;

/** What of one user outlives a restart of the Hub: who stops without it (rule 3), and claims that are not in the op log yet (rule 4). */
export class RunMemory {
  private readonly yielding: Set<string>;

  constructor(private readonly db: Database, private readonly userId: string) {
    this.yielding = new Set((db.query("SELECT pod_id FROM hub_run_pods WHERE user_id = ?").all(userId) as { pod_id: string }[]).map((r) => r.pod_id));
  }

  yields(podId: string): boolean {
    return this.yielding.has(podId);
  }

  setYields(podId: string, yields: boolean): void {
    if (yields === this.yielding.has(podId)) return;
    if (yields) {
      this.db.query("INSERT INTO hub_run_pods (user_id, pod_id) VALUES (?, ?)").run(this.userId, podId);
      this.yielding.add(podId);
    } else {
      this.db.query("DELETE FROM hub_run_pods WHERE user_id = ? AND pod_id = ?").run(this.userId, podId);
      this.yielding.delete(podId);
    }
  }

  claims(): RunClaimRequest[] {
    return (this.db.query("SELECT claim_json FROM hub_run_claims WHERE user_id = ?").all(this.userId) as { claim_json: string }[]).map((r) => RunClaimRequest.parse(JSON.parse(r.claim_json)));
  }

  keep(claim: RunClaimRequest): void {
    this.db.query("INSERT OR REPLACE INTO hub_run_claims (user_id, run_id, claim_json) VALUES (?, ?, ?)").run(this.userId, claim.runId, JSON.stringify(claim));
  }

  drop(runId: string): void {
    this.db.query("DELETE FROM hub_run_claims WHERE user_id = ? AND run_id = ?").run(this.userId, runId);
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
    for (const claim of deps.memory.claims()) this.hold({ runId: claim.runId, ...claim.from }).claim = claim;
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
    this.pods.set(podId, {
      podId, name: req.podName ?? before?.name, sentAt: req.sentAt, at: this.now, leaving: !!req.leaving, unsent, asks,
      chars: JSON.stringify([unsent, asks]).length,
    });
    this.deps.memory.setYields(podId, req.yields);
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
    return { pods: this.words(), listeningMs: this.listeningMs, others: this.listeningMs < this.deps.silentMs || this.pods.size > 1, lost, checkpoints, got, ...(answers.length && { answers }) };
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
      if (!memory.yields(from.podId)) return no(owner, true);
      const word = this.pods.get(from.podId);
      if (!word?.leaving && (this.listeningMs < silentMs || (word && this.now - word.at < silentMs))) return no(owner);
    }
    if (top && sameHold(top, asked) && !run.claim) return { ok: true, holder: top };
    (run ?? this.hold(owner)).claim = req;
    memory.keep(req);
    return { ok: true, holder: asked };
  }

  /** What an op says about a run: who had it when the op was written, and maybe that it ended. */
  learnOp(by: RunHolder, status?: AgentRunStatus): void {
    this.learn(by, status);
    const run = this.runs.get(by.runId);
    // From now on the log says who has it, also after a restart.
    if (by.epoch > 1 && run && !run.claim && sameHold(run.holder, by)) this.deps.memory.drop(by.runId);
  }

  /** That pod works on without this Hub (rule 3). If it is back already, its next beat says so. */
  hasLeft(podId: PodId): void {
    this.deps.memory.setYields(podId, false);
  }

  private learn(by: RunHolder, status?: AgentRunStatus): void {
    const ended = status && isTerminalRunStatus(status) ? status : undefined;
    if (!ended && by.epoch === 1) return; // where every run starts
    const run = this.hold(by);
    // A run that went on elsewhere is not over because its old holder says so, but a cancellation always counts.
    if (!ended || (ended !== "cancelled" && outranks(run.holder, by))) return;
    run.ended = ended;
    run.checkpoint = undefined;
    run.chars = 0;
  }

  private record(c: RunCheckpoint): void {
    const run = this.hold(holdOf(c));
    if (run.ended || !sameHold(run.holder, c)) return;
    const merged = mergeCheckpoint(run.checkpoint, c);
    if (!merged) return;
    const replaced = c.after ? new Set(c.steps.map((step) => step.id)) : undefined;
    run.chars = sizeOf(c.steps) + (replaced ? run.chars - sizeOf(run.checkpoint!.steps.filter((step) => replaced.has(step.id))) : 0);
    run.checkpoint = merged;
  }

  /** The claimer does not use its claim. */
  private giveBack(runId: string): void {
    this.runs.get(runId)!.claim = undefined;
    this.deps.memory.drop(runId);
  }

  /** The run with whoever works on it now that `by` says it does. */
  private hold(by: RunHolder): KeptRun {
    let run = this.runs.get(by.runId);
    if (!run) this.runs.set(by.runId, run = { holder: by, chars: 0, at: this.now });
    else if (outranks(by, run.holder)) {
      run.holder = by;
      if (run.ended !== "cancelled") run.ended = undefined;
    }
    if (run.claim && !outranks(run.claim, run.holder)) run.claim = undefined;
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

  /** Drop runs nobody worked on, and pods nobody heard from, for a day, and what is over the limits. */
  prune(): void {
    const before = this.now - KEEPS_MS;
    let runs = 0;
    let chars = 0;
    for (const [id, r] of [...this.runs].sort(([, a], [, b]) => Number(!!a.ended) - Number(!!b.ended) || b.at - a.at)) {
      if (r.at < before || ++runs > MAX_RUNS) {
        this.runs.delete(id);
        if (r.claim || r.holder.epoch > 1) this.deps.memory.drop(id);
      } else if ((chars += r.chars) > MAX_CHECKPOINT_CHARS) {
        r.checkpoint = undefined;
        r.chars = 0;
      }
    }
    let pods = 0;
    let said = 0;
    for (const [id, p] of [...this.pods].sort(([, a], [, b]) => b.at - a.at)) {
      if (p.at < before || ++pods > MAX_PODS) this.pods.delete(id);
      else if ((said += p.chars) > MAX_WORD_CHARS) Object.assign(p, { unsent: [], asks: [], chars: 0 });
    }
    let answered = 0;
    for (const [id, answer] of [...this.answers].reverse()) if (!this.asked(answer) || (answered += answer.sealed.length) > MAX_WORD_CHARS) this.answers.delete(id);
  }
}

/** One `RunKeeper` for each user. What is not in `RunMemory` the next beats tell again after a restart. */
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
  ) {
    this.since = now();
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
    const left = (op: OpLogEntry) => op.payload.table === "settings" && (op.payload.fields as { key?: unknown } | undefined)?.key === RUN_HUB_LEFT_PREFIX + op.podId;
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

  private use<T>(userId: string, fn: (keeper: RunKeeper) => T): T {
    this.sweep();
    let keeper = this.users.get(userId);
    if (!keeper) {
      keeper = new RunKeeper({ memory: new RunMemory(this.store.raw, userId), now: this.now, since: this.since, silentMs: this.silentMs });
      this.users.set(userId, keeper);
    }
    const out = fn(keeper);
    keeper.prune();
    return out;
  }

  /** Users who went away keep nothing here. */
  private sweep(): void {
    if (this.now() - this.sweptAt < SWEEP_MS) return;
    this.sweptAt = this.now();
    for (const [userId, keeper] of this.users) {
      keeper.prune();
      const user = this.store.getUser(userId);
      if (keeper.empty || !user || user.disabled) this.users.delete(userId);
    }
  }
}
