import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, TextInput, View } from "react-native";
import { useRouter } from "expo-router";
import type { AgentId, AgentRole, Thread, ThreadSearchHit } from "@helm/protocol";
import {
  Badge, Banner, Button, Chip, ConnectPodCard, EmptyState, Feedback, Field, ListRow, ModalSheet, Screen, SectionHeader,
  SegmentedControl, StatusDot, VoiceWaveform, useUi,
} from "../../src/components/ui";
import { formatElapsed, runStatusLabel } from "../../src/components/ThreadPrimitives";
import { errorText, useDictation, useHelm, useStreamSnapshot } from "../../src/lib/helm";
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
  const { pod, connection, refresh } = useHelm("thread agent");
  const stream = useStreamSnapshot();
  const live = connection.state === "online";
  const [filter, setFilter] = useState<Filter>("active");
  const status = filter === "archived" ? "archived" : "active";
  const query = useMemo(() => ({ status, limit: 100 } as const), [status]);
  const [threads, setThreads] = useState<{ status: string; revision: number; items: Thread[] }>();
  const [roles, setRoles] = useState<AgentRole[]>(() => pod.cached("agents.list", {})?.roles ?? []);
  const [defaultRoleId, setDefaultRoleId] = useState<AgentId | undefined>(() => pod.cached("agents.list", {})?.defaultRoleId);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string>();
  const generation = useRef(0);

  // Search
  const [search, setSearch] = useState("");
  const [hits, setHits] = useState<ThreadSearchHit[]>();
  const [searching, setSearching] = useState(false);

  // Sheets
  const [actionThread, setActionThread] = useState<Thread>();
  const [actionBusy, setActionBusy] = useState(false);
  const [newChat, setNewChat] = useState(false);
  const [newRoleId, setNewRoleId] = useState<AgentId>();
  const [newTitle, setNewTitle] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string>();
  const [talkOpen, setTalkOpen] = useState(false);
  const dictation = useDictation();
  const { controller } = dictation;

  const load = useCallback(async () => {
    if (!live) return;
    const request = ++generation.current;
    const [list, agents] = await Promise.allSettled([pod.rpc("threads.list", query), pod.rpc("agents.list", {})]);
    if (request !== generation.current) return;
    if (list.status === "fulfilled") {
      setThreads({ status: query.status, revision: connection.revision, items: list.value.items });
      setError(undefined);
    } else setError(errorText(list.reason));
    if (agents.status === "fulfilled") {
      setRoles(agents.value.roles);
      setDefaultRoleId(agents.value.defaultRoleId);
    }
  }, [connection.revision, live, pod, query]);

  useEffect(() => { void load(); }, [load, refresh]);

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

  const cached = pod.cached("threads.list", query)?.items;
  const fresh = threads && threads.status === status && threads.revision === connection.revision ? threads.items : undefined;
  const source = fresh ?? cached;
  const visible = useMemo(() => (source ?? [])
    .filter((thread) => thread.kind !== "system_internal")
    .filter((thread) => filter !== "unread" || thread.unreadCount > 0)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), [filter, source]);
  const roleById = useMemo(() => new Map(roles.map((role) => [role.id, role])), [roles]);
  const unreadIds = (source ?? []).filter((thread) => thread.unreadCount > 0).map((thread) => thread.id);

  async function onRefresh() {
    setRefreshing(true);
    try { await load(); } finally { setRefreshing(false); }
  }

  function patchThread(id: Thread["id"], patch: Partial<Thread> | undefined) {
    setThreads((current) => current && {
      ...current,
      items: patch ? current.items.map((thread) => thread.id === id ? { ...thread, ...patch } : thread) : current.items.filter((thread) => thread.id !== id),
    });
  }

  async function threadAction(thread: Thread, action: "read" | "archive" | "unarchive") {
    if (actionBusy || !live) return;
    setActionBusy(true);
    try {
      if (action === "read") {
        await pod.rpc("threads.markRead", { threadId: thread.id });
        patchThread(thread.id, { unreadCount: 0 });
      } else if (action === "archive") {
        await pod.rpc("threads.archive", { threadId: thread.id });
        patchThread(thread.id, undefined);
      } else {
        await pod.rpc("threads.unarchive", { threadId: thread.id });
        patchThread(thread.id, undefined);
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
      await pod.rpc("threads.bulk", { threadIds: unreadIds.slice(0, 500), action: "mark_read" });
      setThreads((current) => current && { ...current, items: current.items.map((thread) => ({ ...thread, unreadCount: 0 })) });
    } catch (failure) {
      setError(errorText(failure));
    }
  }

  function openNewChat() {
    setNewRoleId(defaultRoleId ?? roles[0]?.id);
    setNewTitle("");
    setCreateError(undefined);
    setNewChat(true);
  }

  async function createChat() {
    const roleId = newRoleId ?? defaultRoleId ?? roles[0]?.id;
    if (!roleId || creating) return;
    setCreating(true);
    setCreateError(undefined);
    try {
      const { thread } = await pod.rpc("threads.create", { roleId, title: newTitle.trim(), kind: "side_chat" });
      setNewChat(false);
      router.push(`/thread/${thread.id}`);
    } catch (failure) {
      setCreateError(errorText(failure));
    } finally {
      setCreating(false);
    }
  }

  /* Talk to Agent: record → transcribe → `run.dispatch` → open the thread it landed in. */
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

  const header = (
    <View style={s.row}>
      <Button label="🎙 Talk" size="sm" tone="violet" disabled={!live || controller.busy} accessibilityLabel="Talk to agent" onPress={() => void startTalk()} />
      <Button label="+" size="sm" tone="primary" disabled={!live || roles.length === 0} accessibilityLabel="New chat" onPress={openNewChat} style={{ minWidth: 40 }} />
    </View>
  );

  return (
    <Screen
      title="Chat"
      subtitle={live ? (stream.badges.activeRuns ? `${stream.badges.activeRuns} agent${stream.badges.activeRuns === 1 ? "" : "s"} working` : "Talk to your agents") : "Offline — showing cached chats"}
      rightAction={header}
      refreshing={refreshing}
      onRefresh={live ? () => void onRefresh() : undefined}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: c.panel, borderWidth: 1, borderColor: c.line, borderRadius: 12, paddingHorizontal: 12 }}>
        <Text style={{ color: c.muted, fontSize: 15 }}>⌕</Text>
        <TextInput
          value={search} onChangeText={setSearch} placeholder="Search chats and messages" placeholderTextColor={c.muted}
          accessibilityLabel="Search chats" autoCorrect={false} returnKeyType="search" editable={live}
          style={{ flex: 1, minHeight: 44, color: c.text, fontSize: 15 }}
        />
        {searching ? <ActivityIndicator size="small" color={c.muted} /> : search ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Clear search" hitSlop={10} onPress={() => setSearch("")}>
            <Text style={{ color: c.muted, fontSize: 15, fontWeight: "700" }}>✕</Text>
          </Pressable>
        ) : null}
      </View>

      {error && <Banner tone="red" title="Chat error" body={error} onDismiss={() => setError(undefined)} />}

      {hits !== undefined ? (
        <View style={{ gap: 8 }}>
          <SectionHeader title="Results" detail={`${hits.length}`} />
          {hits.length === 0 && !searching && <EmptyState title="No matches" body="Every word must match a chat title or message." />}
          {hits.map((hit) => (
            <ListRow
              key={`${hit.threadId}-${hit.messageId ?? "title"}`}
              title={hit.title.trim() || "Untitled chat"}
              subtitle={[hit.snippet, timeAgo(hit.updatedAt)].filter(Boolean).join(" · ")}
              left={<RoleAvatar name={hit.roleId ? roleById.get(hit.roleId)?.name : undefined} />}
              onPress={() => router.push(`/thread/${hit.threadId}`)}
            />
          ))}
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
          {source === undefined && live && <EmptyState title="Loading chats…" />}
          {source !== undefined && visible.length === 0 && (
            <EmptyState
              title={filter === "unread" ? "You're all caught up" : filter === "archived" ? "No archived chats" : "No chats yet"}
              body={filter === "active" ? "Start a new chat or tap Talk to speak to your agent." : undefined}
              action={filter === "active" && live && roles.length ? <Button label="New chat" tone="primary" size="sm" onPress={openNewChat} /> : undefined}
            />
          )}
          {visible.map((thread) => {
            const role = roleById.get(thread.roleId);
            const run = stream.activeRunsByThread[thread.id];
            const title = thread.title.trim() || `${role?.name ?? "Helm"} · New chat`;
            const detail = run ? runStatusLabel(run) : thread.firstQuestion;
            const subtitle = [role?.name, thread.kind === "task_thread" ? "Task" : thread.kind === "role_main" ? "Main" : undefined, detail, timeAgo(thread.updatedAt)]
              .filter(Boolean).join(" · ");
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
                    {run ? <StatusDot tone={run.status === "waiting_decision" || run.status === "waiting_input" ? "gold" : "green"} pulse /> : null}
                    <Badge count={thread.unreadCount} tone="accent" />
                    <Pressable accessibilityRole="button" accessibilityLabel={`Actions for ${title}`} hitSlop={10} onPress={() => setActionThread(thread)}>
                      <Text style={{ color: c.muted, fontSize: 16, fontWeight: "800", letterSpacing: 1 }}>···</Text>
                    </Pressable>
                  </View>
                }
              />
            );
          })}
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
        footer={<Button label="Start chat" tone="primary" loading={creating} disabled={!newRoleId} onPress={() => void createChat()} />}
      >
        <View style={{ gap: 6 }}>
          <Text style={s.label}>Agent</Text>
          <View style={s.actions}>
            {roles.map((role) => (
              <Chip key={role.id} label={role.id === defaultRoleId ? `${role.name} ★` : role.name} tone="violet" selected={newRoleId === role.id} onPress={() => setNewRoleId(role.id)} />
            ))}
          </View>
          {newRoleId && roleById.get(newRoleId)?.description ? <Text style={s.muted}>{roleById.get(newRoleId)?.description}</Text> : null}
        </View>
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
              <VoiceWaveform level={dictation.level} active color={c.violet} height={36} />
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
            <Text style={s.body}>{dictation.phase === "sending" ? "Sending to agent…" : "Transcribing…"}</Text>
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
