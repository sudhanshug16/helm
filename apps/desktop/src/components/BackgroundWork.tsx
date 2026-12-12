import { useState } from "react";
import { ArrowUpRight, ChevronDown } from "lucide-react";
import { type ThreadId, isTerminalRunStatus } from "@helm/protocol";
import { useShallow } from "zustand/react/shallow";
import { useHelmStore } from "../store/useHelmStore";
import { ActiveRunBar } from "./ActiveRunBar";
import { ThreadMessages, useThreadRead } from "./ThreadMessages";

/** Show automatic handoffs only at the conversation that started them. */
export function BackgroundWork({ parent }: { parent?: ThreadId }) {
  const [expanded, setExpanded] = useState<ThreadId>();
  useThreadRead(expanded);
  const { threads, projects, runs, openThread } = useHelmStore(useShallow((s) => ({
    threads: s.threads, projects: s.projects, runs: s.runs, openThread: s.openThread,
  })));
  const children = threads.filter(t => parent && t.parentThreadId === parent && t.handoff)
    .sort((a,b) => b.updatedAt.localeCompare(a.updatedAt));
  if (!children.length) return null;
  return <section aria-label="Background work" className="mx-auto max-h-[38vh] w-full max-w-[740px] shrink-0 overflow-y-auto rounded-xl border border-line bg-surface">
    {children.map(t => {
      const project = projects.find(p => p.id === t.handoff?.projectId);
      const active = runs.find(r => r.threadId === t.id && !isTerminalRunStatus(r.status));
      const status = !active ? "View work" : active.status.startsWith("waiting") ? "Needs you" : "Working";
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
          <ThreadMessages threadId={t.id} variant="drawer" />
          <ActiveRunBar threadId={t.id} />
        </div>}
      </div>;
    })}
  </section>;
}
