import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, RefreshControl, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import {
  PendingId, PROJECT_COLORS, type Project, type ProjectId, type RpcInput, type Task, type TaskPriority, type TaskStatus,
} from "@helm/protocol";
import {
  Button, DelayedSpinner, EmptyState, ErrorLine, Field, FilterStrip, Icon, IconButton, Menu, ScreenHeader, Section, Sheet, StatusDot, Text,
  type MenuItem,
} from "../../src/components/kit";
import {
  DictationStrip, MicButton, OfflineStrip, TASK_STATUS_LABEL, TaskRow, useInlineDictation,
} from "../../src/components/TaskPrimitives";
import { joinDictatedText } from "../../src/lib/dictation";
import { useHelm } from "../../src/lib/helm";
import { layout, radius, space, useThemeColors } from "../../src/lib/theme";

type Segment = "active" | "needs" | "backlog" | "shipped";
const SEGMENT_STATUSES: Record<Segment, TaskStatus[]> = {
  active: ["working", "blocked", "ready"],
  needs: ["needs_decision", "in_review"],
  backlog: ["backlog", "parked"],
  shipped: ["shipped", "archived"],
};
const SEGMENT_LABEL: Record<Segment, string> = {
  active: "Active",
  needs: "Needs you",
  backlog: "Backlog",
  shipped: "Shipped",
};
const SEGMENTS = Object.keys(SEGMENT_STATUSES) as Segment[];
const QUICK_PRIORITIES: { value: TaskPriority; label: string }[] = [
  { value: "normal", label: "Normal" },
  { value: "high", label: "High" },
  { value: "urgent", label: "Urgent" },
];
type ProjectFilter = "all" | "global" | ProjectId;

function taskQuery(segment: Segment, filter: ProjectFilter): RpcInput<"tasks.list"> {
  return {
    status: SEGMENT_STATUSES[segment],
    limit: 100,
    ...(filter === "global" ? { projectId: null } : filter !== "all" ? { projectId: filter } : {}),
  };
}

export default function Board() {
  const router = useRouter();
  const c = useThemeColors();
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
  const [loadError, setLoadError] = useState<unknown>();
  const [notice, setNotice] = useState<string>();
  const activeComputerName = pods.find((saved) => saved.url === connection.url)?.name || "Your computer";
  const generation = useRef(0);

  // New task sheet (chips & form only appear after pressing "New task")
  const [taskSheet, setTaskSheet] = useState(false);
  const [draft, setDraft] = useState("");
  const [dispatchNow, setDispatchNow] = useState(true);
  const [priority, setPriority] = useState<TaskPriority>("normal");
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<unknown>();
  const addingNow = useRef(false);
  const [pendingTask] = useState(() => new PendingId("task"));
  const mic = useInlineDictation((text) => setDraft((current) => joinDictatedText(current, text).slice(0, 300)));

  // Project filter menu & new project sheet
  const [filterMenu, setFilterMenu] = useState(false);
  const [projectSheet, setProjectSheet] = useState(false);
  const [projectName, setProjectName] = useState("");
  const [projectDescription, setProjectDescription] = useState("");
  const [projectColor, setProjectColor] = useState<string>(PROJECT_COLORS[0]);
  const [creatingProject, setCreatingProject] = useState(false);
  const [projectError, setProjectError] = useState<unknown>();

  const load = useCallback(async () => {
    if (!live) return;
    const request = ++generation.current;
    const [tasks, projectList] = await Promise.allSettled([pod.rpc("tasks.list", query), pod.rpc("projects.list", {})]);
    if (request !== generation.current) return;
    if (tasks.status === "fulfilled") {
      setResult({ key: queryKey, revision: connection.revision, items: tasks.value.items, counts: tasks.value.counts ?? {} });
      setLoadError(undefined);
    } else {
      setLoadError(tasks.reason);
    }
    if (projectList.status === "fulfilled") setProjects(projectList.value.projects);
  }, [connection.revision, live, pod, query, queryKey]);

  useEffect(() => { void load(); }, [load, refresh, reload]);

  const cached = pod.cached("tasks.list", query);
  const fresh = result && result.key === queryKey && result.revision === connection.revision ? result : undefined;
  const items = fresh?.items ?? cached?.items ?? [];
  const counts = fresh?.counts ?? cached?.counts ?? {};
  const loading = !fresh && !cached && live;
  const projectById = useMemo(() => new Map(projects.map((project) => [project.id, project])), [projects]);

  const segmentOptions = useMemo(
    () =>
      SEGMENTS.map((value) => ({
        value,
        label: SEGMENT_LABEL[value],
        count: SEGMENT_STATUSES[value].reduce((sum, status) => sum + (counts[status] ?? 0), 0),
      })),
    [counts],
  );

  // Group tasks cleanly by status within the chosen segment
  const grouped = useMemo(() => {
    const order = SEGMENT_STATUSES[segment];
    const buckets = new Map<TaskStatus, Task[]>();
    for (const status of order) buckets.set(status, []);
    for (const task of items) {
      const list = buckets.get(task.status);
      if (list) list.push(task);
      else buckets.set(task.status, [task]);
    }
    return [...buckets.entries()].filter(([, list]) => list.length > 0);
  }, [items, segment]);

  const waitingFor = (entry: (typeof queued)[number]) =>
    entry.state === "queued" && entry.podUrl !== connection.url
      ? ` · waiting for ${pods.find((saved) => saved.url === entry.podUrl)?.name ?? entry.podUrl}`
      : "";
  const failedQueued = queued.filter((entry) => entry.state === "failed").length;
  const activeFilterLabel = filter === "all" ? undefined : filter === "global" ? "Global" : projectById.get(filter)?.name;

  async function onRefresh() {
    setRefreshing(true);
    try { await load(); } finally { setRefreshing(false); }
  }

  function editDraft(text: string) {
    if (!text.trim()) pendingTask.clear();
    setDraft(text);
  }

  async function add(typed = draft) {
    const title = typed.trim();
    if (!title || addingNow.current || !paired) return;
    addingNow.current = true;
    setAdding(true);
    setAddError(undefined);
    try {
      const projectId = filter !== "all" && filter !== "global" ? filter : undefined;
      const id = pendingTask.for(title, priority, projectId, dispatchNow);
      const created = await pod.quickAdd({ id, title, priority, ...(projectId && { projectId }) }, { dispatch: dispatchNow });
      pendingTask.clear(id);
      setDraft("");
      setTaskSheet(false);
      if (!created) setNotice("Queued until your computer reconnects.");
      else if (created.dispatchError) setLoadError(`${created.task.key} created, but dispatch failed: ${created.dispatchError}`);
      else setNotice(created.dispatched ? `${created.task.key} dispatched` : `${created.task.key} added to backlog`);
      if (created) setReload((count) => count + 1);
    } catch (error) {
      setAddError(error);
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
        name,
        color: projectColor,
        ...(projectDescription.trim() && { description: projectDescription.trim() }),
      });
      setProjects((current) => [...current.filter((entry) => entry.id !== project.id), project]);
      setFilter(project.id);
      setProjectSheet(false);
      setProjectName("");
      setProjectDescription("");
    } catch (error) {
      setProjectError(error);
    } finally {
      setCreatingProject(false);
    }
  }

  const filterMenuItems: MenuItem[] = [
    { key: "all", label: "All projects", selected: filter === "all", onPress: () => setFilter("all") },
    { key: "global", label: "Global", selected: filter === "global", onPress: () => setFilter("global") },
    ...projects.map((project) => ({
      key: project.id,
      label: project.name,
      selected: filter === project.id,
      onPress: () => setFilter(project.id),
    })),
    {
      key: "__new_project__",
      label: "New project",
      icon: "plus",
      disabled: !live,
      onPress: () => {
        setProjectError(undefined);
        setProjectSheet(true);
      },
    },
  ];

  if (!paired) {
    return (
      <SafeAreaView style={[styles.safe, { backgroundColor: c.canvas }]} edges={["top", "left", "right"]}>
        <ScreenHeader title="Board" />
        <EmptyState
          icon="computer"
          title="Connect your computer"
          body="Open Settings › Computers › Add phone on your computer and scan the QR code or paste the link."
          actionLabel="Connect"
          onAction={() => router.push("/join")}
        />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: c.canvas }]} edges={["top", "left", "right"]}>
      <ScreenHeader
        title="Board"
        subtitle={activeFilterLabel}
        right={
          <>
            <IconButton
              icon="filter"
              accessibilityLabel="Filter by project"
              selected={filter !== "all"}
              onPress={() => setFilterMenu(true)}
            />
            <Button
              label="New task"
              tone="primary"
              size="sm"
              icon="plus"
              onPress={() => {
                setAddError(undefined);
                setTaskSheet(true);
              }}
            />
          </>
        }
      />

      <View style={styles.stripWrap}>
        <FilterStrip options={segmentOptions} value={segment} onChange={setSegment} scrollable />
      </View>

      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          live ? (
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => void onRefresh()}
              tintColor={c.subtle}
              colors={[c.accent]}
            />
          ) : undefined
        }
      >
        <View style={styles.inner}>
          {!live ? (
            <OfflineStrip
              computerName={activeComputerName}
              whatWorks="Saved tasks stay readable and new tasks queue until your computer reconnects."
              onRetry={() => {
                setRetryingConnection(true);
                void pod.refreshHealth().then(() => load()).finally(() => setRetryingConnection(false));
              }}
              retrying={retryingConnection}
              onSavedChats={() => router.push("/chat")}
              onSwitchComputer={() => router.push("/pods")}
            />
          ) : null}

          {activeFilterLabel ? (
            <View style={styles.filterBanner}>
              <Text variant="meta" tone="muted">
                Project: {activeFilterLabel}
              </Text>
              <Pressable accessibilityRole="button" hitSlop={8} onPress={() => setFilter("all")}>
                <Text variant="meta" weight="medium" tone="accent">
                  Show all
                </Text>
              </Pressable>
            </View>
          ) : null}

          {notice ? (
            <View style={styles.noticeRow}>
              <Text variant="meta" tone="ok" style={styles.flex1}>
                {notice}
              </Text>
              <Pressable accessibilityRole="button" accessibilityLabel="Dismiss" hitSlop={8} onPress={() => setNotice(undefined)}>
                <Icon name="close" size={14} color={c.subtle} />
              </Pressable>
            </View>
          ) : null}

          {loadError ? (
            <View style={styles.gutterPad}>
              <ErrorLine error={loadError} onRetry={() => void load()} onDismiss={() => setLoadError(undefined)} />
            </View>
          ) : null}

          {queued.length > 0 ? (
            <View style={[styles.queueBox, { backgroundColor: c.surface, borderRadius: radius.sm }]}>
              <View style={styles.queueHead}>
                <StatusDot tone={failedQueued ? "danger" : "warn"} size={7} />
                <Text variant="meta" weight="medium" style={styles.flex1}>
                  {queued.length} task{queued.length === 1 ? "" : "s"} waiting to send
                </Text>
              </View>
              {queued.map((entry) => (
                <Text key={entry.id} variant="caption" tone={entry.state === "failed" ? "danger" : "muted"} numberOfLines={2}>
                  {entry.title}
                  {entry.error ? ` · ${entry.error}` : waitingFor(entry)}
                </Text>
              ))}
              {failedQueued ? (
                <View style={styles.queueActions}>
                  <Button label="Retry failed" size="sm" tone="danger" onPress={() => pod.retryFailedQueued()} />
                  <Button label="Clear failed" size="sm" tone="ghost" onPress={() => pod.clearFailedQueued()} />
                </View>
              ) : null}
            </View>
          ) : null}

          {loading ? (
            <DelayedSpinner />
          ) : items.length === 0 ? (
            <EmptyState
              icon="board"
              title={segment === "needs" ? "Nothing needs you" : "No tasks here"}
              body={segment === "active" ? "Add a task and dispatch it to an agent." : undefined}
              actionLabel={segment === "active" || segment === "backlog" ? "New task" : undefined}
              onAction={segment === "active" || segment === "backlog" ? () => setTaskSheet(true) : undefined}
            />
          ) : (
            grouped.map(([status, list]) => (
              <Section key={status} title={TASK_STATUS_LABEL[status]} detail={String(list.length)}>
                {list.map((task) => (
                  <TaskRow
                    key={task.id}
                    task={task}
                    project={task.projectId ? projectById.get(task.projectId) : undefined}
                    onPress={() => router.push(`/task/${task.id}`)}
                  />
                ))}
              </Section>
            ))
          )}
        </View>
      </ScrollView>

      <Menu open={filterMenu} onClose={() => setFilterMenu(false)} title="Project" items={filterMenuItems} />

      <Sheet
        open={taskSheet}
        onClose={() => setTaskSheet(false)}
        title="New task"
        footer={
          <Button
            label={dispatchNow ? "Add and dispatch" : "Add to backlog"}
            tone="primary"
            fullWidth
            loading={adding}
            disabled={!draft.trim() || mic.recording || mic.working}
            onPress={() => void add()}
          />
        }
      >
        <View style={styles.sheetRow}>
          <Field
            value={draft}
            onChangeText={editDraft}
            maxLength={300}
            placeholder="What needs to be done?"
            accessibilityLabel="Task title"
            returnKeyType="done"
            autoFocus
            onSubmitEditing={(e) => void add(e.nativeEvent.text)}
            containerStyle={styles.flex1}
          />
          <MicButton recording={mic.recording} disabled={mic.working || mic.otherBusy || !live} onPress={() => void mic.toggle()} />
        </View>
        <DictationStrip state={mic} />

        <View style={styles.sheetGroup}>
          <Text variant="meta" weight="medium" tone="muted">
            Priority
          </Text>
          <FilterStrip
            options={QUICK_PRIORITIES}
            value={priority}
            onChange={setPriority}
            style={styles.noPad}
          />
        </View>

        <View style={styles.sheetGroup}>
          <Text variant="meta" weight="medium" tone="muted">
            When added
          </Text>
          <FilterStrip
            options={[
              { value: "dispatch", label: "Dispatch now" },
              { value: "backlog", label: "Backlog only" },
            ]}
            value={dispatchNow ? "dispatch" : "backlog"}
            onChange={(next) => setDispatchNow(next === "dispatch")}
            style={styles.noPad}
          />
        </View>

        <ErrorLine error={addError} />
      </Sheet>

      <Sheet
        open={projectSheet}
        onClose={() => setProjectSheet(false)}
        title="New project"
        footer={
          <Button
            label="Create project"
            tone="primary"
            fullWidth
            loading={creatingProject}
            disabled={!projectName.trim()}
            onPress={() => void createProject()}
          />
        }
      >
        <Field
          label="Name"
          placeholder="Storefront, Ops, Support…"
          value={projectName}
          onChangeText={setProjectName}
          maxLength={80}
          autoFocus
        />
        <Field
          label="Description"
          placeholder="Optional"
          value={projectDescription}
          onChangeText={setProjectDescription}
          maxLength={2000}
          multiline
        />
        <View style={styles.sheetGroup}>
          <Text variant="meta" weight="medium" tone="muted">
            Color
          </Text>
          <View style={styles.colorRow}>
            {PROJECT_COLORS.map((color) => (
              <Pressable
                key={color}
                accessibilityRole="button"
                accessibilityLabel={`Color ${color}`}
                accessibilityState={{ selected: projectColor === color }}
                onPress={() => setProjectColor(color)}
                style={[
                  styles.colorDot,
                  {
                    backgroundColor: color,
                    borderColor: projectColor === color ? c.text : "transparent",
                  },
                ]}
              />
            ))}
          </View>
        </View>
        <ErrorLine error={projectError} />
      </Sheet>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
  stripWrap: {
    paddingBottom: space.sm,
  },
  scrollContent: {
    paddingBottom: space.xxl,
  },
  inner: {
    width: "100%",
    maxWidth: layout.maxContentWidth,
    alignSelf: "center",
    gap: space.md,
  },
  gutterPad: {
    paddingHorizontal: space.gutter,
  },
  filterBanner: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: space.gutter,
  },
  noticeRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: space.gutter,
  },
  queueBox: {
    marginHorizontal: space.gutter,
    padding: space.md,
    gap: space.xs,
  },
  queueHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  queueActions: {
    flexDirection: "row",
    gap: space.sm,
    paddingTop: space.xs,
  },
  sheetRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  sheetGroup: {
    gap: space.xs,
  },
  noPad: {
    paddingHorizontal: 0,
  },
  flex1: {
    flex: 1,
  },
  colorRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 10,
  },
  colorDot: {
    width: 30,
    height: 30,
    borderRadius: 15,
    borderWidth: 2.5,
  },
});
