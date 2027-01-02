import { useEffect, useState } from "react";
import { ActivityIndicator, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { motion, space, useThemeColors, type ThemeColors } from "../../lib/theme";
import { Text } from "./Text";

export type StatusTone = "neutral" | "accent" | "ok" | "warn" | "danger";

function statusColor(c: ThemeColors, tone: StatusTone): string {
  switch (tone) {
    case "accent": return c.accent;
    case "ok": return c.ok;
    case "warn": return c.warn;
    case "danger": return c.danger;
    default: return c.subtle;
  }
}

export function StatusDot({
  tone = "neutral",
  color,
  size = 7,
}: {
  tone?: StatusTone;
  color?: string;
  size?: number;
}) {
  const c = useThemeColors();
  return (
    <View
      accessible={false}
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: color ?? statusColor(c, tone),
        flexShrink: 0,
      }}
    />
  );
}

/**
 * Renders a quiet spinner ONLY after `delayMs` (default 300 ms) so cached or fast loads never flash.
 * Never use this to replace content that is already on screen.
 */
export function DelayedSpinner({
  label,
  delayMs = motion.spinnerDelay,
  style,
}: {
  label?: string;
  delayMs?: number;
  style?: StyleProp<ViewStyle>;
}) {
  const c = useThemeColors();
  const [visible, setVisible] = useState(delayMs <= 0);

  useEffect(() => {
    if (delayMs <= 0) {
      setVisible(true);
      return;
    }
    const timer = setTimeout(() => setVisible(true), delayMs);
    return () => clearTimeout(timer);
  }, [delayMs]);

  if (!visible) return null;

  return (
    <View style={[styles.spinner, style]} accessibilityRole="progressbar" accessibilityLabel={label ?? "Loading"}>
      <ActivityIndicator size="small" color={c.subtle} />
      {label ? (
        <Text variant="meta" tone="muted">
          {label}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  spinner: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: space.sm,
    paddingVertical: space.xl,
  },
});
