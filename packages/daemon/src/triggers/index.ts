import { badRequest, MAX_JOINED_MESSAGES, notFound } from "@helm/core";
import { checkWhen, newId, nextDue, RUN_TAKEN_UP_SUMMARY, runOnOf, ThreadId, whenInWords, type PodId, type RunId, type RunOn, type Trigger, type TriggerId, type TriggerInput, type TriggerView, type When } from "@helm/protocol";
import { errorMessage } from "../util/log";
import { homeOf, isThere, TriggerClock, type ClockDeps } from "./clock";
import type { Desk } from "./desk";

export type { Desk };

function sameWhen(a: When, b: When): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "repeat" && b.kind === "repeat") return a.cron === b.cron && a.timezone === b.timezone;
  if (a.kind === "once" && b.kind === "once") return a.at === b.at && a.timezone === b.timezone;
  return a.kind === "event" && b.kind === "event" && a.topic === b.topic && a.about.length === b.about.length && a.about.every((v, i) => v === b.about[i]);
}

/** The chat that a trigger has for itself carries the id of the trigger, which is how one knows it. */
const ownThread = (id: TriggerId): ThreadId => ThreadId.parse(`thr_${id.slice("trg_".length)}`);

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
    let threadId = input.threadId ?? known?.threadId ?? own;
    if (runOn !== undefined && threadId !== own) {
      const chat = runOnOf(core.threads.require(threadId));
      if (chat?.podId !== runOn?.podId || chat?.only !== runOn?.only) threadId = own;
    }
    // Read before the chat is given another computer.
    const homePodId = known && this.homeThatStays(known, threadId, runOn);
    if (threadId === own && !core.getThread(own)) core.createThread({ id: own, title: input.name ?? known?.name ?? "" });
    if (runOn !== undefined && threadId === own) core.setThreadPod(own, runOn?.podId ?? null, runOn?.only);
    const trigger = core.saveTrigger({ ...input, id, threadId, homePodId });
    if (threadId === own && !core.threads.require(own).title) core.retitleThread(own, trigger.name);
    return this.view(trigger);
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

  /**
   * Without a Hub the home computer starts what is due and asks nobody. If it does not know that the home has moved, both
   * start it. So another name, other words or another time never move it, and another chat or order only while it is there.
   * Only a chat that is kept on one computer is at home there, whatever this says. `undefined`: where the chat's messages go.
   */
  private homeThatStays(known: Trigger, threadId: ThreadId, runOn: RunOn | null | undefined): PodId | undefined {
    const { core, desk } = this.deps;
    if (desk.hubSetUp()) return undefined;
    const home = homeOf(core, known);
    const chat = core.getThread(known.threadId);
    const elsewhere = runOn ? runOn.podId !== home : runOn === null && !!chat && !!runOnOf(chat);
    return (threadId !== known.threadId || elsewhere) && isThere(core, home) ? undefined : home;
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
