import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Archive, ArrowRight, Columns3, CornerDownLeft, FolderPlus, LayoutGrid, Pencil, Plus, Rows3, Search, Terminal, Timer, X } from "lucide-react";
import { type ProjectId, type Task } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { cx, EmptyState, Kbd, Pill, RoleAvatar, Segmented, Spinner, useAction, ViewHeader } from "../components/ui";
import { TaskDetailDrawer } from "../components/TaskDetailDrawer";
import { ProjectBadge, ProjectPicker, ProjectSelect } from "../components/ProjectPicker";
import { PriorityIcon, PRPills, StatusIcon } from "../components/TaskGlyphs";
import { clearSendId, clearSentDraft, sendIdFor, useDraft } from "../lib/drafts";
import { isWaiting, taskWaiting, type Waiting } from "../lib/attention";
import { WaitingPill } from "../components/WaitingPill";
import { runningTaskIds, unreadTaskIds } from "../lib/task-badges";
import { t3PhaseByTask, type T3WatchPhase } from "../lib/t3-watches";
import { age, isEditing, matchesProject, projectById, sortTasks, taskSearch, taskStatuses } from "../lib/presentation";
import { activeStatuses, useHelmStore, type HelmState, type HistoryStatus } from "../store/useHelmStore";

type Collection = "active" | HistoryStatus;

/** Shipped and Archived only grow, so they render this many rows at a time. */
const HISTORY_PAGE = 100;

/**
 * Active tasks in the current project lens waiting on a secret request,
 * as a sorted space-joined id string (a primitive, so unrelated store updates don't re-render).
 */
export function selectWaitingTaskIds(state: Pick<HelmState, "tasks" | "secretRequests" | "activeProjectId">): string {
  if (!state.secretRequests.some((item) => item.status === "pending")) return "";
  return state.tasks.filter((task) => matchesProject(task.projectId, state.activeProjectId) && isWaiting(taskWaiting(state, task)))
    .map((task) => task.id).sort().join(" ");
}

/** Calm "Running" marker shared by board cards and list rows. */
function RunningBadge() {
  return <span className="flex shrink-0 items-center gap-1 text-2xs text-info"><span className="size-1.5 animate-pulse rounded-full bg-info" />Running</span>;
}

/**
 * T3 Code status next to the Running marker: T3 work can keep going (or need input) after Helm's own
 * run has finished. Completed / stopped T3 work is shown quietly in the chips instead.
 */
function T3StatusBadge({ phase }: { phase?: T3WatchPhase }) {
  if (phase === "running") return <span data-task-t3="running" title="Running in T3 Code"
    className="flex shrink-0 items-center gap-1 text-2xs text-info"><span className="size-1.5 animate-pulse rounded-full bg-info" />T3 running</span>;
  if (phase === "waiting_input") return <span data-task-t3="waiting_input" title="T3 Code is waiting for input"
    className="flex shrink-0 items-center gap-1 text-2xs text-warn"><span className="size-1.5 rounded-full bg-warn" />T3 input</span>;
  if (phase === "failed") return <span data-task-t3="failed" title="T3 Code run failed"
    className="flex shrink-0 items-center gap-1 text-2xs text-bad">T3 failed</span>;
  return null;
}

/** Runs for every card on every store write (a reply streaming in any chat too), so it only does lookups. */
function useTaskMeta(task: Task) {
  return useHelmStore(useShallow((state) => ({
    allProjects: state.activeProjectId === null,
    role: state.roles.find((item) => item.id === task.ownerRoleId),
    running: runningTaskIds(state.runs).has(task.id),
    unread: unreadTaskIds(state.threads).has(task.id),
    // Primitives (not arrays) so unrelated store updates keep this selector shallow-equal.
    waitingSecrets: taskWaiting(state, task).secrets,
    t3Phase: t3PhaseByTask(state).get(task.id),
  })));
}

function TaskChips({ task, allProjects, t3Phase }: { task: Task; allProjects: boolean; t3Phase?: T3WatchPhase }) {
  const pr = task.pr;
  const chips = [
    allProjects && task.projectId && <ProjectBadge key="project" projectId={task.projectId} />,
    (t3Phase === "completed" || t3Phase === "cancelled" || t3Phase === "timed_out") &&
      <span key="t3" data-task-t3-chip={t3Phase} title={t3Phase === "completed" ? "Linked T3 Code thread is done" : t3Phase === "cancelled" ? "Linked T3 Code thread stopped" : "Helm stopped watching the T3 Code thread"}>
        <Pill tone="quiet"><Terminal size={10} />T3</Pill></span>,
    pr && <PRPills key="pr" pr={pr} compact />,
    task.dueAt && <Pill key="sla" tone="warn"><Timer size={11} />SLA {new Date(task.dueAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</Pill>,
    ...(!pr ? task.labels.slice(0, 1).map((label) => <Pill key={label}>{label}</Pill>) : []),
  ].filter(Boolean);
  return chips.length ? <>{chips}</> : null;
}

interface TaskItemProps {
  task: Task;
  /** `age(task.updatedAt)`, a prop so a memoised item renders again once its text changes. */
  updated: string;
  onOpen: (id: Task["id"]) => void;
}

const TaskCard = memo(function TaskCard({ task, updated, onOpen }: TaskItemProps) {
  const { allProjects, role, unread, running, waitingSecrets, t3Phase } = useTaskMeta(task);
  const waiting: Waiting = { secrets: waitingSecrets };
  const blocked = isWaiting(waiting);
  return <button type="button" onClick={() => onOpen(task.id)} data-task={task.id} data-waiting={blocked || undefined}
    className={cx("group flex w-full flex-col gap-2 rounded-lg border p-3 text-left shadow-card transition-[border-color,background,transform] duration-100 hover:bg-raised active:scale-[0.995]",
      blocked ? "border-warn/50 bg-surface hover:border-warn/70" : "border-line bg-surface hover:border-line-2")}>
    <span className="flex items-center gap-2">
      <span className="font-mono text-2xs text-fg-3 tnum">{task.key}</span>
      {unread && <span className="size-1.5 rounded-full bg-info" aria-label="Unread reply" />}
      <span className="ml-auto flex items-center gap-1.5">
        {running && <RunningBadge />}
        <T3StatusBadge phase={t3Phase} />
        <PriorityIcon priority={task.priority} size={13} />
      </span>
    </span>
    <span className="line-clamp-2 text-[13px] leading-[18px] font-medium text-fg">{task.title}</span>
    {blocked && <span className="flex"><WaitingPill waiting={waiting} /></span>}
    <span className="flex flex-wrap items-center gap-1 empty:hidden"><TaskChips task={task} allProjects={allProjects} t3Phase={t3Phase} /></span>
    <span className="flex items-center gap-1.5 text-2xs text-fg-3">
      {role ? <><RoleAvatar slug={role.slug} size="sm" /><span className="truncate">Helm</span></> : <span className="truncate">Unassigned</span>}
      <span className="ml-auto shrink-0 tnum">{updated}</span>
    </span>
  </button>;
});

const TaskRow = memo(function TaskRow({ task, updated, onOpen }: TaskItemProps) {
  const { allProjects, role, unread, running, waitingSecrets, t3Phase } = useTaskMeta(task);
  const waiting: Waiting = { secrets: waitingSecrets };
  const blocked = isWaiting(waiting);
  return <button type="button" onClick={() => onOpen(task.id)} data-task={task.id} data-waiting={blocked || undefined}
    className={cx("group flex h-10 w-full items-center gap-3 border-b border-line px-5 text-left transition-colors hover:bg-hover",
      blocked && "bg-warn/5 shadow-[inset_2px_0_0_var(--c-warn)]")}>
    <PriorityIcon priority={task.priority} size={13} />
    <span className="w-[62px] shrink-0 font-mono text-2xs text-fg-3 tnum">{task.key}</span>
    <StatusIcon status={task.status} size={13} />
    <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-fg">{task.title}</span>
    {unread && <span className="size-1.5 shrink-0 rounded-full bg-info" aria-label="Unread reply" />}
    {running && <RunningBadge />}
    <T3StatusBadge phase={t3Phase} />
    {/* Always visible — never folded into the lg-only chip cluster. */}
    <WaitingPill waiting={waiting} />
    <span className="hidden shrink-0 items-center gap-1 lg:flex"><TaskChips task={task} allProjects={allProjects} t3Phase={t3Phase} /></span>
    {role && <span title="Helm"><RoleAvatar slug={role.slug} size="sm" /></span>}
    <span className="w-14 shrink-0 text-right text-2xs text-fg-3 tnum">{updated}</span>
  </button>;
});

const QUICK_ADD_DRAFT = "board.quickAdd";

export function BoardView({ addFocus }: { addFocus: number }) {
  const state = useHelmStore(useShallow((store) => ({
    activeProjectId: store.activeProjectId, projects: store.projects, tasks: store.tasks, taskId: store.taskId, openTask: store.openTask, threads: store.threads, roles: store.roles,
    counts: store.counts, history: store.history, loadHistory: store.loadHistory, getCounts: store.getCounts,
    session: store.session, quickAdd: store.quickAdd, openProjectModal: store.openProjectModal,
  })));
  const { activeProjectId, projects, tasks, taskId, openTask, threads, roles, counts, history, loadHistory, getCounts, session, openProjectModal } = state;
  const [view, setView] = useState<"board" | "list">(() => {
    try { return localStorage.getItem("helm.board.view") === "list" ? "list" : "board"; } catch { return "board"; }
  });
  const [collection, setCollection] = useState<Collection>("active");
  // One limit per list, kept when switching between them so a saved scroll position still has its rows.
  const [limits, setLimits] = useState<Record<HistoryStatus, number>>({ shipped: HISTORY_PAGE, archived: HISTORY_PAGE });
  const [title, setTitle] = useDraft(QUICK_ADD_DRAFT);
  // Quick Add files into the active project by default; the dropdown can retarget it (Global or another project).
  const [quickProject, setQuickProject] = useState<ProjectId | null>(activeProjectId);
  useEffect(() => { setQuickProject(activeProjectId); }, [activeProjectId]);
  const activeProject = projectById(projects, activeProjectId ?? undefined);
  /** Quick add either dispatches to an agent right away or files the task in Backlog without waking anyone. */
  const [addMode, setAddMode] = useState<"dispatch" | "backlog">("dispatch");
  const [filter, setFilter] = useDraft("board.filter");
  /** Quick filter: only active tasks waiting on a secret request. */
  const [waitingOnly, setWaitingOnly] = useState(false);
  const waitingIdList = useHelmStore(selectWaitingTaskIds);
  const waitingIds = useMemo(() => new Set(waitingIdList ? waitingIdList.split(" ") : []), [waitingIdList]);
  const waitingCount = waitingIds.size;
  const [historyError, setHistoryError] = useState("");
  const quick = useRef<HTMLTextAreaElement>(null);
  const quickForm = useRef<HTMLFormElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const positions = useRef<Partial<Record<string, { x: number; y: number }>>>({});
  const action = useAction();
  const scrollKey = `${collection}:${view}`;

  useEffect(() => { try { localStorage.setItem("helm.board.view", view); } catch { /* storage may be disabled */ } }, [view]);
  useEffect(() => { if (addFocus) { setAddMode("dispatch"); quick.current?.focus(); } }, [addFocus]);
  // Auto-grow Quick Add with its content (a restored draft too); `max-h-40` caps it and scrolls beyond that.
  useLayoutEffect(() => {
    const field = quick.current;
    if (!field) return;
    field.style.height = title ? "auto" : "";
    if (title) field.style.height = `${field.scrollHeight}px`;
  }, [title]);
  const startAdd = (mode: "dispatch" | "backlog") => { setAddMode(mode); quick.current?.focus(); };
  useEffect(() => { void getCounts().catch(() => {}); }, [session, getCounts]);
  useEffect(() => {
    if (collection === "active" || history[collection]) return;
    let cancelled = false;
    setHistoryError("");
    void loadHistory(collection).catch((error: Error) => { if (!cancelled) setHistoryError(error.message); });
    return () => { cancelled = true; };
  }, [collection, history, session, loadHistory]);
  useLayoutEffect(() => {
    const saved = positions.current[scrollKey];
    scroll.current?.scrollTo(saved?.x ?? 0, saved?.y ?? 0);
  }, [scrollKey, history]);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (isEditing(event.target) || event.metaKey || event.ctrlKey || event.altKey || useHelmStore.getState().taskId || document.querySelector("dialog[open]")) return;
      // `C` (new task) is global — see AppShell.
      if (event.key === "/") { event.preventDefault(); document.getElementById("board-filter")?.focus(); }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, []);

  // Keeps "5m ago" current while nothing else renders the Board (a pop-out window has no clock of its own).
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((count) => count + 1), 30_000);
    return () => clearInterval(timer);
  }, []);

  const remember = useCallback(() => {
    if (scroll.current) positions.current[scrollKey] = { x: scroll.current.scrollLeft, y: scroll.current.scrollTop };
  }, [scrollKey]);
  const switchCollection = (next: Collection) => { remember(); setCollection(next); };
  const groups = useMemo(() => {
    const statuses = collection === "active" ? activeStatuses : [collection];
    const visible = collection === "active" ? tasks : history[collection] ?? [];
    const onlyWaiting = waitingOnly && collection === "active";
    return statuses.map((status) => ({
      status,
      tasks: visible.filter((task) => task.status === status && matchesProject(task.projectId, activeProjectId) && (!filter.trim() || taskSearch(task, filter))
        && (!onlyWaiting || waitingIds.has(task.id))).sort(sortTasks),
    }));
  }, [collection, activeProjectId, history, tasks, filter, waitingOnly, waitingIds]);
  const ordered = groups.flatMap((group) => group.tasks);
  const lensTotal = tasks.filter((task) => matchesProject(task.projectId, activeProjectId)).length;
  const attention = threads.filter((item) => item.kind === "task_thread" && item.taskId && item.unreadCount > 0)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).flatMap((thread) => {
      const task = tasks.find((item) => item.id === thread.taskId);
      return task && matchesProject(task.projectId, activeProjectId) ? [{ task, thread }] : [];
    });
  const open = useCallback((id: Task["id"]) => { remember(); openTask(id); }, [remember, openTask]);
  const navigateDetail = (direction: number) => {
    const current = ordered.findIndex((task) => task.id === taskId);
    const other = ordered[current + direction];
    if (current >= 0 && other) openTask(other.id);
  };
  const list = view === "list" || collection !== "active";
  const waitingFilter = waitingOnly && collection === "active";
  const filtering = !!filter.trim() || waitingFilter;
  const collectionTotal = collection === "active" ? lensTotal : (history[collection] ?? []).filter((task) => matchesProject(task.projectId, activeProjectId)).length;
  const noMatches = filtering && collectionTotal > 0 && ordered.length === 0;
  const recentWork = activeProject ? threads.filter(t => t.handoff?.projectId === activeProject.id)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 5) : [];
  const clearFilters = () => { setFilter(""); setWaitingOnly(false); };
  const loadingHistory = collection !== "active" && !history[collection];

  // `relative`: the task sheet docks inside the Board, so the sidebar and every other section stay usable.
  return <div className="relative flex min-h-0 flex-1 flex-col">
    <ViewHeader title="Board" icon={LayoutGrid}>
      <label className="relative block">
        <Search size={13} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-3" />
        <input id="board-filter" aria-label="Filter tasks" className="field h-7 w-32 pr-7 pl-7 text-sm transition-[width] focus:w-52 md:w-52" placeholder="Filter tasks" value={filter}
          onChange={(event) => setFilter(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape") { setFilter(""); event.currentTarget.blur(); } }} />
        {filter ? <button type="button" aria-label="Clear filter" onClick={() => setFilter("")} className="absolute top-1/2 right-1.5 -translate-y-1/2 text-fg-3 hover:text-fg"><X size={12} /></button>
          : <span className="pointer-events-none absolute top-1/2 right-1.5 -translate-y-1/2"><Kbd>/</Kbd></span>}
      </label>
      <div role="group" aria-label="Project" className="flex items-center gap-1">
        <ProjectPicker />
        {activeProject && <button type="button" className="icon-btn size-7" title={`Edit ${activeProject.name}`} aria-label={`Edit project ${activeProject.name}`}
          onClick={() => openProjectModal({ mode: "edit", id: activeProject.id })}><Pencil size={13} /></button>}
        <button type="button" className="btn btn-ghost h-7 px-2 text-xs" title="New project" aria-label="New project"
          onClick={() => openProjectModal({ mode: "create" })}><FolderPlus size={13} /> Project</button>
      </div>
      <Segmented label="Layout" value={view} onChange={(next) => { remember(); setView(next); }} options={[
        { value: "board", label: <Columns3 size={13} />, title: "Board" },
        { value: "list", label: <Rows3 size={13} />, title: "List" },
      ]} />
      <button className="btn btn-primary" onClick={() => startAdd("dispatch")} title="New task (C)"><Plus size={13} strokeWidth={2.2} /> New task <span className="ml-0.5 rounded-[3px] bg-primary-ink/10 px-1 text-2xs opacity-70">C</span></button>
    </ViewHeader>

    <div className="flex shrink-0 flex-col gap-3 px-5 pt-4 pb-3">
      {recentWork.length > 0 && <nav aria-label="Recent project work" className="flex items-center gap-2 overflow-x-auto">
        <span className="shrink-0 text-xs text-fg-3">Recent work</span>
        {recentWork.map(t => <button key={t.id} type="button" className="btn btn-ghost h-7 max-w-56 shrink-0 text-xs"
          title={t.title} onClick={() => useHelmStore.getState().openThread(t.id)}><span className="truncate">{t.title}</span></button>)}
      </nav>}
      <div className="flex items-center gap-3">
        <form ref={quickForm} className="group flex min-h-9 min-w-0 flex-1 items-start gap-2.5 rounded-lg border border-line bg-surface px-3 py-[5px] shadow-card transition-[border-color,box-shadow] focus-within:border-line-2 focus-within:shadow-[0_0_0_3px_var(--c-line)]"
          onSubmit={(event) => {
            event.preventDefault();
            const value = title.trim();
            if (!value) return;
            const id = sendIdFor(QUICK_ADD_DRAFT, "task", [value, quickProject, addMode]);
            void action.run(async () => {
              await state.quickAdd(value, { projectId: quickProject, dispatch: addMode === "dispatch", id });
              clearSendId(QUICK_ADD_DRAFT, id);
              clearSentDraft(QUICK_ADD_DRAFT, title);
              switchCollection("active");
            });
          }}>
          <span className="grid h-6 shrink-0 place-items-center">{action.busy ? <Spinner size={14} /> : <Plus size={14} className="text-fg-3" />}</span>
          <textarea ref={quick} rows={1} value={title} aria-label="New task"
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") { event.currentTarget.blur(); return; }
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); quickForm.current?.requestSubmit(); }
            }}
            placeholder="Describe what you want done — Helm titles it, writes the brief, and starts working…" disabled={action.busy}
            className="max-h-40 min-h-6 min-w-0 flex-1 resize-none overflow-y-auto bg-transparent py-[2px] text-base leading-5 text-fg outline-none placeholder:text-fg-3" />
          <span className={cx("hidden h-6 shrink-0 items-center gap-1.5 text-2xs text-fg-3 transition-opacity sm:flex", title.trim() ? "opacity-100" : "opacity-0 group-focus-within:opacity-100")}>
            <Kbd><CornerDownLeft size={10} /></Kbd> {addMode === "dispatch" ? `create & dispatch${!roles.length ? " (no agents yet)" : ""}` : "add to backlog"}
          </span>
          {projects.length > 0 && <ProjectSelect label="New task project" value={quickProject} onChange={setQuickProject} disabled={action.busy}
            className="h-6 max-w-[150px] shrink-0 border-transparent bg-transparent text-xs text-fg-3 hover:border-line hover:text-fg-2" />}
          <div className="flex h-6 shrink-0 items-center"><Segmented label="When created" size="sm" value={addMode} onChange={(mode) => { setAddMode(mode); quick.current?.focus(); }} options={[
            { value: "dispatch", label: "Dispatch", title: "Create in Working and wake the owner agent" },
            { value: "backlog", label: "Backlog", title: "File in Backlog without waking an agent" },
          ]} /></div>
        </form>
        {collection === "active" && (waitingCount > 0 || waitingOnly) && <button type="button" aria-pressed={waitingOnly} onClick={() => setWaitingOnly(!waitingOnly)}
          title={waitingOnly ? "Show all tasks" : "Only tasks waiting on your input"}
          className={cx("btn h-7 shrink-0 px-2.5 text-xs", waitingOnly ? "border-warn/50 bg-warn/10 text-warn hover:bg-warn/15" : "btn-ghost text-fg-2")}>
          <span className={cx("size-1.5 rounded-full", waitingCount ? "bg-warn" : "bg-fg-3")} />Waiting<span className="tnum">· {waitingCount}</span>
        </button>}
        <Segmented label="Collection" value={collection} onChange={switchCollection} options={[
          { value: "active", label: "Active", count: lensTotal },
          { value: "shipped", label: "Shipped", count: counts.shipped },
          { value: "archived", label: "Archived", count: counts.archived },
        ]} />
      </div>

      {attention.length > 0 && collection === "active" && <section aria-labelledby="attention-heading" className="flex flex-col gap-2">
        <h2 id="attention-heading" className="flex items-center gap-2 section-title">
          <span className="size-1.5 rounded-full bg-info" />Needs your attention<span className="tnum text-fg-3">{attention.length}</span>
        </h2>
        <div className="-mx-5 flex gap-2 overflow-x-auto px-5 pb-1">
          {attention.map(({ task, thread }) => <button key={thread.id} onClick={() => open(task.id)}
            className="group flex w-[280px] shrink-0 items-start gap-2.5 rounded-lg border border-line bg-surface px-3 py-2.5 text-left shadow-card transition-colors hover:border-line-2 hover:bg-raised">
            <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-info" />
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-2"><span className="shrink-0 font-mono text-2xs whitespace-nowrap text-fg-3">{task.key}</span>
                <span className="truncate text-[13px] font-medium text-fg">{task.title}</span></span>
              <span className="mt-0.5 block truncate text-xs text-fg-3 tnum">{thread.unreadCount} new {thread.unreadCount === 1 ? "reply" : "replies"} · {taskStatuses[task.status]} · {age(thread.updatedAt)}</span>
            </span>
            <ArrowRight size={13} className="mt-1 shrink-0 text-fg-3 opacity-0 transition-opacity group-hover:opacity-100" />
          </button>)}
        </div>
      </section>}
    </div>

    <div ref={scroll} className={cx("min-h-0 flex-1", list ? "overflow-y-auto" : "overflow-auto")}>
      {loadingHistory ? historyError
        ? <EmptyState icon={Archive} title={`Couldn’t load ${taskStatuses[collection].toLowerCase()} tasks`}>{historyError}</EmptyState>
        : <div className="grid h-40 place-items-center"><Spinner /></div>
        : collection === "active" && lensTotal === 0 && !filter
          ? <EmptyState icon={LayoutGrid} title={activeProject ? `No tasks in ${activeProject.name} yet` : "No tasks yet"}
            action={<button className="btn btn-primary" onClick={() => quick.current?.focus()}><Plus size={13} /> Create a task</button>}>
            Describe a bug, feature, or ops issue above. Helm files it and dispatches it to the right agent right away.
          </EmptyState>
          : noMatches
            ? waitingFilter && waitingCount === 0 && !filter.trim()
              ? <EmptyState icon={LayoutGrid} title="No tasks waiting on you"
                action={<button className="btn" onClick={() => setWaitingOnly(false)}>Show all tasks</button>}>
                Every secret request in this lens has been handled.
              </EmptyState>
              : <EmptyState icon={Search} title={filter.trim() ? `No tasks match “${filter.trim()}”` : "No tasks match these filters"}
                action={<button className="btn" onClick={clearFilters}><X size={13} /> Clear filters</button>}>
                {waitingFilter ? "Only tasks waiting on you are shown. " : ""}Try a different word, a task key like T-42, or a label.
              </EmptyState>
          : list
            ? <div className="pb-10">{groups.map(({ status, tasks: visible }) => (collection !== "active" || visible.length > 0 || !filtering) && <section key={status} aria-label={taskStatuses[status]}>
              <header className="sticky top-0 z-[1] flex h-9 items-center gap-2 border-y border-line bg-rail px-5">
                <StatusIcon status={status} size={13} /><h2 className="text-sm font-medium text-fg">{taskStatuses[status]}</h2>
                <span className="text-xs text-fg-3 tnum">{visible.length}</span>
              </header>
              {(collection === "active" ? visible : visible.slice(0, limits[collection])).map((task) => <TaskRow key={task.id} task={task} updated={age(task.updatedAt)} onOpen={open} />)}
              {collection !== "active" && visible.length > limits[collection] && <div className="px-2 pt-2">
                <button type="button" className="btn btn-ghost w-full text-xs"
                  onClick={() => setLimits({ ...limits, [collection]: limits[collection] + HISTORY_PAGE })}>Show more tasks</button>
              </div>}
              {!visible.length && <p className="px-5 py-3 text-sm text-fg-3">{filtering ? "No matches" : collection === "active" ? "Nothing here" : `No ${taskStatuses[status].toLowerCase()} tasks`}</p>}
            </section>)}</div>
            : <div className="flex h-full min-w-max gap-3 px-5 pb-5">
              {groups.map(({ status, tasks: visible }) => <section key={status} aria-label={taskStatuses[status]}
                className="flex h-full w-[288px] shrink-0 flex-col rounded-xl border border-line bg-[color-mix(in_srgb,var(--c-rail)_70%,transparent)]">
                <header className="flex h-10 shrink-0 items-center gap-2 px-3">
                  <StatusIcon status={status} /><h2 className="text-[13px] font-medium text-fg">{taskStatuses[status]}</h2>
                  <span className="text-xs text-fg-3 tnum">{visible.length}</span>
                  {status === "backlog" && <button className="icon-btn ml-auto size-6" title="Add to Backlog (no agent is woken)" aria-label="Add a task to Backlog" onClick={() => startAdd("backlog")}><Plus size={13} /></button>}
                </header>
                <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
                  {visible.map((task) => <TaskCard key={task.id} task={task} updated={age(task.updatedAt)} onOpen={open} />)}
                  {!visible.length && <div className="grid h-20 place-items-center rounded-lg border border-dashed border-line text-xs text-fg-3">{filtering ? "No matches" : "No tasks"}</div>}
                </div>
              </section>)}
            </div>}
    </div>

    {taskId && <TaskDetailDrawer key={taskId} id={taskId} initial={ordered.find((task) => task.id === taskId) ?? tasks.find((task) => task.id === taskId)}
      onClose={() => {
        openTask();
        requestAnimationFrame(() => {
          const saved = positions.current[scrollKey];
          if (saved) scroll.current?.scrollTo(saved.x, saved.y);
        });
      }} onNavigate={navigateDetail} canPrev={ordered.findIndex((task) => task.id === taskId) > 0}
      canNext={ordered.some((task, index) => task.id === taskId && index < ordered.length - 1)} />}
  </div>;
}

