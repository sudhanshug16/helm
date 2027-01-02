import { useState } from "react";
import { Pressable, View } from "react-native";
import { classifyAiFailure, WAITS_WORDS, type AgentRun } from "@helm/protocol";
import { radius, space, useThemeColors } from "../../lib/theme";
import { Button, ErrorLine, StatusDot, Text } from "../kit";
import { formatElapsed, formatTime, runStatusLabel } from "./format";
import { useSecondClock } from "./live-selectors";

/**
 * Quiet one-line running status rendered at the end of the feed (`ListFooterComponent`),
 * never as a card above the composer ("Working · 12 s", "Waits for a computer with ...").
 */
export function ActiveRunBar({
  run,
  doing,
  pause,
  machineLabel,
  waits,
  onCancel,
  cancelling = false,
  onContinue,
  continuing = false,
}: {
  run: AgentRun;
  doing?: { text: string; since?: string };
  pause?: { checking: boolean; text: string };
  machineLabel?: string;
  waits?: { who: keyof typeof WAITS_WORDS; what: string };
  onCancel?: () => void;
  cancelling?: boolean;
  onContinue?: () => void;
  continuing?: boolean;
}) {
  const c = useThemeColors();
  const [mountedAt] = useState(() => Date.now());
  const now = useSecondClock(!pause);
  const started = run.startedAt ? Date.parse(run.startedAt) : mountedAt;
  const waiting = run.status === "waiting_input" || !!pause;
  const tone = waiting ? "warn" : run.status === "queued" ? "neutral" : "accent";
  const label = runStatusLabel(run, { doing: doing?.text, pause: pause?.text });
  const elapsedMs = Math.max(0, (now || Date.now()) - (Number.isFinite(started) ? started : mountedAt));
  const elapsedLabel = elapsedMs < 60_000 ? `${Math.floor(elapsedMs / 1000)} s` : formatElapsed(elapsedMs);

  return (
    <View style={{ gap: 6, paddingVertical: 4 }}>
      <View
        accessibilityLiveRegion="polite"
        style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8, minHeight: 28 }}
      >
        <StatusDot tone={tone} size={6} />
        <Text numberOfLines={2} variant="meta" tone="muted" style={{ flex: 1, minWidth: 140 }}>
          {label}
          {!pause ? (
            <Text variant="meta" tone="subtle" tabular>{` · ${elapsedLabel}`}</Text>
          ) : !pause.checking && (run.startedAt ?? run.dueAt ?? run.createdAt) ? (
            <Text variant="meta" tone="subtle">{` · since ${formatTime((run.startedAt ?? run.dueAt ?? run.createdAt)!)}`}</Text>
          ) : null}
          {machineLabel && !pause ? (
            <Text variant="caption" tone="subtle">{` · ${machineLabel}`}</Text>
          ) : null}
        </Text>
        {pause && onContinue ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={continuing ? "Starting…" : "Run it here instead"}
            disabled={continuing}
            hitSlop={8}
            onPress={onContinue}
            style={({ pressed }) => ({
              paddingHorizontal: 8,
              paddingVertical: 4,
              borderRadius: radius.sm,
              backgroundColor: pressed ? c.press : "transparent",
              opacity: continuing ? 0.5 : 1,
            })}
          >
            <Text variant="caption" weight="medium" tone="accent">
              {continuing ? "Starting…" : "Run it here instead"}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {run.status === "running" && !pause && waits ? (
        <View
          accessibilityLiveRegion="polite"
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: radius.sm,
            backgroundColor: c.surface,
          }}
        >
          <StatusDot tone="neutral" size={6} />
          <Text numberOfLines={2} variant="caption" tone="muted" style={{ flex: 1 }}>
            {WAITS_WORDS[waits.who].title}: {waits.what}
          </Text>
          {onCancel ? (
            <Button
              label={WAITS_WORDS[waits.who].button}
              size="sm"
              tone="ghost"
              disabled={cancelling}
              onPress={onCancel}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/** Shown when a turn was missed (`skipped` with an error) so the person can run it now. */
export function RunMissedBanner({
  run,
  onRetry,
  retrying = false,
  onDismiss,
}: {
  run: AgentRun;
  onRetry: () => void;
  retrying?: boolean;
  onDismiss?: () => void;
}) {
  const c = useThemeColors();
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        paddingHorizontal: space.md,
        paddingVertical: 10,
        borderRadius: radius.sm,
        backgroundColor: c.warnSoft,
      }}
    >
      <View style={{ flex: 1, gap: 2 }}>
        <Text variant="meta" weight="medium">Missed</Text>
        {run.error ? <Text variant="caption" tone="muted">{run.error}</Text> : null}
      </View>
      <Button label="Run now" size="sm" tone="secondary" loading={retrying} onPress={onRetry} />
      {onDismiss ? <Button label="Dismiss" size="sm" tone="ghost" onPress={onDismiss} /> : null}
    </View>
  );
}

/** Shown after a failed turn in plain words with "Try again" and collapsible "Details". */
export function RunFailedBanner({
  run,
  machineLabel,
  onRetry,
  retrying = false,
  onDismiss,
}: {
  run: AgentRun;
  machineLabel?: string;
  onRetry: () => void;
  retrying?: boolean;
  onDismiss?: () => void;
}) {
  const aiFailure = classifyAiFailure(run.error);
  const subject = machineLabel ? `${machineLabel}` : undefined;
  const rawError = aiFailure
    ? `${aiFailure.title}: ${aiFailure.summary}`
    : (run.error?.trim() || "Turn stopped without a reason.");
  return (
    <ErrorLine
      error={rawError}
      subject={subject}
      onRetry={onRetry}
      retrying={retrying}
      onDismiss={onDismiss}
    />
  );
}
