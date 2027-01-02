import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Activity, ArrowUpRight, Camera, Check, ChevronDown, ChevronRight, ChevronUp, Circle, Clock, ExternalLink, GitCommitHorizontal, GitPullRequest,
  Copy, Maximize2, MessageSquare, MoreHorizontal, PanelRight, PanelTop, Pencil, Plus, Replace, Rocket, ShieldCheck, Unlink, X,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import {
  canTransitionTask, isPRReadyToShip, isTerminalRunStatus, runOnOf, TaskPriority, TaskStatus, type AgentRole, type Breadcrumb, type RunOn, type Task, type TaskUpdateInput, type Thread,
} from "@helm/protocol";
import { clearSentDraft, getDraft, useDraft } from "../lib/drafts";
import { useIsDeveloperMode } from "../lib/dev-mode";
import { age, dateTime, modKey, shortTime, taskStatuses, textLabel } from "../lib/presentation";
import type { TaskPanelPlacement } from "../lib/task-panel-layout";
import { primaryT3Watch, t3WatchesForTask, t3WatchPhase } from "../lib/t3-watches";
import { applyEvent, defaultRoleOf, taskPrimaryThread, useHelmStore } from "../store/useHelmStore";
import { ChatPreview, ChatSurface, ChatWelcome, useThreadRead } from "./chat";
import { CopyDebugLinkButton } from "./CopyDebugLinkButton";
import { ProjectSelect } from "./ProjectPicker";
import { ResizeHandle, useResizablePane } from "./ResizeHandle";
import { RunOnPicker } from "./RunOnPicker";
import { T3StatusPill, T3ThreadList } from "./T3Status";
import { PriorityIcon, StatusIcon } from "./TaskGlyphs";
import { TaskLinkPicker } from "./TaskLinkPicker";
import { TaskStatusMenu } from "./TaskStatusMenu";
import { ThreadLinksBar } from "./ThreadLinksBar";
import { cx, EmptyState, Kbd, Markdown, openInHelm, Pill, PropRow, Segmented, Spinner, useAction, useCopy, useDismiss, type Tone } from "./ui";

const crumbIcon = (kind: Breadcrumb["kind"]) => {
  if (kind.startsWith("pr_")) return GitPullRequest;
  if (kind.startsWith("decision_") || kind === "review_completed") return ShieldCheck;
  if (kind.startsWith("agent_run")) return Clock;
  if (kind.startsWith("deploy_")) return Rocket;
  if (kind === "comment") return MessageSquare;
  if (kind === "task_created") return Plus;
  if (kind === "ci_status_changed") return GitCommitHorizontal;
  return Circle;
};

function Gate({ icon: Icon, label, tone, value }: { icon: typeof Circle; label: string; tone: Tone; value: string }) {
  return <div className="flex h-8 items-center gap-2 text-sm">
    <Icon size={13} className="text-fg-3" /><span className="text-fg-2">{label}</span>
    <span className="ml-auto"><Pill tone={tone}>{value}</Pill></span>
  </div>;
}

/** ISO timestamp → `<input type="datetime-local">` value in local time. */
export function toLocalInput(iso?: string) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Keys that open the title editor from the focused title button. */
export const isTitleEditKey = (key: string) => key === "Enter" || key === "F2";

/** Task key in the drawer header: click copies it, with a brief check. */
function CopyKey({ taskKey }: { taskKey?: string }) {
  const { copied, copy } = useCopy(1400);
  if (!taskKey) return <span className="font-mono text-sm text-fg-2">Task</span>;
  return <button type="button" title={`Copy ${taskKey}`} aria-label={`Copy ${taskKey}`}
    className="group/key -mx-1 inline-flex h-7 items-center gap-1 rounded px-1.5 font-mono text-sm text-fg-2 transition-colors hover:bg-hover hover:text-fg"
    onClick={() => copy(taskKey)}>
    {taskKey}
    {copied ? <Check size={12} className="text-ok" /> : <Copy size={11} className="text-fg-3 opacity-0 transition-opacity group-hover/key:opacity-100 group-focus-visible/key:opacity-100" />}
  </button>;
}

/** Editable label chips: × removes, Enter in the field adds. */
function LabelEditor({ taskId, labels, disabled, onChange }: { taskId: Task["id"]; labels: string[]; disabled: boolean; onChange: (labels: string[]) => void }) {
  const [draft, setDraft] = useDraft(`task.label.${taskId}`);
  const add = () => {
    const label = draft.trim();
    if (label && !labels.includes(label)) onChange([...labels, label]);
    setDraft("");
  };
  return <span className="flex flex-wrap items-center gap-1 py-1">
    {labels.map((label) => <span key={label} className="pill gap-0.5 pr-0.5">{label}
      <button type="button" className="grid size-4 place-items-center rounded hover:bg-hover hover:text-fg" aria-label={`Remove label ${label}`} disabled={disabled}
        onClick={() => onChange(labels.filter((item) => item !== label))}><X size={10} /></button></span>)}
    <input className="h-7 min-w-[64px] flex-1 bg-transparent px-0.5 text-xs text-fg outline-none placeholder:text-fg-3" value={draft} disabled={disabled}
      aria-label="Add label" placeholder={labels.length ? "+ label" : "Add label"} maxLength={40}
      onChange={(e) => setDraft(e.target.value)} onBlur={() => { if (draft.trim()) add(); }}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === ",") { e.preventDefault(); add(); } else if (e.key === "Escape" && draft) { e.stopPropagation(); setDraft(""); } }} />
  </span>;
}

type TaskField = "title" | "description";
const taskDraftKey = (id: Task["id"], field: TaskField) => field === "title" ? `task.title.${id}` : `task.desc.${id}`;
/** The editor to reopen for a task left with an unsaved edit. */
const unsavedField = (id: Task["id"]): TaskField | undefined =>
  (["description", "title"] as const).find((field) => getDraft(taskDraftKey(id, field)) !== undefined);

/**
 * Live task + every edit the task surfaces share (Board drawer, Chat's inline task pane): fetches a
 * fresh copy and its activity on mount / `id` change, and patches through `tasks.update`. An unsaved title or
 * description edit is kept per task until it is saved or cancelled, and its editor reopens with it.
 */
function useTaskEditor(id: Task["id"], initial?: Task) {
  const { call, roles, loadTask, getCounts, current, storedCrumbs } = useHelmStore(useShallow((state) => ({
    call: state.call, roles: state.roles, loadTask: state.loadTask, getCounts: state.getCounts,
    current: state.tasks.find((item) => item.id === id) ?? state.history.shipped?.find((item) => item.id === id) ?? state.history.archived?.find((item) => item.id === id),
    storedCrumbs: state.breadcrumbs[id],
  })));
  const [detail, setDetail] = useState<Task | undefined>(initial);
  // A copy fetched for another task (the pane switched) never stands in for this one.
  const task = current ?? (detail?.id === id ? detail : undefined);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<TaskField | undefined>(() => unsavedField(id));
  const [title, setTitle, clearTitle] = useDraft(taskDraftKey(id, "title"), task?.title);
  const [description, setDescription, clearDescription] = useDraft(taskDraftKey(id, "description"), task?.description);
  const [draft, setDraft] = editing === "title" ? [title, setTitle] : [description, setDescription];
  const action = useAction();
  /** Set when Escape cancels the title edit, so the textarea's blur doesn't save it. */
  const skipBlurSave = useRef(false);

  useEffect(() => {
    let cancelled = false;
    setError("");
    void call("tasks.get", { id }).then(({ task, breadcrumbs }) => {
      if (cancelled) return;
      setDetail(task);
      useHelmStore.setState((previous) => ({ breadcrumbs: {
        ...previous.breadcrumbs, [id]: [...new Map([...breadcrumbs, ...(previous.breadcrumbs[id] ?? [])].map((crumb) => [crumb.id, crumb])).values()],
      } }));
    }).catch((reason: Error) => { if (!cancelled) setError(reason.message); });
    return () => { cancelled = true; };
  }, [id, call]);

  const update = async (patch: TaskUpdateInput) => {
    const result = await call("tasks.update", { id, patch });
    setDetail(result.task);
    useHelmStore.setState((previous) => applyEvent(previous, { type: "task.updated", task: result.task, changed: Object.keys(patch) }));
    void loadTask(id).catch(() => {});
    if (patch.status) void getCounts().catch(() => {});
  };
  const startEdit = (field: TaskField) => {
    if (!task) return;
    skipBlurSave.current = false;
    setEditing(field);
  };
  const cancelEdit = () => {
    if (editing === "title") clearTitle();
    else if (editing === "description") clearDescription();
    setEditing(undefined);
  };
  const saveEdit = () => void action.run(async () => {
    if (!editing) return;
    const value = editing === "title" ? draft.trim() : draft;
    if (editing === "title" && !value) return;
    await update(editing === "title" ? { title: value } : { description: value });
    clearSentDraft(taskDraftKey(id, editing), draft);
    setEditing(undefined);
  });
  const syncTask = (next: Task) => {
    setDetail(next);
    void loadTask(id).catch(() => {});
  };
  const crumbs = [...(storedCrumbs ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  return { task, error, roles, editing, setEditing, clearTitle, cancelEdit, draft, setDraft, action, skipBlurSave, update, syncTask, startEdit, saveEdit, crumbs };
}

type TaskEditor = ReturnType<typeof useTaskEditor>;

/** Click-to-edit title (Enter / F2 from the focused button; Escape cancels without saving). */
function TaskTitle({ editor, compact = false }: { editor: TaskEditor; compact?: boolean }) {
  const { task, editing, setEditing, clearTitle, draft, setDraft, skipBlurSave, startEdit, saveEdit } = editor;
  if (!task) return null;
  const type = compact ? "text-[16px] leading-[22px]" : "text-[22px] leading-[30px]";
  return <div>
    {editing === "title"
      ? <textarea autoFocus value={draft} rows={1} maxLength={300} aria-label="Task title" onChange={(e) => setDraft(e.target.value)}
        onBlur={() => { if (skipBlurSave.current) { skipBlurSave.current = false; return; } saveEdit(); }}
        onKeyDown={(e) => {
          if (e.key === "Enter") { e.preventDefault(); saveEdit(); }
          else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); skipBlurSave.current = true; setEditing(undefined); clearTitle(); }
        }}
        className={cx("block w-full resize-none rounded-md bg-field px-1.5 py-0.5 -mx-1.5 font-semibold tracking-[-0.02em] text-fg outline-none", type)} />
      : <h1 className={cx("-mx-1.5 font-semibold tracking-[-0.02em] text-fg", type)}>
        <button type="button" onClick={() => startEdit("title")} title="Edit title (Enter / F2)"
          onKeyDown={(e) => { if (isTitleEditKey(e.key)) { e.preventDefault(); startEdit("title"); } }}
          className="group/title flex min-h-7 w-full cursor-text items-start gap-2 rounded-md px-1.5 py-0.5 text-left transition-colors hover:bg-hover">
          <span className="min-w-0 flex-1">{task.title}</span>
          <Pencil size={compact ? 12 : 14} aria-hidden className={cx("shrink-0 text-fg-3 opacity-0 transition-opacity group-hover/title:opacity-100 group-focus-visible/title:opacity-100", compact ? "mt-1.5" : "mt-2")} />
        </button></h1>}
    <p className={cx("text-fg-3", compact ? "mt-1 text-xs" : "mt-1.5 text-sm")}>Opened by {task.createdBy} · {dateTime(task.createdAt)}</p>
  </div>;
}

/** Rendered Markdown description with an Edit toggle (⌘↵ saves). */
function TaskDescription({ editor }: { editor: TaskEditor }) {
  const { task, editing, draft, setDraft, cancelEdit, action, startEdit, saveEdit } = editor;
  if (!task) return null;
  return <section className="group/desc">
    {editing === "description" ? <div className="flex flex-col gap-2">
      <textarea autoFocus className="field min-h-[160px] font-mono text-sm" value={draft} onChange={(e) => setDraft(e.target.value)}
        aria-label="Markdown description" placeholder="Add context in Markdown…"
        onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) saveEdit(); }} />
      <div className="flex items-center gap-2"><span className="text-2xs text-fg-3"><Kbd>{modKey}↵</Kbd> save · <Kbd>Esc</Kbd> cancel</span>
        <button className="btn btn-ghost ml-auto" onClick={cancelEdit}>Cancel</button>
        <button className="btn btn-primary" disabled={action.busy} onClick={saveEdit}>Save</button></div>
    </div> : task.description
      ? <div className="relative"><Markdown content={task.description} />
        <button className="btn btn-ghost absolute -top-1 right-0 h-7 px-2 opacity-0 transition-opacity group-hover/desc:opacity-100 focus-visible:opacity-100" onClick={() => startEdit("description")}><Pencil size={12} /> Edit</button></div>
      : <button onClick={() => startEdit("description")} className="text-sm text-fg-3 hover:text-fg-2">Add a description…</button>}
  </section>;
}

/** Status, Priority, Project, Run on, Due date, Labels (all live-editable) and Updated. */
function TaskProperties({ editor, strip = false }: {
  editor: TaskEditor;
  /** A compact wrapping metadata strip (Chat's top task panel) instead of the drawer's labelled rows. */
  strip?: boolean;
}) {
  const { task, action, update } = editor;
  const { call, computers, primaryThread } = useHelmStore(useShallow((state) => ({
    call: state.call,
    computers: state.computers,
    primaryThread: task ? taskPrimaryThread(task, state.threads, task.id) : undefined,
  })));
  if (!task) return null;
  const currentRunOn = primaryThread ? runOnOf(primaryThread) : undefined;
  const showRunOn = computers.length >= 2 || !!currentRunOn;
  const pickRunOn = async (next: RunOn | undefined) => {
    let thread = primaryThread;
    if (!thread) {
      const created = await call("threads.create", { kind: "task_thread", taskId: task.id, title: task.title });
      thread = created.thread;
      useHelmStore.setState((state) => applyEvent(state, { type: "thread.created", thread: created.thread }));
    }
    const { thread: updated } = await call("threads.setPod", { threadId: thread.id, podId: next?.podId ?? null, only: next?.only ?? true });
    useHelmStore.setState((state) => applyEvent(state, { type: "thread.updated", thread: updated }));
  };
  const Row = strip ? StripProp : PropRow;
  return <section data-task-properties={strip ? "strip" : "rows"} aria-label={strip ? "Properties" : undefined}
    className={strip ? "flex flex-wrap items-end gap-x-4 gap-y-2" : "flex flex-col gap-0.5"}>
    {!strip && <h2 className="section-title mb-2">Properties</h2>}
    <Row label="Status"><div className="relative flex items-center">
      <span className="pointer-events-none absolute left-2"><StatusIcon status={task.status} size={13} /></span>
      <select className="field h-7 pl-7 text-sm" aria-label="Status" value={task.status} disabled={action.busy}
        onChange={(e) => void action.run(() => update({ status: TaskStatus.parse(e.target.value) }))}>
        {TaskStatus.options.filter((status) => status === task.status || canTransitionTask(task.status, status)).map((status) =>
          <option key={status} value={status}>{taskStatuses[status]}</option>)}
      </select></div></Row>
    <Row label="Priority"><div className="relative flex items-center">
      <span className="pointer-events-none absolute left-2"><PriorityIcon priority={task.priority} size={13} /></span>
      <select className="field h-7 pl-7 text-sm" aria-label="Priority" value={task.priority} disabled={action.busy}
        onChange={(e) => void action.run(() => update({ priority: TaskPriority.parse(e.target.value) }))}>
        {TaskPriority.options.map((priority) => <option key={priority} value={priority}>{textLabel(priority)}</option>)}
      </select></div></Row>
    <Row label="Project"><ProjectSelect value={task.projectId ?? null} disabled={action.busy}
      onChange={(projectId) => void action.run(() => update({ projectId }))} /></Row>
    {showRunOn && <Row label="Run on"><RunOnPicker value={currentRunOn} onPick={pickRunOn} disabled={action.busy} placement="down" noun="task" /></Row>}
    <Row label="Due"><div className="flex items-center gap-1">
      <input key={task.dueAt ?? "none"} type="datetime-local" className="field h-7 min-w-0 flex-1 text-xs tnum" aria-label="Due date" defaultValue={toLocalInput(task.dueAt)}
        disabled={action.busy} onBlur={(e) => {
          const value = e.currentTarget.value;
          const next = value ? new Date(value).toISOString() : null;
          if (next !== (task.dueAt ?? null) && (!value || !Number.isNaN(new Date(value).getTime()))) void action.run(() => update({ dueAt: next }));
        }} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} />
      {task.dueAt && <button type="button" className="icon-btn size-7" aria-label="Clear due date" title="Clear due date" disabled={action.busy}
        onClick={() => void action.run(() => update({ dueAt: null }))}><X size={12} /></button>}
    </div></Row>
    <Row label="Labels"><LabelEditor taskId={task.id} labels={task.labels} disabled={action.busy} onChange={(labels) => void action.run(() => update({ labels }))} /></Row>
    <Row label="Updated"><span className="px-0.5 text-fg-2 tnum">{dateTime(task.updatedAt)}</span></Row>
  </section>;
}

/** One field of the compact properties strip: a small label over its control. */
function StripProp({ label, children }: { label: string; children: ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-0.5">
    <span className="text-2xs text-fg-3">{label}</span>
    <div className="min-h-7 min-w-0 text-sm text-fg">{children}</div>
  </div>;
}

/** The linked PR with CI / review / screenshot / deploy gates and its ship readiness (Developer Mode only). */
function TaskPullRequest({ editor, compact = false }: {
  editor: TaskEditor;
  /** Chat's top task panel: gates in two columns, a one-line note when no PR is linked. */
  compact?: boolean;
}) {
  const developerMode = useIsDeveloperMode();
  if (!developerMode) return null;
  const { action } = editor;
  const pr = editor.task?.pr;
  const hasSha = Boolean(pr?.headSha && pr.headSha !== "unknown");
  const codexFresh = Boolean(pr && hasSha && pr.codexReviewSha === pr.headSha);
  return <section className="flex flex-col">
    <h2 className="section-title mb-2">Pull request & gates</h2>
    {pr ? <>
      <button className="group flex items-center gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-left transition-colors hover:border-line-2"
        onClick={() => void action.run(() => openInHelm(pr.url))}>
        <GitPullRequest size={14} className={isPRReadyToShip(pr) ? "text-ok" : "text-fg-2"} />
        <span className="min-w-0 flex-1"><span className="block text-sm font-medium tnum">#{pr.number}</span>
          <span className="block truncate font-mono text-2xs text-fg-3">{pr.repo}</span></span>
        <ExternalLink size={12} className="text-fg-3 group-hover:text-fg-2" />
      </button>
      {hasSha && pr.headSha && <p className="mt-2 mb-1 flex items-center gap-1.5 font-mono text-2xs text-fg-3"><GitCommitHorizontal size={12} />{pr.headSha.slice(0, 12)}</p>}
      <div className={compact ? "grid grid-cols-1 gap-x-6 sm:grid-cols-2" : "contents"}>
      <Gate icon={Circle} label="CI" tone={pr.ciStatus === "passed" ? "ok" : pr.ciStatus === "failed" ? "bad" : pr.ciStatus === "none" ? "quiet" : "warn"} value={textLabel(pr.ciStatus)} />
      <Gate icon={ShieldCheck} label="Codex" tone={pr.codexClean && codexFresh ? "ok" : codexFresh ? "bad" : "warn"}
        value={codexFresh && pr.headSha ? pr.codexClean ? `Clean · ${pr.headSha.slice(0, 7)}` : "Findings" : pr.codexReviewSha ? "Stale review" : "Awaiting"} />
      <Gate icon={Camera} label="UX screenshots" tone={pr.screenshotsAttached ? "ok" : pr.hasUxChanges ? "warn" : "quiet"}
        value={pr.screenshotsAttached ? "Attached" : pr.hasUxChanges ? "Required" : "Not needed"} />
      <Gate icon={Rocket} label="Deploy" tone={pr.deployStatus === "deployed" ? "ok" : pr.deployStatus === "failed" || pr.deployStatus === "rolled_back" ? "bad" : "quiet"} value={textLabel(pr.deployStatus)} />
      </div>
      <div className={cx("mt-3 flex items-center gap-2 rounded-lg px-3 py-2 text-sm", isPRReadyToShip(pr) ? "bg-ok-soft text-ok" : "bg-field text-fg-3")}>
        {isPRReadyToShip(pr) ? <><Check size={13} /> Ready to ship</> : <><Clock size={13} /> Waiting on gates</>}
      </div>
    </> : compact ? <p className="text-xs text-fg-3">No pull request linked yet.</p>
      : <p className="rounded-lg border border-dashed border-line px-3 py-3 text-sm text-fg-3">No pull request linked. Agents attach one when they open a PR.</p>}
  </section>;
}

/** T3 Code threads linked to this task (its thread and linked side chats), live first. */
function useTaskT3Watches(taskId: Task["id"]) {
  return useHelmStore(useShallow((state) => t3WatchesForTask(state, taskId)));
}

/** Linked T3 Code threads with live status (Developer Mode only; task sheet sidebar & Chat's task panel). */
function TaskT3Threads({ taskId, compact = false }: { taskId: Task["id"]; compact?: boolean }) {
  const developerMode = useIsDeveloperMode();
  const watches = useTaskT3Watches(taskId);
  if (!developerMode || !watches.length) return null;
  return <section data-task-t3-section className="flex flex-col">
    <h2 className="section-title mb-2">T3 Code</h2>
    <T3ThreadList watches={watches} compact={compact} />
  </section>;
}

/** Header chip when the task's T3 Code work is running or needs input (Developer Mode only). */
function TaskT3HeaderPill({ taskId }: { taskId: Task["id"] }) {
  const developerMode = useIsDeveloperMode();
  const watch = primaryT3Watch(useTaskT3Watches(taskId));
  if (!developerMode || !watch) return null;
  const phase = t3WatchPhase(watch);
  if (phase !== "running" && phase !== "waiting_input") return null;
  return <T3StatusPill watch={watch} attrs={{ "data-task-drawer-t3": phase }} label={phase === "running" ? "T3 running" : "T3 needs input"} />;
}

/** Breadcrumb timeline, newest first. */
function TaskActivity({ crumbs, roles }: { crumbs: Breadcrumb[]; roles: AgentRole[] }) {
  return crumbs.length ? <ol className="relative flex flex-col">
    <span aria-hidden className="absolute top-3 bottom-3 left-[11px] w-px bg-line" />
    {crumbs.map((crumb) => {
      const Icon = crumbIcon(crumb.kind);
      const actor = roles.find((role) => role.id === crumb.actorId)?.name ?? (crumb.actorId === "system" ? "Helm" : crumb.actorId);
      return <li key={crumb.id} className="relative flex items-start gap-3 py-1.5">
        <span className="relative z-[1] grid size-[23px] shrink-0 place-items-center rounded-full border border-line bg-canvas text-fg-3"><Icon size={11} strokeWidth={2} /></span>
        <span className="min-w-0 flex-1 pt-0.5 text-sm"><span className="text-fg">{crumb.kind === "agent_run_started" ? "Work started" : crumb.label}</span>
          <span className="text-fg-3"> · {actor}</span></span>
        <time className="shrink-0 pt-0.5 text-xs text-fg-3 tnum" dateTime={crumb.createdAt} title={dateTime(crumb.createdAt)}>{shortTime(crumb.createdAt)}</time>
      </li>;
    })}
  </ol> : <p className="text-sm text-fg-3">No activity recorded yet.</p>;
}

/** Whether a keydown came from a field that owns its own keys (title / description editors, Composer, selects). */
const fromField = (target: EventTarget | null) => target instanceof HTMLElement && target.matches("input, textarea, select, [contenteditable=true]");

/**
 * The Board's task sheet: a non-modal panel docked inside its parent view (the Board, or Chat's "Open full
 * sheet") — it covers only that view, so the user can go elsewhere and come back to it as it was (`taskId`
 * survives section changes). The parent must be `relative`.
 *
 * Left column works like regular Chat: a compact elevated header (title, collapsible description,
 * Thread | Activity) over an independently scrolling transcript that opens at the latest reply, with the
 * run bar and Composer pinned below. The right rail keeps properties, side chats and PR gates.
 */
export function TaskDetailDrawer({ id, initial, onClose, onNavigate, canPrev, canNext }: {
  id: Task["id"]; initial?: Task; onClose: () => void; onNavigate: (direction: number) => void; canPrev: boolean; canNext: boolean;
}) {
  const developerMode = useIsDeveloperMode();
  const editor = useTaskEditor(id, initial);
  const { task, error, roles, editing, cancelEdit, crumbs } = editor;
  const { sendTaskMessage, openThread, thread, role, runs, secretRequests } = useHelmStore(useShallow((state) => ({
    sendTaskMessage: state.sendTaskMessage, openThread: state.openThread, role: defaultRoleOf(state),
    thread: taskPrimaryThread(task, state.threads, id), runs: state.runs, secretRequests: state.secretRequests,
  })));
  const sideChats = useHelmStore(useShallow((state) => state.threads.filter((item) => item.taskId === id && item.kind === "side_chat")));
  const [pane, setPane] = useState<"thread" | "activity">("thread");
  const [showDescription, setShowDescription] = useState(true);
  const sheetWidth = useResizablePane("task-sheet-width", { defaultSize: 1080, min: 640, max: 1400 });
  const railWidth = useResizablePane("task-sheet-rail", { defaultSize: 296, min: 220, max: 480 });
  /** Bumped when the owner sends, so the transcript remounts pinned to the bottom and follows the reply. */
  const [followNonce, setFollowNonce] = useState(0);
  const actions = useRef({ onNavigate, canPrev, canNext, onClose, editing, cancelEdit });
  actions.current = { onNavigate, canPrev, canNext, onClose, editing, cancelEdit };
  const threadId = task?.threadId ?? thread?.id;
  useThreadRead(threadId);
  const messageCount = useHelmStore((state) => threadId ? state.messages[threadId]?.length ?? 0 : 0);
  const running = useHelmStore((state) => !!threadId && state.runs.some((run) => run.threadId === threadId && !isTerminalRunStatus(run.status)));
  const archived = thread?.status === "archived";

  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      // A dialog above the Board owns the keyboard.
      if (useHelmStore.getState().overlayModalCount > 0 || document.querySelector("dialog[open]")) return;
      const options = actions.current;
      if (fromField(event.target)) {
        if (event.key === "Escape" && options.editing === "description") { event.preventDefault(); options.cancelEdit(); }
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        if (options.editing) options.cancelEdit(); else options.onClose();
        return;
      }
      // Every other printable key starts a message in the composer below (see ChatPane).
      if (event.key === "[" && options.canPrev) { event.preventDefault(); options.onNavigate(-1); }
      if (event.key === "]" && options.canNext) { event.preventDefault(); options.onNavigate(1); }
    };
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  }, []);

  // Docked inside the parent view (never a top-layer <dialog>): the rest of the page stays
  // usable while a task is open. The scrim only covers the Board itself.
  return <div data-task-sheet={id} className="absolute inset-0 z-20 overflow-hidden">
    <button type="button" tabIndex={-1} aria-label="Close task" data-task-sheet-scrim onClick={onClose}
      className="absolute inset-0 block size-full cursor-default bg-scrim/60 animate-fade-in" />
    <section role="region" aria-label={task?.title ?? "Task detail"}
      style={{ width: `min(${sheetWidth.size}px, calc(100% - 36px))` }}
      className="@container absolute inset-y-0 right-0 flex flex-col border-l border-line-2 bg-canvas text-fg shadow-pop animate-slide-in">
    <ResizeHandle
      orientation="vertical"
      edge="start"
      size={sheetWidth.size}
      min={640}
      max={1400}
      defaultSize={1080}
      onResize={sheetWidth.setSize}
      onReset={sheetWidth.reset}
      onDraggingChange={sheetWidth.setDragging}
      label="Resize task sheet"
      className="absolute inset-y-0 -left-[4px] z-30"
    />
    <header className="flex h-[52px] shrink-0 items-center gap-2 border-b border-line pr-3 pl-5">
      <span className="text-sm text-fg-3">Work</span><ChevronRight size={13} className="text-fg-3" />
      {task && <TaskStatusMenu task={task} size={13} className="-mx-1.5" onChanged={editor.syncTask} />}
      <CopyKey taskKey={task?.key} />
      <TaskT3HeaderPill taskId={id} />
      <div className="ml-auto flex items-center gap-0.5">
        {developerMode && threadId && <><CopyDebugLinkButton target={{ kind: "thread", threadId }} /><span className="mx-1 h-4 w-px bg-line" /></>}
        <button className="icon-btn" aria-label="Previous task" title="Previous task  [" disabled={!canPrev} onClick={() => onNavigate(-1)}><ChevronUp size={15} /></button>
        <button className="icon-btn" aria-label="Next task" title="Next task  ]" disabled={!canNext} onClick={() => onNavigate(1)}><ChevronDown size={15} /></button>
        <span className="mx-1 h-4 w-px bg-line" />
        <button className="icon-btn" aria-label="Close task" title="Close  Esc" onClick={onClose}><X size={15} /></button>
      </div>
    </header>
    {!task ? <div className="grid flex-1 place-items-center">{error ? <EmptyState title="Couldn’t load this task">{error}</EmptyState> : <Spinner />}</div>
      : <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          {/* Elevated header tray: title, collapsible brief, pane switcher. Never scrolls with the chat. */}
          <div data-task-sheet-header className="relative z-10 shrink-0 border-b border-line-2 bg-surface shadow-dock">
            <div className="mx-auto flex max-w-[740px] flex-col gap-3 px-4 pt-4 pb-3">
              <TaskTitle editor={editor} compact />
              {(showDescription || editing === "description") && <div data-task-description
                className={cx("overflow-y-auto overscroll-contain", editing !== "description" && "fade-bottom max-h-[24vh]")}>
                <TaskDescription editor={editor} />
              </div>}
              <div className="flex items-center gap-3">
                <Segmented label="Task pane" value={pane} onChange={setPane} options={[
                  { value: "thread", label: <><MessageSquare size={12} /> Chat</>, count: messageCount },
                  { value: "activity", label: <><Activity size={12} /> Activity</>, count: crumbs.length },
                ]} />
                <button type="button" data-task-description-toggle aria-expanded={showDescription} onClick={() => setShowDescription(!showDescription)}
                  className="btn btn-ghost ml-auto h-7 px-2 text-xs text-fg-3">
                  {showDescription ? <ChevronUp size={12} /> : <ChevronDown size={12} />} Description
                </button>
              </div>
            </div>
          </div>

          {/* Helm's shared chat body: the transcript opens at the latest reply and follows new ones; Activity
              swaps in above the same composer so a reply can be typed from either pane. */}
          <div data-task-sheet-pane={pane} className="flex min-h-0 flex-1 flex-col">
            <ChatSurface size="full" threadId={threadId} taskId={id} role={role} running={running} archived={archived} docked
              placeholder={archived ? "This chat is archived" : "Message Helm…"}
              transcriptKey={`${threadId ?? "none"}:${followNonce}`} composerKey={id}
              emptyState={<ChatWelcome compact slug={role?.slug} title="Brief Helm on this task">
                Your first reply opens the task’s chat and wakes Helm.</ChatWelcome>}
              body={pane === "activity" ? <div className="min-h-0 flex-1 overflow-y-auto">
                <div className="mx-auto max-w-[740px] px-4 py-6"><TaskActivity crumbs={crumbs} roles={roles} /></div>
              </div> : undefined}
              send={async (content, opts) => {
                // Replies land in the chat: show it, pinned to the bottom, following the streaming answer.
                setPane("thread");
                setFollowNonce((value) => value + 1);
                await sendTaskMessage(task, content, opts);
              }} />
          </div>
        </div>

        <ResizeHandle
          orientation="vertical"
          edge="start"
          size={railWidth.size}
          min={220}
          max={480}
          defaultSize={296}
          onResize={railWidth.setSize}
          onReset={railWidth.reset}
          onDraggingChange={railWidth.setDragging}
          label="Resize task properties panel"
          className="hidden @[680px]:block"
        />
        <aside style={{ width: railWidth.size }} className="hidden @[680px]:flex shrink-0 flex-col gap-6 overflow-y-auto border-l border-line bg-rail px-5 py-5">
          <TaskProperties editor={editor} />

          {sideChats.length > 0 && <section className="flex flex-col">
            <h2 className="section-title mb-2">Side chats</h2>
            {[...sideChats].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((chat) => (
              <ChatPreview
                key={chat.id}
                thread={chat}
                runs={runs}
                secretRequests={secretRequests}
                subtitle={[roles.find((r) => r.id === chat.roleId)?.name ?? "Helm", age(chat.updatedAt), chat.status === "archived" && "archived"].filter(Boolean).join(" · ")}
                compact
                onOpen={() => openThread(chat.id)}
              />
            ))}
          </section>}

          {(threadId ?? sideChats[0]?.id) && <section data-task-links-section className="flex flex-col">
            <h2 className="section-title mb-2">Links</h2>
            <ThreadLinksBar threadId={(threadId ?? sideChats[0]!.id)} taskId={id} align="right" />
          </section>}

          <TaskT3Threads taskId={id} />
          <TaskPullRequest editor={editor} />
        </aside>
      </div>}
    </section>
  </div>;
}

/**
 * The linked task docked in a Chat thread — adapts between a top collapsible panel (`placement="top"`,
 * for tall/high-def displays) and a full-height right sidebar (`placement="right"`, for shorter wide
 * screens like a MacBook Air). Uses the same live title / description / properties / PR & gates editors
 * as {@link TaskDetailDrawer}, plus Activity behind a toggle, and lets the user toggle placement anytime.
 */
export function TaskTopPanel({
  id, initial, placement = "top", canDockRight = true, onTogglePlacement, onCollapse, onOpenSheet, onOpenBoard, linkedThread,
}: {
  id: Task["id"]; initial?: Task;
  /** Where the panel is docked: above the transcript (`"top"`) or as a right sidebar (`"right"`). */
  placement?: TaskPanelPlacement;
  /** Whether the canvas is wide enough to dock on the right sidebar. */
  canDockRight?: boolean;
  /** Switch between top panel and right sidebar. */
  onTogglePlacement?: () => void;
  /** The chat this panel sits on: a linked side chat gets Change task / Unlink (never a dedicated task thread). */
  linkedThread?: Thread;
  /** Fold the panel back into the chat's title bar. */
  onCollapse: () => void;
  /** Open the full {@link TaskDetailDrawer} sheet. */
  onOpenSheet?: () => void;
  /** Jump to the task on the Board. */
  onOpenBoard?: () => void;
}) {
  const editor = useTaskEditor(id, initial);
  const { task, error, roles, crumbs } = editor;
  const primaryThread = useHelmStore((state) => taskPrimaryThread(task, state.threads, id));
  const linkThreadId = linkedThread?.id ?? task?.threadId ?? primaryThread?.id;
  const [showActivity, setShowActivity] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  useDismiss(moreRef, moreOpen, setMoreOpen);
  const panelHeight = useResizablePane("task-top-panel", { defaultSize: 280, min: 120, max: 560 });
  const sideWidth = useResizablePane("task-side-panel", { defaultSize: 380, min: 280, max: 560 });
  const unlinking = useAction();
  const sideChat = linkedThread?.kind === "side_chat" ? linkedThread : undefined;
  const dockToggleLabel = placement === "right" ? "Move task panel to top" : "Move task panel to right sidebar";
  const dockToggleDisabled = placement === "top" && !canDockRight;
  const dockToggleTitle = dockToggleDisabled ? "Widen window to dock task panel on the right" : dockToggleLabel;
  const hasMoreActions = Boolean(onTogglePlacement || onOpenBoard || sideChat);

  const actionControls = (
    <div className="flex shrink-0 items-center gap-0.5">
      {placement === "top" && task && <>
        <CopyKey taskKey={task.key} />
        <span aria-hidden className="mx-1 h-4 w-px bg-line" />
      </>}
      {onOpenSheet && <button type="button" className="icon-btn size-7" aria-label="Expand task" title="Open full sheet" onClick={onOpenSheet}><Maximize2 size={13} /></button>}
      {hasMoreActions && (
        <div ref={moreRef} className="relative">
          <button
            type="button"
            data-task-more-trigger
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            aria-label="More task actions"
            title="More actions"
            className={cx("icon-btn size-7", moreOpen && "bg-active text-fg")}
            onClick={() => setMoreOpen((open) => !open)}
          >
            <MoreHorizontal size={14} />
          </button>
          {moreOpen && (
            <div role="menu" aria-label="Task actions" data-task-more-menu
              className="popover absolute top-[calc(100%+4px)] right-0 z-40 flex w-[210px] flex-col gap-0.5 p-1 text-xs animate-pop-in">
              {onTogglePlacement && (
                <button
                  type="button"
                  role="menuitem"
                  data-task-dock-toggle={placement}
                  disabled={dockToggleDisabled}
                  title={dockToggleTitle}
                  onClick={() => { setMoreOpen(false); onTogglePlacement(); }}
                  className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 transition-colors hover:bg-hover hover:text-fg disabled:opacity-45"
                >
                  {placement === "right" ? <PanelTop size={13} /> : <PanelRight size={13} />}
                  <span>{placement === "right" ? "Move to top" : "Move to right sidebar"}</span>
                </button>
              )}
              {onOpenBoard && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setMoreOpen(false); onOpenBoard(); }}
                  className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-fg-2 transition-colors hover:bg-hover hover:text-fg"
                >
                  <ArrowUpRight size={13} />
                  <span>Open in Work</span>
                </button>
              )}
              {sideChat && (
                <>
                  <div className="my-0.5 border-t border-line" />
                  <TaskLinkPicker threadId={sideChat.id} currentTaskId={id} label="Change task"
                    className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-xs text-fg-2 transition-colors hover:bg-hover hover:text-fg">
                    <Replace size={13} />
                    <span>Change linked task</span>
                  </TaskLinkPicker>
                  <button
                    type="button"
                    role="menuitem"
                    data-unlink-task
                    disabled={unlinking.busy}
                    onClick={() => { setMoreOpen(false); void unlinking.run(() => useHelmStore.getState().linkThreadToTask(sideChat.id, null)); }}
                    className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-bad transition-colors hover:bg-bad-soft disabled:opacity-45"
                  >
                    <Unlink size={13} />
                    <span>Unlink task</span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      )}
      <button type="button" className="icon-btn size-7" aria-label="Collapse task details" title="Close" onClick={onCollapse}>
        {placement === "right" ? <X size={14} /> : <ChevronUp size={15} />}
      </button>
    </div>
  );

  const isRight = placement === "right";
  const content = !task
    ? <div className={cx("grid place-items-center", isRight ? "px-5 py-10" : "px-6 py-6")}>
      {error ? <EmptyState title="Couldn’t load this task">{error}</EmptyState> : <Spinner />}
    </div>
    : <div className={cx("flex flex-col", isRight ? "gap-5 px-5 py-4" : "mx-auto max-w-[740px] gap-4 px-6 pt-3 pb-8")}>
      {isRight ? (
        <TaskTitle editor={editor} compact />
      ) : (
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1"><TaskTitle editor={editor} compact /></div>
          <div className="pt-0.5">{actionControls}</div>
        </div>
      )}
      {!isRight && <TaskProperties editor={editor} strip />}
      <TaskDescription editor={editor} />
      {isRight && <TaskProperties editor={editor} />}
      {linkThreadId && <section data-task-links-section className="flex flex-col">
        <h2 className="section-title mb-2">Links</h2>
        <ThreadLinksBar threadId={linkThreadId} taskId={id} compact={!isRight} />
      </section>}
      <TaskT3Threads taskId={id} compact={!isRight} />
      <TaskPullRequest editor={editor} compact={!isRight} />
      <section className="flex flex-col">
        <button type="button" data-task-activity-toggle aria-expanded={showActivity} onClick={() => setShowActivity(!showActivity)}
          className="section-title flex items-center gap-1 self-start text-left hover:text-fg-2">
          {showActivity ? <ChevronDown size={12} /> : <ChevronRight size={12} />} Activity ({crumbs.length})
        </button>
        {showActivity && <div className="mt-2"><TaskActivity crumbs={crumbs} roles={roles} /></div>}
      </section>
    </div>;

  return (
    <section
      data-task-panel={id}
      data-task-top-panel={!isRight ? id : undefined}
      data-task-side-panel={isRight ? id : undefined}
      data-task-panel-placement={placement}
      aria-label={task ? `Task ${task.key}` : "Linked task"}
      style={isRight ? { width: sideWidth.size, maxWidth: "48%" } : undefined}
      className={cx(
        "relative shrink-0 bg-surface animate-fade-in",
        isRight
          ? "flex min-h-0 flex-col border-l border-line"
          : "z-10 border-b border-line-2 shadow-dock",
      )}
    >
      {isRight && (
        <>
          <ResizeHandle
            orientation="vertical"
            edge="start"
            size={sideWidth.size}
            min={280}
            max={560}
            defaultSize={380}
            onResize={sideWidth.setSize}
            onReset={sideWidth.reset}
            onDraggingChange={sideWidth.setDragging}
            label="Resize task sidebar width"
            className="absolute inset-y-0 -left-[4px] z-20"
          />
          <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line px-4">
            {task && <TaskStatusMenu task={task} size={13} className="-mx-1.5" onChanged={editor.syncTask} />}
            <CopyKey taskKey={task?.key} />
            <div className="ml-auto">{actionControls}</div>
          </div>
        </>
      )}
      <div
        data-task-top-scroll={!isRight ? "" : undefined}
        data-task-side-scroll={isRight ? "" : undefined}
        style={!isRight ? { maxHeight: `${panelHeight.size}px` } : undefined}
        className={cx("overflow-y-auto overscroll-contain", isRight ? "min-h-0 flex-1" : "fade-bottom")}
      >
        {content}
      </div>
      {!isRight && (
        <ResizeHandle
          orientation="horizontal"
          edge="end"
          size={panelHeight.size}
          min={120}
          max={560}
          defaultSize={280}
          onResize={panelHeight.setSize}
          onReset={panelHeight.reset}
          onDraggingChange={panelHeight.setDragging}
          label="Resize task panel height"
          className="absolute inset-x-0 -bottom-[5px] z-20"
        />
      )}
    </section>
  );
}
