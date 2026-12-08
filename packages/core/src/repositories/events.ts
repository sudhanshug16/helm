import {
  ConnectorConfig,
  EventRoutingRule,
  EventSource as EventSourceSchema,
  DEFAULT_CATCH_ALL_PRIORITY,
  DEFAULT_CATCH_ALL_RULE_ID,
  matchRoutingRule,
  newId,
  type AgentId,
  type ConnectorId,
  type ConnectorKind,
  type ConnectorStatus,
  type EventId,
  type EventSource,
  type InboundEvent,
  type InboundEventStatus,
  type ProjectId,
  type RoutingAction,
  type RoutingSource,
  type RuleId,
  type Task,
} from "@helm/protocol";
import type { SqlParam } from "../db/database";
import { badRequest, notFound } from "../util/errors";
import { compact, decodeCursor, opt, pageResult, parseJson, toJson } from "../util/rows";
import { nowOf, type CoreContext } from "./context";

interface EventRow {
  id: string;
  source: string;
  connector_id: string;
  dedupe_key: string;
  actor_id: string;
  actor_name: string;
  is_owner: number;
  channel_or_repo: string;
  summary: string;
  payload_json: string;
  received_at: string;
  routed_role_id: string | null;
  routed_rule_id: string | null;
  created_task_id: string | null;
  status: string;
}

interface RuleRow {
  id: string;
  name: string;
  enabled: number;
  source: string;
  match_pattern: string;
  target_role_id: string;
  project_id: string | null;
  action: string;
  priority: number;
  deleted_at: string | null;
}

interface ConnectorRow {
  id: string;
  kind: string;
  name: string;
  enabled: number;
  config_json: string;
  status: string;
  status_message: string | null;
  last_event_at: string | null;
  deleted_at: string | null;
}

const eventFromRow = (r: EventRow): InboundEvent =>
  compact({
    id: r.id as EventId,
    dedupeKey: r.dedupe_key,
    source: r.source as EventSource,
    connectorId: r.connector_id as ConnectorId,
    actorId: r.actor_id,
    actorName: r.actor_name,
    isOwner: r.is_owner === 1,
    channelOrRepo: r.channel_or_repo,
    summary: r.summary,
    payload: parseJson<Record<string, unknown>>(r.payload_json, {}),
    receivedAt: r.received_at,
    routedRoleId: opt(r.routed_role_id) as AgentId | undefined,
    status: r.status as InboundEventStatus,
  });

const ruleFromRow = (r: RuleRow): EventRoutingRule => ({
  id: r.id as RuleId,
  name: r.name,
  enabled: r.enabled === 1,
  source: r.source as RoutingSource,
  matchPattern: r.match_pattern,
  targetRoleId: r.target_role_id as AgentId,
  ...(r.project_id ? { projectId: r.project_id as ProjectId } : {}),
  action: r.action as RoutingAction,
  priority: r.priority,
});

const SELECT_CONNECTOR = `SELECT c.id, c.kind, c.name, c.enabled, c.config_json, c.last_event_at,
  CASE WHEN c.enabled = 0 THEN 'disabled'
       WHEN l.status IS NOT NULL THEN l.status
       WHEN c.kind IN ('slack', 'github') THEN 'disconnected'
       ELSE c.status END AS status,
  CASE WHEN l.status IS NOT NULL THEN l.status_message
       WHEN c.kind NOT IN ('slack', 'github') THEN c.status_message END AS status_message
  FROM connectors AS c LEFT JOIN local_connector_status AS l ON l.connector_id = c.id`;

const connectorFromRow = (r: ConnectorRow): ConnectorConfig =>
  compact({
    id: r.id as ConnectorId,
    kind: r.kind as ConnectorKind,
    name: r.name,
    enabled: r.enabled === 1,
    config: parseJson<Record<string, unknown>>(r.config_json, {}),
    status: r.status as ConnectorStatus,
    statusMessage: opt(r.status_message),
    lastEventAt: opt(r.last_event_at),
  });

export interface IngestEventInput {
  dedupeKey: string;
  source: EventSource;
  connectorId: string;
  actorId?: string;
  actorName?: string;
  isOwner?: boolean;
  channelOrRepo?: string;
  summary?: string;
  payload?: Record<string, unknown>;
  receivedAt?: string;
}

export interface IngestEventResult {
  event: InboundEvent;
  /** True when this (source, connector, dedupeKey) was already ingested; nothing else happened. */
  duplicate: boolean;
  rule?: EventRoutingRule;
  /** Task created or updated by routing. */
  task?: Task;
}

/** Side effects of routing, provided by HelmCore. */
export interface EventEffects {
  routeTask(event: InboundEvent, rule?: EventRoutingRule): Task | undefined;
  recordEpisode(event: InboundEvent): void;
}

/** Secrets must be references (`env:` / `secret:`), never inlined in connector config. */
const SECRETISH_KEY = /(token|secret|password|api[_-]?key|private[_-]?key|signing[_-]?key)$/i;
function assertNoInlineSecrets(config: Record<string, unknown>, path = "config"): void {
  for (const [k, v] of Object.entries(config)) {
    if (typeof v === "string" && SECRETISH_KEY.test(k) && !/^(env|secret):[\w./-]+$/.test(v)) {
      throw badRequest(`${path}.${k} must be an env:VAR or secret:ref reference, not an inline secret`);
    }
    if (v && typeof v === "object" && !Array.isArray(v)) assertNoInlineSecrets(v as Record<string, unknown>, `${path}.${k}`);
  }
}

export class EventRepository {
  constructor(
    private readonly ctx: CoreContext,
    private readonly effects: EventEffects,
  ) {}

  /* ------------------------------- inbox --------------------------------- */

  /**
   * Ingest an inbound event exactly once per `(source, connectorId, dedupeKey)`,
   * route it with the deterministic `matchRoutingRule`, and apply the rule's action —
   * all in one transaction.
   */
  ingest(input: IngestEventInput): IngestEventResult {
    const source = EventSourceSchema.parse(input.source);
    if (!input.dedupeKey) throw badRequest("dedupeKey is required");
    return this.ctx.db.tx(() => {
      const existing = this.ctx.db.get<EventRow>(
        "SELECT * FROM event_inbox WHERE source = ? AND connector_id = ? AND dedupe_key = ?",
        source,
        input.connectorId,
        input.dedupeKey,
      );
      if (existing) return { event: eventFromRow(existing), duplicate: true };

      const id = newId("event");
      const receivedAt = input.receivedAt ?? nowOf(this.ctx);
      const draft = {
        source,
        channelOrRepo: input.channelOrRepo ?? "",
        summary: input.summary ?? "",
      };
      // Rules pointing at a deleted agent can't wake anyone; skip them so the next rule (or Pending) applies.
      const live = this.listRules().rules.filter((r) => r.action === "ignore" || this.roleIsLive(r.targetRoleId));
      const rule = matchRoutingRule(live, draft);
      const status: InboundEventStatus = rule ? (rule.action === "ignore" ? "filtered" : "routed") : "pending";
      this.ctx.db.run(
        `INSERT INTO event_inbox (id, source, connector_id, dedupe_key, actor_id, actor_name, is_owner, channel_or_repo,
           summary, payload_json, received_at, routed_role_id, routed_rule_id, created_task_id, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        id,
        source,
        input.connectorId,
        input.dedupeKey,
        input.actorId ?? "",
        input.actorName ?? "",
        input.isOwner ? 1 : 0,
        draft.channelOrRepo,
        draft.summary,
        toJson(input.payload ?? {}),
        receivedAt,
        rule && rule.action !== "ignore" ? rule.targetRoleId : null,
        rule?.id ?? null,
        status,
      );
      if (this.ctx.db.get("SELECT 1 FROM connectors WHERE id = ?", input.connectorId)) {
        this.ctx.oplog.commit("connectors", input.connectorId, "patch", { last_event_at: receivedAt });
      }

      const event = this.getEvent(id) as InboundEvent;
      const task = this.effects.routeTask(event, rule);
      if (task) this.ctx.db.run("UPDATE event_inbox SET created_task_id = ? WHERE id = ?", task.id, id);
      if (status !== "filtered") this.effects.recordEpisode(event);
      return compact({ event, duplicate: false, rule, task });
    });
  }

  hasRecentInternalEvent(
    connectorId: ConnectorId,
    channelOrRepo: string,
    scope: { field: "agentId" | "podId"; key: string },
    since: string,
  ): boolean {
    return !!this.ctx.db.get(
      `SELECT 1 FROM event_inbox WHERE source = 'internal' AND connector_id = ?
       AND channel_or_repo = ? AND received_at > ? AND json_extract(payload_json, ?) = ? LIMIT 1`,
      connectorId, channelOrRepo, since, `$.${scope.field}`, scope.key,
    );
  }

  getEvent(id: string): InboundEvent | undefined {
    const r = this.ctx.db.get<EventRow>("SELECT * FROM event_inbox WHERE id = ?", id);
    return r ? eventFromRow(r) : undefined;
  }

  /** Task created or updated while routing an event, if any. */
  createdTaskId(eventId: string): string | undefined {
    return opt(this.ctx.db.get<{ created_task_id: string | null }>("SELECT created_task_id FROM event_inbox WHERE id = ?", eventId)?.created_task_id);
  }

  setEventStatus(id: string, status: InboundEventStatus, routedRoleId?: string): InboundEvent {
    if (!this.getEvent(id)) throw notFound("event", id);
    this.ctx.db.run(
      "UPDATE event_inbox SET status = ?, routed_role_id = COALESCE(?, routed_role_id) WHERE id = ?",
      status,
      routedRoleId ?? null,
      id,
    );
    return this.getEvent(id) as InboundEvent;
  }

  list(q: { source?: EventSource; status?: InboundEventStatus; limit?: number; cursor?: string } = {}): {
    items: InboundEvent[];
    nextCursor?: string;
  } {
    const limit = q.limit ?? 50;
    const offset = decodeCursor(q.cursor);
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (q.source) (where.push("source = ?"), params.push(q.source));
    if (q.status) (where.push("status = ?"), params.push(q.status));
    const rows = this.ctx.db.all<EventRow>(
      `SELECT * FROM event_inbox ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY received_at DESC, id DESC LIMIT ? OFFSET ?`,
      ...params,
      limit + 1,
      offset,
    );
    return pageResult(rows.map(eventFromRow), limit, offset);
  }

  /* ---------------------------- routing rules ---------------------------- */

  listRules(): { rules: EventRoutingRule[] } {
    return {
      rules: this.ctx.db
        .all<RuleRow>("SELECT * FROM event_routing_rules WHERE deleted_at IS NULL ORDER BY priority DESC, name, id")
        .map(ruleFromRow),
    };
  }

  getRule(id: string): EventRoutingRule | undefined {
    const r = this.ctx.db.get<RuleRow>("SELECT * FROM event_routing_rules WHERE id = ? AND deleted_at IS NULL", id);
    return r ? ruleFromRow(r) : undefined;
  }

  /** `routing.rules.upsert`. */
  upsertRule(input: { rule: Omit<EventRoutingRule, "id" | "enabled" | "priority"> & Partial<EventRoutingRule> }): {
    rule: EventRoutingRule;
  } {
    const rule = EventRoutingRule.parse({ ...input.rule, id: input.rule.id ?? newId("rule") });
    if (!this.ctx.db.get("SELECT 1 FROM agent_roles WHERE id = ? AND deleted_at IS NULL", rule.targetRoleId)) {
      throw notFound("agent role", rule.targetRoleId);
    }
    this.ctx.oplog.commit("event_routing_rules", rule.id, "upsert", {
      id: rule.id,
      name: rule.name,
      enabled: rule.enabled,
      source: rule.source,
      match_pattern: rule.matchPattern,
      target_role_id: rule.targetRoleId,
      action: rule.action,
      project_id: rule.projectId ?? null,
      priority: rule.priority,
      deleted_at: null,
    });
    return { rule: this.getRule(rule.id) as EventRoutingRule };
  }

  /** Whether a rule row ever existed under `id` (live, soft-deleted, or a replicated tombstone). */
  ruleEverExisted(id: string): boolean {
    return !!this.ctx.db.get("SELECT 1 FROM event_routing_rules WHERE id = ?", id) ||
      !!this.ctx.db.get("SELECT 1 FROM sync_entity_state WHERE entity_id = ?", id);
  }

  /** Seed the catch-all rule (`DEFAULT_CATCH_ALL_RULE_ID`) with a seed op; see `RoleRepository.seed`. */
  seedCatchAllRule(targetRoleId: AgentId): EventRoutingRule {
    this.ctx.oplog.commit("event_routing_rules", DEFAULT_CATCH_ALL_RULE_ID, "upsert", {
      id: DEFAULT_CATCH_ALL_RULE_ID,
      name: "Default catch-all",
      enabled: true,
      source: "all",
      match_pattern: "**",
      target_role_id: targetRoleId,
      action: "wake_role",
      priority: DEFAULT_CATCH_ALL_PRIORITY,
      deleted_at: null,
    }, { seed: true });
    return this.getRule(DEFAULT_CATCH_ALL_RULE_ID) as EventRoutingRule;
  }

  /** Point a live rule at another agent. */
  retargetRule(id: string, targetRoleId: AgentId): EventRoutingRule {
    if (!this.getRule(id)) throw notFound("routing rule", id);
    this.ctx.oplog.commit("event_routing_rules", id, "patch", { target_role_id: targetRoleId });
    return this.getRule(id) as EventRoutingRule;
  }

  private roleIsLive(id: string): boolean {
    return !!this.ctx.db.get("SELECT 1 FROM agent_roles WHERE id = ? AND deleted_at IS NULL", id);
  }

  deleteRule(id: string): void {
    if (!this.getRule(id)) throw notFound("routing rule", id);
    this.ctx.oplog.commit("event_routing_rules", id, "patch", { deleted_at: nowOf(this.ctx), enabled: false });
  }

  /* ------------------------------ connectors ----------------------------- */

  listConnectors(): { connectors: ConnectorConfig[] } {
    return {
      connectors: this.ctx.db
        .all<ConnectorRow>(`${SELECT_CONNECTOR} WHERE c.deleted_at IS NULL ORDER BY c.kind, c.name, c.id`)
        .map(connectorFromRow),
    };
  }

  getConnector(id: string): ConnectorConfig | undefined {
    const r = this.ctx.db.get<ConnectorRow>(`${SELECT_CONNECTOR} WHERE c.id = ? AND c.deleted_at IS NULL`, id);
    return r ? connectorFromRow(r) : undefined;
  }

  getConnectorByKind(kind: ConnectorKind, preferredName: string): ConnectorConfig | undefined {
    const row = this.ctx.db.get<ConnectorRow>(
      `${SELECT_CONNECTOR} WHERE c.kind = ? AND c.deleted_at IS NULL
       ORDER BY (c.name = ?) DESC, c.name, c.id LIMIT 1`, kind, preferredName,
    );
    return row ? connectorFromRow(row) : undefined;
  }

  hasConnectorKind(kind: ConnectorKind): boolean {
    return !!this.ctx.db.get("SELECT 1 FROM connectors WHERE kind = ? LIMIT 1", kind);
  }

  /** `connectors.upsert`. Rejects inline secrets in config. */
  upsertConnector(input: {
    connector: Omit<ConnectorConfig, "id" | "status" | "enabled" | "config"> & Partial<ConnectorConfig>;
  }): { connector: ConnectorConfig } {
    const existing = input.connector.id ? this.getConnector(input.connector.id) : undefined;
    const c = ConnectorConfig.parse({
      ...input.connector,
      id: input.connector.id ?? newId("connector"),
      status: input.connector.status ?? existing?.status ?? "disconnected",
    });
    assertNoInlineSecrets(c.config);
    this.ctx.oplog.commit("connectors", c.id, "upsert", {
      id: c.id,
      kind: c.kind,
      name: c.name,
      enabled: c.enabled,
      config_json: toJson(c.config),
      status: c.status,
      status_message: c.statusMessage ?? null,
      last_event_at: c.lastEventAt ?? existing?.lastEventAt ?? null,
      deleted_at: null,
    });
    return { connector: this.getConnector(c.id) as ConnectorConfig };
  }

  setConnectorStatus(id: string, status: ConnectorStatus, statusMessage?: string): ConnectorConfig {
    if (!this.getConnector(id)) throw notFound("connector", id);
    this.ctx.db.run(
      `INSERT INTO local_connector_status (connector_id, status, status_message) VALUES (?, ?, ?)
       ON CONFLICT(connector_id) DO UPDATE SET status = excluded.status, status_message = excluded.status_message`,
      id, status, statusMessage ?? null,
    );
    return this.getConnector(id) as ConnectorConfig;
  }

  deleteConnector(id: string): void {
    if (!this.getConnector(id)) throw notFound("connector", id);
    this.ctx.oplog.commit("connectors", id, "patch", { deleted_at: nowOf(this.ctx), enabled: false, status: "disabled" });
  }
}
