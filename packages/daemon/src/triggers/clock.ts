import { dueKey, type HelmCore } from "@helm/core";
import { dueBetween, momentInWords, nextDue, NOBODY, type AgentRun, type PodId, type Trigger, type TriggerId } from "@helm/protocol";
import { errorMessage, type Logger } from "../util/log";
import type { Desk } from "./desk";

export interface ClockDeps {
  core: HelmCore;
  desk: Desk;
  logger: Logger;
  /** A due time is done up to this late. */
  lateMs: number;
  /** Calls `fn` after `ms`; the result stops that. */
  after?: (ms: number, fn: () => void) => () => void;
}

/** The longest sleep. A computer that was asleep itself, and a Hub that is set up or taken away, are noticed by this. */
const LOOK_MS = 60_000;
/** While the Hub does not answer and something is due. */
const ASK_AGAIN_MS = 5_000;

const timer = (ms: number, fn: () => void): (() => void) => {
  const handle = setTimeout(fn, ms);
  return () => clearTimeout(handle);
};

/** One trigger with a time zone that only the computer knows where it was saved does not stop the others. The list names it. */
const known = <T>(read: () => T): T | undefined => {
  try {
    return read();
  } catch {
    return undefined;
  }
};

/** The computer that does it when there is no Hub. No other one does, so nothing is done twice. */
export const homeOf = (core: HelmCore, trigger: Trigger): PodId => core.getThread(trigger.threadId)?.pinnedPodId ?? trigger.homePodId;

/** That computer is this one, or is online, so that it hears of what is changed here. */
export const isThere = (core: HelmCore, podId: PodId): boolean => podId === core.podId || core.listPods().computers.some((c) => c.podId === podId && c.online);

/** That computer is this one, or is still registered in Helm. */
export const isRegistered = (core: HelmCore, podId: PodId): boolean => podId === core.podId || core.listPods().pods.some((p) => p.id === podId);

/** Synced two-phase handoff when a trigger's home moves without a Hub: the new home waits until the old home acknowledges seeing the move. */
export interface TriggerHandover {
  from: PodId;
  to: PodId;
  at: string;
  ackAt?: string;
}

export const handoverKey = (id: TriggerId): string => `trigger.handover.${id}`;
export const handoverOf = (core: HelmCore, id: TriggerId): TriggerHandover | undefined =>
  core.settings.get<TriggerHandover | undefined>(handoverKey(id), undefined);
export const handoverPending = (core: HelmCore, trigger: Trigger): boolean => {
  const h = handoverOf(core, trigger.id);
  return !!h && h.to === core.podId && !h.ackAt && isRegistered(core, h.from);
};

/**
 * The one timer for due times. It writes the turn of a due time, or that it was missed; who works on the turn is not its
 * business. Every computer's clock may write the same, for the ids are made from the trigger and the due time.
 */
export class TriggerClock {
  private state: "new" | "running" | "stopped" = "new";
  private stopTimer?: () => void;
  private unsubscribe?: () => void;
  private busy?: Promise<void>;
  /** Since when the Hub has not answered, as far as it was asked. */
  private silentSince?: number;

  constructor(private readonly deps: ClockDeps) {}

  start(): void {
    if (this.state === "running") return;
    this.state = "running";
    this.ackHandovers();
    this.unsubscribe = this.deps.core.subscribe((e) => {
      if (e.type === "trigger.updated" || e.type === "thread.updated") {
        this.ackHandovers();
        this.wakeIn(0);
      }
    });
    this.wakeIn(0);
  }

  stop(): void {
    this.state = "stopped";
    this.unsubscribe?.();
    this.stopTimer?.();
  }

  /** One at a time. What changes while the Hub is asked is read after it answered. */
  tick(): Promise<void> {
    return this.busy ??= this.round().catch((e) => {
      this.deps.logger.error("the clock of the triggers failed", { error: errorMessage(e) });
      return LOOK_MS;
    }).then((ms) => {
      this.busy = undefined;
      this.wakeIn(ms);
    });
  }

  /** What a trigger that is due waits for, as a sentence. */
  waitsFor(trigger: Trigger): string | undefined {
    const { core, desk } = this.deps;
    if (!this.due(trigger, core.clock()).length) return undefined;
    if (desk.hubSetUp()) return this.silentSince === undefined ? undefined : "Waits for Helm Hub, which does not answer.";
    if (handoverPending(core, trigger)) {
      const from = handoverOf(core, trigger.id)!.from;
      return `Waits for ${core.podName(from) ?? "another computer"}, which has not heard of the move yet.`;
    }
    const home = homeOf(core, trigger);
    if (isThere(core, home)) return undefined;
    return `Waits for ${core.podName(home) ?? "another computer"}, which does not answer.`;
  }

  /** Acknowledge any trigger home moves away from this pod once the new home has synced here. */
  private ackHandovers(): void {
    const { core, desk } = this.deps;
    if (desk.hubSetUp()) return;
    for (const trigger of core.listTriggers()) {
      const h = handoverOf(core, trigger.id);
      if (h && h.from === core.podId && !h.ackAt && homeOf(core, trigger) !== core.podId) {
        core.settings.set(handoverKey(trigger.id), { ...h, ackAt: core.clock().toISOString() });
      }
    }
  }

  private wakeIn(ms: number): void {
    this.stopTimer?.();
    if (this.state === "running") this.stopTimer = (this.deps.after ?? timer)(ms, () => void this.tick());
  }

  /** In how many ms to look again. */
  private async round(): Promise<number> {
    const { core, desk, logger } = this.deps;
    this.ackHandovers();
    let now = core.clock();
    let who: "hub" | "home" = desk.hubSetUp() ? "hub" : "home";
    if (this.mine(who).some((trigger) => this.due(trigger, now).length) || this.toEnd(now).length) {
      const answer = await desk.decides();
      if (this.state === "stopped") return LOOK_MS;
      now = core.clock();
      if (answer === "wait") {
        this.silentSince ??= now.getTime();
        return ASK_AGAIN_MS;
      }
      who = answer;
      // From here on nothing waits, so nothing changes in between. Everything is read again: the sync may have brought
      // the turn, or a change.
      for (const { run, why } of this.toEnd(now)) {
        try {
          core.skipRun(run.id, why);
        } catch (e) {
          logger.error("a waiting turn could not be ended", { run: run.id, error: errorMessage(e) });
        }
      }
      for (const trigger of this.mine(who)) {
        const due = this.due(trigger, now);
        if (!due.length) continue;
        try {
          this.begin(trigger, due, now, who);
        } catch (e) {
          logger.error("a due time could not be written", { trigger: trigger.id, error: errorMessage(e) });
        }
      }
    }
    this.silentSince = undefined;
    const next = this.mine(who).flatMap((trigger) => known(() => nextDue(trigger.when, now))?.getTime() ?? []);
    return Math.min(LOOK_MS, ...next.map((at) => at - now.getTime()));
  }

  /** The newest due time gets a turn, if it is not too late for it. One line tells of all the others. */
  private begin(trigger: Trigger, due: Date[], now: Date, who: "hub" | "home"): void {
    const { core, lateMs } = this.deps;
    const newest = due.at(-1)!;
    const inTime = now.getTime() - newest.getTime() <= lateMs;
    const missed = inTime ? due.slice(0, -1) : due;
    // The line first: if helmd ends in between, the newest is still due. The other way round the older ones would be lost.
    if (missed.length) core.missRun({ trigger, at: missed.at(-1)!, error: this.missedInWords(trigger, missed) });
    if (!inTime) return;
    core.startOnce({
      threadId: trigger.threadId, key: dueKey(trigger.id, newest), triggerId: trigger.id, dueAt: newest.toISOString(),
      podId: who === "hub" ? NOBODY : core.podId,
      message: { content: trigger.say, authorType: "system", authorId: trigger.id, authorName: trigger.name },
    });
  }

  private missedInWords({ when }: Trigger, missed: Date[]): string {
    const since = when.kind === "event" ? "" : momentInWords(missed[0]!, when.timezone);
    const last = missed.at(-1)!.getTime();
    // This computer was there in time, and the Hub was not.
    const why = this.silentSince !== undefined && this.silentSince <= last + this.deps.lateMs ? "Helm Hub did not answer" : "no computer was there";
    return `Missed ${missed.length > 1 ? `${missed.length} times since ${since}` : since}: ${why}.`;
  }

  /** The times that start here: with a Hub all of them, else those that are at home here (and whose old home has heard of any move). */
  private mine(who: "hub" | "home"): Trigger[] {
    const { core } = this.deps;
    return core.listTriggers().filter((t) => t.enabled && t.when.kind !== "event" && (who === "hub" || (homeOf(core, t) === core.podId && !handoverPending(core, t))));
  }

  /** The due times that have neither a turn nor a line. */
  private due(trigger: Trigger, now: Date): Date[] {
    if (!trigger.enabled || trigger.when.kind === "event") return [];
    const last = this.deps.core.runs.lastDue(trigger.id);
    const after = Math.max(Date.parse(trigger.since), last ? Date.parse(last) : 0);
    return known(() => dueBetween(trigger.when, new Date(after), now, Infinity)) ?? [];
  }

  /** Turns that no computer has and none may begin any more. One that was taken just in time has a little longer to show it. */
  private toEnd(now: Date): { run: AgentRun; why: { error: string } | { summary: string } }[] {
    const { core, lateMs } = this.deps;
    const waiting = core.listActiveRuns().filter((run) => run.podId === NOBODY && run.status === "queued" && !run.startedAt);
    const late = (run: AgentRun) => !!run.dueAt && now.getTime() - Date.parse(run.dueAt) > lateMs + lateMs / 12;
    return [
      ...waiting.filter((run) => !core.stillWanted(run)).map((run) => ({ run, why: { summary: "Called off" } })),
      ...waiting.filter((run) => core.stillWanted(run) && late(run)).map((run) => ({ run, why: { error: "Missed: no computer could do it in time." } })),
    ];
  }
}
