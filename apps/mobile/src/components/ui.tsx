import { useEffect, useRef, useState, type PropsWithChildren, type ReactNode } from "react";
import { useRouter } from "expo-router";
import {
  ActivityIndicator, KeyboardAvoidingView, Modal, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Text,
  TextInput, View, type StyleProp, type TextInputProps, type ViewStyle,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { darkColors, useThemeColors, type ThemeColors } from "../lib/theme";

/** Dark palette for legacy static `StyleSheet` imports. Prefer `useThemeColors()` in components. */
export const colors = darkColors;

export const monoFont = Platform.select({ ios: "Menlo", default: "monospace" });

export function makeUi(c: ThemeColors) {
  return StyleSheet.create({
    safe: { flex: 1, backgroundColor: c.bg },
    page: { width: "100%", maxWidth: 620, alignSelf: "center", paddingHorizontal: 20, paddingTop: 16, paddingBottom: 32, gap: 18 },
    fill: { flex: 1, width: "100%", maxWidth: 620, alignSelf: "center" },
    header: { gap: 5, marginBottom: 4, flexShrink: 1 },
    headingRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 10 },
    heading: { fontSize: 34, fontWeight: "800", color: c.text, letterSpacing: -1.5 },
    subheading: { fontSize: 21, fontWeight: "800", color: c.text, letterSpacing: -0.5 },
    body: { fontSize: 15, color: c.text, lineHeight: 22 },
    muted: { fontSize: 13, color: c.muted, lineHeight: 19 },
    label: { fontSize: 13, color: c.text, fontWeight: "700" },
    mono: { fontFamily: monoFont, fontSize: 12, color: c.primary },
    panel: { backgroundColor: c.panel, borderWidth: 1, borderColor: c.line, borderRadius: 18, padding: 16, gap: 12 },
    panelClear: { borderColor: c.line, borderWidth: 1, borderRadius: 18, padding: 16, gap: 10 },
    row: { flexDirection: "row", alignItems: "center", gap: 10 },
    spread: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 },
    actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
    stack: { gap: 10 },
    divider: { borderTopColor: c.line, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 12 },
    input: { minHeight: 46, backgroundColor: c.bg, color: c.text, borderWidth: 1, borderColor: c.line, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15 },
    error: { color: c.red, fontSize: 13, lineHeight: 19 },
    success: { color: c.green, fontSize: 13, lineHeight: 19 },
    chip: { backgroundColor: c.panelAlt, borderRadius: 20, borderWidth: 1, borderColor: c.line, paddingVertical: 5, paddingHorizontal: 9 },
    chipText: { fontSize: 11, fontWeight: "700", color: c.muted },
  });
}

export type UiStyles = ReturnType<typeof makeUi>;
/** Legacy static styles (dark palette). Prefer `useUi()` for theme-aware styles. */
export const ui = makeUi(darkColors);
const themedUi = new WeakMap<ThemeColors, UiStyles>([[darkColors, ui]]);

/** Theme-aware version of `ui` (memoized per palette). */
export function useUi(): UiStyles {
  const c = useThemeColors();
  let styles = themedUi.get(c);
  if (!styles) {
    styles = makeUi(c);
    themedUi.set(c, styles);
  }
  return styles;
}

/* ------------------------------------------------------------------------ */
/* Layout                                                                   */
/* ------------------------------------------------------------------------ */

export function Screen({
  title, subtitle, badge, rightAction, refreshing = false, onRefresh, scrollable = true, children,
}: PropsWithChildren<{
  title: string; subtitle?: string; badge?: string; rightAction?: ReactNode;
  refreshing?: boolean; onRefresh?: () => void; scrollable?: boolean;
}>) {
  const s = useUi();
  const c = useThemeColors();
  const header = (
    <View style={s.headingRow}>
      <View style={s.header}>
        <Text accessibilityRole="header" style={s.heading}>{title}</Text>
        {subtitle && <Text style={s.muted}>{subtitle}</Text>}
      </View>
      <View style={s.row}>
        {badge && <View style={s.chip}><Text style={s.chipText}>{badge}</Text></View>}
        {rightAction}
      </View>
    </View>
  );
  return (
    <SafeAreaView style={s.safe} edges={["top", "left", "right"]}>
      <KeyboardAvoidingView style={s.safe} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        {scrollable ? (
          <ScrollView
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={s.page}
            refreshControl={onRefresh ? <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={c.muted} colors={[c.accent]} /> : undefined}
          >
            {header}
            {children}
          </ScrollView>
        ) : (
          <View style={s.fill}>
            <View style={{ paddingHorizontal: 20, paddingTop: 16, paddingBottom: 8 }}>{header}</View>
            <View style={{ flex: 1 }}>{children}</View>
          </View>
        )}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

/** Compact header for stack detail screens: Back + title/subtitle + optional right action. */
export function BackHeader({ title, subtitle, onBack, right }: {
  title: string; subtitle?: string; onBack?: () => void; right?: ReactNode;
}) {
  const router = useRouter();
  const c = useThemeColors();
  const s = useUi();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.line, backgroundColor: c.bg }}>
      <Pressable
        accessibilityRole="button" accessibilityLabel="Back" hitSlop={10}
        onPress={onBack ?? (() => router.canGoBack() ? router.back() : router.replace("/"))}
        style={({ pressed }) => ({ minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.6 : 1 })}
      >
        <Text style={{ color: c.text, fontSize: 26, fontWeight: "600", marginTop: -2 }}>‹</Text>
      </Pressable>
      <View style={{ flex: 1, gap: 1 }}>
        <Text accessibilityRole="header" numberOfLines={1} style={{ color: c.text, fontSize: 17, fontWeight: "800" }}>{title}</Text>
        {subtitle ? <Text numberOfLines={1} style={s.muted}>{subtitle}</Text> : null}
      </View>
      {right}
    </View>
  );
}

/* ------------------------------------------------------------------------ */
/* Controls                                                                 */
/* ------------------------------------------------------------------------ */

export type ButtonTone = "primary" | "normal" | "danger" | "accent" | "violet" | "ghost";

function toneColors(c: ThemeColors, tone: ButtonTone) {
  switch (tone) {
    case "primary": return { bg: c.primary, border: c.primary, ink: c.primaryInk };
    case "danger": return { bg: c.redDark, border: c.red + "55", ink: c.red };
    case "accent": return { bg: c.accent, border: c.accent, ink: "#ffffff" };
    case "violet": return { bg: c.violetSoft, border: c.violet + "66", ink: c.violet };
    case "ghost": return { bg: "transparent", border: "transparent", ink: c.text };
    default: return { bg: c.panelAlt, border: c.line, ink: c.text };
  }
}

export function Button({
  label, onPress, tone = "normal", disabled = false, size = "md", loading = false, accessibilityLabel, style,
}: {
  label: string; onPress: () => void; tone?: ButtonTone; disabled?: boolean; size?: "sm" | "md"; loading?: boolean;
  accessibilityLabel?: string; style?: StyleProp<ViewStyle>;
}) {
  const c = useThemeColors();
  const palette = toneColors(c, tone);
  const inactive = disabled || loading;
  const small = size === "sm";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: inactive, busy: loading }}
      disabled={inactive}
      onPress={onPress}
      style={({ pressed }) => [{
        minHeight: small ? 34 : 44, justifyContent: "center", alignItems: "center", flexDirection: "row", gap: 6,
        borderRadius: small ? 10 : 12, paddingHorizontal: small ? 10 : 13, paddingVertical: small ? 5 : 8, borderWidth: 1,
        backgroundColor: palette.bg, borderColor: palette.border,
        opacity: disabled ? 0.45 : pressed ? 0.74 : 1,
      }, style]}
    >
      {loading && <ActivityIndicator size="small" color={palette.ink} />}
      <Text style={{ fontWeight: "700", textAlign: "center", fontSize: small ? 12 : 13, color: palette.ink }}>{label}</Text>
    </Pressable>
  );
}

export function Field({ label, ...props }: TextInputProps & { label: string }) {
  const s = useUi();
  const c = useThemeColors();
  return (
    <View style={{ gap: 6 }}>
      <Text style={s.label}>{label}</Text>
      <TextInput {...props} accessibilityLabel={label} style={[s.input, props.style]} placeholderTextColor={c.muted} />
    </View>
  );
}

export function Panel({ children, title, style }: { children?: ReactNode; title?: string; style?: StyleProp<ViewStyle> }) {
  const s = useUi();
  return <View style={[s.panel, style]}>{title && <Text style={s.subheading}>{title}</Text>}{children}</View>;
}

export function ConnectPodCard() {
  const router = useRouter();
  return (
    <Panel title="Not connected to a Helm pod">
      <View style={ui.actions}>
        <Button label="Pair a pod" tone="primary" onPress={() => router.push("/device")} />
      </View>
    </Panel>
  );
}

export function Feedback({ text, error = false }: { text?: string; error?: boolean }) {
  const s = useUi();
  return text ? <Text accessibilityLiveRegion="polite" style={error ? s.error : s.success}>{text}</Text> : null;
}

export type Tone = "neutral" | "accent" | "violet" | "green" | "gold" | "red";

function toneInk(c: ThemeColors, tone: Tone) {
  switch (tone) {
    case "accent": return { ink: c.accent, soft: c.accentSoft };
    case "violet": return { ink: c.violet, soft: c.violetSoft };
    case "green": return { ink: c.green, soft: c.greenDark };
    case "gold": return { ink: c.gold, soft: c.goldDark };
    case "red": return { ink: c.red, soft: c.redDark };
    default: return { ink: c.muted, soft: c.panelAlt };
  }
}

export function Chip({ label, selected = false, onPress, tone = "neutral", disabled = false }: {
  label: string; selected?: boolean; onPress?: () => void; tone?: Tone; disabled?: boolean;
}) {
  const c = useThemeColors();
  const { ink, soft } = toneInk(c, tone);
  const body = (
    <Text style={{ fontSize: 12, fontWeight: "700", color: selected ? (tone === "neutral" ? c.primaryInk : ink) : (tone === "neutral" ? c.muted : ink) }}>{label}</Text>
  );
  const base: ViewStyle = {
    borderRadius: 20, borderWidth: 1, paddingVertical: 6, paddingHorizontal: 11,
    backgroundColor: selected ? (tone === "neutral" ? c.primary : soft) : c.panelAlt,
    borderColor: selected ? (tone === "neutral" ? c.primary : ink + "66") : c.line,
  };
  if (!onPress) return <View style={base}>{body}</View>;
  return (
    <Pressable
      accessibilityRole="button" accessibilityState={{ selected, disabled }} disabled={disabled} onPress={onPress}
      style={({ pressed }) => [base, { opacity: disabled ? 0.45 : pressed ? 0.7 : 1 }]}
    >{body}</Pressable>
  );
}

export function SegmentedControl<T extends string>({ options, value, onChange, disabled = false }: {
  options: readonly { value: T; label: string }[]; value: T; onChange: (value: T) => void; disabled?: boolean;
}) {
  const c = useThemeColors();
  return (
    <View accessibilityRole="tablist" style={{ flexDirection: "row", backgroundColor: c.panelAlt, borderRadius: 12, borderWidth: 1, borderColor: c.line, padding: 3, gap: 3 }}>
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Pressable
            key={option.value} accessibilityRole="tab" accessibilityState={{ selected, disabled }} disabled={disabled}
            onPress={() => onChange(option.value)}
            style={({ pressed }) => ({
              flex: 1, minHeight: 34, alignItems: "center", justifyContent: "center", borderRadius: 9,
              backgroundColor: selected ? c.panel : "transparent", opacity: disabled ? 0.45 : pressed ? 0.7 : 1,
              borderWidth: selected ? 1 : 0, borderColor: c.line,
            })}
          >
            <Text style={{ fontSize: 13, fontWeight: "700", color: selected ? c.text : c.muted }}>{option.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function Badge({ count, label, tone = "red" }: { count?: number; label?: string; tone?: Tone }) {
  const c = useThemeColors();
  const text = label ?? (count === undefined ? "" : count > 99 ? "99+" : String(count));
  if (!text || (count !== undefined && count <= 0 && !label)) return null;
  const { ink } = toneInk(c, tone);
  return (
    <View style={{ minWidth: 18, height: 18, borderRadius: 9, paddingHorizontal: 5, alignItems: "center", justifyContent: "center", backgroundColor: ink }}>
      <Text style={{ fontSize: 11, fontWeight: "800", color: tone === "neutral" ? c.bg : "#ffffff" }}>{text}</Text>
    </View>
  );
}

export function StatusDot({ tone = "neutral", color, size = 8, pulse = false }: { tone?: Tone; color?: string; size?: number; pulse?: boolean }) {
  const c = useThemeColors();
  const [dim, setDim] = useState(false);
  useEffect(() => {
    if (!pulse) return;
    const timer = setInterval(() => setDim((value) => !value), 600);
    return () => clearInterval(timer);
  }, [pulse]);
  return <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color ?? toneInk(c, tone).ink, opacity: pulse && dim ? 0.35 : 1 }} />;
}

export function SectionHeader({ title, action, detail }: { title: string; detail?: string; action?: ReactNode | { label: string; onPress: () => void } }) {
  const c = useThemeColors();
  const rendered = action && typeof action === "object" && "label" in action && "onPress" in action
    ? <Pressable accessibilityRole="button" hitSlop={8} onPress={action.onPress}><Text style={{ color: c.accent, fontWeight: "700", fontSize: 13 }}>{action.label}</Text></Pressable>
    : action as ReactNode;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10, marginTop: 4 }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8, flexShrink: 1 }}>
        <Text accessibilityRole="header" style={{ color: c.muted, fontSize: 12, fontWeight: "800", letterSpacing: 0.8, textTransform: "uppercase" }}>{title}</Text>
        {detail ? <Text style={{ color: c.muted, fontSize: 12 }}>{detail}</Text> : null}
      </View>
      {rendered}
    </View>
  );
}

export function ListRow({ title, subtitle, left, right, onPress, onLongPress, badge, disabled = false }: {
  title: string; subtitle?: string; left?: ReactNode; right?: ReactNode; onPress?: () => void; onLongPress?: () => void;
  badge?: number; disabled?: boolean;
}) {
  const c = useThemeColors();
  const content = (pressed: boolean) => (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12, paddingHorizontal: 14, backgroundColor: pressed ? c.panelAlt : c.panel, borderRadius: 14, borderWidth: 1, borderColor: c.line, opacity: disabled ? 0.5 : 1 }}>
      {left}
      <View style={{ flex: 1, gap: 2 }}>
        <Text numberOfLines={1} style={{ color: c.text, fontSize: 15, fontWeight: "700" }}>{title}</Text>
        {subtitle ? <Text numberOfLines={2} style={{ color: c.muted, fontSize: 13, lineHeight: 18 }}>{subtitle}</Text> : null}
      </View>
      {badge ? <Badge count={badge} /> : null}
      {right ?? (onPress ? <Text style={{ color: c.muted, fontSize: 20 }}>›</Text> : null)}
    </View>
  );
  if (!onPress && !onLongPress) return content(false);
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={title} disabled={disabled} onPress={onPress} onLongPress={onLongPress}>
      {({ pressed }) => content(pressed)}
    </Pressable>
  );
}

export function EmptyState({ title, body, action, icon }: { title: string; body?: string; action?: ReactNode; icon?: string }) {
  const c = useThemeColors();
  return (
    <View style={{ alignItems: "center", gap: 8, paddingVertical: 32, paddingHorizontal: 20 }}>
      {icon ? <Text style={{ fontSize: 30, color: c.muted }}>{icon}</Text> : null}
      <Text style={{ color: c.text, fontSize: 16, fontWeight: "800", textAlign: "center" }}>{title}</Text>
      {body ? <Text style={{ color: c.muted, fontSize: 13, lineHeight: 19, textAlign: "center" }}>{body}</Text> : null}
      {action ? <View style={{ marginTop: 6 }}>{action}</View> : null}
    </View>
  );
}

export function Banner({ tone = "accent", title, body, action, onDismiss }: {
  tone?: Tone; title: string; body?: string; action?: ReactNode; onDismiss?: () => void;
}) {
  const c = useThemeColors();
  const { ink, soft } = toneInk(c, tone);
  return (
    <View accessibilityRole="alert" style={{ backgroundColor: soft, borderColor: ink + "55", borderWidth: 1, borderRadius: 14, padding: 12, gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
        <View style={{ flex: 1, gap: 3 }}>
          <Text style={{ color: ink, fontWeight: "800", fontSize: 14 }}>{title}</Text>
          {body ? <Text style={{ color: c.text, fontSize: 13, lineHeight: 19 }}>{body}</Text> : null}
        </View>
        {onDismiss ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Dismiss" hitSlop={10} onPress={onDismiss}>
            <Text style={{ color: c.muted, fontSize: 16, fontWeight: "700" }}>✕</Text>
          </Pressable>
        ) : null}
      </View>
      {action}
    </View>
  );
}

/** Reactive audio level bars: pushes each new `level` (0..1) into a scrolling history. */
export function VoiceWaveform({ level, active = true, bars = 28, color, height = 32 }: {
  level: number; active?: boolean; bars?: number; color?: string; height?: number;
}) {
  const c = useThemeColors();
  const [history, setHistory] = useState<number[]>(() => Array.from({ length: bars }, () => 0));
  const last = useRef(-1);
  useEffect(() => {
    if (!active) {
      setHistory(Array.from({ length: bars }, () => 0));
      return;
    }
    if (level === last.current) return;
    last.current = level;
    setHistory((values) => [...values.slice(-(bars - 1)), Math.max(0, Math.min(1, level))]);
  }, [active, bars, level]);
  const ink = color ?? c.accent;
  return (
    <View accessibilityLabel="Recording level" style={{ flexDirection: "row", alignItems: "center", gap: 2, height, flex: 1 }}>
      {history.map((value, index) => (
        <View key={index} style={{ flex: 1, maxWidth: 4, borderRadius: 2, backgroundColor: ink, height: Math.max(3, value * height), opacity: active ? 0.4 + value * 0.6 : 0.3 }} />
      ))}
    </View>
  );
}

/** Bottom sheet modal; tapping the backdrop dismisses it. Content avoids the keyboard. */
export function ModalSheet({ visible, onClose, title, children, footer }: PropsWithChildren<{
  visible: boolean; onClose: () => void; title?: string; footer?: ReactNode;
}>) {
  const c = useThemeColors();
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : "height"}>
        <Pressable accessibilityRole="button" accessibilityLabel="Close" onPress={onClose} style={{ flex: 1, backgroundColor: "#00000088" }} />
        <SafeAreaView edges={["bottom"]} style={{ backgroundColor: c.panel, borderTopLeftRadius: 22, borderTopRightRadius: 22, borderWidth: 1, borderColor: c.line, maxHeight: "88%" }}>
          <View style={{ alignItems: "center", paddingTop: 8 }}>
            <View style={{ width: 38, height: 4, borderRadius: 2, backgroundColor: c.line }} />
          </View>
          {title ? (
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 20, paddingTop: 10 }}>
              <Text accessibilityRole="header" style={{ color: c.text, fontSize: 18, fontWeight: "800" }}>{title}</Text>
              <Pressable accessibilityRole="button" accessibilityLabel="Close" hitSlop={10} onPress={onClose}>
                <Text style={{ color: c.muted, fontSize: 18, fontWeight: "700" }}>✕</Text>
              </Pressable>
            </View>
          ) : null}
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 20, gap: 14 }}>
            {children}
          </ScrollView>
          {footer ? <View style={{ paddingHorizontal: 20, paddingBottom: 12 }}>{footer}</View> : null}
        </SafeAreaView>
      </KeyboardAvoidingView>
    </Modal>
  );
}
