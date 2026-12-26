import type { Project, WebApp } from "@helm/protocol";
import { sortWebApps } from "./browser";
import { activeProjects } from "./presentation";
import type { SidebarItemKey } from "./sidebar-order";

export type BuiltinPlaceId = "board" | "apps" | "clips" | "settings";
export type PlaceKey = `app:${string}` | `section:${BuiltinPlaceId}` | `project:${string}`;

export const MAX_PLACE_SLOTS = 9;
export const PINNED_PLACES_STORAGE_KEY = "helm.pinnedPlaces.v1";

export type PinnedPlaceSlots = (PlaceKey | null)[];

export interface UnpinnedPlaceEntry {
  key: PlaceKey;
  slot: number;
  unpinnedAt: number;
}

export interface PinnedPlacesState {
  /** Fixed 9-slot array (indices 0..8 map permanently to ⌘1..⌘9 / Ctrl+1..9). `null` = empty gap. */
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

export const emptySlots = (): PinnedPlaceSlots => Array<PlaceKey | null>(MAX_PLACE_SLOTS).fill(null);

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

export function normalizeSlots(raw: readonly (PlaceKey | null)[]): PinnedPlaceSlots {
  const out = emptySlots();
  const seen = new Set<PlaceKey>();
  for (let i = 0; i < MAX_PLACE_SLOTS; i++) {
    const item = raw[i];
    if (item && isValidPlaceKey(item) && !seen.has(item)) {
      seen.add(item);
      out[i] = item;
    }
  }
  return out;
}

export function readPinnedPlaces(): PinnedPlacesState {
  try {
    if (typeof localStorage === "undefined") return emptyPinnedPlacesState();
    const raw = localStorage.getItem(PINNED_PLACES_STORAGE_KEY);
    if (!raw) return emptyPinnedPlacesState();
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return emptyPinnedPlacesState();
    const obj = parsed as Record<string, unknown>;
    const rawSlots = Array.isArray(obj.slots) ? obj.slots : [];
    const slots = emptySlots();
    const seen = new Set<PlaceKey>();
    for (let i = 0; i < MAX_PLACE_SLOTS; i++) {
      const candidate = rawSlots[i];
      if (isValidPlaceKey(candidate) && !seen.has(candidate)) {
        seen.add(candidate);
        slots[i] = candidate;
      }
    }
    const recentlyUnpinned: UnpinnedPlaceEntry[] = [];
    if (Array.isArray(obj.recentlyUnpinned)) {
      for (const item of obj.recentlyUnpinned) {
        if (!item || typeof item !== "object") continue;
        const entry = item as Record<string, unknown>;
        if (isValidPlaceKey(entry.key) && typeof entry.slot === "number" && entry.slot >= 0 && entry.slot < MAX_PLACE_SLOTS) {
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
 * Resolve the effective 9-slot Places bar against the live pod's web apps and projects.
 *
 * - Before initial seeding (`!state.seeded`), seeds cleanly from the user's web apps (honoring any legacy
 *   `sidebarOrder`), followed by Board, Apps, and active Projects, capped at 9 slots.
 * - Once seeded, every existing slot index stays rock-solid (`null` gaps never shift later slots).
 * - Deleted web apps or archived/deleted projects become `null` without shifting neighbors.
 * - Newly created web apps (not in `explicitlyUnpinned`) take the lowest free slot if one is available.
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
    const out = emptySlots();
    const seen = new Set<PlaceKey>();
    let cursor = 0;
    const add = (key: PlaceKey) => {
      if (cursor >= MAX_PLACE_SLOTS || seen.has(key) || !exists(key)) return;
      seen.add(key);
      out[cursor++] = key;
    };
    // Respect prior sidebarOrder for web apps + board + apps first.
    for (const legacy of legacySidebarOrder) {
      if (legacy === "section:browser") continue;
      if (isValidPlaceKey(legacy)) add(legacy);
    }
    for (const app of sortedApps) add(`app:${app.id}`);
    add("section:board");
    add("section:apps");
    for (const project of liveProjects) add(`project:${project.id}`);
    return out;
  }

  const out = emptySlots();
  const seen = new Set<PlaceKey>();
  for (let i = 0; i < MAX_PLACE_SLOTS; i++) {
    const key = state.slots[i];
    if (key && exists(key) && !seen.has(key)) {
      seen.add(key);
      out[i] = key;
    }
  }

  const unpinnedSet = new Set(state.explicitlyUnpinned);
  for (const app of sortedApps) {
    const key: PlaceKey = `app:${app.id}`;
    if (seen.has(key) || unpinnedSet.has(key)) continue;
    const freeIdx = out.indexOf(null);
    if (freeIdx === -1) break;
    out[freeIdx] = key;
    seen.add(key);
  }
  return out;
}

/** Find which 0-based slot holds `key`, or -1 if unpinned. */
export function slotIndexOfPlace(slots: readonly (PlaceKey | null)[], key: PlaceKey): number {
  return slots.indexOf(key);
}

/**
 * Pin `key` into `preferredSlot` (if given and valid) or the lowest empty slot `0..8`.
 * Never shifts other pinned slots. If `preferredSlot` is already occupied by another place, swaps cleanly
 * (or moves the displaced place to the lowest empty slot if one exists).
 */
export function pinPlaceToSlot(
  state: PinnedPlacesState,
  currentResolvedSlots: readonly (PlaceKey | null)[],
  key: PlaceKey,
  preferredSlot?: number,
): { next: PinnedPlacesState; slot: number | null } {
  const slots = normalizeSlots(currentResolvedSlots);
  const existing = slots.indexOf(key);

  let targetSlot: number | null = null;
  if (preferredSlot !== undefined && Number.isInteger(preferredSlot) && preferredSlot >= 0 && preferredSlot < MAX_PLACE_SLOTS) {
    targetSlot = preferredSlot;
  } else if (existing >= 0) {
    targetSlot = existing;
  } else {
    const free = slots.indexOf(null);
    targetSlot = free >= 0 ? free : null;
  }

  if (targetSlot === null) {
    return { next: { ...state, slots, seeded: true }, slot: null };
  }

  if (existing >= 0 && existing !== targetSlot) {
    const displaced = slots[targetSlot];
    slots[targetSlot] = key;
    slots[existing] = displaced ?? null;
  } else if (existing === -1) {
    const displaced = slots[targetSlot];
    slots[targetSlot] = key;
    if (displaced) {
      const free = slots.indexOf(null);
      if (free >= 0) slots[free] = displaced;
    }
  }

  return {
    slot: targetSlot,
    next: {
      slots,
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
  for (let i = idx + 1; i < MAX_PLACE_SLOTS; i++) {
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
      slots,
      seeded: true,
      recentlyUnpinned,
      explicitlyUnpinned,
    },
  };
}

/** Swap or move a place from `fromSlot` to `toSlot` explicitly (e.g. via drag-and-drop). */
export function swapPlaceSlots(
  state: PinnedPlacesState,
  currentResolvedSlots: readonly (PlaceKey | null)[],
  fromSlot: number,
  toSlot: number,
): PinnedPlacesState {
  const slots = normalizeSlots(currentResolvedSlots);
  if (fromSlot === toSlot || fromSlot < 0 || fromSlot >= MAX_PLACE_SLOTS || toSlot < 0 || toSlot >= MAX_PLACE_SLOTS) {
    return { ...state, slots, seeded: true };
  }
  const a = slots[fromSlot] ?? null;
  const b = slots[toSlot] ?? null;
  slots[toSlot] = a;
  slots[fromSlot] = b;
  return { ...state, slots, seeded: true };
}

/**
 * Slots to render along the top bar: every occupied slot plus any interior empty gap (`null`) whose
 * index sits before a later occupied slot, so unpinning `⌘3` shows `+ ⌘3` right in place without
 * trailing clutter after the last pinned favorite.
 */
export function visiblePlaceBarSlots(slots: readonly (PlaceKey | null)[]): { slot: number; key: PlaceKey | null }[] {
  let lastOccupied = -1;
  for (let i = MAX_PLACE_SLOTS - 1; i >= 0; i--) {
    if (slots[i]) {
      lastOccupied = i;
      break;
    }
  }
  const out: { slot: number; key: PlaceKey | null }[] = [];
  for (let i = 0; i <= lastOccupied; i++) {
    out.push({ slot: i, key: slots[i] ?? null });
  }
  return out;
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
