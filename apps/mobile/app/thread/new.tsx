import { useCallback, useEffect, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import * as Haptics from "expo-haptics";
import { useRouter } from "expo-router";
import Svg, { Path } from "react-native-svg";
import { newId, type RunOn } from "@helm/protocol";
import { AttachSheet, RunOnSheet } from "../../src/components/ComposerSheets";
import { canUseFiles } from "../../src/lib/device-files";
import { useDraft } from "../../src/lib/drafts";
import { chats, errorText, outbox, useHelm, usePodNames } from "../../src/lib/helm";
import type { LocalFile } from "../../src/lib/outbox";
import { resolveMobilePodLabel } from "../../src/lib/stream-store";
import { useThemeColors } from "../../src/lib/theme";

const LINE_HEIGHT = 23;
const MAX_INPUT_HEIGHT = LINE_HEIGHT * 6 + 16;

export default function NewChatScreen() {
  const router = useRouter();
  const c = useThemeColors();
  const insets = useSafeAreaInsets();
  const { pod, connection, pods } = useHelm();
  const podNamesById = usePodNames();
  const online = connection.state === "online";

  const [draft, setDraft, clearDraft] = useDraft("composer:new-chat", "");
  const [files, setFiles] = useState<LocalFile[]>([]);
  const [runOn, setRunOn] = useState<RunOn | null>(null);
  const [sheet, setSheet] = useState<"attach" | "runOn">();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const inputRef = useRef<TextInput>(null);

  useEffect(() => {
    const focusTimer = setTimeout(() => {
      inputRef.current?.focus();
    }, 60);
    return () => clearTimeout(focusTimer);
  }, []);

  const canSend = (draft.trim().length > 0 || files.length > 0) && !sending && online;

  const handleSend = useCallback(async () => {
    const content = draft.trim();
    if ((!content && files.length === 0) || sending) return;
    if (!online) {
      setError("You're offline. Connect to start a new chat.");
      return;
    }
    setSending(true);
    setError(undefined);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
    try {
      const id = newId("thread");
      const { thread } = await pod.rpc("threads.create", {
        id,
        title: "",
        kind: "side_chat",
        ...(runOn ? (runOn.only ? { pinnedPodId: runOn.podId } : { firstPodId: runOn.podId }) : {}),
      });
      chats.save({ threads: [thread] });
      outbox.send({
        threadId: thread.id,
        content,
        files,
        ...(runOn ? { runOn } : {}),
      });
      clearDraft();
      setFiles([]);
      router.replace(`/thread/${thread.id}`);
    } catch (failure) {
      setError(errorText(failure));
      setSending(false);
    }
  }, [clearDraft, draft, files, online, pod, router, runOn, sending]);

  const runOnLabel = runOn
    ? `${resolveMobilePodLabel(runOn.podId, podNamesById, pods) ?? runOn.podId}${runOn.only ? "" : " (first)"}`
    : undefined;

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.bg }} edges={["top", "left", "right"]}>
      {/* Minimal borderless header */}
      <View style={styles.header}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Back"
          onPress={() => router.back()}
          style={({ pressed }) => [
            styles.iconBtn,
            pressed && { backgroundColor: c.panelAlt },
          ]}
        >
          <Svg width={22} height={22} viewBox="0 0 24 24" fill="none">
            <Path d="M15 18l-6-6 6-6" stroke={c.text} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
          </Svg>
        </Pressable>
        <Text style={{ flex: 1, color: c.text, fontSize: 18, lineHeight: 24, fontWeight: "600" }} numberOfLines={1}>
          New chat
        </Text>
        {Object.keys(podNamesById).length > 1 || runOn ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Choose computer"
            onPress={() => setSheet("runOn")}
            style={({ pressed }) => [
              styles.computerChip,
              { backgroundColor: pressed ? c.panelAlt : c.panel },
            ]}
          >
            <Text style={{ color: c.muted, fontSize: 12, lineHeight: 16, fontWeight: "500" }} numberOfLines={1}>
              {runOnLabel ?? "Auto"}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {/* Empty conversation canvas */}
      <View style={styles.emptyCanvas}>
        <Text style={{ color: c.muted, fontSize: 15, lineHeight: 21, fontWeight: "400", textAlign: "center" }}>
          {online ? "Write your first message to start a chat." : "Offline — reconnect to start a new chat."}
        </Text>
        {error ? (
          <Text style={{ color: c.red, fontSize: 13, lineHeight: 18, fontWeight: "400", textAlign: "center", marginTop: 12 }}>
            {error}
          </Text>
        ) : null}
      </View>

      {/* Keyboard-synced single rounded composer */}
      <KeyboardStickyView offset={{ closed: 0, opened: Platform.OS === "ios" ? insets.bottom - 8 : 0 }}>
        <View style={[styles.composerWrap, { paddingBottom: Math.max(insets.bottom, 10) }]}>
          {files.length > 0 ? (
            <View style={styles.filesRow}>
              {files.map((file) => (
                <Pressable
                  key={file.uri}
                  accessibilityRole="button"
                  accessibilityLabel={`Remove ${file.name}`}
                  onPress={() => setFiles((curr) => curr.filter((f) => f.uri !== file.uri))}
                  style={[styles.fileChip, { backgroundColor: c.panel }]}
                >
                  <Text style={{ color: c.text, fontSize: 12, lineHeight: 16 }} numberOfLines={1}>
                    {file.name}
                  </Text>
                  <Text style={{ color: c.muted, fontSize: 12, lineHeight: 16 }}>×</Text>
                </Pressable>
              ))}
            </View>
          ) : null}

          <View style={[styles.composerSurface, { backgroundColor: c.panel }]}>
            {canUseFiles ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Attach file"
                onPress={() => setSheet("attach")}
                style={({ pressed }) => [
                  styles.smallBtn,
                  pressed && { backgroundColor: c.panelAlt },
                ]}
              >
                <Svg width={20} height={20} viewBox="0 0 24 24" fill="none">
                  <Path d="M12 5v14M5 12h14" stroke={c.muted} strokeWidth={2} strokeLinecap="round" />
                </Svg>
              </Pressable>
            ) : null}

            <TextInput
              ref={inputRef}
              autoFocus
              multiline
              value={draft}
              onChangeText={(text) => {
                setDraft(text);
                if (error) setError(undefined);
              }}
              placeholder="Message Helm"
              placeholderTextColor={c.muted}
              accessibilityLabel="New chat message"
              editable={!sending}
              style={[styles.input, { color: c.text }]}
            />

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Send message"
              disabled={!canSend}
              onPress={() => void handleSend()}
              style={({ pressed }) => [
                styles.sendBtn,
                {
                  backgroundColor: canSend ? (pressed ? c.accent + "cc" : c.accent) : c.panelAlt,
                },
              ]}
            >
              <Svg width={18} height={18} viewBox="0 0 24 24" fill="none">
                <Path
                  d="M12 19V5M5 12l7-7 7 7"
                  stroke={canSend ? c.bg : c.muted}
                  strokeWidth={2.2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </Svg>
            </Pressable>
          </View>
        </View>
      </KeyboardStickyView>

      <RunOnSheet
        visible={sheet === "runOn"}
        value={runOn ?? undefined}
        onPick={(picked) => setRunOn(picked)}
        onClose={() => setSheet(undefined)}
      />
      <AttachSheet
        visible={sheet === "attach"}
        onFiles={(picked) => setFiles((curr) => [...curr, ...picked])}
        onError={setError}
        onClose={() => setSheet(undefined)}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  header: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 8,
    height: 52,
    gap: 4,
  },
  iconBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  computerChip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    marginRight: 8,
  },
  emptyCanvas: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 32,
  },
  composerWrap: {
    paddingHorizontal: 12,
    paddingTop: 6,
    gap: 8,
  },
  filesRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    paddingHorizontal: 4,
  },
  fileChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 10,
    maxWidth: 200,
  },
  composerSurface: {
    flexDirection: "row",
    alignItems: "flex-end",
    borderRadius: 24,
    paddingLeft: 8,
    paddingRight: 6,
    paddingVertical: 6,
    gap: 6,
  },
  smallBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
  },
  input: {
    flex: 1,
    fontSize: 16,
    lineHeight: LINE_HEIGHT,
    fontWeight: "400",
    maxHeight: MAX_INPUT_HEIGHT,
    paddingVertical: 6,
    paddingHorizontal: 6,
  },
  sendBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
  },
});
