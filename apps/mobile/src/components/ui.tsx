import type { PropsWithChildren, ReactNode } from "react";
import { useRouter } from "expo-router";
import {
  KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View,
  type TextInputProps,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

export const colors = {
  bg: "#090a0d", panel: "#13161d", panelAlt: "#1a1e27", line: "#2d313a",
  text: "#f3f4f6", muted: "#9ba1ae", primary: "#e5e7eb", primaryInk: "#0b0c10",
  green: "#34d399", greenDark: "#132a1c", gold: "#fbbf24", red: "#fb7185", redDark: "#35212a",
};

export const ui = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.bg },
  page: { width: "100%", maxWidth: 620, alignSelf: "center", paddingHorizontal: 20, paddingTop: 16, paddingBottom: 32, gap: 18 },
  header: { gap: 5, marginBottom: 4, flexShrink: 1 },
  headingRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 10 },
  heading: { fontSize: 34, fontWeight: "800", color: colors.text, letterSpacing: -1.5 },
  subheading: { fontSize: 21, fontWeight: "800", color: colors.text, letterSpacing: -0.5 },
  body: { fontSize: 15, color: colors.text, lineHeight: 22 },
  muted: { fontSize: 13, color: colors.muted, lineHeight: 19 },
  label: { fontSize: 13, color: colors.text, fontWeight: "700" },
  mono: { fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }), fontSize: 12, color: colors.primary },
  panel: { backgroundColor: colors.panel, borderWidth: 1, borderColor: colors.line, borderRadius: 18, padding: 16, gap: 12 },
  panelClear: { borderColor: colors.line, borderWidth: 1, borderRadius: 18, padding: 16, gap: 10 },
  row: { flexDirection: "row", alignItems: "center", gap: 10 },
  spread: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 },
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  stack: { gap: 10 },
  divider: { borderTopColor: colors.line, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 12 },
  input: { minHeight: 46, backgroundColor: colors.bg, color: colors.text, borderWidth: 1, borderColor: colors.line, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15 },
  error: { color: colors.red, fontSize: 13, lineHeight: 19 },
  success: { color: colors.green, fontSize: 13, lineHeight: 19 },
  chip: { backgroundColor: colors.panelAlt, borderRadius: 20, borderWidth: 1, borderColor: colors.line, paddingVertical: 5, paddingHorizontal: 9 },
  chipText: { fontSize: 11, fontWeight: "700", color: colors.muted },
});

export function Screen({ title, subtitle, badge, children }: PropsWithChildren<{ title: string; subtitle?: string; badge?: string }>) {
  return (
    <SafeAreaView style={ui.safe} edges={["top", "left", "right"]}>
      <KeyboardAvoidingView style={ui.safe} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={ui.page}>
          <View style={ui.headingRow}>
            <View style={ui.header}>
              <Text accessibilityRole="header" style={ui.heading}>{title}</Text>
              {subtitle && <Text style={ui.muted}>{subtitle}</Text>}
            </View>
            {badge && <View style={ui.chip}><Text style={ui.chipText}>{badge}</Text></View>}
          </View>
          {children}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

export function Button({ label, onPress, tone = "normal", disabled = false }: {
  label: string; onPress: () => void; tone?: "primary" | "normal" | "danger"; disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 44, justifyContent: "center", alignItems: "center", borderRadius: 12,
        paddingHorizontal: 13, paddingVertical: 8, borderWidth: 1,
        backgroundColor: tone === "primary" ? colors.primary : tone === "danger" ? colors.redDark : colors.panelAlt,
        borderColor: tone === "primary" ? colors.primary : tone === "danger" ? "#61313e" : colors.line,
        opacity: disabled ? 0.45 : pressed ? 0.74 : 1,
      })}
    >
      <Text style={{
        fontWeight: "700", textAlign: "center", fontSize: 13,
        color: tone === "primary" ? colors.primaryInk : tone === "danger" ? colors.red : colors.text,
      }}>{label}</Text>
    </Pressable>
  );
}

export function Field({ label, ...props }: TextInputProps & { label: string }) {
  return (
    <View style={{ gap: 6 }}>
      <Text style={ui.label}>{label}</Text>
      <TextInput {...props} accessibilityLabel={label} style={[ui.input, props.style]} placeholderTextColor={colors.muted} />
    </View>
  );
}

export function Panel({ children, title }: { children?: ReactNode; title?: string }) {
  return <View style={ui.panel}>{title && <Text style={ui.subheading}>{title}</Text>}{children}</View>;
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
  return text ? <Text accessibilityLiveRegion="polite" style={error ? ui.error : ui.success}>{text}</Text> : null;
}
