import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Archive, ArrowRight, Check, Columns3, CornerDownLeft, Filter, LayoutGrid, Plus, Rows3, Search, Terminal, Timer, X } from "lucide-react";
import { isTerminalRunStatus, TaskPriority, type Task, type TaskStatus } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { cx, EmptyState, Kbd, Pill, RoleAvatar, Segmented, Spinner, useAction, useDismiss, ViewHeader } from "../components/ui";
import { TaskDetailDrawer } from "../components/TaskDetailDrawer";
import { ProjectBadge } from "../components/ProjectPicker";
import { PriorityIcon, PRPills, StatusIcon } from "../components/TaskGlyphs";
import { TaskStatusMenu } from "../components/TaskStatusMenu";
import { useIsDeveloperMode } from "../lib/dev-mode";
import { clearSendId, clearSentDraft, sendIdFor, useDraft } from "../lib/drafts";
import { isWaiting, taskWaiting, type Waiting } from "../lib/attention";
import { WaitingPill } from "../components/WaitingPill";
import { runningTaskIds, unreadTaskIds } from "../lib/task-badges";
import { t3PhaseByTask, type T3WatchPhase } from "../lib/t3-watches";
import { activeProjects, age, isEditing, sortTasks, taskSearch, taskStatuses, textLabel } from "../lib/presentation";
import { runPause } from "../lib/run-place";
import { activeStatuses, useHelmStore, type HelmState, type HistoryStatus } from "../store/useHelmStore";

type Collection = "active" | HistoryStatus;

/** Shipped and Archived only grow, so they render this many rows at a time. */
const HISTORY_PAGE = 100;

/**
 * Active tasks waiting on a secret request, as a sorted space-joined id string
 * (a primitive, so unrelated store updates don't re-render).
 */
export function selectWaitingTaskIds(state: Pick<HelmState, "tasks" | "secretRequests">): string {
  if (!state.secretRequests.some((item) => item.status === "pending")) return "";
  return state.tasks.filter((task) => isWaiting(taskWaiting(state, task)))
    .map((task) => task.id).sort().join(" ");
}

/** Calm "Working" or amber "Waiting" marker shared by board cards and list rows. */
function RunningBadge({ waitingComputer }: { waitingComputer?: string }) {
  if (waitingComputer) {
    return <span data-task-waiting-computer className="flex shrink-0 items-center gap-1 text-2xs text-warn"><span className="size-1.5 rounded-full bg-warn" />Waiting for {waitingComputer}</span>;
  }
  return <span className="flex shrink-0 items-center gap-1 text-2xs text-info"><span className="size-1.5 animate-pulse rounded-full bg-info" />Working</span>;
}

/**
 * T3 Code status next to the Running marker: T3 work can keep going (or need input) after Helm's own
 * run has finished. Completed / stopped T3 work is shown quietly in the chips instead.
 */
function T3StatusBadge({ phase }: { phase?: T3WatchPhase }) {
  const developerMode = useIsDeveloperMode();
  if (!developerMode) return null;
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
  return useHelmStore(useShallow((state) => {
    const running = runningTaskIds(state.runs).has(task.id);
    const liveRun = running ? state.runs.find((run) => run.taskId === task.id && !isTerminalRunStatus(run.status)) : undefined;
    const pause = liveRun ? runPause(state, liveRun) : undefined;
    return {
      role: state.roles.find((item) => item.id === task.ownerRoleId),
      running,
      waitingComputer: pause ? (pause.computer ?? "computer") : undefined,
      unread: unreadTaskIds(state.threads).has(task.id),
      // Primitives (not arrays) so unrelated store updates keep this selector shallow-equal.
      waitingSecrets: taskWaiting(state, task).secrets,
      t3Phase: t3PhaseByTask(state).get(task.id),
    };
  }));
}

function TaskChips({ task, t3Phase, developerMode }: { task: Task; t3Phase?: T3WatchPhase; developerMode: boolean }) {
  const pr = task.pr;
  const showPr = developerMode && Boolean(pr);
  const chips = [
    task.projectId && <ProjectBadge key="project" projectId={task.projectId} />,
    developerMode && (t3Phase === "completed" || t3Phase === "cancelled" || t3Phase === "timed_out") &&
      <span key="t3" data-task-t3-chip={t3Phase} title={t3Phase === "completed" ? "Linked T3 Code thread is done" : t3Phase === "cancelled" ? "Linked T3 Code thread stopped" : "Helm stopped watching the T3 Code thread"}>
        <Pill tone="quiet"><Terminal size={10} />T3</Pill></span>,
    showPr && pr && <PRPills key="pr" pr={pr} compact />,
    task.dueAt && <Pill key="sla" tone="warn"><Timer size={11} />SLA {new Date(task.dueAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</Pill>,
    ...(!showPr ? task.labels.slice(0, 1).map((label) => <Pill key={label}>{label}</Pill>) : []),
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
  const { role, unread, running, waitingComputer, waitingSecrets, t3Phase } = useTaskMeta(task);
  const developerMode = useIsDeveloperMode();
  const waiting: Waiting = { secrets: waitingSecrets };
  const blocked = isWaiting(waiting);
  return <div data-task={task.id} data-waiting={blocked || undefined} onClick={() => onOpen(task.id)}
    className={cx("group relative flex w-full cursor-pointer flex-col rounded-lg border text-left shadow-card transition-[border-color,background,transform] duration-100 hover:bg-raised active:scale-[0.995]",
      blocked ? "border-warn/50 bg-surface hover:border-warn/70" : "border-line bg-surface hover:border-line-2")}>
    <TaskStatusMenu task={task} size={13} className="absolute top-2 left-2 z-10" />
    <button type="button" data-task-open={task.id} onClick={(event) => { event.stopPropagation(); onOpen(task.id); }}
      className="flex w-full min-w-0 flex-col gap-1.5 rounded-lg p-2.5 text-left">
      <span className="flex min-w-0 items-center gap-1.5 pl-5">
        <span className="shrink-0 font-mono text-2xs text-fg-3 tnum">{task.key}</span>
        {unread && <span className="size-1.5 shrink-0 rounded-full bg-info" aria-label="Unread reply" />}
        <span className="ml-auto flex min-w-0 items-center gap-1">
          {running && <RunningBadge waitingComputer={waitingComputer} />}
          <T3StatusBadge phase={t3Phase} />
          <PriorityIcon priority={task.priority} size={13} />
        </span>
      </span>
      <span className="line-clamp-2 break-words text-[13px] leading-[18px] font-medium text-fg">{task.title}</span>
      {blocked && <span className="flex"><WaitingPill waiting={waiting} /></span>}
      <span className="flex min-w-0 flex-wrap items-center gap-1 empty:hidden"><TaskChips task={task} t3Phase={t3Phase} developerMode={developerMode} /></span>
      <span className="flex items-center gap-1.5 text-2xs text-fg-3">
        {role ? <><RoleAvatar slug={role.slug} size="sm" /><span className="truncate">Helm</span></> : <span className="truncate">Unassigned</span>}
        <span className="ml-auto shrink-0 tnum">{updated}</span>
      </span>
    </button>
  </div>;
});

const TaskRow = memo(function TaskRow({ task, updated, onOpen }: TaskItemProps) {
  const { role, unread, running, waitingComputer, waitingSecrets, t3Phase } = useTaskMeta(task);
  const developerMode = useIsDeveloperMode();
  const waiting: Waiting = { secrets: waitingSecrets };
  const blocked = isWaiting(waiting);
  return <div data-task={task.id} data-waiting={blocked || undefined} onClick={() => onOpen(task.id)}
    className={cx("group flex h-10 w-full cursor-pointer items-center gap-2 border-b border-line px-5 text-left transition-colors hover:bg-hover",
      blocked && "bg-warn/5 shadow-[inset_2px_0_0_var(--c-warn)]")}>
    <PriorityIcon priority={task.priority} size={13} />
    <TaskStatusMenu task={task} size={13} />
    <button type="button" data-task-open={task.id} onClick={(event) => { event.stopPropagation(); onOpen(task.id); }}
      className="flex h-full min-w-0 flex-1 items-center gap-3 rounded-md text-left">
      <span className="w-[62px] shrink-0 font-mono text-2xs text-fg-3 tnum">{task.key}</span>
      <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-fg">{task.title}</span>
      {unread && <span className="size-1.5 shrink-0 rounded-full bg-info" aria-label="Unread reply" />}
      {running && <RunningBadge />}
      <T3StatusBadge phase={t3Phase} />
      {/* Always visible — never folded into the lg-only chip cluster. */}
      <WaitingPill waiting={waiting} />
      <span className="hidden shrink-0 items-center gap-1 lg:flex"><TaskChips task={task} t3Phase={t3Phase} developerMode={developerMode} /></span>
      {role && <span title="Helm"><RoleAvatar slug={role.slug} size="sm" /></span>}
      <span className="w-14 shrink-0 text-right text-2xs text-fg-3 tnum">{updated}</span>
    </button>
  </div>;
});

const QUICK_ADD_DRAFT = "board.quickAdd";

export function BoardView({ addFocus }: { addFocus: number }) {
  const state = useHelmStore(useShallow((store) => ({
    tasks: store.tasks, taskId: store.taskId, openTask: store.openTask, threads: store.threads, roles: store.roles,
    projects: store.projects, counts: store.counts, history: store.history, loadHistory: store.loadHistory,
    getCounts: store.getCounts, session: store.session, quickAdd: store.quickAdd,
  })));
  const { tasks, taskId, openTask, threads, roles, projects, counts, history, loadHistory, getCounts, session } = state;
  const [view, setView] = useState<"board" | "list">(() => {
    try { return localStorage.getItem("helm.board.view") === "list" ? "list" : "board"; } catch { return "board"; }
  });
  const [collection, setCollection] = useState<Collection>("active");
  // One limit per list, kept when switching between them so a saved scroll position still has its rows.
  const [limits, setLimits] = useState<Record<HistoryStatus, number>>({ shipped: HISTORY_PAGE, archived: HISTORY_PAGE });
  const [title, setTitle] = useDraft(QUICK_ADD_DRAFT);
  /** Quick add either dispatches to an agent right away or files the task in Backlog without waking anyone. */
  const [addMode, setAddMode] = useState<"dispatch" | "backlog">("dispatch");
  const [filter, setFilter] = useDraft("board.filter");
  const [projectFilter, setProjectFilter] = useState<string>("");
  const [priorityFilter, setPriorityFilter] = useState<TaskPriority | "">("");
  const [labelFilter, setLabelFilter] = useState<string>("");
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const filterMenuRef = useRef<HTMLDivElement>(null);
  useDismiss(filterMenuRef, filterMenuOpen, setFilterMenuOpen);
  const [expandedEmpty, setExpandedEmpty] = useState<Set<TaskStatus>>(() => new Set());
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
      // `C` (new task) is in `PopoutShell`.
      if (event.key === "/") { event.preventDefault(); document.getElementById("board-filter")?.focus(); }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, []);

  // Keeps "5m ago" current while nothing else renders the Board.
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((count) => count + 1), 30_000);
    return () => clearInterval(timer);
  }, []);

  const remember = useCallback(() => {
    if (scroll.current) positions.current[scrollKey] = { x: scroll.current.scrollLeft, y: scroll.current.scrollTop };
  }, [scrollKey]);
  const switchCollection = (next: Collection) => { remember(); setCollection(next); };
  const activeProjectOptions = useMemo(() => activeProjects(projects), [projects]);
  const visibleSource = collection === "active" ? tasks : history[collection] ?? [];
  const labelOptions = useMemo(() => {
    const set = new Set<string>();
    for (const task of visibleSource) for (const l of task.labels) set.add(l);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [visibleSource]);
  const groups = useMemo(() => {
    const statuses = collection === "active" ? activeStatuses : [collection];
    const visible = collection === "active" ? tasks : history[collection] ?? [];
    const onlyWaiting = waitingOnly && collection === "active";
    return statuses.map((status) => ({
      status,
      tasks: visible.filter((task) => task.status === status
        && (!filter.trim() || taskSearch(task, filter))
        && (!projectFilter || (projectFilter === "__none__" ? !task.projectId : task.projectId === projectFilter))
        && (!priorityFilter || task.priority === priorityFilter)
        && (!labelFilter || task.labels.includes(labelFilter))
        && (!onlyWaiting || waitingIds.has(task.id))).sort(sortTasks),
    }));
  }, [collection, history, tasks, filter, projectFilter, priorityFilter, labelFilter, waitingOnly, waitingIds]);
  const ordered = groups.flatMap((group) => group.tasks);
  const activeTotal = tasks.length;
  const attention = threads.filter((item) => item.kind === "task_thread" && item.taskId && item.unreadCount > 0)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).flatMap((thread) => {
      const task = tasks.find((item) => item.id === thread.taskId);
      return task ? [{ task, thread }] : [];
    });
  const open = useCallback((id: Task["id"]) => { remember(); openTask(id); }, [remember, openTask]);
  const navigateDetail = (direction: number) => {
    const current = ordered.findIndex((task) => task.id === taskId);
    const other = ordered[current + direction];
    if (current >= 0 && other) openTask(other.id);
  };
  const list = view === "list" || collection !== "active";
  const waitingFilter = waitingOnly && collection === "active";
  const facetCount = Number(Boolean(projectFilter)) + Number(Boolean(priorityFilter)) + Number(Boolean(labelFilter));
  const filtering = !!filter.trim() || facetCount > 0 || waitingFilter;
  const collectionTotal = collection === "active" ? activeTotal : (history[collection] ?? []).length;
  const noMatches = filtering && collectionTotal > 0 && ordered.length === 0;
  const clearFilters = () => { setFilter(""); setProjectFilter(""); setPriorityFilter(""); setLabelFilter(""); setWaitingOnly(false); };
  const loadingHistory = collection !== "active" && !history[collection];
  const toggleCollapsedColumn = (status: TaskStatus) => setExpandedEmpty((prev) => {
    const next = new Set(prev);
    if (next.has(status)) next.delete(status);
    else next.add(status);
    return next;
  });

  // `relative`: the task sheet docks inside the Board.
  return <div className="relative flex min-h-0 flex-1 flex-col">
    <ViewHeader title="Work" icon={LayoutGrid}>
      <label className="relative block">
        <Search size={13} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-3" />
        <input id="board-filter" aria-label="Filter tasks" className="field h-7 w-32 pr-7 pl-7 text-sm transition-[width] focus:w-52 md:w-48" placeholder="Filter tasks" value={filter}
          onChange={(event) => setFilter(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape") { setFilter(""); event.currentTarget.blur(); } }} />
        {filter ? <button type="button" aria-label="Clear filter" onClick={() => setFilter("")} className="absolute top-1/2 right-1.5 -translate-y-1/2 text-fg-3 hover:text-fg"><X size={12} /></button>
          : <span className="pointer-events-none absolute top-1/2 right-1.5 -translate-y-1/2"><Kbd>/</Kbd></span>}
      </label>
      <div ref={filterMenuRef} className="relative">
        <button type="button" data-board-filter-trigger aria-haspopup="menu" aria-expanded={filterMenuOpen}
          onClick={() => setFilterMenuOpen((open) => !open)}
          className={cx("btn h-7 px-2.5 text-xs", facetCount > 0 && "border-info/50 bg-info-soft text-info")}>
          <Filter size={12} /> Filter{facetCount > 0 ? <span className="tnum">· {facetCount}</span> : null}
        </button>
        {filterMenuOpen && (
          <div role="menu" aria-label="Filter work" data-board-filter-menu
            className="popover absolute top-[calc(100%+6px)] right-0 z-40 flex w-[260px] max-h-[70vh] flex-col gap-3 overflow-y-auto p-3 text-xs animate-pop-in">
            <div className="flex flex-col gap-1">
              <span className="section-title">Project</span>
              <button type="button" role="menuitemradio" aria-checked={!projectFilter} onClick={() => setProjectFilter("")}
                className={cx("flex h-7 items-center gap-2 rounded-md px-2 text-left", !projectFilter ? "bg-active font-medium text-fg" : "text-fg-2 hover:bg-hover")}>
                <span className="flex-1 truncate">All projects</span>
                {!projectFilter && <Check size={12} />}
              </button>
              {activeProjectOptions.map((project) => (
                <button key={project.id} type="button" role="menuitemradio" aria-checked={projectFilter === project.id}
                  onClick={() => setProjectFilter(projectFilter === project.id ? "" : project.id)}
                  className={cx("flex h-7 items-center gap-2 rounded-md px-2 text-left", projectFilter === project.id ? "bg-active font-medium text-fg" : "text-fg-2 hover:bg-hover")}>
                  <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: project.color }} />
                  <span className="flex-1 truncate">{project.name}</span>
                  {projectFilter === project.id && <Check size={12} />}
                </button>
              ))}
              {activeProjectOptions.length > 0 && (
                <button type="button" role="menuitemradio" aria-checked={projectFilter === "__none__"}
                  onClick={() => setProjectFilter(projectFilter === "__none__" ? "" : "__none__")}
                  className={cx("flex h-7 items-center gap-2 rounded-md px-2 text-left", projectFilter === "__none__" ? "bg-active font-medium text-fg" : "text-fg-2 hover:bg-hover")}>
                  <span className="flex-1 truncate">No project</span>
                  {projectFilter === "__none__" && <Check size={12} />}
                </button>
              )}
            </div>

            <div className="flex flex-col gap-1 border-t border-line pt-2.5">
              <span className="section-title">Priority</span>
              {TaskPriority.options.map((priority) => (
                <button key={priority} type="button" role="menuitemradio" aria-checked={priorityFilter === priority}
                  onClick={() => setPriorityFilter(priorityFilter === priority ? "" : priority)}
                  className={cx("flex h-7 items-center gap-2 rounded-md px-2 text-left", priorityFilter === priority ? "bg-active font-medium text-fg" : "text-fg-2 hover:bg-hover")}>
                  <PriorityIcon priority={priority} size={12} />
                  <span className="flex-1 truncate">{textLabel(priority)}</span>
                  {priorityFilter === priority && <Check size={12} />}
                </button>
              ))}
            </div>

            {labelOptions.length > 0 && (
              <div className="flex flex-col gap-1 border-t border-line pt-2.5">
                <span className="section-title">Label</span>
                <div className="flex flex-wrap gap-1 pt-0.5">
                  {labelOptions.map((label) => (
                    <button key={label} type="button" role="menuitemradio" aria-checked={labelFilter === label}
                      onClick={() => setLabelFilter(labelFilter === label ? "" : label)}
                      className={cx("pill h-6 px-2 transition-colors", labelFilter === label ? "border-info/50 bg-info-soft text-info" : "hover:bg-hover")}>
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {facetCount > 0 && (
              <button type="button" className="btn btn-ghost h-7 justify-center border-t border-line pt-2 text-xs text-fg-3"
                onClick={() => { setProjectFilter(""); setPriorityFilter(""); setLabelFilter(""); setFilterMenuOpen(false); }}>
                <X size={11} /> Clear filters
              </button>
            )}
          </div>
        )}
      </div>
      <Segmented label="Layout" value={view} onChange={(next) => { remember(); setView(next); }} options={[
        { value: "board", label: <Columns3 size={13} />, title: "Columns" },
        { value: "list", label: <Rows3 size={13} />, title: "List" },
      ]} />
      <button className="btn btn-primary" onClick={() => startAdd("dispatch")} title="New task (C)"><Plus size={13} strokeWidth={2.2} /> New task <span className="ml-0.5 rounded-[3px] bg-primary-ink/10 px-1 text-2xs opacity-70">C</span></button>
    </ViewHeader>

    <div className="flex shrink-0 flex-col gap-3 px-4 pt-4 pb-3 md:px-5">
      <div className="flex items-center gap-2.5">
        <form ref={quickForm} className="group flex min-h-9 min-w-0 flex-1 items-start gap-2 rounded-lg border border-line bg-surface px-3 py-[5px] shadow-card transition-[border-color,box-shadow] focus-within:border-info focus-within:shadow-[0_0_0_2px_color-mix(in_srgb,var(--c-info)_45%,transparent)]"
          onSubmit={(event) => {
            event.preventDefault();
            const value = title.trim();
            if (!value) return;
            const id = sendIdFor(QUICK_ADD_DRAFT, "task", [value, null, addMode]);
            void action.run(async () => {
              await state.quickAdd(value, { projectId: null, dispatch: addMode === "dispatch", id });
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
            placeholder="Add a task — Helm will title and start it…" disabled={action.busy}
            className={cx("max-h-40 min-h-6 min-w-0 flex-1 resize-none bg-transparent py-[2px] text-base leading-5 text-fg placeholder:text-fg-3", title ? "overflow-y-auto" : "overflow-hidden")} />
          {title.trim() && (
            <span className="hidden h-6 shrink-0 items-center gap-1.5 text-2xs text-fg-3 lg:flex">
              <Kbd><CornerDownLeft size={10} /></Kbd> {addMode === "dispatch" ? `create & dispatch${!roles.length ? " (no agents yet)" : ""}` : "add to backlog"}
            </span>
          )}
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
          { value: "active", label: "Active", count: activeTotal },
          { value: "shipped", label: "Shipped", count: counts.shipped },
          { value: "archived", label: "Archived", count: counts.archived },
        ]} />
      </div>

      {facetCount > 0 && (
        <div data-board-active-filters className="flex flex-wrap items-center gap-1.5 text-xs">
          {projectFilter && (
            <button type="button" className="pill h-6 gap-1 pr-1 hover:bg-hover" onClick={() => setProjectFilter("")}>
              Project: {projectFilter === "__none__" ? "No project" : activeProjectOptions.find((p) => p.id === projectFilter)?.name ?? projectFilter}
              <X size={10} />
            </button>
          )}
          {priorityFilter && (
            <button type="button" className="pill h-6 gap-1 pr-1 hover:bg-hover" onClick={() => setPriorityFilter("")}>
              Priority: {textLabel(priorityFilter)}
              <X size={10} />
            </button>
          )}
          {labelFilter && (
            <button type="button" className="pill h-6 gap-1 pr-1 hover:bg-hover" onClick={() => setLabelFilter("")}>
              Label: {labelFilter}
              <X size={10} />
            </button>
          )}
          <button type="button" className="btn btn-ghost h-6 px-1.5 text-2xs text-fg-3" onClick={clearFilters}>Clear all</button>
        </div>
      )}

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
        : collection === "active" && activeTotal === 0 && !filter
          ? <EmptyState icon={LayoutGrid} title="No tasks yet"
            action={<button className="btn btn-primary" onClick={() => quick.current?.focus()}><Plus size={13} /> Create a task</button>}>
            Describe a bug, feature, or ops issue above. Helm files it and dispatches it to the right agent right away.
          </EmptyState>
          : noMatches
            ? waitingFilter && waitingCount === 0 && !filter.trim()
              ? <EmptyState icon={LayoutGrid} title="No tasks waiting on you"
                action={<button className="btn" onClick={() => setWaitingOnly(false)}>Show all tasks</button>}>
                Every secret request has been handled.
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
            : <div data-board-columns className="flex h-full min-w-0 gap-2.5 px-4 pb-4">
              {groups.map(({ status, tasks: visible }) => {
                const collapsed = visible.length === 0 && !expandedEmpty.has(status);
                if (collapsed) {
                  return <section key={status} aria-label={taskStatuses[status]} data-board-column={status} data-board-column-collapsed
                    className="flex h-full w-[40px] shrink-0 flex-col items-center rounded-xl border border-line bg-[color-mix(in_srgb,var(--c-rail)_55%,transparent)] py-2.5">
                    <button type="button" onClick={() => toggleCollapsedColumn(status)}
                      aria-label={`Expand ${taskStatuses[status]} column (0 tasks)`}
                      title={`${taskStatuses[status]} (0) — click to expand`}
                      className="flex h-full w-full flex-col items-center gap-2 rounded-lg text-fg-3 transition-colors hover:text-fg">
                      <StatusIcon status={status} size={13} />
                      <span className="text-2xs tnum">0</span>
                      <span className="mt-1 text-xs font-medium tracking-wide whitespace-nowrap [writing-mode:vertical-rl]">
                        {taskStatuses[status]}
                      </span>
                    </button>
                  </section>;
                }
                return <section key={status} aria-label={taskStatuses[status]} data-board-column={status}
                  className="flex h-full min-w-[164px] flex-1 basis-0 flex-col rounded-xl border border-line bg-[color-mix(in_srgb,var(--c-rail)_70%,transparent)]">
                  <header className="flex h-10 shrink-0 items-center gap-1.5 px-2.5">
                    <StatusIcon status={status} /><h2 className="min-w-0 truncate text-[13px] font-medium text-fg">{taskStatuses[status]}</h2>
                    <span className="shrink-0 text-xs text-fg-3 tnum">{visible.length}</span>
                    {status === "backlog" && <button className="icon-btn ml-auto size-6" title="Add to Backlog (no agent is woken)" aria-label="Add a task to Backlog" onClick={() => startAdd("backlog")}><Plus size={13} /></button>}
                    {visible.length === 0 && status !== "backlog" && <button type="button" className="icon-btn ml-auto size-6" title="Collapse empty column" aria-label={`Collapse ${taskStatuses[status]}`} onClick={() => toggleCollapsedColumn(status)}><X size={12} /></button>}
                  </header>
                  <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
                    {visible.map((task) => <TaskCard key={task.id} task={task} updated={age(task.updatedAt)} onOpen={open} />)}
                    {!visible.length && <div className="grid h-20 place-items-center rounded-lg border border-dashed border-line text-xs text-fg-3">{filtering ? "No matches" : "No tasks"}</div>}
                  </div>
                </section>;
              })}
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

