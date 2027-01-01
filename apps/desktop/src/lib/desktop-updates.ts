import type { AppUpdate } from "./desktop-bridge";
import { isNewerVersion, newId, type ClientUpdateRegistration, type MeshUpdateStatus, type PodUpdateState, type UpdateClientCommand, type UpdatePhase } from "@helm/protocol";
import pkg from "../../package.json";
import { getDesktopBridge, type DesktopClientInfo } from "./desktop-bridge";

type DesktopInfo = DesktopClientInfo;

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

/** `darwin-arm64`, `linux-x64` (Node names; Rust-style names from older builds map too). */
export function platform(info: Pick<DesktopInfo, "os" | "arch">): string {
  const os = info.os === "macos" ? "darwin" : info.os;
  const arch = info.arch === "aarch64" ? "arm64" : info.arch === "x86_64" ? "x64" : info.arch;
  return `${os}-${arch}`;
}

export const desktopUpdates: DesktopUpdateRuntime = {
  async describe() {
    const common = { clientId: clientId(), version: pkg.version, platform: "web", canSelfUpdate: false };
    const bridge = getDesktopBridge();
    if (!bridge) return { ...common, clientKind: "web" };
    try {
      const native = await bridge.updates.clientInfo();
      return { ...common, clientKind: "desktop", version: native.version, platform: platform(native), canSelfUpdate: native.canSelfUpdate };
    } catch {
      return { ...common, clientKind: "desktop", platform: "unknown" };
    }
  },
  async install(command, client, onProgress) {
    const asset = command.assets.find((item) => item.platform === client.platform);
    if (!asset) throw new Error("The release has no installer for this Desktop platform.");
    const bridge = getDesktopBridge();
    if (!bridge) throw new Error("Desktop updates are only available in Helm Desktop.");
    // Progress events are best-effort; the update still runs cleanly without them.
    const unlisten = onProgress ? bridge.updates.onProgress(onProgress) : undefined;
    try {
      await bridge.updates.apply({
        version: command.targetVersion, assetUrl: asset.url, sha256SumsUrl: command.sha256SumsUrl, assetName: asset.name,
      });
    } finally {
      unlisten?.();
    }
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

/** The update this app can put in by itself, if there is one. */
export function appUpdate({ updateStatus, updateClient, clientUpdating }: { updateStatus: MeshUpdateStatus | null; updateClient?: ClientUpdateRegistration; clientUpdating?: string }): AppUpdate | undefined {
  if (clientUpdating) return { version: clientUpdating, installing: true };
  if (!updateStatus?.latestVersion || !updateClient || !canUpdateClient(updateStatus, updateClient)) return undefined;
  return { version: updateStatus.latestVersion, installing: false };
}

export function mergePodUpdate(status: MeshUpdateStatus, pod: PodUpdateState): MeshUpdateStatus {
  const previous = status.pods.find((item) => item.podId === pod.podId);
  const pods = previous ? status.pods.map((item) => item.podId === pod.podId ? pod : item) : [...status.pods, pod];
  return { ...status, pods };
}
