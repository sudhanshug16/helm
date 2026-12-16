import type { HelmCore } from "@helm/core";
import {
  type DeviceTabSnapshot,
  MESH_TABS_MAX_PER_POD,
  MESH_TABS_SETTING_PREFIX,
  type PodTabsSnapshot,
  PodTabsSnapshot as PodTabsSnapshotSchema,
  sanitizeMeshTabUrl,
} from "@helm/protocol";

/**
 * Mesh Open Tabs: each pod publishes the URLs (and titles) of its open
 * browser/site tabs to the replicated `mesh.tabs.<podId>` setting so other
 * devices can reopen them. URL-only by design — no cookies, sessions, storage
 * or credentials ever travel; non-http(s) and credentialed URLs are dropped.
 */

export interface MeshTabsPodInfo {
  podId: string;
  podName: string;
  os?: PodTabsSnapshot["os"];
}

type SettingsCore = Pick<HelmCore, "settings">;

/** Sanitize, dedupe (by id) and cap raw tabs. Invalid URLs are dropped, never rewritten. */
export function normalizeMeshTabs(rawTabs: readonly DeviceTabSnapshot[]): DeviceTabSnapshot[] {
  const out: DeviceTabSnapshot[] = [];
  const seen = new Set<string>();
  for (const tab of rawTabs) {
    if (out.length >= MESH_TABS_MAX_PER_POD) break;
    if (!tab || typeof tab.id !== "string" || !tab.id || seen.has(tab.id)) continue;
    const url = sanitizeMeshTabUrl(tab.url);
    if (!url) continue;
    seen.add(tab.id);
    out.push({
      id: tab.id.slice(0, 120),
      url,
      title: (tab.title ?? "").slice(0, 300),
      ...(tab.appId ? { appId: tab.appId.slice(0, 120) } : {}),
      ...(tab.pinned !== undefined ? { pinned: tab.pinned } : {}),
      ...(tab.active !== undefined ? { active: tab.active } : {}),
      ...(tab.updatedAt ? { updatedAt: tab.updatedAt } : {}),
    });
  }
  return out;
}

/** Identity of a tab list for change detection (ignores per-tab `updatedAt`). */
const tabsKey = (tabs: readonly DeviceTabSnapshot[]) =>
  JSON.stringify(tabs.map((t) => [t.id, t.url, t.title, t.appId ?? null, !!t.pinned, !!t.active]));

/**
 * Publish this pod's open tabs. Writes `mesh.tabs.<podId>` only when the
 * normalized list (or pod name / os) actually changed, so identical heartbeats
 * never churn the op log.
 */
export function publishMeshTabs(
  core: SettingsCore,
  podInfo: MeshTabsPodInfo,
  rawTabs: readonly DeviceTabSnapshot[],
  now: Date = new Date(),
): PodTabsSnapshot {
  const tabs = normalizeMeshTabs(rawTabs);
  const key = `${MESH_TABS_SETTING_PREFIX}${podInfo.podId}`;
  const previous = PodTabsSnapshotSchema.safeParse(core.settings.get<unknown>(key, null));
  if (
    previous.success &&
    previous.data.podName === podInfo.podName &&
    previous.data.os === podInfo.os &&
    tabsKey(previous.data.tabs) === tabsKey(tabs)
  ) {
    return previous.data;
  }
  const snapshot = PodTabsSnapshotSchema.parse({
    podId: podInfo.podId,
    podName: podInfo.podName,
    ...(podInfo.os ? { os: podInfo.os } : {}),
    updatedAt: now.toISOString(),
    tabs,
  });
  core.settings.set(key, snapshot);
  return snapshot;
}

/** Every pod's published tabs (newest first), excluding this pod unless `includeSelf`, and pods with no tabs. */
export function listMeshTabs<P extends string>(core: SettingsCore, selfPodId: P, includeSelf = false): { selfPodId: P; pods: PodTabsSnapshot[] } {
  const pods: PodTabsSnapshot[] = [];
  for (const [key, value] of Object.entries(core.settings.list(MESH_TABS_SETTING_PREFIX))) {
    const parsed = PodTabsSnapshotSchema.safeParse(value);
    if (!parsed.success) continue;
    const snapshot = parsed.data;
    if (key !== `${MESH_TABS_SETTING_PREFIX}${snapshot.podId}`) continue;
    if (!includeSelf && snapshot.podId === selfPodId) continue;
    // Re-sanitize on read: never hand out a URL a misbehaving peer slipped in.
    const tabs = normalizeMeshTabs(snapshot.tabs);
    if (!tabs.length) continue;
    pods.push({ ...snapshot, tabs });
  }
  pods.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.podId.localeCompare(b.podId));
  return { selfPodId, pods };
}
