import { Text as RNText, type StyleProp, type TextProps as RNTextProps, type TextStyle } from "react-native";
import { fontWeight, monoFont, typeScale, useThemeColors, type FontWeightKey, type ThemeColors, type TypeScaleKey } from "../../lib/theme";

export type TextVariant = TypeScaleKey;
export type TextWeight = FontWeightKey;
export type TextTone = "default" | "muted" | "subtle" | "accent" | "ok" | "warn" | "danger" | "primaryInk" | "accentInk";

export interface TextProps extends RNTextProps {
  variant?: TextVariant;
  weight?: TextWeight;
  tone?: TextTone;
  mono?: boolean;
  tabular?: boolean;
  align?: TextStyle["textAlign"];
  style?: StyleProp<TextStyle>;
}

const defaultWeight: Record<TextVariant, TextWeight> = {
  caption: "regular",
  meta: "regular",
  body: "regular",
  row: "regular",
  title: "semibold",
  empty: "semibold",
};

function resolveTone(c: ThemeColors, tone: TextTone): string {
  switch (tone) {
    case "muted": return c.muted;
    case "subtle": return c.subtle;
    case "accent": return c.accent;
    case "ok": return c.ok;
    case "warn": return c.warn;
    case "danger": return c.danger;
    case "primaryInk": return c.primaryInk;
    case "accentInk": return c.accentInk;
    default: return c.text;
  }
}

export function Text({
  variant = "body",
  weight,
  tone = "default",
  mono = false,
  tabular = false,
  align,
  style,
  ...props
}: TextProps) {
  const c = useThemeColors();
  const scale = typeScale[variant];
  const resolvedWeight = fontWeight[weight ?? defaultWeight[variant]];
  return (
    <RNText
      {...props}
      style={[
        {
          fontSize: scale.fontSize,
          lineHeight: scale.lineHeight,
          fontWeight: resolvedWeight,
          color: resolveTone(c, tone),
          ...(mono ? { fontFamily: monoFont } : null),
          ...(tabular ? { fontVariant: ["tabular-nums"] } : null),
          ...(align ? { textAlign: align } : null),
          ...(variant === "title" || variant === "empty" ? { letterSpacing: -0.25 } : null),
        },
        style,
      ]}
    />
  );
}
