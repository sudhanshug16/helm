import { useEffect, useState } from "react";
import { Square } from "lucide-react";
import { isTerminalRunStatus, type AgentRun, type TaskId, type ThreadId } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { runDuration, textLabel } from "../lib/presentation";
import { t3WatchesForTask, t3WatchesForThread, t3WatchPhase } from "../lib/t3-watches";
import { upsert, useHelmStore, type HelmState } from "../store/useHelmStore";
import { SecretRequestCard, selectThreadSecretRequests } from "./SecretRequestCard";
import { T3RunBar } from "./T3Status";
import { Dot, Spinner, useAction, type Tone } from "./ui";

const runTone: Partial<Record<AgentRun["status"], Tone>> = { queued: "quiet", running: "info", waiting_input: "warn" };
const idleSummary: Partial<Record<AgentRun["status"], string>> = {
  queued: "Queued…", running: "Thinking…", waiting_input: "Waiting for input",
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

/** Running / waiting-for-input T3 Code watches for a thread — or, with no thread yet, for the task. */
export function selectActiveT3Watches(threadId?: ThreadId, taskId?: TaskId) {
  return (state: HelmState) => (threadId ? t3WatchesForThread(state, threadId) : t3WatchesForTask(state, taskId))
    .filter((watch) => { const phase = t3WatchPhase(watch); return phase === "running" || phase === "waiting_input"; });
}

/**
 * Live run strip shown above a composer: status, the agent's running summary
 * (`Thinking…`, `⚙ tool`, `Plan 2/5`) and a Stop button. Pending secret requests render here too —
 * even before (or after) any live run row — so the agent can be unblocked. High-impact actions have
 * no approval card: the agent asks in plain chat and the reply is the go-ahead.
 */
export function ActiveRunBar({ threadId, taskId }: { threadId?: ThreadId; taskId?: TaskId }) {
  const run = useHelmStore(selectLiveRun(threadId, taskId));
  const secrets = useHelmStore(useShallow(selectThreadSecretRequests(threadId, taskId)));
  // A Helm run can finish while T3 Code keeps working: show those too, stacked under Helm's bar.
  const t3 = useHelmStore(useShallow(selectActiveT3Watches(threadId, taskId)));
  const call = useHelmStore((state) => state.call);
  const stop = useAction();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!run) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [run]);
  if (!run && !secrets.length && !t3.length) return null;
  return <div className="mb-2 flex flex-col gap-2 animate-fade-in">
    {secrets.length > 0 && <div className="flex max-h-[50vh] flex-col gap-2 overflow-y-auto rounded-xl">
      {secrets.map((request) => <SecretRequestCard key={request.id} request={request} compact />)}
    </div>}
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
    {t3.map((watch) => <T3RunBar key={watch.id} watch={watch} />)}
  </div>;
}
