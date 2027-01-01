import {
  ConnectorConfig,
  ConnectorKind,
  newId,
  type ConnectorId,
  type ConnectorStatus,
} from "@helm/protocol";
import { badRequest, notFound } from "../util/errors";
import { compact, opt, parseJson, toJson } from "../util/rows";
import { nowOf, type CoreContext } from "./context";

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

const LIVE_CONNECTOR_KINDS = ConnectorKind.options.map((k) => `'${k}'`).join(", ");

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
  constructor(private readonly ctx: CoreContext) {}

  /* ------------------------------ connectors ----------------------------- */

  listConnectors(): { connectors: ConnectorConfig[] } {
    return {
      connectors: this.ctx.db
        .all<ConnectorRow>(
          `${SELECT_CONNECTOR} WHERE c.deleted_at IS NULL AND c.kind IN (${LIVE_CONNECTOR_KINDS}) ORDER BY c.kind, c.name, c.id`,
        )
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
