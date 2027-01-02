import { useMemo } from "react";
import { DarkTheme, DefaultTheme, ThemeProvider as NavigationThemeProvider, type Theme } from "@react-navigation/native";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { StyleSheet } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { HelmSession } from "../src/lib/helm";
import { useTheme } from "../src/lib/theme";

/**
 * Bridges the Helm theme (Dark / Light / System) into React Navigation and the status bar.
 * Launch reasons (Quick Settings tile, voice keyboard) are routed by `HelmSession` itself
 * (`HelmOpenReasonHandler` in `helm.tsx`), so nothing is consumed here to avoid double navigation.
 */
function ThemedNavigation() {
  const { scheme, colors } = useTheme();
  const theme = useMemo<Theme>(() => {
    const base = scheme === "dark" ? DarkTheme : DefaultTheme;
    return {
      ...base,
      dark: scheme === "dark",
      colors: {
        ...base.colors,
        primary: colors.accent,
        background: colors.bg,
        card: colors.panel,
        text: colors.text,
        border: colors.line,
        notification: colors.red,
      },
    };
  }, [colors, scheme]);
  return (
    <NavigationThemeProvider value={theme}>
      <StatusBar style={scheme === "dark" ? "light" : "dark"} />
      <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.bg } }} />
    </NavigationThemeProvider>
  );
}

export default function RootLayout() {
  return (
    <GestureHandlerRootView style={StyleSheet.absoluteFill}>
      <KeyboardProvider>
        <HelmSession>
          <ThemedNavigation />
        </HelmSession>
      </KeyboardProvider>
    </GestureHandlerRootView>
  );
}
