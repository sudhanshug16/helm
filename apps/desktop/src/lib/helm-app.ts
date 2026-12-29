/**
 * Helm's pages in Ardia: talks to the Helm app on this computer through the page's own helmd (`/api/desktop/call`).
 * Only settings and a few visible actions, never a capture: see `DESKTOP_CALLS` in `@helm/protocol`.
 */
import { useEffect } from "react";
import { APP_KEY_HEADER, type DesktopCall } from "@helm/protocol";
import { create } from "zustand";
import { isBrowserTab } from "./browser-tab-flag";
import type { DesktopArdiaStatus, DesktopPermissionsApi, DesktopPointAskRegistration, DesktopShortcutRegistration } from "./desktop-bridge";
import type { OsPermissionsSnapshot } from "./permissions";
import type { PointAskConfig } from "./point-context";

export interface HelmAppStatus extends DesktopArdiaStatus { version: string; platform: string }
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

const os = async () => callApp<OsPermissionsSnapshot>("permissions.get");
/** The app's macOS permissions. Per-site rules belong to Helm's own browser, so they stay in its window. */
export const appPermissions: Pick<DesktopPermissionsApi, "getSnapshot" | "requestOs" | "openOsSettings"> = {
  getSnapshot: async () => ({ os: await os(), sites: [], activity: [] }) as unknown as Awaited<ReturnType<DesktopPermissionsApi["getSnapshot"]>>,
  requestOs: (kind) => callApp("permissions.request", { kind }),
  openOsSettings: (kind) => callApp("permissions.openSettings", { kind }),
};
export const appDictationSync = () => callApp<DesktopShortcutRegistration | null>("dictation.sync").then((value) => value ?? undefined);
export type AppPointAsk = { config: PointAskConfig; registration: DesktopPointAskRegistration | null };
export const appPointAsk = {
  get: () => callApp<AppPointAsk>("pointAsk.get"),
  set: (config: PointAskConfig) => callApp<AppPointAsk>("pointAsk.set", { enabled: config.enabled, shortcut: config.shortcut }),
  start: () => callApp<{ ok: boolean; error?: string }>("pointAsk.start"),
};
