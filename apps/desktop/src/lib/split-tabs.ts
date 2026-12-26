import type { PodBrowserTab, Thread, ThreadId, WebApp } from "@helm/protocol";
import { currentTab } from "./browser";
import { popoutKeyForApp, popoutKeyForSection, type PopoutKey, type PopoutTarget } from "./popout";

export type SplitSide = "left" | "right";

/**
 * Any view that can participate in a side-by-side Split Tab.
 * Explicitly excludes Board, Settings, Clips, and the empty Apps gallery.
 */
export type SplitPaneTarget =
  | { kind: "tab"; tabId: number }
  | { kind: "chat"; threadId: ThreadId }
  | { kind: "draft"; draftId: string }
  | { kind: "picker"; pickerId: string }
  | { kind: "app"; appId: string }
  | { kind: "studio"; studioAppId: string; title?: string };

export type SplitPaneKey =
  | `tab:${number}`
  | `chat:${ThreadId}`
  | `draft:${string}`
  | `picker:${string}`
  | `app:${string}`
  | `studio:${string}`;

export interface SplitGroup {
  id: string;
  left: SplitPaneTarget;
  right: SplitPaneTarget;
  /** Left pane width fraction in `[MIN_SPLIT_RATIO, MAX_SPLIT_RATIO]`. */
  ratio: number;
  activeSide: SplitSide;
  createdAt: number;
}

export const SPLIT_TABS_STORAGE_KEY = "helm.splitTabs.v1";
export const MIN_SPLIT_RATIO = 0.25;
export const MAX_SPLIT_RATIO = 0.75;
export const DEFAULT_SPLIT_RATIO = 0.5;
export const ASK_SPLIT_RATIO = 0.62;
export const MAIN_CHAT_DRAFT_ID = "main";

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return DEFAULT_SPLIT_RATIO;
  return Math.max(MIN_SPLIT_RATIO, Math.min(MAX_SPLIT_RATIO, Math.round(ratio * 1000) / 1000));
}

export function splitPaneKey(pane: SplitPaneTarget): SplitPaneKey {
  switch (pane.kind) {
    case "tab": return `tab:${pane.tabId}`;
    case "chat": return `chat:${pane.threadId}`;
    case "draft": return `draft:${pane.draftId}`;
    case "picker": return `picker:${pane.pickerId}`;
    case "app": return `app:${pane.appId}`;
    case "studio": return `studio:${pane.studioAppId}`;
  }
}

export function otherSplitSide(side: SplitSide): SplitSide {
  return side === "left" ? "right" : "left";
}

export function isSidebarPane(pane: SplitPaneTarget): boolean {
  return pane.kind === "tab" || pane.kind === "chat" || pane.kind === "draft" || pane.kind === "picker";
}

export function isPlacePane(pane: SplitPaneTarget): boolean {
  return pane.kind === "app" || pane.kind === "studio";
}

/** Both halves live in the unified left sidebar (rendered as ONE paired split tile taking ONE `⌃N` slot). */
export function isSidebarSplitGroup(group: SplitGroup): boolean {
  return isSidebarPane(group.left) && isSidebarPane(group.right);
}

/** At least one half is a Top-Bar Place (`app` or `studio`). */
export function isPlaceAnchoredSplitGroup(group: SplitGroup): boolean {
  return isPlacePane(group.left) || isPlacePane(group.right);
}

/** Returns which side holds the Top-Bar Place anchor, if any (prefers `"left"` when both are places). */
export function placeAnchorSide(group: SplitGroup): SplitSide | undefined {
  if (isPlacePane(group.left)) return "left";
  if (isPlacePane(group.right)) return "right";
  return undefined;
}

export function splitSideOfKey(group: SplitGroup, key: SplitPaneKey): SplitSide | undefined {
  if (splitPaneKey(group.left) === key) return "left";
  if (splitPaneKey(group.right) === key) return "right";
  return undefined;
}

export function splitGroupHasKey(group: SplitGroup, key: SplitPaneKey): boolean {
  return splitSideOfKey(group, key) !== undefined;
}

export function findSplitForKey(groups: readonly SplitGroup[], key: SplitPaneKey): SplitGroup | undefined {
  return groups.find((group) => splitGroupHasKey(group, key));
}

export function findSplitById(groups: readonly SplitGroup[], id: string): SplitGroup | undefined {
  return groups.find((group) => group.id === id);
}

export function makeSplitId(now = Date.now()): string {
  return `sp_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function makeSplitDraftId(now = Date.now()): string {
  return `draft_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function makeSplitPickerId(now = Date.now()): string {
  return `pick_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function isValidSplitPane(value: unknown): value is SplitPaneTarget {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (v.kind === "tab") return typeof v.tabId === "number" && Number.isInteger(v.tabId) && v.tabId >= 0;
  if (v.kind === "chat") return typeof v.threadId === "string" && v.threadId.length > 0;
  if (v.kind === "draft") return typeof v.draftId === "string" && v.draftId.length > 0;
  if (v.kind === "app") return typeof v.appId === "string" && v.appId.length > 0;
  if (v.kind === "studio") return typeof v.studioAppId === "string" && v.studioAppId.length > 0;
  return false;
}

export function readSplitGroups(): SplitGroup[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(SPLIT_TABS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const usedKeys = new Set<SplitPaneKey>();
    const out: SplitGroup[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const g = item as Record<string, unknown>;
      if (typeof g.id !== "string" || !g.id || !isValidSplitPane(g.left) || !isValidSplitPane(g.right)) continue;
      const lk = splitPaneKey(g.left);
      const rk = splitPaneKey(g.right);
      if (lk === rk || usedKeys.has(lk) || usedKeys.has(rk)) continue;
      usedKeys.add(lk);
      usedKeys.add(rk);
      out.push({
        id: g.id,
        left: g.left,
        right: g.right,
        ratio: clampSplitRatio(typeof g.ratio === "number" ? g.ratio : DEFAULT_SPLIT_RATIO),
        activeSide: g.activeSide === "left" || g.activeSide === "right" ? g.activeSide : "right",
        createdAt: typeof g.createdAt === "number" && Number.isFinite(g.createdAt) ? g.createdAt : Date.now(),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function writeSplitGroups(groups: readonly SplitGroup[]): void {
  try {
    if (typeof localStorage === "undefined") return;
    // Never persist transient picker panes across app reloads.
    const persistable = groups.filter((g) => g.left.kind !== "picker" && g.right.kind !== "picker");
    if (persistable.length === 0) localStorage.removeItem(SPLIT_TABS_STORAGE_KEY);
    else localStorage.setItem(SPLIT_TABS_STORAGE_KEY, JSON.stringify(persistable));
  } catch {
    /* ignore storage errors */
  }
}

/**
 * Pair `left` and `right` into a SplitGroup while keeping all groups strictly disjoint.
 * - Cannot split a pane with itself (returns `group: undefined`).
 * - If `left` and `right` are already paired together, updates `activeSide` cleanly without duplicating.
 * - Any prior split group that included `left` or `right` is dissolved and its other half returned in `displaced`.
 */
export function createOrUpdateSplit(
  groups: readonly SplitGroup[],
  left: SplitPaneTarget,
  right: SplitPaneTarget,
  opts: { id?: string; ratio?: number; activeSide?: SplitSide; now?: number } = {},
): { groups: SplitGroup[]; group?: SplitGroup; displaced: SplitPaneTarget[] } {
  const leftKey = splitPaneKey(left);
  const rightKey = splitPaneKey(right);
  if (leftKey === rightKey) return { groups: [...groups], group: undefined, displaced: [] };

  const existing = groups.find((g) => splitGroupHasKey(g, leftKey) && splitGroupHasKey(g, rightKey));
  if (existing) {
    const desiredTargetKey = opts.activeSide === "left" ? leftKey : rightKey;
    const nextSide = splitSideOfKey(existing, desiredTargetKey) ?? existing.activeSide;
    const updated: SplitGroup = {
      ...existing,
      activeSide: nextSide,
      ...(opts.ratio !== undefined && { ratio: clampSplitRatio(opts.ratio) }),
    };
    return {
      groups: groups.map((g) => (g.id === existing.id ? updated : g)),
      group: updated,
      displaced: [],
    };
  }

  const displaced: SplitPaneTarget[] = [];
  const kept: SplitGroup[] = [];
  for (const g of groups) {
    const lk = splitPaneKey(g.left);
    const rk = splitPaneKey(g.right);
    const hitLeft = lk === leftKey || lk === rightKey;
    const hitRight = rk === leftKey || rk === rightKey;
    if (hitLeft || hitRight) {
      if (!hitLeft) displaced.push(g.left);
      if (!hitRight) displaced.push(g.right);
      continue;
    }
    kept.push(g);
  }

  const now = opts.now ?? Date.now();
  const group: SplitGroup = {
    id: opts.id ?? makeSplitId(now),
    left,
    right,
    ratio: clampSplitRatio(opts.ratio ?? DEFAULT_SPLIT_RATIO),
    activeSide: opts.activeSide ?? "right",
    createdAt: now,
  };
  return { groups: [...kept, group], group, displaced };
}

/** Dissolve a split group back into two independent unsplit tabs/chats/places (neither is closed). */
export function separateSplit(
  groups: readonly SplitGroup[],
  groupId: string,
): { groups: SplitGroup[]; separated?: SplitGroup } {
  const target = groups.find((g) => g.id === groupId);
  if (!target) return { groups: [...groups] };
  return { groups: groups.filter((g) => g.id !== groupId), separated: target };
}

/** Swap left & right panes of a split group, inverting the ratio and preserving the user's focused pane. */
export function swapSplitSides(groups: readonly SplitGroup[], groupId: string): SplitGroup[] {
  return groups.map((g) => (g.id === groupId ? {
    ...g,
    left: g.right,
    right: g.left,
    ratio: clampSplitRatio(1 - g.ratio),
    activeSide: otherSplitSide(g.activeSide),
  } : g));
}

export function setSplitRatio(groups: readonly SplitGroup[], groupId: string, ratio: number): SplitGroup[] {
  const clamped = clampSplitRatio(ratio);
  return groups.map((g) => (g.id === groupId && g.ratio !== clamped ? { ...g, ratio: clamped } : g));
}

export function setSplitActiveSide(groups: readonly SplitGroup[], groupId: string, activeSide: SplitSide): SplitGroup[] {
  return groups.map((g) => (g.id === groupId && g.activeSide !== activeSide ? { ...g, activeSide } : g));
}

export interface DissolvedSplit {
  group: SplitGroup;
  survivor: SplitPaneTarget;
  removedSide: SplitSide;
}

/** Remove one pane (e.g. when its tab/chat/draft closes) — dissolves the group and returns the surviving half. */
export function removePaneFromSplits(
  groups: readonly SplitGroup[],
  key: SplitPaneKey,
): { groups: SplitGroup[]; dissolved: DissolvedSplit[] } {
  const next: SplitGroup[] = [];
  const dissolved: DissolvedSplit[] = [];
  for (const group of groups) {
    const side = splitSideOfKey(group, key);
    if (!side) {
      next.push(group);
      continue;
    }
    dissolved.push({
      group,
      survivor: side === "left" ? group.right : group.left,
      removedSide: side,
    });
  }
  return { groups: next, dissolved };
}

/** Replace one side of a split group with `replacement` (e.g. when a Split Picker chooses its target). */
export function replaceSplitSide(
  groups: readonly SplitGroup[],
  groupId: string,
  side: SplitSide,
  replacement: SplitPaneTarget,
  opts: { activeSide?: SplitSide } = {},
): { groups: SplitGroup[]; group?: SplitGroup; displaced: SplitPaneTarget[] } {
  const target = groups.find((g) => g.id === groupId);
  if (!target) return { groups: [...groups], displaced: [] };
  const anchor = target[otherSplitSide(side)];
  const repKey = splitPaneKey(replacement);
  if (splitPaneKey(anchor) === repKey) return { groups: [...groups], displaced: [] };

  const displaced: SplitPaneTarget[] = [];
  const next: SplitGroup[] = [];
  let updated: SplitGroup | undefined;
  for (const g of groups) {
    if (g.id === groupId) {
      updated = {
        ...g,
        left: side === "left" ? replacement : g.left,
        right: side === "right" ? replacement : g.right,
        activeSide: opts.activeSide ?? side,
      };
      next.push(updated);
      continue;
    }
    const hitSide = splitSideOfKey(g, repKey);
    if (hitSide) {
      displaced.push(g[otherSplitSide(hitSide)]);
      continue;
    }
    next.push(g);
  }
  return { groups: next, group: updated, displaced };
}

/** Replace a split's `{ kind: "draft", draftId }` with `{ kind: "chat", threadId }` in place on first send. */
export function promoteDraftInSplits(
  groups: readonly SplitGroup[],
  draftId: string,
  threadId: ThreadId,
): { groups: SplitGroup[]; promotedGroup?: SplitGroup } {
  let promotedGroup: SplitGroup | undefined;
  const next = groups.map((g) => {
    const leftMatches = g.left.kind === "draft" && g.left.draftId === draftId;
    const rightMatches = g.right.kind === "draft" && g.right.draftId === draftId;
    if (!leftMatches && !rightMatches) return g;
    const updated: SplitGroup = {
      ...g,
      left: leftMatches ? { kind: "chat", threadId } : g.left,
      right: rightMatches ? { kind: "chat", threadId } : g.right,
    };
    promotedGroup = updated;
    return updated;
  });
  return { groups: next, promotedGroup };
}

/** Thread IDs currently paired with a Place (`app` or `studio`) so they don't duplicate as standalone sidebar rows. */
export function hiddenPlaceSplitThreadIds(groups: readonly SplitGroup[]): Set<ThreadId> {
  const hidden = new Set<ThreadId>();
  for (const group of groups) {
    if (!isPlaceAnchoredSplitGroup(group)) continue;
    if (group.left.kind === "chat") hidden.add(group.left.threadId);
    if (group.right.kind === "chat") hidden.add(group.right.threadId);
  }
  return hidden;
}

export interface SplitViewState {
  section: string;
  activeBrowserTabId?: number;
  activeAppId?: string;
  activeAppTabs: Record<string, number>;
  threadId?: ThreadId;
  chatDraft?: boolean;
  appsMode?: string;
  viewDetail?: { section: string; entityId: string; title?: string };
  browserTabs: readonly PodBrowserTab[];
  threads: readonly Thread[];
  webApps: readonly Pick<WebApp, "id">[];
  splitGroups: readonly SplitGroup[];
  popoutTarget?: PopoutTarget;
  poppedOutTargets?: readonly PopoutKey[];
}

export function isSplitPaneAlive(
  pane: SplitPaneTarget,
  state: Pick<SplitViewState, "browserTabs" | "threads" | "webApps">,
): boolean {
  switch (pane.kind) {
    case "tab": return state.browserTabs.some((t) => t.tabId === pane.tabId && !t.appId);
    case "chat": return state.threads.some((t) => t.id === pane.threadId);
    case "draft": return true;
    case "picker": return true;
    case "app": return state.webApps.some((a) => a.id === pane.appId);
    case "studio": return true;
  }
}

/**
 * The splittable target currently shown by the main window, or `undefined` when viewing
 * Board, Settings, Clips, empty Browser start page, or empty Apps gallery (none of which can split).
 */
export function activeSplitTargetOf(state: SplitViewState): SplitPaneTarget | undefined {
  if (state.popoutTarget) return undefined;
  if (state.section === "browser") {
    const tab = currentTab({ section: "browser", browserTabs: state.browserTabs, activeBrowserTabId: state.activeBrowserTabId });
    return tab && !tab.appId ? { kind: "tab", tabId: tab.tabId } : undefined;
  }
  if (state.section === "agents") {
    if (state.chatDraft) return { kind: "draft", draftId: MAIN_CHAT_DRAFT_ID };
    if (state.threadId && state.threads.some((t) => t.id === state.threadId)) {
      return { kind: "chat", threadId: state.threadId };
    }
    return undefined;
  }
  if (state.section === "app" && state.activeAppId && state.webApps.some((a) => a.id === state.activeAppId)) {
    return { kind: "app", appId: state.activeAppId };
  }
  if (
    state.section === "apps"
    && state.appsMode === "apps"
    && state.viewDetail?.section === "apps"
    && state.viewDetail.entityId.startsWith("app_")
  ) {
    return { kind: "studio", studioAppId: state.viewDetail.entityId, ...(state.viewDetail.title ? { title: state.viewDetail.title } : {}) };
  }
  return undefined;
}

/** Active `SplitGroup` on screen right now, or `undefined` when unsplit (or on Board / Settings / Clips). */
export function activeSplitGroupOf(state: SplitViewState): SplitGroup | undefined {
  const target = activeSplitTargetOf(state);
  if (!target) return undefined;
  const group = findSplitForKey(state.splitGroups, splitPaneKey(target));
  if (!group) return undefined;
  if (!isSplitPaneAlive(group.left, state) || !isSplitPaneAlive(group.right, state)) return undefined;
  return group;
}

/** Resolve the native browser tab ID represented by a single split pane (if it's a live Browser tab or Web App). */
export function nativeTabIdForPane(
  pane: SplitPaneTarget,
  state: Pick<SplitViewState, "browserTabs" | "activeAppTabs" | "poppedOutTargets">,
): number | undefined {
  const popped = state.poppedOutTargets ?? [];
  if (pane.kind === "tab") {
    if (popped.includes(popoutKeyForSection("browser"))) return undefined;
    return state.browserTabs.find((t) => t.tabId === pane.tabId && !t.appId)?.tabId;
  }
  if (pane.kind === "app") {
    if (popped.includes(popoutKeyForApp(pane.appId))) return undefined;
    return currentTab({ section: "app", browserTabs: state.browserTabs, activeAppId: pane.appId, activeAppTabs: state.activeAppTabs })?.tabId;
  }
  return undefined;
}

/**
 * Every native Electron tab ID currently visible in the main window (0, 1, or 2 in a Browser|Browser
 * or WebApp|Browser split). Drives `mainNativeVisible`, `nativeViewportHidden`, and multi-pane
 * freeze-frame snapshot capture.
 */
export function visibleNativeTabIdsOf(state: SplitViewState): number[] {
  if (state.popoutTarget) return [];
  const popped = state.poppedOutTargets ?? [];
  const activeSplit = activeSplitGroupOf(state);
  if (activeSplit) {
    const ids: number[] = [];
    for (const pane of [activeSplit.left, activeSplit.right]) {
      const id = nativeTabIdForPane(pane, state);
      if (id !== undefined && !ids.includes(id)) ids.push(id);
    }
    return ids;
  }
  if (state.section === "browser" && !popped.includes(popoutKeyForSection("browser"))) {
    const tab = currentTab({ section: "browser", browserTabs: state.browserTabs, activeBrowserTabId: state.activeBrowserTabId });
    return tab && !tab.appId ? [tab.tabId] : [];
  }
  if (state.section === "app" && state.activeAppId && !popped.includes(popoutKeyForApp(state.activeAppId))) {
    const tab = currentTab({ section: "app", browserTabs: state.browserTabs, activeAppId: state.activeAppId, activeAppTabs: state.activeAppTabs });
    return tab ? [tab.tabId] : [];
  }
  return [];
}

/** `⌥⌘←` / `⌥⌘→` (macOS) or `Ctrl+Alt+←` / `Ctrl+Alt+→` (elsewhere): focus left or right pane in an active split. */
export function splitFocusSideFromShortcut(
  event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean },
  mac: boolean,
): SplitSide | undefined {
  const primary = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!primary || !event.altKey || event.shiftKey) return undefined;
  if (event.key === "ArrowLeft") return "left";
  if (event.key === "ArrowRight") return "right";
  return undefined;
}

/** Whether narrow viewports should auto-hide the persistent left sidebar while viewing a Split Tab. */
export function shouldAutoHideSidebarForSplit(windowWidth: number, sidebarWidth = 240): boolean {
  // Two comfortable side-by-side panes need ~1080px; on a 1280px MacBook Air, keeping a 240px sidebar leaves only 1040px.
  return windowWidth - sidebarWidth < 1060;
}
