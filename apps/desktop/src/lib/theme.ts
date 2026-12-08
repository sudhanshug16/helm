import { useEffect } from "react";
import { create } from "zustand";

export type ThemePref = "dark" | "light" | "system";

export function savedTheme(): ThemePref {
  try {
    const value = localStorage.getItem("helm.theme");
    return value === "light" || value === "system" ? value : "dark";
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

/** Mount once at the app root: applies + persists the theme, following the OS when set to System. */
export function useThemeEffect() {
  const theme = useThemePref((state) => state.theme);
  useEffect(() => {
    const apply = () => {
      const resolved = resolveTheme(theme);
      document.documentElement.dataset.theme = resolved;
      document.querySelector('meta[name="theme-color"]')?.setAttribute("content", resolved === "dark" ? "#090a0d" : "#fafafb");
    };
    apply();
    try { localStorage.setItem("helm.theme", theme); } catch { /* storage may be disabled */ }
    if (theme !== "system") return;
    const media = window.matchMedia("(prefers-color-scheme: light)");
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [theme]);
}
