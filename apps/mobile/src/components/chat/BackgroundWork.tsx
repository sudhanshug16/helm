import { memo, useMemo, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import {
  isHandoffActive, isTerminalRunStatus,
  type AgentRun, type SecretRequest, type Thread, type ThreadId,
} from "@helm/protocol";
import { radius, space, useThemeColors } from "../../lib/theme";
import { Icon, StatusDot, Text } from "../kit";

/**
 * Active background child handoffs rendered quietly inside the feed footer (never as a boxed dock above composer).
 * Settled handoffs appear chronologically in the transcript via `timeline()`.
 */
export const BackgroundWork = memo(function BackgroundWork({
  parentThreadId,
  threads,
  runs,
  pendingSecrets,
  onOpenThread,
}: {
  parentThreadId: ThreadId;
  threads: readonly Thread[];
  runs: readonly AgentRun[];
  pendingSecrets: readonly SecretRequest[];
  onOpenThread: (threadId: ThreadId) => void;
}) {
  const c = useThemeColors();
  const [expandedId, setExpandedId] = useState<ThreadId>();

  const children = useMemo(() => {
    return threads
      .filter((t) => t.parentThreadId === parentThreadId && t.handoff && isHandoffActive(t, runs, pendingSecrets))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [parentThreadId, pendingSecrets, runs, threads]);

  if (!children.length) return null;

  return (
    <View
      accessibilityRole="summary"
      accessibilityLabel={`Background work, ${children.length} active`}
      style={{
        borderRadius: radius.sm,
        backgroundColor: c.surface,
        overflow: "hidden",
      }}
    >
      {children.map((child, index) => {
        const activeRun = runs.find((run) => run.threadId === child.id && !isTerminalRunStatus(run.status));
        const waitingSecret = pendingSecrets.some((req) => req.status === "pending" && req.threadId === child.id);
        const waiting = waitingSecret || activeRun?.status === "waiting_input";
        const status = waiting ? "Needs you" : "Working";
        const liveSummary = activeRun?.summary?.trim();
        const isOpen = expandedId === child.id;

        return (
          <View
            key={child.id}
            style={{
              borderTopWidth: index === 0 ? 0 : StyleSheet.hairlineWidth,
              borderTopColor: c.line,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: 8 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: isOpen }}
                accessibilityLabel={`Background task ${child.title}, ${status}`}
                onPress={() => setExpandedId(isOpen ? undefined : child.id)}
                style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 7, minHeight: 28 }}
              >
                <Icon name={isOpen ? "chevron-down" : "chevron-right"} size={14} color={c.subtle} />
                <StatusDot tone={waiting ? "warn" : "accent"} size={6} />
                <View style={{ flex: 1, gap: 1 }}>
                  <Text numberOfLines={1} variant="meta" weight="medium">
                    {child.title}
                  </Text>
                  {liveSummary && !isOpen ? (
                    <Text numberOfLines={1} variant="caption" tone="muted">
                      {liveSummary}
                    </Text>
                  ) : null}
                </View>
                <Text variant="caption" weight="medium" tone={waiting ? "warn" : "accent"}>
                  {status}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Open background chat ${child.title}`}
                onPress={() => onOpenThread(child.id)}
                hitSlop={6}
                style={({ pressed }) => ({
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                  borderRadius: radius.sm,
                  backgroundColor: pressed ? c.press : "transparent",
                })}
              >
                <Text variant="caption" weight="medium" tone="accent">Open</Text>
              </Pressable>
            </View>
            {isOpen ? (
              <View style={{ paddingHorizontal: space.md, paddingBottom: 10, paddingTop: 2 }}>
                <Text variant="caption" tone="muted">
                  {liveSummary || (waiting ? "Waiting for your input in this background chat." : "Working in the background…")}
                </Text>
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );
});
