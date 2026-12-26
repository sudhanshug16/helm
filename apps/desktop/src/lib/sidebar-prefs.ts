import { useEffect } from "react";
import { create } from "zustand";

export const SIDEBAR_COLLAPSED_KEY = "helm.sidebar.collapsed";

const parseCollapsed = (value: string | null): boolean => value !== "off";

/** Read persisted sidebar collapsed state. Defaults to `true` (collapsed) when unset. */
export function readSidebarCollapsed(): boolean {
  try {
    return parseCollapsed(localStorage.getItem(SIDEBAR_COLLAPSED_KEY));
  } catch {
    return true;
  }
}

export function saveSidebarCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? "on" : "off");
  } catch {
    /* storage may be disabled */
  }
}

export interface SidebarPrefsState {
  collapsed: boolean;
  setSidebarCollapsed(collapsed: boolean): void;
  toggleSidebarCollapsed(): void;
}

/** Persisted user preference for whether the left sidebar is collapsed (`localStorage["helm.sidebar.collapsed"]`). */
export const useSidebarPrefs = create<SidebarPrefsState>((set, get) => ({
  collapsed: readSidebarCollapsed(),
  setSidebarCollapsed: (collapsed) => {
    saveSidebarCollapsed(collapsed);
    set({ collapsed });
  },
  toggleSidebarCollapsed: () => {
    const next = !get().collapsed;
    saveSidebarCollapsed(next);
    set({ collapsed: next });
  },
}));

// Keep Zustand's server snapshot (`getInitialState`) in sync so `renderToStaticMarkup` tests observe live state.
useSidebarPrefs.subscribe((state) => {
  useSidebarPrefs.getInitialState().collapsed = state.collapsed;
});

/** Derived visibility: the sidebar is expanded when pinned open OR temporarily overlay-expanded (via ⌘⌘ peek or hover-hold). */
export function isSidebarVisible(collapsed: boolean, peekOpen: boolean, hoverOpen = false): boolean {
  return !collapsed || peekOpen || hoverOpen;
}

/** Cross-window `storage` sync for the collapsed sidebar preference. Mount once in `AppShell`. */
export function useSidebarPrefsEffect(): void {
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== SIDEBAR_COLLAPSED_KEY) return;
      const next = parseCollapsed(event.key === null ? null : event.newValue);
      if (next !== useSidebarPrefs.getState().collapsed) {
        useSidebarPrefs.setState({ collapsed: next });
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
}
