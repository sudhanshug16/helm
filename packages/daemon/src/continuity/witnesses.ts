import {
  BEAT_RETRY_MS,
  checkpointAfter,
  holdKey,
  OWNER_STOPS_MS,
  POD_SILENT_MS,
  RUN_BEAT_MAX_BYTES,
  RunBeatResponse,
  RunClaimResponse,
  WITNESS_KEEPS_MS,
  type PodId,
  type PodWord,
  type RunBeatRequest,
  type RunCheckpoint,
  type RunClaimRequest,
  type RunWitness,
} from "@helm/protocol";
import { errorMessage, type Logger } from "../util/log";
import type { Clock } from "./clock";

/** The Hub, or a pod this one reaches directly. */
export interface Witness {
  /** `hub`, or the pod's address. */
  id: string;
  podId?: string;
  /** Sends a beat or a claim. Throws when no answer came. */
  post(what: "beat" | "claim", body: unknown, timeoutMs: number): Promise<unknown>;
  /** Get the ops it has and this pod lacks, and the other way round. */
  sync(): Promise<unknown>;
}

export const HUB = "hub";

export interface Answer extends Pick<RunBeatResponse, "lost" | "checkpoints" | "opsCursor" | "answers"> {
  witness: Witness;
}

/** What a beat says, before it is cut to what one witness still needs. */
export interface BeatBody extends Pick<RunBeatRequest, "podName" | "leaving" | "working" | "claims" | "unsent" | "asks" | "answers"> {
  checkpoints: RunCheckpoint[];
  /** `at`: when it ended. */
  ended: (RunBeatRequest["ended"][number] & { at: number })[];
}

/** What must survive a restart of helmd: who might let somebody else go on with this pod's runs. */
export interface KnownWitness {
  name: string;
  /** When the last beat it answered was sent. */
  okAt: number;
  alone: boolean;
  /** As in `State`. The last list may have been sent again up to KNOWN_LATE_MS after its `at`. */
  lists: { at: number; names: string[] }[];
}

/** How much older than the truth the times in a stored `KnownWitness` may be. */
export const KNOWN_LATE_MS = 2 * 60_000;

interface State {
  /** `hub`, or its pod id once that is known. */
  name?: string;
  okAt: number;
  alone: boolean;
  /**
   * Whom it was told are this pod's witnesses, and when (`sentAt` of the beat): the list it confirmed last, and later
   * ones it may have got.
   */
  lists: { at: number; names: string[] }[];
  /** When that began, for one that never answered. */
  toldAt: number;
  /** What it has of this pod's runs, by `holdKey`. Unknown: it may have been restarted. */
  got?: Record<string, number>;
  busy: boolean;
  /** Counts the beats begun. What is left of an older one stays unsaid: it may deny what the newer one said. */
  beats: number;
  failures: number;
  retryAt: number;
  heard?: Omit<View, "name"> & { at: number };
}

/** The lists that `state` may go by for a run whose `heldSince` is `since`. */
const listsFor = ({ lists }: State, since: number): State["lists"] => lists.filter((l) => l.at >= since);

/** A beat holds at most this many characters of checkpoints; JSON in UTF-8 can take more bytes than characters. */
const BEAT_CHARS = RUN_BEAT_MAX_BYTES / 3;

/** One witness's view, as it was when it answered. */
interface View {
  name: string;
  pods: PodWord[];
  listeningMs: number;
  /** The Hub answers it. */
  hub?: boolean;
}

/** Talks to every witness, keeps what they said last, and says whether they still let this pod work (rules 2 to 5). */
export class Witnesses {
  private readonly states = new Map<string, State>();
  /** Only answers to beats sent since then say that a run is still this pod's. */
  private awakeSince: number;
  /** The last word of each pod that any witness passed on, for one that forgets it. */
  private readonly words = new Map<string, PodWord & { at: number }>();
  private lastStamp = 0;

  constructor(private readonly deps: {
    podId: string;
    /** What this pod heard itself. */
    own: RunWitness;
    targets: () => Witness[];
    silentMs: number;
    beatMs: number;
    logger: Logger;
    /** Only grows (`growing`). */
    clock: Clock;
    /** What the computer's clock says, for times that other computers compare. */
    wall: () => number;
    /** From before a restart. */
    known?: Record<string, KnownWitness>;
  }) {
    this.awakeSince = this.now;
    const known = Object.entries(deps.known ?? {});
    // The clock may have been set back.
    this.lastStamp = Math.max(0, ...known.flatMap(([, { lists }]) => lists.map((l) => l.at)));
    const at = this.stamp();
    for (const [id, { name, okAt, alone, lists }] of known) {
      // One from the future is from before the clock was set back, nobody knows how long ago.
      const since = okAt < this.now ? { okAt } : { okAt: 0, toldAt: this.now };
      this.states.set(id, { ...this.fresh(), ...since, name, alone, lists: lists.map((l, i) => (i < lists.length - 1 ? l : { ...l, at: Math.min(at, l.at + KNOWN_LATE_MS) })) });
    }
  }

  private get now(): number {
    return this.deps.clock.now();
  }

  /** As a fraction of POD_SILENT_MS: see the limits there. */
  private scaled(ms: number): number {
    return (ms / POD_SILENT_MS) * this.deps.silentMs;
  }

  /** Somebody could know that a run went on elsewhere. */
  get any(): boolean {
    return this.deps.targets().length > 0 || [...this.states].some(([id, s]) => this.remembers(id, s));
  }

  /** The time of a beat or a claim. It only grows, also when the computer's clock is set back. */
  stamp(): number {
    return this.lastStamp = Math.max(this.deps.wall(), this.lastStamp + 0.001);
  }

  /** This pod has an op with this time, which runs ahead when another computer's clock does: beats come after it. */
  wrote(at: number): void {
    this.lastStamp = Math.max(this.lastStamp, at);
  }

  /* ---------------------------------- beats ---------------------------------- */

  /**
   * Beat to every witness that is due (`now`: to all of them), and hand each answer to `heard` as it comes. Resolves
   * with the answers when all are in. `bare`: no checkpoints in either direction, so that it is quick.
   */
  async beat(body: BeatBody, opts: { now?: boolean; bare?: boolean; timeoutMs?: number; heard?: (answer: Answer) => void } = {}): Promise<Answer[]> {
    const at = this.now;
    const due = this.deps.targets().map((witness) => ({ witness, state: this.state(witness) }))
      .filter(({ state }) => (opts.now ? true : !state.busy && at >= state.retryAt));
    const answers = await Promise.all(due.map(async ({ witness, state }) => {
      state.busy = true;
      try {
        const answer = await this.beatOne(witness, state, body, at, opts);
        state.failures = 0;
        state.retryAt = 0;
        opts.heard?.(answer);
        return answer;
      } catch (e) {
        if (++state.failures === 1) this.deps.logger.info("a computer that keeps an eye on running turns does not answer", { area: "continuity", witness: witness.id, error: errorMessage(e) });
        state.got = undefined;
        state.retryAt = this.now + Math.min(this.scaled(BEAT_RETRY_MS), this.deps.beatMs * 2 ** Math.min(state.failures - 1, 5));
        return undefined;
      } finally {
        state.busy = false;
      }
    }));
    return answers.filter((a) => a !== undefined);
  }

  private async beatOne(witness: Witness, state: State, body: BeatBody, at: number, opts: { bare?: boolean; timeoutMs?: number }): Promise<Answer> {
    const { podId, own } = this.deps;
    const { checkpoints: all, ended, ...rest } = body;
    const answer: Answer = { witness, lost: [], checkpoints: [] };
    const beat = ++state.beats;
    const send = async (checkpoints: RunCheckpoint[], bare: boolean) => {
      const sentAt = this.stamp();
      const list = this.tell(state, sentAt);
      // A dead connection must be noticed soon, but a slow one needs time for checkpoints.
      const timeoutMs = opts.timeoutMs ?? (bare && witness.podId && this.gone(witness.podId) ? 1_000 : Math.max(1_000, this.scaled(BEAT_RETRY_MS)) * (bare ? 1 : 3));
      const res = RunBeatResponse.parse(await witness.post("beat", {
        ...rest,
        podId: podId as PodId,
        sentAt,
        witnesses: list,
        working: body.working.slice(0, 500),
        ended: ended.filter((e) => e.at >= state.okAt).slice(-500).map(({ at: _, ...e }) => e),
        checkpoints,
        ...(!bare && { have: Object.fromEntries([...own.checkpoints(), ...answer.checkpoints].map((c) => [holdKey(c), c.rev])) }),
      } satisfies RunBeatRequest, timeoutMs));
      state.okAt = Math.max(state.okAt, at);
      state.lists = state.lists.filter((l) => l.at >= sentAt);
      state.got = res.got;
      // For the Hub this is what it knows now: another computer may come at any time.
      state.alone = witness.id === HUB ? res.pods.every((p) => p.podId === podId) : !!res.alone;
      state.heard = { at: this.now, pods: res.pods, listeningMs: res.listeningMs, hub: !!res.hub };
      for (const word of res.pods) if (word.sentAt > (this.words.get(word.podId)?.sentAt ?? 0)) this.words.set(word.podId, { ...word, at: this.now });
      if (witness.podId && res.sentAt !== undefined) own.saw(witness.podId, res.sentAt, { asks: res.asks ?? [] });
      answer.lost = res.lost;
      answer.answers = res.answers;
      answer.opsCursor = res.opsCursor;
      answer.checkpoints.push(...res.checkpoints);
    };
    // First a small beat after a failure: the large one may be what does not get through.
    if (opts.bare || !state.got) await send([], true);
    if (opts.bare || beat !== state.beats) return answer;
    const news = all.flatMap((c) => {
      const rev = state.got![holdKey(c)];
      return c.rev > (rev ?? -1) ? [checkpointAfter(c, rev)] : [];
    });
    const parts: RunCheckpoint[][] = [[]];
    let chars = 0;
    for (const c of news) {
      const size = JSON.stringify(c).length;
      if (parts.at(-1)!.length && (chars + size > BEAT_CHARS || parts.at(-1)!.length >= 100)) {
        parts.push([]);
        chars = 0;
      }
      parts.at(-1)!.push(c);
      chars += size;
    }
    for (const checkpoints of parts) if (beat === state.beats) await send(checkpoints, false);
    return answer;
  }

  /* ---------------------------- may this pod go on? --------------------------- */

  /** This computer slept: what was said before counts for nothing. */
  woke(): void {
    this.awakeSince = this.now;
    for (const state of this.states.values()) {
      state.heard = undefined;
      state.retryAt = 0;
    }
  }

  /**
   * Rule 2: this pod may work on a run whose `heldSince` is `since`, for a witness answered not long ago, or
   * nobody is there who could give the run away.
   */
  permitted(since: number): boolean {
    const left = new Set<string>(this.deps.own.podList().filter((p) => p.leaving).map((p) => p.podId));
    const could = [...this.states].some(([id, s]) => this.binds(id, s, since) && !(id !== HUB && s.alone) && !(s.name && left.has(s.name)));
    return !could || this.confirmed(since);
  }

  /** A witness that counts for such a run answered not long ago. */
  confirmed(since: number): boolean {
    const after = Math.max(this.awakeSince, this.now - this.scaled(OWNER_STOPS_MS));
    return [...this.states.values()].some((s) => s.okAt >= after && this.counts(s, since));
  }

  /** Rule 4: everybody who was told about this pod's witnesses since then knows of this one. */
  private counts({ name }: State, since: number): boolean {
    return name !== undefined && [...this.states].every(([id, s]) => !this.binds(id, s, since) || listsFor(s, since).every((l) => l.names.includes(name)));
  }

  /** This one may let somebody else go on with such a run. */
  private binds(id: string, state: State, since: number): boolean {
    return this.remembers(id, state) && listsFor(state, since).length > 0;
  }

  /** It may still know what this pod told it. A Hub that is no longer set up matters only when it connects other computers. */
  private remembers(id: string, { lists, okAt, toldAt, alone }: State): boolean {
    return lists.length > 0 && this.now - Math.max(okAt, toldAt) < WITNESS_KEEPS_MS
      && !(id === HUB && alone && !this.deps.targets().some((w) => w.id === HUB));
  }

  /** Somebody answered the last time it was asked, and may hear the next beat even if its answer gets lost. */
  get reaches(): boolean {
    return this.views().length > 0;
  }

  /**
   * The witnesses this pod names now. A pod that fails stays for as long as its last answer counts. The Hub stays while
   * it is set up: everybody has to ask it anyway (rule 3), and it is the one that comes back.
   */
  private names(): string[] {
    return this.deps.targets().flatMap((w) => {
      const { name, okAt, failures } = this.state(w);
      return name && (w.id === HUB || !failures || this.now - okAt < this.scaled(OWNER_STOPS_MS)) ? [name] : [];
    });
  }

  /** Name this pod's witnesses to one of them. Until it answers, it may have this list, or still one before. */
  private tell(state: State, at: number): string[] {
    if (!state.lists.length) state.toldAt = this.now;
    // A name is only taken back from who answers. Else nobody would count for as long as this one is away.
    const before = state.failures || state.lists.length > 1 ? state.lists.flatMap((l) => l.names) : [];
    const names = [...new Set([...this.names(), ...before])].sort();
    // The same list again, sent later, says all that the one before said.
    if (state.lists.at(-1)?.names.join() === names.join()) state.lists.pop();
    state.lists.push({ at, names });
    return names;
  }

  /** The owner of Helm decided to go on without those that do not answer. */
  forgetSilent(): void {
    for (const state of this.states.values()) if (state.failures) state.lists = [];
  }

  /** For the next helmd. */
  known(): Record<string, KnownWitness> {
    return Object.fromEntries([...this.states].flatMap(([id, { name, okAt, alone, lists }]) => (name && lists.length ? [[id, { name, okAt, alone, lists }]] : [])));
  }

  /* ----------------------------- is another one gone? ------------------------- */

  /** What each witness said that answered since `since` (default: as long as a pod counts as there). */
  private views(since = this.now - this.deps.silentMs): View[] {
    return this.deps.targets().flatMap((w) => {
      const { name, failures, heard } = this.state(w);
      return !failures && heard && heard.at >= since ? [{ ...heard, name: name ?? w.id }] : [];
    });
  }

  private ownView(): View {
    const { podId, own } = this.deps;
    return { name: podId, pods: own.podList(), listeningMs: own.listeningMs };
  }

  /**
   * Rule 3: nobody works on that pod's runs any more. `since`: by answers that came after it. About the run in question,
   * by that pod's clock: `workedAt`, when it did something with it (if it had said before that it leaves, it is back),
   * and `heldSince`, from when on its words count (rule 4).
   */
  gone(podId: string, { since, workedAt = 0, heldSince = 0 }: { since?: number; workedAt?: number; heldSince?: number } = {}): boolean {
    const { silentMs } = this.deps;
    const others = this.deps.targets().filter((w) => w.podId !== podId);
    const answers = this.views(since).filter((v) => v.name !== podId);
    const own = this.ownView();
    const about = (view: View) => view.pods.find((p) => p.podId === podId);
    const before = this.words.get(podId);
    const words = [...(before ? [{ ...before, silentMs: before.silentMs + this.now - before.at }] : []), ...[own, ...answers].flatMap((view) => about(view) ?? [])];
    const newest = words.reduce<PodWord | undefined>((a, b) => (a && a.sentAt >= b.sentAt ? a : b), undefined);
    if (!newest) return false;
    // A witness that was started again since then cannot say that the pod did not come back.
    if (newest.leaving && workedAt <= newest.sentAt && answers.every((view) => about(view) || view.listeningMs >= newest.silentMs)) {
      // Somebody could get a yes at the Hub, which this pod cannot ask: then leave it to those who can.
      if (!answers.some((v) => v.name === HUB) && answers.some((v) => v.hub)) return false;
      const heardItself = about(own);
      return !others.length || answers.length > 0 || (!!heardItself?.leaving && heardItself.silentMs < silentMs);
    }
    const { witnesses, namedAt } = words.reduce((a, b) => (a.namedAt >= b.namedAt ? a : b));
    if (!answers.length || namedAt < heldSince) return false;
    const needed = new Set([...witnesses, ...others.filter((w) => w.id === HUB).map((w) => w.id)]);
    needed.delete(podId);
    const silent = (view: View) => {
      const word = about(view);
      return word ? word.silentMs >= silentMs : !needed.has(view.name) || view.listeningMs >= silentMs;
    };
    const views = [own, ...answers];
    return newest.silentMs >= silentMs && views.every(silent) && [...needed].every((name) => views.some((v) => v.name === name));
  }

  /** The last word of every pod, by the witnesses that answer. */
  private newest(): PodWord[] {
    const newest = new Map<string, PodWord>();
    const views = this.deps.targets().flatMap((w) => {
      const { failures, heard } = this.state(w);
      return !failures && heard ? heard.pods.map((p) => ({ ...p, silentMs: p.silentMs + this.now - heard.at })) : [];
    });
    for (const p of [...this.ownView().pods, ...views]) {
      const known = newest.get(p.podId);
      if (!known || p.sentAt > known.sentAt || (p.sentAt === known.sentAt && p.silentMs < known.silentMs)) newest.set(p.podId, p);
    }
    return [...newest.values()];
  }

  /** The other pods that some witness heard a moment ago. */
  others(): PodWord[] {
    return this.newest().filter((p) => p.podId !== this.deps.podId && !p.leaving && p.silentMs < this.deps.silentMs);
  }

  /** Those, with this one. */
  online(): Set<string> {
    return new Set([this.deps.podId, ...this.others().map((p) => p.podId)]);
  }

  /**
   * What the other pods said last that were heard a moment ago, also by a witness that does not answer just now. Nobody
   * is online because of this, but what a pod asks for it still asks for.
   */
  recent(): PodWord[] {
    const words = new Map<string, PodWord>();
    for (const p of [...this.newest(), ...[...this.words.values()].map(({ at, ...w }) => ({ ...w, silentMs: w.silentMs + this.now - at }))]) {
      if (p.podId !== this.deps.podId && !p.leaving && p.silentMs < this.deps.silentMs && p.sentAt > (words.get(p.podId)?.sentAt ?? 0)) words.set(p.podId, p);
    }
    return [...words.values()];
  }

  /** The last word of that pod. */
  wordOf(podId: string): PodWord | undefined {
    return this.newest().find((p) => p.podId === podId) ?? this.words.get(podId);
  }

  /** The Hub answered the last time it was asked. */
  get reachesHub(): boolean {
    return this.views().some((v) => v.name === HUB);
  }

  /** The Hub is set up, and its last answer is from before `since`. */
  hubSilent(since: number): boolean {
    return this.deps.targets().some((w) => w.id === HUB && (this.state(w).heard?.at ?? 0) < since);
  }

  /* --------------------------------- everybody -------------------------------- */

  /** Exchange ops with every witness that answers. Not with a pod that sleeps: it would keep everybody waiting. */
  async sync(): Promise<void> {
    const names = new Set(this.views().map((v) => v.name));
    await Promise.all(this.deps.targets().filter((w) => names.has(this.state(w).name ?? w.id) && !(w.podId && this.gone(w.podId))).map((w) => w.sync().catch(() => undefined)));
  }

  /**
   * Rule 5: ask every witness that answered since `since`, and this pod itself, one after the other and in the same
   * order on every pod. The first no decides. Undefined: somebody gave no answer, so nobody knows; try again.
   */
  async claim(claim: Omit<RunClaimRequest, "sentAt" | "silentMs">, since: number): Promise<RunClaimResponse | undefined> {
    const { podId, own, silentMs, logger } = this.deps;
    const req = { ...claim, sentAt: this.stamp(), silentMs };
    const answering = new Set(this.views(since).map((v) => v.name));
    const pods = this.deps.targets().map((w) => ({ name: this.state(w).name ?? w.id, ask: async () => RunClaimResponse.parse(await w.post("claim", req, Math.max(1_000, this.scaled(BEAT_RETRY_MS)))) }))
      .filter((w) => answering.has(w.name));
    const voters = [...pods, { name: podId, ask: async () => own.claim(req) }]
      .sort((a, b) => Number(b.name === HUB) - Number(a.name === HUB) || (a.name < b.name ? -1 : 1));
    let last: RunClaimResponse | undefined;
    for (const { name, ask } of voters) {
      try {
        last = await ask();
      } catch (e) {
        logger.info("claim not decided", { area: "continuity", runId: claim.runId, witness: name, error: errorMessage(e) });
        return undefined;
      }
      if (!last.ok) return last;
    }
    return last;
  }

  private fresh(): State {
    return { okAt: 0, alone: false, lists: [], toldAt: 0, busy: false, beats: 0, failures: 0, retryAt: 0 };
  }

  private state(witness: Witness): State {
    let state = this.states.get(witness.id);
    if (!state) this.states.set(witness.id, state = this.fresh());
    if (witness.id === HUB || witness.podId) state.name = witness.podId ?? HUB;
    return state;
  }
}
