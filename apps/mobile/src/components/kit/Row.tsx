import type { ReactNode } from "react";
import { Pressable, StyleSheet, View, useWindowDimensions, type StyleProp, type ViewStyle } from "react-native";
import { hapticSelection } from "../../lib/haptics";
import { layout, space, useThemeColors } from "../../lib/theme";
import { Icon } from "./Icon";
import { Text } from "./Text";

export interface RowProps {
  title: string;
  subtitle?: string | ReactNode;
  subtitleLines?: number;
  value?: string;
  meta?: string;
  leading?: ReactNode;
  trailing?: ReactNode;
  chevron?: boolean;
  onPress?: () => void;
  onPressIn?: () => void;
  onLongPress?: () => void;
  disabled?: boolean;
  selected?: boolean;
  destructive?: boolean;
  divider?: boolean;
  inset?: boolean;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  testID?: string;
  style?: StyleProp<ViewStyle>;
}

/**
 * Flat list row on the canvas — no borders, boxes, or shadows.
 * Press feedback tints the row background immediately (never dims row opacity).
 */
export function Row({
  title,
  subtitle,
  subtitleLines = 2,
  value,
  meta,
  leading,
  trailing,
  chevron = false,
  onPress,
  onPressIn,
  onLongPress,
  disabled = false,
  selected = false,
  destructive = false,
  divider = false,
  inset = true,
  accessibilityLabel,
  accessibilityHint,
  testID,
  style,
}: RowProps) {
  const c = useThemeColors();
  const { fontScale } = useWindowDimensions();
  const scale = Math.max(1, fontScale);
  const largeText = scale >= 1.2;
  const interactive = Boolean(onPress || onLongPress) && !disabled;

  const renderContent = (pressed: boolean) => (
    <View
      style={[
        styles.row,
        {
          minHeight: Math.round(layout.rowMinHeight * scale),
          paddingVertical: largeText ? 13 : 11,
          paddingHorizontal: inset ? space.gutter : 0,
          backgroundColor: pressed ? c.press : selected ? c.surface : "transparent",
          ...(divider ? { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.line } : null),
          ...(disabled ? { opacity: 0.45 } : null),
        },
        style,
      ]}
    >
      {leading ? <View style={styles.leading}>{leading}</View> : null}
      <View style={styles.body}>
        <View style={styles.titleLine}>
          <Text
            variant="row"
            weight="medium"
            tone={destructive ? "danger" : "default"}
            numberOfLines={largeText ? 2 : 1}
            style={styles.title}
          >
            {title}
          </Text>
          {meta ? (
            <Text variant="caption" tone="subtle" tabular numberOfLines={1}>
              {meta}
            </Text>
          ) : null}
        </View>
        {subtitle ? (
          typeof subtitle === "string" ? (
            <Text variant="meta" tone="muted" numberOfLines={largeText ? Math.max(subtitleLines, 3) : subtitleLines}>
              {subtitle}
            </Text>
          ) : (
            subtitle
          )
        ) : null}
      </View>
      {value ? (
        <Text
          variant="body"
          tone="muted"
          numberOfLines={largeText ? 2 : 1}
          style={[styles.value, largeText ? styles.valueLarge : null]}
        >
          {value}
        </Text>
      ) : null}
      {trailing ? <View style={styles.trailing}>{trailing}</View> : null}
      {chevron ? <Icon name="chevron-right" size={16} color={c.subtle} /> : null}
    </View>
  );

  if (!onPress && !onLongPress) {
    return renderContent(false);
  }

  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? (value ? `${title}, ${value}` : title)}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled, selected: selected || undefined }}
      disabled={disabled}
      onPress={onPress}
      onPressIn={onPressIn}
      onLongPress={
        onLongPress
          ? () => {
              hapticSelection();
              onLongPress();
            }
          : undefined
      }
      unstable_pressDelay={0}
    >
      {({ pressed }) => renderContent(interactive && pressed)}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 11,
  },
  leading: {
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  body: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  titleLine: {
    flexDirection: "row",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: 8,
  },
  title: {
    flex: 1,
    minWidth: 0,
  },
  value: {
    flexShrink: 1,
    maxWidth: "46%",
    textAlign: "right",
  },
  valueLarge: {
    maxWidth: "48%",
  },
  trailing: {
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
});
