import { useEffect, useState } from "react";
import { Activity, ArrowUpRight, Bot, Check, ExternalLink, Sparkles, Terminal } from "lucide-react";
import { chatPreview, isTerminalRunStatus, liveParts, plainText, runStatusLabel, type AgentRun, type MessageId, type T3CodeWatch, type Thread, type ThreadId } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { useDeveloperMode, useIsDeveloperMode } from "../lib/dev-mode";
import { latestRun, runDuration, shortTime } from "../lib/presentation";
import { runPause } from "../lib/run-place";
import {
  compareT3Watches, isT3WatchLive, t3WatchName, t3WatchPhase, t3WatchShortLabel, t3WatchSummary, t3WatchTone,
} from "../lib/t3-watches";
import { toLiveMessage, useHelmStore, type HelmState, type StreamingMessage } from "../store/useHelmStore";
import { openT3Link, t3WatchTitle } from "./T3Status";
import { Dot, Pill } from "./ui";

export type LiveSessionState = Pick<HelmState, "threads" | "runs" | "t3Watches"> &
  Partial<Pick<HelmState, "projects" | "streaming" | "messages" | "tasks">>;

/** Deduplicate watches to the latest (preferring live) per `(serverName, t3ThreadId)`, sorted live-first. */
function latestUniqueT3Watches(watches: readonly T3CodeWatch[]): T3CodeWatch[] {
  const best = new Map<string, T3CodeWatch>();
  for (const watch of watches) {
    const key = `${watch.serverName}\u0000${watch.t3ThreadId}`;
    const current = best.get(key);
    if (!current) { best.set(key, watch); continue; }
    const replace = Number(isT3WatchLive(watch)) - Number(isT3WatchLive(current))
      || watch.updatedAt.localeCompare(current.updatedAt)
      || watch.id.localeCompare(current.id);
    if (replace > 0) best.set(key, watch);
  }
  return [...best.values()].sort(compareT3Watches);
}

/** True when a T3 watch is actively running or waiting for user input. */
function isT3WatchActive(watch: T3CodeWatch): boolean {
  const phase = t3WatchPhase(watch);
  return phase === "running" || phase === "waiting_input";
}

/** Newest non-terminal run per thread id. */
function liveRunByThread(runs: readonly AgentRun[]): Map<string, AgentRun> {
  const map = new Map<string, AgentRun>();
  for (const run of runs) {
    if (isTerminalRunStatus(run.status)) continue;
    const prev = map.get(run.threadId);
    if (!prev || (run.startedAt ?? "") > (prev.startedAt ?? "")) map.set(run.threadId, run);
  }
  return map;
}

/**
 * Count currently live background / session items across the workspace:
 * - active delegated handoff threads (subagents)
 * - active / waiting-input T3 Code watches (deduplicated per T3 thread)
 * - other live Helm runs (non-handoff threads)
 *
 * Used by `AgentsView` to display a quiet live green dot and count on the `Session` rail tab.
 */
export function countLiveSessionItems(
  state: Pick<HelmState, "threads" | "runs" | "t3Watches">,
  options?: { includeT3?: boolean },
): number {
  const liveByThread = liveRunByThread(state.runs);
  const handoffIds = new Set<string>();
  let liveHandoffs = 0;
  for (const thread of state.threads) {
    if (!thread.handoff) continue;
    handoffIds.add(thread.id);
    if (liveByThread.has(thread.id)) liveHandoffs++;
  }
  let otherLiveRuns = 0;
  for (const threadId of liveByThread.keys()) {
    if (!handoffIds.has(threadId)) otherLiveRuns++;
  }
  const includeT3 = options?.includeT3 ?? useDeveloperMode.getState().developerMode;
  const activeT3 = includeT3 ? latestUniqueT3Watches(state.t3Watches).filter(isT3WatchActive).length : 0;
  return liveHandoffs + activeT3 + otherLiveRuns;
}

/** Compact 1-line live activity summary (`SessionNow`) for a chat from its active turn or streaming tail. */
export function sessionNowSummary(
  threadId: ThreadId,
  run: AgentRun | undefined,
  streaming?: Record<string, StreamingMessage>,
): string {
  if (run?.summary?.trim()) return run.summary.trim();
  if (streaming) {
    for (const [id, item] of Object.entries(streaming)) {
      if (item.threadId !== threadId) continue;
      const lines = plainText(liveParts(toLiveMessage(id as MessageId, item)), { mode: "copy" })
        .split("\n")
        .map((line) => plainText([{ kind: "text", markdown: line }], { mode: "plain" }))
        .filter(Boolean);
      const clean = lines.at(-1) ?? "";
      if (clean) return clean.length > 64 ? `…${clean.slice(-63)}` : clean;
    }
  }
  if (!run) return "Done";
  if (run.status === "running") return "Thinking…";
  if (run.status === "queued") return "Queued…";
  if (run.status === "waiting_input") return "Waiting for input";
  if (run.status === "failed") return run.error?.trim() || "Turn failed";
  if (run.status === "skipped") return run.error?.trim() || run.summary?.trim() || runStatusLabel(run);
  return runStatusLabel(run);
}

function SectionHeading({ icon: Icon, title, count }: { icon: typeof Bot; title: string; count: number }) {
  return <h3 className="flex items-center gap-1.5 px-2.5 pt-3 pb-1.5 text-2xs font-semibold tracking-[0.05em] text-fg-3 uppercase">
    <Icon size={11} aria-hidden className="shrink-0" />
    <span>{title}</span>
    <span className="tnum ml-auto text-fg-3/80">{count}</span>
  </h3>;
}

/**
 * Right-rail `Session` panel (304px): shows live & recent subagents/handoffs, T3 Code threads,
 * and active Helm runs across the workspace with 1-line `SessionNow` summaries and quick jumps.
 */
export function LiveSessionRail({ threadId }: { threadId?: ThreadId }) {
  const developerMode = useIsDeveloperMode();
  const { threads, runs, t3Watches, projects, streaming, messages, tasks, openThread } = useHelmStore(useShallow((state) => ({
    threads: state.threads,
    runs: state.runs,
    t3Watches: state.t3Watches,
    projects: state.projects,
    streaming: state.streaming,
    messages: state.messages,
    tasks: state.tasks,
    openThread: state.openThread,
  })));
  // One text for each run that waits for a computer or is checked with the others.
  const paused = useHelmStore(useShallow((state) =>
    Object.fromEntries(state.runs.flatMap((run) => { const pause = runPause(state, run); return pause ? [[run.id, pause.text]] : []; }))));

  const liveByThread = liveRunByThread(runs);
  const projectById = new Map(projects.map((p) => [p.id, p]));
  const threadById = new Map(threads.map((t) => [t.id, t]));
  const taskById = new Map(tasks.map((t) => [t.id, t]));

  // 1. Subagents / Handoffs: current thread's handoffs (active + recent) first, then active workspace handoffs.
  const handoffs = threads
    .filter((t) => t.handoff && ((threadId && t.parentThreadId === threadId) || liveByThread.has(t.id)))
    .sort((a, b) => {
      const aChild = Number(Boolean(threadId && a.parentThreadId === threadId));
      const bChild = Number(Boolean(threadId && b.parentThreadId === threadId));
      if (aChild !== bChild) return bChild - aChild;
      const aLive = Number(liveByThread.has(a.id));
      const bLive = Number(liveByThread.has(b.id));
      if (aLive !== bLive) return bLive - aLive;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
  const handoffIds = new Set(threads.filter((t) => t.handoff).map((t) => t.id));

  // 2. T3 Code Threads (Developer Mode only): current thread's watches (active + recent) first, plus active workspace-wide T3 watches.
  const t3List = developerMode
    ? latestUniqueT3Watches(t3Watches)
        .filter((w) => (threadId && w.helmThreadId === threadId) || isT3WatchActive(w))
        .sort((a, b) => {
          const aHere = Number(Boolean(threadId && a.helmThreadId === threadId));
          const bHere = Number(Boolean(threadId && b.helmThreadId === threadId));
          if (aHere !== bHere) return bHere - aHere;
          return compareT3Watches(a, b);
        })
    : [];

  // 3. Active Helm Runs: other live runs across non-handoff threads (current thread first).
  const activeRuns = [...liveByThread.values()]
    .filter((run) => !handoffIds.has(run.threadId))
    .sort((a, b) => {
      const aHere = Number(Boolean(threadId && a.threadId === threadId));
      const bHere = Number(Boolean(threadId && b.threadId === threadId));
      if (aHere !== bHere) return bHere - aHere;
      return (b.startedAt ?? "").localeCompare(a.startedAt ?? "");
    });

  const hasLive = handoffs.some((t) => liveByThread.has(t.id)) || t3List.some(isT3WatchLive) || activeRuns.length > 0;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!hasLive) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasLive]);

  const empty = !handoffs.length && !t3List.length && !activeRuns.length;

  const titleFor = (t?: Thread) => {
    if (!t) return "Chat";
    return chatPreview({ thread: t, messages: messages[t.id], task: t.taskId ? taskById.get(t.taskId) : undefined }).title;
  };

  return <div data-live-session-rail className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pb-4">
    {empty ? (
      <div data-session-empty className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-12 text-center">
        <span aria-hidden className="grid size-8 place-items-center rounded-xl border border-line bg-surface text-fg-3 shadow-card">
          <Sparkles size={15} strokeWidth={1.6} />
        </span>
        <p className="text-xs font-medium text-fg-2">No active background work</p>
        <p className="max-w-[220px] text-2xs text-fg-3">
          {developerMode
            ? "Background chats, T3 Code threads, and active turns appear here."
            : "Background chats and active turns appear here."}
        </p>
      </div>
    ) : <>
      {handoffs.length > 0 && (
        <section data-session-section="handoffs" aria-label="Background chats">
          <SectionHeading icon={Bot} title="Background chats" count={handoffs.length} />
          <div className="flex flex-col gap-1.5">
            {handoffs.map((t) => {
              const active = liveByThread.get(t.id);
              const run = active ?? latestRun(runs, t.id);
              const project = t.handoff?.projectId ? projectById.get(t.handoff.projectId) : undefined;
              const waiting = active?.status === "waiting_input";
              const failed = !active && run?.status === "failed";
              const pause = active && paused[active.id];
              const summary = pause ?? sessionNowSummary(t.id, run, streaming);
              const elapsed = run?.startedAt ? runDuration(run, now) : shortTime(t.updatedAt, now);
              return <div key={t.id} data-session-handoff={t.id}
                className="flex flex-col gap-1 rounded-xl border border-line bg-surface/80 px-2.5 py-2 transition-colors hover:border-line-2 hover:bg-hover/60">
                <div className="flex min-w-0 items-center gap-1.5">
                  {active
                    ? <Dot tone={waiting || pause ? "warn" : "info"} pulse={!waiting && !pause} />
                    : failed
                      ? <Dot tone="bad" />
                      : <Check size={12} aria-hidden className="shrink-0 text-ok" />}
                  <span className="min-w-0 flex-1 truncate text-xs font-medium text-fg" title={t.title}>
                    {project ? `${project.name} · ` : ""}{t.title}
                  </span>
                  <span className="shrink-0 text-2xs text-fg-3 tnum">{elapsed}</span>
                </div>
                <div className="flex min-w-0 items-center gap-2 pl-3">
                  <span data-session-now className="min-w-0 flex-1 truncate text-2xs text-fg-3" title={summary}>{summary}</span>
                  <button type="button" onClick={() => openThread(t.id)}
                    className="btn btn-ghost h-5 shrink-0 gap-0.5 px-1.5 text-2xs text-fg-2 hover:text-fg">
                    Open <ArrowUpRight size={10} aria-hidden />
                  </button>
                </div>
              </div>;
            })}
          </div>
        </section>
      )}

      {t3List.length > 0 && (
        <section data-session-section="t3" aria-label="T3 Code threads">
          <SectionHeading icon={Terminal} title="T3 Code Threads" count={t3List.length} />
          <div className="flex flex-col gap-1.5">
            {t3List.map((watch) => {
              const phase = t3WatchPhase(watch);
              const tone = t3WatchTone(phase);
              const live = isT3WatchLive(watch);
              const elapsed = runDuration({ startedAt: watch.createdAt, finishedAt: live ? undefined : watch.updatedAt }, now);
              return <div key={watch.id} data-session-t3={watch.id} title={t3WatchTitle(watch)}
                className="flex flex-col gap-1.5 rounded-xl border border-line bg-surface/80 px-2.5 py-2 transition-colors hover:border-line-2 hover:bg-hover/60">
                <div className="flex min-w-0 items-center gap-1.5">
                  <Dot tone={tone} pulse={phase === "running"} />
                  <span className="min-w-0 flex-1 truncate text-xs font-medium text-fg">{t3WatchName(watch)}</span>
                  <span className="shrink-0 text-2xs text-fg-3 tnum">{elapsed}</span>
                </div>
                <div className="flex min-w-0 items-center gap-1.5 pl-3">
                  <Pill tone={tone} className="h-4 rounded-full px-1.5 text-2xs">{t3WatchShortLabel(watch)}</Pill>
                  <span className="min-w-0 flex-1 truncate text-2xs text-fg-3">{watch.serverName || t3WatchSummary(watch)}</span>
                  {watch.link && (
                    <button type="button" data-session-open-t3 onClick={() => openT3Link(watch.link!)}
                      className="btn btn-ghost h-5 shrink-0 gap-0.5 px-1.5 text-2xs text-fg-2 hover:text-fg"
                      title="Open in T3 Code">
                      Open in T3 <ExternalLink size={10} aria-hidden />
                    </button>
                  )}
                </div>
              </div>;
            })}
          </div>
        </section>
      )}

      {activeRuns.length > 0 && (
        <section data-session-section="runs" aria-label="Active chats">
          <SectionHeading icon={Activity} title="Active chats" count={activeRuns.length} />
          <div className="flex flex-col gap-1.5">
            {activeRuns.map((run) => {
              const thread = threadById.get(run.threadId);
              const waiting = run.status === "waiting_input";
              const pause = paused[run.id];
              const summary = pause ?? sessionNowSummary(run.threadId, run, streaming);
              const elapsed = runDuration(run, now);
              return <div key={run.id} data-session-run={run.id}
                className="flex flex-col gap-1 rounded-xl border border-line bg-surface/80 px-2.5 py-2 transition-colors hover:border-line-2 hover:bg-hover/60">
                <div className="flex min-w-0 items-center gap-1.5">
                  <Dot tone={waiting || pause ? "warn" : "info"} pulse={run.status === "running" && !pause} />
                  <span className="min-w-0 flex-1 truncate text-xs font-medium text-fg">{titleFor(thread)}</span>
                  <span className="shrink-0 text-2xs text-fg-3 tnum">{elapsed}</span>
                </div>
                <div className="flex min-w-0 items-center gap-2 pl-3">
                  <span data-session-now className="min-w-0 flex-1 truncate text-2xs text-fg-3" title={summary}>{summary}</span>
                  <button type="button" onClick={() => openThread(run.threadId)}
                    className="btn btn-ghost h-5 shrink-0 gap-0.5 px-1.5 text-2xs text-fg-2 hover:text-fg">
                    Open
                  </button>
                </div>
              </div>;
            })}
          </div>
        </section>
      )}
    </>}
  </div>;
}
