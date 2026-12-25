import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from "react";
import { cx } from "./ui";

const STORAGE_PREFIX = "helm.pane.";
const KEYBOARD_STEP = 16;
const KEYBOARD_SHIFT_STEP = 48;

export interface UseResizablePaneOptions {
  defaultSize: number;
  min: number;
  max: number;
}

/** Clamp a pane size in pixels to `[min, max]` and round to an integer. */
export function clampPaneSize(value: number, min: number, max: number): number {
  const low = Math.min(min, max);
  const high = Math.max(min, max);
  if (!Number.isFinite(value)) return Math.round(low);
  return Math.round(Math.min(high, Math.max(low, value)));
}

function readStoredSize(storageKey: string, { defaultSize, min, max }: UseResizablePaneOptions): number {
  const fallback = clampPaneSize(defaultSize, min, max);
  try {
    if (typeof localStorage === "undefined") return fallback;
    const raw = localStorage.getItem(STORAGE_PREFIX + storageKey);
    if (raw === null || raw.trim() === "") return fallback;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return fallback;
    return clampPaneSize(parsed, min, max);
  } catch {
    return fallback;
  }
}

function writeStoredSize(storageKey: string, value: number): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(STORAGE_PREFIX + storageKey, String(value));
    }
  } catch {
    /* ignore storage errors (SSR, disabled storage, quota) */
  }
}

function clearStoredSize(storageKey: string): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(STORAGE_PREFIX + storageKey);
    }
  } catch {
    /* ignore storage errors */
  }
}

/**
 * Persistent resizable pane size backed by `localStorage` under `helm.pane.<storageKey>`.
 * Values are clamped to `[min, max]` and rounded to integers; `reset()` restores `defaultSize`
 * and clears the stored override.
 */
export function useResizablePane(
  storageKey: string,
  options: UseResizablePaneOptions,
): {
  size: number;
  setSize: (next: number) => void;
  reset: () => void;
  dragging: boolean;
  setDragging: (active: boolean) => void;
} {
  const { defaultSize, min, max } = options;
  const [rawSize, setRawSize] = useState<number>(() => readStoredSize(storageKey, { defaultSize, min, max }));
  const [dragging, setDragging] = useState(false);
  const prevKeyRef = useRef(storageKey);

  useEffect(() => {
    if (prevKeyRef.current !== storageKey) {
      prevKeyRef.current = storageKey;
      setRawSize(readStoredSize(storageKey, { defaultSize, min, max }));
    }
  }, [storageKey, defaultSize, min, max]);

  const size = clampPaneSize(rawSize, min, max);

  const setSize = useCallback(
    (next: number) => {
      const clamped = clampPaneSize(next, min, max);
      setRawSize(clamped);
      writeStoredSize(storageKey, clamped);
    },
    [storageKey, min, max],
  );

  const reset = useCallback(() => {
    const fallback = clampPaneSize(defaultSize, min, max);
    setRawSize(fallback);
    clearStoredSize(storageKey);
  }, [storageKey, defaultSize, min, max]);

  return { size, setSize, reset, dragging, setDragging };
}

export interface ResizeHandleProps {
  orientation: "vertical" | "horizontal";
  /** "end" = dragging right/down grows the pane (left sidebar, top panel); "start" = dragging left/up grows the pane (right rail). */
  edge: "start" | "end";
  size: number;
  min: number;
  max: number;
  defaultSize: number;
  onResize: (next: number) => void;
  onReset?: () => void;
  onDraggingChange?: (dragging: boolean) => void;
  label: string;
  className?: string;
}

/**
 * Accessible, zero-layout-footprint draggable separator with a 9px invisible hit target,
 * a subtle 2px highlight bar on hover/focus/drag, full-screen pointer shield while dragging
 * (so iframes, webviews, and text selection never interrupt), double-click reset, and keyboard nudging.
 */
export function ResizeHandle(props: ResizeHandleProps): ReactElement {
  const {
    orientation,
    edge,
    size,
    min,
    max,
    defaultSize,
    onResize,
    onReset,
    onDraggingChange,
    label,
    className,
  } = props;

  const [dragging, setDragging] = useState(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const propsRef = useRef({ orientation, edge, min, max, defaultSize, onResize, onReset, onDraggingChange });
  propsRef.current = { orientation, edge, min, max, defaultSize, onResize, onReset, onDraggingChange };

  const stopDrag = useCallback(() => {
    const cleanup = dragCleanupRef.current;
    if (!cleanup) return;
    dragCleanupRef.current = null;
    cleanup();
  }, []);

  useEffect(() => () => stopDrag(), [stopDrag]);

  const startDrag = (
    clientX: number,
    clientY: number,
    mode: "pointer" | "mouse",
    target: HTMLElement,
    pointerId?: number,
  ) => {
    if (dragCleanupRef.current) return;

    const isVertical = propsRef.current.orientation === "vertical";
    const startCoord = isVertical ? clientX : clientY;
    const startSize = size;
    let lastEmitted = startSize;

    const body = typeof document !== "undefined" ? document.body : null;
    const prevUserSelect = body ? body.style.userSelect : "";
    if (body) body.style.userSelect = "none";

    if (mode === "pointer" && pointerId !== undefined) {
      try {
        target.setPointerCapture?.(pointerId);
      } catch {
        /* ignore synthetic / happy-dom pointer capture errors */
      }
    }

    setDragging(true);
    propsRef.current.onDraggingChange?.(true);

    const handleMove = (event: PointerEvent | MouseEvent) => {
      const current = propsRef.current;
      const coord = current.orientation === "vertical" ? event.clientX : event.clientY;
      const delta = coord - startCoord;
      const signedDelta = current.edge === "end" ? delta : -delta;
      const next = clampPaneSize(startSize + signedDelta, current.min, current.max);
      if (next !== lastEmitted) {
        lastEmitted = next;
        current.onResize(next);
      }
    };

    const handleEnd = () => {
      stopDrag();
    };

    const win = typeof window !== "undefined" ? window : undefined;
    if (win) {
      if (mode === "pointer") {
        win.addEventListener("pointermove", handleMove);
        win.addEventListener("pointerup", handleEnd);
        win.addEventListener("pointercancel", handleEnd);
        // Mouse fallback in case a synthetic test dispatches mousemove/mouseup after pointerdown.
        win.addEventListener("mousemove", handleMove);
        win.addEventListener("mouseup", handleEnd);
      } else {
        win.addEventListener("mousemove", handleMove);
        win.addEventListener("mouseup", handleEnd);
      }
      win.addEventListener("blur", handleEnd);
    }

    dragCleanupRef.current = () => {
      if (win) {
        win.removeEventListener("pointermove", handleMove);
        win.removeEventListener("pointerup", handleEnd);
        win.removeEventListener("pointercancel", handleEnd);
        win.removeEventListener("mousemove", handleMove);
        win.removeEventListener("mouseup", handleEnd);
        win.removeEventListener("blur", handleEnd);
      }
      if (body) body.style.userSelect = prevUserSelect;
      if (mode === "pointer" && pointerId !== undefined) {
        try {
          if (target.hasPointerCapture?.(pointerId)) {
            target.releasePointerCapture?.(pointerId);
          }
        } catch {
          /* ignore */
        }
      }
      setDragging(false);
      propsRef.current.onDraggingChange?.(false);
    };
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    startDrag(event.clientX, event.clientY, "pointer", event.currentTarget, event.pointerId);
  };

  const handleMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || dragCleanupRef.current) return;
    event.preventDefault();
    startDrag(event.clientX, event.clientY, "mouse", event.currentTarget);
  };

  const triggerReset = () => {
    if (onReset) onReset();
    else onResize(clampPaneSize(defaultSize, min, max));
  };

  const handleDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    triggerReset();
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? KEYBOARD_SHIFT_STEP : KEYBOARD_STEP;
    const sign = edge === "end" ? 1 : -1;

    if (event.key === "Home") {
      event.preventDefault();
      triggerReset();
      return;
    }

    if (orientation === "vertical") {
      if (event.key === "ArrowRight") {
        event.preventDefault();
        onResize(clampPaneSize(size + sign * step, min, max));
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        onResize(clampPaneSize(size - sign * step, min, max));
      }
      return;
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      onResize(clampPaneSize(size + sign * step, min, max));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      onResize(clampPaneSize(size - sign * step, min, max));
    }
  };

  const vertical = orientation === "vertical";
  const positioned = Boolean(className && /\b(?:absolute|fixed)\b/.test(className));

  return (
    <>
      <div
        role="separator"
        data-resize-handle={orientation}
        data-dragging={dragging ? "true" : undefined}
        aria-orientation={orientation}
        aria-label={label}
        aria-valuenow={Math.round(size)}
        aria-valuemin={min}
        aria-valuemax={max}
        tabIndex={0}
        title={`${label} · Double-click to reset`}
        onPointerDown={handlePointerDown}
        onMouseDown={handleMouseDown}
        onDoubleClick={handleDoubleClick}
        onKeyDown={handleKeyDown}
        onDragStart={(event) => event.preventDefault()}
        className={cx(
          "group/resize no-drag z-20 shrink-0 touch-none select-none outline-none focus-visible:outline-none",
          vertical ? "w-[9px] cursor-col-resize" : "h-[9px] cursor-row-resize",
          !positioned && "relative",
          !positioned && vertical && (edge === "end" ? "self-stretch -ml-[5px] -mr-[4px]" : "self-stretch -ml-[4px] -mr-[5px]"),
          !positioned && !vertical && (edge === "end" ? "w-full -mt-[5px] -mb-[4px]" : "w-full -mt-[4px] -mb-[5px]"),
          className,
        )}
      >
        <span
          aria-hidden="true"
          className={cx(
            "pointer-events-none absolute rounded-full transition-colors duration-150",
            vertical ? "inset-y-0 left-1/2 w-[2px] -translate-x-1/2" : "inset-x-0 top-1/2 h-[2px] -translate-y-1/2",
            dragging
              ? "bg-info/60"
              : "bg-transparent group-hover/resize:bg-info/60 group-focus-visible/resize:bg-info/60",
          )}
        />
      </div>
      {dragging && (
        <div
          aria-hidden="true"
          data-resize-shield
          className={cx("fixed inset-0 z-50", vertical ? "cursor-col-resize" : "cursor-row-resize")}
        />
      )}
    </>
  );
}
