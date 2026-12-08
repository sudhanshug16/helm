import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { isNewerVersion, newId, type ClientUpdateRegistration, type MeshUpdateStatus, type PodUpdateState, type UpdateClientCommand, type UpdatePhase } from "@helm/protocol";
import pkg from "../../package.json";

type DesktopInfo = { version: string; os: string; arch: string; canSelfUpdate: boolean };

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

function platform(info: DesktopInfo): string {
  const os = info.os === "macos" ? "darwin" : info.os === "windows" ? "win32" : info.os;
  const arch = info.arch === "aarch64" ? "arm64" : info.arch === "x86_64" ? "x64" : info.arch;
  return `${os}-${arch}`;
}

export const desktopUpdates: DesktopUpdateRuntime = {
  async describe() {
    const common = { clientId: clientId(), version: pkg.version, platform: "web", canSelfUpdate: false };
    if (!isTauri()) return { ...common, clientKind: "web" };
    try {
      const native = await invoke<DesktopInfo>("get_desktop_client_info");
      return { ...common, clientKind: "desktop", version: native.version, platform: platform(native), canSelfUpdate: native.canSelfUpdate };
    } catch {
      return { ...common, clientKind: "desktop", platform: "unknown" };
    }
  },
  async install(command, client, onProgress) {
    const asset = command.assets.find((item) => item.platform === client.platform);
    if (!asset) throw new Error("The release has no installer for this Desktop platform.");
    let unlisten: (() => void) | undefined;
    if (isTauri() && onProgress) {
      try {
        unlisten = await listen<ClientUpdateProgress>("helm-client-update-progress", (event) => onProgress(event.payload));
      } catch {
        // Progress events are best-effort; the update command still runs cleanly without them.
      }
    }
    try {
      await invoke("apply_desktop_self_update", {
        version: command.targetVersion, assetUrl: asset.url, sha256SumsUrl: command.sha256SumsUrl, assetName: asset.name,
      });
    } finally {
      unlisten?.();
    }
  },
};

export function canUpdateClient(status: MeshUpdateStatus, client: ClientUpdateRegistration): boolean {
  return client.canSelfUpdate && isNewerVersion(status.latestVersion, client.version) &&
    (status.desktopPlatforms?.includes(client.platform) ?? true);
}

export function mergePodUpdate(status: MeshUpdateStatus, pod: PodUpdateState): MeshUpdateStatus {
  const previous = status.pods.find((item) => item.podId === pod.podId);
  const pods = previous ? status.pods.map((item) => item.podId === pod.podId ? pod : item) : [...status.pods, pod];
  return { ...status, pods };
}
