import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { useRouter } from "expo-router";
import {
  PendingId, PROJECT_COLORS, type Project, type ProjectId, type RpcInput, type Task, type TaskPriority, type TaskStatus,
} from "@helm/protocol";
import {
  Banner, Button, Chip, ConnectPodCard, EmptyState, Feedback, Field, ModalSheet, OfflineBanner, Screen, SectionHeader, SegmentedControl,
  StatusDot, useUi,
} from "../../src/components/ui";
import { DictationStrip, MicButton, PRIORITY_TONE, TaskCard, useInlineDictation } from "../../src/components/TaskPrimitives";
import { joinDictatedText } from "../../src/lib/dictation";
import { errorText, useHelm } from "../../src/lib/helm";
import { useThemeColors } from "../../src/lib/theme";

type Segment = "active" | "needs" | "backlog" | "shipped";
const SEGMENT_STATUSES: Record<Segment, TaskStatus[]> = {
  active: ["working", "blocked", "ready"],
  needs: ["needs_decision", "in_review"],
  backlog: ["backlog", "parked"],
  shipped: ["shipped", "archived"],
};
const SEGMENT_LABEL: Record<Segment, string> = { active: "Active", needs: "Needs you", backlog: "Backlog", shipped: "Shipped" };
const SEGMENTS = Object.keys(SEGMENT_STATUSES) as Segment[];
const QUICK_PRIORITIES: TaskPriority[] = ["normal", "high", "urgent"];
type ProjectFilter = "all" | "global" | ProjectId;

function taskQuery(segment: Segment, filter: ProjectFilter): RpcInput<"tasks.list"> {
  return {
    status: SEGMENT_STATUSES[segment], limit: 100,
    ...(filter === "global" ? { projectId: null } : filter !== "all" ? { projectId: filter } : {}),
  };
}

export default function Board() {
  const router = useRouter();
  const c = useThemeColors();
  const s = useUi();
  const { pod, pods, connection, queued, refresh } = useHelm("task project");
  const live = connection.state === "online";
  const paired = connection.state !== "unpaired";
  const [segment, setSegment] = useState<Segment>("active");
  const [filter, setFilter] = useState<ProjectFilter>("all");
  const query = useMemo(() => taskQuery(segment, filter), [filter, segment]);
  const queryKey = JSON.stringify(query);
  const [result, setResult] = useState<{ key: string; revision: number; items: Task[]; counts: Partial<Record<TaskStatus, number>> }>();
  const [projects, setProjects] = useState<Project[]>(() => pod.cached("projects.list", {})?.projects ?? []);
  const [refreshing, setRefreshing] = useState(false);
  const [retryingConnection, setRetryingConnection] = useState(false);
  const [reload, setReload] = useState(0);
  const activeComputerName = pods.find((saved) => saved.url === connection.url)?.name || "Your computer";
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const generation = useRef(0);

  // Quick add
  const [draft, setDraft] = useState("");
  const [dispatchNow, setDispatchNow] = useState(true);
  const [priority, setPriority] = useState<TaskPriority>("normal");
  const [adding, setAdding] = useState(false);
  const addingNow = useRef(false);
  const [pendingTask] = useState(() => new PendingId("task"));
  const mic = useInlineDictation((text) => setDraft((current) => joinDictatedText(current, text).slice(0, 300)));

  // New project
  const [projectSheet, setProjectSheet] = useState(false);
  const [projectName, setProjectName] = useState("");
  const [projectDescription, setProjectDescription] = useState("");
  const [projectColor, setProjectColor] = useState<string>(PROJECT_COLORS[0]);
  const [creatingProject, setCreatingProject] = useState(false);
  const [projectError, setProjectError] = useState<string>();

  const load = useCallback(async () => {
    if (!live) return;
    const request = ++generation.current;
    const [tasks, projectList] = await Promise.allSettled([pod.rpc("tasks.list", query), pod.rpc("projects.list", {})]);
    if (request !== generation.current) return;
    if (tasks.status === "fulfilled") {
      setResult({ key: queryKey, revision: connection.revision, items: tasks.value.items, counts: tasks.value.counts ?? {} });
    } else setFeedback({ text: errorText(tasks.reason), error: true });
    if (projectList.status === "fulfilled") setProjects(projectList.value.projects);
  }, [connection.revision, live, pod, query, queryKey]);

  useEffect(() => { void load(); }, [load, refresh, reload]);

  const cached = pod.cached("tasks.list", query);
  const fresh = result && result.key === queryKey && result.revision === connection.revision ? result : undefined;
  const items = fresh?.items ?? cached?.items ?? [];
  const counts = fresh?.counts ?? cached?.counts ?? {};
  const loading = !fresh && !cached && live;
  const projectById = useMemo(() => new Map(projects.map((project) => [project.id, project])), [projects]);
  const segmentCount = (value: Segment) => SEGMENT_STATUSES[value].reduce((sum, status) => sum + (counts[status] ?? 0), 0);
  const segmentOptions = SEGMENTS.map((value) => {
    const count = segmentCount(value);
    return { value, label: count ? `${SEGMENT_LABEL[value]} ${count}` : SEGMENT_LABEL[value] };
  });
  const waitingFor = (entry: (typeof queued)[number]) => entry.state === "queued" && entry.podUrl !== connection.url
    ? ` — waiting for ${pods.find((saved) => saved.url === entry.podUrl)?.name ?? entry.podUrl}` : "";
  const failedQueued = queued.filter((entry) => entry.state === "failed").length;

  async function onRefresh() {
    setRefreshing(true);
    try { await load(); } finally { setRefreshing(false); }
  }

  function editDraft(text: string) {
    // Thrown away: the same words typed later are another task.
    if (!text.trim()) pendingTask.clear();
    setDraft(text);
  }

  async function add(typed = draft) {
    const title = typed.trim();
    // The ref also stops a second tap that lands before `adding` is on screen.
    if (!title || addingNow.current || !paired) return;
    addingNow.current = true;
    setAdding(true);
    setFeedback(undefined);
    try {
      const projectId = filter !== "all" && filter !== "global" ? filter : undefined;
      const id = pendingTask.for(title, priority, projectId, dispatchNow);
      const created = await pod.quickAdd({ id, title, priority, ...(projectId && { projectId }) }, { dispatch: dispatchNow });
      pendingTask.clear(id);
      setDraft("");
      if (!created) setFeedback({ text: "Queued — it will be sent when your computer reconnects" });
      else if (created.dispatchError) setFeedback({ text: `${created.task.key} created, but dispatch failed: ${created.dispatchError}`, error: true });
      else setFeedback({ text: created.dispatched ? `${created.task.key} created and dispatched to an agent` : `${created.task.key} added to the backlog` });
      if (created) setReload((count) => count + 1);
    } catch (error) {
      setFeedback({ text: errorText(error), error: true });
    } finally {
      addingNow.current = false;
      setAdding(false);
    }
  }

  async function createProject() {
    const name = projectName.trim();
    if (!name || creatingProject) return;
    setCreatingProject(true);
    setProjectError(undefined);
    try {
      const { project } = await pod.rpc("projects.create", {
        name, color: projectColor, ...(projectDescription.trim() && { description: projectDescription.trim() }),
      });
      setProjects((current) => [...current.filter((entry) => entry.id !== project.id), project]);
      setFilter(project.id);
      setProjectSheet(false);
      setProjectName("");
      setProjectDescription("");
    } catch (error) {
      setProjectError(errorText(error));
    } finally {
      setCreatingProject(false);
    }
  }

  if (!paired) {
    return <Screen title="Board" subtitle="Tasks and projects"><ConnectPodCard /></Screen>;
  }

  return (
    <Screen
      title="Board"
      subtitle={live ? `${items.length} ${SEGMENT_LABEL[segment].toLowerCase()} task${items.length === 1 ? "" : "s"}` : "Offline — showing cached tasks"}
      refreshing={refreshing}
      onRefresh={live ? () => void onRefresh() : undefined}
      rightAction={<Button label="+ Project" size="sm" disabled={!live} onPress={() => setProjectSheet(true)} />}
    >
      {!live ? (
        <OfflineBanner
          computerName={activeComputerName}
          whatWorks="You can read saved tasks and add new ones below — they'll send as soon as your computer reconnects. Saved chats stay available too."
          onRetry={() => {
            setRetryingConnection(true);
            void pod.refreshHealth().then(() => load()).finally(() => setRetryingConnection(false));
          }}
          retrying={retryingConnection}
          showSavedChats
          showSwitchComputer
        />
      ) : null}
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingRight: 8 }} style={{ marginHorizontal: -2 }}>
        <Chip label="All" selected={filter === "all"} onPress={() => setFilter("all")} />
        <Chip label="Global" selected={filter === "global"} onPress={() => setFilter("global")} />
        {projects.map((project) => {
          const selected = filter === project.id;
          return (
            <Pressable
              key={project.id} accessibilityRole="button" accessibilityState={{ selected }} onPress={() => setFilter(project.id)}
              style={({ pressed }) => ({
                flexDirection: "row", alignItems: "center", gap: 6, borderRadius: 20, borderWidth: 1, paddingVertical: 6, paddingHorizontal: 11,
                backgroundColor: selected ? c.primary : c.panelAlt, borderColor: selected ? c.primary : c.line, opacity: pressed ? 0.7 : 1,
              })}
            >
              <StatusDot color={project.color} size={7} />
              <Text style={{ fontSize: 12, fontWeight: "700", color: selected ? c.primaryInk : c.muted }}>{project.name}</Text>
            </Pressable>
          );
        })}
      </ScrollView>

      <SegmentedControl options={segmentOptions} value={segment} onChange={setSegment} />

      <View style={[s.panel, { gap: 10 }]}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <TextInput
            value={draft} onChangeText={editDraft} maxLength={300} placeholder="Quick add a task…" placeholderTextColor={c.muted}
            accessibilityLabel="Quick add a task" returnKeyType="done" onSubmitEditing={(e) => void add(e.nativeEvent.text)}
            style={[s.input, { flex: 1 }]}
          />
          <MicButton recording={mic.recording} disabled={mic.working || mic.otherBusy || !live} onPress={() => void mic.toggle()} />
        </View>
        <DictationStrip state={mic} />
        <View style={s.spread}>
          <View style={[s.actions, { flex: 1 }]}>
            <Chip label={dispatchNow ? "Dispatch now" : "Backlog only"} tone={dispatchNow ? "violet" : "neutral"} selected={dispatchNow} onPress={() => setDispatchNow((value) => !value)} />
            {QUICK_PRIORITIES.map((value) => (
              <Chip key={value} label={value[0]!.toUpperCase() + value.slice(1)} tone={PRIORITY_TONE[value]} selected={priority === value} onPress={() => setPriority(value)} />
            ))}
          </View>
          <Button label="Add" tone="primary" size="sm" loading={adding} disabled={!draft.trim() || mic.recording || mic.working} onPress={() => void add()} />
        </View>
        <Feedback {...feedback} />
      </View>

      {queued.length > 0 && (
        <Banner
          tone={failedQueued ? "red" : "gold"}
          title={`${queued.length} task${queued.length === 1 ? "" : "s"} in the offline queue`}
          body={queued.map((entry) => `${entry.state === "failed" ? "✕" : entry.state === "sending" ? "↑" : "•"} ${entry.title}${entry.error ? ` — ${entry.error}` : waitingFor(entry)}`).join("\n")}
          action={failedQueued ? (
            <View style={s.actions}>
              <Button label="Retry failed" size="sm" tone="danger" onPress={() => pod.retryFailedQueued()} />
              <Button label="Clear failed" size="sm" onPress={() => pod.clearFailedQueued()} />
            </View>
          ) : undefined}
        />
      )}

      <SectionHeader title={SEGMENT_LABEL[segment]} detail={filter === "all" ? undefined : filter === "global" ? "Global" : projectById.get(filter)?.name} />
      {loading && <EmptyState title="Loading tasks…" />}
      {!loading && items.length === 0 && (
        <EmptyState
          title={segment === "needs" ? "Nothing needs you" : "No tasks here"}
          body={segment === "active" ? "Add a task above and dispatch it to an agent." : undefined}
        />
      )}
      <View style={{ gap: 10 }}>
        {items.map((task) => (
          <TaskCard key={task.id} task={task} project={task.projectId ? projectById.get(task.projectId) : undefined} onPress={() => router.push(`/task/${task.id}`)} />
        ))}
      </View>

      <ModalSheet
        visible={projectSheet} onClose={() => setProjectSheet(false)} title="New project"
        footer={<Button label="Create project" tone="primary" loading={creatingProject} disabled={!projectName.trim()} onPress={() => void createProject()} />}
      >
        <Field label="Name" placeholder="Core, Growth, Client ACME…" value={projectName} onChangeText={setProjectName} maxLength={80} autoFocus />
        <Field label="Description (optional)" placeholder="What belongs here?" value={projectDescription} onChangeText={setProjectDescription} maxLength={2000} multiline />
        <View style={{ gap: 6 }}>
          <Text style={s.label}>Color</Text>
          <View style={s.actions}>
            {PROJECT_COLORS.map((color) => (
              <Pressable
                key={color} accessibilityRole="button" accessibilityLabel={`Color ${color}`} accessibilityState={{ selected: projectColor === color }}
                onPress={() => setProjectColor(color)}
                style={{ width: 30, height: 30, borderRadius: 15, backgroundColor: color, borderWidth: 3, borderColor: projectColor === color ? c.text : "transparent" }}
              />
            ))}
          </View>
        </View>
        <Feedback text={projectError} error />
      </ModalSheet>
    </Screen>
  );
}
