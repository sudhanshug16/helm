import type { HelmCore } from "@helm/core";
import type { ConnectorConfig, ConnectorStatus } from "@helm/protocol";
import { SecretStore } from "../../secrets";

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
