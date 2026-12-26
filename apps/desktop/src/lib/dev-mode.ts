import { useEffect } from "react";
import { create, type StateCreator } from "zustand";

export const DEVELOPER_MODE_KEY = "helm.developerMode";

export function parseDeveloperMode(value: string | null): boolean | null {
  if (value === "on") return true;
  if (value === "off") return false;
  return null;
}

export function savedDeveloperMode(): boolean | null {
  try {
    return parseDeveloperMode(localStorage.getItem(DEVELOPER_MODE_KEY));
  } catch {
    return null;
  }
}

export function saveDeveloperMode(enabled: boolean): void {
  try {
    localStorage.setItem(DEVELOPER_MODE_KEY, enabled ? "on" : "off");
  } catch {
    /* storage may be disabled */
  }
}

export function clearSavedDeveloperMode(): void {
  try {
    localStorage.removeItem(DEVELOPER_MODE_KEY);
  } catch {
    /* storage may be disabled */
  }
}

/**
 * Resolve effective Developer Mode: an explicit user choice (`"on"` / `"off"`) always wins;
 * when unset (`null`), gracefully auto-enable if an existing T3 Code setup/watch was detected.
 */
export function resolveDeveloperMode(explicit: boolean | null, detectedT3: boolean): boolean {
  return explicit ?? detectedT3;
}

/** Pure detection helper for existing T3 Code watches or registered `t3code*` MCP servers. */
export function hasDetectedT3(state: { t3Watches?: readonly unknown[]; mcpServers?: readonly { id: string }[] }): boolean {
  return (state.t3Watches?.length ?? 0) > 0 || (state.mcpServers?.some((server) => /^t3code/i.test(server.id)) ?? false);
}

export interface DeveloperModeState {
  /** Persisted explicit toggle (`true` = `"on"`, `false` = `"off"`, `null` = unset). */
  explicit: boolean | null;
  /** True when the connected pod already has T3 Code watches or a `t3code*` MCP server. */
  detectedT3: boolean;
  /** Effective Developer Mode flag (`explicit ?? detectedT3`). */
  developerMode: boolean;
  setDeveloperMode(enabled: boolean): void;
  setDetectedT3(detected: boolean): void;
  resetForTests(): void;
}

const withDerivedDeveloperMode = (
  config: StateCreator<DeveloperModeState>,
): StateCreator<DeveloperModeState> => (set, get, api) => {
  const apply: typeof set = (partial, replace) => {
    const normalize = (prev: DeveloperModeState): DeveloperModeState => {
      const next = typeof partial === "function" ? partial(prev) : partial;
      const merged = (replace ? next : { ...prev, ...next }) as DeveloperModeState;
      const isObj = typeof next === "object" && next !== null;
      const hasExplicit = isObj && "explicit" in next;
      const hasDetected = isObj && "detectedT3" in next;
      const hasDerivedOnly = isObj && "developerMode" in next && !hasExplicit && !hasDetected;
      const explicit = hasDerivedOnly ? merged.developerMode : merged.explicit;
      const developerMode = resolveDeveloperMode(explicit, merged.detectedT3);
      if (merged.explicit === explicit && merged.developerMode === developerMode) return merged;
      return { ...merged, explicit, developerMode };
    };
    set(normalize, true);
  };
  api.setState = apply;
  return config(apply, get, api);
};

export const useDeveloperMode = create<DeveloperModeState>(
  withDerivedDeveloperMode((set) => {
    const initialExplicit = savedDeveloperMode();
    return {
      explicit: initialExplicit,
      detectedT3: false,
      developerMode: resolveDeveloperMode(initialExplicit, false),
      setDeveloperMode: (enabled) => {
        saveDeveloperMode(enabled);
        set({ explicit: enabled });
      },
      setDetectedT3: (detected) => {
        set((state) => (state.detectedT3 === detected ? state : { detectedT3: detected }));
      },
      resetForTests: () => {
        clearSavedDeveloperMode();
        set({ explicit: null, detectedT3: false, developerMode: false });
      },
    };
  }),
);

// Keep Zustand's server snapshot synced so `renderToStaticMarkup` tests always observe live store updates.
const serverSnapshot = useDeveloperMode.getInitialState();
useDeveloperMode.subscribe((state) => {
  Object.assign(serverSnapshot, state);
});

/** Effective Developer Mode selector. */
export function useIsDeveloperMode(): boolean {
  return useDeveloperMode((state) => state.developerMode);
}

/**
 * Listen for cross-window `localStorage` changes on `helm.developerMode` (main window ↔ pop-outs).
 * Returns a cleanup callback.
 */
export function installDeveloperModeStorageSync(
  target: Pick<Window, "addEventListener" | "removeEventListener"> | undefined = typeof window !== "undefined" ? window : undefined,
): () => void {
  if (!target) return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== DEVELOPER_MODE_KEY) return;
    const next = event.key === null ? savedDeveloperMode() : parseDeveloperMode(event.newValue);
    if (next !== useDeveloperMode.getState().explicit) {
      useDeveloperMode.setState({ explicit: next });
    }
  };
  target.addEventListener("storage", onStorage);
  return () => target.removeEventListener("storage", onStorage);
}

/**
 * Mount once at the app root (main window and pop-outs): follows Developer Mode changes made in
 * another Helm window via `localStorage` `storage` events.
 */
export function useDeveloperModeEffect(): void {
  useEffect(() => installDeveloperModeStorageSync(window), []);
}
