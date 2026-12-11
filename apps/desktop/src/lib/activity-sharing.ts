import { useSyncExternalStore } from "react";
import type { UserActivityEntry, UserViewContext } from "@helm/protocol";
import { ActivityTracker, deriveActivityView, type ActivitySnapshot, type OsFocusInfo } from "./activity-tracker";
import { useHelmStore, type HelmState } from "../store/useHelmStore";

/**
 * React / Zustand / pod wiring for the activity tracker, plus the owner's
 * "Share screen & navigation context with agents" preference (per device,
 * default on).
 */

const PREF_KEY = "helm.activity.share";
const prefListeners = new Set<() => void>();

export function isActivitySharingEnabled(): boolean {
  try { return localStorage.getItem(PREF_KEY) !== "off"; } catch { return true; }
}

export function setActivitySharingEnabled(enabled: boolean): void {
  try { localStorage.setItem(PREF_KEY, enabled ? "on" : "off"); } catch { /* storage may be disabled */ }
  if (!enabled) tracker.clear();
  else observeStore(useHelmStore.getState(), true);
  for (const listener of prefListeners) listener();
}

/** Live preference value for Settings. */
export function useActivitySharing(): boolean {
  return useSyncExternalStore(
    (listener) => { prefListeners.add(listener); return () => { prefListeners.delete(listener); }; },
    isActivitySharingEnabled,
    () => true,
  );
}

export const tracker = new ActivityTracker({
  isEnabled: isActivitySharingEnabled,
  isOnline: () => useHelmStore.getState().mode === "live",
  projectName: (id) => useHelmStore.getState().projects.find((p) => p.id === id)?.name,
  send: (batch) => useHelmStore.getState().callSystem("activity.record", batch),
});

function snapshotOf(s: HelmState): ActivitySnapshot {
  return {
    section: s.section, activeAppId: s.activeAppId, activeAppTabs: s.activeAppTabs, activeBrowserTabId: s.activeBrowserTabId,
    browserTabs: s.browserTabs, webApps: s.webApps, taskId: s.taskId, tasks: s.tasks, projects: s.projects, activeProjectId: s.activeProjectId,
    threadId: s.threadId, threads: s.threads, agentRoleId: s.agentRoleId, roles: s.roles, settingsTab: s.settingsTab,
    memoryEntity: s.memoryEntity, viewDetail: s.viewDetail,
  };
}

const TRACKED_KEYS = [
  "section", "activeAppId", "activeAppTabs", "activeBrowserTabId", "browserTabs", "webApps", "taskId", "tasks", "projects",
  "activeProjectId", "threadId", "threads", "agentRoleId", "roles", "settingsTab", "memoryEntity", "viewDetail",
] as const satisfies readonly (keyof HelmState)[];

let last: Partial<Record<(typeof TRACKED_KEYS)[number], unknown>> = {};

function observeStore(state: HelmState, force = false): void {
  // Streaming deltas and other unrelated updates keep every tracked field's identity: skip them cheaply.
  if (!force && TRACKED_KEYS.every((key) => last[key] === state[key])) return;
  last = Object.fromEntries(TRACKED_KEYS.map((key) => [key, state[key]]));
  tracker.observe(deriveActivityView(snapshotOf(state)));
}

/** Start following Helm navigation (call once from the shell). Returns a stop function. */
export function startActivityTracking(): () => void {
  observeStore(useHelmStore.getState(), true);
  const unsubscribe = useHelmStore.subscribe((state) => observeStore(state));
  const flushOnHide = () => { void tracker.flush(); };
  if (typeof window !== "undefined") window.addEventListener("beforeunload", flushOnHide);
  return () => {
    unsubscribe();
    if (typeof window !== "undefined") window.removeEventListener("beforeunload", flushOnHide);
    void tracker.flush();
  };
}

export interface TalkContextSnapshot {
  view: UserViewContext;
  recent: UserActivityEntry[];
}

/**
 * What the owner is looking at right now plus recent distinct places, for a Talk to Agent
 * session. `undefined` while sharing is off. An external OS app also lands in the history.
 */
export function captureTalkContext(os?: OsFocusInfo): TalkContextSnapshot | undefined {
  if (!isActivitySharingEnabled()) return undefined;
  const recent = tracker.getRecentActivity(12);
  const view = tracker.getCurrentViewContext(os ?? { helmFocused: true });
  if (os && !os.helmFocused && os.focusedOsApp) {
    tracker.recordExternal({
      kind: "os_app", section: "os", title: os.focusedOsWindowTitle || os.focusedOsApp, appName: os.focusedOsApp,
    });
  }
  return view ? { view, recent } : undefined;
}

/** "Clear activity history": the local buffer and the pod's stored history. */
export async function clearActivityHistory(): Promise<number> {
  tracker.clear();
  const { cleared } = await useHelmStore.getState().callSystem("activity.clear", {});
  if (isActivitySharingEnabled()) observeStore(useHelmStore.getState(), true);
  return cleared;
}
