import { useRouter } from "expo-router";
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { radius, space, useThemeColors } from "../../lib/theme";
import { Icon } from "./Icon";
import { Text } from "./Text";

export interface OfflineBannerProps {
  computerName?: string;
  savedAt?: string;
  whatWorks: string;
  onRetry?: () => void;
  retrying?: boolean;
  showSavedChats?: boolean;
  showSwitchComputer?: boolean;
  style?: StyleProp<ViewStyle>;
}

/**
 * Shared calm offline strip: names what still works and offers Try again,
 * Saved chats, and Switch computer without a heavy bordered box.
 */
export function OfflineBanner({
  computerName,
  savedAt,
  whatWorks,
  onRetry,
  retrying = false,
  showSavedChats = false,
  showSwitchComputer = false,
  style,
}: OfflineBannerProps) {
  const router = useRouter();
  const c = useThemeColors();
  const name = computerName?.trim() || "Your computer";
  const title = savedAt ? `${name} isn't answering · saved at ${savedAt}` : `${name} isn't answering`;

  return (
    <View
      accessibilityRole="alert"
      style={[styles.wrap, { backgroundColor: c.warnSoft, borderRadius: radius.sm }, style]}
    >
      <View style={styles.head}>
        <Icon name="wifi-off" size={15} color={c.warn} />
        <Text variant="meta" weight="medium" tone="warn" style={styles.flex1}>
          {title}
        </Text>
      </View>
      <Text variant="meta" tone="muted">
        {whatWorks}
      </Text>
      <View style={styles.actions}>
        {onRetry ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Try again"
            disabled={retrying}
            hitSlop={8}
            onPress={onRetry}
          >
            <Text variant="meta" weight="medium" tone="accent" style={retrying ? styles.dim : undefined}>
              {retrying ? "Trying…" : "Try again"}
            </Text>
          </Pressable>
        ) : null}
        {showSavedChats ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Saved chats"
            hitSlop={8}
            onPress={() => router.push("/chat")}
          >
            <Text variant="meta" tone="muted">
              Saved chats
            </Text>
          </Pressable>
        ) : null}
        {showSwitchComputer ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Switch computer"
            hitSlop={8}
            onPress={() => router.push("/pods")}
          >
            <Text variant="meta" tone="muted">
              Switch computer
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    marginHorizontal: space.gutter,
    paddingHorizontal: space.md,
    paddingVertical: 10,
    gap: space.xs,
  },
  head: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.gutter,
    paddingTop: 2,
  },
  dim: {
    opacity: 0.5,
  },
  flex1: {
    flex: 1,
  },
});
