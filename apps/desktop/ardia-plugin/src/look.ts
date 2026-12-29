import { call } from "ardia/browser";
import { get, remove, set } from "ardia/storage";

// Ardia's own settings for the look Helm's owner chose. They are the person's settings, so nothing here
// runs by itself: "Use Helm's Look" sets them and "Restore My Look" puts the earlier ones back.
const LOOK = {
  tabLayout: "sidebar", autoHideTabs: false, sidebarWidth: 200, balancedTopApps: false,
  elementOutlines: false, selectedTabGlow: "off", selectedTopApp: "fill", extendWebsiteColor: false,
  showSidebarButton: false, showTabMenuButton: false, showBookmarks: false, showClearButton: false, showProfileDots: false,
};
type Saved = { settings: Record<string, unknown>; profile: string; color: string; theme: unknown };

export async function useLook() {
  const profiles = await call("profiles.list", {}) as any[];
  const profile = profiles.find((item) => item.default) ?? profiles[0];
  if (!(await get("look"))) {
    const settings = await call("settings.get", { keys: Object.keys(LOOK) }) as Record<string, unknown>;
    await set("look", { settings, profile: profile.id, color: profile.color, theme: profile.theme } satisfies Saved);
  }
  await call("settings.set", { values: LOOK });
  await call("profiles.setLook", { profile: profile.id, color: "blue" });
}

export async function restoreLook() {
  const saved = await get("look") as Saved | null;
  if (!saved) return;
  await call("settings.set", { values: saved.settings });
  await call("profiles.setLook", { profile: saved.profile, color: saved.color, ...(saved.theme ? { theme: saved.theme } : {}) });
  await remove("look");
}
