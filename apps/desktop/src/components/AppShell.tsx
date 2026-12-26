import { lazy, Suspense, useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import {
  ArrowDownToLine, ArrowUpFromLine, Blocks, ChevronLeft, ChevronRight, Download, Globe, LayoutGrid, Minus, MoonStar, PanelLeftClose, Pin, Search, Settings2, Sparkles, Square, Video, X,
  type LucideIcon,
} from "lucide-react";
import { isQuietTime, isUpdateActive } from "@helm/protocol";
import { desktopPlatform, getDesktopBridge, type HelmDesktopBridge } from "../lib/desktop-bridge";
import { startActivityTracking } from "../lib/activity-sharing";
import { startMeshTabsPublishing } from "../lib/mesh-tabs-publisher";
import { cancelDictation, handleDictationHotkey, refreshDictationMics, switchDictationMic, syncDictationShortcut } from "../lib/dictation-recorder";
import { installPointAskBridge, startPointAsk, syncPointAsk } from "../lib/point-ask";
import { subscribePointAskStorage, usePointAskPref, type PointAskConfig } from "../lib/point-context";
import { installDeepLinkBridge } from "../lib/deep-links";
import { startSlackSessionSync } from "../lib/slack-session";
import { canUpdateClient } from "../lib/desktop-updates";
import { applyPendingHubOnboarding, pendingHubOnboarding } from "../lib/hub";
import { useAutocorrectPreference } from "../lib/input-prefs";
import { useDeveloperModeEffect } from "../lib/dev-mode";
import { activePodName } from "../lib/pod-config";
import { useThemeEffect, useThemePref } from "../lib/theme";
import { anyAgentWaiting, anyTaskWaiting, dockBadgeCount } from "../lib/attention";
import { copyableTabUrl, focusAddressBar, isCopyUrlShortcut } from "../lib/browser";
import { resolveSidebarItems } from "../lib/sidebar-order";
import { isSidebarVisible, useSidebarPrefs, useSidebarPrefsEffect } from "../lib/sidebar-prefs";
import {
  isScopeStepUpShortcut, navDoubleTap, navModifierHeldAfter, navModifierKey, resolveScopedNumber, type NavDoubleTapKeyEvent,
} from "../lib/nav-scope";
import {
  activateNavShortcutTarget, findNavShortcutTarget, formatNavShortcut, isNavShortcutRecording, navShortcutKeyForSection, type NavShortcutSectionId,
} from "../lib/nav-shortcuts";
import { formatAcceleratorLabel, type KeyEventLike } from "../lib/shortcut-recorder";
import {
  navHistoryKey, navKeyScope, navMouseButton, navShortcutLabel, resolveNavScope, type NavDirection, type NavKeyInput, type NavScope,
} from "../lib/nav-history";
import {
  errorText, navButtonState, navTab, shownElsewhere, startNavHistoryTracking, useHelmStore, type HelmState, type NavButtonState, type Section, partNames,
} from "../store/useHelmStore";
import { isPopoutSection, popoutKeyForApp, popoutKeyForSection, type PopoutKey, type PopoutSectionId } from "../lib/popout";
import { BoardView } from "../views/BoardView";
import { CommandPalette } from "./CommandPalette";
import { ProjectModal } from "./ProjectPicker";
import {
  AgentsNav, anchorOf, NavScopeFrame, PopoutMenuItem, PoppedOutMark, PrimaryNav, ShortcutMenuItem, SidebarMenu, SidebarPopoutButton, useSidebarMenuDismiss, type MenuAnchor,
} from "./SidebarNav";
import { PoppedOutPlaceholder } from "./PoppedOutPlaceholder";
import { ResizeHandle, useResizablePane } from "./ResizeHandle";
import { NavShortcutModal } from "./ShortcutRecorder";
import { WebAppModal } from "./WebAppModal";
import { ConnectPodScreen } from "./ConnectPodScreen";
import { chatPaneForTyping } from "../lib/chat-focus";
import { activeSyncs, etaText, isEditing, modKey as mod, syncCounts, syncPeerName, syncPillText } from "../lib/presentation";
import { cx, Dot, Kbd, ProgressBar, Spinner, useAction } from "./ui";

const AgentsView = lazy(() => import("../views/AgentsView").then((module) => ({ default: module.AgentsView })));
const SettingsView = lazy(() => import("../views/SettingsView").then((module) => ({ default: module.SettingsView })));
const BrowserView = lazy(() => import("../views/BrowserView").then((module) => ({ default: module.BrowserView })));
const AppsView = lazy(() => import("../views/AppsView").then((module) => ({ default: module.AppsView })));
const ClipsView = lazy(() => import("../views/ClipsView").then((module) => ({ default: module.ClipsView })));


/**
 * Primary nav (⌘1…⌘3). Agents and Sites (Web Apps) have their own sidebar sections; Memory sits beside Settings.
 * `apps` is the Apps section (Studio Apps, Scripted apps and Automations) on ⌘3.
 */
export const sections = [
  { id: "browser", label: "Browser", icon: Globe },
  { id: "board", label: "Board", icon: LayoutGrid },
  { id: "apps", label: "Apps", icon: Blocks },
] as const satisfies readonly { id: Section; label: string; icon: LucideIcon }[];

const platform = desktopPlatform();
/** ⌘-based shortcuts on macOS (Helm Desktop, or a Mac browser in web mode); Ctrl-based elsewhere. */
export const macKeys = platform === "mac" || (platform === "web" && typeof navigator !== "undefined" && /mac/i.test(navigator.platform));

/** Collapsed sidebar icon rail width: 84px on macOS windowed (symmetrically frames x: 16..70 traffic lights), 56px elsewhere / fullscreen. */
export const SIDEBAR_RAIL_WIDTH_MAC = 84;
export const SIDEBAR_RAIL_WIDTH_DEFAULT = 56;
export const SIDEBAR_HOVER_OPEN_MS = 260;
export const SIDEBAR_HOVER_CLOSE_MS = 220;
export const SIDEBAR_HOVER_PRECAPTURE_MS = 60;
export const SIDEBAR_OVERLAY_CLOSE_MS = 240;

export function collapsedRailWidth(currentPlatform: "mac" | "desktop" | "web" = desktopPlatform(), fullScreen = false): number {
  return currentPlatform === "mac" && !fullScreen ? SIDEBAR_RAIL_WIDTH_MAC : SIDEBAR_RAIL_WIDTH_DEFAULT;
}

/** Minimize / Maximize / Close for the frameless window on Windows / Linux, centred on the top bar (`height` px). */
export function WindowControls({ height = 52 }: { height?: number } = {}) {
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

function NavItem({ icon: Icon, label, active, collapsed = false, count, waiting, shortcut, sectionId, popoutKey, railAttr, onClick }: {
  icon: LucideIcon; label: string; active: boolean; collapsed?: boolean; count?: number; waiting?: boolean; shortcut?: string; sectionId?: NavShortcutSectionId; popoutKey?: PopoutKey; railAttr?: "clips" | "settings"; onClick: () => void;
}) {
  const { roomForPopout, customShortcut } = useHelmStore(useShallow((state) => ({
    roomForPopout: !!popoutKey && (!!state.nativeBrowser || !!getDesktopBridge()?.popout) && !state.navModHeld,
    customShortcut: sectionId ? formatNavShortcut(state.navShortcuts[navShortcutKeyForSection(sectionId)], macKeys) : undefined,
  })));
  const [menu, setMenu] = useState<MenuAnchor>();
  const menuRef = useRef<HTMLDivElement>(null);
  const closeMenu = useCallback(() => setMenu(undefined), []);
  useSidebarMenuDismiss(!!menu, closeMenu, menuRef);
  const displayShortcut = customShortcut ?? shortcut;
  return <div className="group relative flex items-center rounded-md" data-nav-item={popoutKey}
    onContextMenu={sectionId ? (event) => { event.preventDefault(); setMenu(anchorOf(event.currentTarget)); } : undefined}>
    <button type="button" data-no-drag onClick={onClick} aria-current={active ? "page" : undefined} aria-label={label}
      data-rail-clips={railAttr === "clips" ? true : undefined}
      data-rail-settings={railAttr === "settings" ? true : undefined}
      title={`${label}${displayShortcut ? `  ${displayShortcut}` : ""}${sectionId ? "\nRight-click for options" : ""}`}
      className={cx("no-drag group flex h-[30px] w-full items-center gap-2.5 overflow-hidden rounded-md pl-[var(--sidebar-row-pl,10px)] pr-2 text-[13px] font-medium whitespace-nowrap transition-[padding-left,background-color,color] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
        !collapsed && roomForPopout && "group-hover:pr-7",
        active ? "bg-active text-fg shadow-[0_1px_0_rgb(255_255_255/0.03)_inset]" : "text-fg-2 hover:bg-hover hover:text-fg")}>
      <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
        <Icon size={15} strokeWidth={active ? 2 : 1.75} className={active ? "text-fg" : "text-fg-3 group-hover:text-fg-2"} />
        {collapsed && waiting && <span className="pointer-events-none absolute -top-0.5 -right-1 size-2 rounded-full bg-warn ring-2 ring-rail" role="img" aria-label="Something here needs your input" />}
      </span>
      <span className={cx("flex-1 text-left transition-opacity duration-150", collapsed && "pointer-events-none opacity-0")}>{label}</span>
      {!collapsed && popoutKey && <PoppedOutMark popoutKey={popoutKey} />}
      {!collapsed && waiting && <span className="size-1.5 shrink-0 rounded-full bg-warn" role="img" aria-label="Something here needs your input" />}
      {!collapsed && !!count && <span className="tnum min-w-[18px] rounded-[5px] bg-info-soft px-1 text-center text-2xs font-semibold text-info">{count}</span>}
    </button>
    {!collapsed && popoutKey && <div className="absolute right-1.5 flex items-center gap-0.5"><SidebarPopoutButton popoutKey={popoutKey} label={label} /></div>}
    {menu && sectionId && <SidebarMenu ref={menuRef} anchor={menu} label={`${label} options`}>
      <ShortcutMenuItem target={navShortcutKeyForSection(sectionId)} label={label} onPicked={closeMenu} />
      {popoutKey && <PopoutMenuItem popoutKey={popoutKey} onPicked={closeMenu} />}
    </SidebarMenu>}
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
  return <div className="shrink-0 px-2.5 pb-2">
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

function UpdatePill({ collapsed = false }: { collapsed?: boolean } = {}) {
  const status = useHelmStore((state) => state.updateStatus);
  const clientUpdating = useHelmStore((state) => state.clientUpdating);
  const clientProgress = useHelmStore((state) => state.clientUpdateProgress);
  const openUpdates = useHelmStore((state) => state.openUpdates);
  if (!status) return null;
  const busy = status.pods.some((pod) => isUpdateActive(pod.phase));
  const available = status.pods.some((pod) => pod.updateAvailable) || status.clients.some((client) => canUpdateClient(status, client));
  if (!busy && !clientUpdating && !available) return null;
  const clientLabel = clientProgress?.phase === "verifying"
    ? "Verifying update…"
    : clientProgress?.phase === "installing"
      ? "Installing update…"
      : clientProgress?.phase === "restarting"
        ? "Relaunching…"
        : clientProgress?.progressPercent !== undefined
          ? `Updating Desktop · ${clientProgress.progressPercent}%`
          : "Updating Helm Desktop…";
  const title = busy ? "Updating mesh…" : clientUpdating ? clientLabel : `Update ${status.releaseTag ?? `v${status.latestVersion}`} available`;
  return <div className="shrink-0 px-2.5 pb-2">
    <button type="button" data-no-drag onClick={openUpdates} title={`${title}\nOpen Settings → Updates`} aria-label={`${title}. Open Settings, Updates.`}
      className={cx("no-drag flex w-full flex-col justify-center gap-1.5 overflow-hidden rounded-lg border border-line bg-surface pl-[var(--sidebar-row-pl,10px)] pr-2.5 text-left text-xs font-medium whitespace-nowrap text-fg-2 transition-[padding-left,border-color,background-color] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] hover:border-line-2 hover:bg-hover motion-reduce:transition-none",
        clientUpdating ? "h-[46px] py-2" : "h-[34px]")}>
      <span className="flex w-full items-center gap-2">
        <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
          <Download size={13} className={cx("shrink-0 text-fg-3", (busy || clientUpdating) && "animate-pulse")} />
        </span>
        <span className={cx("truncate tnum transition-opacity duration-150", collapsed && "pointer-events-none opacity-0")}>{title}</span>
      </span>
      {clientUpdating && !collapsed && <ProgressBar percent={clientProgress?.progressPercent} label={clientProgress?.detail ?? clientLabel} />}
    </button>
  </div>;
}

/** Whether a native tab view is on screen in the main window (not handed to a pop-out window, no modal hiding it). */
export function mainNativeVisible(state: HelmState): boolean {
  if (!state.nativeBrowser || state.overlayModalCount > 0) return false;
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

/** Compact display label for the Ask Helm sidebar shortcut (`⌘J` on macOS, `Ctrl+J` elsewhere). */
export function askHelmShortcutLabel(config: Pick<PointAskConfig, "enabled" | "shortcut">, mac = macKeys): string | undefined {
  if (!config.enabled || !config.shortcut.trim()) return undefined;
  const formatted = formatAcceleratorLabel(config.shortcut, mac);
  if (!formatted || formatted === "Not set") return undefined;
  return mac ? formatted.replace(/([⌘⌥⇧⌃])\s+/g, "$1") : formatted.replace(/\s*\+\s*/g, "+");
}

/** Visible navigable buttons inside the sidebar (Workspace items, sub-tabs, Chat, Projects, bottom nav), excluding icon action buttons and context menus. */
export function getSidebarNavButtons(aside: Element | null): HTMLButtonElement[] {
  if (!aside) return [];
  const regions = aside.querySelectorAll("[data-sidebar-nav-region]");
  const roots: Element[] = regions.length > 0 ? [...regions] : [aside];
  const out: HTMLButtonElement[] = [];
  for (const root of roots) {
    for (const button of root.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")) {
      if (button.classList.contains("icon-btn")) continue;
      if (button.closest("[data-sidebar-menu], [role='menu']")) continue;
      out.push(button);
    }
  }
  return out;
}

/** Move DOM focus to the active sidebar nav button (or the first visible nav button if none is marked `aria-current="page"`). */
export function focusActiveSidebarNavButton(aside: Element | null): HTMLButtonElement | undefined {
  const buttons = getSidebarNavButtons(aside);
  const target = buttons.find((button) => button.getAttribute("aria-current") === "page") ?? buttons[0];
  target?.focus();
  return target;
}

/** Refocus the visible native tab (if any) and blur any sidebar button after exiting sidebar focus. */
function returnFocusToContent(): void {
  if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement && document.activeElement.closest("[data-app-sidebar]")) {
    document.activeElement.blur();
  }
  const latest = useHelmStore.getState();
  if (mainNativeVisible(latest)) {
    const tab = navTab(latest);
    if (tab) latest.nativeBrowser?.focusTab?.(tab.tabId);
  }
}

/** Toggle the sidebar open/collapsed (`⌘\` / top-left button). If currently peek-open while collapsed, pins it open. */
export function toggleSidebarFromShell(): void {
  const store = useHelmStore.getState();
  const prefs = useSidebarPrefs.getState();
  if (prefs.collapsed && store.sidebarPeekOpen) {
    store.pinSidebarOpen();
    return;
  }
  const nextCollapsed = !prefs.collapsed;
  prefs.setSidebarCollapsed(nextCollapsed);
  if (store.sidebarFocused || store.sidebarPeekOpen) {
    store.closeSidebarFocus({ restoreScope: true, refocusTab: nextCollapsed });
  }
}

/** Keyboard roving focus (`ArrowUp`/`ArrowDown`/`Home`/`End`) and activation (`Enter`/`Space`) inside the focused sidebar. */
export function handleSidebarNavigationKey(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "target">,
  state: HelmState,
  aside: Element | null,
): boolean {
  if (!state.sidebarFocused || state.mode !== "live" || modalOpen() || state.overlayModalCount > 0) return false;
  if (event.metaKey || event.ctrlKey || event.altKey || isEditing(event.target)) return false;
  if (typeof document !== "undefined" && document.querySelector("[data-sidebar-menu]")) return false;
  const buttons = getSidebarNavButtons(aside);
  if (!buttons.length) return false;
  const active = typeof document !== "undefined" ? document.activeElement : null;
  const idx = active ? buttons.indexOf(active as HTMLButtonElement) : -1;
  if (event.key === "ArrowDown") {
    buttons[idx < 0 ? 0 : (idx + 1) % buttons.length]!.focus();
    return true;
  }
  if (event.key === "ArrowUp") {
    buttons[idx < 0 ? buttons.length - 1 : (idx - 1 + buttons.length) % buttons.length]!.focus();
    return true;
  }
  if (event.key === "Home") {
    buttons[0]!.focus();
    return true;
  }
  if (event.key === "End") {
    buttons[buttons.length - 1]!.focus();
    return true;
  }
  if (event.key === "Enter" || event.key === " ") {
    const target = idx >= 0 ? buttons[idx]! : undefined;
    if (!target) return false;
    target.click();
    const after = useHelmStore.getState();
    if (after.sidebarFocused || after.sidebarPeekOpen) {
      after.closeSidebarFocus({ restoreScope: false, refocusTab: false });
    }
    returnFocusToContent();
    return true;
  }
  return false;
}

/**
 * `sidebar`: docked in the sidebar rail (a native tab covers the page area). `top`: over a pop-out window's header strip,
 * which has no sidebar and whose native tab sits right below the header. `center`: bottom-center over the page.
 */
export type ToastPlacement = "sidebar" | "center" | "top";

export function Toast({ text, placement, onDismiss }: { text: string; placement: ToastPlacement; onDismiss: () => void }) {
  return <div role="status" data-toast-dock={placement}
    className={cx("fixed z-[100] flex items-center gap-3 rounded-lg border border-line-2 bg-raised py-2 pr-2 pl-3.5 text-fg shadow-pop animate-pop-in",
      placement === "sidebar" ? "bottom-[76px] left-2.5 w-[208px] items-start gap-2 pl-3 text-xs"
        : placement === "top" ? "top-1.5 left-1/2 max-w-[min(520px,calc(100vw-32px))] -translate-x-1/2 py-1.5 text-xs"
          : "bottom-5 left-1/2 max-w-[min(520px,calc(100vw-32px))] -translate-x-1/2 text-sm")}>
    <span className={cx("min-w-0 flex-1", placement === "sidebar" && "pt-0.5 break-words")}>{text}</span>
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

/**
 * ⇧⌘C / Ctrl+Shift+C with the shell focused: copy the visible Web App / Browser tab's URL (with a toast).
 * Other sections have no page on screen, so the clipboard is left alone (never a hidden tab's URL).
 * A focused native page handles this in the main process instead (`BrowserManager.copyTabUrl`), without moving focus.
 */
export function handleCopyUrlShortcut(state: HelmState): boolean {
  if (state.mode !== "live") return false;
  // `navTab`: the page this window shows (never a tab another window shows, nor one behind a placeholder).
  const url = copyableTabUrl(navTab(state)?.url);
  if (!url) return false;
  void copyUrl(url);
  return true;
}

/**
 * Hierarchical ⌘1…⌘9 navigation (see `lib/nav-scope.ts`).
 *
 * Locked onto a multi-tab Web App / Browser (`"item"` scope), the number selects that item's n-th tab in
 * sidebar order — and a number past its last tab does nothing (strict lock; ⌘Esc steps up first). Locked onto
 * Chat, ⌘1 opens the main thread and ⌘2… the recent chats nested under `Chat`, top to bottom.
 * In `"global"` scope it follows the user's exact top-to-bottom sidebar order (Web Apps + Browser /
 * Board / Apps in their custom order, followed by Chat). Landing on a Web App / Browser / Chat does not
 * lock onto its tabs right away: the lock waits until ⌘ / Ctrl is released and `SCOPE_LOCK_DEBOUNCE_MS`
 * passes without another jump, so holding ⌘ and tapping 1 → 2 → 3… zips past multi-tab items.
 */
export function handleSectionNumberShortcut(key: string, state: HelmState): boolean {
  if (state.mode !== "live" || (typeof document !== "undefined" && document.querySelector("dialog[open]"))) return false;
  const index = Number(key) - 1;
  if (!Number.isInteger(index) || index < 0 || index > 8) return false;
  const scoped = resolveScopedNumber(key, state);
  if (scoped === "noop") return true;
  if (scoped) {
    if (scoped.kind === "draft") state.startNewChat();
    else if (scoped.kind === "thread") state.openThread(scoped.thread.id);
    else if (scoped.tab.appId) state.openWebApp(scoped.tab.appId, scoped.tab.tabId);
    else {
      state.openBrowser(scoped.tab.tabId);
      void state.updateBrowserTab({ tabId: scoped.tab.tabId, active: true }).catch(() => {});
    }
    return true;
  }
  const wasSidebarFocused = state.sidebarFocused || state.sidebarPeekOpen;
  const primary = resolveSidebarItems(state.webApps, state.sidebarOrder);
  if (index < primary.length) {
    const target = primary[index]!;
    if (target.kind === "app") state.openWebApp(target.app.id);
    else if (target.sectionId === "browser") state.openBrowser();
    else state.navigate(target.sectionId);
    if (target.kind === "app" || target.sectionId === "browser") state.requestNavScopeLock();
    if (wasSidebarFocused) {
      if (useHelmStore.getState().sidebarFocused || useHelmStore.getState().sidebarPeekOpen) {
        state.closeSidebarFocus({ restoreScope: false, refocusTab: false });
      }
      returnFocusToContent();
    }
    return true;
  }
  if (index === primary.length) {
    state.openChat();
    state.requestNavScopeLock();
    if (wasSidebarFocused) {
      if (useHelmStore.getState().sidebarFocused || useHelmStore.getState().sidebarPeekOpen) {
        state.closeSidebarFocus({ restoreScope: false, refocusTab: false });
      }
      returnFocusToContent();
    }
    return true;
  }
  return false;
}

/**
 * ⌘Escape (macOS) / Ctrl+Escape (elsewhere): step ⌘1–9 up from a locked Web App / Browser to the global
 * sidebar. Plain Escape never matches, so pages, modals, Find and the Command Palette keep it.
 */
export function handleScopeStepUpShortcut(event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey?: boolean }, state: HelmState, mac = macKeys): boolean {
  if (state.mode !== "live" || !isScopeStepUpShortcut(event, mac)) return false;
  navDoubleTap.cancel();
  state.setNavScope("global");
  return true;
}

const modalOpen = () => typeof document !== "undefined" && !!document.querySelector("dialog[open]");

/**
 * User-assigned per-screen / per-app shortcuts (see `lib/nav-shortcuts.ts`).
 * Jumps directly to the bound Web App, core screen, or project from anywhere in Helm, bypassing `navScope` lock.
 */
export function handleCustomNavShortcut(event: KeyEventLike & { repeat?: boolean }, state: HelmState, mac = macKeys): boolean {
  if (state.mode !== "live" || event.repeat || isNavShortcutRecording() || modalOpen() || state.overlayModalCount > 0) return false;
  const target = findNavShortcutTarget(state.navShortcuts, event, mac);
  if (!target) return false;
  return activateNavShortcutTarget(target, state);
}

/**
 * Track whether the ⌘1–9 modifier (⌘ on macOS, Ctrl elsewhere) is held, for the sidebar's keycaps and the
 * debounced lock, and detect double-tap ⌘ / Ctrl. Fed by the shell's own key events and by native tabs' forwarded
 * modifier presses / releases. Returns true for a bare modifier key (nothing else to handle).
 *
 * The double-tap fires on the 2nd press, with the modifier still held: entering sidebar focus peek-expands a
 * collapsed sidebar, focuses the shell + active sidebar item, and steps ⌘1–9 to global Workspace items; a
 * second double-tap closes sidebar focus & peek and restores tab scope + native tab focus.
 */
export function trackNavModifier(event: NavDoubleTapKeyEvent, state: HelmState, mac = macKeys): boolean {
  state.setNavModHeld(navModifierHeldAfter(event, mac));
  if (navDoubleTap.handle(event, mac) && state.mode === "live" && !modalOpen()) {
    if (state.sidebarFocused) {
      state.closeSidebarFocus();
    } else {
      state.openSidebarFocus();
    }
  }
  return event.key === navModifierKey(mac);
}

/**
 * The shell's `blur` while a native Web App / Browser tab is on screen usually means focus moved *into* that tab
 * (⌘1 onto Slack with ⌘ still down), not that the window lost focus — the tab's own ⌘ release is forwarded, and
 * the main process forwards a release when the OS window really blurs. Everywhere else a shell blur releases ⌘.
 */
export function shellBlurKeepsNavModifier(state: Pick<HelmState, "nativeBrowser" | "section" | "overlayModalCount">): boolean {
  return !!state.nativeBrowser && (state.section === "browser" || state.section === "app") && state.overlayModalCount === 0;
}

/**
 * Chrome-style browser shortcuts (also replayed from a focused native page):
 * ⌘T new tab (or sub-tab), ⇧⌘T reopen closed tab, ⌘W close tab, ⌘L address bar, ⌘R / ⇧⌘R reload,
 * ⌘[ / ⌘] back / forward, ⌘F find in page, ⌘D bookmark page, ⇧⌘B bookmarks bar, ⌘Y history,
 * ⇧⌘J downloads, ⌘+/⌘-/⌘0 page zoom.
 */
export function handleBrowserShortcut(key: string, state: HelmState, shift = false): boolean {
  if (state.mode !== "live" || (typeof document !== "undefined" && document.querySelector("dialog[open]")) || state.overlayModalCount > 0) return false;
  // The page on screen in THIS window: a Web App / Browser popped out of the main window is driven from its own window.
  const tab = navTab(state);
  const fail = (error: unknown) => state.notify(errorText(error));
  if (key === "t" && shift) {
    void state.reopenClosedBrowserTab().catch(fail);
    return true;
  }
  if (key === "t" && !shift) {
    if (state.section === "agents") {
      state.startNewChat();
      return true;
    }
    if (state.section === "app" && state.activeAppId) {
      void state.newWebAppTab(state.activeAppId).catch(fail);
      return true;
    }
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
    }
    if (platform === "mac") {
      void getDesktopBridge()?.window.close().catch(fail);
      return true;
    }
    return false;
  }
  if (!tab) return false;
  if (key === "f" && !shift) {
    state.setBrowserFindOpen(true);
    return true;
  }
  if (key === "d" && !shift && state.section === "browser") {
    void state.toggleCurrentBookmark(tab).catch(fail);
    return true;
  }
  if (key === "=" || key === "+") {
    void state.setTabZoom(tab.tabId, "in").catch(fail);
    return true;
  }
  if (key === "-") {
    void state.setTabZoom(tab.tabId, "out").catch(fail);
    return true;
  }
  if (key === "0") {
    void state.setTabZoom(tab.tabId, "reset").catch(fail);
    return true;
  }
  if (key === "l" && !shift) {
    // Browser and Web Apps share the Address Bar (⇧⌘C copies the URL).
    focusAddressBar();
    return true;
  }
  if (key === "r") {
    void state.navigateBrowserTab({ tabId: tab.tabId, action: shift ? "hard-reload" : "reload" }).catch(fail);
    return true;
  }
  // ⌘[ / ⌘]: always the app stack, never the page's own history (that is ⌘← / ⌘→ and the address bar's ← →).
  if (key === "[" || key === "]") return runNavHistory(key === "[" ? "back" : "forward", state);
  return false;
}

/* ------------------------------------------------------------------------ */
/* Back / Forward: app stack vs. tab history (see `lib/nav-history.ts`)     */
/* ------------------------------------------------------------------------ */

/** Back / Forward only from the live shell with no modal / palette on top. */
function navHistoryAllowed(state: HelmState): boolean {
  return state.mode === "live" && state.overlayModalCount === 0 && !(typeof document !== "undefined" && document.querySelector("dialog[open]"));
}

/**
 * One Back / Forward step in the given scope. True when the input was taken (even if a tab step was a no-op).
 * - `app` (default; sidebar ‹ ›, ⌘[ / ⌘]): Helm's app stack only, never a tab's page history.
 * - `tab`: the page on screen's own history only; nothing left → no-op, never the app stack.
 * - `auto` (⌘← / ⌘→, Alt+← / Alt+→, mouse thumb buttons): `tab` while a Browser / Web App page is on screen, else `app`.
 */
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

/**
 * Back / Forward keys with the shell focused:
 * - ⌘[ / ⌘] (macOS), Ctrl+[ / Ctrl+] (Linux, Windows): the app stack, always — even while typing (like Chrome).
 * - ⌘← / ⌘→ (macOS), Alt+← / Alt+→ (Linux, Windows): contextual — the page on screen's history in the Browser / a
 *   Web App, the app stack on native views. Never in a text field, where they move the caret (Search, Composer,
 *   address bar…), nor when the focused control already handled the key.
 * - BrowserBack / BrowserForward keys: contextual, through the main process, which drops the window's `app-command` twin.
 * Returns true when handled (the caller prevents the default).
 */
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

/**
 * Mouse Back (button 3) / Forward (button 4) on the shell — contextual, like ⌘← / ⌘→. In Helm Desktop it goes
 * through the main process, which drops the window's `app-command` twin of the same press (Windows, Linux) and
 * picks the scope from the tab view actually on screen; in a browser it runs right here.
 */
export function handleNavMouseButton(button: number, state: HelmState, bridge: Pick<HelmDesktopBridge, "navHistory"> | undefined = getDesktopBridge()): boolean {
  const direction = navMouseButton(button);
  if (!direction || !navHistoryAllowed(state)) return false;
  if (bridge?.navHistory) {
    bridge.navHistory.input(direction, "mouse");
    return true;
  }
  return runNavHistory(direction, state, "auto");
}

/** Sidebar tooltip: "Previous view: Board (⌘[)", "Next view (Ctrl+])"… */
export function navButtonTitle(direction: NavDirection, nav: NavButtonState, mac = macKeys): string {
  const name = direction === "back" ? "Previous view" : "Next view";
  const label = direction === "back" ? nav.backLabel : nav.forwardLabel;
  return `${name}${label ? `: ${label}` : ""} (${navShortcutLabel(direction, mac, "app")})`;
}

/**
 * The sidebar header's app-stack ‹ › (beside the macOS traffic lights): a joined segmented capsule with chevrons,
 * so it never reads as the Browser address bar's bare ← → ↻ (tab history).
 */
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
    section: state.section, threadId: state.threadId, activeAppId: state.activeAppId, activeBrowserTabId: state.activeBrowserTabId,
    taskId: state.taskId, settingsTab: state.settingsTab, overlayModalCount: state.overlayModalCount,
    navigate: state.navigate, quiet: state.quiet, mode: state.mode, streamOnline: state.streamOnline, notLoaded: state.notLoaded,
    origin: state.origin, start: state.start, stop: state.stop, session: state.session, notices: state.notices,
    dismissNotice: state.dismissNotice, podName: activePodName(state), openSettings: state.openSettings,
    navShortcuts: state.navShortcuts, navModHeld: state.navModHeld,
    sidebarPeekOpen: state.sidebarPeekOpen, sidebarFocused: state.sidebarFocused,
    closeSidebarFocus: state.closeSidebarFocus, pinSidebarOpen: state.pinSidebarOpen,

    // OS Dock badge: unread active chats, Web App unread counts (e.g. Slack), and pending secret requests.
    count: dockBadgeCount(state),
    // Static amber dots on Agents / Board when something there waits on secure input.
    agentsWaiting: anyAgentWaiting(state),
    boardWaiting: anyTaskWaiting(state, state.tasks),
    // A native tab is on screen: dock the toast in the sidebar (or top bar when collapsed) so WebContentsView can't cover it.
    nativeVisible: mainNativeVisible(state),
    // This section lives in its own pop-out window: show its placeholder here.
    poppedOutSection: poppedOutSectionOf(state),
  })));
  const {
    section, threadId, activeAppId, activeBrowserTabId, taskId, settingsTab, overlayModalCount,
    navigate, quiet, mode, streamOnline, notLoaded, origin, start, stop, session, notices, dismissNotice,
    podName, openSettings, navShortcuts, navModHeld, sidebarPeekOpen, sidebarFocused, closeSidebarFocus, pinSidebarOpen,
    count, agentsWaiting, boardWaiting, nativeVisible, poppedOutSection,
  } = shell;
  const { collapsed: sidebarCollapsed } = useSidebarPrefs(useShallow((state) => ({
    collapsed: state.collapsed,
  })));
  const pointAskConfig = usePointAskPref((state) => state.config);
  const [sidebarHoverOpen, setSidebarHoverOpen] = useState(false);
  const [windowFullScreen, setWindowFullScreen] = useState(false);
  const overlayExpanded = sidebarCollapsed && (sidebarPeekOpen || sidebarHoverOpen);
  const sidebarVisible = isSidebarVisible(sidebarCollapsed, sidebarPeekOpen, sidebarHoverOpen);
  const sidebarPane = useResizablePane("app-sidebar", { defaultSize: 228, min: 180, max: 360 });
  const [palette, setPalette] = useState(false);
  const sidebarRef = useRef<HTMLElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const hoverOpenTimerRef = useRef<number | undefined>(undefined);
  const hoverCloseTimerRef = useRef<number | undefined>(undefined);
  const precaptureTimerRef = useRef<number | undefined>(undefined);
  const overlayCoverCloseTimerRef = useRef<number | undefined>(undefined);
  const instantOverlayReleaseRef = useRef(false);
  const captureSeqRef = useRef(0);
  const capturingTabIdRef = useRef<number | undefined>(undefined);
  const suppressHoverUntilLeaveRef = useRef(false);
  const pointerInsideSidebarRef = useRef(false);
  const sidebarHoverOpenRef = useRef(false);
  sidebarHoverOpenRef.current = sidebarHoverOpen;
  const overlayExpandedRef = useRef(false);
  overlayExpandedRef.current = overlayExpanded;
  const sidebarCollapsedRef = useRef(sidebarCollapsed);
  sidebarCollapsedRef.current = sidebarCollapsed;
  const paletteOpenRef = useRef(palette);
  paletteOpenRef.current = palette;

  useEffect(() => {
    const win = getDesktopBridge()?.window;
    if (!win) return;
    let alive = true;
    void win.isFullScreen?.().then((full) => { if (alive) setWindowFullScreen(Boolean(full)); }).catch(() => {});
    const unsub = win.onFullScreenChange?.((full) => setWindowFullScreen(Boolean(full)));
    return () => { alive = false; unsub?.(); };
  }, []);

  const clearOverlayCoverCloseTimer = useCallback(() => {
    if (overlayCoverCloseTimerRef.current !== undefined) {
      window.clearTimeout(overlayCoverCloseTimerRef.current);
      overlayCoverCloseTimerRef.current = undefined;
    }
  }, []);

  const releaseOverlayCoverNow = useCallback(() => {
    clearOverlayCoverCloseTimer();
    capturingTabIdRef.current = undefined;
    captureSeqRef.current += 1;
    const st = useHelmStore.getState();
    st.setSidebarOverlayCovering(false);
    st.setSidebarOverlaySnapshot(null);
  }, [clearOverlayCoverCloseTimer]);

  const captureActiveTabSnapshot = useCallback(async (): Promise<boolean> => {
    const st = useHelmStore.getState();
    if (!mainNativeVisible(st) || st.sidebarOverlayCovering) return false;
    const tab = navTab(st);
    const capture = st.nativeBrowser?.captureSnapshot;
    if (!tab || !capture) return false;
    if (st.sidebarOverlaySnapshot?.tabId === tab.tabId) return true;
    if (capturingTabIdRef.current === tab.tabId) return false;
    capturingTabIdRef.current = tab.tabId;
    const seq = ++captureSeqRef.current;
    try {
      const url = await Promise.race([
        capture(tab.tabId),
        new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 180)),
      ]);
      if (!url || seq !== captureSeqRef.current) return false;
      if (typeof Image !== "undefined") {
        const img = new Image();
        img.src = url;
        if (typeof img.decode === "function") {
          await Promise.race([
            img.decode().catch(() => {}),
            new Promise<void>((resolve) => window.setTimeout(resolve, 60)),
          ]);
        }
      }
      if (seq !== captureSeqRef.current) return false;
      const latest = useHelmStore.getState();
      if (navTab(latest)?.tabId !== tab.tabId) return false;
      latest.setSidebarOverlaySnapshot({ tabId: tab.tabId, url });
      return true;
    } catch {
      return false;
    } finally {
      if (capturingTabIdRef.current === tab.tabId) capturingTabIdRef.current = undefined;
    }
  }, []);

  const clearHoverTimers = useCallback(() => {
    if (hoverOpenTimerRef.current !== undefined) {
      window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = undefined;
    }
    if (hoverCloseTimerRef.current !== undefined) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = undefined;
    }
    if (precaptureTimerRef.current !== undefined) {
      window.clearTimeout(precaptureTimerRef.current);
      precaptureTimerRef.current = undefined;
    }
  }, []);

  const dismissHoverOverlay = useCallback((suppressUntilLeave = false, instantRelease = false) => {
    clearHoverTimers();
    if (instantRelease) instantOverlayReleaseRef.current = true;
    if (suppressUntilLeave && pointerInsideSidebarRef.current) {
      suppressHoverUntilLeaveRef.current = true;
    } else if (!suppressUntilLeave) {
      suppressHoverUntilLeaveRef.current = false;
    }
    setSidebarHoverOpen(false);
    if (!useHelmStore.getState().sidebarPeekOpen && (instantRelease || !useHelmStore.getState().sidebarOverlayCovering)) {
      releaseOverlayCoverNow();
    }
  }, [clearHoverTimers, releaseOverlayCoverNow]);

  const scheduleHoverOpen = useCallback(() => {
    if (precaptureTimerRef.current === undefined) {
      precaptureTimerRef.current = window.setTimeout(() => {
        precaptureTimerRef.current = undefined;
        if (!pointerInsideSidebarRef.current || !sidebarCollapsedRef.current || suppressHoverUntilLeaveRef.current) return;
        void captureActiveTabSnapshot();
      }, SIDEBAR_HOVER_PRECAPTURE_MS);
    }
    if (hoverOpenTimerRef.current !== undefined) return;
    hoverOpenTimerRef.current = window.setTimeout(() => {
      hoverOpenTimerRef.current = undefined;
      if (!pointerInsideSidebarRef.current || !sidebarCollapsedRef.current || suppressHoverUntilLeaveRef.current) return;
      if (paletteOpenRef.current || modalOpen() || useHelmStore.getState().overlayModalCount > 0) return;
      const st = useHelmStore.getState();
      if (mainNativeVisible(st)) {
        const tab = navTab(st);
        if (!st.nativeBrowser?.captureSnapshot || (tab && st.sidebarOverlaySnapshot?.tabId === tab.tabId)) {
          st.setSidebarOverlayCovering(true);
        }
      }
      setSidebarHoverOpen(true);
    }, SIDEBAR_HOVER_OPEN_MS);
  }, [captureActiveTabSnapshot]);

  const scheduleHoverClose = useCallback(() => {
    if (hoverCloseTimerRef.current !== undefined) return;
    hoverCloseTimerRef.current = window.setTimeout(() => {
      hoverCloseTimerRef.current = undefined;
      if (pointerInsideSidebarRef.current) return;
      if (document.querySelector("[data-sidebar-menu]")) return;
      setSidebarHoverOpen(false);
    }, SIDEBAR_HOVER_CLOSE_MS);
  }, []);

  const handleSidebarPointerMove = useCallback((event: PointerEvent | ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType === "touch") return;
    pointerInsideSidebarRef.current = true;
    if (hoverCloseTimerRef.current !== undefined) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = undefined;
    }
    if (!sidebarCollapsedRef.current || sidebarHoverOpenRef.current || useHelmStore.getState().sidebarPeekOpen || suppressHoverUntilLeaveRef.current) return;
    if (paletteOpenRef.current || useHelmStore.getState().overlayModalCount > 0 || modalOpen()) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("[data-rail-drag-spacer]")) {
      if (hoverOpenTimerRef.current !== undefined) {
        window.clearTimeout(hoverOpenTimerRef.current);
        hoverOpenTimerRef.current = undefined;
      }
      if (precaptureTimerRef.current !== undefined) {
        window.clearTimeout(precaptureTimerRef.current);
        precaptureTimerRef.current = undefined;
      }
      return;
    }
    scheduleHoverOpen();
  }, [scheduleHoverOpen]);

  const handleSidebarPointerLeave = useCallback((event: PointerEvent | ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType === "touch") return;
    pointerInsideSidebarRef.current = false;
    suppressHoverUntilLeaveRef.current = false;
    if (hoverOpenTimerRef.current !== undefined) {
      window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = undefined;
    }
    if (precaptureTimerRef.current !== undefined) {
      window.clearTimeout(precaptureTimerRef.current);
      precaptureTimerRef.current = undefined;
    }
    if (!sidebarHoverOpenRef.current) {
      if (!useHelmStore.getState().sidebarOverlayCovering) {
        useHelmStore.getState().setSidebarOverlaySnapshot(null);
      }
      return;
    }
    const related = event.relatedTarget instanceof Element ? event.relatedTarget : null;
    if (related?.closest("[data-sidebar-menu]") || document.querySelector("[data-sidebar-menu]")) return;
    scheduleHoverClose();
  }, [scheduleHoverClose]);

  // Attach native pointerenter/pointerleave directly on `<aside>` (and document mouseleave) so leaving the
  // sidebar directly into a native Electron `WebContentsView` or off the window edge always triggers cleanly.
  useEffect(() => {
    const el = sidebarRef.current;
    if (!el || mode !== "live") return;
    const onEnter = (event: PointerEvent) => handleSidebarPointerMove(event);
    const onLeave = (event: PointerEvent) => handleSidebarPointerLeave(event);
    const onDocLeave = () => {
      if (!pointerInsideSidebarRef.current && !sidebarHoverOpenRef.current) return;
      pointerInsideSidebarRef.current = false;
      suppressHoverUntilLeaveRef.current = false;
      if (hoverOpenTimerRef.current !== undefined) {
        window.clearTimeout(hoverOpenTimerRef.current);
        hoverOpenTimerRef.current = undefined;
      }
      if (precaptureTimerRef.current !== undefined) {
        window.clearTimeout(precaptureTimerRef.current);
        precaptureTimerRef.current = undefined;
      }
      if (sidebarHoverOpenRef.current && !document.querySelector("[data-sidebar-menu]")) {
        scheduleHoverClose();
      }
    };
    el.addEventListener("pointerenter", onEnter);
    el.addEventListener("pointerleave", onLeave);
    document.addEventListener("mouseleave", onDocLeave);
    return () => {
      el.removeEventListener("pointerenter", onEnter);
      el.removeEventListener("pointerleave", onLeave);
      document.removeEventListener("mouseleave", onDocLeave);
    };
  }, [mode, handleSidebarPointerMove, handleSidebarPointerLeave, scheduleHoverClose]);

  useEffect(() => () => {
    clearHoverTimers();
    clearOverlayCoverCloseTimer();
    const st = useHelmStore.getState();
    st.setSidebarOverlayCovering(false);
    st.setSidebarOverlaySnapshot(null);
  }, [clearHoverTimers, clearOverlayCoverCloseTimer]);

  // Manage freeze-frame backdrop over native WebContentsViews during sidebar overlay open & close glide.
  const prevOverlayExpandedRef = useRef(false);
  useEffect(() => {
    const wasExpanded = prevOverlayExpandedRef.current;
    prevOverlayExpandedRef.current = overlayExpanded;
    if (overlayExpanded) {
      clearOverlayCoverCloseTimer();
      instantOverlayReleaseRef.current = false;
      const st = useHelmStore.getState();
      if (!mainNativeVisible(st)) return;
      if (st.sidebarOverlayCovering) return;
      const tab = navTab(st);
      if (!tab || !st.nativeBrowser?.captureSnapshot || st.sidebarOverlaySnapshot?.tabId === tab.tabId) {
        st.setSidebarOverlayCovering(true);
        return;
      }
      let cancelled = false;
      void captureActiveTabSnapshot().finally(() => {
        if (cancelled || !overlayExpandedRef.current) return;
        const latest = useHelmStore.getState();
        if (mainNativeVisible(latest)) latest.setSidebarOverlayCovering(true);
      });
      return () => { cancelled = true; };
    }
    if (!wasExpanded) return;
    const st = useHelmStore.getState();
    const reducedMotion = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!sidebarCollapsed || instantOverlayReleaseRef.current || !st.sidebarOverlayCovering || !mainNativeVisible(st) || reducedMotion) {
      instantOverlayReleaseRef.current = false;
      releaseOverlayCoverNow();
      return;
    }
    clearOverlayCoverCloseTimer();
    overlayCoverCloseTimerRef.current = window.setTimeout(() => {
      overlayCoverCloseTimerRef.current = undefined;
      if (!overlayExpandedRef.current) releaseOverlayCoverNow();
    }, SIDEBAR_OVERLAY_CLOSE_MS);
  }, [overlayExpanded, sidebarCollapsed, captureActiveTabSnapshot, clearOverlayCoverCloseTimer, releaseOverlayCoverNow]);

  useEffect(() => {
    if (!sidebarCollapsed && sidebarHoverOpen) {
      dismissHoverOverlay(false, true);
    }
  }, [sidebarCollapsed, sidebarHoverOpen, dismissHoverOverlay]);
  useEffect(() => {
    if ((palette || overlayModalCount > 0) && (sidebarHoverOpen || hoverOpenTimerRef.current !== undefined)) {
      dismissHoverOverlay(false, true);
    }
  }, [palette, overlayModalCount, sidebarHoverOpen, dismissHoverOverlay]);
  const prevNavKeyRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const key = `${section}|${threadId ?? ""}|${activeAppId ?? ""}|${activeBrowserTabId ?? ""}|${taskId ?? ""}|${settingsTab}`;
    if (prevNavKeyRef.current !== undefined && prevNavKeyRef.current !== key) {
      if (sidebarHoverOpenRef.current || hoverOpenTimerRef.current !== undefined || useHelmStore.getState().sidebarOverlayCovering) {
        dismissHoverOverlay(true, true);
      }
    }
    prevNavKeyRef.current = key;
  }, [section, threadId, activeAppId, activeBrowserTabId, taskId, settingsTab, dismissHoverOverlay]);

  const [focus, setFocus] = useState(0);
  const [clock, setClock] = useState(() => new Date());
  let quietActive = false;
  try { quietActive = isQuietTime(quiet, clock); } catch { /* The Quiet Time settings can correct an invalid timezone. */ }

  useEffect(() => { void start(); return stop; }, [start, stop]);
  // Unified navigation history for agents (helm_user_activity).
  useEffect(() => startActivityTracking(), []);
  // Mesh Open Tabs: this window's open Browser / Web App tab URLs (main window only; AppShell never renders in a pop-out).
  useEffect(() => startMeshTabsPublishing(useHelmStore), []);
  // App-stack history (sidebar ‹ ›, ⌘[ / ⌘], and ⌘← / Alt+← / mouse thumb buttons on native views).
  useEffect(() => startNavHistoryTracking(), []);
  useEffect(() => {
    // Mouse thumb buttons on the shell (button 3 = Back, 4 = Forward). `mousedown` is cancelled too, so a browser
    // (web mode) never leaves the app on its own Back.
    const down = (event: MouseEvent) => { if (navMouseButton(event.button)) event.preventDefault(); };
    const up = (event: MouseEvent) => {
      if (handleNavMouseButton(event.button, useHelmStore.getState())) event.preventDefault();
    };
    window.addEventListener("mousedown", down);
    window.addEventListener("mouseup", up);
    // Main process → app stack: ⌘[ / ⌘] in a page, or a contextual input (mouse button, `app-command`, swipe,
    // BrowserBack key) with no page on screen. Tab-scoped steps never come here; main runs those itself.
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
  useEffect(() => {
    if (!sidebarCollapsed && sidebarPeekOpen) {
      useHelmStore.setState({ sidebarPeekOpen: false });
    }
  }, [sidebarCollapsed, sidebarPeekOpen]);
  useEffect(() => {
    if (sidebarFocused) {
      focusActiveSidebarNavButton(sidebarRef.current);
    }
  }, [sidebarFocused]);
  useEffect(() => {
    const timer = window.setInterval(() => setClock(new Date()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    // Global `C`: new task from anywhere (Board's quick add), unless typing (or about to, in a chat) or a dialog is open.
    const keydown = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "c" || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.repeat) return;
      if (isEditing(event.target) || document.querySelector("dialog[open]") || useHelmStore.getState().mode !== "live") return;
      if (chatPaneForTyping(event)) return;
      event.preventDefault();
      useHelmStore.getState().navigate("board");
      setFocus((value) => value + 1);
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, []);
  useEffect(() => {
    // ⌘ / Ctrl released, or the window lost focus / got hidden (⌘Tab away eats the keyup): never stuck "held".
    const keyup = (event: KeyboardEvent) => { trackNavModifier(event, useHelmStore.getState()); };
    const release = () => useHelmStore.getState().setNavModHeld(false);
    // Any blur / hide / click breaks a double-tap ⌘ in progress (⌘Tab away and back, ⌘-click…).
    const blur = () => {
      navDoubleTap.cancel();
      if (!shellBlurKeepsNavModifier(useHelmStore.getState())) release();
    };
    const visibility = () => {
      if (document.visibilityState !== "hidden") return;
      navDoubleTap.cancel();
      release();
    };
    // A pointer over the shell with the modifier up re-syncs a held state whose keyup went missing.
    // Pointer down inside `<main>` exits sidebar peek & keyboard focus without stealing focus from the clicked target.
    const pointer = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      const inSidebar = !!target && !!sidebarRef.current?.contains(target);
      const inSidebarMenu = target instanceof Element && !!target.closest("[data-sidebar-menu]");
      if (event.type === "pointerdown") {
        navDoubleTap.cancel();
        if (target && mainRef.current?.contains(target)) {
          const st = useHelmStore.getState();
          instantOverlayReleaseRef.current = true;
          if (st.sidebarFocused || st.sidebarPeekOpen) st.closeSidebarFocus({ restoreScope: true, refocusTab: false });
          if (sidebarHoverOpenRef.current || hoverOpenTimerRef.current !== undefined || st.sidebarOverlayCovering) dismissHoverOverlay(false, true);
        } else if (!inSidebar && !inSidebarMenu && sidebarHoverOpenRef.current) {
          dismissHoverOverlay(false, true);
        }
      } else if (event.type === "pointermove" && sidebarHoverOpenRef.current && !inSidebar && !inSidebarMenu) {
        // Fallback when pointer moves out after closing a context menu or crossing directly over a native WebContentsView.
        pointerInsideSidebarRef.current = false;
        scheduleHoverClose();
      }
      if (useHelmStore.getState().navModHeld && !(macKeys ? event.metaKey : event.ctrlKey)) release();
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
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (trackNavModifier(event, useHelmStore.getState())) return;
      if (handleNavHistoryKey(event, useHelmStore.getState())) {
        event.preventDefault();
        return;
      }
      if (handleScopeStepUpShortcut(event, useHelmStore.getState())) {
        event.preventDefault();
        return;
      }
      if (handleCustomNavShortcut(event, useHelmStore.getState())) {
        event.preventDefault();
        return;
      }
      if (event.key === "Escape" && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
        const st = useHelmStore.getState();
        if (modalOpen() || st.overlayModalCount > 0 || document.querySelector("[data-sidebar-menu]")) return;
        if (st.browserFindOpen) {
          event.preventDefault();
          st.setBrowserFindOpen(false);
          return;
        }
        if (st.sidebarFocused || st.sidebarPeekOpen || sidebarHoverOpenRef.current) {
          event.preventDefault();
          if (st.sidebarFocused || st.sidebarPeekOpen) st.closeSidebarFocus();
          if (sidebarHoverOpenRef.current || hoverOpenTimerRef.current !== undefined) dismissHoverOverlay(true);
          if (document.activeElement instanceof HTMLElement && document.activeElement.closest("[data-app-sidebar]")) {
            document.activeElement.blur();
          }
        }
        return;
      }
      if (handleSidebarNavigationKey(event, useHelmStore.getState(), sidebarRef.current)) {
        event.preventDefault();
        return;
      }
      if (event.ctrlKey && !event.metaKey && !event.altKey && event.key === "Tab") {
        const st = useHelmStore.getState();
        const delta = event.shiftKey ? -1 : 1;
        if (st.mode === "live" && st.section === "browser") {
          event.preventDefault();
          st.cycleBrowserTab(delta);
        } else if (st.mode === "live" && st.section === "agents") {
          event.preventDefault();
          st.cycleChatTab(delta);
        } else if (st.mode === "live" && st.section === "app" && st.activeAppId) {
          const appTabs = st.browserTabs.filter((tab) => tab.appId === st.activeAppId);
          if (appTabs.length >= 2) {
            event.preventDefault();
            const currentId = st.activeAppTabs[st.activeAppId] ?? appTabs[0]?.tabId;
            const idx = Math.max(0, appTabs.findIndex((tab) => tab.tabId === currentId));
            st.openWebApp(st.activeAppId, appTabs[(idx + delta + appTabs.length) % appTabs.length]!.tabId);
          }
        }
        return;
      }
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (isCopyUrlShortcut(event, macKeys)) {
        if (!event.repeat && handleCopyUrlShortcut(useHelmStore.getState())) event.preventDefault();
        return;
      }
      if (key === "\\" && !event.shiftKey) {
        if (useHelmStore.getState().mode !== "live" || modalOpen()) return;
        event.preventDefault();
        if (sidebarHoverOpenRef.current && sidebarCollapsedRef.current) {
          dismissHoverOverlay(false);
          useHelmStore.getState().pinSidebarOpen();
        } else {
          dismissHoverOverlay(true);
          toggleSidebarFromShell();
        }
        return;
      }
      if (key === "p" && !event.shiftKey) {
        event.preventDefault();
        const st = useHelmStore.getState();
        if (st.mode === "live") {
          if (st.sidebarFocused || st.sidebarPeekOpen) st.closeSidebarFocus({ restoreScope: false, refocusTab: false });
          setPalette((value) => !value);
        }
        return;
      }
      if (key === "j" && !event.shiftKey && !getDesktopBridge()?.pointAsk) {
        event.preventDefault();
        useHelmStore.getState().navigate("agents");
        return;
      }
      if (key === ",") {
        if (useHelmStore.getState().mode !== "live" || document.querySelector("dialog[open]")) return;
        event.preventDefault();
        useHelmStore.getState().openSettings();
        return;
      }
      if (handleBrowserShortcut(key, useHelmStore.getState(), event.shiftKey)) {
        event.preventDefault();
        return;
      }
      if (handleSectionNumberShortcut(key, useHelmStore.getState())) {
        event.preventDefault();
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, []);
  useEffect(() => {
    // Sync user-configured custom nav shortcuts to Electron so focused native browser tabs & overlays forward them here.
    getDesktopBridge()?.setNavShortcuts?.(Object.values(navShortcuts));
  }, [navShortcuts]);
  useEffect(() => {
    // ⌘P / ⌘J / ⌘1… (and bare ⌘ / Ctrl presses + releases) while a native browser tab had focus: replay them to the shell.
    // A `chorded` release (⌘C / ⌘-click in the page, or the window blurred) never counts toward double-tap ⌘.
    return getDesktopBridge()?.onShortcut?.(({ kind, chorded, ...shortcut }) => {
      if (chorded) navDoubleTap.markChorded();
      window.dispatchEvent(new KeyboardEvent(kind === "keyup" ? "keyup" : "keydown", { ...shortcut, bubbles: true, cancelable: true }));
    });
  }, []);
  useEffect(() => {
    // System-wide Helm Dictation hotkey listener + shortcut sync (stays active even when window is hidden).
    const dictation = getDesktopBridge()?.dictation;
    if (!dictation || mode !== "live") return;
    // Register Ask after Dictate & Paste so conflicting shortcuts are detected.
    void syncDictationShortcut().finally(() => { void syncPointAsk(); });
    const unsubToggle = dictation.onToggle(({ appName, action }) => {
      void handleDictationHotkey(action, { appName });
    });
    const unsubCancel = dictation.onCancel(() => {
      void cancelDictation();
    });
    // Dictation Pill mic switcher: a temporary (in-memory) override, hot-swapped even mid-recording.
    const unsubSelectMic = dictation.onSelectMic?.(({ deviceId }) => {
      void switchDictationMic(deviceId);
    });
    const unsubRequestMics = dictation.onRequestMics?.(() => {
      void refreshDictationMics();
    });
    return () => { unsubToggle(); unsubCancel(); unsubSelectMic?.(); unsubRequestMics?.(); };
  }, [mode, session]);
  // `helm://chat/...` debug links opened from the OS route to that Agent thread / Board task / Studio App.
  useEffect(() => installDeepLinkBridge(), []);

  useEffect(() => {
    // Point & Ask: the floating composer posts through this window's pod connection and streams replies back.
    if (!getDesktopBridge()?.pointAsk) return;
    const uninstall = installPointAskBridge();
    void syncPointAsk();
    // Keep the default destination and theme in sync.
    const unsubStore = useHelmStore.subscribe((state, prev) => {
      if (state.roles !== prev.roles || state.defaultRoleId !== prev.defaultRoleId) void syncPointAsk();
    });
    const unsubTheme = useThemePref.subscribe((state, prev) => { if (state.theme !== prev.theme) void syncPointAsk(); });
    return () => { uninstall(); unsubStore(); unsubTheme(); };
  }, []);
  useEffect(() => {
    // Surface OS-level permission blocks (e.g. macOS denying Microphone for Slack Huddles) clearly so the user knows it's the OS, not the site.
    const perms = getDesktopBridge()?.permissions;
    if (!perms?.onOsBlocked) return;
    return perms.onOsBlocked((entry) => {
      useHelmStore.getState().notify(`${entry.reason}`);
    });
  }, []);
  useEffect(() => {
    // Global Clips hotkey (`⇧⌘2`): jump straight to Clips from anywhere in Helm.
    const clips = getDesktopBridge()?.clips;
    if (!clips?.onHudCommand || mode !== "live") return;
    return clips.onHudCommand(({ action }) => {
      if (action === "shortcut-toggle") {
        useHelmStore.getState().navigate("clips");
      }
    });
  }, [mode]);
  useEffect(() => {
    // Hub URL + API key entered on the Connect screen: apply once the pod is live.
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
    // Helm-native Slack tools: hand the signed-in Slack tab's session to the live pod (silently; re-runs on reconnect).
    if (mode !== "live") return;
    return startSlackSessionSync();
  }, [mode, session]);
  useEffect(() => {
    // Mirror Helm's visible sidebar unread badges + pending secret requests on the OS Dock badge.
    getDesktopBridge()?.setAppBadge?.(mode === "live" ? count : 0);
  }, [mode, count]);
  useEffect(() => {
    if (!notices.length) return;
    const timer = setTimeout(dismissNotice, 4800);
    return () => clearTimeout(timer);
  }, [notices, dismissNotice]);
  const newTask = useCallback(() => { navigate("board"); setFocus((value) => value + 1); }, [navigate]);

  const dialog = notices.length > 0 ? [...document.querySelectorAll("dialog[open]")].at(-1) : undefined;
  const placement = toastPlacement({ native: nativeVisible, dialogOpen: !!dialog, sidebarVisible });
  const toast = notices.length > 0 && createPortal(
    <Toast text={notices[0]!} placement={mode === "live" ? placement : "center"} onDismiss={dismissNotice} />,
    dialog ?? document.body,
  );

  if (mode !== "live") return <>
    <ConnectPodScreen />
    <WindowControls />
    {toast}
  </>;

  const currentPlatform = desktopPlatform();
  const isMacChrome = currentPlatform === "mac";
  const showMacTrafficLights = isMacChrome && !windowFullScreen;
  const railWidth = collapsedRailWidth(currentPlatform, windowFullScreen);
  const sidebarWidth = sidebarVisible ? sidebarPane.size : railWidth;
  const collapsed = !sidebarVisible;
  const shortcutPrefix = macKeys ? "⌘" : "Ctrl+";
  const liveOnline = streamOnline && !notLoaded.length;
  const liveStatusText = liveOnline ? "Live" : "Syncing";
  const liveTooltip = `${podName} · ${notLoaded.length ? `Not loaded yet: ${partNames(notLoaded)}` : streamOnline ? `Live · ${origin}` : `Event stream reconnecting · ${origin}`}\nOpen Settings → Pods & Mesh`;
  const askShortcut = askHelmShortcutLabel(pointAskConfig, macKeys);
  const peekOpen = sidebarCollapsed && sidebarPeekOpen;
  const openPalette = () => {
    if (sidebarFocused || sidebarPeekOpen) closeSidebarFocus({ restoreScope: false, refocusTab: false });
    dismissHoverOverlay(true, true);
    setPalette(true);
  };
  const triggerAskHelm = () => {
    if (sidebarFocused || sidebarPeekOpen) closeSidebarFocus({ restoreScope: false, refocusTab: false });
    dismissHoverOverlay(true, true);
    if (getDesktopBridge()?.pointAsk) {
      void startPointAsk().catch((e) => useHelmStore.getState().notify(errorText(e)));
    } else {
      navigate("agents");
    }
  };
  const pinFromOverlay = () => {
    dismissHoverOverlay(false, true);
    pinSidebarOpen();
  };
  const collapsePinned = () => {
    dismissHoverOverlay(true, true);
    toggleSidebarFromShell();
  };
  const onSidebarPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    if (sidebarPane.dragging) return;
    handleSidebarPointerMove(event);
  };
  const onSidebarPointerLeave = (event: ReactPointerEvent<HTMLElement>) => {
    handleSidebarPointerLeave(event);
  };
  const onSidebarPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (!sidebarVisible) {
      // Direct click on a collapsed rail icon cancels any pending hover-hold expansion & precapture.
      if (hoverOpenTimerRef.current !== undefined) {
        window.clearTimeout(hoverOpenTimerRef.current);
        hoverOpenTimerRef.current = undefined;
      }
      if (precaptureTimerRef.current !== undefined) {
        window.clearTimeout(precaptureTimerRef.current);
        precaptureTimerRef.current = undefined;
      }
      suppressHoverUntilLeaveRef.current = true;
      return;
    }
    if (sidebarHoverOpen && event.target instanceof Element) {
      const btn = event.target.closest("button");
      if (btn?.getAttribute("aria-current") === "page") {
        dismissHoverOverlay(true);
      }
    }
  };
  const rowPadLeft = collapsed && showMacTrafficLights ? "24px" : "10px";
  const subPadLeft = collapsed && showMacTrafficLights ? "25px" : "11px";

  return <div className="relative flex h-full bg-canvas" style={{ ["--wc-pad" as string]: currentPlatform === "desktop" ? "100px" : "0px" }}>
    <div
      data-sidebar-slot
      style={{ width: sidebarCollapsed ? railWidth : sidebarPane.size }}
      className={cx(
        "relative shrink-0",
        !sidebarPane.dragging && "transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
      )}
    >
      <aside
        ref={sidebarRef}
        data-app-sidebar
        data-sidebar-collapsed={sidebarVisible ? "false" : "true"}
        data-sidebar-overlay={overlayExpanded || undefined}
        data-sidebar-hover={sidebarHoverOpen || undefined}
        data-sidebar-peek={peekOpen || undefined}
        data-sidebar-focused={sidebarFocused || undefined}
        data-sidebar-resizing={sidebarPane.dragging || undefined}
        onPointerEnter={onSidebarPointerMove}
        onPointerMove={onSidebarPointerMove}
        onPointerLeave={onSidebarPointerLeave}
        onPointerDown={onSidebarPointerDown}
        onTransitionEnd={(event) => {
          if (event.target !== sidebarRef.current || event.propertyName !== "width") return;
          if (!overlayExpandedRef.current && useHelmStore.getState().sidebarOverlayCovering) {
            releaseOverlayCoverNow();
          }
        }}
        style={{
          width: sidebarWidth,
          ["--sidebar-row-pl" as string]: rowPadLeft,
          ["--sidebar-sub-pl" as string]: subPadLeft,
        }}
        className={cx(
          "absolute inset-y-0 left-0 z-30 flex min-h-0 shrink-0 flex-col overflow-hidden border-r bg-rail",
          collapsed && (showMacTrafficLights ? "w-[84px]" : "w-[56px]"),
          overlayExpanded
            ? "border-line-2 shadow-[8px_0_28px_rgb(0_0_0/0.32)]"
            : "border-line",
          !sidebarPane.dragging && "transition-[width,box-shadow] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
        )}
      >
        <div
          data-sidebar-rail={collapsed || undefined}
          className="flex min-h-0 w-full flex-1 flex-col whitespace-nowrap"
        >
          <div data-sidebar-header className={cx("flex h-[52px] shrink-0 items-center overflow-hidden pr-2", !showMacTrafficLights && "pl-2.5")}>
            {showMacTrafficLights && (
              <div
                data-drag-region
                data-sidebar-drag-spacer
                data-rail-drag-spacer
                className="h-full w-[84px] shrink-0"
              />
            )}
            {sidebarVisible ? (
              <>
                <NavHistoryButtons />
                <div data-drag-region className="h-full flex-1" />
                <div className="flex shrink-0 items-center gap-1 animate-fade-in motion-reduce:animate-none">
                  <button type="button" data-no-drag onClick={() => openSettings("pods")} title={liveTooltip}
                    className="no-drag flex h-6 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-2xs text-fg-3 hover:bg-hover hover:text-fg-2">
                    <Dot tone={liveOnline ? "ok" : "warn"} />{liveStatusText}
                  </button>
                  {overlayExpanded
                    ? <button type="button" data-no-drag data-sidebar-toggle="pin" className="no-drag icon-btn size-6 shrink-0 text-fg-3 hover:text-fg"
                      title={`Pin sidebar open (${shortcutPrefix}\\)`} aria-label="Pin sidebar open" onClick={pinFromOverlay}>
                      <Pin size={13} />
                    </button>
                    : <button type="button" data-no-drag data-sidebar-toggle="collapse" className="no-drag icon-btn size-6 shrink-0 text-fg-3 hover:text-fg"
                      title={`Collapse sidebar (${shortcutPrefix}\\)`} aria-label="Collapse sidebar" onClick={collapsePinned}>
                      <PanelLeftClose size={14} />
                    </button>}
                </div>
              </>
            ) : (
              !showMacTrafficLights && <div data-drag-region data-rail-drag-spacer className="h-full flex-1" />
            )}
          </div>
          <div className="shrink-0 px-2.5 pt-1 pb-3">
            <button type="button" data-no-drag data-collapsed-search={collapsed || undefined} onClick={openPalette}
              title={`Search (${shortcutPrefix}P)`} aria-label="Search"
              className="no-drag relative flex h-8 w-full items-center gap-2.5 overflow-hidden rounded-lg border border-line bg-field pl-[var(--sidebar-row-pl,10px)] pr-2 text-sm whitespace-nowrap text-fg-3 transition-[padding-left,border-color,color,background-color] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] hover:border-line-2 hover:bg-hover hover:text-fg-2 motion-reduce:transition-none">
              <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
                <Search size={15} className="shrink-0" />
              </span>
              <span className={cx("flex-1 text-left transition-opacity duration-150", collapsed && "pointer-events-none opacity-0")}>Search</span>
              {!collapsed && <><Kbd>{mod}</Kbd><Kbd>P</Kbd></>}
              {collapsed && navModHeld && (
                <span aria-hidden data-search-badge={`${shortcutPrefix}P`}
                  className="pointer-events-none absolute right-0.5 bottom-0.5 z-10 inline-flex h-[14px] items-center rounded-[4px] border border-line-2 bg-raised px-1 font-mono text-[9px] leading-none tabular-nums text-fg-2 shadow-[0_1px_0_rgb(0_0_0/0.12)] animate-fade-in">
                  {shortcutPrefix}P
                </span>
              )}
            </button>
          </div>
          <div
            className={cx("flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto pb-3",
              collapsed && "[scrollbar-width:none] [&::-webkit-scrollbar]:hidden")}
            data-sidebar-nav-region
            data-agents-waiting={agentsWaiting || undefined}
          >
            <NavScopeFrame collapsed={collapsed}>
              <PrimaryNav boardWaiting={boardWaiting} collapsed={collapsed} />
              <AgentsNav collapsed={collapsed} />
            </NavScopeFrame>
          </div>
          <UpdatePill collapsed={collapsed} />
          <SyncProgressPill collapsed={collapsed} />
          <div data-rail-utilities className="flex shrink-0 flex-col gap-px border-t border-line p-2.5" data-sidebar-nav-region>
            <button type="button" data-no-drag onClick={triggerAskHelm}
              title={askShortcut ? `Ask Helm  ${askShortcut}` : "Ask Helm"} aria-label="Ask Helm"
              data-ask-agent-sidebar
              className="no-drag group relative flex h-[30px] w-full items-center gap-2.5 overflow-hidden rounded-md pl-[var(--sidebar-row-pl,10px)] pr-2 text-[13px] font-medium whitespace-nowrap text-fg-2 transition-[padding-left,background-color,color] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-hover hover:text-fg motion-reduce:transition-none">
              <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
                <Sparkles size={15} strokeWidth={1.75} className="shrink-0 text-fg-3 group-hover:text-fg-2" />
              </span>
              <span className={cx("flex-1 text-left transition-opacity duration-150", collapsed && "pointer-events-none opacity-0")}>Ask Helm</span>
              {collapsed
                ? (askShortcut && navModHeld && (
                  <span aria-hidden data-ask-helm-badge={askShortcut}
                    className="pointer-events-none absolute right-0.5 bottom-0.5 z-10 inline-flex h-[14px] items-center rounded-[4px] border border-line-2 bg-raised px-1 font-mono text-[9px] leading-none tabular-nums text-fg shadow-[0_1px_0_rgb(0_0_0/0.12)] animate-fade-in">
                    {askShortcut}
                  </span>
                ))
                : (askShortcut && (navModHeld
                  ? <span aria-hidden data-ask-helm-badge={askShortcut}
                    className="inline-flex h-4 shrink-0 items-center rounded-[4px] border border-line-2 bg-raised px-1 font-mono text-2xs leading-none tabular-nums text-fg shadow-[0_1px_0_rgb(0_0_0/0.12)] animate-fade-in">
                    {askShortcut}
                  </span>
                  : <span aria-hidden data-ask-helm-hint={askShortcut} className="inline-flex shrink-0 items-center opacity-60 transition-opacity group-hover:opacity-100">
                    <Kbd>{askShortcut}</Kbd>
                  </span>))}
            </button>
            <button type="button" data-no-drag data-rail-quiet-time onClick={() => openSettings("quiet")}
              title={quietActive ? "Quiet Time (On)" : quiet.enabled ? `Quiet Time (${String(quiet.startHour).padStart(2, "0")}–${String(quiet.endHour).padStart(2, "0")})` : "Quiet Time"}
              aria-label="Quiet Time"
              className="no-drag group relative flex h-[30px] w-full items-center gap-2.5 overflow-hidden rounded-md pl-[var(--sidebar-row-pl,10px)] pr-2 text-[13px] font-medium whitespace-nowrap text-fg-2 transition-[padding-left,background-color,color] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-hover hover:text-fg motion-reduce:transition-none">
              <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
                <MoonStar size={15} strokeWidth={quietActive ? 2 : 1.75} className={cx("shrink-0", quietActive ? "text-info" : "text-fg-3 group-hover:text-fg-2")} />
                {collapsed && (quietActive || quiet.enabled) && (
                  <span data-quiet-indicator={quietActive ? "active" : "scheduled"} role="img"
                    aria-label={quietActive ? "Quiet Time active" : "Quiet Time enabled"}
                    className={cx("pointer-events-none absolute -top-0.5 -right-1 size-2 rounded-full ring-2 ring-rail",
                      quietActive ? "bg-info" : "bg-info/60")} />
                )}
              </span>
              <span className={cx("flex-1 text-left transition-opacity duration-150", collapsed && "pointer-events-none opacity-0")}>Quiet Time</span>
              {!collapsed && <span className={cx("pill", quietActive ? "pill-info" : "")}>{quietActive ? "On" : quiet.enabled ? `${String(quiet.startHour).padStart(2, "0")}–${String(quiet.endHour).padStart(2, "0")}` : "Off"}</span>}
            </button>
            <NavItem icon={Video} label="Clips" collapsed={collapsed} railAttr="clips" active={section === "clips"} shortcut={`⇧${mod}2`} sectionId="clips" popoutKey={popoutKeyForSection("clips")} onClick={() => navigate("clips")} />
            <NavItem icon={Settings2} label="Settings" collapsed={collapsed} railAttr="settings" active={section === "settings"} shortcut={`${mod},`} sectionId="settings" popoutKey={popoutKeyForSection("settings")} onClick={() => openSettings()} />
          </div>
        </div>
      </aside>
    </div>
    {!sidebarCollapsed && (
      <ResizeHandle
        orientation="vertical"
        edge="end"
        size={sidebarPane.size}
        min={180}
        max={360}
        defaultSize={228}
        onResize={sidebarPane.setSize}
        onReset={sidebarPane.reset}
        onDraggingChange={sidebarPane.setDragging}
        label="Resize sidebar"
      />
    )}
    <main ref={mainRef} className="relative flex min-h-0 min-w-0 flex-1 flex-col" key={session}>
      <Suspense fallback={<div className="grid flex-1 place-items-center"><Spinner /></div>}>
        {poppedOutSection ? <PoppedOutPlaceholder target={{ kind: "section", section: poppedOutSection, key: `section:${poppedOutSection}` }} />
          : section === "board" ? <BoardView addFocus={focus} /> : section === "browser" || section === "app" ? <BrowserView />
          : section === "agents" ? <AgentsView />
          : section === "apps" ? <AppsView />
          : section === "clips" ? <ClipsView /> : <SettingsView />}
      </Suspense>
    </main>
    <WindowControls />
    {palette && <CommandPalette close={() => setPalette(false)} newTask={newTask} />}
    <ProjectModal />
    <WebAppModal />
    <NavShortcutModal />
    {toast}
  </div>;
}
