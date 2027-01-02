import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { radius, space, useThemeColors, type ThemeColors } from "../../lib/theme";
import { Text } from "../kit";
import { useInsideSheet } from "../kit/Sheet";
import type { BadgeTone } from "./types";

function badgePalette(c: ThemeColors, tone: BadgeTone): { bg: string; ink: string } {
  switch (tone) {
    case "ok":
      return { bg: c.okSoft, ink: c.ok };
    case "warn":
      return { bg: c.warnSoft, ink: c.warn };
    case "danger":
      return { bg: c.dangerSoft, ink: c.danger };
    case "accent":
      return { bg: c.accentSoft, ink: c.accent };
    default:
      return { bg: c.surface, ink: c.muted };
  }
}

/** Quiet flat status badge for app tables, details, and inline blocks (no borders, no heavy weights). */
export function AppBadge({ label, tone = "neutral" }: { label: string; tone?: BadgeTone }) {
  const c = useThemeColors();
  const pal = badgePalette(c, tone);
  return (
    <View style={[styles.badge, { backgroundColor: pal.bg, borderRadius: radius.sm }]}>
      <Text variant="caption" weight="medium" numberOfLines={1} style={{ color: pal.ink }}>
        {label}
      </Text>
    </View>
  );
}

/** Flat touchable option pill for form selects, category filters, and record tabs. */
export function AppOptionPill({
  label,
  selected = false,
  disabled = false,
  onPress,
}: {
  label: string;
  selected?: boolean;
  disabled?: boolean;
  onPress?: () => void;
}) {
  const c = useThemeColors();
  const inSheet = useInsideSheet();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected, disabled }}
      disabled={disabled || !onPress}
      hitSlop={4}
      unstable_pressDelay={0}
      onPress={onPress}
      style={({ pressed }) => [
        styles.pill,
        {
          backgroundColor: selected ? c.accentSoft : pressed ? c.press : inSheet ? c.canvas : c.surface,
          borderColor: inSheet && !selected ? c.line : "transparent",
          borderWidth: inSheet ? StyleSheet.hairlineWidth : 0,
          borderRadius: radius.sm,
          opacity: disabled ? 0.45 : 1,
        },
      ]}
    >
      <Text variant="meta" weight={selected ? "semibold" : "medium"} numberOfLines={1} tone={selected ? "accent" : "default"}>
        {label}
      </Text>
    </Pressable>
  );
}

/** Flat tinted notice box (alert / info / warning) with no border. */
export function AppNotice({
  tone = "accent",
  title,
  body,
  action,
}: {
  tone?: BadgeTone;
  title?: string;
  body?: string;
  action?: ReactNode;
}) {
  const c = useThemeColors();
  const pal = badgePalette(c, tone);
  return (
    <View accessibilityRole="alert" style={[styles.notice, { backgroundColor: pal.bg, borderRadius: radius.sm }]}>
      {title ? (
        <Text variant="meta" weight="semibold" style={{ color: pal.ink }}>
          {title}
        </Text>
      ) : null}
      {body ? (
        <Text variant="meta" tone="muted">
          {body}
        </Text>
      ) : null}
      {action ? <View style={styles.noticeAction}>{action}</View> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    alignSelf: "flex-start",
    maxWidth: "100%",
  },
  pill: {
    minHeight: 36,
    paddingHorizontal: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  notice: {
    padding: space.md,
    gap: space.xs,
  },
  noticeAction: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.sm,
    paddingTop: space.xxs,
  },
});
