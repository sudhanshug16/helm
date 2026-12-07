import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft, ArrowRight, Camera, Check, ChevronRight, Circle, Clock, ExternalLink, GitCommitHorizontal, GitPullRequest,
  ListChecks, MessageCircle, Plus, Rocket, ShieldCheck, X,
} from "lucide-react";
import { canTransitionTask, isPRReadyToShip, TaskDomain, TaskPriority, TaskStatus, type Breadcrumb, type Task, type TaskUpdateInput } from "@helm/protocol";
import { dateTime, domains, priorityTone, taskStatuses, textLabel } from "../lib/presentation";
import { useHelmStore } from "../store/useHelmStore";
import { DecisionCard } from "./DecisionCard";
import { ThreadMessages, useThreadRead } from "./ThreadMessages";
import { Badge, Composer, Empty, Markdown, Modal, openExternal, RoleAvatar, useAction } from "./ui";

const crumbIcon = (kind: Breadcrumb["kind"]) => {
  if (kind.startsWith("pr_")) return GitPullRequest;
  if (kind.startsWith("decision_") || kind === "review_completed") return ShieldCheck;
  if (kind.startsWith("agent_run")) return Clock;
  if (kind.startsWith("deploy_")) return Rocket;
  if (kind === "comment") return MessageCircle;
  if (kind === "task_created") return Plus;
  if (kind === "ci_status_changed") return GitCommitHorizontal;
  return Circle;
};

export function TaskDetailDrawer({ id, initial, onClose, onNavigate, canPrev, canNext, keyAllowed }: {
  id: Task["id"]; initial?: Task; onClose: () => void; onNavigate: (direction: number) => void;
  canPrev: boolean; canNext: boolean; keyAllowed: (target: EventTarget | null) => boolean;
}) {
  const state = useHelmStore();
  const { call, roles, loadTask, sendTaskMessage } = state;
  const current = state.tasks.find((item) => item.id === id) ?? state.history.shipped?.find((item) => item.id === id)
    ?? state.history.archived?.find((item) => item.id === id);
  const [detail, setDetail] = useState<Task | undefined>(initial);
  const task = current ?? detail;
  const [error, setError] = useState("");
  const [editor, setEditor] = useState<"title" | "description">();
  const action = useAction();
  const actions = useRef({ onNavigate, canPrev, canNext, keyAllowed });
  actions.current = { onNavigate, canPrev, canNext, keyAllowed };
  const dialog = useRef<HTMLDialogElement>(null);
  const focus = useRef<HTMLElement | null>(null);
  const thread = state.threads.find((item) => item.taskId === id && item.kind === "task_thread");
  const threadId = task?.threadId ?? thread?.id;
  useThreadRead(threadId);

  useEffect(() => {
    const element = dialog.current;
    focus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    element?.showModal();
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
      const options = actions.current;
      if (options.keyAllowed(event.target) && event.target !== dialog.current &&
          event.target instanceof HTMLElement && event.target.matches("input, textarea, select, [contenteditable=true]")) return;
      if (event.key === "[" && options.canPrev) options.onNavigate(-1);
      if (event.key === "]" && options.canNext) options.onNavigate(1);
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
    if (patch.status) void state.getCounts().catch(() => {});
  };

  const owner = roles.find((role) => role.id === task?.ownerRoleId);
  const crumbs = [...(state.breadcrumbs[id] ?? [])].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const decisions = state.decisions.filter((item) => item.taskId === id);
  return <dialog ref={dialog} className="detail-drawer" aria-label={task?.title ?? "Task detail"}
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <header className="drawer-top">
      <div><strong>Task Board</strong><ChevronRight size={14} /><span className="mono">{task?.key ?? "Task"}</span></div>
      <div><button className="icon-btn" aria-label="Previous task" title="Previous task [" disabled={!canPrev} onClick={() => onNavigate(-1)}><ArrowLeft size={17} /></button>
        <button className="icon-btn" aria-label="Next task" title="Next task ]" disabled={!canNext} onClick={() => onNavigate(1)}><ArrowRight size={17} /></button>
        <button className="icon-btn" aria-label="Close task" title="Close task (Esc)" onClick={onClose}><X size={19} /></button></div>
    </header>
    {!task ? <Empty>{error || "Loading task…"}</Empty> : <div className="drawer-grid">
      <div className="drawer-main">
        <div className="drawer-title"><div className="inline-gap"><Badge tone="accent">{domains[task.domain]}</Badge><Badge tone={priorityTone[task.priority]}>{textLabel(task.priority)}</Badge></div>
          <button type="button" className="edit-title" title="Edit task title" onClick={() => setEditor("title")}><h1>{task.title}</h1></button>
          <p>Created by {task.createdBy} · {dateTime(task.createdAt)}</p>
        </div>
        <section className="drawer-section"><header><h2>Description</h2><button className="btn subtle" onClick={() => setEditor("description")}>Edit</button></header>
          {task.description ? <Markdown content={task.description} /> : <p className="muted">No description yet.</p>}
        </section>
        {decisions.length > 0 && <section className="drawer-section"><header><h2>Decisions</h2></header>
          <div className="stack">{decisions.map((item) => <DecisionCard decision={item} key={item.id} compact />)}</div>
        </section>}
        <section className="drawer-section"><header><h2>Thread</h2></header><ThreadMessages key={threadId} threadId={threadId} />
          <Composer placeholder="Reply and wake the agent…" disabled={thread?.status === "archived"} send={(text) => sendTaskMessage(task, text)} />
        </section>
        <section className="drawer-section"><header><h2>Timeline</h2><Badge>{crumbs.length}</Badge></header>
          <ol className="breadcrumb-timeline">{crumbs.map((crumb) => {
            const Icon = crumbIcon(crumb.kind);
            const actor = roles.find((role) => role.id === crumb.actorId)?.name ?? crumb.actorId;
            return <li key={crumb.id}><span className="timeline-icon"><Icon size={14} /></span>
              <div><strong>{crumb.label}</strong><small>{actor} · {dateTime(crumb.createdAt)}</small></div></li>;
          })}</ol>
          {!crumbs.length && <p className="muted">No activity recorded.</p>}
        </section>
      </div>
      <aside className="inspector">
        <section><h2>Properties</h2>
          <label>Status<select value={task.status} disabled={action.busy} onChange={(e) => void action.run(() => update({ status: TaskStatus.parse(e.target.value) }))}>
            {TaskStatus.options.filter((status) => canTransitionTask(task.status, status)).map((status) => <option key={status} value={status}>{taskStatuses[status]}</option>)}
          </select></label>
          <label>Domain<select value={task.domain} disabled={action.busy} onChange={(e) => void action.run(() => update({ domain: TaskDomain.parse(e.target.value) }))}>
            {TaskDomain.options.map((domain) => <option key={domain} value={domain}>{domains[domain]}</option>)}
          </select></label>
          <label>Priority<select value={task.priority} disabled={action.busy} onChange={(e) => void action.run(() => update({ priority: TaskPriority.parse(e.target.value) }))}>
            {TaskPriority.options.map((priority) => <option key={priority} value={priority}>{textLabel(priority)}</option>)}
          </select></label>
          <label>Owner<span className="inline-gap"><RoleAvatar slug={owner?.slug} /> {owner?.name ?? "Unassigned"}</span></label>
          {task.dueAt && <label>SLA<span>{dateTime(task.dueAt)}</span></label>}
        </section>
        <section><h2><ListChecks size={16} /> PR & gates</h2>
          {task.pr ? <><button className="btn pr-link" onClick={() => void action.run(() => openExternal(task.pr!.url))}>
            <GitPullRequest size={15} /> #{task.pr.number} <ExternalLink size={13} /></button>
            <p className="mono head-sha">{task.pr.headSha.slice(0, 12)}</p>
            <div className="gate"><span><Circle size={13} /> CI</span><Badge tone={task.pr.ciStatus === "passed" ? "green" : task.pr.ciStatus === "failed" ? "danger" : "amber"}>{textLabel(task.pr.ciStatus)}</Badge></div>
            <div className="gate"><span><ShieldCheck size={14} /> Codex</span><Badge tone={task.pr.codexClean && task.pr.codexReviewSha === task.pr.headSha ? "green" : "amber"}>
              {task.pr.codexReviewSha === task.pr.headSha ? task.pr.codexClean ? "Head clean" : "Findings" : task.pr.codexReviewSha ? "Stale review" : "Awaiting review"}</Badge></div>
            <div className="gate"><span><Camera size={14} /> UX evidence</span><Badge tone={task.pr.screenshotsAttached ? "green" : task.pr.hasUxChanges ? "amber" : "quiet"}>
              {task.pr.screenshotsAttached ? "Attached" : task.pr.hasUxChanges ? "Required" : "No UX changes"}</Badge></div>
            <div className="gate"><span><Rocket size={14} /> Deploy</span><Badge>{textLabel(task.pr.deployStatus)}</Badge></div>
            {isPRReadyToShip(task.pr) && <Badge tone="green"><Check size={13} /> Ready to ship</Badge>}
          </> : <p className="muted">No pull request linked.</p>}
        </section>
      </aside>
    </div>}
    {task && editor && <Modal title={editor === "title" ? "Edit title" : "Edit description"} onClose={() => setEditor(undefined)}>
      <form className="modal-form" onSubmit={(event) => {
        event.preventDefault();
        const value = String(new FormData(event.currentTarget).get("value") ?? "");
        void action.run(async () => {
          await update(editor === "title" ? { title: value.trim() } : { description: value });
          setEditor(undefined);
        });
      }}>
        {editor === "title" ? <input aria-label="Title" name="value" defaultValue={task.title} maxLength={300} required autoFocus />
          : <textarea aria-label="Markdown description" name="value" defaultValue={task.description} rows={9} autoFocus />}
        <button className="btn primary" disabled={action.busy}>Save changes</button>
      </form>
    </Modal>}
  </dialog>;
}
