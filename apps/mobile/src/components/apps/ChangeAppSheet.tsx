import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  ActivityIndicator, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  deterministicId,
  pageAllComponentIds,
  type AppDoc, type ComponentId, type PageId, type StudioComponent, type ThreadId,
} from "@helm/protocol";
import { errorText, outbox, useHelm } from "../../lib/helm";
import { useThemeColors } from "../../lib/theme";
import { ThreadConversation } from "../chat";
import { Banner, Button, Chip, Feedback, useUi } from "../ui";

const CHANGE_THREAD_PREFIX = "helm.apps.changeThread.v1.";

function partLabel(cid: ComponentId, comp: StudioComponent): string {
  if (comp.type === "table") return comp.title || "List";
  if (comp.type === "detail") return "Details";
  if (comp.type === "filters") return "Filters";
  if (comp.type === "form") return comp.title || "Form";
  if (comp.type === "section") return comp.title || "Section";
  if (comp.type === "tabs") return comp.label || "Tabs";
  if (comp.type === "dialog") return comp.title || "Sheet";
  if (comp.type === "code") return comp.title || "Custom view";
  if (comp.type === "recordHistory") return comp.label || "History";
  if (comp.type === "recordComments") return comp.label || "Comments";
  if (comp.type === "media") return comp.label || "Media";
  if (comp.type === "widget") return comp.label || comp.kind;
  return cid;
}

function suggestionsForPart(comp: StudioComponent | undefined): string[] {
  if (!comp) {
    return [
      "Add a search and filter bar at the top",
      "Show key totals at the top of this page",
      "Add a button for the most common action",
    ];
  }
  switch (comp.type) {
    case "table":
      return [
        "Add a priority filter to this list",
        "Show the customer phone number on each card",
        "Add a row button to message the driver",
      ];
    case "detail":
      return [
        "Add a button at the bottom to update the status",
        "Show the record's history and comments",
        "Highlight the promised delivery time",
      ];
    case "form":
      return [
        "Add a photo field so drivers can attach a picture",
        "Make the notes field optional",
        "Add clear help text under each field",
      ];
    default:
      return [
        "Make this clearer on a phone screen",
        "Move this higher on the page",
        "Show a helpful empty message when there's no data",
      ];
  }
}

/**
 * Full-height sheet for changing an app in plain words, backed by Helm's canonical
 * `ThreadConversation` / `AgentRuntime` (no bespoke LLM runner).
 *
 * Lets the person point at any part of the current page, tap quick suggestions,
 * talk to Helm to change the app, undo the last change, and tap Done.
 */
export function ChangeAppSheet({
  visible,
  doc,
  pageId,
  offline,
  initialFocus,
  initialPrompt,
  onAppChanged,
  onUndo,
  onClose,
}: {
  visible: boolean;
  doc: AppDoc;
  pageId: PageId;
  offline: boolean;
  initialFocus?: { componentId?: ComponentId; label?: string };
  initialPrompt?: string;
  onAppChanged: () => void;
  onUndo: () => Promise<void>;
  onClose: () => void;
}) {
  const s = useUi();
  const c = useThemeColors();
  const { pod } = useHelm();
  const [threadId, setThreadId] = useState<ThreadId>();
  const [creating, setCreating] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [error, setError] = useState<string>();
  const [focusedCid, setFocusedCid] = useState<ComponentId | undefined>(initialFocus?.componentId);
  const sentInitialPrompt = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (visible) {
      setFocusedCid(initialFocus?.componentId);
      setError(undefined);
    } else {
      sentInitialPrompt.current = undefined;
    }
  }, [initialFocus?.componentId, visible]);

  const page = doc.pages[pageId];
  const pageParts = useMemo(() => {
    return pageAllComponentIds(doc, pageId)
      .map((cid) => {
        const comp = doc.components[cid];
        return comp ? { cid, comp, label: partLabel(cid, comp) } : undefined;
      })
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
  }, [doc, pageId]);

  const focusedComp = focusedCid ? doc.components[focusedCid] : undefined;
  const suggestions = useMemo(() => suggestionsForPart(focusedComp), [focusedComp]);

  const ensureThread = useCallback(async () => {
    if (offline) return;
    setCreating(true);
    setError(undefined);
    const deterministicThreadId = deterministicId("thread", `app:${doc.id}:page:${pageId}`) as ThreadId;
    const key = `${CHANGE_THREAD_PREFIX}${doc.id}.${pageId}`;
    try {
      const saved = await AsyncStorage.getItem(key);
      if (saved === deterministicThreadId) {
        setThreadId(deterministicThreadId);
        return;
      }
      const { thread } = await pod.rpc("threads.create", {
        id: deterministicThreadId,
        title: `${doc.name} · ${page?.name ?? "Home"}`,
        kind: "side_chat",
      });
      await AsyncStorage.setItem(key, thread.id);
      setThreadId(thread.id);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setCreating(false);
    }
  }, [doc.id, doc.name, offline, page?.name, pageId, pod]);

  useEffect(() => {
    if (visible && !threadId && !offline) {
      void ensureThread();
    }
  }, [ensureThread, offline, threadId, visible]);

  const sendScopedMessage = useCallback(
    (text: string) => {
      if (!threadId || offline) return;
      const where = focusedCid && focusedComp
        ? `on the "${page?.name ?? "current"}" page, specifically the "${partLabel(focusedCid, focusedComp)}" part (${focusedCid})`
        : `on the "${page?.name ?? "current"}" page`;
      const content = `In my app "${doc.name}" (${doc.id}), ${where}: ${text}`;
      try {
        outbox.send({ threadId, content });
      } catch (cause) {
        setError(errorText(cause));
      }
    },
    [doc.id, doc.name, focusedCid, focusedComp, offline, page?.name, threadId],
  );

  // Send an initial prompt automatically when launched from "Ask Helm to fix it" or "What should it do?".
  useEffect(() => {
    if (!visible || !threadId || !initialPrompt || offline) return;
    if (sentInitialPrompt.current === initialPrompt) return;
    sentInitialPrompt.current = initialPrompt;
    sendScopedMessage(initialPrompt);
  }, [initialPrompt, offline, sendScopedMessage, threadId, visible]);

  // Refresh the live app automatically when Helm finishes a run on this thread.
  useEffect(() => {
    if (!visible || !threadId) return;
    return pod.onEvent((event) => {
      if (event.type === "run.finished" && event.run.threadId === threadId && event.run.status === "completed") {
        onAppChanged();
      }
    });
  }, [onAppChanged, pod, threadId, visible]);

  async function handleUndo() {
    if (offline || undoing) return;
    setUndoing(true);
    setError(undefined);
    try {
      await onUndo();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setUndoing(false);
    }
  }

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <SafeAreaView style={s.safe} edges={["top", "left", "right", "bottom"]}>
        {/* Header: Change <App> + Undo + Done */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingHorizontal: 14,
            paddingVertical: 10,
            borderBottomWidth: StyleSheet.hairlineWidth,
            borderBottomColor: c.line,
            backgroundColor: c.bg,
          }}
        >
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text accessibilityRole="header" numberOfLines={1} style={{ color: c.text, fontSize: 17, fontWeight: "800" }}>
              Change {doc.name}
            </Text>
            <Text numberOfLines={1} style={s.muted}>
              Say what should be different — changes happen live
            </Text>
          </View>
          <View style={s.row}>
            <Button size="sm" label="Undo" loading={undoing} disabled={offline} onPress={() => void handleUndo()} />
            <Button size="sm" tone="primary" label="Done" onPress={onClose} />
          </View>
        </View>

        <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
          {/* Point-to-part strip */}
          <View style={{ paddingHorizontal: 14, paddingTop: 10, paddingBottom: 8, gap: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.line, backgroundColor: c.panel }}>
            <Text style={[s.muted, { fontSize: 12, fontWeight: "700" }]}>
              Point at a part on {page?.name ?? "this page"}
            </Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
              <Chip
                label="Whole page"
                selected={!focusedCid}
                tone="accent"
                onPress={() => setFocusedCid(undefined)}
              />
              {pageParts.map((part) => (
                <Chip
                  key={part.cid}
                  label={part.label}
                  selected={focusedCid === part.cid}
                  tone="accent"
                  onPress={() => setFocusedCid(focusedCid === part.cid ? undefined : part.cid)}
                />
              ))}
            </ScrollView>

            {/* Quick contextual ideas */}
            {!offline && threadId ? (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
                {suggestions.map((idea) => (
                  <Pressable
                    key={idea}
                    accessibilityRole="button"
                    onPress={() => sendScopedMessage(idea)}
                    style={({ pressed }) => ({
                      backgroundColor: pressed ? c.panelAlt : c.bg,
                      borderWidth: 1,
                      borderColor: c.line,
                      borderRadius: 12,
                      paddingHorizontal: 10,
                      paddingVertical: 7,
                    })}
                  >
                    <Text style={{ color: c.text, fontSize: 12, fontWeight: "600" }}>{idea}</Text>
                  </Pressable>
                ))}
              </ScrollView>
            ) : null}
          </View>

          {error ? (
            <View style={{ paddingHorizontal: 14, paddingTop: 10 }}>
              <Feedback text={error} error />
            </View>
          ) : null}

          {offline ? (
            <View style={{ padding: 16 }}>
              <Banner
                tone="gold"
                title="You're offline"
                body="You can't change this app while your computer is away. Nothing is queued behind your back — try again once you're back online."
              />
            </View>
          ) : error && !threadId && !creating ? (
            <View style={{ padding: 16 }}>
              <Banner
                tone="red"
                title="Couldn't open change chat"
                body={error}
                action={<Button size="sm" tone="primary" label="Try again" onPress={() => void ensureThread()} />}
              />
            </View>
          ) : creating || !threadId ? (
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 10 }}>
              <ActivityIndicator color={c.accent} />
              <Text style={s.muted}>Opening change chat…</Text>
            </View>
          ) : (
            <ThreadConversation
              threadId={threadId}
              roleName="Helm"
              readOnly={offline}
            />
          )}
        </KeyboardAvoidingView>
      </SafeAreaView>
    </Modal>
  );
}
