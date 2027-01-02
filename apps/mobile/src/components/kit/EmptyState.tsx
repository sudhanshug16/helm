import type { ReactNode } from "react";
import { Platform, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { space, useThemeColors } from "../../lib/theme";
import { Button } from "./Button";
import { Icon, type IconName } from "./Icon";
import { Text } from "./Text";

export interface EmptyStateProps {
  title: string;
  body?: string;
  icon?: IconName | ReactNode;
  action?: ReactNode;
  actionLabel?: string;
  onAction?: () => void;
  style?: StyleProp<ViewStyle>;
}

/**
 * Flat empty state — the only place the 22/28 type step is used.
 */
export function EmptyState({
  title,
  body,
  icon,
  action,
  actionLabel,
  onAction,
  style,
}: EmptyStateProps) {
  const c = useThemeColors();
  return (
    <View style={[styles.wrap, style]}>
      {typeof icon === "string" ? (
        <View style={styles.icon}>
          <Icon name={icon as IconName} size={28} color={c.subtle} strokeWidth={1.5} />
        </View>
      ) : (
        icon ?? null
      )}
      <Text variant="empty" weight="semibold" align="center" style={styles.title}>
        {title}
      </Text>
      {body ? (
        <Text variant="body" tone="muted" align="center" style={styles.body}>
          {body}
        </Text>
      ) : null}
      {action ? (
        <View style={styles.action}>{action}</View>
      ) : actionLabel && onAction ? (
        <View style={styles.action}>
          <Button label={actionLabel} tone="primary" onPress={onAction} />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: space.xl,
    paddingVertical: 40,
    gap: space.sm,
  },
  icon: {
    marginBottom: space.xxs,
  },
  title: {
    maxWidth: 264,
    ...(Platform.OS === "web" ? ({ textWrap: "balance" } as object) : null),
  },
  body: {
    maxWidth: 256,
    ...(Platform.OS === "web" ? ({ textWrap: "balance" } as object) : null),
  },
  action: {
    marginTop: space.md,
  },
});
