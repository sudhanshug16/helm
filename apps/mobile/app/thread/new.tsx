import { useCallback, useEffect, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, TextInput, View } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import { useRouter } from "expo-router";
import { newId, type RunOn } from "@helm/protocol";
import { AttachSheet, RunOnSheet } from "../../src/components/ComposerSheets";
import {
  ErrorLine,
  IconButton,
  ScreenHeader,
  Text,
  hapticSend,
} from "../../src/components/kit";
import { canUseFiles } from "../../src/lib/device-files";
import { useDraft } from "../../src/lib/drafts";
import { chats, outbox, useHelm, usePodNames } from "../../src/lib/helm";
import type { LocalFile } from "../../src/lib/outbox";
import { resolveMobilePodLabel } from "../../src/lib/stream-store";
import { radius, space, typeScale, useThemeColors } from "../../src/lib/theme";

const MAX_INPUT_HEIGHT = typeScale.row.lineHeight * 6 + 16;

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
  const [error, setError] = useState<unknown>();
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
    hapticSend();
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
      setError(failure);
      setSending(false);
    }
  }, [clearDraft, draft, files, online, pod, router, runOn, sending]);

  const runOnLabel = runOn
    ? `${resolveMobilePodLabel(runOn.podId, podNamesById, pods) ?? runOn.podId}${runOn.only ? "" : " (first)"}`
    : undefined;

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.canvas }} edges={["top", "left", "right"]}>
      <ScreenHeader
        title="New chat"
        back
        right={
          Object.keys(podNamesById).length > 1 || runOn ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Choose computer"
              onPress={() => setSheet("runOn")}
              style={({ pressed }) => [
                styles.computerChip,
                { backgroundColor: pressed ? c.press : c.surface },
              ]}
            >
              <Text variant="caption" weight="medium" tone="muted" numberOfLines={1}>
                {runOnLabel ?? "Auto"}
              </Text>
            </Pressable>
          ) : undefined
        }
      />

      <View style={styles.emptyCanvas}>
        <Text variant="body" tone="muted" align="center">
          {online ? "Write your first message to start a chat." : "Offline — reconnect to start a new chat."}
        </Text>
        {error ? (
          <View style={styles.errorWrap}>
            <ErrorLine error={error} onDismiss={() => setError(undefined)} />
          </View>
        ) : null}
      </View>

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
                  style={[styles.fileChip, { backgroundColor: c.surface }]}
                >
                  <Text variant="caption" numberOfLines={1} style={styles.fileName}>
                    {file.name}
                  </Text>
                  <Text variant="caption" tone="muted">×</Text>
                </Pressable>
              ))}
            </View>
          ) : null}

          <View style={[styles.composerSurface, { backgroundColor: c.surface }]}>
            {canUseFiles ? (
              <IconButton
                icon="plus"
                size="sm"
                iconSize={20}
                color={c.muted}
                accessibilityLabel="Attach file"
                onPress={() => setSheet("attach")}
              />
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
              placeholderTextColor={c.subtle}
              selectionColor={c.accent}
              accessibilityLabel="New chat message"
              editable={!sending}
              style={[
                styles.input,
                {
                  color: c.text,
                  fontSize: typeScale.row.fontSize,
                  lineHeight: typeScale.row.lineHeight,
                },
              ]}
            />

            <IconButton
              icon="arrow-up"
              size="sm"
              iconSize={18}
              tone={canSend ? "accent" : "ghost"}
              color={canSend ? c.accentInk : c.subtle}
              disabled={!canSend}
              loading={sending}
              accessibilityLabel="Send message"
              onPress={() => void handleSend()}
            />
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
        onError={(msg) => setError(msg)}
        onClose={() => setSheet(undefined)}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  computerChip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: radius.full,
    marginRight: space.sm,
  },
  emptyCanvas: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: space.xxl,
    gap: space.md,
  },
  errorWrap: {
    width: "100%",
    maxWidth: 420,
  },
  composerWrap: {
    paddingHorizontal: space.md,
    paddingTop: space.xs,
    gap: space.sm,
  },
  filesRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.xs,
    paddingHorizontal: space.xxs,
  },
  fileChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.sm,
    maxWidth: 200,
  },
  fileName: {
    flexShrink: 1,
  },
  composerSurface: {
    flexDirection: "row",
    alignItems: "flex-end",
    borderRadius: 24,
    paddingLeft: space.sm,
    paddingRight: space.xs,
    paddingVertical: space.xs,
    gap: space.xs,
  },
  input: {
    flex: 1,
    fontWeight: "400",
    maxHeight: MAX_INPUT_HEIGHT,
    paddingVertical: 6,
    paddingHorizontal: 6,
  },
});
