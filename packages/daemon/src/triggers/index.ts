import { badRequest, MAX_JOINED_MESSAGES, notFound } from "@helm/core";
import { checkWhen, newId, nextDue, RUN_TAKEN_UP_SUMMARY, runOnOf, ThreadId, whenInWords, type PodId, type RunId, type RunOn, type Thread, type Trigger, type TriggerId, type TriggerInput, type TriggerView, type When } from "@helm/protocol";
import { errorMessage } from "../util/log";
import { handoverKey, handoverOf, homeOf, isRegistered, isThere, TriggerClock, type ClockDeps } from "./clock";
import type { Desk } from "./desk";

export type { Desk };

function sameWhen(a: When, b: When): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "repeat" && b.kind === "repeat") return a.cron === b.cron && a.timezone === b.timezone;
  if (a.kind === "once" && b.kind === "once") return a.at === b.at && a.timezone === b.timezone;
  return a.kind === "event" && b.kind === "event" && a.topic === b.topic && a.about.length === b.about.length && a.about.every((v, i) => v === b.about[i]);
}

const sameRunOn = (a: RunOn | null | undefined, b: RunOn | null | undefined): boolean =>
  (a?.podId ?? null) === (b?.podId ?? null) && (!a?.podId || a.only === b?.only);

/** The chat that a trigger has for itself carries the id of the trigger, which is how one knows it. */
export const ownThread = (id: TriggerId): ThreadId => ThreadId.parse(`thr_${id.slice("trg_".length)}`);

/** Schedules, reminders and events that start Helm: the one list, and the one clock. */
export class Triggers {
  private readonly clock: TriggerClock;

  constructor(private readonly deps: ClockDeps) {
    this.clock = new TriggerClock(deps);
  }

  start(): void {
    this.clock.start();
  }

  stop(): void {
    this.clock.stop();
  }

  /** Write the turns that are due. The clock does this by itself after `start`. */
  tick(): Promise<void> {
    return this.clock.tick();
  }

  /** By next time, then by name. */
  list(): TriggerView[] {
    return this.deps.core.listTriggers().map((trigger) => this.view(trigger))
      .sort((a, b) => (a.next ?? "9").localeCompare(b.next ?? "9") || a.name.localeCompare(b.name));
  }

  /**
   * `runOn` belongs to the chat. So that it moves no other chat, a trigger that shall run elsewhere than the chat it is in
   * gets a chat of its own.
   */
  save({ runOn, ...input }: TriggerInput): TriggerView {
    const { core } = this.deps;
    const known = input.id && this.require(input.id);
    const when = input.when ?? known?.when;
    if (!when) throw badRequest("Say when.");
    // A reminder that is over can still be renamed when `when` is unchanged, but cannot be switched back on.
    const whenChanged = !!input.when && (!known || !sameWhen(input.when, known.when));
    const wrong = (whenChanged || (input.enabled && !known?.enabled)) && checkWhen(when, core.clock());
    if (wrong) throw badRequest(wrong);
    if (!(input.say ?? known?.say)?.trim() && when.kind !== "event") throw badRequest("Say what Helm should do at that time.");

    const id = known?.id ?? newId("trigger");
    const own = ownThread(id);
    // An unchanged `runOn` sent by an editor is not a move — unless the trigger is moving to a different chat.
    const sameChat = !input.threadId || input.threadId === known?.threadId;
    const nextRunOn = runOn !== undefined && known && sameChat && sameRunOn(runOn, runOnOf(core.threads.require(known.threadId))) ? undefined : runOn;
    let threadId = input.threadId ?? known?.threadId ?? own;
    if (nextRunOn !== undefined && threadId !== own) {
      const chat = runOnOf(core.threads.require(threadId));
      if (!sameRunOn(nextRunOn, chat)) threadId = own;
    }
    // Read before the chat is given another computer.
    const oldHome = known && this.effectiveHome(known);
    const homePodId = known && oldHome ? this.homeForSave(known, threadId, nextRunOn, oldHome) : undefined;
    if (threadId === own && !core.getThread(own)) core.createThread({ id: own, title: input.name ?? known?.name ?? "" });
    if (nextRunOn !== undefined && threadId === own) core.setThreadPod(own, nextRunOn?.podId ?? null, nextRunOn?.only);
    const trigger = core.saveTrigger({ ...input, id, threadId, homePodId });
    if (oldHome) this.noteHomeChange(trigger, oldHome);
    if (threadId === own && !core.threads.require(own).title) core.retitleThread(own, trigger.name);
    return this.view(trigger);
  }

  /**
   * `threads.setPod`: without a Hub, refuse moving a chat that holds a trigger while that trigger's present home is
   * registered and unreachable, so no due time starts twice. When the old home is no longer registered, move it here.
   */
  setThreadPod(threadId: ThreadId, podId: PodId | null, only = true): Thread {
    const { core, desk } = this.deps;
    const thread = core.threads.require(threadId);
    const next = podId ? { podId, only } : null;
    if (sameRunOn(next, runOnOf(thread))) return thread;
    const affected = desk.hubSetUp() ? [] : core.listTriggers().filter((t) => t.threadId === threadId);
    const homes = affected.map((trigger) => ({ trigger, home: this.effectiveHome(trigger) }));
    for (const { home } of homes) this.requireReachableHome(home);
    const updated = core.setThreadPod(threadId, podId, only);
    for (const { trigger, home } of homes) {
      const homePodId = isRegistered(core, home) ? undefined : core.podId;
      const saved = core.saveTrigger({ id: trigger.id, homePodId });
      this.noteHomeChange(saved, home);
    }
    return updated;
  }

  remove(id: TriggerId): void {
    this.deps.core.deleteTrigger(id);
  }

  /** What the trigger does, now, because somebody asks for it. The Hub has no say in that, and no due time is used up. */
  runNow(id: TriggerId): { threadId: ThreadId; runId: RunId } {
    const { core } = this.deps;
    const { name, say, threadId } = this.require(id);
    if (!say.trim()) throw badRequest("This one only passes on what happens. There is nothing to do without an event.");
    if (core.threads.require(threadId).status === "archived") core.unarchiveThread(threadId);
    const { message, runId } = core.sendToThread(threadId, {
      content: say, authorType: "system", authorId: id, authorName: name, delivery: "followup", triggerId: id,
    });
    return { threadId: message.threadId, runId: runId! };
  }

  /** The computer that still considers itself home (an unacked old home wins until it hears of the move). */
  private effectiveHome(trigger: Trigger): PodId {
    const { core } = this.deps;
    const h = handoverOf(core, trigger.id);
    if (h && !h.ackAt && isRegistered(core, h.from)) return h.from;
    return homeOf(core, trigger);
  }

  /** Record a two-phase handoff without a Hub so the new home waits until the old home acknowledges the move. */
  private noteHomeChange(trigger: Trigger, oldHome: PodId): void {
    const { core, desk } = this.deps;
    if (desk.hubSetUp()) return;
    const newHome = homeOf(core, trigger);
    const now = core.clock().toISOString();
    if (newHome === oldHome) {
      const h = handoverOf(core, trigger.id);
      if (h && !h.ackAt) core.settings.set(handoverKey(trigger.id), { ...h, ackAt: now });
      return;
    }
    if (oldHome === core.podId || !isRegistered(core, oldHome)) {
      core.settings.set(handoverKey(trigger.id), { from: oldHome, to: newHome, at: now, ackAt: now });
    } else {
      core.settings.set(handoverKey(trigger.id), { from: oldHome, to: newHome, at: now });
    }
  }

  /**
   * Without a Hub the home computer starts what is due and asks nobody. Plain edits never move the home while it is
   * still registered; moving it on purpose while the present home is registered but unreachable is refused. When the old
   * home is no longer registered, the home moves to where the change is made.
   */
  private homeForSave(known: Trigger, threadId: ThreadId, runOn: RunOn | null | undefined, home: PodId): PodId | undefined {
    const { core, desk } = this.deps;
    if (desk.hubSetUp()) return undefined;
    const moving = threadId !== known.threadId || runOn !== undefined;
    if (!isRegistered(core, home)) return core.podId;
    if (!moving) return homeOf(core, known);
    this.requireReachableHome(home);
    return undefined;
  }

  private requireReachableHome(home: PodId): void {
    const { core } = this.deps;
    if (isThere(core, home) || !isRegistered(core, home)) return;
    const name = core.podName(home) ?? home;
    throw badRequest(`This schedule runs on ${name}, which cannot be reached right now. Switch ${name} on, or remove it from Helm before moving it.`);
  }

  private require(id: TriggerId): Trigger {
    const trigger = this.deps.core.getTrigger(id);
    if (!trigger || trigger.deletedAt) throw notFound("trigger", id);
    return trigger;
  }

  private view(trigger: Trigger): TriggerView {
    const { core } = this.deps;
    const thread = core.getThread(trigger.threadId);
    const runOn = thread && runOnOf(thread);
    // Without the turns that another one took up. And of a turn and the line for the due times before it, which are
    // written in the same moment, the turn.
    const [newest, other] = core.runs.list({ triggerId: trigger.id, limit: MAX_JOINED_MESSAGES + 2 }).items.filter((run) => run.summary !== RUN_TAKEN_UP_SUMMARY);
    const lastRun = newest?.dueAt && other?.dueAt && other.dueAt > newest.dueAt ? other : newest;
    let next: string | undefined;
    let waits = this.clock.waitsFor(trigger);
    try {
      next = trigger.enabled ? nextDue(trigger.when, core.clock())?.toISOString() : undefined;
    } catch (e) {
      waits = `This computer can not read the time: ${errorMessage(e)}`;
    }
    return { ...trigger, inWords: whenInWords(trigger.when), ...(next && { next }), ...(runOn && { runOn }), ...(waits && { waits }), ...(lastRun && { lastRun }) };
  }
}
