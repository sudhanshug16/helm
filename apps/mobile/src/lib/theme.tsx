import AsyncStorage from "@react-native-async-storage/async-storage";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type PropsWithChildren } from "react";
import { AccessibilityInfo, Platform, useColorScheme } from "react-native";

export type ThemeMode = "dark" | "light" | "system";
export type ColorScheme = "dark" | "light";

/**
 * Helm mobile palette — aligned with desktop's Obsidian & Titanium tokens (`apps/desktop/src/styles.css`).
 *
 * Flat hierarchy:
 * - `canvas` (`bg`): page background. Lists sit directly on it without boxes or borders.
 * - `surface` (`panel`): the ONE elevated surface above canvas (code, table, composer, field, secondary button).
 * - `sheet`: bottom sheet & menu surface.
 * - `bubble`: own message surface (neutral, never blue with a border).
 * - `press` (`panelAlt`): immediate touch feedback tint (< 50 ms).
 * - `accent`: single color for active states. `warn` / `danger` only for trouble.
 */
export interface ThemeColors {
  // Canonical flat tokens
  canvas: string;
  surface: string;
  sheet: string;
  bubble: string;
  code: string;
  press: string;
  line: string;
  lineStrong: string;
  text: string;
  muted: string;
  subtle: string;
  primary: string;
  primaryInk: string;
  accent: string;
  accentSoft: string;
  accentInk: string;
  ok: string;
  okSoft: string;
  warn: string;
  warnSoft: string;
  danger: string;
  dangerSoft: string;
  scrim: string;

  // Legacy aliases kept until untouched Part 1/2 files finish migrating
  bg: string;
  panel: string;
  panelAlt: string;
  violet: string;
  violetSoft: string;
  green: string;
  greenDark: string;
  gold: string;
  goldDark: string;
  red: string;
  redDark: string;
}

export const THEME_MODE_KEY = "helm.theme.mode";

export const darkColors: ThemeColors = {
  canvas: "#090a0d",
  surface: "#13161d",
  sheet: "#161a23",
  bubble: "#171a22",
  code: "#0c0e12",
  press: "#1a1e27",
  line: "rgba(255, 255, 255, 0.08)",
  lineStrong: "rgba(255, 255, 255, 0.14)",
  text: "#f3f4f6",
  muted: "#a5acb9",
  subtle: "#838b9b",
  primary: "#e5e7eb",
  primaryInk: "#0b0c10",
  accent: "#38bdf8",
  accentSoft: "rgba(56, 189, 248, 0.12)",
  accentInk: "#090a0d",
  ok: "#34d399",
  okSoft: "rgba(52, 211, 153, 0.12)",
  warn: "#fbbf24",
  warnSoft: "rgba(251, 191, 36, 0.12)",
  danger: "#ff8598",
  dangerSoft: "rgba(255, 133, 152, 0.12)",
  scrim: "rgba(4, 5, 7, 0.62)",

  bg: "#090a0d",
  panel: "#13161d",
  panelAlt: "#1a1e27",
  violet: "#a78bfa",
  violetSoft: "rgba(167, 139, 250, 0.12)",
  green: "#34d399",
  greenDark: "rgba(52, 211, 153, 0.12)",
  gold: "#fbbf24",
  goldDark: "rgba(251, 191, 36, 0.12)",
  red: "#ff8598",
  redDark: "rgba(255, 133, 152, 0.12)",
};

export const lightColors: ThemeColors = {
  canvas: "#fafafb",
  surface: "#f1f2f5",
  sheet: "#ffffff",
  bubble: "#efeff1",
  code: "#f3f4f6",
  press: "#e8eaef",
  line: "rgba(15, 17, 22, 0.08)",
  lineStrong: "rgba(15, 17, 22, 0.14)",
  text: "#0e1015",
  muted: "#4b5160",
  subtle: "#666d7d",
  primary: "#15171d",
  primaryInk: "#f5f6f8",
  accent: "#025e91",
  accentSoft: "rgba(2, 94, 145, 0.10)",
  accentInk: "#ffffff",
  ok: "#047857",
  okSoft: "rgba(4, 120, 87, 0.09)",
  warn: "#92400e",
  warnSoft: "rgba(146, 64, 14, 0.09)",
  danger: "#be123c",
  dangerSoft: "rgba(190, 18, 60, 0.08)",
  scrim: "rgba(15, 17, 22, 0.34)",

  bg: "#fafafb",
  panel: "#f1f2f5",
  panelAlt: "#e8eaef",
  violet: "#6d28d9",
  violetSoft: "rgba(109, 40, 217, 0.09)",
  green: "#047857",
  greenDark: "rgba(4, 120, 87, 0.09)",
  gold: "#92400e",
  goldDark: "rgba(146, 64, 14, 0.09)",
  red: "#be123c",
  redDark: "rgba(190, 18, 60, 0.08)",
};

/**
 * Single typography scale across the entire phone app (size / lineHeight).
 * Weights are strictly 400, 500, 600 — no 700/800, no uppercase labels.
 */
export const typeScale = {
  caption: { fontSize: 12, lineHeight: 17 },
  meta: { fontSize: 13, lineHeight: 19 },
  body: { fontSize: 15, lineHeight: 22 },
  row: { fontSize: 16, lineHeight: 24 },
  title: { fontSize: 18, lineHeight: 26 },
  empty: { fontSize: 22, lineHeight: 30 },
} as const;

export type TypeScaleKey = keyof typeof typeScale;

export const fontWeight = {
  regular: "400" as const,
  medium: "500" as const,
  semibold: "600" as const,
};

export type FontWeightKey = keyof typeof fontWeight;

export const monoFont = Platform.select({
  ios: "Menlo",
  android: "monospace",
  default: "ui-monospace, Menlo, monospace",
});

/** Spacing ladder — 16 px side gutter everywhere. */
export const space = {
  xxs: 4,
  xs: 6,
  sm: 8,
  md: 12,
  gutter: 16,
  lg: 20,
  xl: 24,
  xxl: 32,
} as const;

/** Strictly three corner radii: 10, 16, full. */
export const radius = {
  sm: 10,
  md: 16,
  full: 9999,
} as const;

/** Motion timings (150-250 ms; spinner only after 300 ms). */
export const motion = {
  press: 50,
  fast: 150,
  normal: 200,
  slow: 250,
  spinnerDelay: 300,
} as const;

export const layout = {
  minHit: 44,
  rowMinHeight: 48,
  chatRowHeight: 62,
  headerHeight: 56,
  tabBarHeight: 54,
  maxContentWidth: 640,
} as const;

export interface ThemeValue {
  mode: ThemeMode;
  scheme: ColorScheme;
  colors: ThemeColors;
  reducedMotion: boolean;
  setMode: (mode: ThemeMode) => void;
}

const isMode = (value: unknown): value is ThemeMode => value === "dark" || value === "light" || value === "system";

const ThemeContext = createContext<ThemeValue>({
  mode: "system",
  scheme: "dark",
  colors: darkColors,
  reducedMotion: false,
  setMode: () => undefined,
});

export function resolveScheme(mode: ThemeMode, system: string | null | undefined): ColorScheme {
  if (mode === "system") return system === "light" ? "light" : "dark";
  return mode;
}

export function ThemeProvider({ children }: PropsWithChildren) {
  const system = useColorScheme();
  const [mode, setModeState] = useState<ThemeMode>("system");
  const [reducedMotion, setReducedMotion] = useState(false);

  useEffect(() => {
    let active = true;
    void AsyncStorage.getItem(THEME_MODE_KEY).then((stored) => {
      if (active && isMode(stored)) setModeState(stored);
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    try {
      void AccessibilityInfo?.isReduceMotionEnabled?.().then((enabled) => {
        if (active) setReducedMotion(Boolean(enabled));
      }).catch(() => undefined);
      const sub = AccessibilityInfo?.addEventListener?.("reduceMotionChanged", (enabled) => {
        if (active) setReducedMotion(Boolean(enabled));
      });
      return () => {
        active = false;
        sub?.remove?.();
      };
    } catch {
      return () => { active = false; };
    }
  }, []);

  const setMode = useCallback((next: ThemeMode) => {
    setModeState(next);
    void AsyncStorage.setItem(THEME_MODE_KEY, next).catch(() => undefined);
  }, []);

  const value = useMemo<ThemeValue>(() => {
    const scheme = resolveScheme(mode, system);
    return {
      mode,
      scheme,
      colors: scheme === "light" ? lightColors : darkColors,
      reducedMotion,
      setMode,
    };
  }, [mode, reducedMotion, setMode, system]);

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export const useTheme = () => useContext(ThemeContext);
export const useThemeColors = () => useContext(ThemeContext).colors;
export const useReducedMotion = () => useContext(ThemeContext).reducedMotion;
