import { memo, useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  formatToolCall, lastOutputLine, nonZeroExit,
  type MessageId, type ToolCall, type ToolGroupData, type ToolStep,
} from "@helm/protocol";
import { errorText, useHelm } from "../../lib/helm";
import { useThemeColors, type ThemeColors } from "../../lib/theme";
import { toolDetails } from "../../lib/tool-preview";
import { Button, StatusDot, monoFont } from "../ui";
import { formatDuration } from "./format";

/** Maximum visible collapsed steps in a live worklog before earlier steps fold behind a toggle. */
const LIVE_STEP_WINDOW = 6;

function useNow(active: boolean, intervalMs = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [active, intervalMs]);
  return now;
}

function toolColor(c: ThemeColors, status: ToolCall["status"]) {
  switch (status) {
    case "succeeded": return c.green;
    case "failed": return c.red;
    case "blocked": return c.gold;
    case "running": return c.accent;
    case "stopped": return c.muted;
    default: return c.gold;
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

/** How a step ended. A command that ran says its exit code; exit 1 of a search that found nothing is no alarm. */
function toolOutcome(c: ThemeColors, call: ToolCall): { label: string; color: string } {
  const exit = nonZeroExit(call);
  return exit
    ? { label: `Exit ${exit.code}`, color: exit.harmless ? c.muted : c.gold }
    : { label: toolStatusLabel[call.status], color: toolColor(c, call.status) };
}

function MissingDetails({ onLoad }: { onLoad: () => Promise<void> }) {
  const c = useThemeColors();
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
    load.current().catch((failure) => { if (active) setError(errorText(failure)); });
    return () => { active = false; };
  }, [attempt, connection.revision, connection.streaming, online]);
  if (!online) return <Text style={{ color: c.muted, fontSize: 12 }}>Offline. Details load when Helm reconnects.</Text>;
  if (error === undefined) return <Text accessibilityLiveRegion="polite" style={{ color: c.muted, fontSize: 12 }}>Loading details…</Text>;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
      <Text accessibilityLiveRegion="polite" style={{ flex: 1, color: c.red, fontSize: 12 }}>Could not load details: {error}</Text>
      <Button label="Retry" size="sm" onPress={() => setAttempt((count) => count + 1)} />
    </View>
  );
}

function PreviewBox({ label, text, tone }: { label: string; text: string; tone?: string }) {
  const c = useThemeColors();
  return (
    <View style={{ backgroundColor: c.bg, borderRadius: 8, borderWidth: 1, borderColor: c.line, padding: 8, gap: 4 }}>
      <Text style={{ color: c.muted, fontSize: 10, fontWeight: "800", letterSpacing: 0.6, textTransform: "uppercase" }}>{label}</Text>
      <Text selectable style={{ color: tone ?? c.text, fontFamily: monoFont, fontSize: 11.5, lineHeight: 16 }}>{text}</Text>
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
  const now = useNow(live && Boolean(call.startedAt));
  const started = call.startedAt ? Date.parse(call.startedAt) : NaN;
  const finished = call.finishedAt ? Date.parse(call.finishedAt) : NaN;
  const duration = Number.isFinite(started)
    ? (Number.isFinite(finished) ? finished - started : live ? now - started : NaN)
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
        paddingVertical: 6,
        paddingHorizontal: 8,
        borderRadius: 8,
        backgroundColor: pressed ? c.panelAlt : "transparent",
        gap: 6,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flexWrap: "nowrap" }}>
        <StatusDot color={outcome.color} size={6} pulse={live} />
        <Text numberOfLines={2} style={{ flex: 1, color: c.text, fontSize: 12.5, lineHeight: 17 }}>
          <Text style={{ fontWeight: "600" }}>{label ?? verb}</Text>
          {said ? <Text style={{ color: c.muted, fontFamily: monoFont, fontSize: 11.5 }}>{`  ${said}`}</Text> : null}
        </Text>
        {count > 1 ? (
          <View
            style={{
              paddingHorizontal: 6,
              paddingVertical: 1,
              borderRadius: 999,
              backgroundColor: c.panelAlt,
              borderWidth: 1,
              borderColor: c.line,
            }}
          >
            <Text style={{ color: c.muted, fontSize: 10.5, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
              ×{count}
            </Text>
          </View>
        ) : null}
        {outcome.label !== toolStatusLabel.succeeded && call.status !== "running" ? (
          <View
            style={{
              paddingHorizontal: 6,
              paddingVertical: 1,
              borderRadius: 6,
              backgroundColor: outcome.color === c.red ? c.redDark : outcome.color === c.gold ? c.goldDark : c.panelAlt,
            }}
          >
            <Text style={{ color: outcome.color, fontSize: 10.5, fontWeight: "700" }}>{outcome.label}</Text>
          </View>
        ) : null}
        {Number.isFinite(duration) ? (
          <Text style={{ color: c.muted, fontSize: 11, fontVariant: ["tabular-nums"] }}>{formatDuration(duration)}</Text>
        ) : null}
        <Text style={{ color: c.muted, fontSize: 11 }}>{open ? "▾" : "▸"}</Text>
      </View>
      {open ? (
        <View style={{ gap: 6, paddingLeft: 13 }}>
          <Text style={{ color: c.muted, fontSize: 11 }}>{call.tool}</Text>
          {input ? <PreviewBox label="Input" text={input} /> : null}
          {output ? <PreviewBox label={call.error ? "Error" : "Output"} text={output} tone={call.error ? c.red : undefined} /> : null}
          {missing && onLoadDetails && messageId ? <MissingDetails onLoad={() => onLoadDetails(messageId)} /> : null}
          {!input && !output && !missing ? <Text style={{ color: c.muted, fontSize: 12 }}>No details yet</Text> : null}
        </View>
      ) : null}
    </Pressable>
  );
});

/**
 * Steps group driven by `ToolGroupData` from `packages/protocol/src/chat-view.ts`.
 * Settled groups are folded by default with plain-English summary + verb hint; live groups stay visible
 * while working with repeated steps folded (`×N`) and earlier steps tucked behind a toggle.
 */
export const ToolGroup = memo(function ToolGroup({
  group,
  onLoadDetails,
  anchorKey,
  onBeforeToggle,
}: {
  group: ToolGroupData;
  onLoadDetails?: (messageId: MessageId) => Promise<void>;
  anchorKey?: string;
  onBeforeToggle?: (anchorKey: string, pauseLiveFollow?: boolean) => void;
}) {
  const c = useThemeColors();
  const [expanded, setExpanded] = useState(group.live);
  const [showAllLive, setShowAllLive] = useState(false);

  if (!group.calls.length) return null;

  const hasRunning = group.calls.some((call) => call.status === "running" || call.status === "pending");
  const hasFailed = group.calls.some((call) => call.status === "failed" && !nonZeroExit(call));
  const hasWarn = group.calls.some((call) => call.status === "blocked" || nonZeroExit(call)?.harmless === false);
  const dotColor = hasRunning ? c.accent : hasFailed ? c.red : hasWarn ? c.gold : undefined;
  const summaryColor = hasFailed ? c.red : hasWarn ? c.gold : c.muted;

  const hiddenCount = group.live && !showAllLive && group.steps.length > LIVE_STEP_WINDOW
    ? group.steps.length - LIVE_STEP_WINDOW
    : 0;
  const visibleSteps = hiddenCount > 0 ? group.steps.slice(hiddenCount) : group.steps;

  return (
    <View style={{ gap: 4 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={`${group.summary}${group.verbSummary ? `, ${group.verbSummary}` : ""}`}
        onPress={() => {
          if (anchorKey) onBeforeToggle?.(anchorKey, true);
          setExpanded((value) => !value);
        }}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingVertical: 4,
          paddingHorizontal: 2,
          opacity: pressed ? 0.7 : 1,
        })}
      >
        <Text style={{ color: c.muted, fontSize: 11, width: 10 }}>{expanded ? "▾" : "▸"}</Text>
        {dotColor ? <StatusDot color={dotColor} size={6} pulse={hasRunning} /> : null}
        <Text numberOfLines={2} style={{ flex: 1, fontSize: 12.5, lineHeight: 17 }}>
          <Text style={{ color: summaryColor, fontWeight: "600" }}>{group.summary}</Text>
          {!expanded && group.verbSummary ? (
            <Text style={{ color: c.muted }}>{` · ${group.verbSummary}`}</Text>
          ) : null}
        </Text>
      </Pressable>

      {expanded ? (
        <View
          style={{
            marginLeft: 6,
            paddingLeft: 10,
            borderLeftWidth: 1.5,
            borderLeftColor: c.line,
            gap: 2,
          }}
        >
          {hiddenCount > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Show ${hiddenCount} earlier steps`}
              onPress={() => setShowAllLive(true)}
              style={({ pressed }) => ({ paddingVertical: 4, paddingHorizontal: 8, opacity: pressed ? 0.65 : 1 })}
            >
              <Text style={{ color: c.muted, fontSize: 12, fontWeight: "600" }}>
                Show {hiddenCount} earlier {hiddenCount === 1 ? "step" : "steps"}
              </Text>
            </Pressable>
          ) : null}
          {visibleSteps.map((step) => (
            <ToolStepRow key={step.call.id} step={step} onLoadDetails={onLoadDetails} anchorKey={anchorKey} onBeforeToggle={onBeforeToggle} />
          ))}
        </View>
      ) : null}
    </View>
  );
});
