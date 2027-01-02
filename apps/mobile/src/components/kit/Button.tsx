import type { ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { layout, radius, useThemeColors, type ThemeColors } from "../../lib/theme";
import { Icon, type IconName } from "./Icon";
import { Text } from "./Text";

export type ButtonTone = "primary" | "secondary" | "accent" | "ghost" | "danger";
export type ButtonSize = "sm" | "md";

export interface ButtonProps {
  label: string;
  onPress: () => void;
  tone?: ButtonTone;
  size?: ButtonSize;
  icon?: IconName | ReactNode;
  loading?: boolean;
  disabled?: boolean;
  fullWidth?: boolean;
  accessibilityLabel?: string;
  testID?: string;
  style?: StyleProp<ViewStyle>;
}

function buttonPalette(c: ThemeColors, tone: ButtonTone, pressed: boolean) {
  switch (tone) {
    case "primary":
      return { bg: c.primary, ink: c.primaryInk, overlay: pressed ? "rgba(128, 128, 128, 0.18)" : "transparent" };
    case "accent":
      return { bg: c.accent, ink: c.accentInk, overlay: pressed ? "rgba(0, 0, 0, 0.14)" : "transparent" };
    case "danger":
      return { bg: pressed ? c.press : c.dangerSoft, ink: c.danger, overlay: "transparent" };
    case "ghost":
      return { bg: pressed ? c.press : "transparent", ink: c.text, overlay: "transparent" };
    case "secondary":
    default:
      return { bg: pressed ? c.press : c.surface, ink: c.text, overlay: "transparent" };
  }
}

export function Button({
  label,
  onPress,
  tone = "secondary",
  size = "md",
  icon,
  loading = false,
  disabled = false,
  fullWidth = false,
  accessibilityLabel,
  testID,
  style,
}: ButtonProps) {
  const c = useThemeColors();
  const inactive = disabled || loading;
  const small = size === "sm";

  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: inactive, busy: loading }}
      disabled={inactive}
      hitSlop={small ? 4 : undefined}
      onPress={onPress}
      unstable_pressDelay={0}
      style={({ pressed }) => {
        const pal = buttonPalette(c, tone, !inactive && pressed);
        return [
          styles.base,
          {
            minHeight: small ? 36 : layout.minHit,
            paddingHorizontal: small ? 12 : 16,
            borderRadius: radius.sm,
            backgroundColor: pal.bg,
            ...(fullWidth ? { width: "100%" } : { alignSelf: "flex-start" }),
            ...(disabled ? { opacity: 0.45 } : null),
          },
          style,
        ];
      }}
    >
      {({ pressed }) => {
        const pal = buttonPalette(c, tone, !inactive && pressed);
        return (
          <>
            {pal.overlay !== "transparent" ? (
              <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: pal.overlay, borderRadius: radius.sm }]} />
            ) : null}
            {loading ? (
              <ActivityIndicator size="small" color={pal.ink} />
            ) : typeof icon === "string" ? (
              <Icon name={icon as IconName} size={small ? 15 : 17} color={pal.ink} />
            ) : (
              icon ?? null
            )}
            <Text
              variant={small ? "meta" : "body"}
              weight="medium"
              numberOfLines={1}
              style={{ color: pal.ink }}
            >
              {label}
            </Text>
          </>
        );
      }}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    overflow: "hidden",
  },
});
