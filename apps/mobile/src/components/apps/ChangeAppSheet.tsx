import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  deterministicId,
  pageAllComponentIds,
  type AppDoc, type ComponentId, type PageId, type StudioComponent, type ThreadId,
} from "@helm/protocol";
import { outbox, useHelm } from "../../lib/helm";
import { layout, radius, space, useThemeColors } from "../../lib/theme";
import { ThreadConversation } from "../chat";
import { Button, DelayedSpinner, ErrorLine, FilterStrip, Text } from "../kit";
import { loadChangeThreadId, saveChangeThreadId } from "./offline-cache";

function partLabel(cid: ComponentId, comp: StudioComponent): string {
  if (comp.type === "table") return comp.title || "List";
  if (comp.type === "detail") return "Details";
  if (comp.type === "filters") return "Filters";
  if (comp.type === "form") return comp.title || "Form";
  if (comp.type === "section") return comp.title || "Section";
  if (comp.type === "tabs") return comp.label || "Tabs";
  if (comp.type === "dialog") return comp.title || "Sheet";
  if (comp.type === "code") return comp.title || "Custom view";
  if (comp.type === "blocks") return comp.title || "Live page";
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
 * `ThreadConversation` / `AgentRuntime`.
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
  const c = useThemeColors();
  const { pod } = useHelm();
  const [threadId, setThreadId] = useState<ThreadId>();
  const [creating, setCreating] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [error, setError] = useState<unknown>();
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
  const pageParts = useMemo(
    () =>
      pageAllComponentIds(doc, pageId)
        .map((cid) => {
          const comp = doc.components[cid];
          return comp ? { cid, comp, label: partLabel(cid, comp) } : undefined;
        })
        .filter((item): item is NonNullable<typeof item> => Boolean(item)),
    [doc, pageId],
  );

  const focusedComp = focusedCid ? doc.components[focusedCid] : undefined;
  const suggestions = useMemo(() => suggestionsForPart(focusedComp), [focusedComp]);

  const ensureThread = useCallback(async () => {
    if (offline) return;
    setCreating(true);
    setError(undefined);
    const deterministicThreadId = deterministicId("thread", `app:${doc.id}:page:${pageId}`) as ThreadId;
    try {
      const saved = await loadChangeThreadId(doc.id, pageId);
      if (saved === deterministicThreadId) {
        setThreadId(deterministicThreadId);
        return;
      }
      const { thread } = await pod.rpc("threads.create", {
        id: deterministicThreadId,
        title: `${doc.name} · ${page?.name ?? "Home"}`,
        kind: "side_chat",
      });
      await saveChangeThreadId(doc.id, pageId, thread.id);
      setThreadId(thread.id);
    } catch (cause) {
      setError(cause);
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
        setError(cause);
      }
    },
    [doc.id, doc.name, focusedCid, focusedComp, offline, page?.name, threadId],
  );

  useEffect(() => {
    if (!visible || !threadId || !initialPrompt || offline) return;
    if (sentInitialPrompt.current === initialPrompt) return;
    sentInitialPrompt.current = initialPrompt;
    sendScopedMessage(initialPrompt);
  }, [initialPrompt, offline, sendScopedMessage, threadId, visible]);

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
      setError(cause);
    } finally {
      setUndoing(false);
    }
  }

  const partOptions = [
    { value: "__whole__", label: "Whole page" },
    ...pageParts.map((part) => ({ value: part.cid, label: part.label })),
  ];

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <SafeAreaView style={[styles.safe, { backgroundColor: c.canvas }]} edges={["top", "left", "right", "bottom"]}>
        <View style={[styles.header, { borderBottomColor: c.line }]}>
          <Text accessibilityRole="header" variant="title" weight="semibold" numberOfLines={1} style={styles.flex1}>
            Change {doc.name}
          </Text>
          <View style={styles.headerActions}>
            <Button size="sm" tone="secondary" label="Undo" loading={undoing} disabled={offline} onPress={() => void handleUndo()} />
            <Button size="sm" tone="primary" label="Done" onPress={onClose} />
          </View>
        </View>

        <KeyboardAvoidingView style={styles.safe} behavior={Platform.OS === "ios" ? "padding" : undefined}>
          <View style={[styles.strip, { borderBottomColor: c.line }]}>
            <Text variant="caption" weight="medium" tone="subtle" style={styles.stripLabel}>
              Point at a part on {page?.name ?? "this page"}
            </Text>
            <FilterStrip
              scrollable
              options={partOptions}
              value={focusedCid ?? "__whole__"}
              onChange={(next) => setFocusedCid(next === "__whole__" ? undefined : (next as ComponentId))}
            />

            {!offline && threadId ? (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.ideasRow}>
                {suggestions.map((idea) => (
                  <Pressable
                    key={idea}
                    accessibilityRole="button"
                    onPress={() => sendScopedMessage(idea)}
                    style={({ pressed }) => [
                      styles.ideaPill,
                      { backgroundColor: pressed ? c.press : c.surface, borderRadius: radius.sm },
                    ]}
                  >
                    <Text variant="caption" weight="medium">{idea}</Text>
                  </Pressable>
                ))}
              </ScrollView>
            ) : null}
          </View>

          {error ? (
            <View style={styles.pad}>
              <ErrorLine error={error} onRetry={!threadId && !offline ? () => void ensureThread() : undefined} />
            </View>
          ) : null}

          {offline ? (
            <View style={styles.pad}>
              <View style={[styles.warnBox, { backgroundColor: c.warnSoft, borderRadius: radius.sm }]}>
                <Text variant="meta" weight="medium" tone="warn">You&apos;re offline</Text>
                <Text variant="meta" tone="muted">
                  You can&apos;t change this app while your computer is away. Nothing is queued behind your back — try again once you&apos;re back online.
                </Text>
              </View>
            </View>
          ) : error && !threadId && !creating ? null : creating || !threadId ? (
            <View style={styles.center}>
              <DelayedSpinner label="Opening change chat…" />
            </View>
          ) : (
            <ThreadConversation threadId={threadId} roleName="Helm" readOnly={offline} />
          )}
        </KeyboardAvoidingView>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
  header: {
    minHeight: layout.headerHeight,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: space.gutter,
    paddingVertical: space.xs,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  strip: {
    paddingVertical: space.sm,
    gap: space.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  stripLabel: {
    paddingHorizontal: space.gutter,
  },
  ideasRow: {
    paddingHorizontal: space.gutter,
    gap: space.xs,
  },
  ideaPill: {
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  pad: {
    paddingHorizontal: space.gutter,
    paddingTop: space.md,
  },
  warnBox: {
    padding: space.md,
    gap: space.xxs,
  },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  flex1: {
    flex: 1,
  },
});
