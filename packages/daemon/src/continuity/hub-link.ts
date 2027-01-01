import {
  BEAT_RETRY_MS, CLAIM_EPOCHS, checkpointAfter, holdKey, OWNER_STOPS_MS, POD_SILENT_MS, RUN_BEAT_MAX_BYTES, RunBeatLate, RunBeatResponse, RunClaimResponse,
  type PodId, type PodWord, type RunBeatRequest, type RunCheckpoint, type RunClaimRequest, type RunHolder,
} from "@helm/protocol";
import { errorMessage, type Logger } from "../util/log";
import { pause, type Clock } from "./clock";

/** The Hub that this pod is connected to. */
export interface RunHub {
  /** Another one for another Hub or another user of it. */
  id: string;
  /** Sends a beat or a claim. Throws when no answer came. */
  post(what: "beat" | "claim", body: unknown, timeoutMs: number): Promise<unknown>;
  /** Get the ops it has and this pod lacks, and the other way round. */
  sync(): Promise<unknown>;
}

/** What a beat says, before it is cut to what the Hub still needs. */
export type BeatBody = Pick<RunBeatRequest, "podName" | "leaving" | "working" | "claims" | "unsent" | "asks" | "answers" | "ended" | "have" | "checkpoints">;

/** A beat holds at most this many characters of checkpoints; JSON in UTF-8 can take more bytes than characters. */
const BEAT_CHARS = RUN_BEAT_MAX_BYTES / 3;
/** For this long a Hub that this pod leaves is told so: less than OWNER_STOPS_MS, so that what runs here need not stop. */
const PART_MS = OWNER_STOPS_MS / 2;

/** Talks to the Hub, keeps what it said last, and says whether that lets this pod work (rules 2 and 3 in `run-continuity.ts`). */
export class HubLink {
  /** The one this pod goes by. `deps.hub` may name another one for the moment that it takes to part. */
  private hub?: RunHub;
  /** This pod stops without the Hub, as the Hub knows or may know. */
  private bound = false;
  private parting?: Promise<void>;
  /** When the newest beat that was answered was sent. Since a goodbye: never. */
  private okAt = Number.NEGATIVE_INFINITY;
  /** The newest beat that was answered, or a later goodbye, and the newest one that said `yields`, by their `sentAt`. */
  private answeredAt = 0;
  private yieldedAt = 0;
  private answer?: RunBeatResponse & { at: number };
  /** This Hub has told what the turns of the other pods did. */
  private told = false;
  /** What the Hub has of this pod's runs, by `holdKey`. Unknown: it may have been restarted. */
  private got?: Record<string, number>;
  private busy = false;
  private ended = false;
  private failures = 0;
  /** The Hub answered 404 (does not know the run-continuity routes yet), so it is reachable for normal sync. */
  private unsupported = false;
  private retryAt = 0;
  private lastStamp = 0;

  constructor(private readonly deps: {
    podId: PodId;
    hub: () => RunHub | undefined;
    silentMs: number;
    beatMs: number;
    logger: Logger;
    /** Only grows (`growing`). */
    clock: Clock;
    /** What the computer's clock says, for times that the Hub compares. */
    wall: () => number;
    /** The id of the Hub this pod is bound to, over a restart. */
    memory: { boundHub(): string | undefined; bindHub(id: string | undefined): void };
    /** Somebody claims a run of this pod, or has one that is still this pod's by the ops. */
    moving: () => boolean;
    /** Write into the op log that this pod leaves its Hub. */
    leaves: () => void;
    /** Asked for every request: what it says must be true when it is sent. */
    body: () => BeatBody;
    /** Every answer, as it comes. */
    heard: (answer: RunBeatResponse, sentAt: number) => void;
  }) {}

  private get now(): number {
    return this.deps.clock.now();
  }

  /** As a fraction of POD_SILENT_MS: see the limits there. */
  private scaled(ms: number): number {
    return (ms / POD_SILENT_MS) * this.deps.silentMs;
  }

  /** The time of a beat or a claim. It only grows, also when the computer's clock is set back. */
  private stamp(): number {
    return this.lastStamp = Math.max(this.deps.wall(), this.lastStamp + 0.001);
  }

  /* ------------------------------- which Hub -------------------------------- */

  /** Rule 3: nobody can have this pod's runs, whether the Hub answers or not. */
  get free(): boolean {
    return !this.hub || !this.bound;
  }

  get connected(): boolean {
    return !!this.hub;
  }

  /** Notice that the owner set up a Hub, another one, or none. */
  look(): void {
    if (this.ended) return;
    const next = this.deps.hub();
    if (this.parting || next?.id === this.hub?.id) return;
    const { hub } = this;
    if (!hub || !this.bound) return this.enter(next);
    // Begun later, so that its first beat knows that this pod is parting.
    this.parting = Promise.resolve().then(() => this.part(hub)).finally(() => {
      this.parting = undefined;
      if (!this.ended) this.enter(this.deps.hub());
    });
  }

  /** helmd stops: its database is closed next. */
  end(): void {
    this.ended = true;
  }

  private enter(hub: RunHub | undefined): void {
    Object.assign(this, { hub, okAt: Number.NEGATIVE_INFINITY, answer: undefined, told: false, got: undefined, failures: 0, unsupported: false, retryAt: 0 });
    const bound = this.deps.memory.boundHub();
    this.bound = !!hub && bound === hub.id;
    if (hub && bound && !this.bound) this.deps.memory.bindHub(undefined);
  }

  /**
   * Tell a Hub that this pod no longer goes by it, and hear what it has given away before. One that does not answer may
   * still give away what runs now.
   */
  private async part(hub: RunHub): Promise<void> {
    if (this.ended) return;
    this.deps.leaves();
    for (const until = this.now + this.scaled(PART_MS); this.now < until && !this.ended; await pause(this.deps.clock, this.deps.beatMs)) {
      try {
        const answer = await this.send(hub);
        if (!this.ended) await hub.sync();
        if (answer && !this.deps.moving()) break;
      } catch (e) {
        this.deps.logger.info("the Hub that this computer leaves does not answer", { area: "continuity", error: errorMessage(e) });
      }
    }
    if (!this.ended) this.deps.memory.bindHub(undefined);
  }

  private bind(bound: boolean): void {
    this.deps.memory.bindHub(bound ? this.hub!.id : undefined);
    this.bound = bound;
  }

  /* ---------------------------------- beats ---------------------------------- */

  /**
   * Beat to the Hub if it is time (`now`: in any case). True when it answered this beat, not an earlier or a later one. `bare`: no checkpoints in either
   * direction, so that it is quick.
   */
  async beat(opts: { now?: boolean; bare?: boolean; timeoutMs?: number } = {}): Promise<boolean> {
    this.look();
    const { hub } = this;
    if (this.ended || !hub || this.parting || (!opts.now && (this.busy || this.now < this.retryAt))) return false;
    this.busy = true;
    try {
      const body = this.deps.body();
      const leavingWithCheckpoints = !opts.bare && !!body.leaving && body.checkpoints.length > 0;
      // First a small beat after a failure: the large one may be what does not get through.
      // Not when saying goodbye with active turns: telling the Hub we left before sending checkpoints leaves them unclaimable.
      let answer = opts.bare || (!this.got && !leavingWithCheckpoints) ? await this.send(hub, undefined, opts.timeoutMs) : undefined;
      if (!opts.bare && !this.ended) for (const checkpoints of this.parts(this.deps.body().checkpoints)) answer = await this.send(hub, checkpoints, opts.timeoutMs);
      this.failures = 0;
      this.unsupported = false;
      this.retryAt = 0;
      return !!answer;
    } catch (e) {
      if (hub !== this.hub) return false;
      this.unsupported = (e as { status?: number })?.status === 404;
      if (++this.failures === 1) this.deps.logger.info(this.unsupported ? "the Hub does not know run continuity yet" : "the Hub does not answer", { area: "continuity", error: errorMessage(e) });
      this.got = undefined;
      this.retryAt = this.now + Math.min(this.scaled(BEAT_RETRY_MS), this.deps.beatMs * 2 ** Math.min(this.failures - 1, 5));
      return false;
    } finally {
      this.busy = false;
    }
  }

  /** What the Hub lacks of `all`, in pieces that fit into a beat. At least one. */
  private parts(all: readonly RunCheckpoint[]): RunCheckpoint[][] {
    const parts: RunCheckpoint[][] = [[]];
    let chars = 0;
    for (const c of all) {
      const rev = this.got?.[holdKey(c)];
      if (c.rev <= (rev ?? -1)) continue;
      const news = checkpointAfter(c, rev);
      const size = JSON.stringify(news).length;
      if (parts.at(-1)!.length && (chars + size > BEAT_CHARS || parts.at(-1)!.length >= 100)) {
        parts.push([]);
        chars = 0;
      }
      parts.at(-1)!.push(news);
      chars += size;
    }
    return parts;
  }

  /** Without `checkpoints` it asks for none either. Gives the answer, unless a newer one is here already or this pod said goodbye since. */
  private async send(hub: RunHub, checkpoints?: RunCheckpoint[], timeoutMs?: number): Promise<RunBeatResponse | undefined> {
    for (let again = true; ; again = false) {
      const { have, working, ended, ...rest } = this.deps.body();
      const at = this.now;
      const sentAt = this.stamp();
      // Whoever leaves in the middle of a turn has stopped it, and whoever is opened next may have it. Else, once the Hub
      // named nobody else, it is asked whether this pod may go on without it.
      const yields = !this.parting && ((!!rest.leaving && working.length > 0) || (this.bound && this.answer?.others !== false));
      if (yields && !this.bound) this.bind(true);
      if (yields) this.yieldedAt = sentAt;
      if (rest.leaving) Object.assign(this, { okAt: Number.NEGATIVE_INFINITY, answeredAt: sentAt });
      const raw = await hub.post("beat", {
        ...rest, podId: this.deps.podId, sentAt, yields, working: working.slice(0, 500), ended: ended.slice(-500), checkpoints: checkpoints ?? [],
        ...(checkpoints && { have }),
      } satisfies RunBeatRequest, timeoutMs ?? Math.max(1_000, this.scaled(BEAT_RETRY_MS)) * (checkpoints ? 3 : 1));
      if (this.ended) return undefined;
      if (hub !== this.hub) throw new Error("another Hub is set up now");
      const { success, data } = RunBeatLate.safeParse(raw);
      if (success) {
        this.lastStamp = Math.max(this.lastStamp, data.late);
        if (sentAt < this.answeredAt) return undefined; // a newer beat of this helmd was faster
        // Maybe it still is, or the computer's clock was set back before helmd was started again.
        if (again) continue;
        throw new Error("a later beat came first");
      }
      const answer = RunBeatResponse.parse(raw);
      if (sentAt < this.answeredAt) return undefined;
      this.answeredAt = sentAt;
      if (!rest.leaving) this.okAt = at;
      this.got = answer.got;
      this.answer = { ...answer, at: this.now };
      this.told = !!checkpoints;
      if (answer.others && !this.bound) {
        this.bind(true);
        // Said at once: until then nobody can go on with what runs here.
        if (again) continue;
      }
      // Not while a run of this pod is given away already: then it still has to hear what becomes of that.
      else if (!answer.others && !answer.lost.length && this.bound && !yields && sentAt > this.yieldedAt) this.bind(false);
      this.deps.heard(answer, at);
      return answer;
    }
  }

  /** Something changed since the last failure: ask at once. */
  retry(): void {
    this.retryAt = 0;
  }

  /** The computer slept: nothing the Hub said before permits work now, and late answers from before are ignored. */
  slept(): void {
    this.okAt = Number.NEGATIVE_INFINITY;
    this.answeredAt = this.stamp();
    this.told = false;
  }

  /** The Hub answered a beat that was sent after `at`. */
  answeredSince(at: number): boolean {
    return this.okAt > at;
  }

  /** Rule 2. */
  get permits(): boolean {
    return this.free || this.now - this.okAt < this.scaled(OWNER_STOPS_MS);
  }

  /** It did not answer the last time it was asked. A 404 means it answered but does not know the run routes yet. */
  get silent(): boolean {
    return !!this.hub && this.failures > 0 && !this.unsupported;
  }

  /** The Hub answered a moment ago. */
  get hears(): boolean {
    return !!this.answer && this.age < this.deps.silentMs;
  }

  /** It also did the last time it was asked. */
  get answers(): boolean {
    return this.hears && !this.failures;
  }

  async sync(): Promise<void> {
    if (!this.hub) throw new Error("no Hub");
    await this.hub.sync();
  }

  /** Ask for a run. Undefined: no answer came, so nobody knows; try again. */
  async claim(run: RunHolder, from: RunClaimRequest["from"]): Promise<RunClaimResponse | undefined> {
    if (!this.hub || this.parting) return undefined;
    const req: RunClaimRequest = { runId: run.runId, podId: this.deps.podId, epoch: from.epoch + CLAIM_EPOCHS, from, sentAt: this.stamp() };
    try {
      return RunClaimResponse.parse(await this.hub.post("claim", req, Math.max(1_000, this.scaled(BEAT_RETRY_MS))));
    } catch (e) {
      this.deps.logger.info("the Hub did not say who goes on with a turn", { area: "continuity", runId: run.runId, error: errorMessage(e) });
      return undefined;
    }
  }

  /* ------------------------------- other pods -------------------------------- */

  /** Since the last answer. */
  private get age(): number {
    return this.answer ? this.now - this.answer.at : 0;
  }

  /** The Hub's last word of that pod, which grows old while the Hub does not answer. */
  word(podId: string): PodWord | undefined {
    const word = this.answer?.pods.find((p) => p.podId === podId);
    return word && { ...word, silentMs: word.silentMs + this.age };
  }

  /** That pod said it leaves, or the Hub has not heard it for long. */
  away(podId: string): boolean {
    const word = this.word(podId);
    return !!word && (word.leaving || word.silentMs >= this.deps.silentMs);
  }

  /** The Hub may give away that pod's runs, as far as this pod can tell. */
  gone(podId: string): boolean {
    return this.answers && (this.away(podId) || (!this.word(podId) && this.answer!.listeningMs + this.age >= this.deps.silentMs));
  }

  /** This pod cannot say yet whether anybody goes on with that pod's runs: the Hub has not told, or just started and has not heard that pod. */
  unsure(podId: string): boolean {
    return !!this.hub && !this.failures && (!this.told || (!this.word(podId) && this.answer!.listeningMs + this.age < this.deps.silentMs));
  }

  /** The other pods that the Hub heard a moment ago. */
  others(): PodWord[] {
    return (this.answer?.pods ?? []).flatMap(({ podId }) => (podId === this.deps.podId || this.away(podId) ? [] : this.word(podId)!));
  }
}
