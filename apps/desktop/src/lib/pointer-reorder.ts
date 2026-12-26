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
}

/** Find which horizontal slot (`0..8`) a pointer X coordinate targets (contains or nearest center). */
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
