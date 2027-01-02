import { z } from "zod";
import { AgentRun, RunOn } from "./agents";
import { Timestamp } from "./common";
import { PodId, ThreadId, TriggerId } from "./ids";
import { When } from "./when";

/** What starts Helm by itself: a time, a reminder or an event. It writes a message and a turn into its chat. */
export const Trigger = z.object({
  id: TriggerId,
  name: z.string().min(1).max(120),
  enabled: z.boolean(),
  when: When,
  /** What the agent should do, in the owner's words. Empty: the event speaks for itself (Slack). */
  say: z.string().max(16_000),
  threadId: ThreadId,
  /** Without a Hub only this computer starts it, unless the chat is kept on another one. Set at every save. */
  homePodId: PodId,
  /** Nothing before it counts. Set when it is made, switched on, or `when` changes. */
  since: Timestamp,
  /** True when created by an outside-event turn, until confirmed or edited by the owner. */
  fromOutside: z.boolean().optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  deletedAt: Timestamp.optional(),
});
export type Trigger = z.infer<typeof Trigger>;

/** Only the named fields change. Without `id` a new one: then `when` is needed, and `say` unless it is an event. */
export const TriggerInput = z.object({
  id: TriggerId.optional(),
  name: z.string().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
  when: When.optional(),
  say: z.string().max(16_000).optional(),
  /** The chat it belongs to. New trigger without it: a chat of its own. */
  threadId: ThreadId.optional(),
  /** `null`: the owner's order. */
  runOn: RunOn.nullable().optional(),
});
export type TriggerInput = z.infer<typeof TriggerInput>;

/** For lists. The sentences are made by helmd; screens show them as they are. */
export const TriggerView = Trigger.extend({
  inWords: z.string(),
  next: Timestamp.optional(),
  runOn: RunOn.optional(),
  /** "Waits for Helm Hub, which does not answer." or "Waits for studio-laptop, which does not answer." */
  waits: z.string().optional(),
  lastRun: AgentRun.optional(),
});
export type TriggerView = z.infer<typeof TriggerView>;

/** A proposed schedule parsed from natural language by Helm's agent, ready for one-press confirmation. */
export const TriggerDraft = z.object({
  name: z.string().min(1).max(120),
  when: When,
  say: z.string().max(16_000),
  inWords: z.string(),
  runOn: RunOn.optional(),
});
export type TriggerDraft = z.infer<typeof TriggerDraft>;
