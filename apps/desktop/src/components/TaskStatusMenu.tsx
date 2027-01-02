import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Check } from "lucide-react";
import { canTransitionTask, TaskStatus, type Task } from "@helm/protocol";
import { taskStatuses } from "../lib/presentation";
import { applyEvent, useHelmStore } from "../store/useHelmStore";
import { StatusIcon } from "./TaskGlyphs";
import { cx, useAction } from "./ui";

export interface StatusMenuAnchor {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface TaskStatusMenuProps {
  task: Pick<Task, "id" | "status"> & { key?: string };
  size?: number;
  className?: string;
  disabled?: boolean;
  onChanged?: (task: Task) => void;
}

const VIEWPORT_MARGIN = 8;
const MENU_GAP = 4;
const FALLBACK_MENU_WIDTH = 184;
const FALLBACK_ROW_HEIGHT = 28;

/** Allowed status choices for a task: its current status plus every valid transition. */
export function validTaskStatusOptions(current: TaskStatus): TaskStatus[] {
  return TaskStatus.options.filter((status) => status === current || canTransitionTask(current, status));
}

/**
 * Compute fixed viewport coordinates for the status dropdown, flipping above the trigger near
 * the bottom edge and clamping horizontally inside the viewport.
 */
export function computeStatusMenuPosition(
  anchor: StatusMenuAnchor,
  menuSize: { width: number; height: number },
  viewport: { width: number; height: number },
): { top: number; left: number; flipped: boolean } {
  const below = anchor.bottom + MENU_GAP;
  const fitsBelow = below + menuSize.height <= viewport.height - VIEWPORT_MARGIN;
  const top = fitsBelow
    ? below
    : Math.max(VIEWPORT_MARGIN, anchor.top - menuSize.height - MENU_GAP);
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewport.width - menuSize.width - VIEWPORT_MARGIN);
  const left = Math.min(Math.max(VIEWPORT_MARGIN, anchor.left), maxLeft);
  return { top, left, flipped: !fitsBelow };
}

/**
 * Clickable task status icon button with a portal-mounted status transition dropdown.
 * Stops click/mousedown propagation so it can sit inside cards, rows, and headers without
 * triggering parent navigation.
 */
export function TaskStatusMenu({ task, size = 13, className, disabled = false, onChanged }: TaskStatusMenuProps) {
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<StatusMenuAnchor | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const [activeIndex, setActiveIndex] = useState(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const action = useAction();

  const options = useMemo(() => validTaskStatusOptions(task.status), [task.status]);
  const currentIndex = Math.max(0, options.indexOf(task.status));

  const close = useCallback((opts?: { restoreFocus?: boolean }) => {
    setOpen(false);
    if (opts?.restoreFocus) {
      queueMicrotask(() => triggerRef.current?.focus({ preventScroll: true }));
    }
  }, []);

  const openMenu = useCallback((focusIndex?: number) => {
    const rect = triggerRef.current?.getBoundingClientRect();
    const nextAnchor: StatusMenuAnchor = rect
      ? { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right }
      : { top: 0, bottom: 0, left: 0, right: 0 };
    const viewport = {
      width: typeof window !== "undefined" ? window.innerWidth || 1024 : 1024,
      height: typeof window !== "undefined" ? window.innerHeight || 768 : 768,
    };
    const estHeight = options.length * FALLBACK_ROW_HEIGHT + 8;
    const initial = computeStatusMenuPosition(nextAnchor, { width: FALLBACK_MENU_WIDTH, height: estHeight }, viewport);
    setAnchor(nextAnchor);
    setPos({ top: initial.top, left: initial.left });
    setActiveIndex(focusIndex ?? currentIndex);
    setOpen(true);
  }, [currentIndex, options.length]);

  useLayoutEffect(() => {
    if (!open || !anchor) return;
    const node = menuRef.current;
    const rect = node?.getBoundingClientRect();
    const width = rect && rect.width > 0 ? rect.width : FALLBACK_MENU_WIDTH;
    const height = rect && rect.height > 0 ? rect.height : options.length * FALLBACK_ROW_HEIGHT + 8;
    const viewport = {
      width: typeof window !== "undefined" ? window.innerWidth || 1024 : 1024,
      height: typeof window !== "undefined" ? window.innerHeight || 768 : 768,
    };
    const next = computeStatusMenuPosition(anchor, { width, height }, viewport);
    setPos((prev) => (prev.top === next.top && prev.left === next.left ? prev : { top: next.top, left: next.left }));
  }, [open, anchor, options.length]);

  useEffect(() => {
    if (!open) return;
    itemRefs.current[activeIndex]?.focus({ preventScroll: true });
  }, [open, activeIndex]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && (menuRef.current?.contains(target) || triggerRef.current?.contains(target))) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close({ restoreFocus: true });
      }
    };
    const onMove = (event: Event) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      close();
    };
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("scroll", onMove, true);
    window.addEventListener("resize", onMove);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("scroll", onMove, true);
      window.removeEventListener("resize", onMove);
    };
  }, [open, close]);

  const selectStatus = useCallback(async (status: TaskStatus) => {
    close({ restoreFocus: true });
    if (status === task.status) return;
    await action.run(async () => {
      const { call, getCounts } = useHelmStore.getState();
      const result = await call("tasks.update", { id: task.id, patch: { status } });
      useHelmStore.setState((prev) => applyEvent(prev, {
        type: "task.updated",
        task: result.task,
        changed: ["status"],
      }));
      void getCounts().catch(() => {});
      onChanged?.(result.task);
    });
  }, [action, close, onChanged, task.id, task.status]);

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!options.length) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      setActiveIndex((idx) => (idx + 1) % options.length);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      setActiveIndex((idx) => (idx - 1 + options.length) % options.length);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      setActiveIndex(0);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      event.stopPropagation();
      setActiveIndex(options.length - 1);
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      const chosen = options[activeIndex];
      if (chosen) void selectStatus(chosen);
      return;
    }
    if (event.key === "Tab") {
      close();
    }
  };

  const label = `Change status for ${task.key ?? "task"} (${taskStatuses[task.status]})`;

  return <>
    <button
      ref={triggerRef}
      type="button"
      data-task-status-trigger={task.id}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-label={label}
      title={`Status: ${taskStatuses[task.status]} · Click to change`}
      disabled={disabled || action.busy}
      onPointerDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        event.preventDefault();
        if (open) close();
        else openMenu();
      }}
      onKeyDown={(event) => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.stopPropagation();
          event.preventDefault();
          openMenu(event.key === "ArrowUp" ? options.length - 1 : currentIndex);
        }
      }}
      className={cx(
        "inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-[background-color,box-shadow] duration-100 hover:bg-hover hover:ring-1 hover:ring-line-2 focus-visible:ring-1 focus-visible:ring-line-2 focus-visible:outline-none disabled:opacity-50",
        open && "bg-hover ring-1 ring-line-2",
        className,
      )}
    >
      <StatusIcon status={task.status} size={size} />
    </button>
    {open && typeof document !== "undefined" && createPortal(
      <div
        ref={menuRef}
        role="menu"
        aria-label={`Status for ${task.key ?? "task"}`}
        data-task-status-menu={task.id}
        style={{ top: pos.top, left: pos.left }}
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={onMenuKeyDown}
        className="fixed z-50 flex min-w-[176px] flex-col gap-0.5 rounded-xl border border-line-2 bg-raised p-1 text-xs shadow-pop animate-pop-in"
      >
        {options.map((status, index) => {
          const selected = status === task.status;
          const active = index === activeIndex;
          return <button
            key={status}
            ref={(node) => { itemRefs.current[index] = node; }}
            type="button"
            role="menuitemradio"
            aria-checked={selected}
            data-task-status-option={status}
            tabIndex={active ? 0 : -1}
            onMouseEnter={() => setActiveIndex(index)}
            onClick={(event) => {
              event.stopPropagation();
              void selectStatus(status);
            }}
            className={cx(
              "flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-xs transition-colors outline-none",
              active ? "bg-hover text-fg" : "text-fg-2 hover:bg-hover hover:text-fg",
              selected && "font-medium text-fg",
            )}
          >
            <StatusIcon status={status} size={13} />
            <span className="min-w-0 flex-1 truncate">{taskStatuses[status]}</span>
            {selected && <Check size={12} aria-hidden className="shrink-0 text-fg-2" />}
          </button>;
        })}
      </div>,
      document.body,
    )}
  </>;
}
