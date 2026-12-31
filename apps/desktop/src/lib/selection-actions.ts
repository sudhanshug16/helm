/**
 * Cursor-anchored selection toolbar positioning and gesture observation.
 * Ported from T3 Code's `selectionActions.ts`:
 * - Places `Cite` directly under mouse drag release (`RELEASE_INSET`), dropping cleanly below near right/bottom edges
 * - Places above/below at message left edge for double/triple-click, keyboard selection, touch, or scroll restore
 * - Hides during scroll and restores smoothly after scroll settles (`SELECTION_SCROLL_SETTLE_MS`)
 */

export const SELECTION_MULTI_CLICK_INTERVAL_MS = 500;
const SELECTION_SCROLL_SETTLE_MS = 150;
/** The window lost the focus for good, and not only for a moment. */
const SELECTION_BLUR_MS = 200;
const SELECTION_TOOLBAR_GAP = 6;
const SELECTION_TOOLBAR_MARGIN = 8;
/** Where the cursor lands inside the toolbar: on its first action (`Cite`), past border and padding. */
const RELEASE_INSET = { x: 16, y: 14 };

export type SelectionPoint = { x: number; y: number };
export type SelectionRect = { left: number; top: number; right: number; bottom: number };

type SelectionToolbarSpace = {
  bounds: SelectionRect;
  viewport: { width: number; height: number };
};

/** The widest a selection toolbar can be inside the visible part of `bounds`. */
export function resolveSelectionToolbarMaxWidth({ bounds, viewport }: SelectionToolbarSpace) {
  const width = Math.min(bounds.right, viewport.width) - Math.max(bounds.left, 0);
  return Math.max(0, width - 2 * SELECTION_TOOLBAR_MARGIN);
}

/**
 * Places a selection toolbar with its first action under `release`, where a mouse drag let go.
 * Near the right edge it drops just below `release` instead, so a later action is never under the
 * cursor. Without `release` (keyboard, touch, multi-click, scroll restore) it sits above the
 * selection at `anchorLeft`, or below it. It stays inside `bounds` and the window.
 */
export function resolveSelectionToolbarPosition(
  options: SelectionToolbarSpace & {
    selection: { top: number; bottom: number };
    anchorLeft: number;
    release?: SelectionPoint | null;
    size: { width: number; height: number };
  },
) {
  const { bounds, selection, anchorLeft, release, size, viewport } = options;
  const minLeft = Math.max(bounds.left, 0) + SELECTION_TOOLBAR_MARGIN;
  const maxLeft = Math.max(minLeft, Math.min(bounds.right, viewport.width) - SELECTION_TOOLBAR_MARGIN - size.width);
  const minTop = Math.max(bounds.top, 0) + SELECTION_TOOLBAR_MARGIN;
  const maxTop = Math.max(minTop, Math.min(bounds.bottom, viewport.height) - SELECTION_TOOLBAR_MARGIN - size.height);
  const x = Math.max(
    minLeft,
    Math.min(release ? release.x - RELEASE_INSET.x : anchorLeft, maxLeft),
  );
  if (release) {
    const onCursor = release.y - RELEASE_INSET.y;
    if (release.x - RELEASE_INSET.x <= maxLeft && onCursor >= minTop && onCursor <= maxTop) {
      return { x, y: onCursor };
    }
    const below = release.y + SELECTION_TOOLBAR_GAP;
    const above = release.y - SELECTION_TOOLBAR_GAP - size.height;
    return { x, y: Math.max(minTop, Math.min(below <= maxTop ? below : above, maxTop)) };
  }
  const above = Math.max(selection.top, bounds.top) - SELECTION_TOOLBAR_GAP - size.height;
  const below = Math.min(selection.bottom, bounds.bottom) + SELECTION_TOOLBAR_GAP;
  return {
    x,
    y: above >= minTop ? above : below <= maxTop ? below : minTop,
  };
}

/** The boxes that clip `element`'s content, from itself up to but excluding `until`. */
export function selectionClipRects(element: Element | null, until: Element | null = null) {
  const clips: SelectionRect[] = [];
  for (let current = element; current && current !== until; current = current.parentElement) {
    const style = getComputedStyle(current);
    const clipX = style.overflowX !== "visible";
    const clipY = style.overflowY !== "visible";
    if (!clipX && !clipY) continue;
    const bounds = current.getBoundingClientRect();
    const left = bounds.left + current.clientLeft;
    const top = bounds.top + current.clientTop;
    clips.push({
      left: clipX ? left : -Infinity,
      right: clipX ? left + current.clientWidth : Infinity,
      top: clipY ? top : -Infinity,
      bottom: clipY ? top + current.clientHeight : Infinity,
    });
  }
  return clips;
}

export function intersectSelectionRects(rect: SelectionRect, clips: readonly SelectionRect[]) {
  let { left, top, right, bottom } = rect;
  for (const clip of clips) {
    left = Math.max(left, clip.left);
    top = Math.max(top, clip.top);
    right = Math.min(right, clip.right);
    bottom = Math.min(bottom, clip.bottom);
  }
  return { left, top, right, bottom };
}

export function isSelectionRectVisible(rect: SelectionRect, clips: readonly SelectionRect[]) {
  const { left, top, right, bottom } = intersectSelectionRects(rect, clips);
  return right > left && bottom > top;
}

/**
 * Interactive popovers pass `getActionElement` to keep editing their fields from replacing the
 * captured source selection.
 */
export function observeSelectionActions({
  element,
  getActionElement,
  restoreAfterScroll = false,
  immediateMultiClick = false,
  onSelection,
  onDismiss,
}: {
  element: HTMLElement;
  getActionElement?: () => HTMLElement | null;
  restoreAfterScroll?: boolean;
  /** Show double- and triple-click selections at once instead of waiting out the multi-click interval. */
  immediateMultiClick?: boolean;
  /** `release` is where a single-click mouse or pen drag let go; null for every other selection. */
  onSelection: (release: SelectionPoint | null) => void;
  onDismiss: (reason: "interaction" | "cancel") => void;
}) {
  const doc = element.ownerDocument;
  const view = doc.defaultView ?? window;
  let pointerDown = false;
  let gestureActive = false;
  let dismissed = false;
  let restorable = false;
  let restoreOnFocus = false;
  let release: SelectionPoint | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let frame: number | null = null;
  let touch = false;
  let away: ReturnType<typeof setTimeout> | null = null;
  let returning = false;

  const isActionTarget = (target: EventTarget | null) =>
    target !== null && (getActionElement?.()?.contains(target as Node) ?? false);

  const cancelPending = () => {
    if (timer !== null) clearTimeout(timer);
    if (frame !== null && typeof view.cancelAnimationFrame === "function") {
      view.cancelAnimationFrame(frame);
    }
    timer = null;
    frame = null;
  };
  const cancel = () => {
    cancelPending();
    pointerDown = gestureActive = false;
    dismissed = true;
    restorable = restoreOnFocus = false;
  };
  const dismiss = () => {
    cancel();
    onDismiss("cancel");
  };
  const onContextMenu = () => {
    cancel();
    onDismiss("interaction");
  };
  const schedule = (delay: number, point: SelectionPoint | null = null) => {
    restorable = true;
    release = point;
    cancelPending();
    const run = () => {
      if (typeof view.requestAnimationFrame === "function") {
        frame = view.requestAnimationFrame(() => {
          frame = null;
          onSelection(point);
        });
      } else {
        onSelection(point);
      }
    };
    if (delay <= 0) {
      timer = setTimeout(() => {
        timer = null;
        run();
      }, 0);
    } else {
      timer = setTimeout(() => {
        timer = null;
        run();
      }, delay);
    }
  };
  const onPointerDown = (event: PointerEvent) => {
    if ("isPrimary" in event && event.isPrimary === false) return;
    if (isActionTarget(event.target)) {
      cancel();
      return;
    }
    cancelPending();
    pointerDown = event.button === 0;
    const inside = element.contains(event.target as Node);
    gestureActive = false;
    dismissed = true;
    restorable = restoreOnFocus = false;
    if (inside) onDismiss("interaction");
    else if (getActionElement?.()) onDismiss("cancel");
  };
  const onMouseDownFallback = (event: MouseEvent) => {
    // Environments or synthetic tests that dispatch mousedown without pointerdown.
    if (pointerDown || gestureActive) return;
    if (isActionTarget(event.target)) {
      cancel();
      return;
    }
    cancelPending();
    pointerDown = event.button === 0;
    const inside = element.contains(event.target as Node);
    gestureActive = inside && event.button === 0 && !event.defaultPrevented;
    dismissed = !gestureActive;
    restorable = restoreOnFocus = false;
    if (inside) onDismiss("interaction");
    else if (getActionElement?.()) onDismiss("cancel");
  };
  const onSelectionStart = (event: PointerEvent) => {
    if ("isPrimary" in event && event.isPrimary === false) return;
    const target = event.target as Element | null;
    if (target?.closest("button, [role=button]")) return;
    gestureActive = event.button === 0 && !event.defaultPrevented;
    dismissed = !gestureActive;
    touch = event.pointerType === "touch";
  };
  const onPointerUp = (event: PointerEvent) => {
    if (("isPrimary" in event ? event.isPrimary : true) && event.button === 0) pointerDown = false;
  };
  const onMouseUp = (event: MouseEvent) => {
    if (event.button !== 0) return;
    pointerDown = false;
    if (!gestureActive) return;
    gestureActive = false;
    if (event.detail >= 2) {
      schedule(immediateMultiClick ? 0 : SELECTION_MULTI_CLICK_INTERVAL_MS);
    } else {
      const hasCoords = event.clientX !== 0 || event.clientY !== 0;
      schedule(0, touch || !hasCoords ? null : { x: event.clientX, y: event.clientY });
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.currentTarget === doc && event.composedPath?.().includes(element)) return;
    if (isActionTarget(event.target) && event.key !== "Escape") return;
    if (event.key === "Escape") {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (getActionElement?.()) {
        event.preventDefault();
        event.stopPropagation();
      }
      dismiss();
    } else if (!pointerDown) {
      cancelPending();
      gestureActive = false;
      dismissed = false;
    }
  };
  const onFocusIn = (event: FocusEvent) => {
    // What had the focus gets it again together with the window: nobody went anywhere.
    if (returning) return;
    if (isActionTarget(event.target)) cancel();
    else if (!pointerDown && getActionElement?.()) dismiss();
  };
  const onBlur = () => {
    // Ardia can take the focus and give it straight back: in the middle of a drag, which goes on and still counts, and just
    // before a press arrives. Without Cite in that moment the press would land on the text under it.
    if (pointerDown || away !== null) return;
    away = setTimeout(() => {
      away = null;
      if (pointerDown) return;
      const restore = (!dismissed && restorable) || Boolean(getActionElement?.());
      dismiss();
      restoreOnFocus = restore;
    }, SELECTION_BLUR_MS);
  };
  const onFocus = () => {
    returning = true;
    setTimeout(() => { returning = false; }, 0);
    if (away !== null) clearTimeout(away);
    away = null;
    if (!restoreOnFocus) return;
    restoreOnFocus = dismissed = false;
    schedule(0, release);
  };
  const onScroll = () => {
    cancelPending();
    release = null;
    if (!pointerDown) {
      if (restoreAfterScroll && !dismissed && restorable) schedule(SELECTION_SCROLL_SETTLE_MS);
      else dismissed = true;
    }
    onDismiss("cancel");
  };

  doc.addEventListener("pointerdown", onPointerDown, true);
  doc.addEventListener("mousedown", onMouseDownFallback, true);
  element.addEventListener("pointerdown", onSelectionStart);
  view.addEventListener("pointerup", onPointerUp);
  view.addEventListener("mouseup", onMouseUp);
  doc.addEventListener("mouseup", onMouseUp);
  view.addEventListener("pointercancel", dismiss);
  element.addEventListener("keydown", onKeyDown);
  doc.addEventListener("keydown", onKeyDown);
  doc.addEventListener("focusin", onFocusIn);
  element.addEventListener("contextmenu", onContextMenu, true);
  element.addEventListener("scroll", onScroll, true);
  view.addEventListener("blur", onBlur);
  view.addEventListener("focus", onFocus);
  view.addEventListener("resize", dismiss);

  return {
    get pending() {
      return timer !== null || frame !== null;
    },
    cancel,
    reset() {
      cancel();
      dismissed = false;
    },
    selectionChanged() {
      if (isActionTarget(doc.activeElement)) return;
      if (pointerDown || gestureActive) {
        onDismiss("cancel");
        return;
      }
      const sel = doc.getSelection?.() ?? view.getSelection?.();
      if (!sel || sel.isCollapsed) {
        // Once a dismissed selection clears, any new selection should show Cite again.
        cancelPending();
        dismissed = false;
        restorable = false;
        onDismiss("cancel");
        return;
      }
      if (!dismissed && timer === null && frame === null) {
        schedule(0);
      }
    },
    dispose() {
      cancel();
      if (away !== null) clearTimeout(away);
      doc.removeEventListener("pointerdown", onPointerDown, true);
      doc.removeEventListener("mousedown", onMouseDownFallback, true);
      element.removeEventListener("pointerdown", onSelectionStart);
      view.removeEventListener("pointerup", onPointerUp);
      view.removeEventListener("mouseup", onMouseUp);
      doc.removeEventListener("mouseup", onMouseUp);
      view.removeEventListener("pointercancel", dismiss);
      element.removeEventListener("keydown", onKeyDown);
      doc.removeEventListener("keydown", onKeyDown);
      doc.removeEventListener("focusin", onFocusIn);
      element.removeEventListener("contextmenu", onContextMenu, true);
      element.removeEventListener("scroll", onScroll, true);
      view.removeEventListener("blur", onBlur);
      view.removeEventListener("focus", onFocus);
      view.removeEventListener("resize", dismiss);
    },
  };
}
