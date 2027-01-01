import { badRequest, notFound, type HelmCore } from "@helm/core";
import { checkWhen, newId, nextDue, runOnOf, ThreadId, whenInWords, type RunId, type Trigger, type TriggerId, type TriggerInput, type TriggerView } from "@helm/protocol";
import type { Logger } from "../util/log";
import type { Desk } from "./desk";

export type { Desk };

/** The chat that a trigger has for itself carries the id of the trigger, which is how one knows it. */
const ownThread = (id: TriggerId): ThreadId => ThreadId.parse(`thr_${id.slice("trg_".length)}`);

/** Schedules, reminders and events that start Helm: the one list, and the one clock. */
export class Triggers {
  constructor(private readonly deps: {
    core: HelmCore;
    desk: Desk;
    logger: Logger;
    /** A due time is done up to this late. */
    lateMs: number;
    /** Calls `fn` after `ms`; the result stops that. */
    after?: (ms: number, fn: () => void) => () => void;
  }) {}

  start(): void {}

  stop(): void {}

  /** Write the turns that are due. */
  async tick(): Promise<void> {}

  /** By next time, then by name. */
  list(): TriggerView[] {
    return this.deps.core.listTriggers().map((trigger) => this.view(trigger))
      .sort((a, b) => (a.next ?? "~").localeCompare(b.next ?? "~") || a.name.localeCompare(b.name));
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
    const wrong = input.when && checkWhen(input.when, core.clock());
    if (wrong) throw badRequest(wrong);
    if (!(input.say ?? known?.say)?.trim() && when.kind !== "event") throw badRequest("Say what Helm should do at that time.");

    const id = known?.id ?? newId("trigger");
    const own = ownThread(id);
    let threadId = input.threadId ?? known?.threadId ?? own;
    if (runOn !== undefined && threadId !== own) {
      const chat = runOnOf(core.threads.require(threadId));
      if (chat?.podId !== runOn?.podId || chat?.only !== runOn?.only) threadId = own;
    }
    if (threadId === own && !core.getThread(own)) core.createThread({ id: own, title: input.name ?? known?.name ?? "" });
    if (runOn !== undefined && threadId === own) core.setThreadPod(own, runOn?.podId ?? null, runOn?.only);
    const trigger = core.saveTrigger({ ...input, id, threadId });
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

  private require(id: TriggerId): Trigger {
    const trigger = this.deps.core.getTrigger(id);
    if (!trigger || trigger.deletedAt) throw notFound("trigger", id);
    return trigger;
  }

  private view(trigger: Trigger): TriggerView {
    const { core } = this.deps;
    const thread = core.getThread(trigger.threadId);
    const runOn = thread && runOnOf(thread);
    const next = trigger.enabled ? nextDue(trigger.when, core.clock())?.toISOString() : undefined;
    const [lastRun] = core.runs.list({ triggerId: trigger.id, limit: 1 }).items;
    return { ...trigger, inWords: whenInWords(trigger.when), ...(next && { next }), ...(runOn && { runOn }), ...(lastRun && { lastRun }) };
  }
}
