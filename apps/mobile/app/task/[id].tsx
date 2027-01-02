import { useCallback, useEffect, useMemo, useState } from "react";
import { KeyboardAvoidingView, Linking, Platform, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useLocalSearchParams } from "expo-router";
import {
  PendingId, runOnOf, TASK_STATUS_TRANSITIONS, type AgentRole, type Breadcrumb, type BreadcrumbKind, type Project, type ProjectId,
  type RpcInput, type RunOn, type Task, type TaskId, type TaskPriority, type TaskStatus, type Thread, type ThreadId,
} from "@helm/protocol";
import { MarkdownText, safeLinkUrl, ThreadConversation } from "../../src/components/chat";
import {
  Button, DelayedSpinner, EmptyState, ErrorLine, Field, FilterStrip, Icon, IconButton, Menu, Row, ScreenHeader, Section, Sheet,
  StatusDot, TaskPriorityIcon, TaskStatusIcon, Text, type IconName, type MenuItem,
} from "../../src/components/kit";
import { ciSummary, TASK_STATUS_LABEL } from "../../src/components/TaskPrimitives";
import { RunOnSheet } from "../../src/components/ComposerSheets";
import { pod, useActiveRuns, useConnection, usePodNames, useSavedPods, useToday } from "../../src/lib/helm";
import { resolveMobilePodLabel } from "../../src/lib/stream-store";
import { layout, radius, space, useThemeColors } from "../../src/lib/theme";

const PRIORITIES: TaskPriority[] = ["urgent", "high", "normal", "low"];

const TRANSITION_LABEL: Record<TaskStatus, string> = {
  working: "Start working",
  ready: "Mark ready",
  shipped: "Ship",
  parked: "Park",
  archived: "Archive",
  backlog: "Back to backlog",
  blocked: "Mark blocked",
  in_review: "Send to review",
  needs_decision: "Needs decision",
};

const BREADCRUMB_ICON: Partial<Record<BreadcrumbKind, IconName>> = {
  task_created: "plus",
  status_changed: "arrow-right",
  priority_changed: "flag",
  assigned: "sparkles",
  comment: "edit",
  agent_run_started: "play",
  agent_run_finished: "check",
  decision_requested: "alert-circle",
  decision_resolved: "check-circle",
  pr_opened: "link",
  pr_updated: "link",
  ci_status_changed: "check-circle",
  review_completed: "check",
  deploy_status_changed: "upload",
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
  const connection = useConnection();
  const pods = useSavedPods();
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
  const [loadError, setLoadError] = useState<unknown>();
  const [loading, setLoading] = useState(false);
  const [tab, setTab] = useState<Tab>("thread");
  const [busy, setBusy] = useState<string>();
  const [actionError, setActionError] = useState<unknown>();
  const [notice, setNotice] = useState<string>();
  const [comment, setComment] = useState("");
  const [pendingDispatch] = useState(() => new PendingId("command"));
  const [editing, setEditing] = useState(false);
  const [editTitle, setEditTitle] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editProject, setEditProject] = useState<ProjectId | null>(null);
  const [editError, setEditError] = useState<unknown>();
  const [runOnSheet, setRunOnSheet] = useState(false);
  const [draftRunOn, setDraftRunOn] = useState<RunOn | null>();
  const [statusMenu, setStatusMenu] = useState(false);
  const [priorityMenu, setPriorityMenu] = useState(false);
  const [actionMenu, setActionMenu] = useState(false);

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
    } else {
      setLoadError(detail.reason);
    }
    if (threadList.status === "fulfilled") setThreads(threadList.value.items);
    if (projectList.status === "fulfilled") setProjects(projectList.value.projects);
    if (agents.status === "fulfilled") setRoles(agents.value.roles);
    setLoading(false);
  }, [live, pod, taskId]);

  useEffect(() => { void load(); }, [load, connection.revision]);

  useEffect(() => pod.onEvent((event) => {
    if ((event.type === "task.updated" || event.type === "task.created") && event.task.id === taskId) setTask(event.task);
    if (event.type === "breadcrumb.added" && event.breadcrumb.taskId === taskId) {
      const crumb = event.breadcrumb;
      setBreadcrumbs((current) => (current.some((entry) => entry.id === crumb.id) ? current : [...current, crumb]));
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
    setActionError(undefined);
    setNotice(undefined);
    try {
      await work();
    } catch (error) {
      setActionError(error);
    } finally {
      setBusy(undefined);
    }
  }

  const update = (label: string, patch: RpcInput<"tasks.update">["patch"]) => act(label, async () => {
    const { task: next } = await pod.rpc("tasks.update", { id: taskId, patch });
    setTask(next);
  });

  const dispatch = () => act("dispatch", async () => {
    const requestId = pendingDispatch.for(taskId);
    const result = await pod.callSystem("board.dispatch", {
      taskId,
      requestId,
      from: "phone",
      ...(draftRunOn !== undefined && { runOn: draftRunOn }),
    });
    pendingDispatch.clear();
    setDraftRunOn(undefined);
    setTask(result.task);
    if (result.threadId) {
      setSelectedThreadId(result.threadId);
      setTab("thread");
      void pod.rpc("threads.list", { taskId, limit: 10 }).then(({ items }) => setThreads(items)).catch(() => undefined);
    }
    setNotice(result.runId ? "Helm started working on this." : "Started.");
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
    if (!roles.length) throw new Error("Set up Helm on your computer first.");
    const { thread: created } = await pod.rpc("threads.create", { kind: "task_thread", taskId, title: task?.title ?? "" });
    setThreads((current) => [created, ...current.filter((entry) => entry.id !== created.id)]);
    setSelectedThreadId(created.id);
  });

  const postComment = () => act("comment", async () => {
    const text = comment.trim();
    if (!text) return;
    const { breadcrumb } = await pod.rpc("tasks.comment", { id: taskId, text });
    setBreadcrumbs((current) => (current.some((entry) => entry.id === breadcrumb.id) ? current : [...current, breadcrumb]));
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
      setEditError("Title is required.");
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
      setEditError(error);
    } finally {
      setBusy(undefined);
    }
  }

  const prLink = task?.pr ? safeLinkUrl(task.pr.url) : null;
  const priorityLabel = task ? task.priority[0]!.toUpperCase() + task.priority.slice(1) : "";

  const statusMenuItems: MenuItem[] = transitions.map((status) => ({
    key: status,
    label: TRANSITION_LABEL[status],
    destructive: status === "archived",
    onPress: () => void update(`status:${status}`, { status }),
  }));

  const priorityMenuItems: MenuItem[] = PRIORITIES.map((value) => ({
    key: value,
    label: value[0]!.toUpperCase() + value.slice(1),
    selected: task?.priority === value,
    onPress: () => {
      if (task && task.priority !== value) void update(`priority:${value}`, { priority: value });
    },
  }));

  const actionMenuItems: MenuItem[] = [
    { key: "edit", label: "Edit task", icon: "edit", disabled: !live, onPress: openEdit },
    { key: "refresh", label: "Refresh", icon: "refresh", disabled: !live || loading, onPress: () => void load() },
    ...(!activeRun ? [{ key: "dispatch", label: "Ask Helm to do it", icon: "play" as IconName, disabled: !live || Boolean(busy), onPress: () => void dispatch() }] : []),
    ...transitions.map((status) => ({
      key: `move:${status}`,
      label: TRANSITION_LABEL[status],
      destructive: status === "archived",
      disabled: !live || Boolean(busy),
      onPress: () => void update(`status:${status}`, { status }),
    })),
  ];

  const prSummary = useMemo(() => {
    if (!task?.pr) return "";
    const bits: string[] = [`${task.pr.repo} #${task.pr.number}`];
    const ci = ciSummary(task.pr.ciStatus);
    if (ci) bits.push(ci);
    bits.push(task.pr.codexClean && task.pr.codexReviewSha === task.pr.headSha ? "Review clean" : "Review pending");
    if (task.pr.deployStatus !== "none") bits.push(`Deploy ${task.pr.deployStatus.replace("_", " ")}`);
    return bits.join(" · ");
  }, [task?.pr]);

  const overview = task ? (
    <View style={styles.overview}>
      <View style={styles.headBlock}>
        <Text variant="title" weight="semibold" selectable>
          {task.title}
        </Text>
        {task.description.trim() ? (
          <MarkdownText text={task.description} />
        ) : null}
      </View>

      <View>
        <Row
          title="Status"
          value={TASK_STATUS_LABEL[task.status]}
          leading={<TaskStatusIcon status={task.status} size={16} />}
          chevron={transitions.length > 0 && live}
          disabled={!live || Boolean(busy) || transitions.length === 0}
          onPress={transitions.length > 0 ? () => setStatusMenu(true) : undefined}
        />
        <Row
          title="Priority"
          value={priorityLabel}
          leading={<TaskPriorityIcon priority={task.priority} size={15} />}
          chevron={live}
          disabled={!live || Boolean(busy)}
          onPress={() => setPriorityMenu(true)}
        />
        <Row
          title="Project"
          value={project?.name ?? "No project"}
          leading={project ? <StatusDot color={project.color} size={8} /> : <Icon name="board" size={16} color={c.subtle} />}
          chevron={live}
          disabled={!live}
          onPress={openEdit}
        />
        {roleName ? (
          <Row
            title="Owner"
            value={roleName}
            leading={<Icon name="sparkles" size={16} color={c.subtle} />}
          />
        ) : null}
        {showRunOn ? (
          <Row
            title="Run on"
            value={runOnLabel}
            leading={<Icon name="computer" size={16} color={c.subtle} />}
            chevron={live}
            disabled={!live || Boolean(busy)}
            onPress={() => setRunOnSheet(true)}
          />
        ) : null}
        {task.pr ? (
          <Row
            title="Pull request"
            subtitle={prSummary}
            leading={<Icon name="link" size={16} color={c.subtle} />}
            trailing={prLink ? <Icon name="external-link" size={15} color={c.subtle} /> : undefined}
            onPress={prLink ? () => void Linking.openURL(prLink).catch(() => undefined) : undefined}
          />
        ) : null}
      </View>

      <View style={styles.actionBand}>
        {activeRun ? (
          <View style={styles.workingRow}>
            <StatusDot tone="accent" size={7} />
            <Text variant="meta" tone="muted">
              Helm is working on this
            </Text>
          </View>
        ) : (
          <Button
            label="Ask Helm to do it"
            tone="primary"
            icon="play"
            style={styles.selfStart}
            loading={busy === "dispatch"}
            disabled={!live || Boolean(busy)}
            onPress={() => void dispatch()}
          />
        )}
        {notice ? <Text variant="meta" tone="ok">{notice}</Text> : null}
        <ErrorLine error={actionError} onDismiss={() => setActionError(undefined)} />
      </View>
    </View>
  ) : null;

  const fallback = !task ? (
    loadError ? (
      <View style={styles.gutterPad}>
        <ErrorLine error={loadError} onRetry={() => void load()} />
      </View>
    ) : !live ? (
      <EmptyState icon="wifi-off" title="Computer offline" body="This task loads when your computer reconnects." />
    ) : (
      <DelayedSpinner />
    )
  ) : null;

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: c.canvas }]} edges={["top", "left", "right", "bottom"]}>
      <ScreenHeader
        back
        title={task?.key ?? "Task"}
        subtitle={task ? TASK_STATUS_LABEL[task.status] : undefined}
        right={
          task ? (
            <>
              <IconButton icon="edit" accessibilityLabel="Edit task" disabled={!live} onPress={openEdit} />
              <IconButton icon="more" accessibilityLabel="More actions" onPress={() => setActionMenu(true)} />
            </>
          ) : undefined
        }
      />
      <View style={styles.tabsWrap}>
        <FilterStrip
          options={[
            { value: "thread", label: "Chat" },
            { value: "timeline", label: "Activity", count: timeline.length },
          ]}
          value={tab}
          onChange={setTab}
        />
      </View>

      <KeyboardAvoidingView style={styles.safe} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <View style={styles.inner}>
          {fallback ? (
            fallback
          ) : tab === "thread" && threadId ? (
            <ThreadConversation
              threadId={threadId}
              roleName={roleName}
              topContent={overview}
              readOnly={thread?.status === "archived"}
            />
          ) : tab === "thread" ? (
            <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.scrollContent}>
              {overview}
              <Section title="Chat">
                <View style={styles.quietEmpty}>
                  <Text variant="meta" tone="muted">No chat yet.</Text>
                  <Button
                    size="sm"
                    label="Start chat"
                    tone="secondary"
                    style={styles.selfStart}
                    loading={busy === "thread"}
                    disabled={!live || Boolean(busy)}
                    onPress={() => void startThread()}
                  />
                </View>
              </Section>
            </ScrollView>
          ) : (
            <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.scrollContent}>
              {overview}
              <Section title="Activity" detail={timeline.length ? String(timeline.length) : undefined}>
                {timeline.length === 0 ? (
                  <View style={styles.gutterPad}>
                    <Text variant="meta" tone="muted">No activity yet.</Text>
                  </View>
                ) : (
                  <View style={styles.timeline}>
                    {timeline.map((crumb, index) => {
                      const actor =
                        crumb.actorId === "system"
                          ? "Helm"
                          : roles.find((role) => role.id === crumb.actorId)?.name ??
                            (crumb.actorId.startsWith("agt_") ? "Agent" : "You");
                      const last = index === timeline.length - 1;
                      return (
                        <View key={crumb.id} style={styles.crumbRow}>
                          <View style={styles.crumbRail}>
                            <View style={[styles.crumbDot, { backgroundColor: c.surface, borderRadius: radius.full }]}>
                              <Icon
                                name={BREADCRUMB_ICON[crumb.kind] ?? "info"}
                                size={13}
                                color={crumb.kind === "comment" ? c.accent : c.muted}
                              />
                            </View>
                            {!last ? <View style={[styles.crumbLine, { backgroundColor: c.line }]} /> : null}
                          </View>
                          <View style={[styles.crumbBody, last ? null : styles.crumbSpacing]}>
                            <Text variant="body" weight={crumb.kind === "comment" ? "regular" : "medium"} selectable>
                              {crumb.label}
                            </Text>
                            <Text variant="caption" tone="subtle">
                              {actor} · {formatWhen(crumb.createdAt)}
                            </Text>
                          </View>
                        </View>
                      );
                    })}
                  </View>
                )}
              </Section>

              <View style={styles.commentBox}>
                <Field
                  value={comment}
                  onChangeText={setComment}
                  placeholder="Add a comment…"
                  accessibilityLabel="Comment"
                  multiline
                  editable={live}
                />
                <View style={styles.commentActions}>
                  <Button
                    label="Post comment"
                    tone="primary"
                    size="sm"
                    loading={busy === "comment"}
                    disabled={!live || !comment.trim() || Boolean(busy)}
                    onPress={() => void postComment()}
                  />
                </View>
              </View>
            </ScrollView>
          )}
        </View>
      </KeyboardAvoidingView>

      <Menu open={statusMenu} onClose={() => setStatusMenu(false)} title="Move to" items={statusMenuItems} />
      <Menu open={priorityMenu} onClose={() => setPriorityMenu(false)} title="Priority" items={priorityMenuItems} />
      <Menu open={actionMenu} onClose={() => setActionMenu(false)} title={task?.key ?? "Task"} items={actionMenuItems} />

      <Sheet
        open={editing}
        onClose={() => setEditing(false)}
        title={`Edit ${task?.key ?? "task"}`}
        footer={
          <Button
            label="Save"
            tone="primary"
            fullWidth
            loading={busy === "edit"}
            disabled={!editTitle.trim()}
            onPress={() => void saveEdit()}
          />
        }
      >
        <Field label="Title" value={editTitle} onChangeText={setEditTitle} maxLength={300} />
        <Field label="Description" value={editDescription} onChangeText={setEditDescription} multiline />
        <View style={styles.sheetGroup}>
          <Text variant="meta" weight="medium" tone="muted">
            Project
          </Text>
          <FilterStrip
            scrollable
            options={[
              { value: "__global__", label: "No project" },
              ...projects.map((entry) => ({ value: entry.id, label: entry.name })),
            ]}
            value={editProject ?? "__global__"}
            onChange={(next) => setEditProject(next === "__global__" ? null : (next as ProjectId))}
            style={styles.noPad}
          />
        </View>
        <ErrorLine error={editError} />
      </Sheet>

      <RunOnSheet visible={runOnSheet} value={currentRunOn} noun="task" onPick={pickTaskRunOn} onClose={() => setRunOnSheet(false)} />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
  tabsWrap: {
    paddingTop: space.md,
    paddingBottom: space.sm,
  },
  inner: {
    flex: 1,
    width: "100%",
    maxWidth: layout.maxContentWidth,
    alignSelf: "center",
  },
  scrollContent: {
    paddingBottom: space.xxl,
    gap: space.lg,
  },
  gutterPad: {
    paddingHorizontal: space.gutter,
  },
  overview: {
    gap: space.md,
    paddingTop: space.xs,
    paddingBottom: space.sm,
  },
  headBlock: {
    paddingHorizontal: space.gutter,
    gap: space.sm,
  },
  actionBand: {
    paddingHorizontal: space.gutter,
    gap: space.sm,
  },
  workingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingVertical: space.xs,
  },
  timeline: {
    paddingHorizontal: space.gutter,
    paddingTop: space.xs,
  },
  crumbRow: {
    flexDirection: "row",
    gap: space.md,
  },
  crumbRail: {
    alignItems: "center",
    width: 24,
  },
  crumbDot: {
    width: 24,
    height: 24,
    alignItems: "center",
    justifyContent: "center",
  },
  crumbLine: {
    flex: 1,
    width: 1,
    minHeight: 14,
  },
  crumbBody: {
    flex: 1,
    gap: 2,
  },
  crumbSpacing: {
    paddingBottom: space.gutter,
  },
  commentBox: {
    paddingHorizontal: space.gutter,
    gap: space.sm,
  },
  commentActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
  },
  sheetGroup: {
    gap: space.xs,
  },
  noPad: {
    paddingHorizontal: 0,
  },
  selfStart: {
    alignSelf: "flex-start",
  },
  quietEmpty: {
    paddingHorizontal: space.gutter,
    gap: space.sm,
  },
});
