import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Switch, Text, View } from "react-native";
import { useRouter } from "expo-router";
import type { DecisionRequest, HabitStance, QuietTimeConfig, Task, Thread, UserHabit } from "@helm/protocol";
import { SecretRequestCard } from "../../src/components/ThreadPrimitives";
import {
  Badge, Banner, Button, Chip, ConnectPodCard, EmptyState, Feedback, Field, ListRow, ModalSheet, Screen, SectionHeader, useUi,
} from "../../src/components/ui";
import { VOICE_ROUTE, errorText, streamStore, useHelm, usePendingSecrets } from "../../src/lib/helm";
import { useThemeColors } from "../../src/lib/theme";
import { PriorityPill, TaskStatusPill } from "../../src/components/TaskPrimitives";

const NEEDS_YOU = { status: ["needs_decision", "in_review"] as Task["status"][], limit: 25 };
const PENDING_DECISIONS = { status: ["pending"] as DecisionRequest["status"][], limit: 25 };
const ACTIVE_THREADS = { status: "active" as const, limit: 100 };
const HABITS = { includeArchived: false };

/** "Always ask before email send on *@bigcorp.com" / "Go ahead and git force push on feat/* without asking". */
function habitSentence(h: Pick<UserHabit, "actionKey" | "targetPattern" | "stance" | "contextSummary">): string {
  if (h.contextSummary) return h.contextSummary;
  const action = h.actionKey.replace(/[._]+/g, " ");
  const target = h.targetPattern === "*" ? "anywhere" : `on ${h.targetPattern}`;
  return h.stance === "allow" ? `Go ahead and ${action} ${target} without asking` : `Always ask before ${action} ${target}`;
}

const hourLabel = (hour: number) => `${String(hour).padStart(2, "0")}:00`;

function HourStepper({ label, value, onChange, disabled }: { label: string; value: number; onChange: (hour: number) => void; disabled?: boolean }) {
  const c = useThemeColors();
  const step = (delta: number) => onChange((value + delta + 24) % 24);
  return (
    <View style={{ flex: 1, gap: 6 }}>
      <Text style={{ color: c.muted, fontSize: 12, fontWeight: "700" }}>{label}</Text>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", backgroundColor: c.bg, borderRadius: 12, borderWidth: 1, borderColor: c.line, paddingHorizontal: 4 }}>
        <Pressable accessibilityRole="button" accessibilityLabel={`${label} earlier`} disabled={disabled} hitSlop={6} onPress={() => step(-1)} style={{ padding: 10, opacity: disabled ? 0.4 : 1 }}>
          <Text style={{ color: c.text, fontSize: 18, fontWeight: "700" }}>−</Text>
        </Pressable>
        <Text style={{ color: c.text, fontSize: 16, fontWeight: "800", fontVariant: ["tabular-nums"] }}>{hourLabel(value)}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel={`${label} later`} disabled={disabled} hitSlop={6} onPress={() => step(1)} style={{ padding: 10, opacity: disabled ? 0.4 : 1 }}>
          <Text style={{ color: c.text, fontSize: 18, fontWeight: "700" }}>+</Text>
        </Pressable>
      </View>
    </View>
  );
}

/**
 * Inbox: one attention center — secure input requests, tasks waiting on you, pending approvals,
 * unread chats, quiet time and standing habits (what Helm may do without asking).
 */
export default function Inbox() {
  const router = useRouter();
  const c = useThemeColors();
  const s = useUi();
  const { pod, connection, refresh } = useHelm("task thread habit decision quiet_time");
  const live = connection.state === "online";
  const secrets = usePendingSecrets();
  const [needsYou, setNeedsYou] = useState<Task[]>(() => pod.cached("tasks.list", NEEDS_YOU)?.items ?? []);
  const [decisions, setDecisions] = useState<DecisionRequest[]>(() => pod.cached("decisions.list", PENDING_DECISIONS)?.items ?? []);
  const [threads, setThreads] = useState<Thread[]>(() => pod.cached("threads.list", ACTIVE_THREADS)?.items ?? []);
  const [habits, setHabits] = useState<UserHabit[]>(() => pod.cached("habits.list", HABITS)?.habits ?? []);
  const [quiet, setQuiet] = useState<QuietTimeConfig>();
  const [quietDraft, setQuietDraft] = useState<QuietTimeConfig>();
  const [loaded, setLoaded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const generation = useRef(0);

  // Add habit sheet
  const [habitSheet, setHabitSheet] = useState(false);
  const [habitAction, setHabitAction] = useState("");
  const [habitTarget, setHabitTarget] = useState("*");
  const [habitSummary, setHabitSummary] = useState("");
  const [habitStance, setHabitStance] = useState<HabitStance>("always_ask");
  const [habitError, setHabitError] = useState<string>();

  const load = useCallback(async () => {
    if (!live) return;
    const request = ++generation.current;
    const [tasks, pending, threadList, habitList, quietTime] = await Promise.allSettled([
      pod.rpc("tasks.list", NEEDS_YOU),
      pod.rpc("decisions.list", PENDING_DECISIONS),
      pod.rpc("threads.list", ACTIVE_THREADS),
      pod.rpc("habits.list", HABITS),
      pod.rpc("quietTime.get", {}),
    ]);
    if (request !== generation.current) return;
    const errors: string[] = [];
    if (tasks.status === "fulfilled") setNeedsYou(tasks.value.items); else errors.push(errorText(tasks.reason));
    if (pending.status === "fulfilled") setDecisions(pending.value.items); else errors.push(errorText(pending.reason));
    if (threadList.status === "fulfilled") setThreads(threadList.value.items); else errors.push(errorText(threadList.reason));
    if (habitList.status === "fulfilled") setHabits(habitList.value.habits); else errors.push(errorText(habitList.reason));
    if (quietTime.status === "fulfilled") {
      setQuiet(quietTime.value.config);
      setQuietDraft((draft) => draft ?? quietTime.value.config);
    }
    setLoaded(true);
    if (errors.length) setFeedback({ text: errors[0]!, error: true });
  }, [live, pod]);

  useEffect(() => { void load(); }, [load, refresh, connection.revision]);

  // Live quiet-time changes from other devices.
  useEffect(() => pod.onEvent((event) => {
    if (event.type === "quiet_time.changed") {
      setQuiet(event.config);
      setQuietDraft(event.config);
    }
  }), [pod]);

  const unread = useMemo(() => threads
    .filter((thread) => thread.unreadCount > 0 && thread.kind !== "system_internal")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), [threads]);
  const sortedHabits = useMemo(
    () => [...habits].sort((a, b) => Number(b.stance === "always_ask") - Number(a.stance === "always_ask")),
    [habits],
  );
  const allClear = secrets.length === 0 && needsYou.length === 0 && decisions.length === 0 && unread.length === 0;
  const quietDirty = Boolean(quiet && quietDraft && (quiet.startHour !== quietDraft.startHour || quiet.endHour !== quietDraft.endHour));

  async function onRefresh() {
    setRefreshing(true);
    try {
      await Promise.all([load(), streamStore.refreshSummary().catch(() => undefined)]);
    } finally {
      setRefreshing(false);
    }
  }

  async function act(key: string, work: () => Promise<string | void>) {
    if (busy || !live) return;
    setBusy(key);
    setFeedback(undefined);
    try {
      const message = await work();
      if (message) setFeedback({ text: message });
    } catch (error) {
      setFeedback({ text: errorText(error), error: true });
    } finally {
      setBusy(undefined);
    }
  }

  const resolveDecision = (decision: DecisionRequest, kind: "approve_once" | "deny") => act(`decision:${decision.id}`, async () => {
    await pod.rpc("decisions.resolve", { id: decision.id, resolution: { kind } });
    setDecisions((current) => current.filter((entry) => entry.id !== decision.id));
    return kind === "deny" ? "Denied" : "Approved once";
  });

  const markAllRead = () => act("read-all", async () => {
    const ids = unread.map((thread) => thread.id).slice(0, 500);
    if (!ids.length) return;
    await pod.rpc("threads.bulk", { threadIds: ids, action: "mark_read" });
    setThreads((current) => current.map((thread) => ({ ...thread, unreadCount: 0 })));
    void streamStore.refreshSummary().catch(() => undefined);
    return "All chats marked read";
  });

  const saveQuiet = (next: QuietTimeConfig) => act("quiet", async () => {
    if (next.enabled && next.startHour === next.endHour) throw new Error("Start and end hours must differ");
    const { config } = await pod.rpc("quietTime.set", { config: next });
    setQuiet(config);
    setQuietDraft(config);
    return config.enabled ? `Quiet time ${hourLabel(config.startHour)}–${hourLabel(config.endHour)}` : "Quiet time off";
  });

  const setStance = (habit: UserHabit, stance: HabitStance) => {
    if (habit.stance === stance) return;
    void act(`habit:${habit.id}`, async () => {
      const { habit: next } = await pod.rpc("habits.setStance", { id: habit.id, stance });
      setHabits((items) => items.map((item) => (item.id === next.id ? next : item)));
      return stance === "always_ask" ? "Helm will always ask first" : "Allowed without asking";
    });
  };

  const deleteHabit = (habit: UserHabit) => act(`habit:${habit.id}`, async () => {
    await pod.rpc("habits.delete", { id: habit.id });
    setHabits((items) => items.filter((item) => item.id !== habit.id));
    return "Habit removed";
  });

  async function addHabit() {
    if (busy || !live) return;
    setBusy("habit:new");
    setHabitError(undefined);
    try {
      const { habit } = await pod.rpc("habits.upsert", {
        actionKey: habitAction.trim(), targetPattern: habitTarget.trim() || "*", contextSummary: habitSummary.trim(), stance: habitStance,
      });
      setHabits((items) => [habit, ...items.filter((item) => item.id !== habit.id)]);
      setHabitSheet(false);
      setHabitAction("");
      setHabitTarget("*");
      setHabitSummary("");
    } catch (error) {
      setHabitError(errorText(error));
    } finally {
      setBusy(undefined);
    }
  }

  if (connection.state === "unpaired") {
    return <Screen title="Inbox" subtitle="What needs your attention"><ConnectPodCard /></Screen>;
  }

  const voice = <Button label="🎙 Voice" size="sm" tone="violet" onPress={() => router.push(VOICE_ROUTE)} />;

  return (
    <Screen
      title="Inbox"
      subtitle={live ? (allClear ? "Nothing needs you right now" : "What needs your attention") : "Offline — showing cached items"}
      rightAction={voice}
      refreshing={refreshing}
      onRefresh={live ? () => void onRefresh() : undefined}
    >
      <Feedback {...feedback} />

      {allClear && (loaded || !live) && (
        <View style={[s.panel, { alignItems: "center" }]}>
          <EmptyState icon="✓" title="All clear" body="No secure requests, tasks waiting on you or unread chats." />
        </View>
      )}

      {/* 1. Secure input requests */}
      {secrets.length > 0 && (
        <View style={{ gap: 10 }}>
          <SectionHeader title="Secure input" detail={`${secrets.length}`} />
          {secrets.map((request) => (
            <View key={request.id} style={{ gap: 6 }}>
              <SecretRequestCard
                request={request}
                onSubmit={(values) => streamStore.submitSecret(request.id, values)}
                onCancel={() => streamStore.cancelSecret(request.id)}
              />
              <View style={[s.actions, { paddingHorizontal: 4 }]}>
                {request.threadId ? <Button label="Open chat ›" size="sm" tone="ghost" onPress={() => router.push(`/thread/${request.threadId}`)} /> : null}
                {request.taskId ? <Button label="Open task ›" size="sm" tone="ghost" onPress={() => router.push(`/task/${request.taskId}`)} /> : null}
              </View>
            </View>
          ))}
        </View>
      )}

      {/* 2. Needs your input */}
      {(needsYou.length > 0 || decisions.length > 0) && (
        <View style={{ gap: 10 }}>
          <SectionHeader title="Needs your input" detail={`${needsYou.length + decisions.length}`} />
          {needsYou.map((task) => (
            <Pressable key={task.id} accessibilityRole="button" accessibilityLabel={`${task.key} ${task.title}`} onPress={() => router.push(`/task/${task.id}`)}>
              {({ pressed }) => (
                <View style={{ backgroundColor: pressed ? c.panelAlt : c.panel, borderRadius: 14, borderWidth: 1, borderColor: c.line, padding: 14, gap: 8 }}>
                  <View style={s.spread}>
                    <Text style={s.mono}>{task.key}</Text>
                    <View style={[s.row, { gap: 6 }]}>
                      <PriorityPill priority={task.priority} hideNormal />
                      <TaskStatusPill status={task.status} />
                    </View>
                  </View>
                  <Text numberOfLines={2} style={{ color: c.text, fontSize: 15, fontWeight: "700", lineHeight: 21 }}>{task.title}</Text>
                </View>
              )}
            </Pressable>
          ))}
          {decisions.map((decision) => (
            <View key={decision.id} style={[s.panel, { gap: 10, borderColor: c.gold + "55" }]}>
              <View style={s.spread}>
                <Chip label={decision.riskClass.replace(/_/g, " ")} tone="gold" selected />
                <Text style={s.muted}>{decision.requesterName}</Text>
              </View>
              <Text style={{ color: c.text, fontSize: 15, fontWeight: "700", lineHeight: 21 }}>{decision.summary}</Text>
              <Text style={s.mono} numberOfLines={2}>{decision.actionTool}{decision.actionTarget ? ` → ${decision.actionTarget}` : ""}</Text>
              <View style={s.actions}>
                <Button label="Approve" tone="primary" size="sm" loading={busy === `decision:${decision.id}`} disabled={!live || Boolean(busy)} onPress={() => void resolveDecision(decision, "approve_once")} />
                <Button label="Deny" tone="danger" size="sm" disabled={!live || Boolean(busy)} onPress={() => void resolveDecision(decision, "deny")} />
                {decision.threadId ? <Button label="Open chat ›" tone="ghost" size="sm" onPress={() => router.push(`/thread/${decision.threadId}`)} /> : null}
              </View>
            </View>
          ))}
        </View>
      )}

      {/* 3. Unread chats */}
      {unread.length > 0 && (
        <View style={{ gap: 8 }}>
          <SectionHeader title="Unread chats" detail={`${unread.length}`} action={live ? { label: "Mark all read", onPress: () => void markAllRead() } : undefined} />
          {unread.map((thread) => (
            <ListRow
              key={thread.id}
              title={thread.title.trim() || "New chat"}
              subtitle={thread.firstQuestion}
              right={<View style={[s.row, { gap: 6 }]}><Badge count={thread.unreadCount} tone="accent" /><Text style={{ color: c.muted, fontSize: 20 }}>›</Text></View>}
              onPress={() => router.push(`/thread/${thread.id}`)}
            />
          ))}
        </View>
      )}

      {/* 4. Quiet time */}
      {quiet && quietDraft && (
        <View style={{ gap: 8 }}>
          <SectionHeader title="Quiet time" detail={quiet.timezone} />
          <View style={s.panel}>
            <View style={s.spread}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={s.label}>Hold notifications overnight</Text>
                <Text style={s.muted}>{quiet.enabled ? `${hourLabel(quiet.startHour)}–${hourLabel(quiet.endHour)}${quiet.allowUrgentBypass ? " · urgent breaks through" : ""}` : "Off"}</Text>
              </View>
              <Switch
                accessibilityLabel="Quiet time"
                value={quiet.enabled}
                disabled={!live || Boolean(busy)}
                onValueChange={(enabled) => void saveQuiet({ ...quietDraft, enabled })}
                trackColor={{ false: c.line, true: c.accent }}
                thumbColor={c.panel}
              />
            </View>
            <View style={[s.row, { gap: 12 }]}>
              <HourStepper label="Starts" value={quietDraft.startHour} disabled={!live} onChange={(startHour) => setQuietDraft({ ...quietDraft, startHour })} />
              <HourStepper label="Ends" value={quietDraft.endHour} disabled={!live} onChange={(endHour) => setQuietDraft({ ...quietDraft, endHour })} />
            </View>
            {quietDirty && (
              <View style={s.actions}>
                <Button label="Save hours" tone="primary" size="sm" loading={busy === "quiet"} disabled={!live || Boolean(busy)} onPress={() => void saveQuiet({ ...quietDraft, enabled: quiet.enabled })} />
                <Button label="Reset" size="sm" tone="ghost" onPress={() => setQuietDraft(quiet)} />
              </View>
            )}
          </View>
        </View>
      )}

      {/* 5. Habits */}
      <View style={{ gap: 8 }}>
        <SectionHeader title="Habits" detail={sortedHabits.length ? `${sortedHabits.length}` : undefined} action={live ? { label: "+ Add habit", onPress: () => { setHabitError(undefined); setHabitSheet(true); } } : undefined} />
        <Text style={s.muted}>Before high-impact actions (sending, posting, merging, deleting, paying) Helm asks you in chat. Habits are standing answers.</Text>
        {sortedHabits.length === 0 && <EmptyState title="No habits yet" body="Helm learns them from your answers in chat, or add one yourself." />}
        {sortedHabits.map((habit) => (
          <View key={habit.id} style={[s.panel, { gap: 10 }]}>
            <Text style={{ color: c.text, fontSize: 15, fontWeight: "700", lineHeight: 21 }}>{habitSentence(habit)}</Text>
            <Text style={s.mono}>{habit.actionKey} · {habit.targetPattern}</Text>
            <View style={s.spread}>
              <View style={s.actions}>
                <Chip label="Allow" tone="green" selected={habit.stance === "allow"} disabled={!live || Boolean(busy)} onPress={() => setStance(habit, "allow")} />
                <Chip label="Always ask" tone="gold" selected={habit.stance === "always_ask"} disabled={!live || Boolean(busy)} onPress={() => setStance(habit, "always_ask")} />
              </View>
              <Button label="Delete" size="sm" tone="ghost" disabled={!live || Boolean(busy)} onPress={() => void deleteHabit(habit)} />
            </View>
          </View>
        ))}
      </View>

      {!live && <Banner tone="gold" title="Pod offline" body="Actions are paused until the pod reconnects." />}

      <ModalSheet
        visible={habitSheet} onClose={() => setHabitSheet(false)} title="Add habit"
        footer={<Button label="Save habit" tone="primary" loading={busy === "habit:new"} disabled={!habitAction.trim()} onPress={() => void addHabit()} />}
      >
        <Field label="Action" placeholder="git.force_push, email.send, slack.post" value={habitAction} onChangeText={setHabitAction} autoCapitalize="none" autoCorrect={false} maxLength={120} />
        <Field label="Target" placeholder="* (anywhere), feat/*, #eng" value={habitTarget} onChangeText={setHabitTarget} autoCapitalize="none" autoCorrect={false} maxLength={300} />
        <Field label="Description (optional)" placeholder="Go ahead and force-push my feature branches" value={habitSummary} onChangeText={setHabitSummary} maxLength={500} />
        <View style={{ gap: 6 }}>
          <Text style={s.label}>Stance</Text>
          <View style={s.actions}>
            <Chip label="Always ask" tone="gold" selected={habitStance === "always_ask"} onPress={() => setHabitStance("always_ask")} />
            <Chip label="Allow without asking" tone="green" selected={habitStance === "allow"} onPress={() => setHabitStance("allow")} />
          </View>
        </View>
        <Feedback text={habitError} error />
      </ModalSheet>
    </Screen>
  );
}
