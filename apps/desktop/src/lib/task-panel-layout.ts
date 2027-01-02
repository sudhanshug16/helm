/**
 * Adaptive placement for Chat's linked task panel (`top` vs `right` sidebar).
 *
 * - On shorter wide screens like a default MacBook Air (1470×923 → canvas ~1250×879) or MacBook Pro 14"
 *   (1512×945 → ~1292×901), stacking the task panel on top eats ~half the vertical screen while leaving
 *   ample horizontal margin beside the 740px chat column. Auto-layout docks it as a right sidebar.
 * - On taller / higher-definition screens — including MacBook Air "More Space" (1710×1112 → canvas ~975–1035px),
 *   MacBook Air 15", and external high-def displays (2000×1102+) — vertical space is abundant, so auto-layout
 *   docks it cleanly on top.
 * - On narrow windows (< 900px canvas width), side-by-side would crush the chat, so auto-layout stays on top.
 * - Users can toggle between `top` and `right` at any time; toggling back to what auto-layout already picks
 *   at the current viewport restores `"auto"` so switching between screens continues adapting automatically.
 */

export type TaskPanelDockPreference = "auto" | "top" | "right";
export type TaskPanelPlacement = "top" | "right";

export const TASK_PANEL_DOCK_KEY = "helm.chat.taskPanelDock";

/** Canvas height (below the 44px chat header) from which auto-layout stacks the task panel on top. */
export const TASK_PANEL_TOP_MIN_HEIGHT = 940;

/** Minimum canvas width for auto-layout to dock the task panel as a right sidebar. */
export const TASK_PANEL_SIDEBAR_MIN_WIDTH = 900;

/** Minimum canvas width to honor an explicit user `"right"` dock override without crushing chat. */
export const TASK_PANEL_MANUAL_SIDEBAR_MIN_WIDTH = 640;

/**
 * Chat pane height from which a top-docked linked task starts expanded: room for the height-capped
 * top panel (~200–280px) plus ≥480px of transcript and composer below it. Right-docked task panels
 * take zero vertical height from the chat, so they auto-expand down to compact heights (≥400px).
 */
export const TASK_HEADER_AUTO_EXPAND_HEIGHT = 760;
export const TASK_SIDEBAR_AUTO_EXPAND_HEIGHT = 400;

export function readTaskPanelDock(): TaskPanelDockPreference {
  try {
    if (typeof localStorage === "undefined") return "auto";
    const value = localStorage.getItem(TASK_PANEL_DOCK_KEY);
    return value === "top" || value === "right" ? value : "auto";
  } catch {
    return "auto";
  }
}

export function saveTaskPanelDock(value: TaskPanelDockPreference): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (value === "auto") localStorage.removeItem(TASK_PANEL_DOCK_KEY);
    else localStorage.setItem(TASK_PANEL_DOCK_KEY, value);
  } catch {
    /* storage may be disabled */
  }
}

/** Where the linked task panel belongs automatically for a `ChatCanvas` of `width × height`. */
export function autoTaskPanelPlacement(width: number, height: number): TaskPanelPlacement {
  if (height >= TASK_PANEL_TOP_MIN_HEIGHT) return "top";
  if (width >= TASK_PANEL_SIDEBAR_MIN_WIDTH) return "right";
  return "top";
}

/** Whether the user can manually dock the task panel to the right sidebar at this canvas width. */
export function canDockTaskPanelRight(width: number): boolean {
  return width >= TASK_PANEL_MANUAL_SIDEBAR_MIN_WIDTH;
}

/** Effective placement combining the user's dock preference with available canvas dimensions. */
export function resolveTaskPanelPlacement(
  preference: TaskPanelDockPreference,
  width: number,
  height: number,
): TaskPanelPlacement {
  if (preference === "top") return "top";
  if (preference === "right") {
    return canDockTaskPanelRight(width) ? "right" : "top";
  }
  return autoTaskPanelPlacement(width, height);
}

/**
 * Toggle between `top` and `right`. If the toggled target matches what auto-layout already chooses
 * for the current canvas size, return `"auto"` so moving to another display resumes adapting.
 */
export function toggleTaskPanelDock(
  preference: TaskPanelDockPreference,
  width: number,
  height: number,
): TaskPanelDockPreference {
  const current = resolveTaskPanelPlacement(preference, width, height);
  const target: TaskPanelPlacement = current === "right" ? "top" : "right";
  if (target === "right" && !canDockTaskPanelRight(width)) return preference;
  return target === autoTaskPanelPlacement(width, height) ? "auto" : target;
}

/** Minimum canvas width to auto-expand a top-docked task panel without squeezing narrow layouts or open Session rails. */
export const TASK_HEADER_AUTO_EXPAND_MIN_WIDTH = 960;

export function shouldAutoExpandTaskHeader(
  containerHeight: number,
  placement: TaskPanelPlacement = "top",
  containerWidth = 1280,
): boolean {
  if (placement === "right") return containerHeight >= TASK_SIDEBAR_AUTO_EXPAND_HEIGHT;
  return containerHeight >= TASK_HEADER_AUTO_EXPAND_HEIGHT && containerWidth >= TASK_HEADER_AUTO_EXPAND_MIN_WIDTH;
}

/**
 * Whether the open chat's linked task panel shows: the owner's explicit toggle for this chat wins,
 * otherwise it follows {@link shouldAutoExpandTaskHeader}.
 */
export function taskHeaderExpanded(
  override: boolean | null,
  containerHeight: number,
  placement: TaskPanelPlacement = "top",
  containerWidth = 1280,
): boolean {
  return override ?? shouldAutoExpandTaskHeader(containerHeight, placement, containerWidth);
}
