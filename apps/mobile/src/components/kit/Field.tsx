import { useState, type ReactNode } from "react";
import { StyleSheet, TextInput, View, type StyleProp, type TextInputProps, type ViewStyle } from "react-native";
import { layout, radius, space, typeScale, useThemeColors } from "../../lib/theme";
import { IconButton } from "./IconButton";
import { useInsideSheet } from "./Sheet";
import { Text } from "./Text";

export interface FieldProps extends TextInputProps {
  label?: string;
  hint?: string;
  error?: string;
  leading?: ReactNode;
  trailing?: ReactNode;
  onClear?: () => void;
  containerStyle?: StyleProp<ViewStyle>;
  inputContainerStyle?: StyleProp<ViewStyle>;
}

/**
 * Flat input on ONE surface level (`c.surface`, radius 10). No heavy frame.
 */
export function Field({
  label,
  hint,
  error,
  leading,
  trailing,
  onClear,
  containerStyle,
  inputContainerStyle,
  style,
  onFocus,
  onBlur,
  value,
  multiline,
  ...props
}: FieldProps) {
  const c = useThemeColors();
  const inSheet = useInsideSheet();
  const [focused, setFocused] = useState(false);
  const showClear = Boolean(onClear && typeof value === "string" && value.length > 0);

  return (
    <View style={[styles.wrap, containerStyle]}>
      {label ? (
        <Text variant="meta" weight="medium" tone="muted">
          {label}
        </Text>
      ) : null}
      <View
        style={[
          styles.box,
          {
            backgroundColor: inSheet ? c.canvas : c.surface,
            borderRadius: radius.sm,
            borderColor: error ? c.danger : focused ? c.lineStrong : inSheet ? c.line : "transparent",
            minHeight: multiline ? 88 : layout.minHit,
            alignItems: multiline ? "flex-start" : "center",
          },
          inputContainerStyle,
        ]}
      >
        {leading ? <View style={styles.adornment}>{leading}</View> : null}
        <TextInput
          {...props}
          value={value}
          multiline={multiline}
          accessibilityLabel={props.accessibilityLabel ?? label ?? props.placeholder}
          placeholderTextColor={c.subtle}
          selectionColor={c.accent}
          onFocus={(e) => {
            setFocused(true);
            onFocus?.(e);
          }}
          onBlur={(e) => {
            setFocused(false);
            onBlur?.(e);
          }}
          style={[
            styles.input,
            {
              color: c.text,
              fontSize: typeScale.body.fontSize,
              lineHeight: typeScale.body.lineHeight,
              paddingVertical: multiline ? 10 : 8,
            },
            style,
          ]}
        />
        {showClear ? (
          <IconButton
            icon="close"
            size="sm"
            iconSize={15}
            color={c.subtle}
            accessibilityLabel="Clear"
            onPress={onClear!}
          />
        ) : null}
        {trailing ? <View style={styles.adornment}>{trailing}</View> : null}
      </View>
      {error ? (
        <Text variant="caption" tone="danger" accessibilityLiveRegion="polite">
          {error}
        </Text>
      ) : hint ? (
        <Text variant="caption" tone="subtle">
          {hint}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    gap: space.xs,
  },
  box: {
    flexDirection: "row",
    borderWidth: 1,
    paddingHorizontal: space.md,
    gap: space.sm,
  },
  adornment: {
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  input: {
    flex: 1,
    minWidth: 0,
  },
});
