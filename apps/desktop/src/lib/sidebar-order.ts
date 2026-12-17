import type { WebApp } from "@helm/protocol";
import { sortWebApps } from "./browser";

export type CoreSectionKey = "section:browser" | "section:board" | "section:apps";
export type CoreSectionId = "browser" | "board" | "apps";
export type SidebarItemKey = CoreSectionKey | `app:${string}`;

export const CORE_SECTION_KEYS: readonly CoreSectionKey[] = ["section:browser", "section:board", "section:apps"];
export const SIDEBAR_ORDER_STORAGE_KEY = "helm.sidebarOrder";

export type SidebarEntry =
  | { kind: "section"; key: CoreSectionKey; sectionId: CoreSectionId }
  | { kind: "app"; key: `app:${string}`; app: WebApp };

export function readSidebarOrder(): SidebarItemKey[] {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(SIDEBAR_ORDER_STORAGE_KEY) : null;
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is SidebarItemKey =>
      typeof item === "string" && ((CORE_SECTION_KEYS as readonly string[]).includes(item) || item.startsWith("app:")));
  } catch {
    return [];
  }
}

export function writeSidebarOrder(order: readonly SidebarItemKey[]): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(SIDEBAR_ORDER_STORAGE_KEY, JSON.stringify(order));
    }
  } catch { /* ignore storage errors */ }
}

/**
 * Resolve the user's top-level sidebar items (Web Apps + Browser / Board / Automations).
 * Default order puts Web Apps first at the top, followed by Browser, Board, Automations.
 * Unknown keys left in storage by older builds (e.g. the retired `section:inbox`) are silently dropped.
 * Custom drag-and-drop order is preserved while cleanly inserting newly added Web Apps.
 */
export function resolveSidebarItems(webApps: readonly WebApp[], savedOrder: readonly SidebarItemKey[]): SidebarEntry[] {
  const sortedApps = sortWebApps(webApps);
  const appByKey = new Map<SidebarItemKey, WebApp>(sortedApps.map((app) => [`app:${app.id}` as const, app]));
  const sectionMap: Record<CoreSectionKey, CoreSectionId> = {
    "section:browser": "browser",
    "section:board": "board",
    "section:apps": "apps",
  };

  if (!savedOrder.length) {
    return [
      ...sortedApps.map((app): SidebarEntry => ({ kind: "app", key: `app:${app.id}`, app })),
      ...CORE_SECTION_KEYS.map((key): SidebarEntry => ({ kind: "section", key, sectionId: sectionMap[key] })),
    ];
  }

  const seen = new Set<SidebarItemKey>();
  const out: SidebarEntry[] = [];
  for (const key of savedOrder) {
    if (seen.has(key)) continue;
    if (Object.hasOwn(sectionMap, key)) {
      seen.add(key);
      out.push({ kind: "section", key: key as CoreSectionKey, sectionId: sectionMap[key as CoreSectionKey] });
    } else if (appByKey.has(key)) {
      seen.add(key);
      out.push({ kind: "app", key: key as `app:${string}`, app: appByKey.get(key)! });
    }
  }

  // Insert newly added Web Apps right after the last existing app (or at the top if none were saved yet).
  const missingApps = sortedApps
    .filter((app) => !seen.has(`app:${app.id}`))
    .map((app): SidebarEntry => ({ kind: "app", key: `app:${app.id}`, app }));
  if (missingApps.length) {
    let lastAppIdx = -1;
    for (let i = 0; i < out.length; i++) if (out[i]!.kind === "app") lastAppIdx = i;
    out.splice(lastAppIdx + 1, 0, ...missingApps);
  }

  for (const key of CORE_SECTION_KEYS) {
    if (!seen.has(key)) out.push({ kind: "section", key, sectionId: sectionMap[key] });
  }
  return out;
}

/** Return a new ordered key array with `fromKey` moved to `toKey`'s position. */
export function reorderSidebarKeys(keys: readonly SidebarItemKey[], fromKey: SidebarItemKey, toKey: SidebarItemKey): SidebarItemKey[] {
  if (fromKey === toKey) return [...keys];
  const fromIdx = keys.indexOf(fromKey);
  const toIdx = keys.indexOf(toKey);
  if (fromIdx < 0 || toIdx < 0) return [...keys];
  const next = [...keys];
  const [moved] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, moved!);
  return next;
}
