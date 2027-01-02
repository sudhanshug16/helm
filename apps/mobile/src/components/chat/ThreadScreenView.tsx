import { useCallback, useEffect, useMemo, useState } from "react";
import { StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import { chatPreview, type AgentRole, type RunOn, type ThreadId } from "@helm/protocol";
import { copyText } from "../../lib/clipboard";
import { pod, streamStore, useOnline, useRunPause, useThreadMeta, useThreadRun } from "../../lib/helm";
import { plainErrorText } from "../../lib/plain-error";
import { space, useThemeColors } from "../../lib/theme";
import {
  Button,
  EmptyState,
  ErrorLine,
  Field,
  IconButton,
  Menu,
  ScreenHeader,
  Sheet,
  StatusDot,
  Text,
  type MenuItem,
} from "../kit";
import { runStatusLabel } from "./format";
import { ThreadConversation } from "./ChatConversation";

export interface ThreadScreenViewProps {
  readonly threadId?: ThreadId;
  readonly autoFocus?: boolean;
  readonly onCreateThread?: (runOn?: RunOn | null) => Promise<ThreadId>;
}

/**
 * Shared screen wrapper for both an existing chat (`/thread/[id]`) and a brand-new chat (`/thread/new`).
 * Keeping one view and one `ThreadConversation` + `VoiceComposer` means the first message in a new
 * chat grows seamlessly above the exact same input box with zero screen jump.
 */
export function ThreadScreenView({ threadId, autoFocus = false, onCreateThread }: ThreadScreenViewProps) {
  const router = useRouter();
  const c = useThemeColors();
  const live = useOnline();
  const pauseFor = useRunPause();
  const thread = useThreadMeta(threadId);
  const { activeRun: run, doing } = useThreadRun(threadId);
  const [roles, setRoles] = useState<AgentRole[]>(() => pod.cached("agents.list", {})?.roles ?? []);
  const [menuOpen, setMenuOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameText, setRenameText] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const [menuError, setMenuError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  useEffect(() => {
    if (!live) return;
    let active = true;
    void pod.rpc("agents.list", {}).then((result) => {
      if (!active) return;
      setRoles((prev) =>
        prev.length === result.roles.length
          && prev.every((r, i) => r.id === result.roles[i]?.id && r.name === result.roles[i]?.name)
          ? prev
          : result.roles,
      );
    }).catch(() => undefined);
    return () => { active = false; };
  }, [live, threadId]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 2200);
    return () => clearTimeout(timer);
  }, [notice]);

  const role = roles.find((entry) => entry.id === thread?.roleId);
  const roleName = role?.name;
  const preview = thread ? chatPreview({ thread }) : undefined;
  const title = preview && preview.title !== "Untitled chat" ? preview.title : "New chat";
  const subtitle = [
    run ? runStatusLabel(run, { doing: doing?.text, pause: pauseFor(run)?.text }) : undefined,
    thread?.status === "archived" ? "Archived" : undefined,
  ].filter(Boolean).join(" · ");

  const toggleArchive = useCallback(async () => {
    if (!thread || !threadId || busy) return;
    const isArchived = thread.status === "archived";
    if (!isArchived && thread.kind === "role_main") return;
    setBusy(true);
    setMenuError(undefined);
    try {
      if (isArchived) {
        await streamStore.changeThreads([threadId], () => pod.rpc("threads.unarchive", { threadId }), { status: "active" });
      } else {
        await streamStore.changeThreads([threadId], () => pod.rpc("threads.archive", { threadId }), { status: "archived", unreadCount: 0 });
      }
      setMenuOpen(false);
    } catch (error) {
      setMenuError(plainErrorText(error));
    } finally {
      setBusy(false);
    }
  }, [busy, thread, threadId]);

  const markUnread = useCallback(async () => {
    if (!threadId || !live || busy) return;
    setBusy(true);
    setMenuError(undefined);
    try {
      await streamStore.changeThreads([threadId], () => pod.rpc("threads.markUnread", { threadId }), { unreadCount: 1 });
      setMenuOpen(false);
      if (router.canGoBack()) router.back();
      else router.replace("/chat");
    } catch (error) {
      setMenuError(plainErrorText(error));
    } finally {
      setBusy(false);
    }
  }, [busy, live, router, threadId]);

  const submitRename = useCallback(async () => {
    if (!threadId || renaming || !live) return;
    setRenaming(true);
    setRenameError(undefined);
    try {
      const nextTitle = renameText.trim();
      const { thread: updated } = await pod.rpc("threads.rename", { threadId, title: nextTitle });
      await streamStore.changeThreads([updated.id], async () => undefined, { title: updated.title });
      setRenameOpen(false);
    } catch (failure) {
      setRenameError(failure);
    } finally {
      setRenaming(false);
    }
  }, [live, renameText, renaming, threadId]);

  const menuItems = useMemo<MenuItem[]>(() => {
    if (!threadId) return [];
    const isArchived = thread?.status === "archived";
    const items: MenuItem[] = [
      {
        key: "rename",
        label: "Rename",
        icon: "edit",
        disabled: !live || !thread,
        onPress: () => {
          setRenameText(thread?.title ?? "");
          setRenameError(undefined);
          setRenameOpen(true);
        },
      },
    ];
    if (!isArchived) {
      items.push({
        key: "unread",
        label: "Mark unread",
        icon: "inbox",
        disabled: !live || busy,
        onPress: () => void markUnread(),
      });
    }
    items.push({
      key: "archive",
      label: isArchived ? "Unarchive" : "Archive",
      subtitle: !isArchived && thread?.kind === "role_main" ? "Main chat stays active" : undefined,
      icon: isArchived ? "archive-restore" : "archive",
      disabled: !thread || !live || busy || (!isArchived && thread.kind === "role_main"),
      onPress: () => void toggleArchive(),
    });
    items.push({
      key: "copy_link",
      label: "Copy link",
      icon: "link",
      onPress: () => {
        void copyText(`helm://thread/${threadId}`).then((ok) => {
          if (ok) setNotice("Link copied");
        });
      },
    });
    if (thread?.taskId) {
      const taskId = thread.taskId;
      items.push({
        key: "task",
        label: "Open task",
        icon: "board",
        onPress: () => router.push(`/task/${taskId}`),
      });
    }
    return items;
  }, [busy, live, markUnread, router, thread, threadId, toggleArchive]);

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.canvas }} edges={["top", "left", "right"]}>
      <ScreenHeader
        title={title}
        subtitle={subtitle || undefined}
        back
        right={
          threadId ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              {run ? <StatusDot tone={run.status === "waiting_input" ? "warn" : "accent"} /> : null}
              <IconButton
                icon="more"
                accessibilityLabel="Chat actions"
                onPress={() => setMenuOpen(true)}
              />
            </View>
          ) : undefined
        }
      />
      {menuError ? (
        <View style={{ paddingHorizontal: space.gutter, paddingBottom: 6 }}>
          <ErrorLine error={menuError} onDismiss={() => setMenuError(undefined)} />
        </View>
      ) : null}
      {notice ? (
        <View style={{ paddingHorizontal: space.gutter, paddingBottom: 6 }}>
          <Text variant="meta" tone="ok">{notice}</Text>
        </View>
      ) : null}
      <View style={{ flex: 1, width: "100%", maxWidth: 720, alignSelf: "center" }}>
        {threadId || onCreateThread ? (
          <ThreadConversation
            threadId={threadId}
            roleName={roleName}
            readOnly={thread?.status === "archived"}
            autoFocus={autoFocus}
            onCreateThread={onCreateThread}
          />
        ) : (
          <EmptyState title="Chat not found" />
        )}
      </View>
      {menuOpen ? (
        <Menu open={menuOpen} onClose={() => setMenuOpen(false)} title={title} items={menuItems} />
      ) : null}
      <Sheet
        open={renameOpen}
        onClose={() => setRenameOpen(false)}
        title="Rename chat"
        scrollable={false}
        footer={
          <View style={styles.sheetActions}>
            <Button label="Cancel" tone="ghost" onPress={() => setRenameOpen(false)} />
            <Button
              label="Save"
              tone="primary"
              loading={renaming}
              disabled={!live}
              onPress={() => void submitRename()}
            />
          </View>
        }
      >
        <View style={styles.sheetBody}>
          <Field
            value={renameText}
            onChangeText={setRenameText}
            placeholder="Chat title"
            autoFocus
            maxLength={200}
            returnKeyType="done"
            onSubmitEditing={() => void submitRename()}
          />
          {renameError ? <ErrorLine error={renameError} onDismiss={() => setRenameError(undefined)} /> : null}
        </View>
      </Sheet>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  sheetBody: {
    paddingHorizontal: space.gutter,
    paddingVertical: space.sm,
    gap: space.md,
  },
  sheetActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: space.sm,
  },
});
