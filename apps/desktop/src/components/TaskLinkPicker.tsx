import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Search } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import type { Task, TaskStatus, ThreadId } from "@helm/protocol";
import { useHelmStore } from "../store/useHelmStore";
import { StatusIcon } from "./TaskGlyphs";
import { cx, useAction, useOverlayModal } from "./ui";

/** Active work first, then waiting / parked work, backlog last. */
const STATUS_RANK: Partial<Record<TaskStatus, number>> = {
  working: 0, needs_decision: 1, in_review: 2, ready: 3, blocked: 4, parked: 5, backlog: 6,
};

/**
 * Tasks a chat can be linked to, filtered by key (`T-522`, `522`) or title words, active tasks first,
 * then most recently updated. `excludeId` drops the task the chat is already linked to.
 */
export function linkableTasks(tasks: readonly Task[], query: string, excludeId?: string, limit = 50): Task[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (task: Task) => words.every((word) => {
    const key = task.key.toLowerCase();
    return key === word || key === `t-${word}` || key.startsWith(word) || task.title.toLowerCase().includes(word);
  });
  return tasks
    .filter((task) => task.id !== excludeId && task.status !== "shipped" && task.status !== "archived" && matches(task))
    .sort((a, b) => (STATUS_RANK[a.status] ?? 9) - (STATUS_RANK[b.status] ?? 9) || b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, limit);
}

/**
 * A compact button that opens a searchable task list; picking a task links the side chat to it
 * (`threads.linkTask`). Used for "Link task" on an unlinked side chat and "Change task" on a linked one.
 */
export function TaskLinkPicker({ threadId, currentTaskId, children, label, className, align = "right" }: {
  threadId: ThreadId; currentTaskId?: Task["id"]; children: ReactNode; label: string; className?: string; align?: "left" | "right";
}) {
  const { tasks, linkThreadToTask } = useHelmStore(useShallow((state) => ({ tasks: state.tasks, linkThreadToTask: state.linkThreadToTask })));
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const action = useAction();
  useOverlayModal(open);
  const items = useMemo(() => open ? linkableTasks(tasks, query, currentTaskId) : [], [open, tasks, query, currentTaskId]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    const down = (event: MouseEvent) => {
      if (rootRef.current && event.target instanceof Node && !rootRef.current.contains(event.target)) setOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setOpen(false); }
    };
    document.addEventListener("mousedown", down, true);
    window.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("mousedown", down, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [open]);

  const pick = (task: Task) => void action.run(async () => {
    await linkThreadToTask(threadId, task.id);
    setOpen(false);
  });

  return <div ref={rootRef} className="relative flex items-center" data-task-link-picker>
    <button type="button" className={cx(className, open && "bg-active text-fg")} aria-label={label} title={label}
      aria-haspopup="dialog" aria-expanded={open} disabled={action.busy} onClick={() => setOpen((value) => !value)}>
      {children}
    </button>
    {open && <div role="dialog" aria-label={label} data-task-link-popover
      className={cx("no-drag absolute top-[calc(100%+6px)] z-40 flex w-[340px] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-[10px] border border-line-2 bg-raised text-fg shadow-pop animate-pop-in",
        align === "right" ? "right-0" : "left-0")}>
      <label className="flex h-9 items-center gap-2 border-b border-line px-3">
        <Search size={13} className="shrink-0 text-fg-3" />
        <input autoFocus aria-label="Search tasks" placeholder="Search tasks by key or title…" value={query}
          className="min-w-0 flex-1 bg-transparent text-sm text-fg outline-none placeholder:text-fg-3"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter" && items[0]) { event.preventDefault(); pick(items[0]); } }} />
      </label>
      <ul role="listbox" aria-label="Tasks" className="max-h-[300px] overflow-y-auto py-1">
        {items.length === 0 && <li className="px-3 py-3 text-xs text-fg-3">{query ? "No matching tasks" : "No open tasks"}</li>}
        {items.map((task) => <li key={task.id} role="option" aria-selected={false}>
          <button type="button" data-task-link-option={task.key} disabled={action.busy} onClick={() => pick(task)}
            className="flex h-8 w-full items-center gap-2 px-3 text-left text-sm hover:bg-hover disabled:opacity-60">
            <StatusIcon status={task.status} size={12} />
            <span className="shrink-0 font-mono text-xs text-fg-3">{task.key}</span>
            <span className="truncate">{task.title}</span>
          </button>
        </li>)}
      </ul>
    </div>}
  </div>;
}
