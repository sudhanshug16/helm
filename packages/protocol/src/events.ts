import { z } from "zod";
import { globMatch, JsonObject, Timestamp } from "./common";
import { AgentId, ConnectorId, EventId, RuleId } from "./ids";

export const EventSource = z.enum([
  "slack",
  "github",
  "webhook",
  "cron",
  "android_notification",
  "android_sms",
  "internal",
]);
export type EventSource = z.infer<typeof EventSource>;

export const InboundEventStatus = z.enum(["pending", "routed", "filtered", "failed"]);
export type InboundEventStatus = z.infer<typeof InboundEventStatus>;

export const InboundEvent = z.object({
  id: EventId,
  /** Source-native idempotency key (e.g. Slack `event_id`, GitHub delivery id). */
  dedupeKey: z.string().min(1),
  source: EventSource,
  connectorId: ConnectorId,
  actorId: z.string(),
  actorName: z.string(),
  isOwner: z.boolean(),
  /** Slack channel, `owner/repo`, phone number, cron name, ... */
  channelOrRepo: z.string(),
  summary: z.string(),
  payload: JsonObject.default({}),
  receivedAt: Timestamp,
  routedRoleId: AgentId.optional(),
  status: InboundEventStatus.default("pending"),
});
export type InboundEvent = z.infer<typeof InboundEvent>;

export const RoutingAction = z.enum(["wake_role", "create_task", "ignore"]);
export type RoutingAction = z.infer<typeof RoutingAction>;

export const EventRoutingRule = z.object({
  id: RuleId,
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  source: EventSource,
  /**
   * Glob over `"<channelOrRepo>:<summary>"`. E.g. `#support:**`, `acme/api:**`.
   * `**` matches all events from the source.
   */
  matchPattern: z.string().min(1),
  targetRoleId: AgentId,
  action: RoutingAction,
  /** Higher priority rules are evaluated first. */
  priority: z.number().int().default(0),
});
export type EventRoutingRule = z.infer<typeof EventRoutingRule>;

/** Pick the highest-priority enabled rule matching an event, or undefined. */
export function routeEvent(
  rules: readonly EventRoutingRule[],
  event: Pick<InboundEvent, "source" | "channelOrRepo" | "summary">,
): EventRoutingRule | undefined {
  const subject = `${event.channelOrRepo}:${event.summary}`;
  return [...rules]
    .filter((r) => r.enabled && r.source === event.source)
    .sort((a, b) => b.priority - a.priority)
    .find((r) => globMatch(r.matchPattern, subject));
}

export const ConnectorKind = z.enum(["slack", "github", "webhook", "cron", "android"]);
export type ConnectorKind = z.infer<typeof ConnectorKind>;

export const ConnectorStatus = z.enum(["connected", "connecting", "disconnected", "error", "disabled"]);
export type ConnectorStatus = z.infer<typeof ConnectorStatus>;

export const ConnectorConfig = z.object({
  id: ConnectorId,
  kind: ConnectorKind,
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  /** Connector-specific settings. Secrets are referenced (`env:` / `secret:`), never inlined. */
  config: JsonObject.default({}),
  status: ConnectorStatus.default("disconnected"),
  statusMessage: z.string().optional(),
  lastEventAt: Timestamp.optional(),
});
export type ConnectorConfig = z.infer<typeof ConnectorConfig>;
