import { z } from "zod";
import { isTerminalRunStatus, type AgentRunStatus } from "./agents";
import { ToolCall } from "./common";
import { MessageId, PodId, RunId, ThreadId } from "./ids";

/**
 * A turn that outlives its computer.
 *
 * One pod works on a run at a time: `agent_runs.pod_id` names it, `agent_runs.epoch` counts how often the run changed
 * hands or started again. The higher epoch always wins.
 *
 * While a pod works it tells its *witnesses* (the Hub and every pod it reaches) what it did so far: a beat. A witness
 * keeps the newest checkpoint of each run and when it last heard from each pod, in memory only; what must last is in
 * the op log. When a pod says it goes to sleep, or nobody has heard from it for POD_SILENT_MS, the first pod in the
 * owner's order claims its movable runs with epoch + 1 and goes on from the checkpoint. The old pod, once awake, holds
 * its harness still until a witness has answered, and stops for good when the run has a higher epoch.
 */

/** How often a pod beats while it has work, and while it has none. */
export const RUN_BEAT_MS = 2_000;
export const IDLE_BEAT_MS = 10_000;
/** Silence after which a pod counts as gone. */
export const POD_SILENT_MS = 45_000;
/** A timer that comes this late means that the computer slept (or the process was stopped). */
export const SLEEP_GAP_MS = 10_000;
/** A run that was started this often without finishing is broken: it fails instead of going on again. */
export const MAX_RUN_EPOCH = 5;
/** Per text and per tool value kept in a checkpoint, and for a whole checkpoint. */
export const CHECKPOINT_VALUE_CHARS = 8_000;
export const CHECKPOINT_MAX_CHARS = 1_000_000;
/** The largest beat a witness reads. Checkpoints that do not fit wait for the next beat. */
export const RUN_BEAT_MAX_BYTES = 8 * 1024 * 1024;
/** What a witness keeps at most. Ended runs go first, then the ones nobody worked on for longest. */
export const WITNESS_MAX_RUNS = 2_000;
export const WITNESS_MAX_PODS = 200;
export const WITNESS_MAX_CHARS = 32_000_000;

/** One thing a run did, in order. A later version of the same `id` replaces it (more text, a tool's result). */
export const RunStep = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), id: z.string(), messageId: MessageId, text: z.string() }),
  /** `call.status` is "running" from before the tool starts until its result is known. */
  z.object({ kind: z.literal("tool"), id: z.string(), messageId: MessageId, call: ToolCall }),
]);
export type RunStep = z.infer<typeof RunStep>;

export const RunCheckpoint = z.object({
  runId: RunId,
  threadId: ThreadId,
  podId: PodId,
  epoch: z.number().int().positive(),
  /** Grows with every change, so that "newer than rev" is all a reader has to ask. */
  rev: z.number().int().nonnegative(),
  /** False when only this pod can go on: the owner pinned the chat to it, or its folder is nowhere else. */
  movable: z.boolean(),
  steps: z.array(RunStep),
});
export type RunCheckpoint = z.infer<typeof RunCheckpoint>;

export const RunBeatRequest = z.object({
  podId: PodId,
  podName: z.string().optional(),
  /** Said once, right before the computer sleeps or helmd stops: its movable runs are free at once. */
  leaving: z.enum(["sleep", "shutdown"]).optional(),
  /** Whole checkpoints of the runs that changed since this witness last answered. */
  checkpoints: z.array(RunCheckpoint).max(100).default([]),
  /** Every run this pod works on now, changed or not. */
  working: z.array(z.object({ runId: RunId, epoch: z.number().int().positive() })).max(500).default([]),
  /** The newest `rev` this pod has of other pods' runs, as `runId:epoch` → rev. The answer has what is newer. */
  have: z.record(z.string(), z.number()).default({}),
});
export type RunBeatRequest = z.infer<typeof RunBeatRequest>;

export const RunHolder = z.object({ runId: RunId, epoch: z.number().int().positive(), podId: PodId });
export type RunHolder = z.infer<typeof RunHolder>;

export const RunBeatResponse = z.object({
  /** How long ago this witness heard from each pod it knows, and whether that pod said that it was leaving. */
  pods: z.array(z.object({ podId: PodId, name: z.string().optional(), silentMs: z.number().nonnegative(), leaving: z.boolean() })),
  /** Runs in `working` that somebody else has with a higher epoch: stop them. */
  lost: z.array(RunHolder),
  /** Other pods' checkpoints newer than `have`. */
  checkpoints: z.array(RunCheckpoint),
  /**
   * The newest op this witness has from each pod, when it keeps an op log: a pod that has older ones pulls at once,
   * a pod that has newer ones pushes.
   */
  opsCursor: z.record(z.string(), z.number()).optional(),
});
export type RunBeatResponse = z.infer<typeof RunBeatResponse>;

export const RunClaimRequest = RunHolder;
export type RunClaimRequest = RunHolder;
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
});
export type RunPlacement = z.infer<typeof RunPlacement>;

/** A computer that can work on chats, for lists: also one that only the Hub connects, which is no `PodNode` here. */
export const RunComputer = z.object({ podId: PodId, online: z.boolean() });
export type RunComputer = z.infer<typeof RunComputer>;

type RunHold = Pick<RunHolder, "epoch" | "podId">;

/**
 * Whether hold `a` stands above hold `b`: by epoch, then by pod id. Two pods that could not reach each other may both
 * take the same epoch. Witnesses and the op log must then name the same one, or both pods would stop.
 */
export const outranks = (a: RunHold, b: RunHold): boolean => a.epoch > b.epoch || (a.epoch === b.epoch && a.podId > b.podId);

interface WitnessedRun {
  holder: RunHolder;
  checkpoint?: RunCheckpoint;
  /** Size of `checkpoint` as JSON. */
  chars: number;
  /** How it ended. Kept, so that nobody who missed the end claims the run and does it again. */
  ended?: AgentRunStatus;
  at: number;
}

/** What a witness remembers. The Hub has one for each user, a pod has one for its mesh. */
export class RunWitness {
  private readonly pods = new Map<string, { name?: string; at: number; leaving: boolean }>();
  private readonly runs = new Map<string, WitnessedRun>();

  constructor(private readonly now: () => number = Date.now) {}

  /** This pod heard from another one some other way (a mesh heartbeat). */
  saw(podId: string, name?: string): void {
    const known = this.pods.get(podId);
    this.pods.set(podId, { name: name ?? known?.name, at: this.now(), leaving: false });
  }

  beat(req: RunBeatRequest): RunBeatResponse {
    this.pods.set(req.podId, { name: req.podName ?? this.pods.get(req.podId)?.name, at: this.now(), leaving: !!req.leaving });
    for (const c of req.checkpoints) if (c.podId === req.podId) this.record(c);
    const lost: RunHolder[] = [];
    for (const w of req.working) {
      const run = this.hold({ ...w, podId: req.podId });
      if (run.holder.podId !== req.podId || run.holder.epoch !== w.epoch) lost.push(run.holder);
    }
    const checkpoints = [...this.runs.values()].flatMap(({ checkpoint: c }) =>
      c && c.podId !== req.podId && c.rev > (req.have[`${c.runId}:${c.epoch}`] ?? -1) ? [c] : []);
    return { pods: this.podList(), lost, checkpoints };
  }

  /** The first claim of an epoch wins; the same pod may ask twice. Nobody gets a run that ended. */
  claim(req: RunClaimRequest): RunClaimResponse {
    const run = this.runs.get(req.runId);
    const holder = run?.holder;
    if (holder && (run.ended || holder.epoch > req.epoch || (holder.epoch === req.epoch && holder.podId !== req.podId))) return { ok: false, holder };
    return { ok: true, holder: this.hold(req).holder };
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

  record(c: RunCheckpoint): boolean {
    const run = this.hold({ runId: c.runId, epoch: c.epoch, podId: c.podId });
    if (run.ended || run.holder.epoch !== c.epoch || run.holder.podId !== c.podId) return false;
    const known = run.checkpoint;
    if (known && known.epoch === c.epoch && known.podId === c.podId && known.rev >= c.rev) return false;
    run.checkpoint = c;
    run.chars = JSON.stringify(c).length;
    return true;
  }

  checkpoint(runId: string): RunCheckpoint | undefined {
    return this.runs.get(runId)?.checkpoint;
  }

  /** The newest checkpoint of every run that is not over. */
  checkpoints(): RunCheckpoint[] {
    return [...this.runs.values()].flatMap((run) => run.checkpoint ?? []);
  }

  podList(): RunBeatResponse["pods"] {
    const now = this.now();
    return [...this.pods].map(([podId, p]) => ({ podId: podId as PodId, ...(p.name ? { name: p.name } : {}), silentMs: Math.max(0, now - p.at), leaving: p.leaving }));
  }

  /** The run ended. */
  forget(runId: string): void {
    this.runs.delete(runId);
  }

  get empty(): boolean {
    return !this.runs.size && !this.pods.size;
  }

  /** Drop runs nobody worked on, and pods nobody heard from, for this long, and what is over the WITNESS_MAX_ limits. */
  prune(maxAgeMs = 24 * 3_600_000): void {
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
  }

  /** The run with whoever holds it now that `by` says it does. */
  private hold(by: RunHolder): WitnessedRun {
    let run = this.runs.get(by.runId);
    if (!run) this.runs.set(by.runId, run = { holder: by, chars: 0, at: this.now() });
    else if (outranks(by, run.holder)) {
      run.holder = by;
      if (run.ended !== "cancelled") run.ended = undefined;
    }
    if (run.holder.podId === by.podId && run.holder.epoch === by.epoch) run.at = this.now();
    return run;
  }
}

/** The first pod of `online` in the owner's order; pods the order does not name come last, by id, so all pods agree. */
export function pickPod(placement: RunPlacement, online: readonly string[], here?: string): string | undefined {
  const order = placement.order.map((p) => (p === "here" ? here : p)).filter((p): p is string => !!p);
  return order.find((p) => online.includes(p)) ?? [...online].sort()[0];
}
