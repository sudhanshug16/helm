import { Pressable, StyleSheet, View } from "react-native";
import { radius, space, useThemeColors } from "../../lib/theme";
import { Text } from "../kit";

export interface UndoBarProps {
  message?: string;
  actionLabel?: string;
  onAction?: () => void;
  onDismiss?: () => void;
}

/**
 * Quiet one-line bottom notice with optional Undo action (e.g. after swipe-archiving a chat).
 */
export function UndoBar({ message, actionLabel, onAction, onDismiss }: UndoBarProps) {
  const c = useThemeColors();
  if (!message) return null;

  return (
    <View
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      style={[
        styles.bar,
        {
          backgroundColor: c.surface,
          borderColor: c.lineStrong,
          borderRadius: radius.sm,
        },
      ]}
    >
      <Text variant="meta" numberOfLines={1} style={styles.message}>
        {message}
      </Text>
      {actionLabel && onAction ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={actionLabel}
          hitSlop={10}
          onPress={onAction}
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
    paddingVertical: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  message: {
    flex: 1,
    minWidth: 0,
  },
});
