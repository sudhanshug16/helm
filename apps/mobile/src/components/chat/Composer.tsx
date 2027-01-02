import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Linking, Pressable, StyleSheet, TextInput, View } from "react-native";
import type { MessageDelivery } from "@helm/protocol";
import { joinDictatedText } from "../../lib/dictation";
import { hapticSelection, hapticSend } from "../../lib/haptics";
import { useDictation } from "../../lib/helm";
import type { LocalFile } from "../../lib/outbox";
import { radius, space, typeScale, useThemeColors } from "../../lib/theme";
import { Button, Icon, Menu, StatusDot, Text, type MenuItem } from "../kit";
import { formatElapsed } from "./format";

/** 6 lines at 21px line height + vertical padding. */
const COMPOSER_MAX_INPUT_HEIGHT = typeScale.body.lineHeight * 6 + 16;

/**
 * Single rounded composer field:
 * - Grows smoothly up to 6 lines
 * - `+` left opens attachments & computer picker menu
 * - Mic & Send/Stop right (while a turn runs: Stop when empty, Send when text is present;
 *   long-press Send for "Wait until done")
 * - Zero bars or cards floating above the composer
 */
export function VoiceComposer({
  value,
  onChangeText,
  onSend,
  onStop,
  cancelling = false,
  placeholder = "Message Helm…",
  disabled = false,
  sendBlocked = false,
  offline = false,
  running = false,
  files = [],
  onRemoveFile,
  onAttach,
  onAttachPhotos,
  onAttachFiles,
  runOn,
  onRunOn,
  inputRef,
  draftNote,
  onDismissDraftNote,
  onFocus,
  onBlur,
}: {
  value: string;
  onChangeText: (text: string) => void;
  onSend: (delivery?: MessageDelivery) => void;
  /** Stops the active turn when the composer field is empty. */
  onStop?: () => void;
  cancelling?: boolean;
  placeholder?: string;
  disabled?: boolean;
  /** Dictation needs a pod; writing and sending do not. */
  offline?: boolean;
  /** Writing works, sending does not yet: a new chat with nobody to start it. */
  sendBlocked?: boolean;
  /** True while a turn is active: empty field shows Stop, non-empty shows Send (long-press for Wait). */
  running?: boolean;
  files?: readonly LocalFile[];
  onRemoveFile?: (file: LocalFile) => void;
  /** Legacy attach callback (when Photos/Files aren't split). */
  onAttach?: () => void;
  onAttachPhotos?: () => void;
  onAttachFiles?: () => void;
  /** The computer the next message runs on, shown in the `+` menu when `onRunOn` is set. */
  runOn?: string;
  onRunOn?: () => void;
  /** Ref to the message input so inline view drafts can focus it. */
  inputRef?: RefObject<TextInput | null>;
  /** Short quiet note shown inside the composer when drafted from an inline view. */
  draftNote?: string;
  /** Dismiss `draftNote`. */
  onDismissDraftNote?: () => void;
  onFocus?: () => void;
  onBlur?: () => void;
}) {
  const c = useThemeColors();
  const dictation = useDictation();
  const { controller } = dictation;
  const [owns, setOwns] = useState(false);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [sendMenuOpen, setSendMenuOpen] = useState(false);
  const latest = useRef(value);
  latest.current = value;

  useEffect(() => {
    if (owns && dictation.phase === "idle" && !dictation.lastError) setOwns(false);
  }, [dictation.phase, dictation.lastError, owns]);
  useEffect(() => () => {
    if (controller.getSnapshot().phase === "recording") void controller.cancelRecording();
  }, [controller]);

  const recording = owns && dictation.phase === "recording";
  const working = owns && dictation.phase === "transcribing";
  const failed = owns && dictation.phase === "error";
  const otherBusy = !owns && controller.busy;

  async function handleDictation(result: Awaited<ReturnType<typeof controller.stopAndProcess>>) {
    if (!result.ok) return;
    setOwns(false);
    onChangeText(joinDictatedText(latest.current, result.text));
  }

  async function mic() {
    if (recording) {
      await handleDictation(await controller.stopAndProcess());
      return;
    }
    if (controller.busy) return;
    controller.clearError();
    setOwns(true);
    if (!(await controller.startRecording("dictate")) && controller.getSnapshot().phase !== "error") setOwns(false);
  }

  const hasContent = Boolean(value.trim() || files.length);
  const canSend = hasContent && !disabled && !sendBlocked && !recording && !working;
  const showStop = running && !hasContent && Boolean(onStop) && !recording && !working;
  const noMic = disabled || offline || working || otherBusy;

  const hasPlusActions = Boolean(onAttachPhotos || onAttachFiles || onAttach || onRunOn);

  const plusMenuItems = useMemo<MenuItem[]>(() => {
    const items: MenuItem[] = [];
    if (onAttachPhotos) {
      items.push({ key: "photos", label: "Photos", icon: "image", onPress: onAttachPhotos });
    }
    if (onAttachFiles) {
      items.push({ key: "files", label: "Files", icon: "paperclip", onPress: onAttachFiles });
    }
    if (!onAttachPhotos && !onAttachFiles && onAttach) {
      items.push({ key: "attach", label: "Attach files", icon: "paperclip", onPress: onAttach });
    }
    if (onRunOn) {
      items.push({
        key: "runOn",
        label: `Run on: ${runOn ?? "Auto"}`,
        subtitle: "Choose which computer handles this chat",
        icon: "computer",
        onPress: onRunOn,
      });
    }
    return items;
  }, [onAttach, onAttachFiles, onAttachPhotos, onRunOn, runOn]);

  const sendMenuItems = useMemo<MenuItem[]>(() => [
    {
      key: "steer",
      label: "Send now",
      subtitle: "Steer the current turn",
      icon: "send",
      onPress: () => {
        hapticSend();
        onSend("steer");
      },
    },
    {
      key: "followup",
      label: "Wait until done",
      subtitle: "Send after this turn finishes",
      icon: "clock",
      onPress: () => {
        hapticSend();
        onSend("followup");
      },
    },
  ], [onSend]);

  const submitPrimary = () => {
    if (!canSend) return;
    hapticSend();
    onSend(running ? "steer" : undefined);
  };

  return (
    <View style={styles.outer}>
      <View
        style={[
          styles.pill,
          {
            backgroundColor: c.surface,
            borderColor: recording ? c.accent : c.line,
          },
        ]}
      >
        {/* Inline voice recording strip */}
        {recording ? (
          <View style={[styles.inlineStrip, { borderBottomColor: c.line }]}>
            <StatusDot tone="danger" />
            <Text variant="meta" tabular style={{ minWidth: 38 }}>
              {formatElapsed(dictation.durationMs)}
            </Text>
            <View style={{ flex: 1, height: 4, borderRadius: 2, backgroundColor: c.press, overflow: "hidden" }}>
              <View
                style={{
                  width: `${Math.max(12, Math.min(100, Math.round(dictation.level * 100)))}%`,
                  height: "100%",
                  backgroundColor: c.accent,
                  borderRadius: 2,
                }}
              />
            </View>
            <Button label="Cancel" size="sm" tone="ghost" onPress={() => { setOwns(false); void controller.cancelRecording(); }} />
            <Button label="Done" size="sm" tone="accent" onPress={() => void mic()} />
          </View>
        ) : null}

        {/* Inline transcribing strip */}
        {working ? (
          <View style={[styles.inlineStrip, { borderBottomColor: c.line }]}>
            <StatusDot tone="accent" />
            <Text variant="meta" tone="muted" style={{ flex: 1 }}>
              Transcribing…
            </Text>
            <Button label="Cancel" size="sm" tone="ghost" onPress={() => { setOwns(false); void controller.cancelRecording(); }} />
          </View>
        ) : null}

        {/* Inline voice error / permission strip */}
        {failed ? (
          dictation.permissionDenied ? (
            <View style={[styles.inlineStrip, { borderBottomColor: c.line }]}>
              <Text variant="caption" tone="muted" style={{ flex: 1 }} numberOfLines={2}>
                Helm needs the microphone to hear you.
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Allow in Settings"
                hitSlop={8}
                onPress={() => {
                  controller.clearError();
                  setOwns(false);
                  void Linking.openSettings();
                }}
              >
                <Text variant="caption" weight="medium" tone="accent">
                  Allow in Settings
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Dismiss microphone prompt"
                hitSlop={8}
                onPress={() => { controller.clearError(); setOwns(false); }}
              >
                <Icon name="close" size={15} color={c.muted} />
              </Pressable>
            </View>
          ) : (
            <View style={[styles.inlineStrip, { borderBottomColor: c.line, backgroundColor: c.dangerSoft }]}>
              <Icon name="alert-circle" size={15} color={c.danger} />
              <Text variant="caption" style={{ flex: 1 }} numberOfLines={2}>
                {dictation.lastError || "Voice input failed"}
              </Text>
              {dictation.retryable ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Retry"
                  hitSlop={8}
                  onPress={() => void controller.retryLast().then(handleDictation)}
                >
                  <Text variant="caption" weight="medium" tone="accent">
                    Retry
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Dismiss voice error"
                hitSlop={8}
                onPress={() => { controller.clearError(); setOwns(false); }}
              >
                <Icon name="close" size={15} color={c.muted} />
              </Pressable>
            </View>
          )
        ) : null}

        {/* Attached file pills inside the composer surface */}
        {files.length > 0 ? (
          <View style={[styles.attachmentsRow, { borderBottomColor: c.line }]}>
            {files.map((file) => (
              <Pressable
                key={file.uri}
                accessibilityRole="button"
                accessibilityLabel={`Remove ${file.name}`}
                onPress={() => onRemoveFile?.(file)}
                style={({ pressed }) => [
                  styles.fileChip,
                  { backgroundColor: pressed ? c.press : c.canvas, borderColor: c.line },
                ]}
              >
                <Icon name={file.mimeType.startsWith("image/") ? "image" : "paperclip"} size={13} color={c.muted} />
                <Text variant="caption" numberOfLines={1} style={{ maxWidth: 140 }}>
                  {file.name}
                </Text>
                <Icon name="close" size={12} color={c.muted} />
              </Pressable>
            ))}
          </View>
        ) : null}

        {/* Quiet inline view draft note */}
        {draftNote && value.trim() ? (
          <View style={[styles.inlineStrip, { borderBottomColor: c.line }]}>
            <Text variant="caption" tone="muted" numberOfLines={1} style={{ flex: 1 }}>
              {draftNote}
            </Text>
            {onDismissDraftNote ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Dismiss note"
                onPress={onDismissDraftNote}
                hitSlop={8}
                style={{ padding: 4 }}
              >
                <Icon name="close" size={14} color={c.muted} />
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {/* Single input row: + left, growing TextInput center, mic + send/stop right */}
        <View style={styles.inputRow}>
          {hasPlusActions ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="More options"
              disabled={disabled}
              onPress={() => setPlusMenuOpen(true)}
              style={({ pressed }) => [
                styles.circleBtn,
                {
                  backgroundColor: pressed ? c.press : "transparent",
                  opacity: disabled ? 0.38 : 1,
                },
              ]}
            >
              <Icon name="plus" size={20} color={c.muted} />
            </Pressable>
          ) : null}

          <TextInput
            ref={inputRef}
            value={value}
            onChangeText={onChangeText}
            onFocus={onFocus}
            onBlur={onBlur}
            placeholder={placeholder}
            placeholderTextColor={c.subtle}
            multiline
            editable={!disabled}
            accessibilityLabel={placeholder}
            style={[
              styles.input,
              {
                color: c.text,
                maxHeight: COMPOSER_MAX_INPUT_HEIGHT,
                paddingLeft: hasPlusActions ? 2 : 12,
              },
            ]}
          />

          <View style={styles.rightControls}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={recording ? "Stop recording" : "Dictate"}
              disabled={noMic}
              onPress={() => void mic()}
              style={({ pressed }) => [
                styles.circleBtn,
                {
                  backgroundColor: recording ? c.dangerSoft : pressed ? c.press : "transparent",
                  opacity: noMic ? 0.38 : 1,
                },
              ]}
            >
              <Icon name={recording ? "stop" : "mic"} size={recording ? 15 : 19} color={recording ? c.danger : c.muted} />
            </Pressable>

            {showStop ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Stop"
                accessibilityState={{ disabled: cancelling }}
                disabled={cancelling}
                onPress={onStop}
                style={({ pressed }) => [
                  styles.sendBtn,
                  {
                    backgroundColor: pressed ? c.press : c.dangerSoft,
                    opacity: cancelling ? 0.5 : 1,
                  },
                ]}
              >
                <Icon name="stop" size={14} color={c.danger} />
              </Pressable>
            ) : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={running ? "Send now" : "Send"}
                accessibilityHint={running ? "Long press for wait until done" : undefined}
                accessibilityState={{ disabled: !canSend }}
                disabled={!canSend}
                onPress={submitPrimary}
                onLongPress={
                  running && canSend
                    ? () => {
                        hapticSelection();
                        setSendMenuOpen(true);
                      }
                    : undefined
                }
                style={({ pressed }) => [
                  styles.sendBtn,
                  {
                    backgroundColor: canSend ? (pressed ? c.muted : c.primary) : c.press,
                    opacity: canSend ? 1 : 0.45,
                  },
                ]}
              >
                <Icon name="arrow-up" size={18} color={canSend ? c.primaryInk : c.subtle} strokeWidth={2.2} />
              </Pressable>
            )}
          </View>
        </View>
      </View>

      <Menu
        open={plusMenuOpen}
        onClose={() => setPlusMenuOpen(false)}
        items={plusMenuItems}
      />
      <Menu
        open={sendMenuOpen}
        onClose={() => setSendMenuOpen(false)}
        title="While Helm is working"
        items={sendMenuItems}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  outer: {
    paddingHorizontal: space.md,
    paddingTop: space.xs,
    paddingBottom: space.sm,
  },
  pill: {
    borderRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  inlineStrip: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  attachmentsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.xs,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  fileChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: radius.full,
    borderWidth: StyleSheet.hairlineWidth,
  },
  inputRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    paddingHorizontal: 5,
    paddingVertical: 4,
    gap: 2,
  },
  input: {
    flex: 1,
    minHeight: 40,
    fontSize: typeScale.body.fontSize,
    lineHeight: typeScale.body.lineHeight,
    paddingTop: 9,
    paddingBottom: 9,
    paddingRight: 4,
  },
  rightControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    paddingBottom: 2,
  },
  circleBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: "center",
    justifyContent: "center",
  },
  sendBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
  },
});
