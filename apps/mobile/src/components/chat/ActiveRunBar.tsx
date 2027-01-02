import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { classifyAiFailure, toPlainError, WAITS_WORDS, type AgentRun } from "@helm/protocol";
import { useThemeColors } from "../../lib/theme";
import { Banner, Button, StatusDot } from "../ui";
import { formatElapsed, formatTime, runStatusLabel } from "./format";

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** Active turn status strip above the composer with elapsed timer, optional waits-for row, and Stop. */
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
  const now = useNow(true);
  const started = run.startedAt ? Date.parse(run.startedAt) : mountedAt;
  const waiting = run.status === "waiting_input" || !!pause;
  const tone = waiting ? c.gold : run.status === "queued" ? c.muted : c.accent;

  return (
    <View style={{ borderRadius: 12, borderWidth: 1, borderColor: tone + "55", backgroundColor: c.panel, overflow: "hidden" }}>
      <View
        accessibilityLiveRegion="polite"
        style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, paddingVertical: 8, paddingHorizontal: 12 }}
      >
        <StatusDot color={tone} pulse={!pause || pause.checking} />
        <Text numberOfLines={2} style={{ flex: 1, minWidth: 140, color: c.text, fontSize: 13, fontWeight: "600" }}>
          {runStatusLabel(run, { doing: doing?.text, pause: pause?.text })}
          {pause && !pause.checking && (run.startedAt ?? run.dueAt ?? run.createdAt) ? (
            <Text style={{ color: c.muted, fontWeight: "400" }}>{` · since ${formatTime((run.startedAt ?? run.dueAt ?? run.createdAt)!)}`}</Text>
          ) : null}
          {run.status === "running" && !pause && doing?.since ? (
            <Text style={{ color: c.muted, fontWeight: "400" }}>{` · since ${formatTime(doing.since)}`}</Text>
          ) : null}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {pause && onContinue ? (
            <Button label={continuing ? "Starting…" : "Run it here instead"} size="sm" disabled={continuing} onPress={onContinue} />
          ) : null}
          {machineLabel && !pause ? (
            <Text numberOfLines={1} style={{ color: c.muted, fontSize: 11, maxWidth: 100 }}>{machineLabel}</Text>
          ) : null}
          {!pause ? (
            <Text style={{ color: c.muted, fontSize: 12, fontVariant: ["tabular-nums"] }}>
              {formatElapsed(now - (Number.isFinite(started) ? started : mountedAt))}
            </Text>
          ) : null}
          {onCancel ? (
            <Button label={cancelling ? "Stopping…" : "Stop"} size="sm" tone="danger" disabled={cancelling} onPress={onCancel} />
          ) : null}
        </View>
      </View>
      {run.status === "running" && !pause && waits ? (
        <View
          accessibilityLiveRegion="polite"
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingVertical: 8,
            paddingHorizontal: 12,
            borderTopWidth: 1,
            borderTopColor: c.line,
            backgroundColor: c.panelAlt,
          }}
        >
          <StatusDot color={c.muted} />
          <Text numberOfLines={2} style={{ flex: 1, color: c.text, fontSize: 12 }}>
            {WAITS_WORDS[waits.who].title}: {waits.what}
          </Text>
          {onCancel ? (
            <Button label={WAITS_WORDS[waits.who].button} size="sm" disabled={cancelling} onPress={onCancel} />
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
  return (
    <Banner
      tone="gold"
      title="Missed"
      body={run.error}
      onDismiss={onDismiss}
      action={
        <View style={{ flexDirection: "row" }}>
          <Button label="Run now" size="sm" tone="primary" loading={retrying} onPress={onRetry} />
        </View>
      }
    />
  );
}

/** Shown after a failed turn so the person can try again. */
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
  const plain = !aiFailure && run.error?.trim() ? toPlainError(run.error.trim()) : undefined;
  const heading = aiFailure ? aiFailure.title : "Turn failed";
  const body = aiFailure
    ? aiFailure.summary
    : (plain?.message || run.error?.trim() || "Stopped without a reason.");
  return (
    <Banner
      tone="red"
      title={machineLabel ? `${heading} · ${machineLabel}` : heading}
      body={body}
      onDismiss={onDismiss}
      action={
        <View style={{ flexDirection: "row" }}>
          <Button label="Try again" size="sm" tone="danger" loading={retrying} onPress={onRetry} />
        </View>
      }
    />
  );
}
