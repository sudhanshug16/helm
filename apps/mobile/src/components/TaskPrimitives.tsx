import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import type { CiStatus, Project, Task, TaskStatus } from "@helm/protocol";
import { formatElapsed } from "./chat";
import { Button, ErrorLine, Icon, IconButton, Row, StatusDot, TaskPriorityIcon, TaskStatusIcon, Text } from "./kit";
import { useDictation } from "../lib/helm";
import { radius, space, useThemeColors } from "../lib/theme";

export const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  backlog: "Backlog",
  working: "Working",
  needs_decision: "Needs decision",
  parked: "Parked",
  ready: "Ready",
  shipped: "Shipped",
  archived: "Archived",
  blocked: "Blocked",
  in_review: "In review",
};

const CI_LABEL: Record<CiStatus, string | undefined> = {
  none: undefined,
  pending: "CI pending",
  running: "CI running",
  passed: "CI passed",
  failed: "CI failed",
  cancelled: "CI cancelled",
};

export function ciSummary(status: CiStatus): string | undefined {
  return CI_LABEL[status];
}

export function TaskStatusTag({ status }: { status: TaskStatus }) {
  return (
    <View style={styles.inlineTag}>
      <TaskStatusIcon status={status} size={14} />
      <Text variant="meta" weight="medium" tone="muted">
        {TASK_STATUS_LABEL[status]}
      </Text>
    </View>
  );
}

export function ProjectTag({ project }: { project?: Pick<Project, "name" | "color"> }) {
  if (!project) return null;
  return (
    <View style={styles.inlineTag}>
      <StatusDot color={project.color} size={7} />
      <Text variant="meta" tone="muted" numberOfLines={1} style={styles.projectName}>
        {project.name}
      </Text>
    </View>
  );
}

/** Flat task row on canvas — status glyph left, title + quiet metadata middle, priority glyph right. */
export function TaskRow({ task, project, onPress }: { task: Task; project?: Project; onPress: () => void }) {
  const parts: string[] = [task.key];
  if (project) parts.push(project.name);
  if (task.pr) {
    parts.push(`#${task.pr.number}`);
    const ci = CI_LABEL[task.pr.ciStatus];
    if (ci) parts.push(ci);
  }
  const showPriority = task.priority === "urgent" || task.priority === "high";
  return (
    <Row
      title={task.title}
      subtitle={parts.join(" · ")}
      subtitleLines={1}
      accessibilityLabel={`${task.key} ${task.title}`}
      leading={<TaskStatusIcon status={task.status} size={16} />}
      trailing={showPriority ? <TaskPriorityIcon priority={task.priority} size={14} /> : undefined}
      onPress={onPress}
    />
  );
}

const WAVEFORM_BARS = 24;

export function VoiceWaveform({ level, color, height = 24 }: { level: number; color?: string; height?: number }) {
  const c = useThemeColors();
  const [history, setHistory] = useState<number[]>(() => Array.from({ length: WAVEFORM_BARS }, () => 0));
  const last = useRef(-1);
  useEffect(() => {
    if (level === last.current) return;
    last.current = level;
    setHistory((values) => [...values.slice(-(WAVEFORM_BARS - 1)), Math.max(0, Math.min(1, level))]);
  }, [level]);
  const ink = color ?? c.accent;
  return (
    <View accessibilityLabel="Recording level" style={[styles.waveform, { height }]}>
      {history.map((value, index) => (
        <View
          key={index}
          style={{
            flex: 1,
            maxWidth: 3,
            borderRadius: 2,
            backgroundColor: ink,
            height: Math.max(3, value * height),
            opacity: 0.35 + value * 0.65,
          }}
        />
      ))}
    </View>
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
    recording,
    working,
    error,
    level: dictation.level,
    durationMs: dictation.durationMs,
    otherBusy: !owns && controller.busy,
    retryable: owns && dictation.retryable,
    toggle,
    retry,
    cancel,
    dismiss,
  };
}

export function MicButton({ recording, disabled, onPress }: { recording: boolean; disabled?: boolean; onPress: () => void }) {
  return (
    <IconButton
      icon={recording ? "stop" : "mic"}
      tone={recording ? "danger" : "surface"}
      accessibilityLabel={recording ? "Stop dictation" : "Dictate"}
      disabled={disabled}
      onPress={onPress}
    />
  );
}

export function DictationStrip({ state }: { state: ReturnType<typeof useInlineDictation> }) {
  const c = useThemeColors();
  if (state.recording) {
    return (
      <View style={[styles.recordingBar, { backgroundColor: c.surface, borderRadius: radius.sm }]}>
        <StatusDot tone="danger" size={7} />
        <Text variant="meta" tabular style={styles.elapsed}>
          {formatElapsed(state.durationMs)}
        </Text>
        <VoiceWaveform level={state.level} height={22} />
        <Button label="Cancel" size="sm" tone="ghost" onPress={state.cancel} />
        <Button label="Done" size="sm" tone="accent" onPress={() => void state.toggle()} />
      </View>
    );
  }
  if (state.working) {
    return (
      <View style={styles.workingBar}>
        <StatusDot tone="accent" size={7} />
        <Text variant="meta" tone="muted" style={styles.flex1}>
          Transcribing…
        </Text>
        <Button label="Cancel" size="sm" tone="ghost" onPress={state.cancel} />
      </View>
    );
  }
  if (state.error) {
    return (
      <View style={[styles.errorWrap, { backgroundColor: c.dangerSoft, borderRadius: radius.sm }]}>
        <View style={styles.errorHead}>
          <Icon name="alert-circle" size={16} color={c.danger} />
          <Text variant="meta" style={styles.flex1}>
            {state.error}
          </Text>
          <Pressable accessibilityRole="button" accessibilityLabel="Dismiss" hitSlop={8} onPress={state.dismiss}>
            <Icon name="close" size={15} color={c.subtle} />
          </Pressable>
        </View>
        {state.retryable ? (
          <View style={styles.errorActions}>
            <Button label="Retry" size="sm" tone="danger" onPress={() => void state.retry()} />
          </View>
        ) : null}
      </View>
    );
  }
  return null;
}

export function OfflineStrip({
  computerName,
  whatWorks,
  onRetry,
  retrying = false,
  onSavedChats,
  onSwitchComputer,
}: {
  computerName?: string;
  whatWorks: string;
  onRetry?: () => void;
  retrying?: boolean;
  onSavedChats?: () => void;
  onSwitchComputer?: () => void;
}) {
  const c = useThemeColors();
  const name = computerName?.trim() || "Your computer";
  return (
    <View style={[styles.offline, { backgroundColor: c.warnSoft, borderRadius: radius.sm }]}>
      <View style={styles.offlineHead}>
        <Icon name="wifi-off" size={15} color={c.warn} />
        <Text variant="meta" weight="medium" style={{ color: c.warn, flex: 1 }}>
          {name} isn&apos;t answering
        </Text>
      </View>
      <Text variant="meta" tone="muted">
        {whatWorks}
      </Text>
      <View style={styles.offlineActions}>
        {onRetry ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Try again" disabled={retrying} hitSlop={8} onPress={onRetry}>
            <Text variant="meta" weight="medium" tone="accent">
              {retrying ? "Trying…" : "Try again"}
            </Text>
          </Pressable>
        ) : null}
        {onSavedChats ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Saved chats" hitSlop={8} onPress={onSavedChats}>
            <Text variant="meta" tone="muted">
              Saved chats
            </Text>
          </Pressable>
        ) : null}
        {onSwitchComputer ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Switch computer" hitSlop={8} onPress={onSwitchComputer}>
            <Text variant="meta" tone="muted">
              Switch computer
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

export { ErrorLine };

const styles = StyleSheet.create({
  inlineTag: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
  },
  projectName: {
    maxWidth: 140,
  },
  waveform: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    flex: 1,
  },
  recordingBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  elapsed: {
    minWidth: 38,
  },
  workingBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  flex1: {
    flex: 1,
  },
  errorWrap: {
    paddingHorizontal: space.md,
    paddingVertical: 10,
    gap: space.sm,
  },
  errorHead: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: space.sm,
  },
  errorActions: {
    flexDirection: "row",
  },
  offline: {
    marginHorizontal: space.gutter,
    paddingHorizontal: space.md,
    paddingVertical: 10,
    gap: space.xs,
  },
  offlineHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
  },
  offlineActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.gutter,
    paddingTop: 2,
  },
});
