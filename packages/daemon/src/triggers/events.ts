import type { HelmCore } from "@helm/core";
import type { RunId, ThreadId, ThreadLink } from "@helm/protocol";
import type { Logger } from "../util/log";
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
}

/** The one way in for events. */
export class TriggerEvents {
  constructor(protected readonly deps: { core: HelmCore; desk: Desk; logger: Logger }) {}

  /** Start every trigger that waits for it. `notIn`: chats that were told already because they are linked. */
  offer(_event: TriggerEvent, _notIn?: ReadonlySet<ThreadId>): RunId[] {
    return [];
  }

  /** For a linked chat: the same message and turn, without a trigger. */
  tell(_link: ThreadLink, _event: TriggerEvent, _wake?: boolean): RunId | undefined {
    return undefined;
  }
}
