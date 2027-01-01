import { memo, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  isHandoffActive, isTerminalRunStatus,
  type AgentRun, type SecretRequest, type Thread, type ThreadId,
} from "@helm/protocol";
import { useThemeColors } from "../../lib/theme";
import { StatusDot } from "../ui";

/**
 * Active background child handoffs pinned above the composer (matching desktop's docked `BackgroundWork`).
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
        borderRadius: 14,
        borderWidth: 1,
        borderColor: c.line,
        backgroundColor: c.panel,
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
              borderTopWidth: index === 0 ? 0 : 1,
              borderTopColor: c.line,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 8 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: isOpen }}
                accessibilityLabel={`Background task ${child.title}, ${status}`}
                onPress={() => setExpandedId(isOpen ? undefined : child.id)}
                style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 7, minHeight: 28 }}
              >
                <Text style={{ color: c.muted, fontSize: 11 }}>{isOpen ? "▾" : "▸"}</Text>
                <StatusDot color={waiting ? c.gold : c.accent} size={7} pulse={!waiting} />
                <View style={{ flex: 1, gap: 1 }}>
                  <Text numberOfLines={1} style={{ color: c.text, fontSize: 13, fontWeight: "700" }}>
                    {child.title}
                  </Text>
                  {liveSummary && !isOpen ? (
                    <Text numberOfLines={1} style={{ color: c.muted, fontSize: 11.5 }}>
                      {liveSummary}
                    </Text>
                  ) : null}
                </View>
                <Text style={{ color: waiting ? c.gold : c.accent, fontSize: 11.5, fontWeight: "700" }}>
                  {status}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Open background chat ${child.title}`}
                onPress={() => onOpenThread(child.id)}
                style={({ pressed }) => ({
                  paddingHorizontal: 9,
                  paddingVertical: 5,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: c.line,
                  backgroundColor: c.panelAlt,
                  opacity: pressed ? 0.7 : 1,
                })}
              >
                <Text style={{ color: c.text, fontSize: 11.5, fontWeight: "700" }}>Open ↗</Text>
              </Pressable>
            </View>
            {isOpen ? (
              <View style={{ paddingHorizontal: 12, paddingBottom: 10, paddingTop: 2, gap: 6, borderTopWidth: 1, borderTopColor: c.line, backgroundColor: c.bg }}>
                <Text style={{ color: c.muted, fontSize: 12.5, lineHeight: 18 }}>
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
