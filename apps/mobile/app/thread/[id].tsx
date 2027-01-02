import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useLocalSearchParams, useRouter } from "expo-router";
import { chatPreview, runningCallsText, type AgentRole, type AgentRun, type Thread, type ThreadId } from "@helm/protocol";
import { runStatusLabel, ThreadConversation } from "../../src/components/chat";
import { EmptyState, ErrorLine, IconButton, Menu, ScreenHeader, StatusDot, type MenuItem } from "../../src/components/kit";
import { VOICE_ROUTE, chats, streamStore, useHelm, useRunPause } from "../../src/lib/helm";
import { plainErrorText } from "../../src/lib/plain-error";
import { useThemeColors } from "../../src/lib/theme";
import { watchThread } from "../../src/lib/thread-watch";

/** Reads only the active run and current tool status for this thread — never re-renders on streamed text deltas. */
function useThreadHeaderRun(threadId: ThreadId): { run?: AgentRun; doingText?: string } {
  const read = useMemo(() => {
    let lastRun: AgentRun | undefined;
    let lastDoing: string | undefined;
    let cached: { run?: AgentRun; doingText?: string } = {};
    return () => {
      const snap = streamStore.getSnapshot();
      const run = snap.activeRunsByThread[threadId];
      const live = snap.streamingByThread[threadId];
      const doingText = live ? runningCallsText(live.toolCalls)?.text : undefined;
      if (run === lastRun && doingText === lastDoing) return cached;
      lastRun = run;
      lastDoing = doingText;
      cached = { run, doingText };
      return cached;
    };
  }, [threadId]);
  return useSyncExternalStore(streamStore.subscribe, read, read);
}

export default function ThreadScreen() {
  const params = useLocalSearchParams<{ id: string }>();
  const threadId = String(params.id ?? "") as ThreadId;
  const router = useRouter();
  const c = useThemeColors();
  const { pod, connection } = useHelm();
  const pauseFor = useRunPause();
  const live = connection.state === "online";
  const { run, doingText } = useThreadHeaderRun(threadId);
  const [thread, setThread] = useState<Thread | undefined>(() => chats.thread(threadId));
  const [roles, setRoles] = useState<AgentRole[]>(() => pod.cached("agents.list", {})?.roles ?? []);
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [menuError, setMenuError] = useState<string>();

  useEffect(() => {
    if (!live || !threadId) return;
    setThread((shown) => (shown?.id === threadId ? shown : chats.thread(threadId)));
    const stopWatching = watchThread(pod, threadId, setThread);
    let active = true;
    void pod.rpc("agents.list", {}).then((result) => { if (active) setRoles(result.roles); }).catch(() => undefined);
    return () => { active = false; stopWatching(); };
  }, [connection.revision, live, pod, threadId]);

  const role = roles.find((entry) => entry.id === thread?.roleId);
  const roleName = role?.name;
  const preview = thread ? chatPreview({ thread }) : undefined;
  const title = preview && preview.title !== "Untitled chat"
    ? preview.title
    : (roleName ? `${roleName} · New chat` : "Chat");
  const subtitle = [
    run ? runStatusLabel(run, { doing: doingText, pause: pauseFor(run)?.text }) : undefined,
    thread?.status === "archived" ? "Archived" : undefined,
  ].filter(Boolean).join(" · ");

  async function toggleArchive() {
    if (!thread || busy) return;
    setBusy(true);
    setMenuError(undefined);
    try {
      if (thread.status === "archived") {
        const { thread: restored } = await pod.rpc("threads.unarchive", { threadId });
        setThread(restored);
      } else {
        await pod.rpc("threads.archive", { threadId });
        setThread({ ...thread, status: "archived", unreadCount: 0 });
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
  }, [busy, live, pod, router, thread, threadId]);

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
      <Menu open={menuOpen} onClose={() => setMenuOpen(false)} title="Chat actions" items={menuItems} />
    </SafeAreaView>
  );
}
