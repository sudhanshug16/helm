/**
 * Point & Ask geometry: drag detection, rect normalisation and clamped placement of the floating
 * composer / mini-chat so it never renders off-screen near display edges. Pure (unit-tested).
 */
import type { PointRect } from "./point-context";

export interface PointXY { x: number; y: number }
export interface PointSize { width: number; height: number }

/**
 * Popover window sizing. The window is transparent around the card (room for its soft shadow), so
 * every window size = card size + 2 × {@link POINT_POPOVER_PAD}. The page reads the same pad.
 */
export const POINT_POPOVER_PAD = 18;
/** Visible gap between the pointed-at element and the card (the window overlaps by the pad). */
export const POINT_POPOVER_GAP = 8 - POINT_POPOVER_PAD;
/** Composer pill card (context strip + one-line input + footer); grows with the input up to the max. */
export const POINT_COMPOSE_CARD: PointSize = { width: 460, height: 119 };
export const POINT_COMPOSE_CARD_MAX_HEIGHT = 360;
/** Expanded mini-chat card. */
export const POINT_CHAT_CARD: PointSize = { width: 460, height: 420 };

/** Card size → popover window size (adds the transparent shadow pad on every side). */
export function popoverWindowSize(card: PointSize, pad = POINT_POPOVER_PAD): PointSize {
  return { width: Math.round(card.width + pad * 2), height: Math.round(card.height + pad * 2) };
}

/** Composer card height the page asked for (`fit`), clamped to the composer's min / max. */
export function composeCardHeight(requested: unknown): number {
  const value = typeof requested === "number" && Number.isFinite(requested) ? Math.round(requested) : POINT_COMPOSE_CARD.height;
  return Math.min(POINT_COMPOSE_CARD_MAX_HEIGHT, Math.max(POINT_COMPOSE_CARD.height, value));
}

/** A press that moved more than this many px is a drag-to-select, not a click. */
export const DRAG_THRESHOLD_PX = 8;

export function isDrag(start: PointXY, end: PointXY, threshold = DRAG_THRESHOLD_PX): boolean {
  return Math.hypot(end.x - start.x, end.y - start.y) > threshold;
}

/** Rect spanning two corners, whatever direction the drag went. */
export function rectFromPoints(a: PointXY, b: PointXY): PointRect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) };
}

/** Intersection of two rects (zero-size when they do not overlap). */
export function intersectRect(a: PointRect, b: PointRect): PointRect {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) };
}

export function rectContains(rect: PointRect, point: PointXY): boolean {
  return point.x >= rect.x && point.y >= rect.y && point.x < rect.x + rect.width && point.y < rect.y + rect.height;
}

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max));

/** Keep `rect` inside `area` (shrinking it when it is larger than `area`), with an optional margin. */
export function clampRect(rect: PointRect, area: PointRect, margin = 0): PointRect {
  const width = Math.min(rect.width, Math.max(1, area.width - margin * 2));
  const height = Math.min(rect.height, Math.max(1, area.height - margin * 2));
  return {
    x: Math.round(clamp(rect.x, area.x + margin, area.x + area.width - margin - width)),
    y: Math.round(clamp(rect.y, area.y + margin, area.y + area.height - margin - height)),
    width: Math.round(width),
    height: Math.round(height),
  };
}

export type PopoverPlacement = "below" | "above" | "inside";

/**
 * Where the floating composer / mini-chat goes: below the anchor (left-aligned with it) when it
 * fits, else above, else overlapping the anchor's bottom edge — always clamped inside `workArea`.
 */
export function placePopover(
  anchor: PointRect,
  size: PointSize,
  workArea: PointRect,
  options: { gap?: number; margin?: number } = {},
): PointRect & { placement: PopoverPlacement } {
  const gap = options.gap ?? 10;
  const margin = options.margin ?? 8;
  const top = workArea.y + margin;
  const bottom = workArea.y + workArea.height - margin;
  const belowY = anchor.y + anchor.height + gap;
  const aboveY = anchor.y - gap - size.height;
  let placement: PopoverPlacement;
  let y: number;
  if (belowY + size.height <= bottom) {
    placement = "below";
    y = belowY;
  } else if (aboveY >= top) {
    placement = "above";
    y = aboveY;
  } else {
    placement = "inside";
    y = Math.min(anchor.y + anchor.height, bottom) - size.height;
  }
  const rect = clampRect({ x: anchor.x, y, width: size.width, height: size.height }, workArea, margin);
  return { ...rect, placement };
}

/**
 * Resize a placed popover (e.g. composer → mini-chat), clamped inside `workArea`. It grows downward
 * from its top edge, or upward from its bottom edge when it sits above its anchor (`keepBottom`).
 */
export function resizePopover(
  current: PointRect,
  size: PointSize,
  workArea: PointRect,
  options: { keepBottom?: boolean; margin?: number } = {},
): PointRect {
  const y = options.keepBottom ? current.y + current.height - size.height : current.y;
  return clampRect({ x: current.x, y, width: size.width, height: size.height }, workArea, options.margin ?? 8);
}

/** Global rect → rect relative to a display / window origin. */
export function toLocalRect(rect: PointRect, origin: PointXY): PointRect {
  return { x: rect.x - origin.x, y: rect.y - origin.y, width: rect.width, height: rect.height };
}
