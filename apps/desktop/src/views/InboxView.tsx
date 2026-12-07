import { useEffect, useState } from "react";
import { ArrowDown, ArrowUp, Check, Clock, ExternalLink, Inbox, Moon, Shield, Sparkles, X } from "lucide-react";
import { QuietTimeConfig, type BoundaryProposal, type DecisionRequest, type MessageId } from "@helm/protocol";
import { DecisionCard } from "../components/DecisionCard";
import { Badge, Empty, PageHeading, Segment, useAction } from "../components/ui";
import { dateTime, isEditing, textLabel } from "../lib/presentation";
import { upsert, useHelmStore } from "../store/useHelmStore";

export function EvidenceLink({ id }: { id: MessageId }) {
  const { messages, openThread, notify, call, threads } = useHelmStore();
  const action = useAction();
  return <button className="evidence-link" disabled={action.busy} title={id} onClick={() => void action.run(async () => {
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
    notify("The source message is unavailable in this workspace.");
  })}><ExternalLink size={12} /> {id.slice(0, 8)}…{id.slice(-5)}</button>;
}

function BoundaryCard({ proposal }: { proposal: BoundaryProposal }) {
  const action = useAction();
  const { call } = useHelmStore();
  const resolve = (approve: boolean) => void action.run(async () => {
    const result = await call("memory.proposals.resolve", { id: proposal.id, approve });
    useHelmStore.setState((state) => ({ proposals: upsert(state.proposals, result.proposal) }));
  });
  return <article className="surface boundary-card">
    <div className="boundary-title"><span className="quick-icon"><Sparkles size={17} /></span>
      <div><h2>{proposal.title}</h2><small>{dateTime(proposal.createdAt)}</small></div>
      <Badge tone={proposal.status === "pending" ? "amber" : proposal.status === "approved" ? "green" : "quiet"}>{textLabel(proposal.status)}</Badge>
    </div>
    <p className="muted">{proposal.rationale}</p>
    <div className="boundary-rule">{proposal.proposedRule}</div>
    {proposal.evidenceMessageIds.length > 0 && <div className="evidence-row"><span>Evidence</span>{proposal.evidenceMessageIds.map((id) => <EvidenceLink key={id} id={id} />)}</div>}
    {proposal.status === "pending" && <div className="inline-gap">
      <button className="btn primary" onClick={() => resolve(true)} disabled={action.busy}><Check size={15} /> Approve</button>
      <button className="btn" onClick={() => resolve(false)} disabled={action.busy}><X size={15} /> Reject</button>
    </div>}
  </article>;
}

export function QuietTimeSettings() {
  const { quiet, call, notify } = useHelmStore();
  const [draft, setDraft] = useState(quiet);
  const [mutedKinds, setMutedKinds] = useState(quiet.mutedEventKinds.join(", "));
  const action = useAction();
  useEffect(() => { setDraft(quiet); setMutedKinds(quiet.mutedEventKinds.join(", ")); }, [quiet]);
  return <form className="surface settings-form" onSubmit={(event) => {
    event.preventDefault();
    void action.run(async () => {
      new Intl.DateTimeFormat("en", { timeZone: draft.timezone });
      const { config } = await call("quietTime.set", { config: QuietTimeConfig.parse({ ...draft, mutedEventKinds: mutedKinds.split(",").map((item) => item.trim()).filter(Boolean) }) });
      useHelmStore.setState({ quiet: config });
      notify("Quiet Time schedule saved");
    });
  }}>
    <header><span className="quick-icon"><Moon size={18} /></span><div><h2>Quiet Time schedule</h2><p>Control when Helm can interrupt you.</p></div></header>
    <label className="check-field"><input type="checkbox" checked={draft.enabled} onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })} /> Enable Quiet Time</label>
    <div className="form-grid">
      <label>Start hour<input type="number" min={0} max={23} required value={draft.startHour} onChange={(e) => setDraft({ ...draft, startHour: Number(e.target.value) })} /></label>
      <label>End hour<input type="number" min={0} max={23} required value={draft.endHour} onChange={(e) => setDraft({ ...draft, endHour: Number(e.target.value) })} /></label>
      <label>Timezone<input required value={draft.timezone} onChange={(e) => setDraft({ ...draft, timezone: e.target.value })} placeholder="Asia/Kolkata" /></label>
      <label>Muted event kinds<input value={mutedKinds} onChange={(e) => setMutedKinds(e.target.value)} placeholder="breadcrumb.added, heartbeat" /></label>
    </div>
    <label className="check-field"><input type="checkbox" checked={draft.allowUrgentBypass} onChange={(e) => setDraft({ ...draft, allowUrgentBypass: e.target.checked })} /> Allow urgent requests to bypass Quiet Time</label>
    <button className="btn primary" disabled={action.busy}>Save schedule</button>
  </form>;
}

export function InboxView({ quietFocus }: { quietFocus: number }) {
  const { decisions, proposals } = useHelmStore();
  const [tab, setTab] = useState<"decisions" | "boundaries" | "quiet">("decisions");
  const [selected, setSelected] = useState<DecisionRequest["id"]>();
  useEffect(() => { if (quietFocus) setTab("quiet"); }, [quietFocus]);
  const queue = decisions.filter((item) => item.status === "pending")
    .sort((a, b) => Number(b.urgentBypass) - Number(a.urgentBypass) || a.createdAt.localeCompare(b.createdAt));
  const current = queue.find((item) => item.id === selected) ?? queue[0];
  const index = queue.findIndex((item) => item.id === current?.id);
  useEffect(() => {
    const keydown = (e: KeyboardEvent) => {
      if (tab !== "decisions" || isEditing(e.target) || e.metaKey || e.ctrlKey || (e.key !== "j" && e.key !== "k")) return;
      const item = queue[index + (e.key === "j" ? 1 : -1)];
      if (item) { e.preventDefault(); setSelected(item.id); }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [index, queue, tab]);
  return <main className="view-scroll">
    <PageHeading title="Decision Inbox" subtitle="Review requests that need your approval." actions={<Badge tone={queue.length ? "amber" : "green"}><Inbox size={14} /> {queue.length} pending</Badge>} />
    <div className="view-tabs"><Segment label="Inbox tabs" value={tab} onChange={setTab} options={[
      { value: "decisions", label: <><Inbox size={15} /> Decisions</> },
      { value: "boundaries", label: <><Shield size={15} /> Boundary proposals</> },
      { value: "quiet", label: <><Moon size={15} /> Quiet Time</> },
    ]} /></div>
    {tab === "quiet" ? <QuietTimeSettings /> : tab === "boundaries" ?
      <div className="stack medium-width">{[...proposals].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((proposal) => <BoundaryCard key={proposal.id} proposal={proposal} />)}
        {!proposals.length && <Empty>No boundary proposals.</Empty>}</div>
      : <div className="inbox-layout">
        <div>{current ? <DecisionCard key={current.id} decision={current} /> : <Empty>You’re all caught up.</Empty>}</div>
        <aside className="surface owner-queue"><header><div><Inbox size={16} /><h2>Owner queue</h2></div>
          <div className="inline-gap">
            <button className="icon-btn" disabled={index < 1} title="Previous (k)" aria-label="Previous decision" onClick={() => setSelected(queue[index - 1]?.id)}><ArrowUp size={15} /></button>
            <button className="icon-btn" disabled={index >= queue.length - 1} title="Next (j)" aria-label="Next decision" onClick={() => setSelected(queue[index + 1]?.id)}><ArrowDown size={15} /></button>
          </div>
        </header>
          {queue.map((decision) => <button className="queue-item" key={decision.id} data-active={current?.id === decision.id} onClick={() => setSelected(decision.id)}>
            <span className={`queue-dot ${decision.urgentBypass ? "tone-danger" : "tone-accent"}`} /><span><strong>{decision.summary}</strong><small>{decision.requesterName}</small></span>
          </button>)}
          {!queue.length && <p className="muted pad"><Clock size={14} /> No pending decisions</p>}
        </aside>
      </div>}
  </main>;
}
