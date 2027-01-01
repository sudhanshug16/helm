import { useMemo, useState } from "react";
import { ArrowUpRight, ChevronDown } from "lucide-react";
import { isHandoffActive, isTerminalRunStatus, type Thread, type ThreadId } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { ActiveRunBar } from "./ActiveRunBar";
import { Transcript } from "./chat/Transcript";
import { useThreadRead } from "./chat/shared";
import { cx, Dot } from "./ui";

/** Active (running or waiting) child handoff threads for `parent`. Done handoffs live chronologically in chat history. */
export function selectActiveHandoffs(parent?: ThreadId) {
  return (state: Pick<HelmState, "threads" | "runs" | "secretRequests">): Thread[] => {
    if (!parent) return [];
    return state.threads
      .filter((t) => t.parentThreadId === parent && t.handoff && isHandoffActive(t, state.runs, state.secretRequests))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  };
}

/** Show ONLY currently running / waiting handoffs pinned above the composer. Settled handoffs appear chronologically in `ThreadMessages`. */
export function BackgroundWork({ parent, docked = false }: { parent?: ThreadId; docked?: boolean }) {
  const [expanded, setExpanded] = useState<ThreadId>();
  useThreadRead(expanded);
  const { threads, projects, runs, secretRequests, openThread } = useHelmStore(useShallow((s) => ({
    threads: s.threads,
    projects: s.projects,
    runs: s.runs,
    secretRequests: s.secretRequests,
    openThread: s.openThread,
  })));
  const children = useMemo(
    () => selectActiveHandoffs(parent)({ threads, runs, secretRequests }),
    [parent, threads, runs, secretRequests],
  );
  if (!children.length) return null;

  if (docked) {
    return <section aria-label="Background work" data-background-work="docked"
      className="flex max-h-[38vh] w-full shrink-0 flex-col overflow-y-auto border-b border-line bg-field/40">
      {children.map((t) => {
        const project = projects.find((p) => p.id === t.handoff?.projectId);
        const active = runs.find((r) => r.threadId === t.id && !isTerminalRunStatus(r.status));
        const waitingSecret = secretRequests.some((req) => req.status === "pending" && req.threadId === t.id);
        const waiting = waitingSecret || Boolean(active && active.status.startsWith("waiting"));
        const status = waiting ? "Needs you" : "Working";
        const liveSummary = active?.summary?.trim();
        const isOpen = expanded === t.id;
        return <div key={t.id} className="border-t border-line first:border-t-0">
          <div className="flex min-h-8 items-center gap-2 px-3 py-1.5">
            <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs"
              aria-expanded={isOpen}
              onClick={() => setExpanded(isOpen ? undefined : t.id)}>
              <ChevronDown size={13} className={cx("shrink-0 text-fg-3 transition-transform duration-150", !isOpen && "-rotate-90")} />
              <Dot tone={waiting ? "warn" : "info"} pulse={!waiting} />
              <span className="max-w-[45%] shrink-0 truncate font-medium text-fg">{project ? `${project.name} · ` : ""}{t.title}</span>
              {liveSummary && <span className="min-w-0 flex-1 truncate text-fg-3" title={liveSummary}>{liveSummary}</span>}
              <span className={cx("ml-auto shrink-0 text-2xs font-medium", waiting ? "text-warn" : "text-info")}>{status}</span>
            </button>
            <button type="button" title="Open background chat" aria-label="Open background chat"
              className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-line bg-surface/90 px-2 text-2xs font-medium text-fg-2 transition-colors hover:bg-hover hover:text-fg"
              onClick={() => openThread(t.id)}>
              Open <ArrowUpRight size={11} />
            </button>
          </div>
          {isOpen && <div className="flex h-[26vh] min-h-32 flex-col border-t border-line bg-surface/80">
            <Transcript threadId={t.id} size="side" showMinimap={false} />
            <ActiveRunBar threadId={t.id} docked />
          </div>}
        </div>;
      })}
    </section>;
  }

  return <section aria-label="Background work" className="mx-auto max-h-[38vh] w-full max-w-[740px] shrink-0 overflow-y-auto rounded-xl border border-line bg-surface">
    {children.map((t) => {
      const project = projects.find((p) => p.id === t.handoff?.projectId);
      const active = runs.find((r) => r.threadId === t.id && !isTerminalRunStatus(r.status));
      const waitingSecret = secretRequests.some((req) => req.status === "pending" && req.threadId === t.id);
      const status = waitingSecret || active?.status.startsWith("waiting") ? "Needs you" : "Working";
      return <div key={t.id}>
        <div className="flex items-center gap-2 px-3 py-1.5">
          <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-xs" aria-expanded={expanded === t.id}
            onClick={() => setExpanded(expanded === t.id ? undefined : t.id)}>
            <ChevronDown size={13} className={expanded === t.id ? "" : "-rotate-90"} />
            <span className="truncate">{project && project.name + " · "}{t.title}</span>
            <span className="ml-auto shrink-0 text-fg-2">{status}</span>
          </button>
          <button className="icon-btn" title="Open background chat" aria-label="Open background chat" onClick={() => openThread(t.id)}><ArrowUpRight size={14} /></button>
        </div>
        {expanded === t.id && <div className="flex h-[26vh] min-h-32 flex-col">
          <Transcript threadId={t.id} size="side" showMinimap={false} />
          <ActiveRunBar threadId={t.id} />
        </div>}
      </div>;
    })}
  </section>;
}
