import { useEffect, useMemo, useState } from "react";
import { ExternalLink, Pin, Square, Terminal } from "lucide-react";
import { callsInTheWay, isTerminalRunStatus, runningCallsText, runningCommands, runStatusLabel, toolCallName, toolCallText, WAITS_WORDS, whoWaits, type AgentRun, type T3CodeWatch, type TaskId, type ThreadId, type ToolCall } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { useIsDeveloperMode } from "../lib/dev-mode";
import { podMachineLabel } from "../lib/pod-config";
import { runPause } from "../lib/run-place";
import { dateTime, runDuration, shortTime } from "../lib/presentation";
import { isT3WatchLive, t3WatchesForThread, t3WatchPhase, t3WatchSummary } from "../lib/t3-watches";
import { upsert, useHelmStore, type HelmState } from "../store/useHelmStore";
import { SecretRequestCard, selectThreadSecretRequests } from "./SecretRequestCard";
import { openT3Link, T3RunBar, t3WatchTitle } from "./T3Status";
import { cx, Dot, Spinner, useAction, type Tone } from "./ui";

const runTone: Partial<Record<AgentRun["status"], Tone>> = { queued: "quiet", running: "info", waiting_input: "warn" };
const idleSummary: Partial<Record<AgentRun["status"], string>> = {
  queued: "Queued…", running: "Thinking…", waiting_input: "Waiting for input",
};

/** The newest live (non-terminal) run for a thread. */
export function selectLiveRun(threadId: ThreadId) {
  return (state: HelmState): AgentRun | undefined => {
    let live: AgentRun | undefined;
    for (const run of state.runs) {
      if (isTerminalRunStatus(run.status) || run.threadId !== threadId) continue;
      if (!live || (run.startedAt ?? "") > (live.startedAt ?? "")) live = run;
    }
    return live;
  };
}

/** How many commands the live run of a thread has going. A message sent now does not stop them. */
export function selectRunningCommands(threadId?: ThreadId) {
  return (state: HelmState): number => {
    const run = threadId && selectLiveRun(threadId)(state);
    return run ? Object.values(state.streaming).reduce((n, item) => item.runId === run.id ? n + runningCommands(Object.values(item.toolCalls ?? {})).length : n, 0) : 0;
  };
}

/** What `run` does right now, in words, from the calls of its live reply; its summary when those say nothing. */
export function useRunNow(run: AgentRun | undefined): { text: string; since?: string } {
  const live = useHelmStore(useShallow((state) => run ? Object.values(state.streaming).filter((item) => item.runId === run.id) : []));
  return useMemo(() => {
    if (!run) return { text: "" };
    const summary = run.summary?.trim() || idleSummary[run.status] || "Working…";
    if (run.status !== "running") return { text: summary };
    const calls = live.flatMap((item) => Object.values(item.toolCalls ?? {}));
    // The summary names the last call that started, also after it ended.
    return runningCallsText(calls) ?? { text: calls.some((call) => toolCallText({ ...call, status: "running" }) === summary) ? "Thinking…" : summary };
  }, [run, live]);
}

/** What an owner message or background report queued behind the running run waits for. Interrupting the run would end it. */
export function selectMessageWaitsFor(threadId: ThreadId) {
  return (state: HelmState): ToolCall[] => {
    const run = selectLiveRun(threadId)(state);
    if (!run || !whoWaits(state.runs, threadId, state.messages[threadId] ?? [])) return [];
    return callsInTheWay(Object.values(state.streaming).filter((item) => item.runId === run.id).flatMap((item) => Object.values(item.toolCalls ?? {})));
  };
}

/** Running / waiting-for-input T3 Code watches for a thread. */
export function selectActiveT3Watches(threadId: ThreadId) {
  return (state: HelmState) => t3WatchesForThread(state, threadId)
    .filter((watch) => { const phase = t3WatchPhase(watch); return phase === "running" || phase === "waiting_input"; });
}

function DockedT3RunStrip({ watch, now }: { watch: T3CodeWatch; now: number }) {
  const phase = t3WatchPhase(watch);
  if (phase !== "running" && phase !== "waiting_input") return null;
  const live = isT3WatchLive(watch);
  return <div role="status" aria-live="polite" data-t3-run-bar={phase} title={t3WatchTitle(watch)}
    className="flex h-9 min-w-0 items-center gap-2.5 border-b border-line bg-field/45 pr-2 pl-3.5 animate-fade-in">
    <Dot tone={phase === "running" ? "info" : "warn"} pulse />
    <Terminal size={12} strokeWidth={2} aria-hidden className={cx("shrink-0", phase === "running" ? "text-info" : "text-warn")} />
    <span className="shrink-0 text-xs font-medium text-fg-2">T3 Code</span>
    <span className="min-w-0 flex-1 truncate text-xs text-fg-2">{watch.title ?? t3WatchSummary(watch)}</span>
    {live && <span className="shrink-0 text-2xs text-fg-3 tnum">{runDuration({ startedAt: watch.createdAt }, now)}</span>}
    {watch.link
      ? <button type="button" data-t3-open title="Open this thread in T3 Code"
        className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md border border-line bg-surface/90 px-2 text-xs font-medium text-fg-2 transition-colors hover:bg-hover hover:text-fg"
        onClick={() => openT3Link(watch.link!)}><ExternalLink size={11} /> Open in T3</button>
      : <span className="w-1 shrink-0" />}
  </div>;
}

function RunNow({ doing }: { doing: { text: string; since?: string } }) {
  return <span data-run-now className="min-w-0 flex-1 truncate text-xs text-fg-2" title={doing.since ? `${doing.text}, since ${dateTime(doing.since)}` : doing.text}>
    {doing.text}{doing.since && <span className="text-fg-3"> · since {shortTime(doing.since)}</span>}</span>;
}

const EMPTY_WATCHES: readonly T3CodeWatch[] = [];

/**
 * Live run strip shown above a composer (or docked flush into the composer's top banner stack):
 * status, what the agent does (`Thinking…`, `3 commands running · Download model`, `Plan 2/5`) and a Stop button.
 * Pending secret requests render here too — even before (or after) any live run row — so the agent
 * can be unblocked.
 */
export function ActiveRunBar({ threadId, taskId, docked = false }: { threadId: ThreadId; taskId?: TaskId; docked?: boolean }) {
  const developerMode = useIsDeveloperMode();
  const run = useHelmStore(selectLiveRun(threadId));
  const doing = useRunNow(run);
  const machine = useHelmStore(useShallow((state) => podMachineLabel(run?.podId, state)));
  const secrets = useHelmStore(useShallow(selectThreadSecretRequests(threadId, taskId)));
  const waitsFor = useHelmStore(useShallow(selectMessageWaitsFor(threadId))).map(toolCallName).join(", ");
  const waits = WAITS_WORDS[useHelmStore((state) => whoWaits(state.runs, threadId, state.messages[threadId] ?? [])) ?? "owner"];
  // A Helm run can finish while T3 Code keeps working: show those too (in Developer Mode), stacked under Helm's bar.
  const rawT3 = useHelmStore(useShallow(selectActiveT3Watches(threadId)));
  const t3 = developerMode ? rawT3 : EMPTY_WATCHES;
  const call = useHelmStore((state) => state.call);
  const pause = useHelmStore(useShallow((state) => runPause(state, run)));
  const stop = useAction();
  const goOn = useAction();
  const hasLiveTicker = Boolean(run) || (docked && t3.some(isT3WatchLive));
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!hasLiveTicker) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasLiveTicker]);
  if (!run && !secrets.length && !t3.length) return null;

  const stopRun = () => {
    if (!run) return;
    void stop.run(async () => {
      const result = await call("runs.cancel", { runId: run.id });
      useHelmStore.setState((state) => ({ runs: upsert(state.runs, result.run) }));
    });
  };

  const summary = run && (pause ? <>
    <Dot tone="warn" pulse={pause.checking} />
    <span data-run-pause={pause.checking ? "checking" : "waiting"} className="min-w-0 flex-1 truncate text-xs text-fg-2" title={pause.why}>
      {pause.text}
      {pause.computer && <span className="text-fg-3"> (offline)</span>}
      {pause.since && !pause.checking && <span className="text-fg-3 tnum"> · since {shortTime(pause.since)}</span>}
    </span>
    {pause.canRunHere && <button type="button" data-continue-here disabled={goOn.busy}
      title={pause.checking ? "If another computer went on with this, both may do the same steps." : "Move this turn to this computer and start it now."}
      className={cx("inline-flex shrink-0 items-center gap-1.5 border border-line bg-surface text-xs font-medium text-fg-2 transition-colors hover:bg-hover hover:text-fg disabled:opacity-50",
        docked ? "h-6 rounded-md px-2" : "h-7 rounded-full px-2.5")}
      onClick={() => void goOn.run(async () => { await useHelmStore.getState().callSystem("runs.continue_here", { runId: run.id }); })}>
      {goOn.busy && <Spinner size={10} />} Run it here instead</button>}
  </> : <>
    <Dot tone={runTone[run.status] ?? "quiet"} pulse={run.status === "running"} />
    {run.status !== "running" && !!run.summary?.trim() && <span className="shrink-0 text-xs font-medium text-fg-2">{runStatusLabel(run)}</span>}
    <RunNow doing={doing} />
    {machine && <span data-run-machine={machine.isLocal ? "local" : "remote"} title={machine.title}
      className="hidden max-w-[140px] shrink-0 truncate text-2xs text-fg-3 @min-[460px]:inline">{machine.label}</span>}
    <span className="shrink-0 text-2xs text-fg-3 tnum">{runDuration(run, now)}</span>
  </>);

  if (docked) {
    return <div data-active-run-stack="docked" className="flex flex-col animate-fade-in">
      {secrets.length > 0 && <div data-pinned-secrets className="flex max-h-[46vh] flex-col gap-2 overflow-y-auto border-b border-line bg-surface/60 px-3 py-2.5">
        <div className="flex items-center justify-between gap-2 text-2xs font-medium text-fg-3">
          <span className="inline-flex items-center gap-1.5 tracking-[0.06em] uppercase">
            <Pin size={10} className="shrink-0 text-warn" /> Pinned
          </span>
          <span className="tnum">{secrets.length === 1 ? "1 secret request" : `${secrets.length} secret requests`}</span>
        </div>
        {secrets.map((request) => <SecretRequestCard key={request.id} request={request} compact />)}
      </div>}
      {run && <div role="status" aria-live="polite" data-run-bar={pause ? "waiting" : run.status}
        className={cx("@container flex h-9 min-w-0 items-center gap-2.5 border-b border-line pr-2 pl-3.5 animate-fade-in",
          pause ? "bg-warn-soft/55" : "bg-info-soft/45")}>
        {summary}
        <button type="button" disabled={stop.busy} title="Stop" aria-label="Stop"
          className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md border border-line bg-surface/90 px-2 text-xs font-medium text-fg-2 transition-colors hover:border-[color-mix(in_srgb,var(--c-bad)_35%,transparent)] hover:bg-bad-soft hover:text-bad disabled:opacity-50"
          onClick={stopRun}>{stop.busy ? <Spinner size={10} /> : <Square size={8} fill="currentColor" />} Stop</button>
      </div>}
      {run?.status === "running" && waitsFor && <div role="status" data-message-waits
        className="flex h-9 min-w-0 items-center gap-2.5 border-b border-line bg-field/45 pr-2 pl-3.5 animate-fade-in">
        <Dot tone="quiet" />
        <span className="min-w-0 flex-1 truncate text-xs text-fg-2" title={waitsFor}>{waits.title}: {waitsFor}</span>
        <button type="button" disabled={stop.busy} title={waits.hint}
          className="inline-flex h-6 shrink-0 items-center rounded-md border border-line bg-surface/90 px-2 text-xs font-medium text-fg-2 transition-colors hover:border-[color-mix(in_srgb,var(--c-bad)_35%,transparent)] hover:bg-bad-soft hover:text-bad disabled:opacity-50"
          onClick={stopRun}>{waits.button}</button>
      </div>}
      {t3.map((watch) => <DockedT3RunStrip key={watch.id} watch={watch} now={now} />)}
    </div>;
  }

  return <div className="mb-2 flex flex-col gap-2 animate-fade-in">
    {secrets.length > 0 && <div className="flex max-h-[50vh] flex-col gap-2 overflow-y-auto rounded-xl">
      {secrets.map((request) => <SecretRequestCard key={request.id} request={request} compact />)}
    </div>}
    {run && <div role="status" aria-live="polite" data-run-bar={run.status}
      className="@container flex h-9 min-w-0 items-center gap-2.5 mx-2 rounded-full border border-line bg-raised/90 pr-1 pl-3.5 shadow-card backdrop-blur-md animate-rise-in">
      {summary}
      <button type="button" disabled={stop.busy} title="Stop" aria-label="Stop"
        className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 text-xs font-medium text-fg-2 transition-colors hover:border-[color-mix(in_srgb,var(--c-bad)_35%,transparent)] hover:bg-bad-soft hover:text-bad disabled:opacity-50"
        onClick={stopRun}>{stop.busy ? <Spinner size={10} /> : <Square size={8} fill="currentColor" />} Stop</button>
    </div>}
    {t3.map((watch) => <T3RunBar key={watch.id} watch={watch} />)}
  </div>;
}
