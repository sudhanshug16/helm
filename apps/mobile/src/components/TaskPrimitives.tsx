import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { CiStatus, Project, Task, TaskPriority, TaskStatus } from "@helm/protocol";
import { Banner, Button, Chip, StatusDot, VoiceWaveform, useUi, type Tone } from "./ui";
import { MicIcon, StopIcon } from "./Icons";
import { formatElapsed } from "./chat";
import { useDictation } from "../lib/helm";
import { useThemeColors } from "../lib/theme";

export const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  backlog: "Backlog", working: "Working", needs_decision: "Needs decision", parked: "Parked", ready: "Ready",
  shipped: "Shipped", archived: "Archived", blocked: "Blocked", in_review: "In review",
};

export const TASK_STATUS_TONE: Record<TaskStatus, Tone> = {
  backlog: "neutral", working: "accent", needs_decision: "gold", parked: "neutral", ready: "green",
  shipped: "green", archived: "neutral", blocked: "red", in_review: "violet",
};

export const PRIORITY_TONE: Record<TaskPriority, Tone> = { urgent: "red", high: "gold", normal: "neutral", low: "neutral" };

const CI_META: Record<CiStatus, { label: string; tone: Tone } | undefined> = {
  none: undefined,
  pending: { label: "CI pending", tone: "gold" },
  running: { label: "CI running", tone: "accent" },
  passed: { label: "CI passed", tone: "green" },
  failed: { label: "CI failed", tone: "red" },
  cancelled: { label: "CI cancelled", tone: "neutral" },
};

export function TaskStatusPill({ status }: { status: TaskStatus }) {
  return <Chip label={TASK_STATUS_LABEL[status]} tone={TASK_STATUS_TONE[status]} selected={TASK_STATUS_TONE[status] !== "neutral"} />;
}

export function PriorityPill({ priority, hideNormal = false }: { priority: TaskPriority; hideNormal?: boolean }) {
  if (hideNormal && (priority === "normal" || priority === "low")) return null;
  return <Chip label={priority[0]!.toUpperCase() + priority.slice(1)} tone={PRIORITY_TONE[priority]} selected={PRIORITY_TONE[priority] !== "neutral"} />;
}

export function CiBadge({ status }: { status: CiStatus }) {
  const meta = CI_META[status];
  return meta ? <Chip label={meta.label} tone={meta.tone} selected /> : null;
}

export function ProjectPill({ project }: { project?: Pick<Project, "name" | "color"> }) {
  const c = useThemeColors();
  if (!project) return null;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 5, borderRadius: 20, borderWidth: 1, borderColor: c.line, backgroundColor: c.panelAlt, paddingVertical: 5, paddingHorizontal: 9 }}>
      <StatusDot color={project.color} size={7} />
      <Text numberOfLines={1} style={{ color: c.muted, fontSize: 11, fontWeight: "700", maxWidth: 120 }}>{project.name}</Text>
    </View>
  );
}

/** One tappable task card: key, title, status, priority, project and PR CI. */
export function TaskCard({ task, project, onPress }: { task: Task; project?: Project; onPress: () => void }) {
  const c = useThemeColors();
  const s = useUi();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`${task.key} ${task.title}`} onPress={onPress}>
      {({ pressed }) => (
        <View style={{ backgroundColor: pressed ? c.panelAlt : c.panel, borderRadius: 16, borderWidth: 1, borderColor: c.line, padding: 14, gap: 8 }}>
          <View style={s.spread}>
            <Text style={s.mono}>{task.key}</Text>
            <TaskStatusPill status={task.status} />
          </View>
          <Text numberOfLines={3} style={{ color: c.text, fontSize: 15, fontWeight: "700", lineHeight: 21 }}>{task.title}</Text>
          <View style={[s.actions, { gap: 6 }]}>
            <PriorityPill priority={task.priority} hideNormal />
            <ProjectPill project={project} />
            {task.pr ? <Chip label={`#${task.pr.number}`} /> : null}
            {task.pr ? <CiBadge status={task.pr.ciStatus} /> : null}
          </View>
        </View>
      )}
    </Pressable>
  );
}

/**
 * Inline dictation for a text field: owns the shared dictation controller only while this field records,
 * then inserts the polished transcript via `onText`.
 */
export function useInlineDictation(onText: (text: string) => void) {
  const dictation = useDictation();
  const { controller } = dictation;
  const [owns, setOwns] = useState(false);
  const latest = useRef(onText);
  latest.current = onText;
  useEffect(() => {
    if (owns && dictation.phase === "idle" && !dictation.lastError) setOwns(false);
  }, [dictation.lastError, dictation.phase, owns]);
  useEffect(() => () => {
    if (controller.getSnapshot().phase === "recording") void controller.cancelRecording();
  }, [controller]);
  const recording = owns && dictation.phase === "recording";
  const working = owns && (dictation.phase === "transcribing" || dictation.phase === "sending");
  const error = owns && dictation.phase === "error" ? dictation.lastError ?? "Dictation failed" : undefined;
  const toggle = useCallback(async () => {
    if (recording) {
      const result = await controller.stopAndProcess();
      if (result.ok) {
        setOwns(false);
        latest.current(result.text);
      }
      return;
    }
    if (controller.busy) return;
    controller.clearError();
    setOwns(true);
    if (!(await controller.startRecording("dictate")) && controller.getSnapshot().phase !== "error") setOwns(false);
  }, [controller, recording]);
  const retry = useCallback(async () => {
    const result = await controller.retryLast();
    if (!result.ok) return;
    setOwns(false);
    latest.current(result.text);
  }, [controller]);
  const cancel = useCallback(() => {
    setOwns(false);
    void controller.cancelRecording();
  }, [controller]);
  const dismiss = useCallback(() => {
    controller.clearError();
    setOwns(false);
  }, [controller]);
  return {
    recording, working, error, level: dictation.level, durationMs: dictation.durationMs,
    otherBusy: !owns && controller.busy, retryable: owns && dictation.retryable, toggle, retry, cancel, dismiss,
  };
}

export function MicButton({ recording, disabled, onPress }: { recording: boolean; disabled?: boolean; onPress: () => void }) {
  const c = useThemeColors();
  return (
    <Pressable
      accessibilityRole="button" accessibilityLabel={recording ? "Stop dictation" : "Dictate"} disabled={disabled} onPress={onPress}
      style={({ pressed }) => ({
        width: 46, height: 46, borderRadius: 23, alignItems: "center", justifyContent: "center", borderWidth: 1,
        backgroundColor: recording ? c.redDark : c.panelAlt, borderColor: recording ? c.red : c.line,
        opacity: disabled ? 0.45 : pressed ? 0.7 : 1,
      })}
    >
      {recording ? <StopIcon size={15} color={c.red} /> : <MicIcon size={18} color={c.text} />}
    </Pressable>
  );
}

export function DictationStrip({ state }: { state: ReturnType<typeof useInlineDictation> }) {
  const c = useThemeColors();
  if (state.recording) {
    return (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10, backgroundColor: c.bg, borderRadius: 12, borderWidth: 1, borderColor: c.accent + "55", paddingHorizontal: 10, paddingVertical: 6 }}>
        <StatusDot color={c.red} pulse />
        <Text style={{ color: c.text, fontSize: 13, fontVariant: ["tabular-nums"], minWidth: 38 }}>{formatElapsed(state.durationMs)}</Text>
        <VoiceWaveform level={state.level} height={24} />
        <Button label="Cancel" size="sm" tone="ghost" onPress={state.cancel} />
        <Button label="Done" size="sm" tone="accent" onPress={() => void state.toggle()} />
      </View>
    );
  }
  if (state.working) {
    return (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <StatusDot color={c.accent} pulse />
        <Text style={{ color: c.muted, fontSize: 13, flex: 1 }}>Transcribing…</Text>
        <Button label="Cancel" size="sm" tone="ghost" onPress={state.cancel} />
      </View>
    );
  }
  if (state.error) {
    return (
      <Banner
        tone="red" title="Dictation failed" body={state.error} onDismiss={state.dismiss}
        action={state.retryable ? (
          <View style={{ flexDirection: "row" }}><Button label="Retry" size="sm" tone="danger" onPress={() => void state.retry()} /></View>
        ) : undefined}
      />
    );
  }
  return null;
}
