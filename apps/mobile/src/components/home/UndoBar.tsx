import { Platform, Pressable, StyleSheet, View } from "react-native";
import { radius, space, useTheme } from "../../lib/theme";
import { Text } from "../kit";

export interface UndoBarProps {
  message?: string;
  actionLabel?: string;
  onAction?: () => void;
  onDismiss?: () => void;
}

/**
 * Floating one-line bottom notice with its own distinct elevated surface and optional Undo action.
 */
export function UndoBar({ message, actionLabel, onAction, onDismiss }: UndoBarProps) {
  const { colors: c, scheme } = useTheme();
  if (!message) return null;

  const surfaceBg = scheme === "dark" ? "#1d222d" : c.sheet;

  return (
    <View
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      style={[
        styles.bar,
        {
          backgroundColor: surfaceBg,
          borderColor: c.lineStrong,
          borderRadius: radius.sm,
        },
        Platform.OS === "ios"
          ? {
              shadowColor: "#000000",
              shadowOpacity: scheme === "dark" ? 0.45 : 0.14,
              shadowRadius: 12,
              shadowOffset: { width: 0, height: 4 },
            }
          : { elevation: 6 },
      ]}
    >
      <Text variant="meta" numberOfLines={2} style={styles.message}>
        {message}
      </Text>
      {actionLabel && onAction ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={actionLabel}
          hitSlop={10}
          onPress={onAction}
          style={styles.action}
        >
          <Text variant="meta" weight="semibold" tone="accent">
            {actionLabel}
          </Text>
        </Pressable>
      ) : onDismiss ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Dismiss"
          hitSlop={10}
          onPress={onDismiss}
          style={styles.action}
        >
          <Text variant="meta" tone="muted">
            Dismiss
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.md,
    paddingHorizontal: space.gutter,
    paddingVertical: 13,
    borderWidth: StyleSheet.hairlineWidth,
  },
  message: {
    flex: 1,
    minWidth: 0,
  },
  action: {
    flexShrink: 0,
  },
});
