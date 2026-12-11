import { useEffect, useState } from "react";
import { Square } from "lucide-react";
import { isTerminalRunStatus, type AgentRun, type DecisionRequest, type TaskId, type ThreadId } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { runDuration, textLabel } from "../lib/presentation";
import { upsert, useHelmStore, type HelmState } from "../store/useHelmStore";
import { DecisionCard } from "./DecisionCard";
import { SecretRequestCard, selectThreadSecretRequests } from "./SecretRequestCard";
import { Dot, Spinner, useAction, type Tone } from "./ui";

const runTone: Partial<Record<AgentRun["status"], Tone>> = { queued: "quiet", running: "info", waiting_decision: "warn", waiting_input: "warn" };
const idleSummary: Partial<Record<AgentRun["status"], string>> = {
  queued: "Queued…", running: "Thinking…", waiting_decision: "Waiting for your approval", waiting_input: "Waiting for input",
};

/** The live (non-terminal) run for a thread — or, with no thread yet, for the task — newest first. */
export function selectLiveRun(threadId?: ThreadId, taskId?: TaskId) {
  return (state: HelmState): AgentRun | undefined => {
    let live: AgentRun | undefined;
    for (const run of state.runs) {
      if (isTerminalRunStatus(run.status)) continue;
      if (threadId ? run.threadId !== threadId : !taskId || run.taskId !== taskId) continue;
      if (!live || (run.startedAt ?? "") > (live.startedAt ?? "")) live = run;
    }
    return live;
  };
}

/** Pending decisions raised on this thread or its task, oldest first (the order agents asked). */
export function selectPendingDecisions(threadId?: ThreadId, taskId?: TaskId) {
  return (state: HelmState): DecisionRequest[] => state.decisions
    .filter((item) => item.status === "pending" && ((!!threadId && item.threadId === threadId) || (!!taskId && item.taskId === taskId)))
    .sort((a, b) => Number(b.urgentBypass) - Number(a.urgentBypass) || a.createdAt.localeCompare(b.createdAt));
}

/**
 * Live run strip shown above a composer: status, the agent's running summary
 * (`Thinking…`, `⚙ tool`, `Plan 2/5`), a Stop button, and any pending decision
 * for this thread/task rendered inline so it can be approved without leaving. Pending secret
 * requests render here too — even before (or after) any live run row — so the agent can be unblocked.
 */
export function ActiveRunBar({ threadId, taskId }: { threadId?: ThreadId; taskId?: TaskId }) {
  const run = useHelmStore(selectLiveRun(threadId, taskId));
  const decisions = useHelmStore(useShallow(selectPendingDecisions(threadId, taskId)));
  const secrets = useHelmStore(useShallow(selectThreadSecretRequests(threadId, taskId)));
  const call = useHelmStore((state) => state.call);
  const stop = useAction();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!run) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [run]);
  if (!run && !decisions.length && !secrets.length) return null;
  const [first, ...more] = decisions;
  return <div className="mb-2 flex flex-col gap-2 animate-fade-in">
    {secrets.length > 0 && <div className="flex max-h-[50vh] flex-col gap-2 overflow-y-auto rounded-xl">
      {secrets.map((request) => <SecretRequestCard key={request.id} request={request} compact />)}
    </div>}
    {first && <div className="max-h-[45vh] overflow-y-auto rounded-xl">
      <DecisionCard key={first.id} decision={first} compact />
    </div>}
    {more.length > 0 && <button type="button" className="self-start text-xs text-fg-3 hover:text-fg-2" onClick={() => useHelmStore.getState().navigate("inbox")}>
      +{more.length} more pending {more.length === 1 ? "decision" : "decisions"} in Inbox</button>}
    {run && <div role="status" aria-live="polite" data-run-bar={run.status}
      className="flex h-9 min-w-0 items-center gap-2.5 mx-2 rounded-full border border-line bg-raised/90 pr-1 pl-3.5 shadow-card backdrop-blur-md animate-rise-in">
      <Dot tone={runTone[run.status] ?? "quiet"} pulse={run.status === "running"} />
      {run.status !== "running" && !!run.summary?.trim() && <span className="shrink-0 text-xs font-medium text-fg-2">{textLabel(run.status)}</span>}
      <span className="min-w-0 flex-1 truncate text-xs text-fg-2" title={run.summary}>{run.summary?.trim() || idleSummary[run.status] || "Working…"}</span>
      <span className="shrink-0 text-2xs text-fg-3 tnum">{runDuration(run, now)}</span>
      <button type="button" disabled={stop.busy} title="Stop this run" aria-label="Stop this run"
        className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 text-xs font-medium text-fg-2 transition-colors hover:border-[color-mix(in_srgb,var(--c-bad)_35%,transparent)] hover:bg-bad-soft hover:text-bad disabled:opacity-50"
        onClick={() => void stop.run(async () => {
          const result = await call("runs.cancel", { runId: run.id });
          useHelmStore.setState((state) => ({ runs: upsert(state.runs, result.run) }));
        })}>{stop.busy ? <Spinner size={10} /> : <Square size={8} fill="currentColor" />} Stop</button>
    </div>}
  </div>;
}
