import { useEffect, useRef, useState, type RefObject } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { MessageDelivery } from "@helm/protocol";
import { joinDictatedText } from "../../lib/dictation";
import { useDictation } from "../../lib/helm";
import type { LocalFile } from "../../lib/outbox";
import { useThemeColors } from "../../lib/theme";
import { Banner, Button, Chip, StatusDot, VoiceWaveform } from "../ui";
import { CloseIcon, MicIcon, StopIcon } from "../Icons";
import { formatElapsed } from "./format";

/**
 * Multiline composer with voice dictation, file attachments, computer picker, and
 * "Send now" / "Wait" delivery choice while a turn is running.
 */
export function VoiceComposer({
  value,
  onChangeText,
  onSend,
  placeholder = "Message Helm…",
  disabled = false,
  offline = false,
  running = false,
  delivery = "steer",
  onDeliveryChange,
  files = [],
  onRemoveFile,
  onAttach,
  runOn,
  onRunOn,
  inputRef,
  draftNote,
  onDismissDraftNote,
}: {
  value: string;
  onChangeText: (text: string) => void;
  onSend: () => void;
  placeholder?: string;
  disabled?: boolean;
  /** Dictation needs a pod; writing and sending do not. */
  offline?: boolean;
  /** True while a turn is active: reveals "Send now" / "Wait" delivery choice. */
  running?: boolean;
  delivery?: MessageDelivery;
  onDeliveryChange?: (next: MessageDelivery) => void;
  files?: readonly LocalFile[];
  onRemoveFile?: (file: LocalFile) => void;
  onAttach?: () => void;
  /** The computer the next message runs on, shown while there is a choice (`onRunOn`). */
  runOn?: string;
  onRunOn?: () => void;
  /** Ref to the message input so inline view drafts can focus it. */
  inputRef?: RefObject<TextInput | null>;
  /** Short quiet note shown above the message input (e.g. "From the view above"). */
  draftNote?: string;
  /** Dismiss `draftNote`. */
  onDismissDraftNote?: () => void;
}) {
  const c = useThemeColors();
  const dictation = useDictation();
  const { controller } = dictation;
  const [owns, setOwns] = useState(false);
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

  async function handle(result: Awaited<ReturnType<typeof controller.stopAndProcess>>) {
    if (!result.ok) return;
    setOwns(false);
    onChangeText(joinDictatedText(latest.current, result.text));
  }

  async function mic() {
    if (recording) {
      await handle(await controller.stopAndProcess());
      return;
    }
    if (controller.busy) return;
    controller.clearError();
    setOwns(true);
    if (!(await controller.startRecording("dictate")) && controller.getSnapshot().phase !== "error") setOwns(false);
  }

  const canSend = Boolean(value.trim() || files.length) && !disabled && !recording && !working;
  const noMic = disabled || offline || working || otherBusy;
  const isWait = running && delivery === "followup";

  return (
    <View style={{ gap: 8, paddingHorizontal: 12, paddingTop: 8, paddingBottom: 10, borderTopWidth: 1, borderTopColor: c.line, backgroundColor: c.bg }}>
      {recording ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, backgroundColor: c.panel, borderRadius: 14, borderWidth: 1, borderColor: c.accent + "55", paddingHorizontal: 10, paddingVertical: 8 }}>
          <StatusDot color={c.red} pulse />
          <Text style={{ color: c.text, fontSize: 13, fontVariant: ["tabular-nums"], minWidth: 38 }}>{formatElapsed(dictation.durationMs)}</Text>
          <VoiceWaveform level={dictation.level} color={c.accent} height={26} />
          <Button label="Cancel" size="sm" tone="ghost" onPress={() => { setOwns(false); void controller.cancelRecording(); }} />
          <Button label="Done" size="sm" tone="accent" onPress={() => void mic()} />
        </View>
      ) : null}

      {working ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 4 }}>
          <StatusDot color={c.accent} pulse />
          <Text style={{ color: c.muted, fontSize: 13, flex: 1 }}>Transcribing…</Text>
          <Button label="Cancel" size="sm" tone="ghost" onPress={() => { setOwns(false); void controller.cancelRecording(); }} />
        </View>
      ) : null}

      {failed ? (
        <Banner
          tone="red"
          title="Voice input failed"
          body={dictation.lastError}
          onDismiss={() => { controller.clearError(); setOwns(false); }}
          action={dictation.retryable ? (
            <View style={{ flexDirection: "row" }}>
              <Button label="Retry" size="sm" tone="danger" onPress={() => void controller.retryLast().then(handle)} />
            </View>
          ) : undefined}
        />
      ) : null}

      {(running && !disabled && onDeliveryChange) || files.length > 0 || onRunOn ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          {running && !disabled && onDeliveryChange ? (
            <View
              accessibilityRole="radiogroup"
              accessibilityLabel="When to send while working"
              style={{
                flexDirection: "row",
                backgroundColor: c.panelAlt,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: c.line,
                padding: 2,
                gap: 2,
              }}
            >
              {(["steer", "followup"] as const).map((mode) => {
                const selected = delivery === mode;
                const label = mode === "steer" ? "Send now" : "Wait";
                return (
                  <Pressable
                    key={mode}
                    accessibilityRole="radio"
                    accessibilityState={{ selected }}
                    accessibilityLabel={mode === "steer" ? "Send now, steer current turn" : "Wait until this turn finishes"}
                    onPress={() => onDeliveryChange(mode)}
                    style={({ pressed }) => ({
                      paddingHorizontal: 10,
                      paddingVertical: 4,
                      borderRadius: 999,
                      backgroundColor: selected ? c.panel : "transparent",
                      borderWidth: selected ? 1 : 0,
                      borderColor: c.line,
                      opacity: pressed ? 0.72 : 1,
                    })}
                  >
                    <Text style={{ fontSize: 12, fontWeight: "700", color: selected ? c.text : c.muted }}>
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
          {onRunOn ? <Chip label={`Run on: ${runOn}`} disabled={disabled} onPress={onRunOn} /> : null}
          {files.map((file) => <Chip key={file.uri} label={`${file.name}  ✕`} onPress={() => onRemoveFile?.(file)} />)}
        </View>
      ) : null}

      {draftNote && value.trim() ? (
        <View
          accessibilityRole="text"
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingHorizontal: 10,
            paddingVertical: 5,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: c.line,
            backgroundColor: c.panelAlt,
          }}
        >
          <Text style={{ color: c.muted, fontSize: 12, fontWeight: "600", flex: 1 }} numberOfLines={1}>
            {draftNote}
          </Text>
          {onDismissDraftNote ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Dismiss note"
              onPress={onDismissDraftNote}
              hitSlop={8}
              style={{ minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center", marginRight: -10 }}
            >
              <CloseIcon size={13} color={c.muted} />
            </Pressable>
          ) : null}
        </View>
      ) : null}

      <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 8 }}>
        {onAttach ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Attach photos or files"
            disabled={disabled}
            onPress={onAttach}
            style={({ pressed }) => ({
              width: 44,
              height: 44,
              borderRadius: 22,
              alignItems: "center",
              justifyContent: "center",
              borderWidth: 1,
              backgroundColor: c.panelAlt,
              borderColor: c.line,
              opacity: disabled ? 0.45 : pressed ? 0.7 : 1,
            })}
          >
            <Text style={{ fontSize: 20, color: c.text }}>+</Text>
          </Pressable>
        ) : null}
        <TextInput
          ref={inputRef}
          value={value}
          onChangeText={onChangeText}
          placeholder={placeholder}
          placeholderTextColor={c.muted}
          multiline
          editable={!disabled}
          accessibilityLabel={placeholder}
          style={{
            flex: 1,
            minHeight: 44,
            maxHeight: 140,
            backgroundColor: c.panel,
            color: c.text,
            borderWidth: 1,
            borderColor: c.line,
            borderRadius: 14,
            paddingHorizontal: 12,
            paddingTop: 11,
            paddingBottom: 11,
            fontSize: 15,
          }}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={recording ? "Stop recording" : "Dictate"}
          disabled={noMic}
          onPress={() => void mic()}
          style={({ pressed }) => ({
            width: 44,
            height: 44,
            borderRadius: 22,
            alignItems: "center",
            justifyContent: "center",
            borderWidth: 1,
            backgroundColor: recording ? c.redDark : c.panelAlt,
            borderColor: recording ? c.red : c.line,
            opacity: noMic ? 0.45 : pressed ? 0.7 : 1,
          })}
        >
          {recording ? <StopIcon size={15} color={c.red} /> : <MicIcon size={18} color={c.text} />}
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={running ? (isWait ? "Queue message to wait" : "Send now") : "Send"}
          accessibilityState={{ disabled: !canSend }}
          disabled={!canSend}
          onPress={onSend}
          style={({ pressed }) => ({
            minWidth: 44,
            height: 44,
            borderRadius: 22,
            paddingHorizontal: running ? 12 : 0,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: isWait ? c.panelAlt : c.primary,
            borderWidth: isWait ? 1 : 0,
            borderColor: c.line,
            opacity: !canSend ? 0.35 : pressed ? 0.7 : 1,
          })}
        >
          <Text style={{ fontSize: running ? 13 : 18, fontWeight: "800", color: isWait ? c.text : c.primaryInk }}>
            {running ? (isWait ? "Wait" : "Send") : "↑"}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
