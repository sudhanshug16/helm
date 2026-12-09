import { invoke, isTauri } from "@tauri-apps/api/core";
import { DEFAULT_DAEMON } from "./helm-client";

/**
 * Local engine: the `helmd` Helm Desktop bundles and manages on this computer.
 * Mirrors `LocalPodStatus` in `src-tauri/src/sidecar.rs`.
 */
export interface LocalPodStatus {
  /** A helmd binary is available to start (bundled beside the app, or a dev fallback). */
  bundled: boolean;
  /** helmd answers `GET /health` on 127.0.0.1:4242. */
  running: boolean;
  /** The running helmd was started (and will be stopped) by this app. */
  managed: boolean;
  url: string;
  pid?: number;
  binaryPath?: string;
  error?: string;
}

/** The Tauri bridge (injectable so tests can drive the store without Tauri). */
export interface LocalPodRuntime {
  /** False outside Tauri (browser, tests): nothing to start. */
  available(): boolean;
  status(): Promise<LocalPodStatus>;
  ensure(): Promise<LocalPodStatus>;
  stop(): Promise<LocalPodStatus>;
}

export const LOCAL_POD_URL = DEFAULT_DAEMON;
const AUTO_START_KEY = "helm.localPodAutoStart";

/** What the bridge reports when it is unavailable (browser / tests). */
export const unavailableLocalPod = (error = "The local engine is only available in Helm Desktop."): LocalPodStatus =>
  ({ bundled: false, running: false, managed: false, url: LOCAL_POD_URL, error });

function parseStatus(raw: unknown): LocalPodStatus {
  const input = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    bundled: input.bundled === true,
    running: input.running === true,
    managed: input.managed === true,
    url: typeof input.url === "string" && input.url ? input.url : LOCAL_POD_URL,
    ...(typeof input.pid === "number" && { pid: input.pid }),
    ...(typeof input.binaryPath === "string" && { binaryPath: input.binaryPath }),
    ...(typeof input.error === "string" && input.error && { error: input.error }),
  };
}

async function call(command: "local_pod_status" | "ensure_local_pod" | "stop_local_pod"): Promise<LocalPodStatus> {
  if (!isTauri()) return unavailableLocalPod();
  try {
    return parseStatus(await invoke<unknown>(command));
  } catch (error) {
    return unavailableLocalPod(error instanceof Error ? error.message : String(error));
  }
}

export const localPodStatus = () => call("local_pod_status");
export const ensureLocalPod = () => call("ensure_local_pod");
export const stopLocalPod = () => call("stop_local_pod");

export const tauriLocalPod: LocalPodRuntime = {
  available: () => isTauri(),
  status: localPodStatus,
  ensure: ensureLocalPod,
  stop: stopLocalPod,
};

/** "Start automatically when Helm opens" (default on). */
export function readLocalPodAutoStart(): boolean {
  try { return localStorage.getItem(AUTO_START_KEY) !== "off"; } catch { return true; }
}

export function saveLocalPodAutoStart(enabled: boolean) {
  try { localStorage.setItem(AUTO_START_KEY, enabled ? "on" : "off"); } catch { /* storage may be disabled */ }
}
