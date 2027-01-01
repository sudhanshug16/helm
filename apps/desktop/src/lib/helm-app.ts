/**
 * Helm's pages in Ardia: talks to the Helm app on this computer through the page's own helmd (`/api/desktop/call`).
 * Only settings and a few visible actions, never a capture: see `DESKTOP_CALLS` in `@helm/protocol`.
 */
import { useEffect } from "react";
import { APP_KEY_HEADER, type DesktopCall, type DiagLogEntry, type DictationHotkey, type MicrophoneChoice, type SavedRecording } from "@helm/protocol";
import { create } from "zustand";
import { isBrowserTab } from "./browser-tab-flag";
import type { OsPermissionKey, OsPermissionsSnapshot } from "./permissions";
import type { PointAskConfig } from "./point-context";

export interface DesktopCliInstallStatus {
  supported: boolean;
  installed: boolean;
  installedPath?: string;
  linkedPaths: string[];
  binaryPath?: string;
  inSystemPath: boolean;
  conflictPath?: string;
  detail?: string;
}

export interface DesktopShortcutRegistration {
  registered: boolean;
  shortcut: string;
  error?: string;
  /** `permission_denied` (Accessibility / Input Monitoring), `unsupported_platform`, `missing_helper`, … */
  errorCode?: string;
  ok?: boolean;
}

export interface DesktopReservedShortcut { label: string; shortcut: string }

export interface DesktopPointAskRegistration {
  ok: boolean;
  registered: boolean;
  shortcut: string;
  error?: string;
  errorCode?: string;
}

export interface DesktopTelemetryStatus {
  configured: boolean;
  enabled: boolean;
  active: boolean;
  environment: "development" | "production";
  release: string;
}

export type DesktopProcessKind = "main" | "gpu" | "network" | "shell" | "hud" | "renderer" | "utility";

export interface DesktopProcessMemoryEntry {
  pid: number;
  kind: DesktopProcessKind;
  type: string;
  label: string;
  redactedLabel: string;
  memoryMB: number;
  cpuPercent?: number;
  webContentsCount?: number;
}

export interface DesktopMemorySnapshot {
  capturedAt: string;
  totalMB: number;
  mainMB: number;
  gpuMB: number;
  rendererMB: number;
  processCount: number;
  rendererCount: number;
  processes: DesktopProcessMemoryEntry[];
}

/** `diagnostics.get`: the Helm app's half of the 1-click Diagnostics bundle (already redacted). */
export interface DesktopDiagnosticsBundle {
  generatedAt: string;
  appVersion: string;
  electronVersion?: string;
  chromeVersion?: string;
  platform: string;
  arch: string;
  osRelease?: string;
  osPermissions: OsPermissionsSnapshot | null;
  memory?: DesktopMemorySnapshot | null;
  logDir: string | null;
  mainEntries: DiagLogEntry[];
}

export interface HelmAppStatus { version: string; platform: string }
interface HelmAppState { state: "checking" | "ready" | "offline"; status?: HelmAppStatus; problem?: string }
export const useHelmApp = create<HelmAppState>(() => ({ state: "checking" }));

let key: Promise<string> | undefined;
/** The key the Helm app left with its plugin in Ardia; the plugin hands it to this page only. Never stored here. */
function appKey(): Promise<string> {
  key ??= new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => done(new Error("Turn Helm on in Ardia's Settings › Plugins, then reload this page.")), 3000);
    const hear = (event: MessageEvent) => {
      if (event.source !== window || event.origin !== window.location.origin || typeof event.data?.helmAppKey !== "string") return;
      if (event.data.helmAppKey) done(event.data.helmAppKey);
      else done(new Error("Open the Helm app and add Helm to Ardia."));
    };
    const done = (result: string | Error) => {
      clearTimeout(timer);
      window.removeEventListener("message", hear);
      if (typeof result === "string") resolve(result);
      else { key = undefined; reject(result); }
    };
    window.addEventListener("message", hear);
    window.postMessage("helm-app-key?", window.location.origin);
  });
  return key;
}

export async function callApp<T>(method: DesktopCall, params: unknown = {}): Promise<T> {
  const answer = await fetch("/api/desktop/call", {
    method: "POST", headers: { "content-type": "application/json", [APP_KEY_HEADER]: await appKey() }, body: JSON.stringify({ method, params }),
  });
  const body = await answer.json().catch(() => ({})) as { result?: T; error?: string };
  if (!answer.ok) throw new Error(body.error || "The Helm app did not answer.");
  return body.result as T;
}

export async function refreshHelmApp(): Promise<void> {
  try {
    useHelmApp.setState({ state: "ready", status: await callApp<HelmAppStatus>("app.status"), problem: undefined });
  } catch (error) {
    key = undefined;
    useHelmApp.setState({ state: "offline", problem: error instanceof Error ? error.message : String(error) });
  }
}

/** Keep the app's state fresh while a settings page is on screen. */
export function useHelmAppLink(): void {
  useEffect(() => {
    if (!isBrowserTab()) return;
    const check = () => { if (document.visibilityState === "visible") void refreshHelmApp(); };
    check();
    const timer = setInterval(check, 5000);
    document.addEventListener("visibilitychange", check);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", check); };
  }, []);
}

/** The app's macOS permissions. Web pages ask Ardia for theirs. */
export const appPermissions = {
  get: () => callApp<OsPermissionsSnapshot>("permissions.get"),
  request: (kind: OsPermissionKey) => callApp<OsPermissionsSnapshot>("permissions.request", { kind }),
  openSettings: (kind: OsPermissionKey) => callApp<boolean>("permissions.openSettings", { kind }),
};
export const appDictationHotkey = () => callApp<DictationHotkey>("dictation.hotkey");
export const appDictationSync = () => callApp<DesktopShortcutRegistration | null>("dictation.sync").then((value) => value ?? undefined);
export type AppPointAsk = { config: PointAskConfig; registration: DesktopPointAskRegistration | null };
export const appPointAsk = {
  get: () => callApp<AppPointAsk>("pointAsk.get"),
  set: (config: PointAskConfig) => callApp<AppPointAsk>("pointAsk.set", { enabled: config.enabled, shortcut: config.shortcut }),
  start: () => callApp<{ ok: boolean; error?: string }>("pointAsk.start"),
};

/** Keep the app's hotkeys quiet while a new one is pressed in this page. Returns the way to end it; a closed tab ends it too. */
export function holdAppHotkeys(): () => void {
  const say = (on: boolean) => callApp("hotkeys.pause", { on }).catch(() => {});
  let last = say(true);
  const timer = setInterval(() => { last = say(true); }, 4000);
  return () => { clearInterval(timer); void last.then(() => say(false)); };
}
export const appClips = {
  /** Only opens the app's recorder panel; the person starts the recording there. */
  openRecorder: () => callApp<{ recording: boolean }>("recorder.open"),
  export: (input: { id: string; format: "webm" | "mp4"; trimStartMs?: number; trimEndMs?: number }) => callApp<{ ok: true }>("clips.export", input),
};
export const appRecordings = {
  list: () => callApp<SavedRecording[]>("recordings.list"),
  /** Returns at once; the list says `busy` until it is done. */
  retry: (id: string) => callApp<{ ok: true }>("recordings.retry", { id }),
  remove: (id: string) => callApp<{ ok: true }>("recordings.delete", { id }),
};
export const appMicrophone = {
  get: () => callApp<MicrophoneChoice>("microphone.get"),
  set: (choice: { deviceId: string | null } | { setup: string }) => callApp<MicrophoneChoice>("microphone.set", choice),
  name: (name: string, deviceId: string) => callApp<MicrophoneChoice>("microphone.name", { name, deviceId }),
  forget: (setup: string) => callApp<MicrophoneChoice>("microphone.forget", { setup }),
};
export const appTelemetry = {
  get: () => callApp<DesktopTelemetryStatus>("telemetry.get"),
  set: (enabled: boolean) => callApp<DesktopTelemetryStatus>("telemetry.set", { enabled }),
};
/** The app's part of the diagnostics bundle. */
export const appDiagnostics = () => callApp<DesktopDiagnosticsBundle>("diagnostics.get");
/** Ardia's own settings. A page can't open them, and to a plugin `ardia://settings` is Chromium's page. */
export const openBrowserSettings = () => callApp<{ ok: true }>("browserSettings.open");
export const openAppCloudFolder = () => callApp<{ ok: true }>("cloudFolder.open");
