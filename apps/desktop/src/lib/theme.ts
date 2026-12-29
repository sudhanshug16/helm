import { useEffect } from "react";
import { create } from "zustand";
import { isBrowserTab } from "./browser-tab-flag";

export type ThemePref = "dark" | "light" | "system";

const THEME_KEY = "helm.theme";

/** In a browser tab Helm follows the browser, so its page matches the sidebar around it. */
const parseTheme = (value: string | null): ThemePref => (isBrowserTab() ? "system" : value === "light" || value === "system" ? value : "dark");

export function savedTheme(): ThemePref {
  try {
    return parseTheme(localStorage.getItem(THEME_KEY));
  } catch { return "dark"; }
}

/** What the browser around this tab said it looks like (Helm's Ardia plugin), when its pages can't tell. */
let browserTheme: "dark" | "light" | undefined;

export function resolveTheme(pref: ThemePref): "dark" | "light" {
  if (pref !== "system") return pref;
  if (browserTheme) return browserTheme;
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

/** Shared by the sidebar quick toggle and Settings → General. */
export const useThemePref = create<{ theme: ThemePref; setTheme(theme: ThemePref): void }>((set) => ({
  theme: savedTheme(),
  setTheme: (theme) => set({ theme }),
}));

/**
 * Mount once at the app root: applies + persists the theme, following the OS when set to System, and follows a
 * theme change made in another Helm window (the main window and its pop-outs share `localStorage`).
 */
export function useThemeEffect() {
  const theme = useThemePref((state) => state.theme);
  useEffect(() => {
    // `storage` fires only in the *other* windows of the same origin, never in the one that wrote.
    const onStorage = (event: StorageEvent) => {
      if (event.key !== THEME_KEY) return;
      const next = parseTheme(event.newValue);
      if (next !== useThemePref.getState().theme) useThemePref.getState().setTheme(next);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  useEffect(() => {
    const bare = isBrowserTab();
    const apply = () => {
      const resolved = resolveTheme(theme);
      const root = document.documentElement;
      root.dataset.theme = resolved;
      if (bare) root.dataset.browserTab = "";
      const canvas = bare ? getComputedStyle(root).getPropertyValue("--c-canvas").trim()
        : resolved === "dark" ? "#090a0d" : "#fafafb";
      document.querySelector('meta[name="theme-color"]')?.setAttribute("content", canvas);
    };
    apply();
    if (!bare) {
      try { localStorage.setItem(THEME_KEY, theme); } catch { /* storage may be disabled */ }
    }
    if (theme !== "system") return;
    const media = window.matchMedia("(prefers-color-scheme: light)");
    media.addEventListener("change", apply);
    const told = (event: MessageEvent) => {
      const next = event.source === window && event.origin === window.location.origin ? event.data?.helmTheme : undefined;
      if (next !== "dark" && next !== "light") return;
      browserTheme = next;
      apply();
    };
    if (bare) {
      window.addEventListener("message", told);
      window.postMessage("helm-theme?", window.location.origin);
    }
    return () => { media.removeEventListener("change", apply); window.removeEventListener("message", told); };
  }, [theme]);
}
