import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import {
  ArrowDownToLine, ArrowUpFromLine, Blocks, ChevronLeft, ChevronRight, Globe, LayoutGrid, Minus, Square, X,
  type LucideIcon,
} from "lucide-react";
import { desktopPlatform, getDesktopBridge, type HelmDesktopBridge } from "../lib/desktop-bridge";
import { startActivityTracking } from "../lib/activity-sharing";
import { startMeshTabsPublishing } from "../lib/mesh-tabs-publisher";
import { cancelDictation, handleDictationHotkey, refreshDictationMics, switchDictationMic, syncDictationShortcut } from "../lib/dictation-recorder";
import { installPointAskBridge, syncPointAsk } from "../lib/point-ask";
import { subscribePointAskStorage, type PointAskConfig } from "../lib/point-context";
import { installArdiaApp } from "../lib/ardia-app";
import { installDeepLinkBridge } from "../lib/deep-links";
import { startSlackSessionSync } from "../lib/slack-session";
import { applyPendingHubOnboarding, pendingHubOnboarding } from "../lib/hub";
import { useAutocorrectPreference } from "../lib/input-prefs";
import { useDeveloperMode, useDeveloperModeEffect } from "../lib/dev-mode";
import { useThemeEffect, useThemePref } from "../lib/theme";
import { dockBadgeCount } from "../lib/attention";
import {
  activeSplitGroupOf, otherSplitSide, splitFocusSideFromShortcut, visibleNativeTabIdsOf,
} from "../lib/split-tabs";
import { copyableTabUrl, currentTab, focusAddressBar, isCopyUrlShortcut } from "../lib/browser";
import { resolvePlaceSlots } from "../lib/places";
import { useSidebarPrefs, useSidebarPrefsEffect } from "../lib/sidebar-prefs";
import {
  isScopeStepUpShortcut, navDoubleTap, navModifierHeldAfter, navModifierKey, type NavDoubleTapKeyEvent,
} from "../lib/nav-scope";
import {
  activateNavShortcutTarget, findNavShortcutTarget, isNavShortcutRecording,
} from "../lib/nav-shortcuts";
import { formatAcceleratorLabel, type KeyEventLike } from "../lib/shortcut-recorder";
import {
  navHistoryKey, navKeyScope, navMouseButton, navShortcutLabel, resolveNavScope, type NavDirection, type NavKeyInput, type NavScope,
} from "../lib/nav-history";
import {
  activeSidebarWorkIndex, collectWaitingTargets, isNextWaitingShortcut, isSidebarNumberShortcut, resolveSidebarWorkItems,
  sidebarModifierHeldAfter, sidebarNumberModifierKey, sidebarStepDelta, stepSidebarWorkItem, type SidebarWorkItem,
} from "../lib/work-sidebar";
import {
  errorText, navButtonState, navTab, shownElsewhere, startNavHistoryTracking, useHelmStore,
  type HelmState, type NavButtonState, type NoticeAction, type Section,
} from "../store/useHelmStore";
import { isPopoutSection, popoutKeyForApp, popoutKeyForSection, type PopoutSectionId } from "../lib/popout";
import { BoardView } from "../views/BoardView";
import { ChatHistoryModal } from "./ChatHistoryModal";
import { CommandPalette } from "./CommandPalette";
import { ProjectModal } from "./ProjectPicker";
import { PoppedOutPlaceholder } from "./PoppedOutPlaceholder";
import { ResizeHandle, useResizablePane } from "./ResizeHandle";
import { NavShortcutModal } from "./ShortcutRecorder";
import { SplitStage } from "./SplitStage";
import { AllPlacesPopover, openPlaceKey, TopPlacesBar } from "./TopPlacesBar";
import { WebAppModal } from "./WebAppModal";
import { TabsChatsDrawer, WorkSidebarContent } from "./WorkSidebar";
import { ConnectPodScreen } from "./ConnectPodScreen";
import { chatPaneForTyping } from "../lib/chat-focus";
import { activeSyncs, etaText, isEditing, syncCounts, syncPeerName, syncPillText } from "../lib/presentation";
import { cx, ProgressBar, Spinner, useAction } from "./ui";

const AgentsView = lazy(() => import("../views/AgentsView").then((module) => ({ default: module.AgentsView })));
const SettingsView = lazy(() => import("../views/SettingsView").then((module) => ({ default: module.SettingsView })));
const BrowserView = lazy(() => import("../views/BrowserView").then((module) => ({ default: module.BrowserView })));
const AppsView = lazy(() => import("../views/AppsView").then((module) => ({ default: module.AppsView })));
const ClipsView = lazy(() => import("../views/ClipsView").then((module) => ({ default: module.ClipsView })));

/** Core workspace sections metadata (kept exported for existing tests & palette). */
export const sections = [
  { id: "browser", label: "Browser", icon: Globe },
  { id: "board", label: "Board", icon: LayoutGrid },
  { id: "apps", label: "Apps", icon: Blocks },
] as const satisfies readonly { id: Section; label: string; icon: LucideIcon }[];

const platform = desktopPlatform();
/** ⌘-based shortcuts on macOS (Helm Desktop, or a Mac browser in web mode); Ctrl-based elsewhere. */
export const macKeys = platform === "mac" || (platform === "web" && typeof navigator !== "undefined" && /mac/i.test(navigator.platform));

export const SIDEBAR_RAIL_WIDTH_MAC = 84;
export const SIDEBAR_RAIL_WIDTH_DEFAULT = 56;
export const SIDEBAR_HOVER_OPEN_MS = 260;
export const SIDEBAR_HOVER_CLOSE_MS = 220;
export const SIDEBAR_HOVER_PRECAPTURE_MS = 60;
export const SIDEBAR_OVERLAY_CLOSE_MS = 240;

export function collapsedRailWidth(currentPlatform: "mac" | "desktop" | "web" = desktopPlatform(), fullScreen = false): number {
  return currentPlatform === "mac" && !fullScreen ? SIDEBAR_RAIL_WIDTH_MAC : SIDEBAR_RAIL_WIDTH_DEFAULT;
}

/** Minimize / Maximize / Close for the frameless window on Windows / Linux, centred on the 48px top bar. */
export function WindowControls({ height = 48 }: { height?: number } = {}) {
  const action = useAction();
  const bridge = getDesktopBridge();
  if (desktopPlatform() !== "desktop" || !bridge) return null;
  const win = () => bridge.window;
  return <div data-no-drag className="no-drag fixed top-0 right-0 z-40 flex items-center gap-0.5 pr-2" style={{ height }} data-window-controls>
    <button data-no-drag className="no-drag icon-btn" title="Minimize" aria-label="Minimize window" onClick={() => void action.run(() => win().minimize())}><Minus size={14} /></button>
    <button data-no-drag className="no-drag icon-btn" title="Maximize" aria-label="Maximize or restore window" onClick={() => void action.run(() => win().toggleMaximize())}><Square size={11} /></button>
    <button data-no-drag className="no-drag icon-btn hover:bg-bad-soft hover:text-bad" title="Close" aria-label="Close window" onClick={() => void action.run(() => win().close())}><X size={15} /></button>
  </div>;
}

const opsFormat = new Intl.NumberFormat("en-US");

/** Compact sidebar indicator while any peer backfill / sync is in flight. Opens Settings → Pods & Mesh. */
export function SyncProgressPill({ collapsed = false }: { collapsed?: boolean } = {}) {
  const { syncProgress, openPods } = useHelmStore(useShallow((state) => ({ syncProgress: state.syncProgress, openPods: state.openPods })));
  const active = activeSyncs(syncProgress);
  const lead = active[0];
  if (!lead) return null;
  const { done, total, direction } = syncCounts(lead);
  const extra = active.length - 1;
  const title = `${syncPillText(lead)}${extra ? ` · +${extra} more` : ""}`;
  const Icon = direction === "push" ? ArrowUpFromLine : ArrowDownToLine;
  const eta = etaText(lead.etaSec);
  return <div className="shrink-0 px-2 pb-2">
    <button type="button" data-no-drag onClick={openPods} title={`${title}\nOpen Settings → Pods & Mesh`} aria-label={`${title}. Open Settings, Pods & Mesh.`}
      className={cx("no-drag group flex h-[62px] w-full animate-fade-in flex-col justify-center gap-1.5 overflow-hidden rounded-lg border border-line bg-surface px-2.5 py-2 text-left shadow-[0_1px_0_rgb(255_255_255/0.04)_inset] transition-colors hover:border-line-2 hover:bg-hover",
        collapsed && "items-center px-1")}>
      {collapsed ? (
        <>
          <Icon size={13} strokeWidth={2} className="shrink-0 text-fg-2" />
          <span className="tnum text-[10px] font-medium text-fg-2">{lead.percent !== undefined ? `${Math.floor(lead.percent)}%` : "…"}</span>
        </>
      ) : (
        <>
          <span className="flex items-center gap-1.5 text-2xs">
            <Icon size={11} strokeWidth={2} className="shrink-0 text-fg-3 group-hover:text-fg-2" />
            <span className="min-w-0 flex-1 truncate font-medium text-fg-2">
              {lead.phase === "connecting" ? `Connecting to ${syncPeerName(lead)}` : `Syncing ${direction === "push" ? "to" : "from"} ${syncPeerName(lead)}`}
            </span>
            {lead.percent !== undefined && <span className="tnum font-medium text-fg">{Math.floor(lead.percent)}%</span>}
          </span>
          <ProgressBar percent={lead.phase === "connecting" ? undefined : lead.percent} label={title} />
          <span className="flex items-center gap-1 text-2xs text-fg-3 tnum">
            <span className="truncate">{total ? `${opsFormat.format(done)} / ${opsFormat.format(total)} ops` : `${opsFormat.format(done)} ops`}</span>
            {eta && <span className="ml-auto shrink-0">{eta}</span>}
            {extra > 0 && <span className={cx("shrink-0", !eta && "ml-auto")}>+{extra}</span>}
          </span>
        </>
      )}
    </button>
  </div>;
}

/** Whether at least one native tab view is on screen in the main window (including Split Tabs and Web App/Browser opening states). */
export function mainNativeVisible(state: HelmState): boolean {
  if (!state.nativeBrowser || state.overlayModalCount > 0) return false;
  if (visibleNativeTabIdsOf(state).length > 0) return true;
  if (state.section === "browser") return !shownElsewhere(state, popoutKeyForSection("browser"));
  if (state.section === "app") return !state.activeAppId || !shownElsewhere(state, popoutKeyForApp(state.activeAppId));
  return false;
}

/** The section the main window shows as a "open in a separate window" placeholder (Browser / Web Apps handle theirs in `BrowserView`). */
export function poppedOutSectionOf(state: HelmState): PopoutSectionId | undefined {
  if (!isPopoutSection(state.section) || state.section === "browser") return undefined;
  return shownElsewhere(state, popoutKeyForSection(state.section)) ? state.section : undefined;
}

export function toastPlacement(input: { native: boolean; dialogOpen: boolean; sidebarVisible?: boolean }): ToastPlacement {
  if (!input.native || input.dialogOpen) return "center";
  return input.sidebarVisible === false ? "top" : "sidebar";
}

/** Compact display label for the Ask Helm shortcut (`⌘J` on macOS, `Ctrl+J` elsewhere). */
export function askHelmShortcutLabel(config: Pick<PointAskConfig, "enabled" | "shortcut">, mac = macKeys): string | undefined {
  if (!config.enabled || !config.shortcut.trim()) return undefined;
  const formatted = formatAcceleratorLabel(config.shortcut, mac);
  if (!formatted || formatted === "Not set") return undefined;
  return mac ? formatted.replace(/([⌘⌥⇧⌃])\s+/g, "$1") : formatted.replace(/\s*\+\s*/g, "+");
}

/** Visible navigable buttons inside the sidebar, excluding icon action buttons and context menus. */
export function getSidebarNavButtons(aside: Element | null): HTMLButtonElement[] {
  if (!aside) return [];
  const out: HTMLButtonElement[] = [];
  for (const button of aside.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")) {
    if (button.classList.contains("icon-btn")) continue;
    if (button.closest("[data-sidebar-menu], [role='menu']")) continue;
    out.push(button);
  }
  return out;
}

export function focusActiveSidebarNavButton(aside: Element | null): HTMLButtonElement | undefined {
  const buttons = getSidebarNavButtons(aside);
  const target = buttons.find((button) => button.getAttribute("aria-current") === "page") ?? buttons[0];
  target?.focus();
  return target;
}

/** Toggle the persistent left sidebar open / hidden (`⌘\` or `Hide sidebar` / `Keep open`). */
export function toggleSidebarFromShell(): void {
  const store = useHelmStore.getState();
  const prefs = useSidebarPrefs.getState();
  if (store.sidebarAutoHiddenForAsk) {
    store.setSidebarAutoHiddenForAsk(false);
    prefs.setSidebarCollapsed(false);
    store.setSidebarDrawerOpen(false);
    return;
  }
  const nextCollapsed = !prefs.collapsed;
  prefs.setSidebarCollapsed(nextCollapsed);
  if (!nextCollapsed) store.setSidebarDrawerOpen(false);
}

export function handleSidebarNavigationKey(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "target">,
  state: HelmState,
  aside: Element | null,
): boolean {
  if (!state.sidebarFocused || state.mode !== "live" || modalOpen() || state.overlayModalCount > 0) return false;
  if (event.metaKey || event.ctrlKey || event.altKey || isEditing(event.target)) return false;
  const buttons = getSidebarNavButtons(aside);
  if (!buttons.length) return false;
  const active = typeof document !== "undefined" ? document.activeElement : null;
  const idx = active ? buttons.indexOf(active as HTMLButtonElement) : -1;
  if (event.key === "ArrowDown") { buttons[idx < 0 ? 0 : (idx + 1) % buttons.length]!.focus(); return true; }
  if (event.key === "ArrowUp") { buttons[idx < 0 ? buttons.length - 1 : (idx - 1 + buttons.length) % buttons.length]!.focus(); return true; }
  if (event.key === "Home") { buttons[0]!.focus(); return true; }
  if (event.key === "End") { buttons[buttons.length - 1]!.focus(); return true; }
  if (event.key === "Enter" || event.key === " ") {
    const target = idx >= 0 ? buttons[idx]! : undefined;
    if (!target) return false;
    target.click();
    return true;
  }
  return false;
}

export type ToastPlacement = "sidebar" | "center" | "top";

export function Toast({ text, action, placement, onDismiss }: {
  text: string; action?: NoticeAction; placement: ToastPlacement; onDismiss: () => void;
}) {
  return <div role="status" data-toast-dock={placement}
    className={cx("fixed z-[100] flex items-center gap-2.5 rounded-[10px] border border-line-2 bg-raised py-2 pr-2 pl-3.5 text-fg shadow-pop animate-pop-in",
      placement === "sidebar" ? "bottom-[56px] left-2.5 max-w-[224px] items-start gap-2 pl-3 text-xs"
        : placement === "top" ? "top-[54px] left-1/2 max-w-[min(540px,calc(100vw-32px))] -translate-x-1/2 py-1.5 text-xs"
          : "bottom-5 left-1/2 max-w-[min(540px,calc(100vw-32px))] -translate-x-1/2 text-[13px]")}>
    <span className={cx("min-w-0 flex-1", placement === "sidebar" && "pt-0.5 break-words")}>{text}</span>
    {action && (
      <button
        type="button"
        data-toast-action
        onClick={action.onClick}
        className="inline-flex h-6 shrink-0 items-center rounded-md border border-line-2 bg-active px-2.5 text-xs font-medium text-fg transition-colors hover:bg-hover"
      >
        {action.label}
      </button>
    )}
    <button className="icon-btn size-6 shrink-0" aria-label="Dismiss notification" onClick={onDismiss}><X size={13} /></button>
  </div>;
}

async function copyUrl(url: string) {
  const { notify } = useHelmStore.getState();
  try {
    await navigator.clipboard.writeText(url);
    notify("Copied URL");
  } catch (error) {
    notify(errorText(error));
  }
}

export function handleCopyUrlShortcut(state: HelmState): boolean {
  if (state.mode !== "live") return false;
  const url = copyableTabUrl(navTab(state)?.url);
  if (!url) return false;
  void copyUrl(url);
  return true;
}

const modalOpen = () => typeof document !== "undefined" && !!document.querySelector("dialog[open]");

/** Activate one sidebar work item (`tab`, standalone `chat`, blank `draft`, or paired `split`). */
function activateSidebarWorkItem(item: SidebarWorkItem, state: HelmState): void {
  state.closeAllPlaces();
  state.setSidebarDrawerOpen(false);
  state.setChatHistoryOpen(false);
  if (item.kind === "split") {
    state.activateSplitGroup(item.group.id);
    return;
  }
  if (item.kind === "tab") {
    state.openBrowser(item.tab.tabId);
    void state.updateBrowserTab({ tabId: item.tab.tabId, active: true }).catch(() => {});
  } else if (item.kind === "chat") {
    state.openThread(item.thread.id, undefined, { forceStandalone: true });
  } else {
    state.startNewChat();
  }
}

function getSidebarWorkRows(state: HelmState): SidebarWorkItem[] {
  const slots = resolvePlaceSlots(state.pinnedPlaces, state.webApps, state.projects, state.sidebarOrder, state.threads);
  const pinnedProjectIds = new Set(slots.flatMap((k) => (k?.startsWith("project:") ? [k.slice(8)] : [])));
  const pinnedChatIds = new Set(slots.flatMap((k) => (k?.startsWith("chat:") ? [k.slice(5)] : [])));
  return resolveSidebarWorkItems({
    browserTabs: state.browserTabs,
    webApps: state.webApps,
    threads: state.threads,
    openChatTabs: state.openChatTabs,
    section: state.section,
    threadId: state.threadId,
    chatDraft: state.chatDraft,
    runs: state.runs,
    secretRequests: state.secretRequests,
    attachedChats: state.attachedChats,
    splitGroups: state.splitGroups,
    sidebarWorkOrder: state.sidebarWorkOrder,
    pinnedProjectIds,
    pinnedChatIds,
  }, { filter: state.sidebarWorkFilter }).visibleRows;
}

/**
 * Unambiguous `⌘1–9` (macOS) / `Ctrl+1–9` (elsewhere): ALWAYS activates slot 1–9 of the fixed Top Places bar.
 * Never changes meaning based on focus, timers, or which view is open.
 * Pressing an empty slot opens `All places` pre-targeted to pin something into that slot.
 */
export function handleSectionNumberShortcut(key: string, state: HelmState): boolean {
  if (state.mode !== "live" || modalOpen()) return false;
  const index = Number(key) - 1;
  if (!Number.isInteger(index) || index < 0 || index > 8) return false;
  const slots = resolvePlaceSlots(state.pinnedPlaces, state.webApps, state.projects, state.sidebarOrder, state.threads);
  const targetKey = slots[index];
  if (targetKey) {
    openPlaceKey(targetKey, state);
    return true;
  }
  state.openAllPlaces(index);
  return true;
}

/** Direct 1-chord sidebar jump: `⌃1–9` on macOS, `Alt+1–9` on Windows/Linux (flows seamlessly through Tabs then Chats). */
export function handleSidebarNumberShortcut(
  event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey?: boolean },
  state: HelmState,
  mac = macKeys,
): boolean {
  if (state.mode !== "live" || modalOpen() || state.overlayModalCount > 0) return false;
  const index = isSidebarNumberShortcut(event, mac);
  if (index === undefined) return false;
  const rows = getSidebarWorkRows(state);
  const item = rows[index];
  if (!item) return true;
  activateSidebarWorkItem(item, state);
  return true;
}

/** Step up/down through sidebar `Tabs` & `Chats` (`⌥⌘↑` / `⌥⌘↓`, or `⇧⌘[` / `⇧⌘]`). */
export function handleSidebarStepShortcut(
  event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean },
  state: HelmState,
  mac = macKeys,
): boolean {
  if (state.mode !== "live" || modalOpen() || state.overlayModalCount > 0) return false;
  const delta = sidebarStepDelta(event, mac);
  if (!delta) return false;
  const rows = getSidebarWorkRows(state);
  if (!rows.length) return false;
  const activeSplit = activeSplitGroupOf(state);
  const currentIdx = activeSidebarWorkIndex(rows, { ...state, activeSplitGroupId: activeSplit?.id });
  const next = stepSidebarWorkItem(rows, currentIdx, delta);
  if (!next) return false;
  activateSidebarWorkItem(next, state);
  return true;
}

/** Jump straight to the next thread waiting on owner input (`⇧⌘U` or top-bar `N waiting` pill). */
export function handleJumpToNextWaiting(state: HelmState, developerMode = useDeveloperMode.getState().developerMode): boolean {
  if (state.mode !== "live") return false;
  const { targets } = collectWaitingTargets({
    threads: state.threads,
    secretRequests: state.secretRequests,
    t3Watches: state.t3Watches,
    attachedChats: state.attachedChats,
    developerMode,
  });
  if (!targets.length) return false;
  const currentIdx = targets.findIndex((item) => item.threadId === state.threadId);
  const target = targets[(currentIdx + 1) % targets.length]!;
  state.closeAllPlaces();
  state.setSidebarDrawerOpen(false);
  state.setChatHistoryOpen(false);
  state.openThread(target.threadId);
  return true;
}

/** Retained helper for `⌘Esc` (now simply dismisses any open top-bar/sidebar drawer without modal lock traps). */
export function handleScopeStepUpShortcut(
  event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey?: boolean },
  state: HelmState,
  mac = macKeys,
): boolean {
  if (state.mode !== "live" || !isScopeStepUpShortcut(event, mac)) return false;
  navDoubleTap.cancel();
  state.setNavScope("global");
  return true;
}

/** User-assigned per-screen / per-app custom shortcuts (`lib/nav-shortcuts.ts`). */
export function handleCustomNavShortcut(event: KeyEventLike & { repeat?: boolean }, state: HelmState, mac = macKeys): boolean {
  if (state.mode !== "live" || event.repeat || isNavShortcutRecording() || modalOpen() || state.overlayModalCount > 0) return false;
  const target = findNavShortcutTarget(state.navShortcuts, event, mac);
  if (!target) return false;
  return activateNavShortcutTarget(target, state);
}

/**
 * Track modifier hold state (`⌘` for top-bar sync, `⌃` on macOS / `Alt` elsewhere for showing `⌃1–9` badges on sidebar rows).
 * Returns `true` when the event is a bare modifier key (nothing else to handle).
 */
export function trackNavModifier(event: NavDoubleTapKeyEvent, state: HelmState, mac = macKeys): boolean {
  state.setNavModHeld(navModifierHeldAfter(event, mac));
  const sidebarKey = sidebarNumberModifierKey(mac);
  state.setCtrlModHeld(sidebarModifierHeldAfter(event, mac));
  return event.key === navModifierKey(mac) || event.key === sidebarKey;
}

export function shellBlurKeepsNavModifier(state: Pick<HelmState, "nativeBrowser" | "section" | "overlayModalCount">): boolean {
  return !!state.nativeBrowser && (state.section === "browser" || state.section === "app") && state.overlayModalCount === 0;
}

/** Switch active pane focus inside an active Split Tab (`⌥⌘←` / `⌥⌘→` on macOS, `Ctrl+Alt+←/→` elsewhere). */
export function handleSplitFocusShortcut(
  event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean },
  state: HelmState,
  mac = macKeys,
): boolean {
  if (state.mode !== "live" || modalOpen() || state.overlayModalCount > 0) return false;
  const side = splitFocusSideFromShortcut(event, mac);
  if (!side) return false;
  const activeSplit = activeSplitGroupOf(state);
  if (!activeSplit) return false;
  state.focusSplitSide(activeSplit.id, side);
  return true;
}

/** Toggle/open an Ask Helm Split Tab beside the current Browser tab, Web App, or Studio App (web fallback when Electron Point & Ask isn't present). */
function toggleActiveAskSplit(state: HelmState): boolean {
  if (state.section === "browser") {
    const tab = currentTab(state);
    if (!tab) return false;
    state.openAskSplitForTarget({ kind: "tab", tabId: tab.tabId });
    return true;
  }
  if (state.section === "app" && state.activeAppId) {
    state.openAskSplitForTarget({ kind: "app", appId: state.activeAppId });
    return true;
  }
  if (state.section === "apps" && state.appsMode === "apps" && state.viewDetail?.section === "apps" && state.viewDetail.entityId.startsWith("app_")) {
    state.openAskSplitForTarget({ kind: "studio", studioAppId: state.viewDetail.entityId, ...(state.viewDetail.title ? { title: state.viewDetail.title } : {}) });
    return true;
  }
  return false;
}

/**
 * Consistent keyboard commands across Helm:
 * - `⌘T` always opens a new Browser tab (in a Web App pop-out, opens a new sub-tab for that app)
 * - `⌘N` always opens a new standalone Chat
 * - `⇧⌘T` reopens closed Browser tab
 * - `⌘W` closes active Browser tab, Web App sub-tab (if >1), or active standalone Chat tab (never accidentally closes a pinned Place!)
 * - `⌘L`, `⌘R`, `⌘F`, `⌘D`, `⇧⌘B`, `⌘Y`, `⇧⌘J`, `⌘+/−/0` for Browser chrome
 */
export function handleBrowserShortcut(key: string, state: HelmState, shift = false): boolean {
  if (state.mode !== "live" || modalOpen() || state.overlayModalCount > 0) return false;
  const tab = navTab(state);
  const fail = (error: unknown) => state.notify(errorText(error));
  if (key === "t" && shift) {
    void state.reopenClosedBrowserTab().catch(fail);
    return true;
  }
  if (key === "n" && !shift) {
    state.closeAllPlaces();
    state.setSidebarDrawerOpen(false);
    state.setChatHistoryOpen(false);
    state.startNewChat();
    return true;
  }
  if (key === "t" && !shift) {
    if (state.popoutTarget?.kind === "app" && state.activeAppId) {
      void state.newWebAppTab(state.activeAppId).catch(fail);
      return true;
    }
    state.closeAllPlaces();
    state.setSidebarDrawerOpen(false);
    void state.openBrowserTab({ activate: true }).then((opened) => {
      useHelmStore.getState().openBrowser(opened.tabId);
      requestAnimationFrame(() => focusAddressBar());
    }, fail);
    return true;
  }
  if (key === "b" && shift && state.section === "browser") {
    const next = !state.browserPrefs.showBookmarksBar;
    void state.setBrowserPrefs({ showBookmarksBar: next }).catch(fail);
    state.notify(next ? "Bookmarks bar shown" : "Bookmarks bar hidden");
    return true;
  }
  if (key === "y" && !shift && state.section === "browser") {
    state.toggleBrowserPanel("history");
    return true;
  }
  if (key === "j" && shift && state.section === "browser") {
    state.toggleBrowserPanel("downloads");
    return true;
  }
  if (key === "w" && !shift) {
    const activeSplit = activeSplitGroupOf(state);
    if (activeSplit) {
      const focusedSide = activeSplit.activeSide;
      const focusedPane = activeSplit[focusedSide];
      if (focusedPane.kind === "app") {
        const appTabs = state.browserTabs.filter((item) => item.appId === focusedPane.appId);
        if (appTabs.length > 1 && tab) {
          void state.closeBrowserTab(tab.tabId).catch(fail);
          return true;
        }
        state.closeSplitPane(activeSplit.id, otherSplitSide(focusedSide));
        return true;
      }
      if (focusedPane.kind === "studio") {
        state.closeSplitPane(activeSplit.id, otherSplitSide(focusedSide));
        return true;
      }
      state.closeSplitPane(activeSplit.id, focusedSide);
      return true;
    }
    if (state.section === "agents") {
      if (state.chatDraft) {
        state.closeChatDraft();
        return true;
      }
      const activeChatId = state.threadId
        ?? state.threads.find((thread) => thread.kind === "role_main" && !thread.handoff)?.id
        ?? state.openChatTabs[0];
      if (activeChatId) {
        state.closeChatTab(activeChatId);
        return true;
      }
    }
    if (state.section === "browser" && tab && !tab.appId) {
      void state.closeBrowserTab(tab.tabId).catch(fail);
      return true;
    }
    if (state.section === "app" && state.activeAppId && tab) {
      const appTabs = state.browserTabs.filter((item) => item.appId === state.activeAppId);
      if (appTabs.length > 1) {
        void state.closeBrowserTab(tab.tabId).catch(fail);
        return true;
      }
      // Single-tab pinned Web App: never close an unrelated tab or the window.
      return true;
    }
    if (platform === "mac" && state.popoutTarget) {
      void getDesktopBridge()?.window.close().catch(fail);
      return true;
    }
    return false;
  }
  if (!tab) return false;
  if (key === "f" && !shift) { state.setBrowserFindOpen(true); return true; }
  if (key === "d" && !shift && state.section === "browser") { void state.toggleCurrentBookmark(tab).catch(fail); return true; }
  if (key === "=" || key === "+") { void state.setTabZoom(tab.tabId, "in").catch(fail); return true; }
  if (key === "-") { void state.setTabZoom(tab.tabId, "out").catch(fail); return true; }
  if (key === "0") { void state.setTabZoom(tab.tabId, "reset").catch(fail); return true; }
  if (key === "l" && !shift) { focusAddressBar(); return true; }
  if (key === "r") { void state.navigateBrowserTab({ tabId: tab.tabId, action: shift ? "hard-reload" : "reload" }).catch(fail); return true; }
  if (key === "[" || key === "]") return runNavHistory(key === "[" ? "back" : "forward", state);
  return false;
}

/* ------------------------------------------------------------------------ */
/* Back / Forward: app stack vs. tab history (see `lib/nav-history.ts`)     */
/* ------------------------------------------------------------------------ */

function navHistoryAllowed(state: HelmState): boolean {
  return state.mode === "live" && state.overlayModalCount === 0 && !modalOpen();
}

export function runNavHistory(direction: NavDirection, state: HelmState, scope: NavScope = "app"): boolean {
  if (!navHistoryAllowed(state)) return false;
  if (resolveNavScope(scope, !!navTab(state)) === "tab") {
    state.goTabHistory(direction);
    return true;
  }
  if (direction === "back") state.goBack();
  else state.goForward();
  return true;
}

export function handleNavHistoryKey(
  event: NavKeyInput & { target: EventTarget | null; defaultPrevented?: boolean },
  state: HelmState, mac = macKeys, bridge: Pick<HelmDesktopBridge, "navHistory"> | undefined = getDesktopBridge(),
): boolean {
  const nav = navHistoryKey(event, mac);
  if (!nav || event.defaultPrevented || (nav.kind === "arrow" && isEditing(event.target))) return false;
  if (!navHistoryAllowed(state)) return false;
  if (nav.kind === "media" && bridge?.navHistory) {
    bridge.navHistory.input(nav.direction, "media-key");
    return true;
  }
  return runNavHistory(nav.direction, state, navKeyScope(nav.kind));
}

export function handleNavMouseButton(button: number, state: HelmState, bridge: Pick<HelmDesktopBridge, "navHistory"> | undefined = getDesktopBridge()): boolean {
  const direction = navMouseButton(button);
  if (!direction || !navHistoryAllowed(state)) return false;
  if (bridge?.navHistory) {
    bridge.navHistory.input(direction, "mouse");
    return true;
  }
  return runNavHistory(direction, state, "auto");
}

export function navButtonTitle(direction: NavDirection, nav: NavButtonState, mac = macKeys): string {
  const name = direction === "back" ? "Previous view" : "Next view";
  const label = direction === "back" ? nav.backLabel : nav.forwardLabel;
  return `${name}${label ? `: ${label}` : ""} (${navShortcutLabel(direction, mac, "app")})`;
}

export function NavHistoryButtons() {
  const nav = useHelmStore(useShallow(navButtonState));
  const segment = "no-drag inline-flex h-[22px] w-[26px] items-center justify-center text-fg-3 transition-colors duration-100 hover:bg-hover hover:text-fg disabled:pointer-events-none disabled:opacity-30";
  return <div role="group" aria-label="App navigation" data-nav-capsule data-no-drag
    className="no-drag inline-flex shrink-0 items-center overflow-hidden rounded-md border border-line bg-field/60">
    <button type="button" data-no-drag className={segment} data-nav-back disabled={!nav.canBack} title={navButtonTitle("back", nav)} aria-label="Previous view"
      onClick={() => runNavHistory("back", useHelmStore.getState(), "app")}>
      <ChevronLeft size={13} strokeWidth={2} />
    </button>
    <span aria-hidden className="h-3.5 w-px bg-line" />
    <button type="button" data-no-drag className={segment} data-nav-forward disabled={!nav.canForward} title={navButtonTitle("forward", nav)} aria-label="Next view"
      onClick={() => runNavHistory("forward", useHelmStore.getState(), "app")}>
      <ChevronRight size={13} strokeWidth={2} />
    </button>
  </div>;
}

export function AppShell() {
  const shell = useHelmStore(useShallow((state) => ({
    section: state.section,
    mode: state.mode,
    start: state.start,
    stop: state.stop,
    session: state.session,
    notices: state.notices,
    noticeActions: state.noticeActions,
    dismissNotice: state.dismissNotice,
    navigate: state.navigate,
    navShortcuts: state.navShortcuts,
    allPlacesOpen: state.allPlacesOpen,
    sidebarDrawerOpen: state.sidebarDrawerOpen,
    floatingOverlayCount: state.floatingOverlayCount,
    sidebarAutoHiddenForAsk: state.sidebarAutoHiddenForAsk,
    setSidebarAutoHiddenForAsk: state.setSidebarAutoHiddenForAsk,
    setSidebarDrawerOpen: state.setSidebarDrawerOpen,
    closeAllPlaces: state.closeAllPlaces,
    count: dockBadgeCount(state),
    nativeVisible: mainNativeVisible(state),
    poppedOutSection: poppedOutSectionOf(state),
    activeBrowserTabId: state.activeBrowserTabId,
    activeAppId: state.activeAppId,
    activeAppTabs: state.activeAppTabs,
    threadId: state.threadId,
    chatDraft: state.chatDraft,
    appsMode: state.appsMode,
    viewDetail: state.viewDetail,
    browserTabs: state.browserTabs,
    threads: state.threads,
    webApps: state.webApps,
    splitGroups: state.splitGroups,
    popoutTarget: state.popoutTarget,
    poppedOutTargets: state.poppedOutTargets,
  })));

  const {
    section, mode, start, stop, session, notices, noticeActions, dismissNotice, navigate,
    navShortcuts, allPlacesOpen, sidebarDrawerOpen, floatingOverlayCount, sidebarAutoHiddenForAsk, setSidebarAutoHiddenForAsk,
    setSidebarDrawerOpen, closeAllPlaces, count, nativeVisible, poppedOutSection,
  } = shell;

  const activeSplit = useMemo(() => activeSplitGroupOf({
    section: shell.section,
    activeBrowserTabId: shell.activeBrowserTabId,
    activeAppId: shell.activeAppId,
    activeAppTabs: shell.activeAppTabs,
    threadId: shell.threadId,
    chatDraft: shell.chatDraft,
    appsMode: shell.appsMode,
    viewDetail: shell.viewDetail,
    browserTabs: shell.browserTabs,
    threads: shell.threads,
    webApps: shell.webApps,
    splitGroups: shell.splitGroups,
    popoutTarget: shell.popoutTarget,
    poppedOutTargets: shell.poppedOutTargets,
  }), [
    shell.section, shell.activeBrowserTabId, shell.activeAppId, shell.activeAppTabs,
    shell.threadId, shell.chatDraft, shell.appsMode, shell.viewDetail,
    shell.browserTabs, shell.threads, shell.webApps, shell.splitGroups, shell.popoutTarget, shell.poppedOutTargets,
  ]);
  const showMainSplitStage = Boolean(
    !poppedOutSection && activeSplit && activeSplit.left.kind !== "studio" && activeSplit.right.kind !== "studio",
  );

  const sidebarCollapsed = useSidebarPrefs((s) => s.collapsed);
  const sidebarVisible = !sidebarCollapsed && !sidebarAutoHiddenForAsk;
  const sidebarPane = useResizablePane("app-sidebar", { defaultSize: 240, min: 180, max: 360 });
  const [palette, setPalette] = useState(false);
  const [focus, setFocus] = useState(0);
  const [windowFullScreen, setWindowFullScreen] = useState(false);
  const sidebarRef = useRef<HTMLElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const captureSeqRef = useRef(0);

  useEffect(() => {
    const win = getDesktopBridge()?.window;
    if (!win) return;
    let alive = true;
    void win.isFullScreen?.().then((full) => { if (alive) setWindowFullScreen(Boolean(full)); }).catch(() => {});
    const unsub = win.onFullScreenChange?.((full) => setWindowFullScreen(Boolean(full)));
    return () => { alive = false; unsub?.(); };
  }, []);

  // Freeze-frame backdrop over every visible native Electron `WebContentsView` (single or dual split panes)
  // whenever `All places`, `Tabs & chats` drawer, or any floating context menu/popover (`floatingOverlayCount > 0`)
  // opens so DOM menus float cleanly above live web pages without black flashes or native z-index occlusion.
  const floatingDrawerOpen = allPlacesOpen || sidebarDrawerOpen || floatingOverlayCount > 0;
  useEffect(() => {
    const st = useHelmStore.getState();
    if (!floatingDrawerOpen) {
      captureSeqRef.current += 1;
      st.setSidebarOverlayCovering(false);
      st.setSidebarOverlaySnapshots({});
      return;
    }
    if (!mainNativeVisible(st)) return;
    const tabIds = visibleNativeTabIdsOf(st);
    const capture = st.nativeBrowser?.captureSnapshot;
    if (!tabIds.length || !capture) {
      st.setSidebarOverlayCovering(true);
      return;
    }
    const seq = ++captureSeqRef.current;
    let cancelled = false;
    void Promise.all(tabIds.map(async (tabId) => {
      const url = await Promise.race([
        capture(tabId),
        new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 150)),
      ]).catch(() => null);
      return [tabId, url] as const;
    })).then((pairs) => {
      if (cancelled || seq !== captureSeqRef.current) return;
      const latest = useHelmStore.getState();
      if (!latest.allPlacesOpen && !latest.sidebarDrawerOpen && latest.floatingOverlayCount === 0) return;
      const liveSet = new Set(visibleNativeTabIdsOf(latest));
      const nextSnaps: Record<number, string> = {};
      for (const [tabId, url] of pairs) {
        if (url && liveSet.has(tabId)) nextSnaps[tabId] = url;
      }
      if (Object.keys(nextSnaps).length > 0) latest.setSidebarOverlaySnapshots(nextSnaps);
      if (mainNativeVisible(latest)) latest.setSidebarOverlayCovering(true);
    }).catch(() => {
      if (!cancelled && seq === captureSeqRef.current) {
        const latest = useHelmStore.getState();
        if (mainNativeVisible(latest)) latest.setSidebarOverlayCovering(true);
      }
    });
    return () => { cancelled = true; };
  }, [floatingDrawerOpen]);

  useEffect(() => () => {
    const st = useHelmStore.getState();
    st.setSidebarOverlayCovering(false);
    st.setSidebarOverlaySnapshots({});
  }, []);

  useEffect(() => { void start(); return stop; }, [start, stop]);
  useEffect(() => startActivityTracking(), []);
  useEffect(() => startMeshTabsPublishing(useHelmStore), []);
  useEffect(() => startNavHistoryTracking(), []);
  useEffect(() => {
    const down = (event: MouseEvent) => { if (navMouseButton(event.button)) event.preventDefault(); };
    const up = (event: MouseEvent) => {
      if (handleNavMouseButton(event.button, useHelmStore.getState())) event.preventDefault();
    };
    window.addEventListener("mousedown", down);
    window.addEventListener("mouseup", up);
    const unsub = getDesktopBridge()?.navHistory?.onCommand(({ direction }) => {
      runNavHistory(direction, useHelmStore.getState(), "app");
    });
    return () => {
      window.removeEventListener("mousedown", down);
      window.removeEventListener("mouseup", up);
      unsub?.();
    };
  }, []);
  useThemeEffect();
  useSidebarPrefsEffect();
  useDeveloperModeEffect();
  useAutocorrectPreference();
  useEffect(() => subscribePointAskStorage(), []);

  // Global `C`: quick-add task on Board when not typing.
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "c" || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.repeat) return;
      if (isEditing(event.target) || modalOpen() || useHelmStore.getState().mode !== "live") return;
      if (chatPaneForTyping(event)) return;
      event.preventDefault();
      useHelmStore.getState().navigate("board");
      setFocus((value) => value + 1);
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, []);

  // Modifier hold release safety (`⌘` and `⌃`/`Alt` never stay stuck after blur or tab switch).
  useEffect(() => {
    const keyup = (event: KeyboardEvent) => { trackNavModifier(event, useHelmStore.getState()); };
    const release = () => {
      const st = useHelmStore.getState();
      st.setNavModHeld(false);
      st.setCtrlModHeld(false);
    };
    const blur = () => {
      navDoubleTap.cancel();
      if (!shellBlurKeepsNavModifier(useHelmStore.getState())) release();
    };
    const visibility = () => {
      if (document.visibilityState !== "hidden") return;
      navDoubleTap.cancel();
      release();
    };
    const pointer = (event: PointerEvent) => {
      const st = useHelmStore.getState();
      if (st.navModHeld && !(macKeys ? event.metaKey : event.ctrlKey)) st.setNavModHeld(false);
      if (st.ctrlModHeld && !(macKeys ? event.ctrlKey : event.altKey)) st.setCtrlModHeld(false);
    };
    window.addEventListener("keyup", keyup);
    window.addEventListener("blur", blur);
    window.addEventListener("pointermove", pointer);
    window.addEventListener("pointerdown", pointer);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("keyup", keyup);
      window.removeEventListener("blur", blur);
      window.removeEventListener("pointermove", pointer);
      window.removeEventListener("pointerdown", pointer);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);

  // Main keyboard shortcut router — flat, unambiguous, zero hidden modes or timers.
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      const st = useHelmStore.getState();
      if (trackNavModifier(event, st)) return;

      // Sidebar direct 1-chord jumps (`⌃1–9` on macOS, `Alt+1–9` elsewhere).
      if (handleSidebarNumberShortcut(event, st)) {
        event.preventDefault();
        return;
      }

      // Step up/down through sidebar Tabs & Chats (`⌥⌘↑/↓`, `⇧⌘[/]`).
      if (handleSidebarStepShortcut(event, st)) {
        event.preventDefault();
        return;
      }

      // Switch left/right pane focus in an active Split Tab (`⌥⌘←/→`).
      if (handleSplitFocusShortcut(event, st)) {
        event.preventDefault();
        return;
      }

      // Next waiting item (`⇧⌘U`).
      if (isNextWaitingShortcut(event, macKeys) && !modalOpen() && st.overlayModalCount === 0) {
        if (handleJumpToNextWaiting(st)) {
          event.preventDefault();
          return;
        }
      }

      if (handleNavHistoryKey(event, st)) {
        event.preventDefault();
        return;
      }
      if (handleScopeStepUpShortcut(event, st)) {
        event.preventDefault();
        return;
      }
      if (handleCustomNavShortcut(event, st)) {
        event.preventDefault();
        return;
      }

      if (event.key === "Escape" && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
        if (modalOpen() || st.overlayModalCount > 0) return;
        if (st.allPlacesOpen) { event.preventDefault(); st.closeAllPlaces(); return; }
        if (st.sidebarDrawerOpen) { event.preventDefault(); st.setSidebarDrawerOpen(false); return; }
        if (st.browserFindOpen) { event.preventDefault(); st.setBrowserFindOpen(false); return; }
        const activeSplit = activeSplitGroupOf(st);
        if (activeSplit) {
          if (activeSplit.left.kind === "picker") { event.preventDefault(); st.closeSplitPane(activeSplit.id, "left"); return; }
          if (activeSplit.right.kind === "picker") { event.preventDefault(); st.closeSplitPane(activeSplit.id, "right"); return; }
        }
        return;
      }

      // Global MRU ping-pong (`Ctrl+Tab` / `Ctrl+Shift+Tab`).
      if (event.ctrlKey && !event.metaKey && !event.altKey && event.key === "Tab") {
        if (st.mode !== "live" || modalOpen() || st.overlayModalCount > 0) return;
        event.preventDefault();
        const delta: 1 | -1 = event.shiftKey ? -1 : 1;
        if (!st.cycleRecentLocation(delta)) {
          if (st.section === "browser") st.cycleBrowserTab(delta);
          else if (st.section === "agents") st.cycleChatTab(delta);
        }
        return;
      }

      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (isCopyUrlShortcut(event, macKeys)) {
        if (!event.repeat && handleCopyUrlShortcut(st)) event.preventDefault();
        return;
      }
      if (key === "\\" && !event.shiftKey) {
        if (st.mode !== "live" || modalOpen()) return;
        event.preventDefault();
        toggleSidebarFromShell();
        return;
      }
      if ((key === "\\" || key === "|") && event.shiftKey) {
        if (st.mode !== "live" || modalOpen() || st.overlayModalCount > 0) return;
        event.preventDefault();
        st.openSplitPicker();
        return;
      }
      if (key === "p" && !event.shiftKey) {
        event.preventDefault();
        if (st.mode === "live") {
          st.closeAllPlaces();
          st.setSidebarDrawerOpen(false);
          setPalette((value) => !value);
        }
        return;
      }
      if (key === "j" && !event.shiftKey && !getDesktopBridge()?.pointAsk) {
        event.preventDefault();
        if (!toggleActiveAskSplit(st)) st.navigate("agents");
        return;
      }
      if (key === ",") {
        if (st.mode !== "live" || modalOpen()) return;
        event.preventDefault();
        st.openSettings();
        return;
      }
      if (handleBrowserShortcut(key, st, event.shiftKey)) {
        event.preventDefault();
        return;
      }
      if (handleSectionNumberShortcut(key, st)) {
        event.preventDefault();
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, []);

  useEffect(() => {
    getDesktopBridge()?.setNavShortcuts?.(Object.values(navShortcuts));
  }, [navShortcuts]);

  useEffect(() => {
    return getDesktopBridge()?.onShortcut?.(({ kind, chorded, ...shortcut }) => {
      if (chorded) navDoubleTap.markChorded();
      window.dispatchEvent(new KeyboardEvent(kind === "keyup" ? "keyup" : "keydown", { ...shortcut, bubbles: true, cancelable: true }));
    });
  }, []);

  useEffect(() => {
    const dictation = getDesktopBridge()?.dictation;
    if (!dictation || mode !== "live") return;
    void syncDictationShortcut().finally(() => { void syncPointAsk(); });
    const unsubToggle = dictation.onToggle(({ appName, action }) => { void handleDictationHotkey(action, { appName }); });
    const unsubCancel = dictation.onCancel(() => { void cancelDictation(); });
    const unsubSelectMic = dictation.onSelectMic?.(({ deviceId }) => { void switchDictationMic(deviceId); });
    const unsubRequestMics = dictation.onRequestMics?.(() => { void refreshDictationMics(); });
    return () => { unsubToggle(); unsubCancel(); unsubSelectMic?.(); unsubRequestMics?.(); };
  }, [mode, session]);

  useEffect(() => installDeepLinkBridge(), []);

  useEffect(() => installArdiaApp(), []);

  useEffect(() => {
    if (!getDesktopBridge()?.pointAsk) return;
    const uninstall = installPointAskBridge();
    void syncPointAsk();
    const unsubStore = useHelmStore.subscribe((state, prev) => {
      if (state.roles !== prev.roles || state.defaultRoleId !== prev.defaultRoleId) void syncPointAsk();
    });
    const unsubTheme = useThemePref.subscribe((state, prev) => { if (state.theme !== prev.theme) void syncPointAsk(); });
    return () => { uninstall(); unsubStore(); unsubTheme(); };
  }, []);

  useEffect(() => {
    const perms = getDesktopBridge()?.permissions;
    if (!perms?.onOsBlocked) return;
    return perms.onOsBlocked((entry) => { useHelmStore.getState().notify(`${entry.reason}`); });
  }, []);

  useEffect(() => {
    const clips = getDesktopBridge()?.clips;
    if (!clips?.onHudCommand || mode !== "live") return;
    return clips.onHudCommand(({ action }) => {
      if (action === "shortcut-toggle") useHelmStore.getState().navigate("clips");
    });
  }, [mode]);

  useEffect(() => {
    if (mode !== "live" || !pendingHubOnboarding()) return;
    const { callSystem, notify } = useHelmStore.getState();
    void applyPendingHubOnboarding(callSystem).then((status) => {
      if (!status) return;
      notify(status.connected
        ? `Connected to Helm Hub${status.identity ? ` as ${status.identity.name}` : ""}`
        : `Helm Hub saved${status.error ? ` · ${status.error}` : ""}. Check Settings → Helm Hub.`);
    }, (error) => notify(`Helm Hub setup failed: ${errorText(error)}. Finish it in Settings → Helm Hub.`));
  }, [mode, session]);

  useEffect(() => {
    if (mode !== "live") return;
    return startSlackSessionSync();
  }, [mode, session]);

  // Periodic chat auto-tidy (removes shipped/archived task chats & idle unactioned chats from sidebar; keeps them in History).
  useEffect(() => {
    if (mode !== "live") return;
    const sweep = () => { useHelmStore.getState().tidyIdleChats(); };
    const initialTimer = window.setTimeout(sweep, 3_000);
    const interval = window.setInterval(sweep, 60_000);
    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(interval);
    };
  }, [mode, session]);

  useEffect(() => {
    getDesktopBridge()?.setAppBadge?.(mode === "live" ? count : 0);
  }, [mode, count]);

  useEffect(() => {
    if (!notices.length) return;
    const timer = setTimeout(dismissNotice, 5000);
    return () => clearTimeout(timer);
  }, [notices, dismissNotice]);

  const newTask = useCallback(() => { navigate("board"); setFocus((value) => value + 1); }, [navigate]);
  const openPalette = useCallback(() => {
    closeAllPlaces();
    setSidebarDrawerOpen(false);
    setPalette(true);
  }, [closeAllPlaces, setSidebarDrawerOpen]);
  const jumpToNextWaiting = useCallback(() => {
    handleJumpToNextWaiting(useHelmStore.getState());
  }, []);
  const keepSidebarOpen = useCallback(() => {
    setSidebarAutoHiddenForAsk(false);
    useSidebarPrefs.getState().setSidebarCollapsed(false);
    setSidebarDrawerOpen(false);
  }, [setSidebarAutoHiddenForAsk, setSidebarDrawerOpen]);
  const hideSidebar = useCallback(() => {
    setSidebarAutoHiddenForAsk(false);
    useSidebarPrefs.getState().setSidebarCollapsed(true);
  }, [setSidebarAutoHiddenForAsk]);

  const dialog = notices.length > 0 ? [...document.querySelectorAll("dialog[open]")].at(-1) : undefined;
  const placement = toastPlacement({ native: nativeVisible, dialogOpen: !!dialog, sidebarVisible });
  const toast = notices.length > 0 && createPortal(
    <Toast text={notices[0]!} action={noticeActions[0]} placement={mode === "live" ? placement : "center"} onDismiss={dismissNotice} />,
    dialog ?? document.body,
  );

  if (mode !== "live") return <>
    <ConnectPodScreen />
    <WindowControls height={48} />
    {toast}
  </>;

  const currentPlatform = desktopPlatform();
  const showMacTrafficLights = currentPlatform === "mac" && !windowFullScreen;

  return <div className="relative flex h-full flex-col bg-canvas" style={{ ["--wc-pad" as string]: currentPlatform === "desktop" ? "100px" : "0px" }}>
    <TopPlacesBar
      showMacTrafficLights={showMacTrafficLights}
      onOpenPalette={openPalette}
      onJumpWaiting={jumpToNextWaiting}
    />
    <div className="relative flex min-h-0 flex-1 flex-row">
      {sidebarVisible && (
        <>
          <aside
            ref={sidebarRef}
            data-app-sidebar
            data-sidebar-collapsed="false"
            style={{ width: sidebarPane.size }}
            className="relative z-20 flex min-h-0 shrink-0 flex-col overflow-hidden border-r border-line bg-rail"
          >
            <WorkSidebarContent
              mode="docked"
              onHideSidebar={hideSidebar}
            />
          </aside>
          <ResizeHandle
            orientation="vertical"
            edge="end"
            size={sidebarPane.size}
            min={180}
            max={360}
            defaultSize={240}
            onResize={sidebarPane.setSize}
            onReset={sidebarPane.reset}
            onDraggingChange={sidebarPane.setDragging}
            label="Resize sidebar"
          />
        </>
      )}
      <main ref={mainRef} className="relative flex min-h-0 min-w-0 flex-1 flex-col" key={session}>
        <Suspense fallback={<div className="grid flex-1 place-items-center"><Spinner /></div>}>
          {poppedOutSection ? <PoppedOutPlaceholder target={{ kind: "section", section: poppedOutSection, key: `section:${poppedOutSection}` }} />
            : showMainSplitStage && activeSplit ? <SplitStage group={activeSplit} />
            : section === "board" ? <BoardView addFocus={focus} /> : section === "browser" || section === "app" ? <BrowserView />
            : section === "agents" ? <AgentsView />
            : section === "apps" ? <AppsView />
            : section === "clips" ? <ClipsView /> : <SettingsView />}
        </Suspense>
      </main>
    </div>
    <AllPlacesPopover showMacTrafficLights={showMacTrafficLights} />
    <TabsChatsDrawer onKeepOpen={keepSidebarOpen} />
    <ChatHistoryModal />
    <WindowControls height={48} />
    {palette && <CommandPalette close={() => setPalette(false)} newTask={newTask} />}
    <ProjectModal />
    <WebAppModal />
    <NavShortcutModal />
    {toast}
  </div>;
}
