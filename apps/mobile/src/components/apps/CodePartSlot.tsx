import { memo, useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { appActionId, buildMakeItLivePrompt, type ActionId, type AppCodeComponent, type ChatUi, type ChatUiId, type ComponentId, type ThreadId } from "@helm/protocol";
import { useThemeColors } from "../../lib/theme";
import { MarkdownText } from "../chat/MarkdownText";
import { UiPart, type MobileUiActionOutcome } from "../chat/UiPart";
import { Button, Chip, useUi } from "../ui";
import { formatSnapshotStamp, type MobileAppHost } from "./types";

function composeCodeHtml(component: AppCodeComponent): string {
  const parts: string[] = [];
  if (component.css?.trim()) parts.push(`<style>${component.css}</style>`);
  if (component.html?.trim()) parts.push(component.html);
  if (component.js?.trim()) parts.push(`<script>\n${component.js}\n</script>`);
  return parts.join("\n");
}

/**
 * Sandboxed `code` part host on mobile backed by Helm's single mobile `UiPart` sandbox
 * (from `xd/chat-4`: strict CSP WebView with opaque origin and nonce bridge).
 *
 * Offline, or when WebView isn't linked (e.g. Expo Go / tests), cleanly shows the
 * plain-text `component.fallback` summary plus any declared actions, which always
 * run through Helm's confirm sheet (never auto-fired silently).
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
  const declaredActions = useMemo(
    () =>
      (component.actions ?? [])
        .map((actId) => ({ id: actId, action: host.doc.actions?.[actId] }))
        .filter((entry): entry is { id: ActionId; action: NonNullable<typeof entry.action> } => Boolean(entry.action)),
    [component.actions, host.doc.actions],
  );

  const html = useMemo(() => composeCodeHtml(component), [component.css, component.html, component.js]);

  const dataSnapshot = useMemo(() => {
    const sources: Record<string, unknown> = {};
    for (const [name, qid] of Object.entries(component.sources ?? {})) {
      const res = host.pageData?.sources?.[qid];
      sources[name] = res?.rows?.length ? res.rows : (res?.data ?? []);
    }
    return {
      sources,
      params: host.params,
      actions: component.actions ?? [],
    };
  }, [component.actions, component.sources, host.pageData, host.params]);

  const syntheticUi = useMemo<ChatUi>(
    () => ({
      id: `ui_code_${cid}` as ChatUiId,
      threadId: `thr_app_${host.doc.id}` as ThreadId,
      title: component.title ?? "Custom view",
      fallback: component.fallback,
      kind: "html",
      payload: {
        html,
        data: dataSnapshot,
        ...(component.height ? { height: component.height } : {}),
      },
      createdAt: new Date(0).toISOString(),
    }),
    [cid, component.fallback, component.height, component.title, dataSnapshot, host.doc.id, html],
  );

  const handleUiAction = useCallback(
    async (input: { action: string; arguments: Record<string, unknown> }): Promise<MobileUiActionOutcome> => {
      const match = declaredActions.find((d) => d.id === input.action);
      if (!match) throw new Error("This view isn't allowed to run that action.");
      const actionKey = appActionId({ kind: "codeAction", actionId: match.id });
      if (!actionKey) throw new Error("This view isn't allowed to run that action.");
      host.runAction({
        actionKey,
        label: match.action.label,
        tone: match.action.tone,
        componentId: cid,
        actionId: match.id,
        args: input.arguments,
        confirm: match.action.confirm,
      });
      return { status: "ok", result: { queued: true } };
    },
    [cid, declaredActions, host],
  );

  const isStaticSnapshot = Boolean(component.snapshotAt && Object.keys(component.sources ?? {}).length === 0);
  const showPartSnapshotBar = isStaticSnapshot && !host.shellShowsSnapshotBanner;
  const snapshotLabel = showPartSnapshotBar ? formatSnapshotStamp(component.snapshotAt) : undefined;

  if (!host.offline && html.trim().length > 0) {
    return (
      <View style={{ gap: 8 }}>
        {snapshotLabel ? (
          <View style={[s.spread, { paddingHorizontal: 2 }]}>
            <Text style={s.muted}>{snapshotLabel}</Text>
            <Button
              size="sm"
              label="Make it live"
              onPress={() =>
                host.fixWithHelm({
                  componentId: cid,
                  label: component.title ?? host.doc.name,
                  prompt: buildMakeItLivePrompt(host.doc, cid),
                })
              }
            />
          </View>
        ) : null}
        <UiPart
          ui={syntheticUi}
          hideKeepAsApp
          onRunAction={handleUiAction}
          onFlagIssue={({ title, detail }) => {
            host.tellOwner({
              componentId: cid,
              title: title || `${component.title ?? "Custom view"} issue`,
              detail,
            });
          }}
        />
        {declaredActions.length > 0 ? (
          <View style={s.actions}>
            {declaredActions.map(({ id, action }) => {
              const actionKey = appActionId({ kind: "codeAction", actionId: id });
              return (
                <Button
                  key={id}
                  size="sm"
                  tone={action.tone === "danger" ? "danger" : action.tone === "accent" ? "primary" : "normal"}
                  label={action.label}
                  disabled={!actionKey}
                  onPress={() => {
                    if (!actionKey) return;
                    host.runAction({
                      actionKey,
                      label: action.label,
                      tone: action.tone,
                      componentId: cid,
                      actionId: id,
                      confirm: action.confirm,
                    });
                  }}
                />
              );
            })}
          </View>
        ) : null}
      </View>
    );
  }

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
            {declaredActions.map(({ id, action }) => {
              const actionKey = appActionId({ kind: "codeAction", actionId: id });
              return (
                <Button
                  key={id}
                  size="sm"
                  tone={action.tone === "danger" ? "danger" : action.tone === "accent" ? "primary" : "normal"}
                  label={action.label}
                  disabled={host.offline || !actionKey}
                  onPress={() => {
                    if (!actionKey) return;
                    host.runAction({
                      actionKey,
                      label: action.label,
                      tone: action.tone,
                      componentId: cid,
                      actionId: id,
                      confirm: action.confirm,
                    });
                  }}
                />
              );
            })}
          </View>
        ) : null}
      </View>
    </View>
  );
});
