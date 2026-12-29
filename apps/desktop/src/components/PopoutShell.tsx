import { lazy, Suspense, useEffect, useState, type ComponentType } from "react";
import { createPortal } from "react-dom";
import { PanelLeftClose } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import type { ThreadId } from "@helm/protocol";
import { currentTab, isCopyUrlShortcut } from "../lib/browser";
import { useBrowserTab } from "../lib/browser-tab";
import { isBrowserTab } from "../lib/browser-tab-flag";
import { routeDeepLink } from "../lib/deep-links";
import { desktopPlatform, getDesktopBridge, type HelmDesktopBridge } from "../lib/desktop-bridge";
import { useAutocorrectPreference } from "../lib/input-prefs";
import { useDeveloperModeEffect } from "../lib/dev-mode";
import { navHistoryKey, navMouseButton } from "../lib/nav-history";
import { resolveOpenChatTabs } from "../lib/open-chat-tabs";
import { activePodName } from "../lib/pod-config";
import { isBrowserPopoutTarget, popoutLabel, type PopoutTarget } from "../lib/popout";
import { isEditing } from "../lib/presentation";
import { useThemeEffect } from "../lib/theme";
import { errorText, navTab, useHelmStore, type HelmState, partNames } from "../store/useHelmStore";
import { handleBrowserShortcut, handleCopyUrlShortcut, macKeys, Toast, WindowControls, type ToastPlacement } from "./AppShell";
import { ConnectPodScreen } from "./ConnectPodScreen";
import { popoutTabs, popoutTitlebarPad, showsHorizontalTabBar } from "./HorizontalTabBar";
import { nativeViewportHidden } from "./NativeOverlay";
import { popoutTargetIcon } from "./PoppedOutPlaceholder";
import { ProjectModal } from "./ProjectPicker";
import { WebAppModal } from "./WebAppModal";
import { BoardView } from "../views/BoardView";
import { cx, Dot, Spinner } from "./ui";

const BrowserView = lazy(() => import("../views/BrowserView").then((module) => ({ default: module.BrowserView })));
const AppsView = lazy(() => import("../views/AppsView").then((module) => ({ default: module.AppsView })));
const AgentsView = lazy(() => import("../views/AgentsView").then((module) => ({ default: module.AgentsView })));
const ClipsView = lazy(() => import("../views/ClipsView").then((module) => ({ default: module.ClipsView })));
const MemoryView = lazy(() => import("../views/MemoryView").then((module) => ({ default: module.MemoryView })));
const SettingsView = lazy(() => import("../views/SettingsView").then((module) => ({ default: module.SettingsView })));

/**
 * A browser tab loads its section before the first render: showing a spinner first makes React hold the section back
 * for another 300 ms.
 */
const early: { Agents?: ComponentType; Settings?: ComponentType } = {};
export async function loadSection(target: PopoutTarget): Promise<void> {
  if (target.key === "section:agents") early.Agents = (await import("../views/AgentsView")).AgentsView;
  else if (target.key === "section:settings") early.Settings = (await import("../views/SettingsView")).SettingsView;
}

const platform = desktopPlatform();
const wcPad = platform === "desktop" ? "100px" : "0px";

/** Close this pop-out window: the main process moves its tabs back and docks the target into the main window. */
function closePopoutWindow(state: Pick<HelmState, "notify">): void {
  void getDesktopBridge()?.window.close().catch((error) => state.notify(errorText(error)));
}

/** Show one of this pop-out's tabs (a Web App's, or a regular Browser tab). */
function selectPopoutTab(state: HelmState, target: PopoutTarget, tabId: number): void {
  if (target.kind === "app") state.openWebApp(target.appId, tabId);
  else {
    state.openBrowser(tabId);
    void state.updateBrowserTab({ tabId, active: true }).catch(() => {});
  }
}

/** Ctrl+Tab / Ctrl+Shift+Tab: the next / previous tab of THIS pop-out window, wrapping around. */
export function cyclePopoutTab(state: HelmState, target: PopoutTarget, delta: 1 | -1): boolean {
  const tabs = popoutTabs(state.browserTabs, target);
  if (tabs.length < 2) return tabs.length > 0;
  const index = tabs.findIndex((tab) => tab.tabId === navTab(state)?.tabId);
  selectPopoutTab(state, target, tabs[(Math.max(0, index) + delta + tabs.length) % tabs.length]!.tabId);
  return true;
}

/** ⌘1…⌘8: the n-th tab of THIS pop-out window; ⌘9: its last tab (like Chrome). */
export function jumpToPopoutTab(state: HelmState, target: PopoutTarget, digit: number): boolean {
  const tabs = popoutTabs(state.browserTabs, target);
  const tab = digit === 9 ? tabs.at(-1) : tabs[digit - 1];
  if (tab) selectPopoutTab(state, target, tab.tabId);
  return true;
}

export interface PopoutKeyInput {
  key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; repeat?: boolean;
  target?: EventTarget | null; defaultPrevented?: boolean;
}

/**
 * Keyboard shortcuts of a pop-out window (the shell's own keys, and those replayed from its focused native tab).
 * Browser / Web App pop-outs get the Chrome-style set, scoped to the tabs this window hosts — ⌘1–9 and Ctrl+Tab pick
 * its tabs, ⌘W closes its tab (or the window), and ⌘← / ⌘→ step the page's own history (a pop-out has no app stack).
 * Section pop-outs: ⌘W closes (docks) the window. Returns true when handled (the caller prevents the default).
 */
export function handlePopoutShortcut(event: PopoutKeyInput, state: HelmState, target: PopoutTarget, mac = macKeys,
  bridge: Pick<HelmDesktopBridge, "navHistory"> | undefined = getDesktopBridge()): boolean {
  const modal = state.overlayModalCount > 0 || (typeof document !== "undefined" && !!document.querySelector("dialog[open]"));
  const noMods = !event.metaKey && !event.ctrlKey && !event.altKey;
  if (!isBrowserPopoutTarget(target)) {
    const key = event.key.toLowerCase();
    const platformMod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    if (target.kind === "section" && target.section === "agents" && !modal) {
      if (event.key === "Tab" && event.ctrlKey && !event.metaKey && !event.altKey) {
        state.cycleChatTab(event.shiftKey ? -1 : 1);
        return true;
      }
      if (platformMod && !event.altKey && !event.shiftKey) {
        if (key === "t") {
          state.startNewChat();
          return true;
        }
        if (/^[1-9]$/.test(key)) {
          const openIds = resolveOpenChatTabs(state.openChatTabs, state.threads, state.threadId, state.chatDraft);
          const idx = Number(key) - 1;
          if (idx < openIds.length) state.openThread(openIds[idx]!);
          else if (idx === openIds.length && state.chatDraft) state.startNewChat();
          return true;
        }
        if (key === "w") {
          if (state.chatDraft) {
            const openIds = resolveOpenChatTabs(state.openChatTabs, state.threads, state.threadId, false);
            if (openIds.length > 0) state.closeChatDraft();
            else closePopoutWindow(state);
            return true;
          }
          const openIds = resolveOpenChatTabs(state.openChatTabs, state.threads, state.threadId, state.chatDraft);
          if (openIds.length > 1) {
            const activeId = state.threadId && openIds.includes(state.threadId) ? state.threadId : openIds[0]!;
            state.closeChatTab(activeId);
            return true;
          }
          closePopoutWindow(state);
          return true;
        }
      }
    }
    if (key === "w" && !event.shiftKey && !event.altKey && platformMod && !modal) {
      closePopoutWindow(state);
      return true;
    }
    return false;
  }

  if (event.key === "Escape" && noMods) {
    if (!state.browserFindOpen) return false;
    state.setBrowserFindOpen(false);
    return true;
  }
  if (event.key === "Tab" && event.ctrlKey && !event.metaKey && !event.altKey) {
    return !modal && cyclePopoutTab(state, target, event.shiftKey ? -1 : 1);
  }
  const nav = navHistoryKey(event, mac);
  if (nav) {
    // ⌘[ / ⌘] walk Helm's app stack, which only the main window has.
    if (nav.kind === "bracket" || event.defaultPrevented || modal || (nav.kind === "arrow" && isEditing(event.target ?? null))) return false;
    if (nav.kind === "media" && bridge?.navHistory) bridge.navHistory.input(nav.direction, "media-key");
    else state.goTabHistory(nav.direction);
    return true;
  }
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return false;
  if (isCopyUrlShortcut(event, mac)) return !event.repeat && handleCopyUrlShortcut(state);
  const key = event.key.toLowerCase();
  const platformMod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (/^[1-9]$/.test(key) && platformMod && !event.shiftKey) return !modal && jumpToPopoutTab(state, target, Number(key));
  if (key === "w" && !event.shiftKey) {
    if (modal) return false;
    const tab = navTab(state);
    const closesTab = !!tab && (target.kind === "section" || popoutTabs(state.browserTabs, target).length > 1);
    if (closesTab) void state.closeBrowserTab(tab.tabId).catch((error) => state.notify(errorText(error)));
    else closePopoutWindow(state);
    return true;
  }
  if (key === "[" || key === "]") return false;
  return handleBrowserShortcut(key, state, event.shiftKey);
}

/** Where a pop-out's toast goes: over the header strip while a native tab (painted right below it) is on screen. */
export function popoutToastPlacement(state: HelmState, target: PopoutTarget, dialogOpen: boolean): ToastPlacement {
  const nativeOnScreen = isBrowserPopoutTarget(target) && !!state.nativeBrowser && !nativeViewportHidden(state) && !!currentTab(state);
  return nativeOnScreen && !dialogOpen ? "top" : "center";
}

/** A section pop-out's title bar: drag region, section name, live pill, and Dock back into Helm. */
function PopoutTitleBar({ target }: { target: PopoutTarget }) {
  const { label, streamOnline, notLoaded, dockTarget, notify } = useHelmStore(useShallow((state) => ({
    label: popoutLabel(target, state.webApps), streamOnline: state.streamOnline, notLoaded: state.notLoaded, dockTarget: state.dockTarget, notify: state.notify,
  })));
  const Icon = popoutTargetIcon(target);
  return <div data-drag-region data-popout-titlebar={target.key}
    className={cx("flex h-[40px] shrink-0 items-center gap-2 border-b border-line bg-rail", popoutTitlebarPad(platform))}>
    <Icon size={14} strokeWidth={1.8} className="shrink-0 text-fg-3" />
    <span className="truncate text-[13px] font-semibold text-fg">{label}</span>
    <span className="flex h-5 items-center gap-1.5 rounded-md px-1.5 text-2xs text-fg-3" title={notLoaded.length ? `Not loaded yet: ${partNames(notLoaded)}` : streamOnline ? "Live" : "Event stream reconnecting"}>
      <Dot tone={streamOnline && !notLoaded.length ? "ok" : "warn"} />{streamOnline && !notLoaded.length ? "Live" : "Syncing"}
    </span>
    <div data-drag-region className="h-full flex-1" />
    <button type="button" data-dock-button={target.key} title="Dock back into Helm" aria-label="Dock back into Helm"
      onClick={() => void dockTarget(target.key).catch((error) => notify(errorText(error)))}
      className="no-drag btn btn-ghost h-7 shrink-0 gap-1.5 px-2 text-xs text-fg-3 hover:text-fg">
      <PanelLeftClose size={13} /> Dock back into Helm
    </button>
  </div>;
}

function Connecting({ target }: { target: PopoutTarget }) {
  const { mode, podName } = useHelmStore(useShallow((state) => ({ mode: state.mode, podName: activePodName(state) })));
  if (mode === "offline") return <div className="relative flex min-h-0 flex-1 flex-col overflow-y-auto"><ConnectPodScreen /></div>;
  return <div className="grid min-h-0 flex-1 place-items-center" data-popout-connecting={target.key}>
    {/* A browser tab connects in a blink; the words would only flash. */}
    <div className={cx("flex items-center gap-2 text-sm text-fg-3", isBrowserTab() && "animate-late")}><Spinner /> Connecting to {podName}…</div>
  </div>;
}

/**
 * The shell of a pop-out window (`?popout=<key>`): one Web App, the Browser, or one Helm section, without the sidebar.
 * It shares the store, theme and pod connection logic with the main window but runs none of its singletons (dictation
 * hotkey, Point & Ask, deep links, Slack session sync, Dock badge, app-stack history) — those stay in the main window.
 */
export function PopoutShell({ target }: { target: PopoutTarget }) {
  const { mode, start, stop, session, notices, noticeActions, dismissNotice, hasNative, browserTabs, placementState } = useHelmStore(useShallow((state) => ({
    mode: state.mode, start: state.start, stop: state.stop, session: state.session, notices: state.notices, noticeActions: state.noticeActions, dismissNotice: state.dismissNotice,
    hasNative: !!state.nativeBrowser, browserTabs: state.browserTabs,
    placementState: popoutToastPlacement(state, target, false),
  })));
  const [boardFocus, setBoardFocus] = useState(0);
  const browserish = isBrowserPopoutTarget(target);
  const bare = isBrowserTab();
  useBrowserTab(target);
  useThemeEffect();
  useDeveloperModeEffect();
  useAutocorrectPreference();
  useEffect(() => { void start(); return stop; }, [start, stop]);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      const state = useHelmStore.getState();
      // In a browser tab, tab keys belong to the browser.
      if (!isBrowserTab() && handlePopoutShortcut(event, state, target)) {
        event.preventDefault();
        return;
      }
      // Board pop-out: `C` focuses its quick add (unless typing or a dialog is open).
      if (target.kind === "section" && target.section === "board" && event.key.toLowerCase() === "c"
        && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && !event.repeat
        && !isEditing(event.target) && !document.querySelector("dialog[open]") && state.mode === "live") {
        event.preventDefault();
        setBoardFocus((value) => value + 1);
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [target]);
  useEffect(() => {
    // Shortcuts pressed while this window's native tab had keyboard focus: replay them to this shell.
    return getDesktopBridge()?.onShortcut(({ kind, chorded: _chorded, ...shortcut }) => {
      window.dispatchEvent(new KeyboardEvent(kind === "keyup" ? "keyup" : "keydown", { ...shortcut, bubbles: true, cancelable: true }));
    });
  }, []);
  useEffect(() => {
    // Popped-out Chat / Board / Apps windows follow targeted deep links and Point & Ask "Open in Helm" routes.
    if (target.kind !== "section") return;
    const bridge = getDesktopBridge();
    const offs: Array<() => void> = [];
    if (target.section === "agents" && bridge?.pointAsk?.onOpenThread) {
      offs.push(bridge.pointAsk.onOpenThread(({ threadId }) => {
        if (typeof threadId === "string" && threadId) useHelmStore.getState().openThread(threadId as ThreadId);
      }));
    }
    if ((target.section === "agents" || target.section === "board" || target.section === "apps") && bridge?.deepLinks?.onLink) {
      const pending = new Set<() => void>();
      offs.push(bridge.deepLinks.onLink(({ url }) => {
        if (typeof url === "string") pending.add(routeDeepLink(url));
      }));
      offs.push(() => { for (const cancel of pending) cancel(); pending.clear(); });
    }
    return () => { for (const off of offs) off(); };
  }, [target]);
  useEffect(() => {
    // Mouse thumb buttons step the page on screen (a pop-out has no app stack); main drops the `app-command` twin.
    if (!browserish) return;
    const down = (event: MouseEvent) => { if (navMouseButton(event.button)) event.preventDefault(); };
    const up = (event: MouseEvent) => {
      const direction = navMouseButton(event.button);
      if (!direction) return;
      event.preventDefault();
      const bridge = getDesktopBridge();
      if (bridge?.navHistory) bridge.navHistory.input(direction, "mouse");
      else useHelmStore.getState().goTabHistory(direction);
    };
    window.addEventListener("mousedown", down);
    window.addEventListener("mouseup", up);
    return () => {
      window.removeEventListener("mousedown", down);
      window.removeEventListener("mouseup", up);
    };
  }, [browserish]);
  useEffect(() => {
    if (!notices.length) return;
    const timer = setTimeout(dismissNotice, 4800);
    return () => clearTimeout(timer);
  }, [notices, dismissNotice]);

  const dialog = notices.length > 0 && typeof document !== "undefined" ? [...document.querySelectorAll("dialog[open]")].at(-1) : undefined;
  const placement: ToastPlacement = dialog ? "center" : placementState;
  const toast = notices.length > 0 && typeof document !== "undefined" && createPortal(
    <Toast text={notices[0]!} action={bare ? noticeActions[0] : undefined} placement={placement} onDismiss={dismissNotice} />, dialog ?? document.body);
  const fallback = <div className="grid flex-1 place-items-center"><Spinner /></div>;

  if (browserish) {
    // The page is already loaded in its native view: show it at once, even while this window's pod connection comes up.
    const topBar = showsHorizontalTabBar(target, browserTabs) ? 40 : 52;
    return <div className="flex h-full min-h-0 flex-col bg-canvas" style={{ ["--wc-pad" as string]: wcPad }} data-popout-shell={target.key}>
      <main className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {hasNative || mode === "live"
          ? <Suspense fallback={fallback}><BrowserView popoutTarget={target} /></Suspense>
          : <><PopoutTitleBar target={target} /><Connecting target={target} /></>}
      </main>
      <WindowControls height={hasNative || mode === "live" ? topBar : 40} />
      <WebAppModal />
      {toast}
    </div>;
  }

  const section = target.kind === "section" ? target.section : undefined;
  const Agents = early.Agents ?? AgentsView, Settings = early.Settings ?? SettingsView;
  const view = section === "board" ? <BoardView addFocus={boardFocus} />
    : section === "apps" ? <AppsView />
        : section === "agents" ? <Agents />
          : section === "clips" ? <ClipsView />
            : section === "memory" ? <MemoryView />
              : <Settings />;
  return <div className="flex h-full min-h-0 flex-col bg-canvas" style={{ ["--wc-pad" as string]: wcPad }} data-popout-shell={target.key}>
    {!bare && <PopoutTitleBar target={target} />}
    {mode === "live"
      ? <main className="relative flex min-h-0 min-w-0 flex-1 flex-col" style={{ ["--wc-pad" as string]: "0px" }} key={session}>
        <Suspense fallback={fallback}>{view}</Suspense>
      </main>
      : <Connecting target={target} />}
    {!bare && <WindowControls height={40} />}
    <ProjectModal />
    <WebAppModal />
    {toast}
  </div>;
}
