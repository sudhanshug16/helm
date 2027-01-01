import { memo } from "react";
import { Text, View } from "react-native";
import type { ChatUi, ToolCall } from "@helm/protocol";
import { useThemeColors } from "../../lib/theme";
import { MarkdownText } from "./MarkdownText";

export interface UiPartProps {
  ui: ChatUi;
  call?: ToolCall;
  onOpenLink?: (url: string) => void;
}

const KIND_LABEL: Record<ChatUi["kind"], string> = {
  blocks: "View",
  html: "View",
  app: "App",
  mcp_app: "App view",
};

/**
 * Stub inline UI card for Step C3 (replaced by Step C4 with native blocks + sandboxed WebView).
 * Shows the UI's title and its plain/Markdown fallback cleanly so every chat stays readable now.
 */
export const UiPart = memo(function UiPart({ ui, onOpenLink }: UiPartProps) {
  const c = useThemeColors();
  return (
    <View
      accessibilityRole="summary"
      accessibilityLabel={`${ui.title}, ${KIND_LABEL[ui.kind]}`}
      style={{
        borderWidth: 1,
        borderColor: c.line,
        backgroundColor: c.panel,
        borderRadius: 14,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 12,
          paddingVertical: 8,
          backgroundColor: c.panelAlt,
          borderBottomWidth: 1,
          borderBottomColor: c.line,
        }}
      >
        <Text numberOfLines={2} style={{ flex: 1, color: c.text, fontSize: 13, fontWeight: "700" }}>
          {ui.title}
        </Text>
        <Text style={{ color: c.muted, fontSize: 11, fontWeight: "700" }}>
          {KIND_LABEL[ui.kind]}
        </Text>
      </View>
      <View style={{ padding: 12 }}>
        <MarkdownText text={ui.fallback} cached onOpenLink={onOpenLink} />
      </View>
    </View>
  );
});
