import { useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useLocalSearchParams, useRouter } from "expo-router";
import { chatPreview, type AgentRole, type ThreadId } from "@helm/protocol";
import { runStatusLabel, ThreadConversation } from "../../src/components/chat";
import { EmptyState, ErrorLine, IconButton, Menu, ScreenHeader, StatusDot, type MenuItem } from "../../src/components/kit";
import { VOICE_ROUTE, pod, useOnline, useRunPause, useThreadMeta, useThreadRun } from "../../src/lib/helm";
import { plainErrorText } from "../../src/lib/plain-error";
import { useThemeColors } from "../../src/lib/theme";

export default function ThreadScreen() {
  const params = useLocalSearchParams<{ id: string }>();
  const threadId = String(params.id ?? "") as ThreadId;
  const router = useRouter();
  const c = useThemeColors();
  const live = useOnline();
  const pauseFor = useRunPause();
  const thread = useThreadMeta(threadId || undefined);
  const { activeRun: run, doing } = useThreadRun(threadId || undefined);
  const [roles, setRoles] = useState<AgentRole[]>(() => pod.cached("agents.list", {})?.roles ?? []);
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [menuError, setMenuError] = useState<string>();

  useEffect(() => {
    if (!live || !threadId) return;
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

  const role = roles.find((entry) => entry.id === thread?.roleId);
  const roleName = role?.name;
  const preview = thread ? chatPreview({ thread }) : undefined;
  const title = preview && preview.title !== "Untitled chat"
    ? preview.title
    : (roleName ? `${roleName} · New chat` : "Chat");
  const subtitle = [
    run ? runStatusLabel(run, { doing: doing?.text, pause: pauseFor(run)?.text }) : undefined,
    thread?.status === "archived" ? "Archived" : undefined,
  ].filter(Boolean).join(" · ");

  async function toggleArchive() {
    if (!thread || busy) return;
    setBusy(true);
    setMenuError(undefined);
    try {
      if (thread.status === "archived") {
        await pod.rpc("threads.unarchive", { threadId });
      } else {
        await pod.rpc("threads.archive", { threadId });
      }
      setMenuOpen(false);
    } catch (error) {
      setMenuError(plainErrorText(error));
    } finally {
      setBusy(false);
    }
  }

  const menuItems = useMemo<MenuItem[]>(() => {
    const items: MenuItem[] = [];
    if (thread?.taskId) {
      items.push({
        key: "task",
        label: "Open task",
        subtitle: "Task detail and timeline",
        icon: "board",
        onPress: () => router.push(`/task/${thread.taskId}`),
      });
    }
    items.push({
      key: "archive",
      label: thread?.status === "archived" ? "Unarchive" : "Archive",
      icon: thread?.status === "archived" ? "archive-restore" : "archive",
      disabled: !thread || !live || busy,
      onPress: () => void toggleArchive(),
    });
    items.push({
      key: "read",
      label: "Mark read",
      icon: "check",
      disabled: !live,
      onPress: () => { void pod.rpc("threads.markRead", { threadId }).catch(() => undefined); },
    });
    items.push({
      key: "voice",
      label: "Voice settings",
      icon: "voice",
      onPress: () => router.push(VOICE_ROUTE),
    });
    return items;
  }, [busy, live, router, thread, threadId]);

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.canvas }} edges={["top", "left", "right"]}>
      <ScreenHeader
        title={title}
        subtitle={subtitle || undefined}
        back
        right={
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            {run ? <StatusDot tone={run.status === "waiting_input" ? "warn" : "accent"} /> : null}
            <IconButton
              icon="more"
              accessibilityLabel="Chat actions"
              onPress={() => setMenuOpen(true)}
            />
          </View>
        }
      />
      {menuError ? (
        <View style={{ paddingHorizontal: 16, paddingBottom: 6 }}>
          <ErrorLine error={menuError} onDismiss={() => setMenuError(undefined)} />
        </View>
      ) : null}
      <View style={{ flex: 1, width: "100%", maxWidth: 720, alignSelf: "center" }}>
        {threadId ? (
          <ThreadConversation threadId={threadId} roleName={roleName} readOnly={thread?.status === "archived"} />
        ) : (
          <EmptyState title="Chat not found" />
        )}
      </View>
      {menuOpen ? (
        <Menu open={menuOpen} onClose={() => setMenuOpen(false)} title="Chat actions" items={menuItems} />
      ) : null}
    </SafeAreaView>
  );
}
