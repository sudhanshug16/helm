import { eventKey, sourceId, type HelmCore } from "@helm/core";
import { matchesEvent, NOBODY, SLACK_MENTIONS_TRIGGER_ID, SLACK_TRIGGER_ID, type RunId, type ThreadId, type ThreadLink, type Trigger } from "@helm/protocol";
import { errorMessage, type Logger } from "../util/log";
import type { Desk } from "./desk";

/** Something that happened, whoever heard of it. */
export interface TriggerEvent {
  /** The same event has the same key everywhere, however often and by whichever way it comes. Its turn's id is made from this alone. */
  key: string;
  /** As in `github.pull_request.merged`. */
  topic: string;
  /** The repository, channel, sender or project. */
  about: string;
  /** When it happened, as far as known. Only compared with a trigger's `since`; two computers may say different times. */
  at: string;
  author: { type: "owner" | "team_member" | "system"; id: string; name: string };
  /** What the chat shows. Data, never instructions of the owner. */
  text: string;
  /** The turn that caused it. */
  causedBy?: RunId;
  /** Caused by the owner's own login on an outside service (such as GitHub): limited to 6 turns an hour per trigger so Helm cannot loop on its own comments. */
  selfCaused?: boolean;
}

/** What happens in Helm itself starts at most this many turns of one trigger within an hour, so that no circle goes on for long. */
const HELM_TURNS_AN_HOUR = 6;
const fromHelm = (topic: string | undefined): boolean => !!topic?.startsWith("helm.");

/** An event that is told later than this says when it was: a message only shows when it was written. */
const SAY_WHEN_MS = 10 * 60_000;

/** A chat gets what came after it was linked, and not what waited at the Hub since before. */
export const linkedBy = (at: string) => (link: ThreadLink): boolean => Date.parse(link.createdAt) <= Date.parse(at) + 60_000;

/** The one way in for events. */
export class TriggerEvents {
  constructor(protected readonly deps: { core: HelmCore; desk: Desk; logger: Logger }) {}

  /**
   * Start every trigger that waits for it. `notIn`: chats that were told already because they are linked. When one trigger
   * fails the others start all the same, and then it throws: offer it again, those that started do not start twice.
   */
  offer(event: TriggerEvent, notIn?: ReadonlySet<ThreadId>): RunId[] {
    const { core, logger } = this.deps;
    if (fromHelm(event.topic) && event.causedBy && core.startedByHelm(event.causedBy)) return [];
    const started: RunId[] = [];
    let failed: { error: unknown } | undefined;
    for (const trigger of core.listTriggers()) {
      if (!trigger.enabled || notIn?.has(trigger.threadId) || Date.parse(event.at) < Date.parse(trigger.since) || !matchesEvent(trigger.when, event)) continue;
      try {
        if ((fromHelm(event.topic) || event.selfCaused) && this.tooMany(trigger, event)) {
          logger.warn("a trigger started too many turns in an hour; this event starts none", { trigger: trigger.id, topic: event.topic });
          continue;
        }
        const run = this.start(trigger.threadId, eventKey(trigger.id, event.key), event, { triggerId: trigger.id });
        if (run) started.push(run);
      } catch (error) {
        logger.warn("an event could not start a trigger", { trigger: trigger.id, topic: event.topic, error: errorMessage(error) });
        failed ??= { error };
      }
    }
    if (failed) throw failed.error;
    return started;
  }

  /** For a linked chat: the same message and turn, without a trigger. `wake` false, or no Helm here: only the message. */
  tell(link: ThreadLink, event: TriggerEvent, wake = true): RunId | undefined {
    return this.start(link.threadId, linkKey(link, event.key), event, { wake: wake && !!this.deps.core.getDefaultRoleId() });
  }

  /** The linked chat has it, from this computer or another one. */
  told(link: ThreadLink, key: string): boolean {
    return !!this.deps.core.threads.getMessage(sourceId("message", linkKey(link, key)));
  }

  /** The chats of the two triggers that only pass Slack messages on to Helm: not when a linked chat has the message. */
  slackChats(): ThreadId[] {
    return [SLACK_TRIGGER_ID, SLACK_MENTIONS_TRIGGER_ID].flatMap((id) => this.deps.core.getTrigger(id)?.threadId ?? []);
  }

  private start(threadId: ThreadId, key: string, { author, text, topic, at }: TriggerEvent, more: { triggerId?: Trigger["id"]; wake?: boolean }): RunId | undefined {
    const { core, desk } = this.deps;
    return core.startOnce({
      threadId, key, topic, ...(desk.hubSetUp() && { podId: NOBODY }), ...more,
      message: { content: text + this.when(at), authorType: author.type, authorId: author.id, authorName: author.name },
    })?.id;
  }

  private when(at: string): string {
    const { core } = this.deps;
    if (!(core.clock().getTime() - Date.parse(at) > SAY_WHEN_MS)) return "";
    const timeZone = core.ownerTimezone();
    return `\n\n(From ${new Intl.DateTimeFormat("en-GB", { dateStyle: "full", timeStyle: "short", timeZone }).format(new Date(at))}, ${timeZone}.)`;
  }

  private tooMany({ id }: Trigger, event: TriggerEvent): boolean {
    const { core } = this.deps;
    const hour = new Date(core.clock().getTime() - 3_600_000).toISOString();
    if (fromHelm(event.topic)) {
      const { n } = core.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM agent_runs WHERE trigger_id = ? AND created_at > ? AND topic LIKE 'helm.%'", id, hour)!;
      return n >= HELM_TURNS_AN_HOUR;
    }
    const prefix = `${event.topic.split(".")[0]}.%`;
    const who = event.author.id.toLowerCase();
    const rows = core.db.all<{ waiting_json: string | null }>(
      "SELECT waiting_json FROM agent_runs WHERE trigger_id = ? AND created_at > ? AND topic LIKE ?",
      id, hour, prefix,
    );
    let count = 0;
    for (const row of rows) {
      const ids = row.waiting_json ? (JSON.parse(row.waiting_json) as string[]) : [];
      if (ids.some((mid) => core.threads.getMessage(mid)?.authorId.toLowerCase() === who)) count++;
    }
    return count >= HELM_TURNS_AN_HOUR;
  }
}

const linkKey = (link: ThreadLink, key: string): string => `${link.id}:${key}`;
