import { useEffect, useState } from "react";
import { KeyboardAvoidingView, Pressable, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useLocalSearchParams, useRouter } from "expo-router";
import type { AgentRole, Thread, ThreadId } from "@helm/protocol";
import { runStatusLabel } from "../../src/components/ThreadPrimitives";
import { ThreadConversation } from "../../src/components/ThreadConversation";
import { BackHeader, EmptyState, ListRow, ModalSheet, StatusDot } from "../../src/components/ui";
import { VOICE_ROUTE, errorText, useHelm, useThreadLive } from "../../src/lib/helm";
import { useThemeColors } from "../../src/lib/theme";

/* ------------------------------------------------------------------------ */
/* Screen                                                                   */
/* ------------------------------------------------------------------------ */

async function findThread(pod: ReturnType<typeof useHelm>["pod"], threadId: ThreadId): Promise<Thread | undefined> {
  for (const status of ["active", "archived"] as const) {
    const { items } = await pod.rpc("threads.list", { status, limit: 500 });
    const match = items.find((thread) => thread.id === threadId);
    if (match) return match;
  }
  return undefined;
}

export default function ThreadScreen() {
  const params = useLocalSearchParams<{ id: string }>();
  const threadId = String(params.id ?? "") as ThreadId;
  const router = useRouter();
  const c = useThemeColors();
  const { pod, connection } = useHelm();
  const live = connection.state === "online";
  const threadLive = useThreadLive(threadId);
  const [thread, setThread] = useState<Thread>();
  const [roles, setRoles] = useState<AgentRole[]>(() => pod.cached("agents.list", {})?.roles ?? []);
  const [menu, setMenu] = useState(false);
  const [busy, setBusy] = useState(false);
  const [menuError, setMenuError] = useState<string>();

  useEffect(() => {
    if (!live || !threadId) return;
    let active = true;
    void findThread(pod, threadId).then((found) => { if (active && found) setThread(found); }).catch(() => undefined);
    void pod.rpc("agents.list", {}).then((result) => { if (active) setRoles(result.roles); }).catch(() => undefined);
    return () => { active = false; };
  }, [connection.revision, live, pod, threadId]);

  useEffect(() => pod.onEvent((event) => {
    if ((event.type === "thread.updated" || event.type === "thread.created") && event.thread.id === threadId) setThread(event.thread);
  }), [pod, threadId]);

  const role = roles.find((entry) => entry.id === thread?.roleId);
  const roleName = role?.name;
  const title = thread?.title?.trim() || (roleName ? `${roleName} · New chat` : "Chat");
  const run = threadLive.activeRun;
  const subtitle = [roleName, run ? runStatusLabel(run, threadLive.activeToolName) : undefined, thread?.status === "archived" ? "Archived" : undefined]
    .filter(Boolean).join(" · ");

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
      setMenu(false);
    } catch (error) {
      setMenuError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.bg }} edges={["top", "left", "right", "bottom"]}>
      <BackHeader
        title={title}
        subtitle={subtitle || undefined}
        right={
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {run ? <StatusDot tone={run.status === "waiting_decision" || run.status === "waiting_input" ? "gold" : "green"} pulse /> : null}
            <Pressable
              accessibilityRole="button" accessibilityLabel="Thread actions" hitSlop={8} onPress={() => setMenu(true)}
              style={({ pressed }) => ({ minWidth: 40, minHeight: 40, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.6 : 1 })}
            >
              <Text style={{ color: c.text, fontSize: 20, fontWeight: "800", letterSpacing: 1 }}>···</Text>
            </Pressable>
          </View>
        }
      />
      <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
        <View style={{ flex: 1, width: "100%", maxWidth: 720, alignSelf: "center" }}>
          {threadId ? (
            <ThreadConversation threadId={threadId} roleName={roleName} readOnly={thread?.status === "archived"} />
          ) : (
            <EmptyState title="Chat not found" />
          )}
        </View>
      </KeyboardAvoidingView>
      <ModalSheet visible={menu} onClose={() => setMenu(false)} title="Chat actions">
        {thread?.taskId ? (
          <ListRow title="Open task" subtitle="Task detail and timeline" onPress={() => { setMenu(false); router.push(`/task/${thread.taskId}`); }} />
        ) : null}
        <ListRow
          title={thread?.status === "archived" ? "Unarchive" : "Archive"}
          subtitle={thread?.status === "archived" ? "Restore this chat to your active list" : "Hide from the active list"}
          disabled={!thread || !live || busy}
          onPress={() => void toggleArchive()}
        />
        <ListRow title="Mark read" disabled={!live} onPress={() => { void pod.rpc("threads.markRead", { threadId }).catch(() => undefined); setMenu(false); }} />
        <ListRow title="Voice settings" subtitle="Dictation, voice bubble and keyboard" onPress={() => { setMenu(false); router.push(VOICE_ROUTE); }} />
        {menuError ? <Text style={{ color: c.red, fontSize: 13 }}>{menuError}</Text> : null}
      </ModalSheet>
    </SafeAreaView>
  );
}
