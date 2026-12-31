import {
  RUN_BEAT_MAX_BYTES,
  RunBeatResponse,
  RunClaimResponse,
  type RunBeatRequest,
  type RunCheckpoint,
  type RunHolder,
  type RunWitness,
} from "@helm/protocol";
import { errorMessage, type Logger } from "../util/log";

/** The Hub, or a pod this one reaches directly. */
export interface Witness {
  /** `hub`, or the pod's address. */
  id: string;
  podId?: string;
  /** Sends a beat or a claim. Throws when no answer came; a `WitnessBusy` did reach it. */
  post(what: "beat" | "claim", body: unknown, timeoutMs: number): Promise<unknown>;
  /** Get the ops it has and this pod lacks, and the other way round. */
  sync(): Promise<unknown>;
}

/** It answered, but not now (429, 413). */
export class WitnessBusy extends Error {}

export interface Answer {
  witness: Witness;
  lost: RunHolder[];
  checkpoints: RunCheckpoint[];
  opsCursor?: Record<string, number>;
}

interface State {
  /** What it has of this pod's runs: `runId:epoch` → rev. */
  sent: Map<string, number>;
  /** When it may get checkpoints again, so that a long turn does not send megabytes every beat. */
  sendAt: number;
  resendAt: number;
  busy: boolean;
  failures: number;
  retryAt: number;
  heard?: { at: number; pods: RunBeatResponse["pods"] };
  /** Pods it said nothing about, and since when. Only the Hub hears every pod. */
  absent: Map<string, number>;
}

const REQUEST_TIMEOUT_MS = 5_000;
const MAX_RETRY_MS = 30_000;
/** A beat holds at most this many characters of checkpoints; JSON in UTF-8 can take more bytes than characters. */
const BEAT_CHARS = RUN_BEAT_MAX_BYTES / 3;
/** Checkpoint characters for each millisecond of rest after sending them. */
const PACE = 100;
/** Everything again after this long: a witness that was restarted forgot it. */
const RESEND_MS = 60_000;

const keyOf = (c: Pick<RunHolder, "runId" | "epoch">) => `${c.runId}:${c.epoch}`;

/** Talks to every witness, and keeps what they said last. */
export class Witnesses {
  private readonly states = new Map<string, State>();
  private awakeSince = Date.now();

  constructor(private readonly deps: {
    podId: string;
    /** What this pod heard itself, from pods that beat to it. */
    own: RunWitness;
    targets: () => Witness[];
    silentMs: number;
    beatMs: number;
    logger: Logger;
  }) {}

  /** There is somebody who could know that a run went on elsewhere. */
  get any(): boolean {
    return this.deps.targets().length > 0;
  }

  /**
   * Beat to every witness that is due (`now`: to all of them), and hand each answer to `heard` as it comes. Resolves
   * with the answers when all are in.
   */
  async beat(
    body: Pick<RunBeatRequest, "podName" | "leaving" | "working"> & { checkpoints: RunCheckpoint[] },
    opts: { now?: boolean; timeoutMs?: number; heard?: (answer: Answer) => void } = {},
  ): Promise<Answer[]> {
    const due = this.deps.targets().map((witness) => ({ witness, state: this.state(witness) }))
      .filter(({ state }) => (opts.now ? true : !state.busy && Date.now() >= state.retryAt));
    const answers = await Promise.all(due.map(async ({ witness, state }) => {
      state.busy = true;
      try {
        const answer = await this.beatOne(witness, state, body, opts);
        state.failures = 0;
        state.retryAt = 0;
        opts.heard?.(answer);
        return answer;
      } catch (e) {
        if (e instanceof WitnessBusy) {
          state.retryAt = Date.now() + 2 * this.deps.beatMs;
          return undefined;
        }
        if (++state.failures === 1) this.deps.logger.info("a computer that keeps an eye on running turns does not answer", { area: "continuity", witness: witness.id, error: errorMessage(e) });
        state.sent.clear();
        state.heard = undefined;
        state.retryAt = Date.now() + Math.min(MAX_RETRY_MS, this.deps.beatMs * 2 ** Math.min(state.failures - 1, 5));
        return undefined;
      } finally {
        state.busy = false;
      }
    }));
    return answers.filter((a) => a !== undefined);
  }

  private async beatOne(witness: Witness, state: State, body: Parameters<Witnesses["beat"]>[0], opts: { now?: boolean; timeoutMs?: number }): Promise<Answer> {
    const { podId, own } = this.deps;
    if (Date.now() >= state.resendAt) {
      state.sent.clear();
      state.resendAt = Date.now() + RESEND_MS;
    }
    const news = opts.now || Date.now() >= state.sendAt
      ? body.checkpoints.filter((c) => c.rev > (state.sent.get(keyOf(c)) ?? -1)).map((c) => ({ c, chars: JSON.stringify(c).length }))
      : [];
    const parts: RunCheckpoint[][] = [[]];
    let chars = 0;
    for (const { c, chars: size } of news) {
      if (parts.at(-1)!.length && (chars + size > BEAT_CHARS || parts.at(-1)!.length >= 100)) {
        parts.push([]);
        chars = 0;
      }
      parts.at(-1)!.push(c);
      chars += size;
    }
    const answer: Answer = { witness, lost: [], checkpoints: [] };
    for (const checkpoints of parts) {
      const res = RunBeatResponse.parse(await witness.post("beat", {
        ...body,
        podId,
        working: body.working.slice(0, 500),
        checkpoints,
        have: Object.fromEntries([...own.checkpoints(), ...answer.checkpoints].map((c) => [keyOf(c), c.rev])),
      }, opts.timeoutMs ?? REQUEST_TIMEOUT_MS));
      for (const c of checkpoints) state.sent.set(keyOf(c), c.rev);
      answer.lost = res.lost;
      answer.checkpoints.push(...res.checkpoints);
      answer.opsCursor = res.opsCursor;
      const now = Date.now();
      state.heard = { at: now, pods: res.pods };
      const named = new Set<string>(res.pods.map((p) => p.podId));
      for (const id of state.absent.keys()) if (named.has(id)) state.absent.delete(id);
    }
    state.sendAt = Date.now() + news.reduce((n, x) => n + x.chars, 0) / PACE;
    return answer;
  }

  /** This computer slept: what it did not hear meanwhile says nothing. */
  woke(): void {
    this.awakeSince = Date.now();
    for (const state of this.states.values()) {
      state.absent.clear();
      state.heard = undefined;
      state.retryAt = 0;
    }
  }

  /** What this pod heard itself. It cannot have missed anybody for longer than it was awake. */
  ownPods(): RunBeatResponse["pods"] {
    const awakeMs = Date.now() - this.awakeSince;
    return this.deps.own.podList().map((p) => ({ ...p, silentMs: Math.min(p.silentMs, awakeMs) }));
  }

  /** Exchange ops with every witness that can answer. */
  async sync(): Promise<void> {
    await Promise.all(this.answering().map((w) => w.sync().catch(() => undefined)));
  }

  /** Witnesses within reach. Not a pod that sleeps: it would keep everybody waiting until the request times out. */
  private answering(): Witness[] {
    const reachable = new Set([...this.reachable()].map(([id]) => id));
    return this.deps.targets().filter((w) => reachable.has(w.id) && !(w.podId && this.gone(w.podId)));
  }

  /**
   * Every witness that can be asked says that this pod goes, or has not been heard for too long. One that heard it a
   * moment ago is enough to say no; one that knows nothing of it says nothing, except the Hub after it waited as long.
   */
  gone(podId: string): boolean {
    const { silentMs } = this.deps;
    let evidence = false;
    const ask = (pods: RunBeatResponse["pods"]): boolean | undefined => {
      const pod = pods.find((p) => p.podId === podId);
      return pod && (pod.leaving || pod.silentMs >= silentMs);
    };
    const said = [ask(this.ownPods())];
    for (const [id, state] of this.reachable()) {
      const word = ask(state.heard!.pods);
      if (word === undefined && id === "hub") {
        const since = state.absent.get(podId) ?? Date.now();
        state.absent.set(podId, since);
        said.push(Date.now() - since >= silentMs);
      } else said.push(word);
    }
    for (const word of said) {
      if (word === false) return false;
      evidence ||= word === true;
    }
    return evidence;
  }

  /** Pods some witness heard a moment ago, with this one. */
  online(): Set<string> {
    const { podId, silentMs } = this.deps;
    const out = new Set([podId]);
    const add = (pods: RunBeatResponse["pods"], ageMs: number) => {
      for (const p of pods) if (!p.leaving && p.silentMs + ageMs < silentMs) out.add(p.podId);
    };
    add(this.ownPods(), 0);
    for (const [, state] of this.reachable()) add(state.heard!.pods, Date.now() - state.heard!.at);
    return out;
  }

  /**
   * Ask for a run: the Hub decides alone when it can be reached, else every other pod within reach and this one must
   * agree. Undefined: nobody could decide now, try again.
   */
  async claim(hold: RunHolder): Promise<RunClaimResponse | undefined> {
    const targets = this.answering();
    const hub = targets.find((w) => w.id === "hub");
    for (const witness of hub ? [hub] : targets) {
      try {
        const res = RunClaimResponse.parse(await witness.post("claim", hold, REQUEST_TIMEOUT_MS));
        if (!res.ok) return res;
      } catch (e) {
        this.deps.logger.info("claim not decided", { area: "continuity", runId: hold.runId, witness: witness.id, error: errorMessage(e) });
        return undefined;
      }
    }
    return this.deps.own.claim(hold);
  }

  /** Witnesses that answered their last beat not long ago. */
  private *reachable(): Generator<[string, State]> {
    const ids = new Set(this.deps.targets().map((w) => w.id));
    for (const [id, state] of this.states) {
      if (ids.has(id) && !state.failures && state.heard && Date.now() - state.heard.at < this.deps.silentMs) yield [id, state];
    }
  }

  private state(witness: Witness): State {
    let state = this.states.get(witness.id);
    if (!state) this.states.set(witness.id, state = { sent: new Map(), sendAt: 0, resendAt: Date.now() + RESEND_MS, busy: false, failures: 0, retryAt: 0, absent: new Map() });
    return state;
  }
}
