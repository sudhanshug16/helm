import { useEffect, useRef, useState } from "react";
import {
  Activity, ArrowUpRight, Camera, Check, ChevronDown, ChevronRight, ChevronUp, Circle, Clock, ExternalLink, GitBranch, GitCommitHorizontal, GitPullRequest,
  Copy, MessageSquare, Pencil, Plus, Rocket, ShieldCheck, X,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import {
  canTransitionTask, isPRReadyToShip, TaskPriority, TaskStatus, type Breadcrumb, type Task, type TaskUpdateInput,
} from "@helm/protocol";
import { age, dateTime, modKey, shortTime, taskStatuses, textLabel } from "../lib/presentation";
import { useHelmStore } from "../store/useHelmStore";
import { ActiveRunBar } from "./ActiveRunBar";
import { CopyDebugLinkButton } from "./CopyDebugLinkButton";
import { ModelSwitcher } from "./ModelSwitcher";
import { DecisionCard } from "./DecisionCard";
import { ProjectSelect } from "./ProjectPicker";
import { PriorityIcon, StatusIcon } from "./TaskGlyphs";
import { selectStreamSignal, ThreadMessages, useThreadRead } from "./ThreadMessages";
import { Composer, cx, EmptyState, Kbd, Markdown, openExternal, Pill, PropRow, RoleAvatar, Segmented, Spinner, useAction, useOverlayModal, type Tone } from "./ui";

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
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(timer);
  }, [copied]);
  if (!taskKey) return <span className="font-mono text-sm text-fg-2">Task</span>;
  return <button type="button" title={`Copy ${taskKey}`} aria-label={`Copy ${taskKey}`}
    className="group/key -mx-1 flex items-center gap-1 rounded px-1 font-mono text-sm text-fg-2 transition-colors hover:bg-hover hover:text-fg"
    onClick={() => void navigator.clipboard.writeText(taskKey).then(() => setCopied(true), () => useHelmStore.getState().notify("Couldn’t copy to the clipboard"))}>
    {taskKey}
    {copied ? <Check size={12} className="text-ok" /> : <Copy size={11} className="text-fg-3 opacity-0 transition-opacity group-hover/key:opacity-100 group-focus-visible/key:opacity-100" />}
  </button>;
}

/** Editable label chips: × removes, Enter in the field adds. */
function LabelEditor({ labels, disabled, onChange }: { labels: string[]; disabled: boolean; onChange: (labels: string[]) => void }) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const label = draft.trim();
    if (label && !labels.includes(label)) onChange([...labels, label]);
    setDraft("");
  };
  return <span className="flex flex-wrap items-center gap-1 py-1">
    {labels.map((label) => <span key={label} className="pill gap-0.5 pr-0.5">{label}
      <button type="button" className="grid size-4 place-items-center rounded hover:bg-hover hover:text-fg" aria-label={`Remove label ${label}`} disabled={disabled}
        onClick={() => onChange(labels.filter((item) => item !== label))}><X size={10} /></button></span>)}
    <input className="h-5 min-w-[64px] flex-1 bg-transparent px-0.5 text-xs text-fg outline-none placeholder:text-fg-3" value={draft} disabled={disabled}
      aria-label="Add label" placeholder={labels.length ? "+ label" : "Add label"} maxLength={40}
      onChange={(e) => setDraft(e.target.value)} onBlur={() => { if (draft.trim()) add(); }}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === ",") { e.preventDefault(); add(); } else if (e.key === "Escape" && draft) { e.stopPropagation(); setDraft(""); } }} />
  </span>;
}

export function TaskDetailDrawer({ id, initial, onClose, onNavigate, canPrev, canNext }: {
  id: Task["id"]; initial?: Task; onClose: () => void; onNavigate: (direction: number) => void; canPrev: boolean; canNext: boolean;
}) {
  const { call, roles, loadTask, sendTaskMessage, getCounts, openThread, current, thread, storedCrumbs } = useHelmStore(useShallow((state) => ({
    call: state.call, roles: state.roles, loadTask: state.loadTask, sendTaskMessage: state.sendTaskMessage, getCounts: state.getCounts, openThread: state.openThread,
    current: state.tasks.find((item) => item.id === id) ?? state.history.shipped?.find((item) => item.id === id) ?? state.history.archived?.find((item) => item.id === id),
    thread: state.threads.find((item) => item.taskId === id && item.kind === "task_thread"),
    storedCrumbs: state.breadcrumbs[id],
  })));
  const sideChats = useHelmStore(useShallow((state) => state.threads.filter((item) => item.taskId === id && item.kind === "side_chat")));
  // Pending decisions render inline above the composer (ActiveRunBar); this section keeps the resolved history.
  const resolvedDecisions = useHelmStore(useShallow((state) => state.decisions.filter((item) => item.taskId === id && item.status !== "pending")));
  const [detail, setDetail] = useState<Task | undefined>(initial);
  const task = current ?? detail;
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<"title" | "description">();
  const [draft, setDraft] = useState("");
  const [pane, setPane] = useState<"thread" | "activity">("thread");
  const scroller = useRef<HTMLDivElement>(null);
  /** Follow new replies to the bottom (set when the owner sends, cleared when they scroll away). */
  const follow = useRef(false);
  const action = useAction();
  const actions = useRef({ onNavigate, canPrev, canNext });
  actions.current = { onNavigate, canPrev, canNext };
  const dialog = useRef<HTMLDialogElement>(null);
  const focus = useRef<HTMLElement | null>(null);
  /** Set when Escape cancels the title edit, so the textarea's blur doesn't save it. */
  const skipBlurSave = useRef(false);
  // The native browser view paints above the page; hide it while the drawer is open.
  useOverlayModal();
  const threadId = task?.threadId ?? thread?.id;
  useThreadRead(threadId);
  const messageCount = useHelmStore((state) => threadId ? state.messages[threadId]?.length ?? 0 : 0);
  const streamed = useHelmStore(selectStreamSignal(threadId));
  useEffect(() => {
    const node = scroller.current;
    if (pane === "thread" && follow.current && node) node.scrollTop = node.scrollHeight;
  }, [pane, messageCount, streamed]);

  useEffect(() => {
    focus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.current?.showModal();
    return () => focus.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    let cancelled = false;
    void call("tasks.get", { id }).then(({ task, breadcrumbs }) => {
      if (cancelled) return;
      setDetail(task);
      useHelmStore.setState((previous) => ({ breadcrumbs: {
        ...previous.breadcrumbs, [id]: [...new Map([...breadcrumbs, ...(previous.breadcrumbs[id] ?? [])].map((crumb) => [crumb.id, crumb])).values()],
      } }));
    }).catch((reason: Error) => { if (!cancelled) setError(reason.message); });
    return () => { cancelled = true; };
  }, [id, call]);
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLElement && event.target.matches("input, textarea, select, [contenteditable=true]")) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const options = actions.current;
      if ((event.key === "[" || event.key === "k") && options.canPrev) { event.preventDefault(); options.onNavigate(-1); }
      if ((event.key === "]" || event.key === "j") && options.canNext) { event.preventDefault(); options.onNavigate(1); }
    };
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  }, []);

  const update = async (patch: TaskUpdateInput) => {
    const result = await call("tasks.update", { id, patch });
    setDetail(result.task);
    useHelmStore.setState((previous) => {
      const { task } = result;
      const replace = (items: Task[] | undefined, status: Task["status"]) => items
        ?.filter((item) => item.id !== id).concat(task.status === status ? [task] : []);
      return {
        tasks: previous.tasks.filter((item) => item.id !== id).concat(task.status !== "shipped" && task.status !== "archived" ? [task] : []),
        history: { shipped: replace(previous.history.shipped, "shipped"), archived: replace(previous.history.archived, "archived") },
      };
    });
    void loadTask(id).catch(() => {});
    if (patch.status) void getCounts().catch(() => {});
  };
  const startEdit = (field: "title" | "description") => {
    if (!task) return;
    skipBlurSave.current = false;
    setDraft(field === "title" ? task.title : task.description);
    setEditing(field);
  };
  const saveEdit = () => void action.run(async () => {
    if (!editing) return;
    const value = editing === "title" ? draft.trim() : draft;
    if (editing === "title" && !value) return;
    await update(editing === "title" ? { title: value } : { description: value });
    setEditing(undefined);
  });

  const owner = roles.find((role) => role.id === task?.ownerRoleId);
  const crumbs = [...(storedCrumbs ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  const decisions = [...resolvedDecisions].sort((a, b) => (b.resolvedAt ?? b.createdAt).localeCompare(a.resolvedAt ?? a.createdAt));
  const pr = task?.pr;

  return <dialog ref={dialog} aria-label={task?.title ?? "Task detail"}
    className="fixed inset-y-0 right-0 left-auto m-0 hidden h-full max-h-none w-[min(1080px,calc(100vw-72px))] max-w-none flex-col border-l border-line-2 bg-canvas p-0 text-fg shadow-pop animate-slide-in backdrop:bg-scrim backdrop:animate-fade-in open:flex"
    onCancel={(event) => { event.preventDefault(); if (editing) setEditing(undefined); else onClose(); }}
    onMouseDown={(event) => { if (event.target === event.currentTarget && event.clientX < event.currentTarget.getBoundingClientRect().left) onClose(); }}>
    <header className="flex h-[52px] shrink-0 items-center gap-2 border-b border-line pr-[calc(0.75rem+var(--wc-pad,0px))] pl-5">
      <span className="text-sm text-fg-3">Board</span><ChevronRight size={13} className="text-fg-3" />
      {task && <StatusIcon status={task.status} size={13} />}
      <CopyKey taskKey={task?.key} />
      <div className="ml-auto flex items-center gap-0.5">
        {threadId && <><CopyDebugLinkButton target={{ kind: "thread", threadId }} /><span className="mx-1 h-4 w-px bg-line" /></>}
        <button className="icon-btn" aria-label="Previous task" title="Previous task  [" disabled={!canPrev} onClick={() => onNavigate(-1)}><ChevronUp size={15} /></button>
        <button className="icon-btn" aria-label="Next task" title="Next task  ]" disabled={!canNext} onClick={() => onNavigate(1)}><ChevronDown size={15} /></button>
        <span className="mx-1 h-4 w-px bg-line" />
        <button className="icon-btn" aria-label="Close task" title="Close  Esc" onClick={onClose}><X size={15} /></button>
      </div>
    </header>
    {!task ? <div className="grid flex-1 place-items-center">{error ? <EmptyState title="Couldn’t load this task">{error}</EmptyState> : <Spinner />}</div>
      : <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto" onScroll={(event) => {
            const node = event.currentTarget;
            follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 120;
          }}>
            <div className="mx-auto flex max-w-[720px] flex-col gap-7 px-8 pt-7 pb-8">
              <div>
                {editing === "title"
                  ? <textarea autoFocus value={draft} rows={1} maxLength={300} aria-label="Task title" onChange={(e) => setDraft(e.target.value)}
                    onBlur={() => { if (skipBlurSave.current) { skipBlurSave.current = false; return; } saveEdit(); }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") { e.preventDefault(); saveEdit(); }
                      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); skipBlurSave.current = true; setEditing(undefined); }
                    }}
                    className="block w-full resize-none rounded-md bg-field px-1.5 py-0.5 -mx-1.5 text-[22px] leading-[30px] font-semibold tracking-[-0.02em] text-fg outline-none" />
                  : <h1 className="-mx-1.5 text-[22px] leading-[30px] font-semibold tracking-[-0.02em] text-fg">
                    <button type="button" onClick={() => startEdit("title")} title="Edit title (Enter / F2)"
                      onKeyDown={(e) => { if (isTitleEditKey(e.key)) { e.preventDefault(); startEdit("title"); } }}
                      className="group/title flex w-full cursor-text items-start gap-2 rounded-md px-1.5 py-0.5 text-left transition-colors hover:bg-hover">
                      <span className="min-w-0 flex-1">{task.title}</span>
                      <Pencil size={14} aria-hidden className="mt-2 shrink-0 text-fg-3 opacity-0 transition-opacity group-hover/title:opacity-100 group-focus-visible/title:opacity-100" />
                    </button></h1>}
                <p className="mt-1.5 text-sm text-fg-3">Opened by {task.createdBy} · {dateTime(task.createdAt)}</p>
              </div>

              <section className="group/desc">
                {editing === "description" ? <div className="flex flex-col gap-2">
                  <textarea autoFocus className="field min-h-[160px] font-mono text-sm" value={draft} onChange={(e) => setDraft(e.target.value)}
                    aria-label="Markdown description" placeholder="Add context in Markdown…"
                    onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) saveEdit(); }} />
                  <div className="flex items-center gap-2"><span className="text-2xs text-fg-3"><Kbd>{modKey}↵</Kbd> save · <Kbd>Esc</Kbd> cancel</span>
                    <button className="btn btn-ghost ml-auto" onClick={() => setEditing(undefined)}>Cancel</button>
                    <button className="btn btn-primary" disabled={action.busy} onClick={saveEdit}>Save</button></div>
                </div> : task.description
                  ? <div className="relative"><Markdown content={task.description} />
                    <button className="btn btn-ghost absolute -top-1 right-0 h-6 px-1.5 opacity-0 transition-opacity group-hover/desc:opacity-100 focus-visible:opacity-100" onClick={() => startEdit("description")}><Pencil size={12} /> Edit</button></div>
                  : <button onClick={() => startEdit("description")} className="text-sm text-fg-3 hover:text-fg-2">Add a description…</button>}
              </section>

              {decisions.length > 0 && <section className="flex flex-col gap-3">
                <h2 className="section-title">Resolved decisions</h2>
                {decisions.map((item) => <DecisionCard decision={item} key={item.id} compact />)}
              </section>}

              <section className="flex flex-col gap-4">
                <div className="flex items-center gap-3 border-b border-line pb-2">
                  <Segmented label="Task pane" size="sm" value={pane} onChange={setPane} options={[
                    { value: "thread", label: <><MessageSquare size={12} /> Thread</>, count: messageCount },
                    { value: "activity", label: <><Activity size={12} /> Activity</>, count: crumbs.length },
                  ]} />
                </div>
                {pane === "thread" ? <ThreadMessages key={threadId} threadId={threadId} variant="document" />
                  : crumbs.length ? <ol className="relative flex flex-col">
                    <span aria-hidden className="absolute top-3 bottom-3 left-[11px] w-px bg-line" />
                    {crumbs.map((crumb) => {
                      const Icon = crumbIcon(crumb.kind);
                      const actor = roles.find((role) => role.id === crumb.actorId)?.name ?? (crumb.actorId === "system" ? "Helm" : crumb.actorId);
                      return <li key={crumb.id} className="relative flex items-start gap-3 py-1.5">
                        <span className="relative z-[1] grid size-[23px] shrink-0 place-items-center rounded-full border border-line bg-canvas text-fg-3"><Icon size={11} strokeWidth={2} /></span>
                        <span className="min-w-0 flex-1 pt-0.5 text-sm"><span className="text-fg">{crumb.label}</span>
                          <span className="text-fg-3"> · {actor}</span></span>
                        <time className="shrink-0 pt-0.5 text-xs text-fg-3 tnum" dateTime={crumb.createdAt} title={dateTime(crumb.createdAt)}>{shortTime(crumb.createdAt)}</time>
                      </li>;
                    })}
                  </ol> : <p className="text-sm text-fg-3">No activity recorded yet.</p>}
              </section>
            </div>
          </div>
          <div className="shrink-0 px-8 pb-5">
            <div className="mx-auto max-w-[720px]">
              <ActiveRunBar threadId={threadId} taskId={id} />
              <Composer placeholder={thread?.status === "archived" ? "Thread archived" : `Reply to ${owner?.name ?? "the agent"} — Enter wakes it…`}
                disabled={thread?.status === "archived"}
                actions={owner && <ModelSwitcher role={owner} disabled={thread?.status === "archived"} />}
                send={async (text) => {
                  // Replies land in the thread: show it and follow the streaming answer.
                  setPane("thread");
                  follow.current = true;
                  await sendTaskMessage(task, text);
                }} />
            </div>
          </div>
        </div>

        <aside className="flex w-[296px] shrink-0 flex-col gap-6 overflow-y-auto border-l border-line bg-rail px-5 py-5">
          <section className="flex flex-col gap-0.5">
            <h2 className="section-title mb-2">Properties</h2>
            <PropRow label="Status"><div className="relative flex items-center">
              <span className="pointer-events-none absolute left-2"><StatusIcon status={task.status} size={13} /></span>
              <select className="field h-7 pl-7 text-sm" aria-label="Status" value={task.status} disabled={action.busy}
                onChange={(e) => void action.run(() => update({ status: TaskStatus.parse(e.target.value) }))}>
                {TaskStatus.options.filter((status) => status === task.status || canTransitionTask(task.status, status)).map((status) =>
                  <option key={status} value={status}>{taskStatuses[status]}</option>)}
              </select></div></PropRow>
            <PropRow label="Priority"><div className="relative flex items-center">
              <span className="pointer-events-none absolute left-2"><PriorityIcon priority={task.priority} size={13} /></span>
              <select className="field h-7 pl-7 text-sm" aria-label="Priority" value={task.priority} disabled={action.busy}
                onChange={(e) => void action.run(() => update({ priority: TaskPriority.parse(e.target.value) }))}>
                {TaskPriority.options.map((priority) => <option key={priority} value={priority}>{textLabel(priority)}</option>)}
              </select></div></PropRow>
            <PropRow label="Project"><ProjectSelect value={task.projectId ?? null} disabled={action.busy}
              onChange={(projectId) => void action.run(() => update({ projectId }))} /></PropRow>
            <PropRow label="Owner"><div className="relative flex items-center">
              {owner && <span className="pointer-events-none absolute left-1.5"><RoleAvatar slug={owner.slug} size="sm" /></span>}
              <select className={cx("field h-7 text-sm", owner && "pl-7")} aria-label="Owner role" value={task.ownerRoleId ?? ""} disabled={action.busy}
                onChange={(e) => void action.run(() => update({ ownerRoleId: (e.target.value || null) as TaskUpdateInput["ownerRoleId"] }))}>
                <option value="">Unassigned</option>
                {roles.map((role) => <option key={role.id} value={role.id}>{role.name}</option>)}
              </select></div></PropRow>
            <PropRow label="Due"><div className="flex items-center gap-1">
              <input key={task.dueAt ?? "none"} type="datetime-local" className="field h-7 min-w-0 flex-1 text-xs tnum" aria-label="Due date" defaultValue={toLocalInput(task.dueAt)}
                disabled={action.busy} onBlur={(e) => {
                  const value = e.currentTarget.value;
                  const next = value ? new Date(value).toISOString() : null;
                  if (next !== (task.dueAt ?? null) && (!value || !Number.isNaN(new Date(value).getTime()))) void action.run(() => update({ dueAt: next }));
                }} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} />
              {task.dueAt && <button type="button" className="icon-btn size-6" aria-label="Clear due date" title="Clear due date" disabled={action.busy}
                onClick={() => void action.run(() => update({ dueAt: null }))}><X size={12} /></button>}
            </div></PropRow>
            <PropRow label="Labels"><LabelEditor labels={task.labels} disabled={action.busy} onChange={(labels) => void action.run(() => update({ labels }))} /></PropRow>
            <PropRow label="Updated"><span className="px-0.5 text-fg-2 tnum">{dateTime(task.updatedAt)}</span></PropRow>
          </section>

          {sideChats.length > 0 && <section className="flex flex-col">
            <h2 className="section-title mb-2">Side chats</h2>
            {[...sideChats].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((chat) => <button key={chat.id} type="button" onClick={() => openThread(chat.id)}
              className="group flex items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-hover">
              {chat.parentThreadId ? <GitBranch size={13} className="shrink-0 text-fg-3" /> : <MessageSquare size={13} className="shrink-0 text-fg-3" />}
              <span className="min-w-0 flex-1"><span className="block truncate text-sm text-fg">{chat.title || "Untitled side chat"}</span>
                <span className="block text-2xs text-fg-3 tnum">{roles.find((role) => role.id === chat.roleId)?.name ?? "Agent"} · {age(chat.updatedAt)}{chat.status === "archived" ? " · archived" : ""}</span></span>
              {chat.unreadCount > 0 && <span className="size-1.5 shrink-0 rounded-full bg-info" aria-label="Unread" />}
              <ArrowUpRight size={12} className="shrink-0 text-fg-3 opacity-0 group-hover:opacity-100" />
            </button>)}
          </section>}

          <section className="flex flex-col">
            <h2 className="section-title mb-2">Pull request & gates</h2>
            {pr ? <>
              <button className="group flex items-center gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-left transition-colors hover:border-line-2"
                onClick={() => void action.run(() => openExternal(pr.url))}>
                <GitPullRequest size={14} className={isPRReadyToShip(pr) ? "text-ok" : "text-fg-2"} />
                <span className="min-w-0 flex-1"><span className="block text-sm font-medium tnum">#{pr.number}</span>
                  <span className="block truncate font-mono text-2xs text-fg-3">{pr.repo}</span></span>
                <ExternalLink size={12} className="text-fg-3 group-hover:text-fg-2" />
              </button>
              <p className="mt-2 mb-1 flex items-center gap-1.5 font-mono text-2xs text-fg-3"><GitCommitHorizontal size={12} />{pr.headSha.slice(0, 12)}</p>
              <Gate icon={Circle} label="CI" tone={pr.ciStatus === "passed" ? "ok" : pr.ciStatus === "failed" ? "bad" : pr.ciStatus === "none" ? "quiet" : "warn"} value={textLabel(pr.ciStatus)} />
              <Gate icon={ShieldCheck} label="Codex" tone={pr.codexClean && pr.codexReviewSha === pr.headSha ? "ok" : pr.codexReviewSha === pr.headSha ? "bad" : "warn"}
                value={pr.codexReviewSha === pr.headSha ? pr.codexClean ? `Clean · ${pr.headSha.slice(0, 7)}` : "Findings" : pr.codexReviewSha ? "Stale review" : "Awaiting"} />
              <Gate icon={Camera} label="UX screenshots" tone={pr.screenshotsAttached ? "ok" : pr.hasUxChanges ? "warn" : "quiet"}
                value={pr.screenshotsAttached ? "Attached" : pr.hasUxChanges ? "Required" : "Not needed"} />
              <Gate icon={Rocket} label="Deploy" tone={pr.deployStatus === "deployed" ? "ok" : pr.deployStatus === "failed" || pr.deployStatus === "rolled_back" ? "bad" : "quiet"} value={textLabel(pr.deployStatus)} />
              <div className={cx("mt-3 flex items-center gap-2 rounded-lg px-3 py-2 text-sm", isPRReadyToShip(pr) ? "bg-ok-soft text-ok" : "bg-field text-fg-3")}>
                {isPRReadyToShip(pr) ? <><Check size={13} /> Ready to ship</> : <><Clock size={13} /> Waiting on gates</>}
              </div>
            </> : <p className="rounded-lg border border-dashed border-line px-3 py-3 text-sm text-fg-3">No pull request linked. Agents attach one when they open a PR.</p>}
          </section>
        </aside>
      </div>}
  </dialog>;
}
