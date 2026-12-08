import { z } from "zod";
import { globMatch, JsonObject, Timestamp } from "./common";
import { AgentId, ConnectorId, EventId, ProjectId, RuleId } from "./ids";

export const EventSource = z.enum([
  "slack",
  "github",
  "webhook",
  "cron",
  "android_notification",
  "android_sms",
  "internal",
  "board",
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

/**
 * What a routing rule listens to: one `EventSource`, or `"all"` for a
 * catch-all. Inbound events always carry a concrete `EventSource`.
 */
export const RoutingSource = z.union([z.literal("all"), EventSource]);
export type RoutingSource = z.infer<typeof RoutingSource>;

/** Deterministic id of the catch-all rule seeded with the Main agent (identical on every pod, so the mesh never duplicates it). */
export const DEFAULT_CATCH_ALL_RULE_ID = "rule_00000000000000000000000001" as RuleId;
/** The seeded catch-all sits below the default priority (0), so any user rule wins. */
export const DEFAULT_CATCH_ALL_PRIORITY = -100;

export const RoutingAction = z.enum(["wake_role", "create_task", "create_task_and_wake", "ignore"]);
export type RoutingAction = z.infer<typeof RoutingAction>;

export const EventRoutingRule = z.object({
  id: RuleId,
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  /** `"all"` matches every source except internal; a specific source beats `"all"` at equal priority. */
  source: RoutingSource,
  /**
   * Glob over `"<channelOrRepo>:<summary>"`. E.g. `#support:**`, `acme/api:**`.
   * `**` matches all events from the source.
   */
  matchPattern: z.string().min(1),
  targetRoleId: AgentId,
  projectId: ProjectId.optional(),
  action: RoutingAction,
  /** Higher priority rules are evaluated first. */
  priority: z.number().int().default(0),
});
export type EventRoutingRule = z.infer<typeof EventRoutingRule>;

/**
 * Pick the rule that routes an event, or undefined. Only enabled rules whose
 * `source` is the event's source or `"all"` are considered. Internal lifecycle
 * events require an explicit `"internal"` rule to avoid catch-all wake loops.
 * Higher priority wins, followed by source specificity, then input order.
 */
export function matchRoutingRule(
  rules: readonly EventRoutingRule[],
  event: Pick<InboundEvent, "source" | "channelOrRepo" | "summary">,
): EventRoutingRule | undefined {
  const subject = `${event.channelOrRepo}:${event.summary}`;
  const specificity = (r: EventRoutingRule) => (r.source === "all" ? 0 : 1);
  return rules
    .filter((r) => r.enabled && (r.source === event.source || (r.source === "all" && event.source !== "internal")))
    .sort((a, b) => b.priority - a.priority || specificity(b) - specificity(a))
    .find((r) => globMatch(r.matchPattern, subject));
}

/** @deprecated Use `matchRoutingRule`. */
export const routeEvent = matchRoutingRule;

export const ConnectorKind = z.enum(["slack", "github", "webhook", "cron", "android", "board", "internal"]);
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
