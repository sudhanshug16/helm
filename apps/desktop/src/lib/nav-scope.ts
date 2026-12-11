import type { PodBrowserTab } from "@helm/protocol";
import { sortTabs } from "./browser";

/**
 * Hierarchical ⌘1–9 / Ctrl+1–9 focus scope.
 *
 * - `"global"`: the number keys target the top-level sidebar items (Apps & Workspace, then Agents).
 * - `"item"`: the number keys are locked onto the tabs of the multi-tab Web App / Browser on screen.
 *
 * The store keeps the *requested* scope: entering an item requests `"item"` and ⌘Esc / Ctrl+Esc requests
 * `"global"`. The *effective* scope is `"item"` only while that request stands AND the item on screen
 * really has ≥ 2 tabs — a single-tab app, Board, Inbox, Agents… always resolve to `"global"`, so the
 * lock can never trap you somewhere there is nothing to switch between.
 */
export type NavScope = "global" | "item";

/** The multi-tab item on screen and its tabs in sidebar order (Web App: main tab first; Browser: pinned first). */
export type ScopeItem =
  | { kind: "app"; appId: string; tabs: PodBrowserTab[] }
  | { kind: "browser"; tabs: PodBrowserTab[] };

export interface NavScopeState {
  section: string;
  activeAppId?: string;
  browserTabs: readonly PodBrowserTab[];
  navScope: NavScope;
}

/** Fewest tabs an item needs before ⌘1–9 locks onto it. */
export const MIN_SCOPED_TABS = 2;

/** Highest tab / item a number key can reach. */
export const MAX_SHORTCUT_INDEX = 9;

/** The Web App / Browser on screen with its ordered tabs (undefined for every other section). */
export function scopeItemOf(state: Pick<NavScopeState, "section" | "activeAppId" | "browserTabs">): ScopeItem | undefined {
  if (state.section === "app" && state.activeAppId) {
    const appId = state.activeAppId;
    return { kind: "app", appId, tabs: state.browserTabs.filter((tab) => tab.appId === appId) };
  }
  if (state.section === "browser") return { kind: "browser", tabs: sortTabs(state.browserTabs.filter((tab) => !tab.appId)) };
  return undefined;
}

/** What ⌘1–9 targets right now. */
export function effectiveNavScope(state: NavScopeState): NavScope {
  if (state.navScope !== "item") return "global";
  const item = scopeItemOf(state);
  return item && item.tabs.length >= MIN_SCOPED_TABS ? "item" : "global";
}

/** The locked item, or undefined while the effective scope is global. */
export function lockedScopeItem(state: NavScopeState): ScopeItem | undefined {
  return effectiveNavScope(state) === "item" ? scopeItemOf(state) : undefined;
}

/**
 * Resolve a number key inside the locked item: the tab to select, `"noop"` when the number is past the
 * item's last tab (strict lock — it never falls through to a global item), or undefined when no item
 * is locked (the caller handles the key globally).
 */
export function resolveScopedNumber(key: string, state: NavScopeState): PodBrowserTab | "noop" | undefined {
  const item = lockedScopeItem(state);
  if (!item) return undefined;
  const index = Number(key) - 1;
  if (!Number.isInteger(index) || index < 0 || index >= MAX_SHORTCUT_INDEX) return undefined;
  return item.tabs[index] ?? "noop";
}

/**
 * ⌘Escape on macOS / Ctrl+Escape elsewhere: step ⌘1–9 up to the global sidebar.
 * Exactly the platform modifier (no Alt / Shift / other modifier), so plain Escape stays with pages,
 * modals, the Find bar and the Command Palette.
 */
export function isScopeStepUpShortcut(
  event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey?: boolean },
  mac: boolean,
): boolean {
  if (event.key !== "Escape" || event.altKey || event.shiftKey) return false;
  return mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

/** Number badge for the n-th (0-based) row of the active scope: `"1"`…`"9"`, nothing past 9. */
export function shortcutBadge(index: number): string | undefined {
  return index >= 0 && index < MAX_SHORTCUT_INDEX ? String(index + 1) : undefined;
}

/**
 * What the shell highlights:
 * - `"item"`: locked onto a multi-tab item (its sidebar group + the workspace edge light up, its tabs get 1…9).
 * - `"stepped-up"`: ⌘Esc lifted the lock off the multi-tab item still on screen — the whole top-level
 *   sidebar lights up with 1…9, unmistakably.
 * - `"global"`: nothing to lock onto (Board, Inbox, a single-tab app…) — quiet 1…9 hints on top-level items.
 */
export type NavScopeDisplay = "item" | "stepped-up" | "global";

export function navScopeDisplay(state: NavScopeState): NavScopeDisplay {
  if (effectiveNavScope(state) === "item") return "item";
  const item = scopeItemOf(state);
  return state.navScope === "global" && item && item.tabs.length >= MIN_SCOPED_TABS ? "stepped-up" : "global";
}

/** `⌘Esc` on macOS, `Ctrl+Esc` elsewhere. */
export const stepUpLabel = (mod: string): string => (mod === "⌘" ? "⌘Esc" : `${mod}+Esc`);
