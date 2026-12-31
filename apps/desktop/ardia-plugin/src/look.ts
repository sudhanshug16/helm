import { call } from "ardia/browser";
import { registerSlot, unregister } from "ardia/chrome";
import { snapshot } from "ardia/state";
import { get, remove, set } from "ardia/storage";
import { helm } from "./store";

// Ardia's own settings for Helm's look. They are the person's settings, so nothing here
// runs by itself: "Use Helm's Look" sets them and "Restore My Look" puts the earlier ones back.
const LOOK = {
  tabLayout: "sidebar", autoHideTabs: false, sidebarWidth: 222, balancedTopApps: false,
  elementOutlines: false, selectedTabGlow: "soft", selectedTopApp: "fill", extendWebsiteColor: false,
  showSidebarButton: false, showTabMenuButton: false, showBookmarks: false, showClearButton: false, showProfileDots: false,
  // Its "Search" above selected text lies over Cite in a chat.
  showSelectionSearch: false,
};
type Saved = { settings: Record<string, unknown>; profile: string; color: string; theme: unknown; blueTheme?: unknown };

let bookmarks: number | undefined;
export async function showBookmarks() {
  const saved = await get("look") as Saved | null;
  if (saved && bookmarks === undefined) {
    bookmarks = await registerSlot({ slot: "sidebar.pinned", key: saved.profile, mode: "append",
      view: "src/bookmarks.tsx", props: { profile: saved.profile } });
  }
}

/**
 * What was added to the look since it was put on: set once, with what was there before kept for "Restore My Look". Someone who
 * changes it back later keeps that.
 */
export async function completeLook() {
  const saved = await get("look") as Saved | null;
  const added = saved ? Object.keys(LOOK).filter((key) => !(key in saved.settings)) : [];
  if (!saved || !added.length) return;
  const before = await call("settings.get", { keys: added }) as Record<string, unknown>;
  await set("look", { ...saved, settings: { ...before, ...saved.settings } } satisfies Saved);
  await call("settings.set", { values: Object.fromEntries(Object.entries(LOOK).filter(([key]) => added.includes(key))) });
}

export async function useLook() {
  const profiles = await call("profiles.list", {}) as any[];
  const profile = profiles.find((item) => item.default) ?? profiles[0];
  if (!(await get("look"))) {
    const settings = await call("settings.get", { keys: Object.keys(LOOK) }) as Record<string, unknown>;
    // Profile themes override selection tokens. Selecting the blue preset via setLook
    // clears edits to that preset, so save them even when another colour is active.
    const themes = snapshot({ include: ["profiles"] }).profiles as Record<string, { presetThemes?: { blue?: unknown } }>;
    const blueTheme = themes[profile.id]?.presetThemes?.blue;
    await set("look", { settings, profile: profile.id, color: profile.color, theme: profile.theme, blueTheme } satisfies Saved);
  }
  await call("settings.set", { values: LOOK });
  await call("profiles.setLook", { profile: profile.id, color: "blue", theme: null });
  await showBookmarks();
}

export async function restoreLook() {
  const saved = await get("look") as Saved | null;
  if (!saved) return;
  if (bookmarks !== undefined) await unregister(bookmarks);
  bookmarks = undefined;
  delete helm.redrawBookmarks;
  await call("settings.set", { values: saved.settings });
  if (saved.color !== "blue" && saved.blueTheme) {
    await call("profiles.setLook", { profile: saved.profile, color: "blue", theme: saved.blueTheme });
  }
  await call("profiles.setLook", { profile: saved.profile, color: saved.color, ...(saved.theme ? { theme: saved.theme } : {}) });
  await remove("look");
}
