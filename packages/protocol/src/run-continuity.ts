import { z } from "zod";
import { AgentRunStatus, isTerminalRunStatus } from "./agents";
import { ToolCall } from "./common";
import { MessageId, PodId, RunId, ThreadId } from "./ids";
import { SecretRequest } from "./secret-requests";

/**
 * A turn that outlives its computer.
 *
 * `agent_runs.pod_id` names the pod that works on a run, `agent_runs.epoch` counts how often the run changed hands or
 * started again. While a pod works it beats to its *witnesses* (the Hub and every pod it reaches directly): what it did,
 * which runs it has, and who its witnesses are. Witnesses remember that in memory only; what must last is in the op log.
 *
 * The rules:
 * 1. At most one pod works on a run. The higher epoch wins everywhere; at the same epoch the higher pod id does.
 * 2. An owner works only while a witness answers. After OWNER_STOPS_MS without an answer, and whenever its computer slept
 *    or helmd was restarted, it stops its processes where they are until a witness has answered and the newest ops are
 *    here. That is well before rule 3 lets anybody else go on. The owner of Helm may say "go on here" instead.
 * 3. A pod takes a run only when the run's owner is gone: its newest word was that it leaves (it has stopped everything
 *    by then), or it was silent for POD_SILENT_MS at every witness it had named, each asked just now. Who reaches
 *    nobody else may be the one that is cut off, so silence proves nothing to it: two computers without a Hub hand over
 *    only when one says that it leaves.
 * 4. Only a witness that the owner had named to all its others counts for rule 2. What it named before the run began, by
 *    the run's first op, counts neither here nor in rule 3: an old list holds nobody up, and nobody takes a run by it.
 *    Only when somebody else sent the run to it do all its words count: it may have been gone by then. Until it says in
 *    the log that the run came: it does so as soon as rule 2 makes the run wait and somebody answers.
 *    So whoever lets the owner go on is always asked in rule 3, however the network falls apart. The Hub is always named
 *    while it is set up.
 * 5. A claim asks every witness that answers, in one order for everybody (the Hub first), and needs a yes from all. A
 *    witness says no when it has heard the owner since, when the run ended, or when somebody else has it or claims it.
 *    So of two claimers one wins, and the other one names the claim no longer in its next beat, which frees it.
 *    Who cannot ask the Hub leaves the run to the others when one of them can.
 * 6. A claim is not a move: until the claimer works, the old owner is told to wait, not that it lost the run. A claimer
 *    that vanishes before that is gone like any other (rule 3), and the next one claims above it.
 * 7. Every process that was stopped is continued or killed: it stays stopped only while one of its runs waits for rule 2.
 *
 * What is left, for nobody could know better without asking a computer that does not answer:
 * - A pod that said it leaves wakes up in a part of the network that hears nothing of the part where its run went on.
 *   Both work until they meet, then rule 1 picks one.
 * - A run ends on a pod that is cut off, before rule 2 stops it. If that pod stays away, its last steps are done again
 *   elsewhere, and the chat has two endings.
 * - A run was sent to an owner, and the part of the network that takes it, for the owner is silent at everybody it had
 *   named there before, hears nothing of the part where the owner has it. Both work until they meet.
 * - In the same way, steps that an owner still does after it was cut off, before rule 2 stops it, are in no checkpoint:
 *   whoever goes on may do them again. `goOnNote` tells the agent so.
 */

/** How often a pod beats while it has work, and while it has none. */
export const RUN_BEAT_MS = 2_000;
export const IDLE_BEAT_MS = 10_000;
/** Silence after which a pod counts as gone. The limits below are fractions of it, so that they always fit each other. */
export const POD_SILENT_MS = 45_000;
/** Without an answer for this long, an owner stops: the rest is time to do so, and for a beat that was under way. */
export const OWNER_STOPS_MS = (POD_SILENT_MS * 2) / 3;
/** Longest pause between two tries to reach a witness, and longest wait for its answer: a few fit in before OWNER_STOPS_MS. */
export const BEAT_RETRY_MS = POD_SILENT_MS / 9;
/** A timer that comes this late means that the computer slept (or the process was stopped). */
export const SLEEP_GAP_MS = 10_000;
/** A run that was started this often without finishing is broken: it fails instead of going on again. */
export const MAX_RUN_EPOCH = 5;
/** Per text and per tool value kept in a checkpoint, and for a whole checkpoint. */
export const CHECKPOINT_VALUE_CHARS = 8_000;
export const CHECKPOINT_MAX_CHARS = 1_000_000;
/** The largest beat a witness reads. Checkpoints that do not fit wait for the next beat. */
export const RUN_BEAT_MAX_BYTES = 8 * 1024 * 1024;
/** Runs nobody works on, and pods nobody hears, are forgotten after this. */
export const WITNESS_KEEPS_MS = 24 * 3_600_000;
/** What a witness keeps at most. Ended runs go first, then the ones nobody worked on for longest. */
export const WITNESS_MAX_RUNS = 2_000;
export const WITNESS_MAX_PODS = 200;
export const WITNESS_MAX_CHARS = 32_000_000;

/** `rev`: the checkpoint's `rev` when the step last changed. */
const stepBase = { id: z.string(), messageId: MessageId, rev: z.number().int().nonnegative() };
/** One thing a run did, in order. A later version of the same `id` replaces it (more text, a tool's result). */
export const RunStep = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), ...stepBase, text: z.string() }),
  /** `call.status` is "running" from before the tool starts until its result is known. */
  z.object({ kind: z.literal("tool"), ...stepBase, call: ToolCall }),
]);
export type RunStep = z.infer<typeof RunStep>;

export const RunCheckpoint = z.object({
  runId: RunId,
  threadId: ThreadId,
  podId: PodId,
  epoch: z.number().int().positive(),
  /** Grows with every change, so that "newer than rev" is all a reader has to ask. */
  rev: z.number().int().nonnegative(),
  /** When steps were last left out for being too much. A reader with an older `rev` needs all of it again. */
  base: z.number().int().nonnegative(),
  /** Not 0: only the steps that changed after this `rev` (`checkpointAfter`). */
  after: z.number().int().nonnegative(),
  steps: z.array(RunStep),
});
export type RunCheckpoint = z.infer<typeof RunCheckpoint>;

/** What a reader that has `rev` still needs of `c`. */
export const checkpointAfter = (c: RunCheckpoint, rev: number | undefined): RunCheckpoint =>
  rev === undefined || rev < c.base || rev === 0 ? c : { ...c, after: rev, steps: c.steps.filter((step) => step.rev > rev) };

/** `known` with the news of `c`. Undefined when `c` is not newer, or something between the two is missing. */
export function mergeCheckpoint(known: RunCheckpoint | undefined, c: RunCheckpoint): RunCheckpoint | undefined {
  const same = known?.epoch === c.epoch && known.podId === c.podId ? known : undefined;
  if (same && same.rev >= c.rev) return undefined;
  if (!c.after) return c;
  if (!same || same.rev < c.after) return undefined;
  const steps = new Map(same.steps.map((step) => [step.id, step]));
  for (const step of c.steps) steps.set(step.id, step);
  return { ...c, after: 0, steps: [...steps.values()] };
}

export const RunHolder = z.object({ runId: RunId, epoch: z.number().int().positive(), podId: PodId });
export type RunHolder = z.infer<typeof RunHolder>;
type RunHold = Pick<RunHolder, "epoch" | "podId">;

/** Names a hold in `have` and `got`. */
export const holdKey = (h: RunHolder): string => `${h.runId}:${h.epoch}:${h.podId}`;

/** A file of the synced Cloud folder as it is on one pod, before the Hub has it. */
export const UnsentFile = z.object({ path: z.string().max(1024), sizeBytes: z.number(), mtimeMs: z.number() });
export type UnsentFile = z.infer<typeof UnsentFile>;
export const MAX_UNSENT_FILES = 20;

/**
 * A form that an agent on one pod waits for, so that the owner can fill it in on any other. Only what is asked for
 * travels here. `key`: seal the answer with it (`sealAnswer` in helmd); only the pod that asks can open it.
 */
export const SecretAsk = z.object({ request: SecretRequest, key: z.string().max(200) })
  .refine((ask) => JSON.stringify(ask).length <= SECRET_ASK_MAX_CHARS, "too long");
export type SecretAsk = z.infer<typeof SecretAsk>;
export const SECRET_ASK_MAX_CHARS = 20_000;
export const MAX_SECRET_ASKS = 20;
/** What the owner filled in on another pod than `podId`, which asks. It is passed on until that pod no longer asks. */
export const SecretAnswer = z.object({ requestId: z.string().max(100), podId: PodId, sealed: z.string().max(200_000) });
export type SecretAnswer = z.infer<typeof SecretAnswer>;

export const RunBeatRequest = z.object({
  podId: PodId,
  podName: z.string().optional(),
  /** When this was sent, by the sender's clock; it only grows. A beat that arrives after a later one changes nothing. */
  sentAt: z.number(),
  /** Whose answers let this pod go on working: `hub`, or pod ids. */
  witnesses: z.array(z.string()).max(200).default([]),
  /** Said once, right before the computer sleeps or helmd stops, when everything is stopped: its runs are free. */
  leaving: z.enum(["sleep", "shutdown"]).optional(),
  /** What changed in the checkpoints of its runs since this witness last answered. */
  checkpoints: z.array(RunCheckpoint).max(100).default([]),
  /** Every run this pod has now. */
  working: z.array(z.object({ runId: RunId, epoch: z.number().int().positive() })).max(500).default([]),
  /** Runs that ended here and that this witness was not told about. The ops that say so may come later than this. */
  ended: z.array(z.object({ runId: RunId, epoch: z.number().int().positive(), status: AgentRunStatus })).max(500).default([]),
  /** Runs this pod claims right now. Other claims of it that it does not work on are free again. */
  claims: z.array(RunId).max(500).default([]),
  /** Files of the Cloud folder that only this pod has in this version, the newest first. */
  unsent: z.array(UnsentFile).max(MAX_UNSENT_FILES).optional(),
  /** Forms that agents of this pod wait for. */
  asks: z.array(SecretAsk).max(MAX_SECRET_ASKS).optional(),
  /** For other pods. */
  answers: z.array(SecretAnswer).max(MAX_SECRET_ASKS).optional(),
  /** The `rev` this pod has of other pods' runs, by `holdKey`. The answer has what is newer; without this, no checkpoints. */
  have: z.record(z.string(), z.number()).optional(),
});
export type RunBeatRequest = z.infer<typeof RunBeatRequest>;

/** The last word a witness has from a pod. */
export const PodWord = z.object({
  podId: PodId,
  name: z.string().optional(),
  sentAt: z.number(),
  silentMs: z.number().nonnegative(),
  leaving: z.boolean(),
  witnesses: z.array(z.string()),
  /** `sentAt` of the beat that named `witnesses`: the answer to somebody's beat is a word too, and names none. */
  namedAt: z.number(),
  unsent: z.array(UnsentFile).optional(),
  asks: z.array(SecretAsk).optional(),
});
export type PodWord = z.infer<typeof PodWord>;

export const RunBeatResponse = z.object({
  pods: z.array(PodWord),
  /** How long this witness listens without a break. It can say nothing about the time before. */
  listeningMs: z.number().nonnegative(),
  /** Runs in `working` that somebody else has: stop them. Not `decided`: somebody claims it, so wait. */
  lost: z.array(RunHolder.extend({ decided: z.boolean() })),
  /** Other pods' checkpoints newer than `have`. */
  checkpoints: z.array(RunCheckpoint),
  /** The `rev` this witness has of the sender's runs, by `holdKey`. */
  got: z.record(z.string(), z.number()),
  /** For the forms in the sender's `asks`. */
  answers: z.array(SecretAnswer).optional(),
  /**
   * The newest op this witness has from each pod, when it keeps an op log: a pod that has older ones pulls at once,
   * a pod that has newer ones pushes.
   */
  opsCursor: z.record(z.string(), z.number()).optional(),
  /** Of a pod: its own `sentAt`, for an answer is a word from it too. */
  sentAt: z.number().optional(),
  /** Of a pod: its own `asks`. */
  asks: z.array(SecretAsk).optional(),
  /** Of a pod: it knows nobody but the sender, so it never takes a run because the sender is silent. */
  alone: z.boolean().optional(),
  /** Of a pod: the Hub answers it. */
  hub: z.boolean().optional(),
});
export type RunBeatResponse = z.infer<typeof RunBeatResponse>;

export const RunClaimRequest = RunHolder.extend({
  sentAt: z.number(),
  /** The hold that the claimer takes for gone. */
  from: z.object({ epoch: z.number().int().positive(), podId: PodId }),
  /** The claimer's POD_SILENT_MS. */
  silentMs: z.number().nonnegative(),
});
export type RunClaimRequest = z.infer<typeof RunClaimRequest>;
/** `holder`: who has the run or claims it, after this. */
export const RunClaimResponse = z.object({ ok: z.boolean(), holder: RunHolder });
export type RunClaimResponse = z.infer<typeof RunClaimResponse>;

/** Hub: `POST` with the user's key. Pods: the same bodies under `/api/mesh/runs/*`, signed like every mesh call. */
export const HUB_RUN_BEAT_PATH = "/api/sync/runs/beat";
export const HUB_RUN_CLAIM_PATH = "/api/sync/runs/claim";
export const MESH_RUN_BEAT_PATH = "/api/mesh/runs/beat";
export const MESH_RUN_CLAIM_PATH = "/api/mesh/runs/claim";

/** Which computer takes a turn. Synced setting. */
export const RUN_PLACEMENT_SETTING_KEY = "run_placement";
export const RunPlacement = z.object({
  /**
   * Computers in the owner's order, for a new message in a chat set to Auto and for taking over. "here" is the one
   * the message was sent on. A pod that is not listed comes last.
   */
  order: z.array(z.union([z.literal("here"), PodId])).default(["here"]),
  /** Computers that run no agents: a turn goes past them, also one of a chat that was started there. */
  off: z.array(PodId).default([]),
});
export type RunPlacement = z.infer<typeof RunPlacement>;
export type RunPlacementInput = z.input<typeof RunPlacement>;

/** A computer for lists: also one that only the Hub connects, which is no `PodNode` here. `off`: it runs no agents. */
export const RunComputer = z.object({ podId: PodId, online: z.boolean(), off: z.literal(true).optional() });
export type RunComputer = z.infer<typeof RunComputer>;

/** Whether hold `a` stands above hold `b`: by epoch, then by pod id. */
export const outranks = (a: RunHold, b: RunHold): boolean => a.epoch > b.epoch || (a.epoch === b.epoch && a.podId > b.podId);
const sameHold = (a: RunHold, b: RunHold): boolean => a.epoch === b.epoch && a.podId === b.podId;

interface WitnessedRun {
  /** Who works on it, by its own word or the op log. */
  holder: RunHolder;
  /** Who was given it and did not begin yet. */
  claim?: RunHolder & { sentAt: number };
  checkpoint?: RunCheckpoint;
  /** Size of `checkpoint` as JSON, roughly. */
  chars: number;
  /** How it ended. Kept, so that nobody who missed the end claims the run and does it again. */
  ended?: AgentRunStatus;
  at: number;
}

const sizeOf = (steps: readonly RunStep[]): number => JSON.stringify(steps).length;

/** What a witness remembers. The Hub has one for each user, a pod has one for its mesh. */
export class RunWitness {
  private readonly pods = new Map<string, Omit<PodWord, "silentMs"> & { at: number }>();
  private readonly runs = new Map<string, WitnessedRun>();
  private readonly answers = new Map<string, SecretAnswer>();
  private since: number;

  constructor(private readonly now: () => number = Date.now) {
    this.since = now();
  }

  /** The computer of this witness slept: what it heard before says nothing about now. */
  restart(): void {
    this.pods.clear();
    this.since = this.now();
  }

  get listeningMs(): number {
    return Math.max(0, this.now() - this.since);
  }

  /** A word from a pod. False when a later one came before it. */
  saw(podId: string, sentAt: number, word: { name?: string; leaving?: boolean } & Partial<Pick<PodWord, "witnesses" | "unsent" | "asks">> = {}): boolean {
    const known = this.pods.get(podId);
    // For a while only: a computer's clock may have been set back.
    if (known && sentAt < known.sentAt && this.now() - known.at < OWNER_STOPS_MS) return false;
    const named = word.witnesses ? { witnesses: word.witnesses, namedAt: sentAt } : { witnesses: known?.witnesses ?? [], namedAt: known?.namedAt ?? 0 };
    this.pods.set(podId, {
      podId: podId as PodId, name: word.name ?? known?.name, sentAt, at: this.now(), leaving: !!word.leaving, ...named,
      unsent: word.unsent ?? known?.unsent, asks: word.asks ?? known?.asks,
    });
    return true;
  }

  /** The answer to a form goes to the pod that asks with the answer to its next beat. */
  passOn(answer: SecretAnswer): void {
    this.answers.set(answer.requestId, answer);
  }

  /** What the sender of a beat is told to its forms. Answers to forms that it no longer names have arrived. */
  private answersFor({ podId, asks = [] }: RunBeatRequest): SecretAnswer[] {
    return [...this.answers.values()].filter((answer) => {
      if (answer.podId !== podId) return false;
      const open = asks.some(({ request }) => request.id === answer.requestId);
      if (!open) this.answers.delete(answer.requestId);
      return open;
    });
  }

  beat(req: RunBeatRequest): RunBeatResponse {
    const { podId } = req;
    const current = this.saw(podId, req.sentAt, {
      name: req.podName, leaving: !!req.leaving, witnesses: req.witnesses, unsent: req.unsent ?? [], asks: req.asks ?? [],
    });
    if (current) {
      for (const { status, ...hold } of req.ended) this.learn({ ...hold, podId }, status);
      for (const w of req.working) this.hold({ ...w, podId });
      for (const c of req.checkpoints) if (c.podId === podId) this.record(c);
      for (const [runId, { claim }] of this.runs) if (claim && claim.sentAt < req.sentAt && !req.claims.includes(runId as RunId)) this.giveBack(runId, podId);
    }
    for (const answer of req.answers ?? []) if (this.pods.get(answer.podId)?.asks?.some(({ request }) => request.id === answer.requestId)) this.passOn(answer);
    const answers = current ? this.answersFor(req) : [];
    const lost: RunBeatResponse["lost"] = [];
    const got: Record<string, number> = {};
    for (const w of req.working) {
      const mine = { ...w, podId };
      const run = this.runs.get(w.runId);
      const top = this.holderOf(w.runId);
      if (top && outranks(top, mine)) lost.push(top);
      if (run?.checkpoint && sameHold(run.checkpoint, mine)) got[holdKey(mine)] = run.checkpoint.rev;
    }
    const { have } = req;
    const checkpoints = !have ? [] : this.checkpoints().flatMap((c) => {
      const rev = have[holdKey(c)];
      // One from before the run moved helps nobody who knows that it did.
      return c.podId !== podId && c.rev > (rev ?? -1) && sameHold(c, this.runs.get(c.runId)!.holder) ? [checkpointAfter(c, rev)] : [];
    });
    return { pods: this.podList(), listeningMs: this.listeningMs, lost, checkpoints, got, ...(answers.length && { answers }) };
  }

  claim(req: RunClaimRequest): RunClaimResponse {
    const { sentAt, from, silentMs, ...asked } = req;
    const run = this.runs.get(asked.runId);
    const top = this.holderOf(asked.runId);
    const holder = top && { runId: top.runId, epoch: top.epoch, podId: top.podId };
    if (holder && !sameHold(holder, asked) && (outranks(holder, from) || !outranks(asked, holder))) return { ok: false, holder };
    const owner = { runId: asked.runId, ...from };
    if (this.ended(owner) || !outranks(asked, from)) return { ok: false, holder: holder ?? owner };
    const word = this.pods.get(from.podId);
    if (from.podId !== asked.podId && word && !word.leaving && this.now() - word.at < silentMs) return { ok: false, holder: owner };
    if (holder && sameHold(holder, asked) && !run?.claim) return { ok: true, holder };
    (run ?? this.hold(owner)).claim = { ...asked, sentAt };
    return { ok: true, holder: asked };
  }

  /** This pod does not use its claim. */
  giveBack(runId: string, podId: string): void {
    const run = this.runs.get(runId);
    if (run?.claim?.podId === podId) run.claim = undefined;
  }

  /** Who has the run or claims it (not `decided`). */
  holderOf(runId: string): (RunHolder & { decided: boolean }) | undefined {
    const run = this.runs.get(runId);
    if (!run) return undefined;
    const { runId: id, epoch, podId } = run.claim ?? run.holder;
    return { runId: id, epoch, podId, decided: !run.claim };
  }

  /** The run ended, and not only for a holder before `hold`. */
  ended(hold: RunHolder): boolean {
    const run = this.runs.get(hold.runId);
    return !!run?.ended && (run.ended === "cancelled" || !outranks(hold, run.holder));
  }

  /** What an op says about a run: who had it when the op was written, and maybe that it ended. */
  learn(by: RunHolder, status?: AgentRunStatus): void {
    const ended = status && isTerminalRunStatus(status) ? status : undefined;
    if (!ended && by.epoch === 1) return; // where every run starts
    const run = this.hold(by);
    // A run that went on elsewhere is not over because its old holder says so, but a cancellation always counts.
    if (!ended || (ended !== "cancelled" && outranks(run.holder, by))) return;
    run.ended = ended;
    run.checkpoint = undefined;
    run.chars = 0;
  }

  /** Returns whether it was news. */
  record(c: RunCheckpoint): boolean {
    const run = this.hold({ runId: c.runId, epoch: c.epoch, podId: c.podId });
    if (run.ended || !sameHold(run.holder, c)) return false;
    const merged = mergeCheckpoint(run.checkpoint, c);
    if (!merged) return false;
    const replaced = c.after ? new Set(c.steps.map((step) => step.id)) : undefined;
    run.chars = sizeOf(c.steps) + (replaced ? run.chars - sizeOf(run.checkpoint!.steps.filter((step) => replaced.has(step.id))) : 0);
    run.checkpoint = merged;
    return true;
  }

  checkpoint(runId: string): RunCheckpoint | undefined {
    return this.runs.get(runId)?.checkpoint;
  }

  /** The newest checkpoint of every run that is not over. */
  checkpoints(): RunCheckpoint[] {
    return [...this.runs.values()].flatMap((run) => run.checkpoint ?? []);
  }

  podList(): PodWord[] {
    const now = this.now();
    return [...this.pods.values()].map(({ at, name, ...word }) => ({ ...word, ...(name && { name }), silentMs: Math.max(0, now - at) }));
  }

  get empty(): boolean {
    return !this.runs.size && !this.pods.size;
  }

  /** Drop runs nobody worked on, and pods nobody heard from, for this long, and what is over the WITNESS_MAX_ limits. */
  prune(maxAgeMs = WITNESS_KEEPS_MS): void {
    const before = this.now() - maxAgeMs;
    let runs = 0;
    let chars = 0;
    for (const [id, r] of [...this.runs].sort(([, a], [, b]) => Number(!!a.ended) - Number(!!b.ended) || b.at - a.at)) {
      if (r.at < before || ++runs > WITNESS_MAX_RUNS) this.runs.delete(id);
      else if ((chars += r.chars) > WITNESS_MAX_CHARS) {
        r.checkpoint = undefined;
        r.chars = 0;
      }
    }
    let pods = 0;
    for (const [id, p] of [...this.pods].sort(([, a], [, b]) => b.at - a.at)) if (p.at < before || ++pods > WITNESS_MAX_PODS) this.pods.delete(id);
    for (const [id, { podId }] of this.answers) if (!this.pods.get(podId)?.asks?.some(({ request }) => request.id === id)) this.answers.delete(id);
  }

  /** The run with whoever works on it now that `by` says it does. */
  private hold(by: RunHolder): WitnessedRun {
    let run = this.runs.get(by.runId);
    if (!run) this.runs.set(by.runId, run = { holder: by, chars: 0, at: this.now() });
    else if (outranks(by, run.holder)) {
      run.holder = by;
      if (run.ended !== "cancelled") run.ended = undefined;
    }
    if (run.claim && !outranks(run.claim, run.holder)) run.claim = undefined;
    if (sameHold(run.holder, by)) run.at = this.now();
    return run;
  }
}

/**
 * The first pod of `online` in the owner's order; pods the order does not name come last, by id, so all pods agree.
 * Undefined when none of them runs agents.
 */
export function pickPod({ order, off }: RunPlacement, online: readonly string[], here?: string): string | undefined {
  const on = online.filter((p) => !off.some((podId) => podId === p));
  return order.map((p) => (p === "here" ? here : p)).find((p) => !!p && on.includes(p)) ?? [...on].sort()[0];
}
