import { useEffect } from "react";
import { create } from "zustand";

export type ThemePref = "dark" | "light" | "system";

const THEME_KEY = "helm.theme";

const parseTheme = (value: string | null): ThemePref => (value === "light" || value === "system" ? value : "dark");

export function savedTheme(): ThemePref {
  try {
    return parseTheme(localStorage.getItem(THEME_KEY));
  } catch { return "dark"; }
}

export function resolveTheme(pref: ThemePref): "dark" | "light" {
  if (pref !== "system") return pref;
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
    const apply = () => {
      const resolved = resolveTheme(theme);
      document.documentElement.dataset.theme = resolved;
      document.querySelector('meta[name="theme-color"]')?.setAttribute("content", resolved === "dark" ? "#090a0d" : "#fafafb");
    };
    apply();
    try { localStorage.setItem(THEME_KEY, theme); } catch { /* storage may be disabled */ }
    if (theme !== "system") return;
    const media = window.matchMedia("(prefers-color-scheme: light)");
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [theme]);
}
