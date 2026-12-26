import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  readOverlayTheme, type OverlayAction, type OverlayRect, type OverlaySlot, type OverlayState,
} from "../lib/browser-overlays";
import { isBrowserPopoutTarget } from "../lib/popout";
import { visibleNativeTabIdsOf } from "../lib/split-tabs";
import { resolveTheme, useThemePref } from "../lib/theme";
import { useHelmStore, type HelmState } from "../store/useHelmStore";

/**
 * Native tab views are hidden while a modal / palette is open, another section (with no active split
 * browser/web-app pane) is on screen, or the pod isn't live. Floating overlays over the viewport follow
 * the exact same rule. A Web App / Browser pop-out window shows its native page right away, before its
 * pod connection is live (the page is already loaded: popping out Slack must not flash a blank window
 * while the shell connects).
 */
export const nativeViewportHidden = (
  state: Pick<HelmState, "overlayModalCount" | "section" | "mode">
    & Partial<Pick<HelmState, "popoutTarget" | "nativeBrowser" | "sidebarOverlayCovering" | "activeBrowserTabId" | "activeAppId" | "activeAppTabs" | "threadId" | "chatDraft" | "appsMode" | "viewDetail" | "browserTabs" | "threads" | "webApps" | "splitGroups" | "poppedOutTargets">>,
): boolean => {
  if (state.overlayModalCount > 0 || state.sidebarOverlayCovering) return true;
  if (state.section !== "browser" && state.section !== "app") {
    // Allow Split Tabs pairing a Chat or Studio App with a Browser tab / Web App to keep the native tab visible!
    const hasSplitNativeTab = Boolean(
      state.splitGroups?.length
      && visibleNativeTabIdsOf({
        section: state.section,
        activeBrowserTabId: state.activeBrowserTabId,
        activeAppId: state.activeAppId,
        activeAppTabs: state.activeAppTabs ?? {},
        threadId: state.threadId,
        chatDraft: state.chatDraft,
        appsMode: state.appsMode,
        viewDetail: state.viewDetail,
        browserTabs: state.browserTabs ?? [],
        threads: state.threads ?? [],
        webApps: state.webApps ?? [],
        splitGroups: state.splitGroups,
        popoutTarget: state.popoutTarget,
        poppedOutTargets: state.poppedOutTargets,
      }).length > 0,
    );
    if (!hasSplitNativeTab) return true;
  }
  if (isBrowserPopoutTarget(state.popoutTarget) && !!state.nativeBrowser) return false;
  return state.mode !== "live";
};

/** Whether Helm Desktop can float chrome above its native tab views (older preloads can't: DOM popovers are used then). */
export const useNativeOverlaySupport = (): boolean => useHelmStore((state) => !!state.nativeBrowser?.setOverlay);

const sameRect = (a?: OverlayRect, b?: OverlayRect) =>
  !!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/** Live viewport rect of an element while `active` (ResizeObserver + window resize), for positioning native overlays. */
export function useElementRect(ref: RefObject<HTMLElement | null>, active: boolean): OverlayRect | undefined {
  const [rect, setRect] = useState<OverlayRect>();
  useLayoutEffect(() => {
    const element = ref.current;
    if (!active || !element) {
      setRect(undefined);
      return;
    }
    let frame = 0;
    const measure = () => {
      const r = element.getBoundingClientRect();
      const next = { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
      setRect((prev) => (sameRect(prev, next) ? prev : next));
    };
    const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(measure); };
    measure();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : undefined;
    observer?.observe(element);
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, [ref, active]);
  return rect;
}

/**
 * Drive one floating chrome overlay `WebContentsView` (Helm Desktop) from shell state.
 * `payload` undefined (or the native viewport hidden) hides it. Actions from the overlay page
 * arrive in `onAction`.
 */
export function useNativeOverlay(
  slot: OverlaySlot,
  payload: { bounds: OverlayRect; state: OverlayState; focusToken?: number } | undefined,
  onAction: (action: OverlayAction) => void,
): void {
  const native = useHelmStore((state) => state.nativeBrowser);
  const hidden = useHelmStore(nativeViewportHidden);
  const supported = !!native?.setOverlay;
  // Re-send on a theme switch so an open overlay card repaints in the new theme.
  const theme = useThemePref((state) => resolveTheme(state.theme));
  const actionRef = useRef(onAction);
  actionRef.current = onAction;

  useEffect(() => {
    if (!supported || !native?.onOverlayAction) return;
    return native.onOverlayAction((event) => { if (event.slot === slot) actionRef.current(event.action); });
  }, [native, slot, supported]);

  // Serialized so unchanged state never re-sends (and an identical payload is a no-op in main anyway).
  const serialized = supported && payload && !hidden ? JSON.stringify(payload) : "";
  useEffect(() => {
    if (!supported || !native?.setOverlay) return;
    if (!serialized) {
      native.setOverlay({ slot, visible: false });
      return;
    }
    const next = JSON.parse(serialized) as { bounds: OverlayRect; state: OverlayState; focusToken?: number };
    const show = () => native.setOverlay?.({ slot, visible: true, ...next, theme: readOverlayTheme() });
    // The shell applies `data-theme` in a parent effect that runs after this one: read the tokens a frame later then.
    if (typeof document === "undefined" || document.documentElement.dataset.theme === theme) {
      show();
      return;
    }
    const frame = requestAnimationFrame(show);
    return () => cancelAnimationFrame(frame);
  }, [native, slot, supported, serialized, theme]);

  useEffect(() => () => { native?.setOverlay?.({ slot, visible: false }); }, [native, slot]);
}
