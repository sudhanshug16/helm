import { memo, useCallback, useMemo } from "react";
import { StyleSheet, View } from "react-native";
import {
  appActionId, buildMakeItLivePrompt,
  type ActionId, type AppCodeComponent, type ChatUi, type ChatUiId, type ComponentId, type ThreadId,
} from "@helm/protocol";
import { radius, space, useThemeColors } from "../../lib/theme";
import { MarkdownText } from "../chat/MarkdownText";
import { UiPart, type MobileUiActionOutcome } from "../chat/UiPart";
import { Button, Text } from "../kit";
import { AppBadge } from "./AppPrimitives";
import { formatSnapshotStamp, type MobileAppHost } from "./types";

function composeCodeHtml(component: AppCodeComponent): string {
  const parts: string[] = [];
  if (component.css?.trim()) parts.push(`<style>${component.css}</style>`);
  if (component.html?.trim()) parts.push(component.html);
  if (component.js?.trim()) parts.push(`<script>\n${component.js}\n</script>`);
  return parts.join("\n");
}

/**
 * Sandboxed `code` part host on mobile backed by Helm's single mobile `UiPart` sandbox.
 * Offline, or when WebView isn't linked (e.g. Expo Go / tests), cleanly shows the
 * plain-text `component.fallback` summary plus any declared actions.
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
      <View style={styles.liveWrap}>
        {snapshotLabel ? (
          <View style={styles.spread}>
            <Text variant="meta" tone="muted">{snapshotLabel}</Text>
            <Button
              size="sm"
              tone="secondary"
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
          <View style={styles.actions}>
            {declaredActions.map(({ id, action }) => {
              const actionKey = appActionId({ kind: "codeAction", actionId: id });
              return (
                <Button
                  key={id}
                  size="sm"
                  tone={action.tone === "danger" ? "danger" : action.tone === "accent" ? "primary" : "secondary"}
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
      style={[styles.fallbackCard, { backgroundColor: c.surface, borderRadius: radius.md }]}
    >
      <View style={[styles.fallbackHead, { borderBottomColor: c.line }]}>
        <Text variant="body" weight="semibold" numberOfLines={2} style={styles.flex1}>
          {component.title ?? "Custom view"}
        </Text>
        <AppBadge label={host.offline ? "Offline summary" : "Summary view"} />
      </View>

      <View style={styles.fallbackBody}>
        <MarkdownText text={component.fallback} />

        {declaredActions.length > 0 ? (
          <View style={[styles.actions, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.line, paddingTop: space.sm }]}>
            {declaredActions.map(({ id, action }) => {
              const actionKey = appActionId({ kind: "codeAction", actionId: id });
              return (
                <Button
                  key={id}
                  size="sm"
                  tone={action.tone === "danger" ? "danger" : action.tone === "accent" ? "primary" : "secondary"}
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

const styles = StyleSheet.create({
  liveWrap: {
    gap: space.sm,
  },
  spread: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
  },
  flex1: {
    flex: 1,
    minWidth: 0,
  },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.sm,
  },
  fallbackCard: {
    overflow: "hidden",
  },
  fallbackHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
    paddingHorizontal: space.gutter,
    paddingVertical: space.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  fallbackBody: {
    padding: space.gutter,
    gap: space.md,
  },
});
