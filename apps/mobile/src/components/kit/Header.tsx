import type { ReactNode } from "react";
import { useRouter } from "expo-router";
import { StyleSheet, View, useWindowDimensions, type StyleProp, type ViewStyle } from "react-native";
import { layout, space, useThemeColors } from "../../lib/theme";
import { IconButton } from "./IconButton";
import { Text } from "./Text";

export interface ScreenHeaderProps {
  title: string;
  /** Only for live state or key metadata (e.g. task key or pod name), never a page explanation. */
  subtitle?: string;
  /** Shows a back arrow button on the left (uses `onBack` or `router.back()`). */
  back?: boolean;
  onBack?: () => void;
  left?: ReactNode;
  right?: ReactNode;
  border?: boolean;
  style?: StyleProp<ViewStyle>;
}

/**
 * Calm, single-height screen header (`18/24` semibold title).
 */
export function ScreenHeader({
  title,
  subtitle,
  back = false,
  onBack,
  left,
  right,
  border = false,
  style,
}: ScreenHeaderProps) {
  const router = useRouter();
  const c = useThemeColors();
  const { fontScale } = useWindowDimensions();
  const showBack = back || Boolean(onBack);

  return (
    <View
      style={[
        styles.bar,
        {
          minHeight: Math.round(layout.headerHeight * Math.max(1, fontScale)),
          backgroundColor: c.canvas,
          paddingLeft: showBack ? space.xs : space.gutter,
          paddingRight: right ? space.xs : space.gutter,
          ...(border ? { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.line } : null),
        },
        style,
      ]}
    >
      {showBack ? (
        <IconButton
          icon="chevron-left"
          accessibilityLabel="Back"
          onPress={onBack ?? (() => (router.canGoBack() ? router.back() : router.replace("/")))}
        />
      ) : null}
      {left}
      <View style={styles.titleWrap}>
        <Text accessibilityRole="header" variant="title" weight="semibold" numberOfLines={1}>
          {title}
        </Text>
        {subtitle ? (
          <Text variant="caption" tone="muted" numberOfLines={1}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      {right ? <View style={styles.right}>{right}</View> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    minHeight: layout.headerHeight,
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: space.xs,
    gap: space.xs,
  },
  titleWrap: {
    flex: 1,
    minWidth: 0,
    justifyContent: "center",
    gap: 1,
  },
  right: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xxs,
    flexShrink: 0,
  },
});
