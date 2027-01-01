import AsyncStorage from "@react-native-async-storage/async-storage";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type PropsWithChildren } from "react";
import { useColorScheme } from "react-native";

export type ThemeMode = "dark" | "light" | "system";
export type ColorScheme = "dark" | "light";

export interface ThemeColors {
  bg: string;
  panel: string;
  panelAlt: string;
  line: string;
  text: string;
  muted: string;
  primary: string;
  primaryInk: string;
  accent: string;
  accentSoft: string;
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
  bg: "#090a0d", panel: "#13161d", panelAlt: "#1a1e27", line: "#2d313a",
  text: "#f3f4f6", muted: "#9ba1ae", primary: "#e5e7eb", primaryInk: "#0b0c10",
  accent: "#38bdf8", accentSoft: "#102838", violet: "#a78bfa", violetSoft: "#231d3b",
  green: "#34d399", greenDark: "#122b20", gold: "#fbbf24", goldDark: "#33260c",
  red: "#ff8598", redDark: "#351e26",
};

export const lightColors: ThemeColors = {
  bg: "#f6f7f9", panel: "#ffffff", panelAlt: "#eef0f4", line: "#d9dde4",
  text: "#111318", muted: "#575e6b", primary: "#111318", primaryInk: "#ffffff",
  accent: "#0369a1", accentSoft: "#e6f3fb", violet: "#6d28d9", violetSoft: "#efe9fe",
  green: "#047857", greenDark: "#e6f6ef", gold: "#92400e", goldDark: "#fef4e0",
  red: "#be123c", redDark: "#feecee",
};

export interface ThemeValue {
  mode: ThemeMode;
  scheme: ColorScheme;
  colors: ThemeColors;
  setMode: (mode: ThemeMode) => void;
}

const isMode = (value: unknown): value is ThemeMode => value === "dark" || value === "light" || value === "system";

const ThemeContext = createContext<ThemeValue>({ mode: "dark", scheme: "dark", colors: darkColors, setMode: () => undefined });

export function resolveScheme(mode: ThemeMode, system: string | null | undefined): ColorScheme {
  if (mode === "system") return system === "light" ? "light" : "dark";
  return mode;
}

export function ThemeProvider({ children }: PropsWithChildren) {
  const system = useColorScheme();
  const [mode, setModeState] = useState<ThemeMode>("dark");
  useEffect(() => {
    let active = true;
    void AsyncStorage.getItem(THEME_MODE_KEY).then((stored) => {
      if (active && isMode(stored)) setModeState(stored);
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);
  const setMode = useCallback((next: ThemeMode) => {
    setModeState(next);
    void AsyncStorage.setItem(THEME_MODE_KEY, next).catch(() => undefined);
  }, []);
  const value = useMemo<ThemeValue>(() => {
    const scheme = resolveScheme(mode, system);
    return { mode, scheme, colors: scheme === "light" ? lightColors : darkColors, setMode };
  }, [mode, setMode, system]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export const useTheme = () => useContext(ThemeContext);
export const useThemeColors = () => useContext(ThemeContext).colors;
