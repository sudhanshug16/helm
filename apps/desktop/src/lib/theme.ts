import { useEffect } from "react";

/** What the browser around this tab said it looks like (Helm's Ardia plugin), when its pages can't tell. */
let browserTheme: "dark" | "light" | undefined;

/** Helm follows what is around its pages: the browser, else the system. */
export function resolveTheme(): "dark" | "light" {
  if (browserTheme) return browserTheme;
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

/** Mount once at the app root: applies the theme and follows its changes. */
export function useThemeEffect() {
  useEffect(() => {
    const apply = () => {
      const root = document.documentElement;
      const next = resolveTheme();
      const changed = root.dataset.theme && root.dataset.theme !== next;
      if (changed) root.dataset.themeSwitching = "1";
      root.dataset.theme = next;
      root.dataset.browserTab = "";
      if (changed) {
        // Force synchronous repaint with transitions suppressed so no surface/button
        // freezes half-way in the previous theme when OS dark/light mode flips.
        void root.offsetHeight;
        delete root.dataset.themeSwitching;
      }
      document.querySelector('meta[name="theme-color"]')?.setAttribute("content", getComputedStyle(root).getPropertyValue("--c-canvas").trim());
    };
    apply();
    const media = window.matchMedia("(prefers-color-scheme: light)");
    media.addEventListener("change", apply);
    const told = (event: MessageEvent) => {
      const next = event.source === window && event.origin === window.location.origin ? event.data?.helmTheme : undefined;
      if (next !== "dark" && next !== "light") return;
      browserTheme = next;
      apply();
    };
    window.addEventListener("message", told);
    window.postMessage("helm-theme?", window.location.origin);
    return () => { media.removeEventListener("change", apply); window.removeEventListener("message", told); };
  }, []);
}
