/**
 * Shared pointer-event long-press & drag-to-reorder helpers used by both the horizontal
 * Top Places Bar (`TopPlacesBar`) and the vertical unified Tabs & Chats sidebar (`WorkSidebar`).
 *
 * Uses pure pointer events rather than HTML5 Drag & Drop so reordering works reliably inside
 * frameless macOS Electron titlebars (`-webkit-app-region`) and supports tactile long-press
 * pickup (`220ms` hold) as well as immediate drag-past-threshold (`6px`).
 */

export const LONG_PRESS_MS = 220;
export const DRAG_THRESHOLD_PX = 6;

export interface HorizontalSlotRect {
  slot: number;
  left: number;
  right: number;
}

export interface VerticalRowRect {
  key: string;
  top: number;
  bottom: number;
  /** Whether dropping onto the middle 50% of this row pairs the dragged item into a Split Tab. */
  splittable?: boolean;
}

export type VerticalDropTarget =
  | { kind: "insert"; index: number }
  | { kind: "split"; targetKey: string; index: number };

/** Find which horizontal slot (`0..N`) a pointer X coordinate targets (contains or nearest center). */
export function findHorizontalSlot(clientX: number, rects: readonly HorizontalSlotRect[]): number | undefined {
  if (!rects.length) return undefined;
  let bestSlot = rects[0]!.slot;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const rect of rects) {
    if (clientX >= rect.left && clientX <= rect.right) return rect.slot;
    const center = (rect.left + rect.right) / 2;
    const dist = Math.abs(clientX - center);
    if (dist < bestDist) {
      bestDist = dist;
      bestSlot = rect.slot;
    }
  }
  return bestSlot;
}

/**
 * Find the horizontal insertion boundary index (`0..rects.length`) for a pointer X coordinate.
 * `0` = before first tile, `rects.length` = after last tile (Chrome / Arc tab-bar drag behavior).
 */
export function findHorizontalInsertIndex(clientX: number, rects: readonly HorizontalSlotRect[]): number {
  for (let i = 0; i < rects.length; i++) {
    const rect = rects[i]!;
    const mid = rect.left + (rect.right - rect.left) / 2;
    if (clientX < mid) return i;
  }
  return rects.length;
}

/**
 * Find the vertical insertion boundary index (`0..rects.length`) for a pointer Y coordinate.
 * `0` = before first row, `rects.length` = after last row.
 */
export function findVerticalInsertIndex(clientY: number, rects: readonly VerticalRowRect[]): number {
  for (let i = 0; i < rects.length; i++) {
    const rect = rects[i]!;
    const mid = rect.top + (rect.bottom - rect.top) / 2;
    if (clientY < mid) return i;
  }
  return rects.length;
}

/**
 * Determine whether a vertical sidebar drag is inserting between rows (top/bottom 25% of a row)
 * or dropping onto the middle 50% of another single row to pair them into a Split Tab.
 */
export function findVerticalDropTarget(
  clientY: number,
  rects: readonly VerticalRowRect[],
  opts: { fromKey?: string; allowSplit?: boolean } = {},
): VerticalDropTarget {
  for (let i = 0; i < rects.length; i++) {
    const rect = rects[i]!;
    const height = Math.max(1, rect.bottom - rect.top);
    if (opts.allowSplit && rect.splittable && rect.key !== opts.fromKey) {
      const topEdge = rect.top + height * 0.25;
      const bottomEdge = rect.bottom - height * 0.25;
      if (clientY < topEdge) return { kind: "insert", index: i };
      if (clientY <= bottomEdge) return { kind: "split", targetKey: rect.key, index: i };
      if (clientY <= rect.bottom) return { kind: "insert", index: i + 1 };
      continue;
    }
    const mid = rect.top + height / 2;
    if (clientY < mid) return { kind: "insert", index: i };
  }
  return { kind: "insert", index: rects.length };
}
