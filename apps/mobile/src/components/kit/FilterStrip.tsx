import { Pressable, ScrollView, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { radius, space, useThemeColors } from "../../lib/theme";
import { useInsideSheet } from "./Sheet";
import { Text } from "./Text";

export interface FilterOption<T extends string> {
  value: T;
  label: string;
  count?: number;
}

export interface FilterStripProps<T extends string> {
  options: readonly FilterOption<T>[];
  value: T;
  onChange: (value: T) => void;
  scrollable?: boolean;
  style?: StyleProp<ViewStyle>;
}

/**
 * Flat horizontal filter / tab strip — no framed container box around the options.
 * Active item uses the single neutral surface or subtle accent indicator.
 */
export function FilterStrip<T extends string>({
  options,
  value,
  onChange,
  scrollable = false,
  style,
}: FilterStripProps<T>) {
  const c = useThemeColors();
  const inSheet = useInsideSheet();

  const items = options.map((option) => {
    const selected = option.value === value;
    const text = option.count !== undefined && option.count > 0 ? `${option.label} ${option.count}` : option.label;
    return (
      <Pressable
        key={option.value}
        accessibilityRole="tab"
        accessibilityState={{ selected }}
        accessibilityLabel={option.label}
        hitSlop={4}
        unstable_pressDelay={0}
        onPress={() => onChange(option.value)}
        style={({ pressed }) => [
          styles.item,
          {
            backgroundColor: selected ? (inSheet ? c.accentSoft : c.surface) : pressed ? c.press : inSheet ? c.canvas : "transparent",
            borderColor: inSheet && !selected ? c.line : "transparent",
            borderWidth: inSheet ? StyleSheet.hairlineWidth : 0,
            borderRadius: radius.sm,
          },
        ]}
      >
        <Text
          variant="meta"
          weight={selected ? "semibold" : "medium"}
          tone={selected ? (inSheet ? "accent" : "default") : "muted"}
          numberOfLines={1}
        >
          {text}
        </Text>
      </Pressable>
    );
  });

  if (scrollable) {
    return (
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        accessibilityRole="tablist"
        contentContainerStyle={[styles.scrollRow, style]}
      >
        {items}
      </ScrollView>
    );
  }

  return (
    <View accessibilityRole="tablist" style={[styles.row, style]}>
      {items}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    paddingHorizontal: space.gutter,
  },
  scrollRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    paddingHorizontal: space.gutter,
  },
  item: {
    minHeight: 36,
    paddingHorizontal: 12,
    alignItems: "center",
    justifyContent: "center",
  },
});
