import type { HelmCore } from "@helm/core";
import type { ConnectorConfig, ConnectorId, ConnectorStatus } from "@helm/protocol";
import { SecretStore } from "../../secrets";

/** The same on every pod, so that two that were set up apart have one row of each after they sync. */
const CONNECTORS = {
  slack: { id: "conn_00000000000000000000000001", name: "Slack" },
  github: { id: "conn_00000000000000000000000002", name: "GitHub" },
  android: { id: "conn_00000000000000000000000004", name: "Android" },
} as const;

/** Write the connector's record the first time. One that the owner deleted stays deleted. */
export function seedConnector(core: HelmCore, kind: keyof typeof CONNECTORS, config: Record<string, unknown> = {}): void {
  if (core.events.hasConnectorKind(kind)) return;
  const { id, name } = CONNECTORS[kind];
  core.upsertConnector({ connector: { id: id as ConnectorId, kind, name, enabled: true, config } });
}

export function configString(connector: ConnectorConfig, key: string): string | undefined {
  const value = connector.config[key];
  return typeof value === "string" ? value : undefined;
}

export function connectorSecret(
  connector: ConnectorConfig, key: string, secrets: SecretStore, fallback?: string,
): string | undefined {
  const ref = connector.config[key];
  return (SecretStore.isRef(ref) ? secrets.resolveRef(ref) : undefined) ?? secrets.resolveMaybe(fallback);
}

export function publishConnectorStatus(core: HelmCore, connector: ConnectorConfig, status: ConnectorStatus, message?: string): void {
  const current = core.events.getConnector(connector.id);
  if (current && (current.status !== status || current.statusMessage !== message)) {
    core.setConnectorStatus(current.id, status, message);
  }
}
