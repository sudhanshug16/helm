import { useCallback, useEffect, useMemo, useState } from "react";
import { KeyboardAvoidingView, Linking, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useLocalSearchParams } from "expo-router";
import {
  PendingId, runOnOf, TASK_STATUS_TRANSITIONS, type AgentRole, type Breadcrumb, type BreadcrumbKind, type Project, type ProjectId, type RpcInput, type RunOn, type Task,
  type TaskId, type TaskPriority, type TaskStatus, type Thread, type ThreadId,
} from "@helm/protocol";
import { MarkdownText, safeLinkUrl } from "../../src/components/MarkdownText";
import {
  BackHeader, Banner, Button, Chip, EmptyState, Feedback, Field, ModalSheet, SectionHeader, SegmentedControl, StatusDot, useUi,
} from "../../src/components/ui";
import { errorText, useHelm, useActiveRuns, usePodNames, useToday } from "../../src/lib/helm";
import { resolveMobilePodLabel } from "../../src/lib/stream-store";
import { useThemeColors } from "../../src/lib/theme";
import { CiBadge, PRIORITY_TONE, ProjectPill, TASK_STATUS_LABEL, TaskStatusPill } from "../../src/components/TaskPrimitives";
import { RunOnSheet } from "../../src/components/ComposerSheets";
import { ThreadConversation } from "../../src/components/ThreadConversation";

const PRIORITIES: TaskPriority[] = ["urgent", "high", "normal", "low"];

const TRANSITION_LABEL: Record<TaskStatus, string> = {
  working: "Start working", ready: "Mark ready", shipped: "Ship", parked: "Park", archived: "Archive",
  backlog: "Back to backlog", blocked: "Mark blocked", in_review: "Send to review", needs_decision: "Needs decision",
};

const BREADCRUMB_GLYPH: Partial<Record<BreadcrumbKind, string>> = {
  task_created: "＋", status_changed: "→", priority_changed: "!", assigned: "@", comment: "✎",
  agent_run_started: "▶", agent_run_finished: "■", decision_requested: "?", decision_resolved: "✓",
  pr_opened: "⑂", pr_updated: "⑂", ci_status_changed: "◎", review_completed: "✓", deploy_status_changed: "⇪",
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function formatWhen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  const today = new Date();
  return date.toDateString() === today.toDateString() ? time : `${MONTHS[date.getMonth()]} ${date.getDate()}, ${time}`;
}

type Tab = "thread" | "timeline";

export default function TaskDetail() {
  const params = useLocalSearchParams<{ id: string }>();
  const taskId = String(params.id ?? "") as TaskId;
  const c = useThemeColors();
  const s = useUi();
  const { pod, connection, pods } = useHelm();
  const podNamesById = usePodNames();
  useToday();
  const live = connection.state === "online";
  const activeRuns = useActiveRuns();
  const [task, setTask] = useState<Task>();
  const [breadcrumbs, setBreadcrumbs] = useState<Breadcrumb[]>([]);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [roles, setRoles] = useState<AgentRole[]>([]);
  const [selectedThreadId, setSelectedThreadId] = useState<ThreadId>();
  const [loadError, setLoadError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [tab, setTab] = useState<Tab>("thread");
  const [busy, setBusy] = useState<string>();
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [comment, setComment] = useState("");
  const [pendingDispatch] = useState(() => new PendingId("command"));
  const [editing, setEditing] = useState(false);
  const [editTitle, setEditTitle] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editProject, setEditProject] = useState<ProjectId | null>(null);
  const [editError, setEditError] = useState<string>();
  const [runOnSheet, setRunOnSheet] = useState(false);
  const [draftRunOn, setDraftRunOn] = useState<RunOn | null>();

  const load = useCallback(async () => {
    if (!live || !taskId) return;
    setLoading(true);
      const [detail, threadList, projectList, agents] = await Promise.allSettled([
        pod.rpc("tasks.get", { id: taskId }),
        pod.rpc("threads.list", { taskId, limit: 10 }),
        pod.rpc("projects.list", {}),
        pod.rpc("agents.list", {}),
      ]);
      if (detail.status === "fulfilled") {
        setTask(detail.value.task);
        setBreadcrumbs(detail.value.breadcrumbs);
        setLoadError(undefined);
      } else setLoadError(errorText(detail.reason));
      if (threadList.status === "fulfilled") setThreads(threadList.value.items);
      if (projectList.status === "fulfilled") setProjects(projectList.value.projects);
      if (agents.status === "fulfilled") {
        setRoles(agents.value.roles);
      }
      setLoading(false);
  }, [live, pod, taskId]);

  useEffect(() => { void load(); }, [load, connection.revision]);

  useEffect(() => pod.onEvent((event) => {
    if ((event.type === "task.updated" || event.type === "task.created") && event.task.id === taskId) setTask(event.task);
    if (event.type === "breadcrumb.added" && event.breadcrumb.taskId === taskId) {
      const crumb = event.breadcrumb;
      setBreadcrumbs((current) => current.some((entry) => entry.id === crumb.id) ? current : [...current, crumb]);
    }
    if ((event.type === "thread.created" || event.type === "thread.updated") && event.thread.taskId === taskId) {
      const thread = event.thread;
      setThreads((current) => [thread, ...current.filter((entry) => entry.id !== thread.id)]);
    }
  }), [pod, taskId]);

  const timeline = useMemo(() => [...breadcrumbs].sort((a, b) => a.createdAt.localeCompare(b.createdAt)), [breadcrumbs]);
  const threadId: ThreadId | undefined = selectedThreadId
    ?? task?.threadId
    ?? threads.find((thread) => thread.kind === "task_thread" && thread.status === "active")?.id
    ?? threads[0]?.id;
  const thread = threads.find((entry) => entry.id === threadId);
  const currentRunOn = draftRunOn !== undefined ? (draftRunOn ?? undefined) : (thread ? runOnOf(thread) : undefined);
  const showRunOn = Object.keys(podNamesById).length > 1 || Boolean(currentRunOn);
  const runOnLabel = currentRunOn
    ? `${resolveMobilePodLabel(currentRunOn.podId, podNamesById, pods) ?? currentRunOn.podId}${currentRunOn.only ? "" : " (first)"}`
    : "Auto";
  const roleName = roles.find((role) => role.id === (thread?.roleId ?? task?.ownerRoleId))?.name;
  const project = projects.find((entry) => entry.id === task?.projectId);
  const activeRun = Object.values(activeRuns).find((run) => run.taskId === taskId || (threadId !== undefined && run.threadId === threadId));
  const transitions = task ? TASK_STATUS_TRANSITIONS[task.status] : [];

  async function act(label: string, work: () => Promise<void>) {
    if (busy || !live) return;
    setBusy(label);
    setFeedback(undefined);
    try { await work(); } catch (error) { setFeedback({ text: errorText(error), error: true }); } finally { setBusy(undefined); }
  }

  const update = (label: string, patch: RpcInput<"tasks.update">["patch"]) => act(label, async () => {
    const { task: next } = await pod.rpc("tasks.update", { id: taskId, patch });
    setTask(next);
  });

  const dispatch = () => act("dispatch", async () => {
    const requestId = pendingDispatch.for(taskId);
    const result = await pod.callSystem("board.dispatch", {
      taskId, requestId, from: "phone", ...(draftRunOn !== undefined && { runOn: draftRunOn }),
    });
    pendingDispatch.clear();
    setDraftRunOn(undefined);
    setTask(result.task);
    if (result.threadId) {
      setSelectedThreadId(result.threadId);
      setTab("thread");
      void pod.rpc("threads.list", { taskId, limit: 10 }).then(({ items }) => setThreads(items)).catch(() => undefined);
    }
    setFeedback({ text: result.runId ? "Dispatched — the agent is on it" : "Started from Work" });
  });

  const pickTaskRunOn = (next: RunOn | null) => {
    if (!threadId) {
      setDraftRunOn(next);
      return;
    }
    void act("runOn", async () => {
      const { thread: updated } = await pod.rpc("threads.setPod", { threadId, podId: next?.podId ?? null, only: next?.only ?? true });
      setThreads((current) => [updated, ...current.filter((entry) => entry.id !== updated.id)]);
      setDraftRunOn(undefined);
    });
  };

  const startThread = () => act("thread", async () => {
    if (!roles.length) throw new Error("Set up Helm on desktop first");
    const { thread: created } = await pod.rpc("threads.create", { kind: "task_thread", taskId, title: task?.title ?? "" });
    setThreads((current) => [created, ...current.filter((entry) => entry.id !== created.id)]);
    setSelectedThreadId(created.id);
  });

  const postComment = () => act("comment", async () => {
    const text = comment.trim();
    if (!text) return;
    const { breadcrumb } = await pod.rpc("tasks.comment", { id: taskId, text });
    setBreadcrumbs((current) => current.some((entry) => entry.id === breadcrumb.id) ? current : [...current, breadcrumb]);
    setComment("");
  });

  function openEdit() {
    if (!task) return;
    setEditTitle(task.title);
    setEditDescription(task.description);
    setEditProject(task.projectId ?? null);
    setEditError(undefined);
    setEditing(true);
  }

  async function saveEdit() {
    if (!task) return;
    const title = editTitle.trim();
    if (!title) {
      setEditError("Title is required");
      return;
    }
    const patch: RpcInput<"tasks.update">["patch"] = {};
    if (title !== task.title) patch.title = title;
    if (editDescription !== task.description) patch.description = editDescription;
    if (editProject !== (task.projectId ?? null)) patch.projectId = editProject;
    if (!Object.keys(patch).length) {
      setEditing(false);
      return;
    }
    setBusy("edit");
    setEditError(undefined);
    try {
      const { task: next } = await pod.rpc("tasks.update", { id: taskId, patch });
      setTask(next);
      setEditing(false);
    } catch (error) {
      setEditError(errorText(error));
    } finally {
      setBusy(undefined);
    }
  }

  const prLink = task?.pr ? safeLinkUrl(task.pr.url) : null;

  const overview = task ? (
    <View style={{ gap: 12 }}>
      <View style={[s.panel, { gap: 14 }]}>
        <View style={{ gap: 8 }}>
          <View style={s.spread}>
            <View style={[s.actions, { flex: 1, gap: 6 }]}>
              <TaskStatusPill status={task.status} />
              <ProjectPill project={project} />
              {!project && <Chip label="Global" />}
            </View>
            <Button label="Edit" size="sm" disabled={!live} onPress={openEdit} />
          </View>
          <Text selectable style={{ color: c.text, fontSize: 20, fontWeight: "800", letterSpacing: -0.4, lineHeight: 26 }}>{task.title}</Text>
          {task.description.trim()
            ? <MarkdownText text={task.description} />
            : <Text style={s.muted}>No description</Text>}
          {roleName ? <Text style={s.muted}>Owner: {roleName}</Text> : null}
        </View>

        <View style={{ gap: 6 }}>
          <Text style={s.label}>Priority</Text>
          <View style={s.actions}>
            {PRIORITIES.map((value) => (
              <Chip
                key={value} label={value[0]!.toUpperCase() + value.slice(1)} tone={PRIORITY_TONE[value]} selected={task.priority === value}
                disabled={!live || Boolean(busy)} onPress={() => { if (task.priority !== value) void update(`priority:${value}`, { priority: value }); }}
              />
            ))}
          </View>
        </View>

        {transitions.length > 0 && (
          <View style={{ gap: 6 }}>
            <Text style={s.label}>Move to</Text>
            <View style={s.actions}>
              {transitions.map((status) => (
                <Button
                  key={status} label={TRANSITION_LABEL[status]} size="sm"
                  tone={status === "shipped" ? "primary" : status === "archived" ? "danger" : "normal"}
                  loading={busy === `status:${status}`} disabled={!live || Boolean(busy)}
                  onPress={() => void update(`status:${status}`, { status })}
                />
              ))}
            </View>
          </View>
        )}

        {showRunOn ? (
          <View style={s.spread}>
            <Text style={s.label}>Run on</Text>
            <Chip label={runOnLabel} disabled={!live || Boolean(busy)} onPress={() => setRunOnSheet(true)} />
          </View>
        ) : null}

        {activeRun ? (
          <View style={[s.row, { gap: 8 }]}>
            <StatusDot tone="accent" pulse />
            <Text style={s.muted}>An agent is working on this task</Text>
          </View>
        ) : (
          <Button label="Dispatch to agent" tone="violet" loading={busy === "dispatch"} disabled={!live || Boolean(busy)} onPress={() => void dispatch()} />
        )}
        <Feedback {...feedback} />
      </View>

      {task.pr && (
        <View style={[s.panel, { gap: 10 }]}>
          <View style={s.spread}>
            <Text style={s.label}>Pull request</Text>
            <CiBadge status={task.pr.ciStatus} />
          </View>
          <Text style={s.mono}>{task.pr.repo} #{task.pr.number}</Text>
          <View style={s.actions}>
            {task.pr.codexClean && task.pr.codexReviewSha === task.pr.headSha ? <Chip label="Review clean" tone="green" selected /> : <Chip label="Review pending" />}
            {task.pr.deployStatus !== "none" ? <Chip label={`Deploy ${task.pr.deployStatus.replace("_", " ")}`} tone={task.pr.deployStatus === "deployed" ? "green" : task.pr.deployStatus === "failed" ? "red" : "neutral"} selected={task.pr.deployStatus === "deployed" || task.pr.deployStatus === "failed"} /> : null}
          </View>
          {prLink ? <Button label="Open PR ↗" size="sm" onPress={() => void Linking.openURL(prLink).catch(() => undefined)} /> : null}
        </View>
      )}
    </View>
  ) : null;

  const tabOptions = [
    { value: "thread" as const, label: "Thread" },
    { value: "timeline" as const, label: `Timeline (${timeline.length})` },
  ];

  const fallback = !task ? (
    loadError ? (
      <Banner tone="red" title="Could not load this task" body={loadError} action={<View style={s.actions}><Button label="Retry" size="sm" onPress={() => void load()} /></View>} />
    ) : !live ? (
      <EmptyState title="Pod offline" body="This task will load when the pod reconnects." />
    ) : (
      <EmptyState title="Loading task…" />
    )
  ) : null;

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: c.bg }} edges={["top", "left", "right", "bottom"]}>
      <BackHeader
        title={task?.key ?? "Task"}
        subtitle={task ? TASK_STATUS_LABEL[task.status] : undefined}
        right={
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {task ? <TaskStatusPill status={task.status} /> : null}
            <Pressable
              accessibilityRole="button" accessibilityLabel="Refresh" hitSlop={8} disabled={loading || !live} onPress={() => void load()}
              style={({ pressed }) => ({ minWidth: 40, minHeight: 40, alignItems: "center", justifyContent: "center", opacity: loading || !live ? 0.4 : pressed ? 0.6 : 1 })}
            >
              <Text style={{ color: c.text, fontSize: 20, fontWeight: "700" }}>↻</Text>
            </Pressable>
          </View>
        }
      />
      <View style={{ paddingHorizontal: 14, paddingVertical: 8, width: "100%", maxWidth: 720, alignSelf: "center" }}>
        <SegmentedControl options={tabOptions} value={tab} onChange={setTab} />
      </View>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
        <View style={{ flex: 1, width: "100%", maxWidth: 720, alignSelf: "center" }}>
          {fallback ? (
            <View style={{ padding: 16 }}>{fallback}</View>
          ) : tab === "thread" && threadId ? (
            <ThreadConversation threadId={threadId} roleName={roleName} topContent={overview} readOnly={thread?.status === "archived"} />
          ) : tab === "thread" ? (
            <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 14, gap: 14 }}>
              {overview}
              <View style={[s.panel, { alignItems: "flex-start" }]}>
                <Text style={s.subheading}>No task thread yet</Text>
                <Text style={s.muted}>Start a thread to talk with the agent about this task, or dispatch it to have an agent pick it up.</Text>
                <Button label="Start task thread" tone="primary" loading={busy === "thread"} disabled={!live || Boolean(busy)} onPress={() => void startThread()} />
              </View>
            </ScrollView>
          ) : (
            <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 14, gap: 14 }}>
              {overview}
              <SectionHeader title="Timeline" detail={`${timeline.length} event${timeline.length === 1 ? "" : "s"}`} />
              {timeline.length === 0 && <EmptyState title="No activity yet" />}
              <View>
                {timeline.map((crumb, index) => {
                  const actor = crumb.actorId === "system" ? "Helm" : roles.find((role) => role.id === crumb.actorId)?.name ?? (crumb.actorId.startsWith("agt_") ? "Agent" : "You");
                  const last = index === timeline.length - 1;
                  return (
                    <View key={crumb.id} style={{ flexDirection: "row", gap: 12 }}>
                      <View style={{ alignItems: "center", width: 26 }}>
                        <View style={{ width: 26, height: 26, borderRadius: 13, alignItems: "center", justifyContent: "center", backgroundColor: crumb.kind === "comment" ? c.accentSoft : c.panelAlt, borderWidth: 1, borderColor: c.line }}>
                          <Text style={{ color: crumb.kind === "comment" ? c.accent : c.muted, fontSize: 12, fontWeight: "800" }}>{BREADCRUMB_GLYPH[crumb.kind] ?? "•"}</Text>
                        </View>
                        {!last && <View style={{ flex: 1, width: 1, backgroundColor: c.line, minHeight: 14 }} />}
                      </View>
                      <View style={{ flex: 1, gap: 3, paddingBottom: last ? 0 : 16 }}>
                        <Text style={{ color: c.text, fontSize: 14, lineHeight: 20, fontWeight: crumb.kind === "comment" ? "400" : "600" }} selectable>{crumb.label}</Text>
                        <Text style={{ color: c.muted, fontSize: 12 }}>{actor} · {formatWhen(crumb.createdAt)}</Text>
                      </View>
                    </View>
                  );
                })}
              </View>
              <View style={[s.panel, { gap: 10 }]}>
                <TextInput
                  value={comment} onChangeText={setComment} placeholder="Add a comment…" placeholderTextColor={c.muted} multiline
                  accessibilityLabel="Comment" editable={live} style={[s.input, { minHeight: 70, textAlignVertical: "top" }]}
                />
                <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
                  <Button label="Post comment" tone="primary" size="sm" loading={busy === "comment"} disabled={!live || !comment.trim() || Boolean(busy)} onPress={() => void postComment()} />
                </View>
              </View>
            </ScrollView>
          )}
        </View>
      </KeyboardAvoidingView>

      <ModalSheet
        visible={editing} onClose={() => setEditing(false)} title={`Edit ${task?.key ?? "task"}`}
        footer={<Button label="Save" tone="primary" loading={busy === "edit"} disabled={!editTitle.trim()} onPress={() => void saveEdit()} />}
      >
        <Field label="Title" value={editTitle} onChangeText={setEditTitle} maxLength={300} />
        <Field label="Description" value={editDescription} onChangeText={setEditDescription} multiline style={{ minHeight: 110, textAlignVertical: "top" }} />
        <View style={{ gap: 6 }}>
          <Text style={s.label}>Project</Text>
          <View style={s.actions}>
            <Chip label="Global" selected={editProject === null} onPress={() => setEditProject(null)} />
            {projects.map((entry) => (
              <Chip key={entry.id} label={entry.name} selected={editProject === entry.id} onPress={() => setEditProject(entry.id)} />
            ))}
          </View>
        </View>
        <Feedback text={editError} error />
      </ModalSheet>
      <RunOnSheet visible={runOnSheet} value={currentRunOn} noun="task" onPick={pickTaskRunOn} onClose={() => setRunOnSheet(false)} />
    </SafeAreaView>
  );
}
