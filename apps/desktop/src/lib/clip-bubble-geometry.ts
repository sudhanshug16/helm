/**
 * Webcam bubble geometry shared by the recorder's canvas composite (`clip-recorder.ts`) and the
 * floating on-screen bubble window (`electron/clip-camera-bubble.ts`), so both land on exactly
 * the same circle. Pure (no DOM / Electron) so it runs in either process and in tests.
 */
export type CameraBubbleCorner = "bottom-left" | "bottom-right" | "top-left" | "top-right";

/** Bubble radius as a fraction of the frame's shorter side. */
export const BUBBLE_RADIUS_RATIO = 0.11;
/** Gap between the bubble and the frame edges, as a fraction of the radius. */
export const BUBBLE_PAD_RATIO = 0.35;
/**
 * The floating window is drawn slightly inside the composited circle. Where the OS can't exclude
 * the window from screen capture (Linux, or macOS ScreenCaptureKit ignoring content protection),
 * the composite then fully paints over the captured window → still exactly one bubble on video.
 */
export const FLOATING_BUBBLE_INSET = 0.94;

export interface BubbleCircle {
  cx: number;
  cy: number;
  radius: number;
}

export function bubbleCircle(width: number, height: number, corner: CameraBubbleCorner): BubbleCircle {
  const radius = Math.round(Math.min(width, height) * BUBBLE_RADIUS_RATIO);
  const pad = Math.round(radius * BUBBLE_PAD_RATIO);
  const cx = corner.endsWith("right") ? width - pad - radius : pad + radius;
  const cy = corner.startsWith("top") ? pad + radius : height - pad - radius;
  return { cx, cy, radius };
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Window bounds (DIP) for the floating bubble on a display area, concentric with the composite circle. */
export function floatingBubbleBounds(area: Rect, corner: CameraBubbleCorner): Rect {
  const { cx, cy, radius } = bubbleCircle(area.width, area.height, corner);
  // Never larger than the composite circle (no clamp-up), or the composite could no longer cover it.
  const size = Math.max(2, Math.floor(radius * 2 * FLOATING_BUBBLE_INSET));
  return {
    x: Math.round(area.x + cx - size / 2),
    y: Math.round(area.y + cy - size / 2),
    width: size,
    height: size,
  };
}
