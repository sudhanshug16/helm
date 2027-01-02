import type { PropsWithChildren, ReactNode } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { space } from "../../lib/theme";
import { Text } from "./Text";

export interface SectionProps extends PropsWithChildren {
  title?: string;
  detail?: string;
  action?: ReactNode | { label: string; onPress: () => void };
  /** True adds 16 px horizontal padding to the heading (when children are full-bleed rows). */
  insetHeading?: boolean;
  style?: StyleProp<ViewStyle>;
}

/**
 * Flat section separated by space — quiet sentence-case heading, no uppercase, no card box.
 */
export function Section({
  title,
  detail,
  action,
  insetHeading = true,
  style,
  children,
}: SectionProps) {
  const renderedAction =
    action && typeof action === "object" && "label" in action && "onPress" in action ? (
      <Pressable accessibilityRole="button" hitSlop={8} onPress={action.onPress}>
        <Text variant="meta" weight="medium" tone="accent">
          {action.label}
        </Text>
      </Pressable>
    ) : (
      (action as ReactNode)
    );

  return (
    <View style={[styles.section, style]}>
      {title || renderedAction ? (
        <View style={[styles.header, insetHeading ? styles.inset : null]}>
          <View style={styles.titleGroup}>
            {title ? (
              <Text accessibilityRole="header" variant="meta" weight="medium" tone="subtle">
                {title}
              </Text>
            ) : null}
            {detail ? (
              <Text variant="caption" tone="subtle">
                {detail}
              </Text>
            ) : null}
          </View>
          {renderedAction}
        </View>
      ) : null}
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  section: {
    gap: space.xxs,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
    paddingTop: space.xs,
    paddingBottom: space.xs,
  },
  inset: {
    paddingHorizontal: space.gutter,
  },
  titleGroup: {
    flexDirection: "row",
    alignItems: "baseline",
    gap: space.sm,
    flexShrink: 1,
  },
});
