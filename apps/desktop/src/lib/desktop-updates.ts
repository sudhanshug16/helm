import { isNewerVersion, newId, type ClientUpdateRegistration, type MeshUpdateStatus, type PodUpdateState, type UpdateClientCommand, type UpdatePhase } from "@helm/protocol";
import pkg from "../../package.json";

export interface ClientUpdateProgress {
  phase: UpdatePhase;
  progressPercent?: number;
  detail?: string;
}

export interface DesktopUpdateRuntime {
  describe(): Promise<ClientUpdateRegistration>;
  install(command: UpdateClientCommand, client: ClientUpdateRegistration, onProgress?: (progress: ClientUpdateProgress) => void): Promise<void>;
}

let id: string | undefined;
function clientId(): string {
  if (id) return id;
  const key = "helm.update-client-id";
  try {
    id = localStorage.getItem(key) ?? newId("command");
    localStorage.setItem(key, id);
  } catch {
    id ??= newId("command");
  }
  return id;
}

export const desktopUpdates: DesktopUpdateRuntime = {
  async describe() {
    return { clientId: clientId(), clientKind: "web", version: pkg.version, platform: "web", canSelfUpdate: false };
  },
  async install() {
    throw new Error("Desktop updates are handled by the Helm app.");
  },
};

export const UPDATE_STALE_MS = 5 * 60_000;

export function isUpdateStale(checkedAt: string | undefined, now = Date.now(), maxAgeMs = UPDATE_STALE_MS): boolean {
  if (!checkedAt) return true;
  const time = Date.parse(checkedAt);
  return !Number.isFinite(time) || now - time >= maxAgeMs;
}

export function canUpdateClient(status: MeshUpdateStatus, client: ClientUpdateRegistration): boolean {
  return client.canSelfUpdate && isNewerVersion(status.latestVersion, client.version) &&
    (status.desktopPlatforms?.includes(client.platform) ?? true);
}

export function mergePodUpdate(status: MeshUpdateStatus, pod: PodUpdateState): MeshUpdateStatus {
  const previous = status.pods.find((item) => item.podId === pod.podId);
  const pods = previous ? status.pods.map((item) => item.podId === pod.podId ? pod : item) : [...status.pods, pod];
  return { ...status, pods };
}
