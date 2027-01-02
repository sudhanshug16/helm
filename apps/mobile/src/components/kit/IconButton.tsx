import type { ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, type StyleProp, type ViewStyle } from "react-native";
import { hapticSelection } from "../../lib/haptics";
import { layout, radius, useThemeColors, type ThemeColors } from "../../lib/theme";
import { Icon, type IconName } from "./Icon";

export type IconButtonTone = "ghost" | "surface" | "primary" | "accent" | "danger";
export type IconButtonSize = "sm" | "md" | "lg";

export interface IconButtonProps {
  icon: IconName | ReactNode;
  accessibilityLabel: string;
  onPress: () => void;
  onLongPress?: () => void;
  tone?: IconButtonTone;
  size?: IconButtonSize;
  iconSize?: number;
  color?: string;
  disabled?: boolean;
  loading?: boolean;
  selected?: boolean;
  testID?: string;
  style?: StyleProp<ViewStyle>;
}

const SIZE_MAP: Record<IconButtonSize, { box: number; icon: number; hitSlop: number }> = {
  sm: { box: 36, icon: 18, hitSlop: 4 },
  md: { box: layout.minHit, icon: 20, hitSlop: 0 },
  lg: { box: 52, icon: 22, hitSlop: 0 },
};

function iconPalette(c: ThemeColors, tone: IconButtonTone, pressed: boolean, selected: boolean) {
  switch (tone) {
    case "primary":
      return { bg: c.primary, ink: c.primaryInk };
    case "accent":
      return { bg: c.accent, ink: c.accentInk };
    case "danger":
      return { bg: pressed ? c.press : c.dangerSoft, ink: c.danger };
    case "surface":
      return { bg: pressed ? c.press : c.surface, ink: selected ? c.accent : c.text };
    case "ghost":
    default:
      return { bg: pressed ? c.press : selected ? c.surface : "transparent", ink: selected ? c.accent : c.text };
  }
}

export function IconButton({
  icon,
  accessibilityLabel,
  onPress,
  onLongPress,
  tone = "ghost",
  size = "md",
  iconSize,
  color,
  disabled = false,
  loading = false,
  selected = false,
  testID,
  style,
}: IconButtonProps) {
  const c = useThemeColors();
  const dims = SIZE_MAP[size];
  const inactive = disabled || loading;

  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: inactive, busy: loading, selected: selected || undefined }}
      disabled={inactive}
      hitSlop={dims.hitSlop || undefined}
      onPress={onPress}
      onLongPress={
        onLongPress
          ? () => {
              hapticSelection();
              onLongPress();
            }
          : undefined
      }
      unstable_pressDelay={0}
      style={({ pressed }) => {
        const pal = iconPalette(c, tone, !inactive && pressed, selected);
        return [
          styles.base,
          {
            width: dims.box,
            height: dims.box,
            borderRadius: radius.full,
            backgroundColor: pal.bg,
            ...(disabled ? { opacity: 0.4 } : null),
          },
          style,
        ];
      }}
    >
      {({ pressed }) => {
        const pal = iconPalette(c, tone, !inactive && pressed, selected);
        const ink = color ?? pal.ink;
        if (loading) return <ActivityIndicator size="small" color={ink} />;
        if (typeof icon === "string") return <Icon name={icon as IconName} size={iconSize ?? dims.icon} color={ink} />;
        return icon;
      }}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: {
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
});
