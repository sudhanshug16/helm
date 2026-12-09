import { useEffect, useMemo, useState } from "react";
import { ArrowRight, Check, CheckCheck, Inbox, KeyRound, Link2, MessageCircleQuestion, MoonStar, ShieldCheck, Sparkles, X } from "lucide-react";
import { isQuietTime, QuietTimeConfig, type BoundaryProposal, type DecisionRequest, type MessageId, type ProjectId, type Task } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { DecisionCard, RiskPill } from "../components/DecisionCard";
import { SecretRequestCard } from "../components/SecretRequestCard";
import { cx, EmptyState, Kbd, Pill, Segmented, Spinner, Toggle, useAction, ViewHeader } from "../components/ui";
import { ProjectBadge, ProjectPicker } from "../components/ProjectPicker";
import { age, dateTime, decisionProjectId, isEditing, matchesDecisionProject, matchesProject, projectById, shortTime, textLabel } from "../lib/presentation";
import { activeStatuses, upsert, useHelmStore } from "../store/useHelmStore";
import { approvalModeBadge, useApprovalConfig } from "./ApprovalSettings";

export function EvidenceLink({ id }: { id: MessageId }) {
  const { openThread, notify, call } = useHelmStore(useShallow((state) => ({ openThread: state.openThread, notify: state.notify, call: state.call })));
  const action = useAction();
  return <button className="pill font-mono hover:border-line-2 hover:text-fg" disabled={action.busy} title={`Open source message ${id}`} onClick={() => void action.run(async () => {
    const { messages, threads } = useHelmStore.getState();
    const known = Object.values(messages).flat().find((message) => message.id === id);
    if (known) { openThread(known.threadId, id); return; }
    for (const thread of threads) {
      let cursor: string | undefined;
      const seen = new Set<string>();
      do {
        const page = await call("threads.messages", { threadId: thread.id, cursor, limit: 100 });
        if (page.items.some((item) => item.id === id)) {
          useHelmStore.setState((state) => ({ messages: { ...state.messages, [thread.id]: page.items.reduce(upsert, state.messages[thread.id] ?? []) } }));
          openThread(thread.id, id);
          return;
        }
        cursor = page.nextCursor;
        if (cursor && seen.has(cursor)) break;
        if (cursor) seen.add(cursor);
      } while (cursor);
    }
    notify("The source message is unavailable on this pod.");
  })}><Link2 size={10} />{id.slice(-6)}</button>;
}

function hourLabel(hour: number) {
  return `${String(hour).padStart(2, "0")}:00`;
}

/** 24h strip with the quiet window shaded and a "now" marker in the configured timezone. */
export function QuietBar({ config }: { config: QuietTimeConfig }) {
  const now = useMemo(() => {
    try {
      const parts = new Intl.DateTimeFormat("en-US", { timeZone: config.timezone, hour: "numeric", minute: "numeric", hourCycle: "h23" }).formatToParts(new Date());
      const hour = Number(parts.find((part) => part.type === "hour")?.value ?? 0);
      const minute = Number(parts.find((part) => part.type === "minute")?.value ?? 0);
      return hour + minute / 60;
    } catch { return undefined; }
  }, [config.timezone]);
  const { startHour: start, endHour: end, enabled } = config;
  const spans = start < end ? [[start, end]] : [[start, 24], [0, end]];
  return <div className="flex flex-col gap-1.5">
    <div className="relative h-2 overflow-hidden rounded-full bg-field ring-1 ring-line ring-inset">
      {enabled && spans.map(([from, to]) => <span key={from} className="absolute inset-y-0 bg-info/45"
        style={{ left: `${(from! / 24) * 100}%`, width: `${((to! - from!) / 24) * 100}%` }} />)}
      {now !== undefined && <span className="absolute -top-0.5 -bottom-0.5 w-0.5 rounded-full bg-fg" style={{ left: `calc(${(now / 24) * 100}% - 1px)` }} />}
    </div>
    <div className="flex justify-between font-mono text-2xs text-fg-3 tnum">{[0, 6, 12, 18, 24].map((hour) => <span key={hour}>{String(hour).padStart(2, "0")}</span>)}</div>
  </div>;
}

function proposalEffect(proposal: BoundaryProposal): { label: string; detail: string; tone: "ok" | "warn" | "info" } {
  if (proposal.title.startsWith("Allow ")) {
    return {
      label: "Standing allowance",
      detail: "Approving creates a code-enforced allowance (Memory → Working & allowances) so the agent can repeat this action without asking.",
      tone: "ok",
    };
  }
  if (proposal.title.startsWith("Stop asking:")) {
    return {
      label: "Deny policy rule",
      detail: "Approving adds a code-enforced deny rule to this agent's policy so this action is blocked automatically.",
      tone: "warn",
    };
  }
  return {
    label: "Memory rule fact",
    detail: "Approving saves a rule fact in Memory → Knowledge graph (searchable by agents). It does not edit your system prompt directly.",
    tone: "info",
  };
}

function BoundaryCard({ proposal }: { proposal: BoundaryProposal }) {
  const action = useAction();
  const call = useHelmStore((state) => state.call);
  const known = useHelmStore(useShallow((state) => proposal.evidenceMessageIds
    .map((id) => Object.values(state.messages).flat().find((message) => message.id === id))));
  const effect = proposalEffect(proposal);
  const resolve = (approve: boolean) => void action.run(async () => {
    const result = await call("memory.proposals.resolve", { id: proposal.id, approve });
    useHelmStore.setState((state) => ({ proposals: upsert(state.proposals, result.proposal) }));
  });
  return <article className="card flex flex-col gap-4 p-5">
    <header className="flex items-start gap-3">
      <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-field text-fg-2"><Sparkles size={14} /></span>
      <div className="min-w-0 flex-1"><h2 className="text-[14px] font-semibold text-fg">{proposal.title}</h2>
        <p className="text-xs text-fg-3 tnum">Proposed {dateTime(proposal.createdAt)}</p></div>
      <Pill tone={effect.tone}>{effect.label}</Pill>
      <Pill tone={proposal.status === "pending" ? "warn" : proposal.status === "approved" ? "ok" : "quiet"}>{textLabel(proposal.status)}</Pill>
    </header>
    {proposal.rationale && <p className="text-sm leading-relaxed text-fg-2">{proposal.rationale}</p>}
    <pre className="rounded-lg border border-line bg-canvas px-3 py-2.5 font-mono text-xs leading-5 whitespace-pre-wrap text-fg">{proposal.proposedRule}</pre>
    <p className="rounded-lg border border-line bg-field/40 px-3 py-2 text-xs leading-relaxed text-fg-3">
      <strong className="font-medium text-fg-2">If approved:</strong> {effect.detail}
    </p>
    {proposal.evidenceMessageIds.length > 0 && <div className="flex flex-col gap-2">
      <p className="section-title">Evidence</p>
      {proposal.evidenceMessageIds.map((id, index) => {
        const message = known[index];
        return <div key={id} className="flex items-start gap-2">
          {message ? <blockquote className="min-w-0 flex-1 border-l-2 border-line-2 pl-3 text-sm text-fg-2 italic">
            “{message.content.length > 220 ? `${message.content.slice(0, 220)}…` : message.content}”
            <span className="ml-1 text-xs text-fg-3 not-italic">— {message.authorName}</span></blockquote> : <span className="flex-1 text-sm text-fg-3">Source message</span>}
          <EvidenceLink id={id} />
        </div>;
      })}
    </div>}
    {proposal.status === "pending" && <div className="flex gap-2 border-t border-line pt-4">
      <button className="btn btn-primary" onClick={() => resolve(true)} disabled={action.busy}><Check size={13} /> Approve rule</button>
      <button className="btn btn-ghost" onClick={() => resolve(false)} disabled={action.busy}><X size={13} /> Reject</button>
    </div>}
  </article>;
}

export function QuietTimeSettings() {
  const { quiet, call, notify } = useHelmStore(useShallow((state) => ({ quiet: state.quiet, call: state.call, notify: state.notify })));
  const [draft, setDraft] = useState(quiet);
  const [mutedKinds, setMutedKinds] = useState(quiet.mutedEventKinds.join(", "));
  const action = useAction();
  useEffect(() => { setDraft(quiet); setMutedKinds(quiet.mutedEventKinds.join(", ")); }, [quiet]);
  const hours = Array.from({ length: 24 }, (_, hour) => hour);
  return <form className="card flex flex-col gap-5 p-6" onSubmit={(event) => {
    event.preventDefault();
    void action.run(async () => {
      new Intl.DateTimeFormat("en", { timeZone: draft.timezone });
      const { config } = await call("quietTime.set", { config: QuietTimeConfig.parse({ ...draft, mutedEventKinds: mutedKinds.split(",").map((item) => item.trim()).filter(Boolean) }) });
      useHelmStore.setState({ quiet: config });
      notify("Quiet Time schedule saved");
    });
  }}>
    <header className="flex items-start gap-3">
      <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-field text-fg-2"><MoonStar size={14} /></span>
      <div><h2 className="text-[14px] font-semibold">Quiet Time</h2><p className="text-sm text-fg-3">Hold non-urgent interruptions during these hours. Agents keep working.</p></div>
    </header>
    <Toggle checked={draft.enabled} onChange={(enabled) => setDraft({ ...draft, enabled })} label="Enable Quiet Time" />
    <QuietBar config={draft} />
    <div className="grid grid-cols-3 gap-3">
      <label className="label">From<select className="field tnum" value={draft.startHour} onChange={(e) => setDraft({ ...draft, startHour: Number(e.target.value) })}>
        {hours.map((hour) => <option key={hour} value={hour}>{hourLabel(hour)}</option>)}</select></label>
      <label className="label">Until<select className="field tnum" value={draft.endHour} onChange={(e) => setDraft({ ...draft, endHour: Number(e.target.value) })}>
        {hours.map((hour) => <option key={hour} value={hour}>{hourLabel(hour)}</option>)}</select></label>
      <label className="label">Timezone<input className="field" required value={draft.timezone} onChange={(e) => setDraft({ ...draft, timezone: e.target.value })} placeholder="Asia/Kolkata" /></label>
    </div>
    <label className="label">Always muted<input className="field font-mono text-sm" value={mutedKinds} onChange={(e) => setMutedKinds(e.target.value)} placeholder="breadcrumb.added, heartbeat" /></label>
    <Toggle checked={draft.allowUrgentBypass} onChange={(allowUrgentBypass) => setDraft({ ...draft, allowUrgentBypass })}
      label="Let urgent decisions break through" description="Requests flagged urgent still reach you during Quiet Time." />
    <div className="flex justify-end border-t border-line pt-4"><button className="btn btn-primary" disabled={action.busy}>Save schedule</button></div>
  </form>;
}

/** Pending secure-input cards from any thread (Slack, cron, background runs), completable right here. */
export function SecretRequestsStrip() {
  const requests = useHelmStore(useShallow((state) => state.secretRequests.filter((item) => item.status === "pending")));
  if (!requests.length) return null;
  const sorted = [...requests].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return <section aria-label="Secret requests" className="max-h-[50vh] shrink-0 overflow-y-auto border-b border-line bg-rail">
    <div className="mx-auto flex max-w-[760px] flex-col gap-3 px-6 py-4">
      <p className="section-title flex items-center gap-1.5"><KeyRound size={12} /> Secret requests <Pill tone="warn">{sorted.length}</Pill></p>
      {sorted.map((request) => <SecretRequestCard key={request.id} request={request} showThreadLink />)}
    </div>
  </section>;
}

function QueueItem({ decision, active, onSelect }: { decision: DecisionRequest; active: boolean; onSelect: () => void }) {
  const role = useHelmStore((state) => state.roles.find((item) => item.id === decision.roleId));
  const projectId = useHelmStore((state) => state.activeProjectId === null ? decisionProjectId(decision, state.tasks) : undefined);
  return <button onClick={onSelect} data-active={active}
    className={cx("relative flex w-full flex-col gap-1.5 border-b border-line px-4 py-3 text-left transition-colors",
      active ? "bg-active" : "hover:bg-hover")}>
    {active && <span className="absolute inset-y-2 left-0 w-0.5 rounded-r bg-fg" />}
    <span className="flex items-center gap-2">
      <span className={cx("size-1.5 shrink-0 rounded-full", decision.status !== "pending" ? "bg-fg-3" : decision.urgentBypass ? "bg-bad" : "bg-info")} />
      <span className="min-w-0 flex-1 truncate text-xs text-fg-3">{decision.requesterName || role?.name || "Agent"}{role ? ` · ${role.name}` : ""}</span>
      <time className="shrink-0 text-2xs text-fg-3 tnum">{shortTime(decision.createdAt)}</time>
    </span>
    <span className={cx("line-clamp-2 text-[13px] leading-[18px]", decision.status === "pending" ? "font-medium text-fg" : "text-fg-2")}>{decision.summary}</span>
    <span className="flex items-center gap-1.5"><RiskPill risk={decision.riskClass} /><span className="min-w-0 flex-1 truncate font-mono text-2xs text-fg-3">{decision.actionTool}</span>
      <ProjectBadge projectId={projectId} className="max-w-[110px]" /></span>
  </button>;
}

/**
 * Board tasks waiting on a human, not a tool approval: product questions (`needs_decision`) and UX PRs ready for
 * review. Active tasks in the current project lens, newest activity first.
 */
export function tasksNeedingYou(tasks: readonly Task[], activeProjectId: ProjectId | null): Task[] {
  const active = new Set<string>(activeStatuses);
  return tasks
    .filter((task) => active.has(task.status) && matchesProject(task.projectId, activeProjectId)
      && (task.status === "needs_decision" || (task.status === "ready" && !!task.pr?.hasUxChanges)))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function NeedsYouBadge({ task }: { task: Task }) {
  return task.status === "needs_decision" ? <Pill tone="warn">Needs your answer</Pill>
    : <Pill tone="info">UX PR{task.pr ? ` #${task.pr.number}` : ""} · review</Pill>;
}

/** Compact queue row for a task waiting on you; one click opens it on the Board. */
function NeedsYouQueueItem({ task, onOpen }: { task: Task; onOpen: (id: Task["id"]) => void }) {
  return <button onClick={() => onOpen(task.id)} title={`Open ${task.key} and reply`}
    className="flex w-full flex-col gap-1.5 border-b border-line px-4 py-3 text-left transition-colors hover:bg-hover">
    <span className="flex items-center gap-2">
      <span className={cx("size-1.5 shrink-0 rounded-full", task.status === "needs_decision" ? "bg-warn" : "bg-info")} />
      <span className="font-mono text-2xs text-fg-3">{task.key}</span>
      <span className="min-w-0 flex-1" />
      <time className="shrink-0 text-2xs text-fg-3 tnum">{shortTime(task.updatedAt)}</time>
    </span>
    <span className="line-clamp-2 text-[13px] leading-[18px] font-medium text-fg">{task.title}</span>
    <span className="flex items-center gap-1.5"><NeedsYouBadge task={task} />
      <ProjectBadge projectId={task.projectId} className="ml-auto max-w-[110px]" /></span>
  </button>;
}

/** Calm list of Board tasks awaiting your answer or merge, shown in the canvas when no tool decision is open. */
export function TasksAwaitingYou({ tasks, onOpen }: { tasks: readonly Task[]; onOpen: (id: Task["id"]) => void }) {
  return <section aria-label="Tasks awaiting your answer" className="flex flex-col gap-3">
    <header className="flex items-center gap-2">
      <MessageCircleQuestion size={14} className="text-fg-2" />
      <h2 className="text-[14px] font-semibold text-fg">Tasks awaiting your answer</h2>
      <Pill tone="warn">{tasks.length}</Pill>
    </header>
    <p className="text-sm text-fg-3">Agents paused on a product question or a UX change that needs your eyes. Reply in the task thread and they pick it back up.</p>
    <ul className="card flex flex-col divide-y divide-line">
      {tasks.map((task) => <li key={task.id} className="flex items-center gap-3 px-4 py-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex items-center gap-2"><span className="font-mono text-2xs text-fg-3">{task.key}</span>
            <NeedsYouBadge task={task} /><ProjectBadge projectId={task.projectId} className="max-w-[140px]" />
            <span className="ml-auto shrink-0 text-2xs text-fg-3 tnum">{age(task.updatedAt)}</span></span>
          <span className="truncate text-[13px] font-medium text-fg">{task.title}</span>
        </div>
        <button className="btn shrink-0" onClick={() => onOpen(task.id)}>Open &amp; reply <ArrowRight size={12} /></button>
      </li>)}
    </ul>
  </section>;
}

/** Compact approval-mode pill in the Inbox header; the settings themselves live in Settings → Approvals. */
export function ApprovalModeButton({ config, openSettings }: {
  config: Parameters<typeof approvalModeBadge>[0]; openSettings: (tab: "approvals") => void;
}) {
  const badge = approvalModeBadge(config);
  return <button type="button" onClick={() => openSettings("approvals")} title="Approval mode — change it in Settings → Approvals"
    aria-label={`Approval mode: ${badge.label}. Open Settings, Approvals.`}
    className="hidden h-7 items-center gap-1.5 rounded-md px-2 text-xs text-fg-3 hover:bg-hover hover:text-fg-2 md:flex">
    <ShieldCheck size={12} /><Pill tone={badge.tone}>{badge.label}</Pill>
  </button>;
}

export function InboxView({ quietFocus }: { quietFocus: number }) {
  const { decisions: allDecisions, proposals, quiet, tasks, activeProjectId, projects, callSystem, notify, openSettings, openTask } = useHelmStore(useShallow((state) => ({
    decisions: state.decisions, proposals: state.proposals, quiet: state.quiet, tasks: state.tasks,
    activeProjectId: state.activeProjectId, projects: state.projects, callSystem: state.callSystem, notify: state.notify, openSettings: state.openSettings, openTask: state.openTask,
  })));
  const activeProject = projectById(projects, activeProjectId ?? undefined);
  const decisions = useMemo(() => allDecisions.filter((item) => matchesDecisionProject(item, tasks, activeProjectId)),
    [allDecisions, tasks, activeProjectId]);
  const needsYou = useMemo(() => tasksNeedingYou(tasks, activeProjectId), [tasks, activeProjectId]);
  const learner = useAction();
  const runLearner = () => void learner.run(async () => {
    const { proposals: found } = await callSystem("learner.run", {});
    useHelmStore.setState((state) => ({ proposals: found.reduce(upsert, state.proposals) }));
    notify(found.length ? `${found.length} new boundary ${found.length === 1 ? "proposal" : "proposals"}` : "No new boundary proposals yet — resolve a few more decisions first.");
  });
  const [tab, setTab] = useState<"decisions" | "boundaries" | "quiet">("decisions");
  const approval = useApprovalConfig();
  const [filter, setFilter] = useState<"pending" | "resolved">("pending");
  const [selected, setSelected] = useState<DecisionRequest["id"]>();
  useEffect(() => { if (quietFocus) setTab("quiet"); }, [quietFocus]);
  const pending = decisions.filter((item) => item.status === "pending")
    .sort((a, b) => Number(b.urgentBypass) - Number(a.urgentBypass) || a.createdAt.localeCompare(b.createdAt));
  const resolved = decisions.filter((item) => item.status !== "pending").sort((a, b) => (b.resolvedAt ?? b.createdAt).localeCompare(a.resolvedAt ?? a.createdAt));
  const queue = filter === "pending" ? pending : resolved;
  const current = queue.find((item) => item.id === selected) ?? queue[0];
  const index = queue.findIndex((item) => item.id === current?.id);
  const openProposals = proposals.filter((item) => item.status === "pending").length;
  const openSecrets = useHelmStore((state) => state.secretRequests.filter((item) => item.status === "pending").length);
  let quietNow = false;
  try { quietNow = isQuietTime(quiet); } catch { /* invalid timezone is surfaced in the settings form */ }
  useEffect(() => {
    const keydown = (e: KeyboardEvent) => {
      if (tab !== "decisions" || isEditing(e.target) || e.metaKey || e.ctrlKey || e.altKey || document.querySelector("dialog[open]") || (e.key !== "j" && e.key !== "k" && e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
      const item = queue[index + (e.key === "j" || e.key === "ArrowDown" ? 1 : -1)];
      if (item) { e.preventDefault(); setSelected(item.id); document.querySelector(`[data-decision="${item.id}"]`)?.scrollIntoView({ block: "nearest" }); }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [index, queue, tab]);

  return <div className="flex min-h-0 flex-1 flex-col">
    <ViewHeader title="Inbox" icon={Inbox}>
      {tab === "decisions" && <ProjectPicker />}
      {approval && <ApprovalModeButton config={approval} openSettings={openSettings} />}
      <button type="button" onClick={() => setTab("quiet")}
        className={cx("hidden h-7 items-center gap-2 rounded-md px-2 text-xs md:flex", quietNow ? "bg-info-soft text-info" : "text-fg-3 hover:bg-hover hover:text-fg-2")}>
        <MoonStar size={12} />{quiet.enabled ? <>Quiet <span className="font-mono tnum">{hourLabel(quiet.startHour)}–{hourLabel(quiet.endHour)}</span>{quietNow && " · now"}</> : "Quiet Time off"}
      </button>
      <Segmented label="Inbox" value={tab} onChange={setTab} options={[
        { value: "decisions", label: "Decisions", count: pending.length + openSecrets + needsYou.length },
        { value: "boundaries", label: "Boundary proposals", count: openProposals },
        { value: "quiet", label: "Quiet Time" },
      ]} />
    </ViewHeader>
    {tab === "quiet" ? <div className="min-h-0 flex-1 overflow-y-auto"><div className="mx-auto max-w-[640px] px-6 py-8"><QuietTimeSettings /></div></div>
      : tab === "boundaries" ? <div className="min-h-0 flex-1 overflow-y-auto"><div className="mx-auto flex max-w-[720px] flex-col gap-4 px-6 py-8">
        <div className="flex items-start gap-4">
          <p className="flex-1 text-sm text-fg-3">The Boundary Learner reads how you resolve decisions and proposes durable rules. Nothing changes until you approve.</p>
          <button className="btn shrink-0" disabled={learner.busy} onClick={runLearner}>{learner.busy ? <Spinner size={12} /> : <Sparkles size={13} />} Run boundary learner</button>
        </div>
        {[...proposals].sort((a, b) => Number(b.status === "pending") - Number(a.status === "pending") || b.createdAt.localeCompare(a.createdAt))
          .map((proposal) => <BoundaryCard key={proposal.id} proposal={proposal} />)}
        {!proposals.length && <EmptyState icon={Sparkles} title="No proposals yet">After a few decisions, run the boundary learner to suggest rules that save you approvals.</EmptyState>}
      </div></div>
        : <div className="flex min-h-0 flex-1 flex-col"><SecretRequestsStrip /><div className="flex min-h-0 flex-1">
          <aside className="flex w-[340px] shrink-0 flex-col border-r border-line bg-rail">
            <div className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-4">
              <Segmented label="Queue filter" size="sm" value={filter} onChange={(value) => { setFilter(value); setSelected(undefined); }} options={[
                { value: "pending", label: "Pending", count: pending.length }, { value: "resolved", label: "Resolved", count: resolved.length },
              ]} />
              <span className="ml-auto flex items-center gap-1 text-2xs text-fg-3"><Kbd>J</Kbd><Kbd>K</Kbd></span>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              {filter === "pending" && needsYou.length > 0 && <div aria-label="Tasks awaiting your answer">
                <p className="section-title flex items-center gap-1.5 border-b border-line px-4 py-2">Awaiting your answer <Pill tone="warn">{needsYou.length}</Pill></p>
                {needsYou.map((task) => <NeedsYouQueueItem key={task.id} task={task} onOpen={openTask} />)}
                {queue.length > 0 && <p className="section-title border-b border-line px-4 py-2">Tool approvals</p>}
              </div>}
              {queue.map((decision) => <div key={decision.id} data-decision={decision.id}>
                <QueueItem decision={decision} active={current?.id === decision.id} onSelect={() => setSelected(decision.id)} /></div>)}
              {!queue.length && !(filter === "pending" && needsYou.length) && <EmptyState compact icon={CheckCheck} title={filter === "pending" ? "Nothing waiting on you" : "No resolved decisions yet"}>
                {activeProject && `Showing ${activeProject.name} only.`}</EmptyState>}
            </div>
          </aside>
          <section className="min-h-0 min-w-0 flex-1 overflow-y-auto">
            {current ? <div className="mx-auto max-w-[720px] px-8 py-8"><DecisionCard key={current.id} decision={current} shortcuts={current.status === "pending"} /></div>
              : needsYou.length ? <div className="mx-auto max-w-[720px] px-8 py-8"><TasksAwaitingYou tasks={needsYou} onOpen={openTask} /></div>
              : <EmptyState icon={CheckCheck} title="Inbox zero">All clear — agents handle routine work on their own. Product questions, UX PR reviews, and sensitive external actions land here.</EmptyState>}
          </section>
        </div></div>}
  </div>;
}
