import { useEffect, useMemo, useState } from "react";
import { ArrowRight, CheckCheck, Inbox, KeyRound, MessageCircleQuestion, MoonStar, Repeat } from "lucide-react";
import { isQuietTime, QuietTimeConfig, type Task } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { SecretRequestCard } from "../components/SecretRequestCard";
import { cx, EmptyState, Pill, Segmented, Toggle, useAction, ViewHeader } from "../components/ui";
import { ProjectBadge, ProjectPicker } from "../components/ProjectPicker";
import { tasksNeedingYou } from "../lib/attention";
import { age, projectById } from "../lib/presentation";
import { useHelmStore } from "../store/useHelmStore";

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
      label="Let urgent requests break through" description="Requests flagged urgent still reach you during Quiet Time." />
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

export { tasksNeedingYou };

function NeedsYouBadge({ task }: { task: Task }) {
  return task.status === "needs_decision" ? <Pill tone="warn">Needs your answer</Pill>
    : <Pill tone="info">UX PR{task.pr ? ` #${task.pr.number}` : ""} · review</Pill>;
}

/** Calm list of Board tasks awaiting your answer or merge. */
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

/**
 * Inbox: secure-input requests and Board tasks waiting on your answer, plus Quiet Time. There are no
 * approval cards: when an agent wants to take a high-impact action it asks in plain chat, and your
 * standing preferences live in Settings → Habits.
 */
export function InboxView({ quietFocus }: { quietFocus: number }) {
  const { quiet, tasks, activeProjectId, projects, openSettings, openTask, openSecrets } = useHelmStore(useShallow((state) => ({
    quiet: state.quiet, tasks: state.tasks, activeProjectId: state.activeProjectId, projects: state.projects,
    openSettings: state.openSettings, openTask: state.openTask,
    openSecrets: state.secretRequests.filter((item) => item.status === "pending").length,
  })));
  const activeProject = projectById(projects, activeProjectId ?? undefined);
  const needsYou = useMemo(() => tasksNeedingYou(tasks, activeProjectId), [tasks, activeProjectId]);
  const [tab, setTab] = useState<"inbox" | "quiet">("inbox");
  useEffect(() => { if (quietFocus) setTab("quiet"); }, [quietFocus]);
  let quietNow = false;
  try { quietNow = isQuietTime(quiet); } catch { /* invalid timezone is surfaced in the settings form */ }

  return <div className="flex min-h-0 flex-1 flex-col">
    <ViewHeader title="Inbox" icon={Inbox}>
      {tab === "inbox" && <ProjectPicker />}
      <button type="button" onClick={() => openSettings("habits")} title="Habits — what agents may do without asking"
        aria-label="Habits: open Settings, Habits." className="hidden h-7 items-center gap-1.5 rounded-md px-2 text-xs text-fg-3 hover:bg-hover hover:text-fg-2 md:flex">
        <Repeat size={12} />Habits
      </button>
      <button type="button" onClick={() => setTab("quiet")}
        className={cx("hidden h-7 items-center gap-2 rounded-md px-2 text-xs md:flex", quietNow ? "bg-info-soft text-info" : "text-fg-3 hover:bg-hover hover:text-fg-2")}>
        <MoonStar size={12} />{quiet.enabled ? <>Quiet <span className="font-mono tnum">{hourLabel(quiet.startHour)}–{hourLabel(quiet.endHour)}</span>{quietNow && " · now"}</> : "Quiet Time off"}
      </button>
      <Segmented label="Inbox" value={tab} onChange={setTab} options={[
        { value: "inbox", label: "Waiting on you", count: openSecrets + needsYou.length },
        { value: "quiet", label: "Quiet Time" },
      ]} />
    </ViewHeader>
    {tab === "quiet" ? <div className="min-h-0 flex-1 overflow-y-auto"><div className="mx-auto max-w-[640px] px-6 py-8"><QuietTimeSettings /></div></div>
      : <div className="flex min-h-0 flex-1 flex-col"><SecretRequestsStrip />
        <section className="min-h-0 min-w-0 flex-1 overflow-y-auto">
          {needsYou.length ? <div className="mx-auto max-w-[720px] px-8 py-8"><TasksAwaitingYou tasks={needsYou} onOpen={openTask} /></div>
            : !openSecrets && <EmptyState icon={CheckCheck} title="Inbox zero">
              All clear — agents handle routine work on their own and ask in chat before anything high-impact.{activeProject ? ` Showing ${activeProject.name} only.` : ""}
            </EmptyState>}
        </section>
      </div>}
  </div>;
}
