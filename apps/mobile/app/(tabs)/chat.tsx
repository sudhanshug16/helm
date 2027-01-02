import { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, TextInput, View } from "react-native";
import { useFocusEffect, useRouter } from "expo-router";
import {
  chatPreview, isListedChat, searchSnippet, waitingChatIds,
  type AgentRole, type Thread, type ThreadSearchHit,
} from "@helm/protocol";
import {
  Badge, Banner, Button, ConnectPodCard, EmptyState, Feedback, Field, ListRow, ModalSheet, OfflineBanner, Screen, SectionHeader,
  SegmentedControl, StatusDot, VoiceWaveform, useUi,
} from "../../src/components/ui";
import { CloseIcon, MicIcon, MoreIcon, PlusIcon, SearchIcon } from "../../src/components/Icons";
import { formatElapsed, runStatusLabel } from "../../src/components/chat";
import {
  errorText, useActiveRuns, useDictation, useHelm, useLastRuns, useOutbox, usePendingSecrets, usePolled, useRunPause, useThreadList,
} from "../../src/lib/helm";
import { useThemeColors } from "../../src/lib/theme";

type Filter = "active" | "unread" | "archived";
const FILTERS = [
  { value: "active", label: "Active" },
  { value: "unread", label: "Unread" },
  { value: "archived", label: "Archived" },
] as const;

export function timeAgo(iso: string | undefined): string {
  if (!iso) return "";
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "";
  const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (seconds < 60) return "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d`;
  return new Date(then).toLocaleDateString();
}

function RoleAvatar({ name }: { name?: string }) {
  const c = useThemeColors();
  return (
    <View style={{ width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center", backgroundColor: c.violetSoft, borderWidth: 1, borderColor: c.violet + "44" }}>
      <Text style={{ color: c.violet, fontSize: 15, fontWeight: "800" }}>{(name?.trim()[0] ?? "H").toUpperCase()}</Text>
    </View>
  );
}

export default function Chat() {
  const router = useRouter();
  const c = useThemeColors();
  const s = useUi();
  const { pod, pods, connection, refresh, streamStore } = useHelm("agent");
  const pauseFor = useRunPause();
  const activeRuns = useActiveRuns();
  const lastRuns = useLastRuns();
  const pendingSecrets = usePendingSecrets();
  const outbox = useOutbox();
  const live = connection.state === "online";
  const activeComputerName = pods.find((saved) => saved.url === connection.url)?.name || "Your computer";
  const [retryingConnection, setRetryingConnection] = useState(false);
  const [filter, setFilter] = useState<Filter>("active");
  const status = filter === "archived" ? "archived" : "active";
  const { items: threads, error: threadsError } = useThreadList(status);
  const [roles, setRoles] = useState<AgentRole[]>(() => pod.cached("agents.list", {})?.roles ?? []);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string>();

  // Search
  const [search, setSearch] = useState("");
  const [hits, setHits] = useState<ThreadSearchHit[]>();
  const [searching, setSearching] = useState(false);

  // Sheets
  const [actionThread, setActionThread] = useState<Thread>();
  const [actionBusy, setActionBusy] = useState(false);
  const [newChat, setNewChat] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string>();
  const [talkOpen, setTalkOpen] = useState(false);
  const dictation = useDictation();
  const { controller } = dictation;

  const loadRoles = useCallback(async () => {
    if (!live) return;
    const { revision } = pod.getSnapshot();
    const agents = await pod.rpc("agents.list", {}).catch(() => undefined);
    if (agents && pod.getSnapshot().revision === revision) setRoles(agents.roles);
  }, [live, pod]);

  useFocusEffect(useCallback(() => { void loadRoles(); }, [loadRoles, refresh, connection.revision, connection.streaming]));
  useEffect(() => status === "archived" ? streamStore.watchArchived() : undefined, [status, streamStore]);
  useEffect(() => {
    if (live && !pod.getSnapshot().streaming) void streamStore.refreshThreads(status);
  }, [live, pod, refresh, status, streamStore]);
  useEffect(() => setError(threadsError?.message), [threadsError]);

  // Debounced full-text search.
  useEffect(() => {
    const text = search.trim();
    if (!text) {
      setHits(undefined);
      setSearching(false);
      return;
    }
    if (!live) return;
    let active = true;
    setSearching(true);
    const timer = setTimeout(() => {
      void pod.rpc("threads.search", { query: text.slice(0, 200), limit: 20 }).then((result) => {
        if (active) setHits(result.items);
      }).catch((failure) => {
        if (active) setError(errorText(failure));
      }).finally(() => {
        if (active) setSearching(false);
      });
    }, 250);
    return () => { active = false; clearTimeout(timer); };
  }, [live, pod, search]);

  const allRuns = useMemo(() => {
    const byId = new Map<string, (typeof activeRuns)[string]>();
    for (const run of Object.values(lastRuns)) byId.set(run.id, run);
    for (const run of Object.values(activeRuns)) byId.set(run.id, run);
    return [...byId.values()];
  }, [activeRuns, lastRuns]);

  const waitingIds = useMemo(
    () => waitingChatIds({ threads: threads ?? [], runs: allRuns, secretRequests: pendingSecrets }),
    [allRuns, pendingSecrets, threads],
  );

  // Filter out child handoffs and hidden internal threads (`isListedChat` for active/unread, `!handoff` for archived).
  const listed = useMemo(
    () => (threads ?? []).filter((thread) =>
      status === "archived"
        ? !thread.handoff && thread.kind !== "system_internal"
        : isListedChat(thread),
    ),
    [status, threads],
  );

  const visible = useMemo(
    () => listed.filter((thread) => filter !== "unread" || thread.unreadCount > 0),
    [filter, listed],
  );

  const needsYou = useMemo(
    () => filter === "active" ? visible.filter((thread) => waitingIds.has(thread.id)) : [],
    [filter, visible, waitingIds],
  );
  const regular = useMemo(
    () => filter === "active" && needsYou.length ? visible.filter((thread) => !waitingIds.has(thread.id)) : visible,
    [filter, needsYou.length, visible, waitingIds],
  );

  usePolled(() => (hits ?? visible).map((item) => timeAgo(item.updatedAt)).join());
  const roleById = useMemo(() => new Map(roles.map((role) => [role.id, role])), [roles]);
  const unreadIds = listed.filter((thread) => thread.unreadCount > 0).map((thread) => thread.id);

  async function onRefresh() {
    setRefreshing(true);
    try { await Promise.all([streamStore.refreshThreads(status), loadRoles()]); } finally { setRefreshing(false); }
  }

  async function retryConnection() {
    if (retryingConnection) return;
    setRetryingConnection(true);
    try {
      await pod.refreshHealth();
      if (pod.getSnapshot().state === "online") {
        await Promise.all([streamStore.refreshThreads(status), loadRoles()]);
      }
    } finally {
      setRetryingConnection(false);
    }
  }

  async function threadAction(thread: Thread, action: "read" | "archive" | "unarchive") {
    if (actionBusy || !live) return;
    setActionBusy(true);
    try {
      const threadId = thread.id;
      if (action === "read") {
        await streamStore.changeThreads([threadId], () => pod.rpc("threads.markRead", { threadId }), { unreadCount: 0 });
      } else if (action === "archive") {
        await streamStore.changeThreads([threadId], () => pod.rpc("threads.archive", { threadId }), { status: "archived", unreadCount: 0 });
      } else {
        await streamStore.changeThreads([threadId], () => pod.rpc("threads.unarchive", { threadId }), { status: "active" });
      }
      setActionThread(undefined);
    } catch (failure) {
      setError(errorText(failure));
      setActionThread(undefined);
    } finally {
      setActionBusy(false);
    }
  }

  async function markAllRead() {
    if (!unreadIds.length || !live) return;
    try {
      await streamStore.changeThreads(unreadIds, () => pod.rpc("threads.bulk", { threadIds: unreadIds, action: "mark_read" }), { unreadCount: 0 });
    } catch (failure) {
      setError(errorText(failure));
    }
  }

  function openNewChat() {
    setNewTitle("");
    setCreateError(undefined);
    setNewChat(true);
  }

  async function createChat() {
    if (!roles.length || creating) return;
    setCreating(true);
    setCreateError(undefined);
    try {
      const { thread } = await pod.rpc("threads.create", { title: newTitle.trim(), kind: "side_chat" });
      setNewChat(false);
      router.push(`/thread/${thread.id}`);
    } catch (failure) {
      setCreateError(errorText(failure));
    } finally {
      setCreating(false);
    }
  }

  async function startTalk() {
    if (controller.busy || !live) return;
    controller.clearError();
    setTalkOpen(true);
    await controller.startRecording("agent");
  }
  async function finishTalk(retry = false) {
    const result = retry ? await controller.retryLast() : await controller.stopAndProcess();
    if (!result.ok) return;
    setTalkOpen(false);
    if (result.threadId) router.push(`/thread/${result.threadId}`);
  }
  function closeTalk() {
    if (dictation.phase === "recording") void controller.cancelRecording();
    if (dictation.phase === "error") controller.clearError();
    setTalkOpen(false);
  }

  if (connection.state === "unpaired") {
    return <Screen title="Chat" subtitle="Talk to your agents"><ConnectPodCard /></Screen>;
  }

  const renderThreadRow = (thread: Thread) => {
    const role = roleById.get(thread.roleId);
    const activeRun = activeRuns[thread.id];
    const preview = chatPreview({ thread, runs: allRuns, secretRequests: pendingSecrets });
    const title = preview.title === "Untitled chat" && role?.name ? `${role.name} · New chat` : preview.title;
    const unsent = outbox.find((entry) => entry.threadId === thread.id);
    const pause = activeRun ? pauseFor(activeRun) : undefined;
    const waiting = preview.status === "waiting" || waitingIds.has(thread.id);
    const statusText = unsent
      ? (unsent.state === "failed" ? "Message not sent" : "Waiting to send")
      : waiting
        ? (preview.statusLabel || "Needs input")
        : activeRun
          ? runStatusLabel(activeRun, { pause: pause?.text })
          : preview.status === "failed" || preview.status === "missed"
            ? preview.statusLabel
            : undefined;

    const subtitle = [
      role?.name,
      thread.kind === "task_thread" ? "Task" : thread.kind === "role_main" ? "Main" : undefined,
      // When the amber "Needs input" pill is already shown on the right, don't repeat it in the subtitle.
      waiting && !unsent ? undefined : statusText,
      !statusText ? preview.line : undefined,
      timeAgo(thread.updatedAt),
    ].filter(Boolean).join(" · ");

    return (
      <ListRow
        key={thread.id}
        title={title}
        subtitle={subtitle}
        left={<RoleAvatar name={role?.name} />}
        onPress={() => router.push(`/thread/${thread.id}`)}
        onLongPress={() => setActionThread(thread)}
        right={
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            {waiting ? (
              <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999, backgroundColor: c.goldDark, borderWidth: 1, borderColor: c.gold + "66" }}>
                <Text style={{ color: c.gold, fontSize: 11, fontWeight: "700" }}>{preview.statusLabel || "Needs you"}</Text>
              </View>
            ) : activeRun ? (
              <StatusDot tone={activeRun.status === "waiting_input" || pause ? "gold" : "green"} pulse={!pause || pause.checking} />
            ) : preview.status === "failed" ? (
              <StatusDot tone="red" />
            ) : preview.status === "missed" ? (
              <StatusDot tone="gold" />
            ) : null}
            <Badge count={thread.unreadCount} tone="accent" />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Actions for ${title}`}
              onPress={() => setActionThread(thread)}
              style={({ pressed }) => ({
                minWidth: 44, minHeight: 44, marginRight: -10, alignItems: "center", justifyContent: "center",
                opacity: pressed ? 0.6 : 1,
              })}
            >
              <MoreIcon size={18} color={c.muted} />
            </Pressable>
          </View>
        }
      />
    );
  };

  const header = (
    <View style={s.row}>
      <Button
        icon={<MicIcon size={15} color={c.violet} />}
        label="Talk"
        size="sm"
        tone="violet"
        disabled={!live || controller.busy}
        accessibilityLabel="Talk to agent"
        onPress={() => void startTalk()}
      />
      <Button
        icon={<PlusIcon size={16} color={c.primaryInk} />}
        size="sm"
        tone="primary"
        disabled={!live || roles.length === 0}
        accessibilityLabel="New chat"
        onPress={openNewChat}
        style={{ minWidth: 44, paddingHorizontal: 10 }}
      />
    </View>
  );

  const queryTokens = search.trim().split(/\s+/).filter(Boolean);
  const liveRuns = Object.values(activeRuns);
  const workingCount = liveRuns.filter((run) => run.status !== "waiting_input" && !pauseFor(run)).length;
  const waitingOfflineCount = liveRuns.filter((run) => Boolean(pauseFor(run))).length;
  const liveSubtitle = workingCount > 0
    ? `${workingCount} agent${workingCount === 1 ? "" : "s"} working`
    : waitingOfflineCount > 0
      ? `${waitingOfflineCount} waiting for an offline computer`
      : "Talk to your agents";

  return (
    <Screen
      title="Chat"
      subtitle={live ? liveSubtitle : "Offline — showing cached chats"}
      rightAction={header}
      refreshing={refreshing}
      onRefresh={live ? () => void onRefresh() : undefined}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: c.panel, borderWidth: 1, borderColor: c.line, borderRadius: 12, paddingHorizontal: 12 }}>
        <SearchIcon size={16} color={c.muted} />
        <TextInput
          value={search} onChangeText={setSearch} placeholder="Search chats and messages" placeholderTextColor={c.muted}
          accessibilityLabel="Search chats" autoCorrect={false} returnKeyType="search" editable={live}
          style={{ flex: 1, minHeight: 44, color: c.text, fontSize: 15 }}
        />
        {searching ? <ActivityIndicator size="small" color={c.muted} /> : search ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Clear search"
            onPress={() => setSearch("")}
            style={{ minWidth: 44, minHeight: 44, marginRight: -10, alignItems: "center", justifyContent: "center" }}
          >
            <CloseIcon size={14} color={c.muted} />
          </Pressable>
        ) : null}
      </View>

      {!live ? (
        <OfflineBanner
          computerName={activeComputerName}
          whatWorks={visible.length > 0
            ? "You can still read your saved chats below. New messages will send once your computer reconnects."
            : "Saved chats on this phone stay readable offline. Try reconnecting or switch to another computer."}
          onRetry={() => void retryConnection()}
          retrying={retryingConnection}
          showSwitchComputer
        />
      ) : null}

      {error && <Banner tone="red" title="Chat error" body={error} onDismiss={() => setError(undefined)} />}

      {hits !== undefined ? (
        <View style={{ gap: 8 }}>
          <SectionHeader title="Results" detail={`${hits.length}`} />
          {hits.length === 0 && !searching && <EmptyState title="No matches" body="Every word must match a chat title or message." />}
          {hits.map((hit) => {
            const cleanSnippet = hit.snippet ? searchSnippet(hit.snippet, queryTokens, 140) : "";
            return (
              <ListRow
                key={`${hit.threadId}-${hit.messageId ?? "title"}`}
                title={hit.title.trim() || "Untitled chat"}
                subtitle={[cleanSnippet, timeAgo(hit.updatedAt)].filter(Boolean).join(" · ")}
                left={<RoleAvatar name={hit.roleId ? roleById.get(hit.roleId)?.name : undefined} />}
                onPress={() => router.push(`/thread/${hit.threadId}`)}
              />
            );
          })}
        </View>
      ) : (
        <View style={{ gap: 8 }}>
          <SegmentedControl
            options={FILTERS.map((option) => option.value === "unread" && unreadIds.length ? { ...option, label: `Unread ${unreadIds.length}` } : option)}
            value={filter} onChange={setFilter}
          />
          {filter === "unread" && unreadIds.length > 0 && (
            <SectionHeader title="Unread" detail={`${unreadIds.length}`} action={{ label: "Mark all read", onPress: () => void markAllRead() }} />
          )}
          {threads === undefined && live && <EmptyState title="Loading chats…" />}
          {!live && visible.length === 0 && (
            <EmptyState
              title="No saved chats on this phone"
              body={filter === "active"
                ? "Chats you open while connected are saved here so you can read them offline."
                : `No saved ${filter} chats on this phone yet.`}
            />
          )}
          {live && threads !== undefined && visible.length === 0 && (
            <EmptyState
              title={filter === "unread" ? "You're all caught up" : filter === "archived" ? "No archived chats" : "No chats yet"}
              body={filter === "active" ? "Start a new chat or tap Talk to speak to your agent." : undefined}
              action={filter === "active" && live && roles.length ? <Button label="New chat" tone="primary" size="sm" onPress={openNewChat} /> : undefined}
            />
          )}
          {needsYou.length > 0 ? (
            <View style={{ gap: 8 }}>
              <SectionHeader title="Needs you" detail={`${needsYou.length}`} />
              {needsYou.map(renderThreadRow)}
            </View>
          ) : null}
          {needsYou.length > 0 && regular.length > 0 ? (
            <SectionHeader title="All chats" detail={`${regular.length}`} />
          ) : null}
          {regular.map(renderThreadRow)}
        </View>
      )}

      {/* Quick actions */}
      <ModalSheet visible={Boolean(actionThread)} onClose={() => setActionThread(undefined)} title={actionThread?.title.trim() || "Chat"}>
        {actionThread && (
          <View style={{ gap: 8 }}>
            <ListRow title="Open" onPress={() => { const id = actionThread.id; setActionThread(undefined); router.push(`/thread/${id}`); }} />
            {actionThread.unreadCount > 0 && <ListRow title="Mark read" disabled={actionBusy || !live} onPress={() => void threadAction(actionThread, "read")} />}
            {actionThread.status === "archived"
              ? <ListRow title="Unarchive" disabled={actionBusy || !live} onPress={() => void threadAction(actionThread, "unarchive")} />
              : <ListRow title="Archive" disabled={actionBusy || !live || actionThread.kind === "role_main"} subtitle={actionThread.kind === "role_main" ? "Main agent chats stay active" : undefined} onPress={() => void threadAction(actionThread, "archive")} />}
            {actionThread.taskId ? <ListRow title="Open task" onPress={() => { const id = actionThread.taskId; setActionThread(undefined); router.push(`/task/${id}`); }} /> : null}
          </View>
        )}
      </ModalSheet>

      {/* New chat */}
      <ModalSheet
        visible={newChat} onClose={() => setNewChat(false)} title="New chat"
        footer={<Button label="Start chat" tone="primary" loading={creating} disabled={!roles.length} onPress={() => void createChat()} />}
      >
        <Field label="Title (optional)" placeholder="Helm will name it from your first message" value={newTitle} onChangeText={setNewTitle} maxLength={120} />
        <Feedback text={createError} error />
      </ModalSheet>

      {/* Talk to agent */}
      <ModalSheet visible={talkOpen} onClose={closeTalk} title="Talk to agent">
        {dictation.phase === "recording" ? (
          <View style={{ gap: 14 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <StatusDot color={c.red} pulse />
              <Text style={{ color: c.text, fontSize: 15, fontVariant: ["tabular-nums"], minWidth: 44 }}>{formatElapsed(dictation.durationMs)}</Text>
              <VoiceWaveform level={dictation.level} color={c.violet} height={36} />
            </View>
            <Text style={s.muted}>Speak your request — it goes straight to your agent and opens the chat.</Text>
            <View style={s.actions}>
              <Button label="Send to agent" tone="violet" onPress={() => void finishTalk()} />
              <Button label="Cancel" tone="ghost" onPress={closeTalk} />
            </View>
          </View>
        ) : dictation.phase === "transcribing" || dictation.phase === "sending" ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 12 }}>
            <ActivityIndicator color={c.violet} />
            <Text style={[s.body, { flex: 1 }]}>{dictation.phase === "sending" ? "Sending to agent…" : "Transcribing…"}</Text>
            {dictation.phase === "transcribing" && <Button label="Cancel" size="sm" tone="ghost" onPress={() => { void controller.cancelRecording(); setTalkOpen(false); }} />}
          </View>
        ) : dictation.phase === "error" ? (
          <Banner
            tone="red" title="Voice request failed" body={dictation.lastError}
            action={
              <View style={s.actions}>
                {dictation.retryable && <Button label="Retry" size="sm" tone="danger" onPress={() => void finishTalk(true)} />}
                <Button label="Record again" size="sm" onPress={() => void startTalk()} />
              </View>
            }
          />
        ) : (
          <View style={{ gap: 12 }}>
            <Text style={s.muted}>Starting microphone…</Text>
            <Button label="Start recording" tone="violet" onPress={() => void startTalk()} />
          </View>
        )}
      </ModalSheet>
    </Screen>
  );
}
