import { memo } from "react";
import { Text, View } from "react-native";
import type { AppCodeComponent, ComponentId } from "@helm/protocol";
import { useThemeColors } from "../../lib/theme";
import { MarkdownText } from "../MarkdownText";
import { Button, Chip, useUi } from "../ui";
import { actionKeyFor, type MobileAppHost } from "./types";

/**
 * Slot for `code` parts on mobile.
 *
 * When `xd/chat-4`'s sandboxed WebView component lands on this branch, mount it here
 * passing `{ html, js, css, data, onAction }` — and keep this clean fallback for offline,
 * unsupported environments, or sandbox errors.
 *
 * Declared app actions (`component.actions`) are also surfaced below the fallback when present
 * and always run through Helm's confirm sheet (never auto-fired silently).
 */
export const CodePartSlot = memo(function CodePartSlot({
  host,
  cid,
  component,
}: {
  host: MobileAppHost;
  cid: ComponentId;
  component: AppCodeComponent;
}) {
  const s = useUi();
  const c = useThemeColors();
  const declaredActions = (component.actions ?? [])
    .map((actId) => ({ id: actId, action: host.doc.actions?.[actId] }))
    .filter((entry): entry is { id: NonNullable<typeof entry.id>; action: NonNullable<typeof entry.action> } => Boolean(entry.action));

  return (
    <View
      accessibilityRole="summary"
      accessibilityLabel={component.title ?? "Custom view"}
      style={{
        borderWidth: 1,
        borderColor: c.line,
        backgroundColor: c.panel,
        borderRadius: 16,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 14,
          paddingVertical: 10,
          backgroundColor: c.panelAlt,
          borderBottomWidth: 1,
          borderBottomColor: c.line,
        }}
      >
        <Text numberOfLines={2} style={{ flex: 1, color: c.text, fontSize: 14, fontWeight: "800" }}>
          {component.title ?? "Custom view"}
        </Text>
        <Chip label={host.offline ? "Offline summary" : "Summary view"} />
      </View>

      <View style={{ padding: 14, gap: 10 }}>
        <MarkdownText text={component.fallback} />

        {declaredActions.length > 0 ? (
          <View style={[s.actions, s.divider]}>
            {declaredActions.map(({ id, action }) => (
              <Button
                key={id}
                size="sm"
                tone={action.tone === "danger" ? "danger" : action.tone === "accent" ? "primary" : "normal"}
                label={action.label}
                disabled={host.offline}
                onPress={() =>
                  host.runAction({
                    actionKey: actionKeyFor(cid, "codeAction", id),
                    label: action.label,
                    tone: action.tone,
                    componentId: cid,
                    actionId: id,
                    confirm: action.confirm,
                  })
                }
              />
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );
});
