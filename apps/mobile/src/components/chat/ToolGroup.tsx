import { memo, useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import {
  formatToolCall, lastOutputLine, nonZeroExit,
  type MessageId, type ToolCall, type ToolGroupData, type ToolStep,
} from "@helm/protocol";
import { useHelm } from "../../lib/helm";
import { plainErrorText } from "../../lib/plain-error";
import { monoFont, radius, space, useThemeColors, type ThemeColors } from "../../lib/theme";
import { toolDetails } from "../../lib/tool-preview";
import { Button, Icon, StatusDot, Text } from "../kit";
import { formatDuration } from "./format";
import { useSecondClock } from "./live-selectors";

/** Maximum visible collapsed steps in a live worklog before earlier steps fold behind a toggle. */
const LIVE_STEP_WINDOW = 6;
const LIVE_LIST_MAX_HEIGHT = 240;

function toolColor(c: ThemeColors, status: ToolCall["status"]) {
  switch (status) {
    case "succeeded": return c.ok;
    case "failed": return c.danger;
    case "blocked": return c.warn;
    case "running": return c.accent;
    case "stopped": return c.muted;
    default: return c.warn;
  }
}

const toolStatusLabel: Record<ToolCall["status"], string> = {
  pending: "Starting",
  running: "Working",
  succeeded: "Done",
  failed: "Failed",
  blocked: "Not allowed",
  stopped: "Stopped",
};

/** How a step ended. Exit 1 of a search that found nothing is no alarm. */
function toolOutcome(c: ThemeColors, call: ToolCall): { label: string; color: string } {
  const exit = nonZeroExit(call);
  return exit
    ? { label: `Exit ${exit.code}`, color: exit.harmless ? c.muted : c.warn }
    : { label: toolStatusLabel[call.status], color: toolColor(c, call.status) };
}

/**
 * Quiet one-line stretch summary in plain English (e.g. "Read 3 files, ran 2 commands").
 * Falls back to protocol's `group.summary` when any step failed/warned or has custom labels.
 */
export function formatToolStretchLabel(
  group: ToolGroupData,
  hasIssue: boolean,
): string {
  if (hasIssue) {
    return group.verbSummary ? `${group.summary} · ${group.verbSummary}` : group.summary;
  }
  const counts = new Map<string, number>();
  for (const call of group.calls) {
    const { verb } = formatToolCall(call);
    const key = verb.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const phrase = (key: string, n: number): string | null => {
    switch (key) {
      case "read": return `read ${n} ${n === 1 ? "file" : "files"}`;
      case "ran": return `ran ${n} ${n === 1 ? "command" : "commands"}`;
      case "searched": return `searched ${n} ${n === 1 ? "time" : "times"}`;
      case "edited":
      case "wrote": return `edited ${n} ${n === 1 ? "file" : "files"}`;
      case "fetched": return `fetched ${n} ${n === 1 ? "page" : "pages"}`;
      case "checked": return `checked ${n} ${n === 1 ? "item" : "items"}`;
      default: return null;
    }
  };
  const phrases: string[] = [];
  for (const [key, n] of counts) {
    const p = phrase(key, n);
    if (!p) {
      return group.verbSummary ? `${group.summary} · ${group.verbSummary}` : group.summary;
    }
    phrases.push(p);
  }
  if (!phrases.length) return group.summary;
  const joined = phrases.join(", ");
  return joined[0]!.toUpperCase() + joined.slice(1);
}

function MissingDetails({ onLoad }: { onLoad: () => Promise<void> }) {
  const { connection } = useHelm();
  const online = connection.state === "online";
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const load = useRef(onLoad);
  load.current = onLoad;
  useEffect(() => {
    if (!online) return;
    let active = true;
    setError(undefined);
    load.current().catch((failure) => { if (active) setError(plainErrorText(failure)); });
    return () => { active = false; };
  }, [attempt, connection.revision, connection.streaming, online]);
  if (!online) return <Text variant="caption" tone="muted">Offline. Details load when Helm reconnects.</Text>;
  if (error === undefined) return <Text accessibilityLiveRegion="polite" variant="caption" tone="muted">Loading details…</Text>;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
      <Text accessibilityLiveRegion="polite" variant="caption" tone="danger" style={{ flex: 1 }}>
        Could not load details: {error}
      </Text>
      <Button label="Retry" size="sm" tone="ghost" onPress={() => setAttempt((count) => count + 1)} />
    </View>
  );
}

function DetailBlock({ label, text, tone }: { label: string; text: string; tone?: "danger" }) {
  const c = useThemeColors();
  return (
    <View style={{ backgroundColor: c.code, borderRadius: radius.sm, padding: 10, gap: 4 }}>
      <Text variant="caption" tone="subtle" weight="medium">{label}</Text>
      <Text selectable variant="caption" mono tone={tone ?? "default"} style={{ lineHeight: 17 }}>
        {text}
      </Text>
    </View>
  );
}

const ToolStepRow = memo(function ToolStepRow({
  step,
  onLoadDetails,
  anchorKey,
  onBeforeToggle,
}: {
  step: ToolStep;
  onLoadDetails?: (messageId: MessageId) => Promise<void>;
  anchorKey?: string;
  onBeforeToggle?: (anchorKey: string, pauseLiveFollow?: boolean) => void;
}) {
  const c = useThemeColors();
  const { call, count, messageIds } = step;
  const { verb, detail, label } = formatToolCall(call);
  const outcome = toolOutcome(c, call);
  const said = (call.status === "running" && lastOutputLine(call)) || detail;
  const [open, setOpen] = useState(false);
  const live = call.status === "running" || call.status === "pending";
  const now = useSecondClock(live && Boolean(call.startedAt));
  const started = call.startedAt ? Date.parse(call.startedAt) : NaN;
  const finished = call.finishedAt ? Date.parse(call.finishedAt) : NaN;
  const duration = Number.isFinite(started)
    ? (Number.isFinite(finished) ? finished - started : live && now ? now - started : NaN)
    : NaN;
  const { input, output, missing } = open ? toolDetails(call) : { input: "", output: "", missing: false };
  const messageId = messageIds.at(-1);
  const name = label ?? [verb, detail].filter(Boolean).join(" ");
  const a11yLabel = `${name}${count > 1 ? `, ${count} times` : ""}, ${outcome.label}`;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      accessibilityLabel={a11yLabel}
      onPress={() => {
        if (anchorKey) onBeforeToggle?.(anchorKey, true);
        setOpen((value) => !value);
      }}
      style={({ pressed }) => ({
        minHeight: 30,
        paddingVertical: 5,
        paddingHorizontal: 6,
        borderRadius: radius.sm,
        backgroundColor: pressed ? c.press : "transparent",
        gap: 6,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flexWrap: "nowrap" }}>
        <StatusDot color={outcome.color} size={6} />
        <Text numberOfLines={2} variant="meta" style={{ flex: 1 }}>
          <Text variant="meta" weight="medium">{label ?? verb}</Text>
          {said ? (
            <Text variant="caption" tone="muted" style={{ fontFamily: monoFont }}>{`  ${said}`}</Text>
          ) : null}
        </Text>
        {count > 1 ? (
          <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.full, backgroundColor: c.surface }}>
            <Text variant="caption" tone="muted" weight="medium" tabular>×{count}</Text>
          </View>
        ) : null}
        {outcome.label !== toolStatusLabel.succeeded && call.status !== "running" ? (
          <Text variant="caption" weight="medium" style={{ color: outcome.color }}>
            {outcome.label}
          </Text>
        ) : null}
        {Number.isFinite(duration) ? (
          <Text variant="caption" tone="subtle" tabular>{formatDuration(duration)}</Text>
        ) : null}
        <Icon name={open ? "chevron-down" : "chevron-right"} size={13} color={c.subtle} />
      </View>
      {open ? (
        <View style={{ gap: 6, paddingLeft: 13 }}>
          <Text variant="caption" tone="subtle" mono>{call.tool}</Text>
          {input ? <DetailBlock label="Input" text={input} /> : null}
          {output ? <DetailBlock label={call.error ? "Error" : "Output"} text={output} tone={call.error ? "danger" : undefined} /> : null}
          {missing && onLoadDetails && messageId ? <MissingDetails onLoad={() => onLoadDetails(messageId)} /> : null}
          {!input && !output && !missing ? <Text variant="caption" tone="muted">No details yet</Text> : null}
        </View>
      ) : null}
    </Pressable>
  );
});

/**
 * Quiet folded tool stretch driven by `ToolGroupData` from `@helm/protocol`.
 * Settled stretches fold into one calm line ("Read 3 files, ran 2 commands");
 * expanding anchors the tapped row so nothing above or around it jumps.
 */
export const ToolGroup = memo(function ToolGroup({
  group,
  onLoadDetails,
  anchorKey,
  onBeforeToggle,
  onExpandedChange,
}: {
  group: ToolGroupData;
  onLoadDetails?: (messageId: MessageId) => Promise<void>;
  anchorKey?: string;
  onBeforeToggle?: (anchorKey: string, pauseLiveFollow?: boolean) => void;
  onExpandedChange?: (anchorKey: string, expanded: boolean) => void;
}) {
  const c = useThemeColors();
  const [expanded, setExpanded] = useState(group.live);
  const [showAllLive, setShowAllLive] = useState(false);

  if (!group.calls.length) return null;

  const hasRunning = group.calls.some((call) => call.status === "running" || call.status === "pending");
  const hasFailed = group.calls.some((call) => call.status === "failed" && !nonZeroExit(call));
  const hasWarn = group.calls.some((call) => call.status === "blocked" || nonZeroExit(call)?.harmless === false);
  const dotColor = hasRunning ? c.accent : hasFailed ? c.danger : hasWarn ? c.warn : undefined;
  const labelTone = hasFailed ? "danger" : hasWarn ? "warn" : "muted";
  const displayLabel = formatToolStretchLabel(group, hasFailed || hasWarn);

  const hiddenCount = group.live && !showAllLive && group.steps.length > LIVE_STEP_WINDOW
    ? group.steps.length - LIVE_STEP_WINDOW
    : 0;
  const visibleSteps = hiddenCount > 0 ? group.steps.slice(hiddenCount) : group.steps;

  const stepsContent = (
    <View style={{ gap: 2 }}>
      {hiddenCount > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Show ${hiddenCount} earlier steps`}
          onPress={() => {
            if (anchorKey) onBeforeToggle?.(anchorKey, true);
            setShowAllLive(true);
          }}
          style={({ pressed }) => ({
            paddingVertical: 5,
            paddingHorizontal: 6,
            borderRadius: radius.sm,
            backgroundColor: pressed ? c.press : "transparent",
          })}
        >
          <Text variant="caption" tone="muted" weight="medium">
            Show {hiddenCount} earlier {hiddenCount === 1 ? "step" : "steps"}
          </Text>
        </Pressable>
      ) : null}
      {visibleSteps.map((step) => (
        <ToolStepRow
          key={step.call.id}
          step={step}
          onLoadDetails={onLoadDetails}
          anchorKey={anchorKey}
          onBeforeToggle={onBeforeToggle}
        />
      ))}
    </View>
  );

  return (
    <View style={{ gap: 4 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={`${group.summary}${group.verbSummary ? `, ${group.verbSummary}` : ""}`}
        onPress={() => {
          const next = !expanded;
          if (anchorKey) {
            onExpandedChange?.(anchorKey, next);
            onBeforeToggle?.(anchorKey, true);
          }
          setExpanded(next);
        }}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          height: expanded ? undefined : 30,
          minHeight: 30,
          paddingVertical: 3,
          paddingHorizontal: 4,
          marginHorizontal: -4,
          borderRadius: radius.sm,
          backgroundColor: pressed ? c.press : "transparent",
        })}
      >
        <Icon name={expanded ? "chevron-down" : "chevron-right"} size={14} color={c.subtle} />
        {dotColor ? <StatusDot color={dotColor} size={6} /> : null}
        <Text numberOfLines={1} variant="meta" tone={labelTone} style={{ flex: 1 }}>
          {displayLabel}
        </Text>
      </Pressable>

      {expanded ? (
        <View
          style={{
            marginLeft: 6,
            paddingLeft: 10,
            borderLeftWidth: StyleSheet.hairlineWidth,
            borderLeftColor: c.lineStrong,
          }}
        >
          {group.live ? (
            <ScrollView nestedScrollEnabled style={{ maxHeight: LIVE_LIST_MAX_HEIGHT }}>
              {stepsContent}
            </ScrollView>
          ) : (
            stepsContent
          )}
        </View>
      ) : null}
    </View>
  );
});
