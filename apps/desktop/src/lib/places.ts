import type { Project, WebApp } from "@helm/protocol";
import { sortWebApps } from "./browser";
import { activeProjects } from "./presentation";
import type { SidebarItemKey } from "./sidebar-order";

export type BuiltinPlaceId = "board" | "apps" | "clips" | "settings";
export type PlaceKey = `app:${string}` | `section:${BuiltinPlaceId}` | `project:${string}`;

/** Slots that have a number shortcut (⌘1–⌘9). The bar itself holds any number of places. */
export const NUMBERED_PLACE_SLOTS = 9;
export const PINNED_PLACES_STORAGE_KEY = "helm.pinnedPlaces.v1";

export type PinnedPlaceSlots = (PlaceKey | null)[];

export interface UnpinnedPlaceEntry {
  key: PlaceKey;
  slot: number;
  unpinnedAt: number;
}

export interface PinnedPlacesState {
  /**
   * Indices 0..8 map permanently to ⌘1..⌘9 / Ctrl+1..9, where `null` is an empty gap. Places after those
   * have no shortcut to keep, so they never leave gaps.
   */
  slots: PinnedPlaceSlots;
  /** Most recently unpinned places (remembering their former slot) so `All places` surfaces one-click re-pinning. */
  recentlyUnpinned: UnpinnedPlaceEntry[];
  /** Places the user explicitly removed from the top bar so auto-pinning new web apps never resurrects them. */
  explicitlyUnpinned: PlaceKey[];
  /** True once initial seeding from legacy order / defaults has occurred. */
  seeded: boolean;
}

export const BUILTIN_PLACE_KEYS: readonly `section:${BuiltinPlaceId}`[] = [
  "section:board",
  "section:apps",
  "section:clips",
  "section:settings",
];

export const emptySlots = (): PinnedPlaceSlots => Array<PlaceKey | null>(NUMBERED_PLACE_SLOTS).fill(null);

export const emptyPinnedPlacesState = (): PinnedPlacesState => ({
  slots: emptySlots(),
  recentlyUnpinned: [],
  explicitlyUnpinned: [],
  seeded: false,
});

export function isValidPlaceKey(value: unknown): value is PlaceKey {
  if (typeof value !== "string") return false;
  if (value.startsWith("app:") && value.length > 4) return true;
  if (value.startsWith("project:") && value.length > 8) return true;
  return (BUILTIN_PLACE_KEYS as readonly string[]).includes(value);
}

export function normalizeSlots(raw: readonly unknown[]): PinnedPlaceSlots {
  const out = emptySlots();
  const seen = new Set<PlaceKey>();
  raw.forEach((item, i) => {
    if (!isValidPlaceKey(item) || seen.has(item)) return;
    seen.add(item);
    if (i < NUMBERED_PLACE_SLOTS) out[i] = item;
    else out.push(item);
  });
  return out;
}

/** Put `key` in the lowest numbered gap, else at the end. */
function addToSlots(slots: PinnedPlaceSlots, key: PlaceKey): number {
  const free = slots.indexOf(null);
  if (free < 0) return slots.push(key) - 1;
  slots[free] = key;
  return free;
}

export function readPinnedPlaces(): PinnedPlacesState {
  try {
    if (typeof localStorage === "undefined") return emptyPinnedPlacesState();
    const raw = localStorage.getItem(PINNED_PLACES_STORAGE_KEY);
    if (!raw) return emptyPinnedPlacesState();
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return emptyPinnedPlacesState();
    const obj = parsed as Record<string, unknown>;
    const slots = normalizeSlots(Array.isArray(obj.slots) ? obj.slots : []);
    const recentlyUnpinned: UnpinnedPlaceEntry[] = [];
    if (Array.isArray(obj.recentlyUnpinned)) {
      for (const item of obj.recentlyUnpinned) {
        if (!item || typeof item !== "object") continue;
        const entry = item as Record<string, unknown>;
        if (isValidPlaceKey(entry.key) && typeof entry.slot === "number" && entry.slot >= 0) {
          recentlyUnpinned.push({
            key: entry.key,
            slot: Math.floor(entry.slot),
            unpinnedAt: typeof entry.unpinnedAt === "number" ? entry.unpinnedAt : 0,
          });
        }
      }
    }
    const explicitlyUnpinned = Array.isArray(obj.explicitlyUnpinned)
      ? obj.explicitlyUnpinned.filter(isValidPlaceKey)
      : [];
    return {
      slots,
      recentlyUnpinned: recentlyUnpinned.slice(0, 6),
      explicitlyUnpinned,
      seeded: obj.seeded === true,
    };
  } catch {
    return emptyPinnedPlacesState();
  }
}

export function writePinnedPlaces(state: PinnedPlacesState): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(PINNED_PLACES_STORAGE_KEY, JSON.stringify(state));
    }
  } catch {
    /* ignore storage errors */
  }
}

/**
 * Resolve the effective Places bar against the live pod's web apps and projects.
 *
 * - Before initial seeding (`!state.seeded`), seeds cleanly from the user's web apps (honoring any legacy
 *   `sidebarOrder`), followed by Board and Apps, then active Projects while a numbered slot is left.
 * - Once seeded, every existing slot index stays rock-solid (`null` gaps never shift later slots).
 * - Deleted web apps or archived/deleted projects become `null` without shifting neighbors.
 * - Newly created web apps (not in `explicitlyUnpinned`) take the lowest numbered gap, else the end of the bar.
 */
export function resolvePlaceSlots(
  state: PinnedPlacesState,
  webApps: readonly WebApp[],
  projects: readonly Project[],
  legacySidebarOrder: readonly SidebarItemKey[] = [],
): PinnedPlaceSlots {
  const sortedApps = sortWebApps(webApps);
  const liveAppIds = new Set(sortedApps.map((app) => app.id));
  const liveProjects = activeProjects(projects);
  const liveProjectIds = new Set<string>(liveProjects.map((project) => project.id));

  const exists = (key: PlaceKey): boolean => {
    if (key.startsWith("app:")) return liveAppIds.has(key.slice(4));
    if (key.startsWith("project:")) return liveProjectIds.has(key.slice(8));
    return true;
  };

  if (!state.seeded) {
    const seen = new Set<PlaceKey>();
    const add = (key: PlaceKey) => {
      if (exists(key)) seen.add(key);
    };
    // Respect prior sidebarOrder for web apps + board + apps first.
    for (const legacy of legacySidebarOrder) {
      if (legacy === "section:browser") continue;
      if (isValidPlaceKey(legacy)) add(legacy);
    }
    for (const app of sortedApps) add(`app:${app.id}`);
    add("section:board");
    add("section:apps");
    for (const project of liveProjects) if (seen.size < NUMBERED_PLACE_SLOTS) add(`project:${project.id}`);
    return normalizeSlots([...seen]);
  }

  const out = normalizeSlots(state.slots.map((key) => (key && exists(key) ? key : null)));

  const unpinnedSet = new Set(state.explicitlyUnpinned);
  for (const app of sortedApps) {
    const key: PlaceKey = `app:${app.id}`;
    if (!out.includes(key) && !unpinnedSet.has(key)) addToSlots(out, key);
  }
  return out;
}

/** Find which 0-based slot holds `key`, or -1 if unpinned. */
export function slotIndexOfPlace(slots: readonly (PlaceKey | null)[], key: PlaceKey): number {
  return slots.indexOf(key);
}

/**
 * Pin `key` into `preferredSlot` (if given and valid), else the lowest numbered gap, else the end of the bar.
 * Never shifts numbered slots. If `preferredSlot` is already occupied by another place, swaps cleanly
 * (or moves the displaced place to a gap or the end). Past the numbered slots it is simply inserted there.
 */
export function pinPlaceToSlot(
  state: PinnedPlacesState,
  currentResolvedSlots: readonly (PlaceKey | null)[],
  key: PlaceKey,
  preferredSlot?: number,
): { next: PinnedPlacesState; slot: number } {
  const slots = normalizeSlots(currentResolvedSlots);
  const existing = slots.indexOf(key);

  let targetSlot = existing;
  if (preferredSlot !== undefined && Number.isInteger(preferredSlot) && preferredSlot >= 0) {
    targetSlot = Math.min(preferredSlot, slots.length);
    if (existing >= 0) {
      targetSlot = Math.min(targetSlot, slots.length - 1);
      [slots[existing], slots[targetSlot]] = [slots[targetSlot]!, key];
    } else if (targetSlot >= NUMBERED_PLACE_SLOTS) {
      slots.splice(targetSlot, 0, key);
    } else {
      const displaced = slots[targetSlot];
      slots[targetSlot] = key;
      if (displaced) addToSlots(slots, displaced);
    }
  } else if (existing < 0) {
    targetSlot = addToSlots(slots, key);
  }

  return {
    slot: targetSlot,
    next: {
      slots: normalizeSlots(slots),
      seeded: true,
      recentlyUnpinned: state.recentlyUnpinned.filter((item) => item.key !== key),
      explicitlyUnpinned: state.explicitlyUnpinned.filter((item) => item !== key),
    },
  };
}

/**
 * Remove `key` from its pinned slot, leaving a `null` gap so later slots (`⌘4`, `⌘5`, `⌘6`…) keep
 * their exact shortcut numbers.
 */
export function unpinPlace(
  state: PinnedPlacesState,
  currentResolvedSlots: readonly (PlaceKey | null)[],
  key: PlaceKey,
  now = Date.now(),
): { next: PinnedPlacesState; freedSlot: number | null; preservedRightSlots: number[] } {
  const slots = normalizeSlots(currentResolvedSlots);
  const idx = slots.indexOf(key);
  if (idx === -1) {
    return { next: { ...state, slots, seeded: true }, freedSlot: null, preservedRightSlots: [] };
  }
  slots[idx] = null;
  const preservedRightSlots: number[] = [];
  for (let i = idx + 1; i < NUMBERED_PLACE_SLOTS; i++) {
    if (slots[i] !== null) preservedRightSlots.push(i + 1);
  }
  const recentlyUnpinned = [
    { key, slot: idx, unpinnedAt: now },
    ...state.recentlyUnpinned.filter((item) => item.key !== key),
  ].slice(0, 6);
  const explicitlyUnpinned = state.explicitlyUnpinned.includes(key)
    ? state.explicitlyUnpinned
    : [...state.explicitlyUnpinned, key];
  return {
    freedSlot: idx,
    preservedRightSlots,
    next: {
      slots: normalizeSlots(slots),
      seeded: true,
      recentlyUnpinned,
      explicitlyUnpinned,
    },
  };
}

/** Swap two slots in place (used for adjacent Move left / Move right). */
export function swapPlaceSlots(
  state: PinnedPlacesState,
  currentResolvedSlots: readonly (PlaceKey | null)[],
  fromSlot: number,
  toSlot: number,
): PinnedPlacesState {
  const slots = normalizeSlots(currentResolvedSlots);
  if (fromSlot === toSlot || fromSlot < 0 || fromSlot >= slots.length || toSlot < 0 || toSlot >= slots.length) {
    return { ...state, slots, seeded: true };
  }
  const a = slots[fromSlot] ?? null;
  const b = slots[toSlot] ?? null;
  slots[toSlot] = a;
  slots[fromSlot] = b;
  return { ...state, slots: normalizeSlots(slots), seeded: true };
}

/**
 * Slide-insert a place from `fromSlot` to insertion boundary `insertIndex` (`0..visibleLen`),
 * shifting intermediate places by 1 like browser tabs instead of swapping endpoints.
 */
export function movePlaceSlot(
  state: PinnedPlacesState,
  currentResolvedSlots: readonly (PlaceKey | null)[],
  fromSlot: number,
  insertIndex: number,
): PinnedPlacesState {
  const slots = normalizeSlots(currentResolvedSlots);
  const visibleEnd = Math.max(fromSlot + 1, slots.findLastIndex(Boolean) + 1);
  if (fromSlot < 0 || fromSlot >= visibleEnd || !slots[fromSlot]) {
    return { ...state, slots, seeded: true };
  }
  const clampedInsert = Math.max(0, Math.min(visibleEnd, Math.floor(insertIndex)));
  if (clampedInsert === fromSlot || clampedInsert === fromSlot + 1) {
    return { ...state, slots, seeded: true };
  }
  const head = slots.slice(0, visibleEnd);
  const [moved] = head.splice(fromSlot, 1);
  const adjusted = fromSlot < clampedInsert ? clampedInsert - 1 : clampedInsert;
  head.splice(adjusted, 0, moved!);
  return { ...state, slots: normalizeSlots(head), seeded: true };
}

/**
 * Slots to render along the top bar: every occupied slot plus any interior empty gap (`null`) whose
 * index sits before a later occupied slot, so unpinning `⌘3` shows `+ ⌘3` right in place without
 * trailing clutter after the last pinned favorite.
 */
export function visiblePlaceBarSlots(slots: readonly (PlaceKey | null)[]): { slot: number; key: PlaceKey | null }[] {
  const end = slots.findLastIndex(Boolean) + 1;
  return slots.slice(0, end).map((key, slot) => ({ slot, key }));
}

/** Format the self-teaching undo message after unpinning a place (`"Board moved to All places · ⌘4–⌘6 stayed put"`). */
export function formatUnpinNotice(label: string, preservedRightSlots: readonly number[], mod: string): string {
  if (!preservedRightSlots.length) return `${label} moved to All places`;
  const keycap = (n: number) => (mod === "⌘" ? `⌘${n}` : `${mod}+${n}`);
  const range = preservedRightSlots.length === 1
    ? keycap(preservedRightSlots[0]!)
    : `${keycap(preservedRightSlots[0]!)}–${keycap(preservedRightSlots.at(-1)!)}`;
  return `${label} moved to All places · ${range} stayed put`;
}

/**
 * Which top-bar Place is currently active on screen, or `undefined` when a regular Browser tab or
 * non-project Chat is active (guaranteeing at most ONE active highlight across the entire window).
 */
export function activePlaceKeyOf(state: {
  section: string;
  activeAppId?: string;
  threadId?: string;
  chatDraft?: boolean;
  threads: readonly { id: string; projectId?: string }[];
  pinnedSlots?: readonly (PlaceKey | null)[];
}): PlaceKey | undefined {
  if (state.section === "app" && state.activeAppId) return `app:${state.activeAppId}`;
  if (state.section === "board") return "section:board";
  if (state.section === "apps") return "section:apps";
  if (state.section === "clips") return "section:clips";
  if (state.section === "settings") return "section:settings";
  if (state.section === "agents" && !state.chatDraft && state.threadId) {
    const thread = state.threads.find((item) => item.id === state.threadId);
    if (thread?.projectId) {
      const key: PlaceKey = `project:${thread.projectId}`;
      if (!state.pinnedSlots || state.pinnedSlots.includes(key)) return key;
    }
  }
  return undefined;
}
