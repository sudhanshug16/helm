import { useEffect, useMemo, useRef, useState } from "react";
import {
  Archive, ArrowRight, Bell, Check, Circle, CircleCheck, CircleDot, CircleHelp, Columns3, CornerDownLeft, GitPullRequest,
  LayoutList, LoaderCircle, PauseCircle, Plus, Timer, Workflow,
} from "lucide-react";
import { isPRReadyToShip, type Task } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { Badge, Empty, PageHeading, RoleAvatar, Segment, useAction } from "../components/ui";
import { TaskDetailDrawer } from "../components/TaskDetailDrawer";
import { age, domains, isEditing, matchesDomain, priorityTone, sortTasks, taskStatuses, textLabel } from "../lib/presentation";
import { activeStatuses, useHelmStore, type HistoryStatus } from "../store/useHelmStore";

const statusIcons = { backlog: Circle, working: CircleDot, needs_decision: CircleHelp, parked: PauseCircle, ready: CircleCheck, shipped: Check, archived: Archive };

export function TaskStatusIcon({ status, size = 16 }: { status: Task["status"]; size?: number }) {
  const Icon = statusIcons[status];
  return <Icon size={size} className={`status-icon status-${status}`} strokeWidth={1.8} />;
}

function TaskCard({ task, list }: { task: Task; list: boolean }) {
  const { openTask, domain, role, unread, decision } = useHelmStore(useShallow((state) => ({
    openTask: state.openTask, domain: state.domain,
    role: state.roles.find((item) => item.id === task.ownerRoleId),
    unread: state.threads.some((thread) => thread.taskId === task.id && thread.unreadCount > 0),
    decision: state.decisions.filter((item) => item.taskId === task.id)
      .sort((a, b) => Number(b.status === "pending") - Number(a.status === "pending") || b.createdAt.localeCompare(a.createdAt))[0],
  })));
  const pr = domain !== "ops" ? task.pr : undefined;
  const ops = domain !== "engineering" && task.domain !== "engineering";
  const labels = task.labels.slice(0, list ? 1 : 2);
  return <button type="button" className={`task-card ${list ? "task-row" : ""}`} onClick={() => openTask(task.id)}>
    <span className="card-meta"><span className="mono">{task.key}</span>{unread && <i className="unread-dot" aria-label="Unread" />}
      <span className={`priority tone-${priorityTone[task.priority]}`}>{task.priority === "urgent" ? <span>! Urgent</span> : task.priority === "high" ? <span>↑ High</span> : textLabel(task.priority)}</span>
    </span>
    <span className="card-title">{task.title}</span>
    <span className="card-badges">
      {pr ? <>
        <Badge><GitPullRequest size={12} /> #{pr.number}</Badge>
        <Badge tone={pr.ciStatus === "passed" ? "green" : pr.ciStatus === "failed" ? "danger" : "blue"}>CI {pr.ciStatus}</Badge>
        <Badge tone={pr.codexReviewSha === pr.headSha && pr.codexClean ? "green" : "amber"}>
          Codex {pr.codexReviewSha ? <span className="mono">{pr.codexReviewSha.slice(0, 7)}</span> : "pending"}
        </Badge>
        {pr.hasUxChanges && <Badge tone={pr.screenshotsAttached ? "green" : "amber"}>UX {pr.screenshotsAttached ? "✓" : "pending"}</Badge>}
      </> : labels.map((label) => <Badge key={label}>{label}</Badge>)}
      {ops && !task.labels.some((label) => label.startsWith("Reporter:")) && <Badge>Reporter: {task.createdBy}</Badge>}
      {ops && decision && <Badge tone={decision.status === "pending" ? "amber" : decision.status.startsWith("approved") ? "green" : "quiet"}>
        {decision.status === "pending" ? "Approval pending" : textLabel(decision.status)}
      </Badge>}
      {ops && task.dueAt && <Badge tone="amber"><Timer size={12} /> SLA {new Date(task.dueAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</Badge>}
    </span>
    <span className="card-footer">{role ? <span className="card-assignee"><RoleAvatar slug={role.slug} size={11} />{role.name}</span>
      : <span>{task.createdBy}</span>}
      <span>{pr && isPRReadyToShip(pr) ? <Check size={12} className="tone-green" /> : age(task.updatedAt)}</span>
    </span>
  </button>;
}

export function BoardView({ addFocus }: { addFocus: number }) {
  const state = useHelmStore(useShallow((store) => ({
    domain: store.domain, tasks: store.tasks, taskId: store.taskId, openTask: store.openTask, threads: store.threads,
    counts: store.counts, history: store.history, loadHistory: store.loadHistory, getCounts: store.getCounts,
    mode: store.mode, session: store.session, quickAdd: store.quickAdd, setDomain: store.setDomain,
  })));
  const { domain, tasks, taskId, openTask, threads, counts, history, loadHistory, getCounts, mode, session } = state;
  const [view, setView] = useState<"board" | "list">("board");
  const [collection, setCollection] = useState<"active" | HistoryStatus>("active");
  const [title, setTitle] = useState("");
  const [historyError, setHistoryError] = useState("");
  const quick = useRef<HTMLInputElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const position = useRef({ x: 0, y: 0 });
  const action = useAction();

  useEffect(() => { if (addFocus) quick.current?.focus(); }, [addFocus]);
  useEffect(() => {
    if (mode !== "connecting") void getCounts().catch(() => {});
  }, [mode, session, getCounts]);
  useEffect(() => {
    if (mode === "connecting" || collection === "active" || history[collection]) return;
    let cancelled = false;
    setHistoryError("");
    void loadHistory(collection).catch((error: Error) => { if (!cancelled) setHistoryError(error.message); });
    return () => { cancelled = true; };
  }, [collection, history, session, mode, loadHistory]);

  const groups = useMemo(() => {
    const statuses = collection === "active" ? activeStatuses : [collection];
    const visible = collection === "active" ? tasks : history[collection] ?? [];
    return statuses.map((status) => ({ status, tasks: visible.filter((task) => task.status === status && matchesDomain(task, domain)).sort(sortTasks) }));
  }, [collection, domain, history, tasks]);
  const ordered = groups.flatMap((group) => group.tasks);
  const attention = threads.filter((item) => item.kind === "task_thread" && item.taskId && item.unreadCount > 0)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).flatMap((thread) => {
      const task = tasks.find((item) => item.id === thread.taskId);
      return task && matchesDomain(task, domain) ? [{ task, thread }] : [];
    });
  const navigateDetail = (direction: number) => {
    const current = ordered.findIndex((task) => task.id === taskId);
    const other = ordered[current + direction];
    if (current >= 0 && other) openTask(other.id);
  };
  const reveal = (id: Task["id"]) => {
    if (scroll.current) position.current = { x: scroll.current.scrollLeft, y: scroll.current.scrollTop };
    openTask(id);
  };

  return <main className="board-page">
    <div className="board-top">
      <PageHeading title="Task Board" subtitle="Track work across engineering and operations." actions={
        <button className="btn primary" onClick={() => quick.current?.focus()}><Plus size={16} /> New task</button>
      } />
      <form className="quick-add" onSubmit={(event) => {
        event.preventDefault();
        const value = title.trim();
        if (value) void action.run(async () => { await state.quickAdd(value); setTitle(""); setCollection("active"); });
      }}>
        <span className="quick-icon"><Plus size={17} /></span>
        <input ref={quick} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} aria-label="New task"
          placeholder="New task — bug, feature, ops issue…" disabled={mode === "connecting" || action.busy} />
        <button type="submit" className="key-btn" aria-label="Create and dispatch task" title="Create and dispatch" disabled={!title.trim() || action.busy}>
          {action.busy ? <LoaderCircle className="spinner" size={15} /> : <CornerDownLeft size={15} />}
        </button>
      </form>
      {attention.length > 0 && <section className="attention" aria-labelledby="attention-heading">
        <div className="attention-heading"><Bell size={15} /><h2 id="attention-heading">Needs your attention</h2><span>{attention.length}</span></div>
        <div className="attention-track">{attention.map(({ task, thread }) => <button className="attention-item" key={thread.id} onClick={() => reveal(task.id)}>
          <TaskStatusIcon status={task.status} /><span className="attention-copy"><small className="mono">{task.key} <span>·</span> {thread.unreadCount} unread</small><strong>{task.title}</strong></span><ArrowRight size={14} className="attention-arrow" />
        </button>)}</div>
      </section>}
      <div className="board-toolbar">
        <div className="board-collection" role="group" aria-label="Task collection">
          <button data-active={collection === "active"} aria-pressed={collection === "active"} onClick={() => setCollection("active")}>
            <Workflow size={15} /> Active <span>{tasks.length}</span></button>
          {(["shipped", "archived"] as const).map((status) => <button key={status} data-active={collection === status}
            aria-pressed={collection === status} onClick={() => setCollection(collection === status ? "active" : status)}>
            <TaskStatusIcon status={status} size={14} /> {taskStatuses[status]} <span>{counts[status] ?? "…"}</span></button>)}
        </div>
        <div className="board-switches">
          <Segment label="Task domain" value={domain} onChange={state.setDomain}
            options={Object.entries(domains).map(([value, label]) => ({ value: value as typeof domain, label }))} />
          <Segment label="Board layout" value={view} onChange={setView} options={[
            { value: "board", label: <Columns3 size={15} />, title: "Kanban" },
            { value: "list", label: <LayoutList size={15} />, title: "Grouped list" },
          ]} />
        </div>
      </div>
    </div>
    <div ref={scroll} className="board-scroll" onClickCapture={() => {
      if (scroll.current) position.current = { x: scroll.current.scrollLeft, y: scroll.current.scrollTop };
    }}>
      {mode === "connecting" ? <Empty><LoaderCircle size={18} className="spinner" /> Connecting to helmd…</Empty>
        : collection !== "active" && !history[collection] ? <Empty>{historyError || `Loading ${taskStatuses[collection].toLowerCase()} tasks…`}</Empty>
          : <div className={view === "board" && collection === "active" ? "kanban" : "grouped-list"}>
            {groups.map(({ status, tasks: visible }) => <section className="task-group" key={status} aria-label={taskStatuses[status]}>
              <header><TaskStatusIcon status={status} /><h2>{taskStatuses[status]}</h2><span>{visible.length}</span></header>
              <div className="task-group-items">{visible.map((task) => <TaskCard key={task.id} task={task} list={view === "list" || collection !== "active"} />)}
                {!visible.length && <p className="empty-column">No tasks</p>}
              </div>
            </section>)}
          </div>}
    </div>
    {taskId && <TaskDetailDrawer key={taskId} id={taskId} initial={ordered.find((task) => task.id === taskId) ?? tasks.find((task) => task.id === taskId)}
      onClose={() => {
        openTask();
        requestAnimationFrame(() => scroll.current?.scrollTo(position.current.x, position.current.y));
      }} onNavigate={navigateDetail} canPrev={ordered.findIndex((task) => task.id === taskId) > 0}
      canNext={ordered.some((task, index) => task.id === taskId && index < ordered.length - 1)} keyAllowed={isEditing} />}
  </main>;
}
