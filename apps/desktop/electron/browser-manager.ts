/**
 * First-class embedded Chromium for Helm Desktop: every Browser / Web App tab is
 * a native `WebContentsView` in one persistent session (`persist:helm-browser`),
 * so logins survive closing a tab and restarting the app. The same tabs are
 * handed to the connected pod's agents through {@link PodBridge}, which runs
 * agent actions with playwright-core over a filtered CDP relay (`cdp-relay.ts`),
 * falling back to the built-in runner over `webContents.debugger` (CDP 1.3).
 */
import {
  BrowserWindow, Menu, MenuItem, Notification, WebContentsView, app as electronApp, clipboard, session, shell,
  type DownloadItem, type Session, type WebContents,
} from "electron";
import { existsSync, rmSync } from "node:fs";
import { extname, join } from "node:path";
import type { BrowserAction, BrowserActionRequest, BrowserActionResult, PodBrowserTab, WebApp } from "@helm/protocol";
import {
  buildSearchUrl,
  DEFAULT_BROWSER_PREFS,
  isTrackableUrl,
  searchEngineOf,
  type BrowserBookmark,
  type BrowserDownloadItem,
  type BrowserExtensionInfo,
  type BrowserHistoryEntry,
  type BrowserPrefs,
  type BrowserTabMeta,
  type ClosedTabEntry,
} from "../src/lib/browser-features";
import type {
  DesktopBridgeStatus, DesktopShortcut, DesktopTabBounds, DesktopTabNavigateInput, DesktopTabOpenInput, DesktopTabUpdateInput,
} from "../src/lib/desktop-bridge";
import {
  convertSlackDeepLink, externalAppUrl, isAwayFromHome, matchWebAppForUrl, parseBadgeFromTitle, parseWebNotification,
  type RawWebNotification, type WebAppBadge,
} from "../src/lib/web-app-routing";
import { planNotificationIcon } from "../src/lib/notification-icons";
import {
  isBrowserPopoutTarget, parsePopoutKey, popoutKeyForApp, popoutKeyForSection, popoutLabel, poppedOutAppIds as appIdsOfKeys,
  type PopoutKey, type PopoutSectionId, type PopoutTarget,
} from "../src/lib/popout";
import { copyableTabUrl, isCopyUrlShortcut } from "../src/lib/browser";
import { keyboardEventToAccelerator, normalizeShortcut } from "../src/lib/shortcut-recorder";
import {
  NavCommandDeduper, navAppCommand, navHistoryKey, navKeyScope, navSwipe, resolveNavScope, type NavCommandSource, type NavDirection, type NavScope,
} from "../src/lib/nav-history";
import {
  FOCUSABLE_OVERLAY_SLOTS, parseOverlayAction, tabContextMenuItems,
  type DesktopOverlayInput, type OverlaySlot, type TabMenuAction,
} from "../src/lib/browser-overlays";
import {
  PodBridge, TakeoverError, attachSignInIdentity, type BridgeOpenTabInput, browserIdentity, guardedCdp, isLoopbackOrigin, normalizeTabUrl, requestUserAgent, runBrowserAction,
  userAgentForUrl, windowOpenKind, type BridgeSocket, type BrowserIdentity,
} from "./browser-core";
import { BrowserStorage } from "./browser-storage";
import { EVENTS } from "./channels";
import { ExtensionManager } from "./extension-manager";
import { AppIconCache, NOTIFICATION_ICON_BUDGET_MS, rasterizeScript, type ResolvedAppIcon } from "./app-icons";
import { deliverDesktopNotification, type DesktopNotificationOptions } from "./desktop-notifications";
import { NotificationBannerManager } from "./notification-banners";
import { PermissionsManager } from "./permissions-manager";
import { DialogPendingError, DriverUnavailableError, PlaywrightDesktopDriver } from "./playwright-driver";
import type { RelayDebugger } from "./cdp-relay";
import { loadPlaywrightCore, playwrightCandidates } from "./playwright-loader";
import { TrayManager } from "./tray-manager";
import { interceptQuitShortcut, type QuitAcceleratorEvent } from "./quit-guard";
import {
  applyWebLifecycleState,
  buildCaptureTabStateScript,
  buildRestoreTabStateScript,
  normalizeSnapshotUrl,
  parseTabStateSnapshot,
  type TabLifecycleDebugger,
  type TabStateSnapshot,
} from "./tab-lifecycle";
import { diag, hostSummary, urlSummary } from "./diagnostics";
import { FocusController } from "./focus-controller";
import { TabFocusTracker, type TabFocusInputs } from "./tab-focus-state";
import { ChromeOverlays, type OverlayView } from "./chrome-overlay";
import { chromeOverlayUrl } from "./chrome-overlay-html";
import { isSlackUrl, mergeSlackWorkspaces, parseSlackPageExtract, SLACK_EXTRACT_SCRIPT, SlackSessionChangeDetector, validSlackCookie } from "./slack-session";
import type { DesktopSlackSession } from "../src/lib/desktop-bridge";

export const BROWSER_PARTITION = "persist:helm-browser";
/** Helm shortcuts a focused page hands back to the shell: palette (⌘P), drawer (⌘J), new chat (⌘N), settings (⌘,), sidebar toggle (⌘\), places (⌘1–9). */
const SHELL_SHORTCUT = /^[pjn,1-9\\]$/i;
/** Chrome-style browser shortcuts forwarded to the shell: ⌘T/W/L/F/D/Y and Shift combos (⇧⌘T reopen, ⇧⌘B bookmarks, ⇧⌘J downloads, ⇧⌘G find prev, ⇧⌘U next waiting). */
const BROWSER_SHELL_SHORTCUT = /^[twlfdgy]$/i;

/** Sidebar direct-jump modifier (`⌃` Control on macOS, `Alt` elsewhere) for `⌃1–9` / `Alt+1–9`. */
const sidebarModifierKeyName = () => (process.platform === "darwin" ? "Control" : "Alt");
const isSidebarModifierInput = (input: Pick<Electron.Input, "key">): boolean => input.key === sidebarModifierKeyName();

/** The ⌘1–9 modifier's `Input.key`: ⌘ (`Meta`) on macOS, `Control` elsewhere. */
const navModifierKeyName = () => (process.platform === "darwin" ? "Meta" : "Control");

const isNavModifierInput = (input: Pick<Electron.Input, "key">): boolean => input.key === navModifierKeyName();

/**
 * Shell shortcut payload for the ⌘1–9 modifier going down / up (`kind` tells the shell which key event to replay).
 * `chorded`: on `keyup`, the hold was used with another key / a click (or the window blurred), so it must not arm
 * double-tap ⌘ / Ctrl; on `keydown`, another key / click happened in the page before this press (or another modifier
 * is held), so any previously armed tap must be cancelled before this press is evaluated.
 */
function navModifierShortcut(
  kind: "keydown" | "keyup",
  chorded = false,
  otherMods?: { altKey?: boolean; shiftKey?: boolean; otherMod?: boolean },
): DesktopShortcut {
  const mac = process.platform === "darwin";
  const down = kind === "keydown";
  return {
    key: navModifierKeyName(),
    metaKey: (mac && down) || (!mac && !!otherMods?.otherMod),
    ctrlKey: (!mac && down) || (mac && !!otherMods?.otherMod),
    altKey: !!otherMods?.altKey,
    shiftKey: !!otherMods?.shiftKey,
    kind,
    ...(chorded ? { chorded: true } : {}),
  };
}

/**
 * A bare ⌘ (macOS) / Ctrl (elsewhere) press or release inside a focused page, mirrored to the shell so the sidebar
 * shows ⌘1–9 keycaps while it is held. The caller never prevents it (the page still sees it) and never moves focus.
 * Presses are sent only when `forwardDown` (non-repeat); releases always, since a release can only clear the held state.
 */
function navModifierForward(
  input: Pick<Electron.Input, "type" | "isAutoRepeat" | "alt" | "shift" | "meta" | "control">,
  forwardDown: boolean,
  chorded = false,
) {
  if (input.type === "keyUp") return navModifierShortcut("keyup", chorded);
  if (input.type === "keyDown" && !input.isAutoRepeat && forwardDown) {
    const mac = process.platform === "darwin";
    return navModifierShortcut("keydown", chorded, {
      altKey: input.alt,
      shiftKey: input.shift,
      otherMod: mac ? input.control : input.meta,
    });
  }
  return undefined;
}
const ZOOM_MIN = 0.25;
const ZOOM_MAX = 3.0;
const ZOOM_STEP = 0.1;
const MAX_CLOSED_TABS = 25;
/** How long a foreground link tab waits to be shown before it stops claiming keyboard focus. */
const LINK_TAB_FOCUS_MS = 4_000;
/** Approximate shell sidebar width, used to size tabs before the renderer reports the stage. */
const SIDEBAR_WIDTH = 260;
/** Desktop viewport for background tabs when the window has no usable size yet. */
const FALLBACK_TAB_BOUNDS = { width: 1280, height: 800 } as const;

type Rect = { x: number; y: number; width: number; height: number };

/**
 * One shell window that hosts tab views: the main window, or a pop-out (see `src/lib/popout.ts`).
 * Each host keeps its own on-screen tab, keyboard-focus owner and floating chrome overlays.
 */
interface WindowHost {
  key: "main" | PopoutKey;
  window: BrowserWindow;
  /** The primary / active tab view this host's shell is showing (set by `setBounds` or clicking a split pane). */
  visibleId?: number;
  /** All currently visible pane rects in this window (`"main"` for single-pane, `"left"`/`"right"` for Split Tabs). */
  visiblePanes?: Map<string, { tabId: number; rect: Rect }>;
  focus: FocusController;
  overlays: ChromeOverlays;
  /** Last stage rect this host's shell gave a visible tab; its new background tabs start at this size. */
  lastStageBounds?: Rect;
  /** Give this host's own shell webContents keyboard focus. */
  focusShellContents(): void;
  /** Dispose the host's focus controller and overlays, and remove its window / webContents listeners. */
  dispose(): void;
}

/** A pop-out shell window. `bare`: no shell UI loaded (no `createPopoutWindow`): the visible tab fills the window. */
interface PopoutHost extends WindowHost {
  key: PopoutKey;
  target: PopoutTarget;
  bare: boolean;
}

/** Pop-out window placement / title, created by `main.ts` with the same frameless shell as the main window. */
export interface PopoutWindowRequest { key: PopoutKey; title: string; width: number; height: number }

interface ClosedTabRecord {
  url: string;
  title: string;
  pinned: boolean;
  appId?: string;
}

interface Tab {
  info: PodBrowserTab;
  /** Live Chromium view; `undefined` while the tab is sleeping or lazily restored (zero renderer/GPU RAM). */
  view?: WebContentsView;
  /** Host window whose `contentView` currently has `view` attached (`undefined` whenever hidden). */
  attachedWindow?: BrowserWindow;
  /** Last timestamp this tab was visible, activated, interacted with, or driven by an agent. */
  lastActiveAt: number;
  /** Configured home URL for Web App tabs, so Revert can return here anytime. */
  homeUrl?: string;
  /** Bumped on takeover / stop-all so an in-flight agent action aborts. */
  generation: number;
  meta: BrowserTabMeta;
  /** Monotonic lifecycle token so async freeze/capture work never overrides a newer wake/unfreeze. */
  lifecycleSeq?: number;
  /** In-memory scroll & non-sensitive form draft snapshot restored after waking a sleeping tab. */
  savedState?: TabStateSnapshot;
  /** Cancels the agent action running on this tab right away (Take Over, Stop all, tab closed). */
  abortAction?: (error: Error) => void;
  /** Work of a timed-out / aborted action that has not settled yet; the next action waits for it. */
  orphan?: Promise<void>;
}

/** Default interval between automatic Memory Saver idle-tab sweeps (1 minute). */
const DEFAULT_SLEEP_SWEEP_MS = 60_000;
/** Default idle time after hiding a floating chrome overlay before its renderer is destroyed. */
const DEFAULT_OVERLAY_IDLE_DESTROY_MS = 45_000;

export interface BrowserManagerOptions {
  version: string;
  /** helmd owner token for loopback pods (read from `~/.helm/credentials.json`). */
  loopbackToken(): string | undefined;
  /** Sandboxed preload script attached to embedded tabs (notification capture + click routing). */
  tabPreloadPath?: string;
  /** Sandboxed preload for the floating chrome overlays (Omnibox / Find / status pill). */
  overlayPreloadPath?: string;
  /** App root directory (used to locate bundled extensions like uBlock Origin in dev builds). */
  appRoot?: string;
  /** Persistent OS + per-site permissions manager (fixes looping permission prompts & powers Settings → Permissions). */
  permissions?: PermissionsManager;
  /**
   * The process's native UA (`app.userAgentFallback` read before main.ts scrubs it). Google sign-in
   * pages get this honest Electron UA; every other page gets the scrubbed Chrome UA.
   */
  nativeUserAgent?: string;
  /** Start Point & Ask (tray menu item). */
  onPointAsk?: () => void;
  /**
   * ⌘Q pressed inside a page (macOS): handed to the quit guard instead of the page, which could otherwise swallow it
   * before the Quit menu accelerator sees it. Without it, ⌘Q is left to the page and the menu.
   */
  onQuitShortcut?: (event: QuitAcceleratorEvent, window: BrowserWindow) => void;
  /**
   * Create a pop-out shell window (the React shell with `?popout=<key>`). Without it (minimal tests) a pop-out
   * is a bare window whose visible tab fills it.
   */
  createPopoutWindow?: (request: PopoutWindowRequest) => BrowserWindow;
  /** Override periodic idle-tab sweep interval in ms (`0` disables automatic sweeps; default 60s). */
  sleepSweepIntervalMs?: number;
  /** Override idle delay before destroying hidden overlay renderers (`0` keeps them warm; default 45s). */
  overlayIdleDestroyMs?: number;
  /** Clock source for Memory Saver idle checks (default `Date.now`). */
  now?: () => number;
}

function uniqueDownloadPath(dir: string, rawName: string): string {
  const safe = rawName.replace(/[\\/:*?"<>|]+/g, "_").trim() || "download";
  const ext = extname(safe);
  const stem = ext ? safe.slice(0, -ext.length) : safe;
  let candidate = join(dir, safe);
  let i = 1;
  while (existsSync(candidate) && i < 1000) {
    candidate = join(dir, `${stem} (${i++})${ext}`);
  }
  return candidate;
}

/** Window events that change whether a host window is on screen (focus / blur are wired separately). */
const WINDOW_SHOWN_EVENTS = ["minimize", "restore", "hide", "show"] as const;
/**
 * Re-checks of tab page focus after a window activation. Keyboard focus may reach the tab later
 * (FocusController's restore and settle passes), and macOS may not report that move with a tab `focus` event.
 */
const TAB_FOCUS_SETTLE_MS = [60, 300] as const;
/**
 * Window after `showHostWindow(popout)` during which macOS app activation (e.g. clicking a native
 * notification) may asynchronously focus Helm's main window; without user input on main, focus is
 * handed straight back to the target pop-out window.
 */
const PENDING_POPOUT_FOCUS_MS = 400;
const PENDING_POPOUT_FOCUS_SETTLE_MS = [50, 180] as const;
/** A tab page's "unfocused" push waits this long so Chromium's blur/refocus on reload never reaches the page. */
const TAB_UNFOCUS_COALESCE_MS = 50;

const isPopoutHost = (host: WindowHost): host is PopoutHost => host.key !== "main";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Agent actions that start a page load (a stuck one is stopped when the action times out or is aborted). */
const NAVIGATION_ACTIONS: ReadonlySet<BrowserAction["kind"]> = new Set(["navigate", "reload", "go_back", "go_forward"]);
/** How long a new action waits for a timed-out predecessor's (already cut off) work to unwind. */
const ORPHAN_SETTLE_MS = 2_000;
const TIMEOUT_ERROR = /\btimed out\b|\bTimeout \d+ms exceeded\b/i;

/** Whether `promise` settles within `ms`. */
const settlesWithin = (promise: Promise<unknown>, ms: number): Promise<boolean> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.then(() => true, () => true),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
  ]).finally(() => clearTimeout(timer));
};

export class BrowserManager {
  private readonly tabs = new Map<number, Tab>();
  /** Tabs agents opened through the pod bridge: the only tabs an agent may close. */
  private readonly agentOpenedTabs = new Set<number>();
  private readonly closedTabs: ClosedTabRecord[] = [];
  private readonly activeDownloads = new Map<string, DownloadItem>();
  /** Live pop-out windows by key. `app:<id>` owns that Web App's tabs, `section:browser` every regular tab. */
  private readonly popouts = new Map<PopoutKey, PopoutHost>();
  private mainHostRef?: WindowHost;
  private readonly appBadges = new Map<string, WebAppBadge>();
  private readonly apiBadgeApps = new Set<string>();
  private readonly preloadedApps = new Set<string>();
  private readonly preloadTimers = new Set<ReturnType<typeof setTimeout>>();
  private webApps: WebApp[] = [];
  /** Normalized user-configured in-app navigation accelerators that focused native tabs & overlays must forward to the shell. */
  private customNavShortcuts = new Set<string>();
  private nextId = 1;
  private visibleId?: number;
  private mainVisiblePanes?: Map<string, { tabId: number; rect: Rect }>;

  /** Lazily obtain `host`'s visible-pane map (safe even for lightweight `Object.create` test harnesses). */
  private panesOf(host: WindowHost): Map<string, { tabId: number; rect: Rect }> {
    if (!host.visiblePanes) {
      if (host === this.mainHost) {
        this.mainVisiblePanes ??= new Map();
        host.visiblePanes = this.mainVisiblePanes;
      } else {
        host.visiblePanes = new Map();
      }
    }
    return host.visiblePanes;
  }
  /** One thumb-button press reaches us as a page `mouseup` AND a window `app-command`: act once. */
  private readonly navDedupe = new NavCommandDeduper();
  /** Last stage rect the renderer gave a visible tab; new background tabs start at this size. */
  private lastStageBounds?: { x: number; y: number; width: number; height: number };
  /** Who owns keyboard focus between the shell and the visible tab, restored across OS app switches. */
  private readonly focus: FocusController;
  /** Focus state each tab's page observes (`document.hasFocus()`, window focus/blur). Read-only with respect to keyboard focus. */
  private readonly tabFocus = new TabFocusTracker((tabId, focused) => {
    const tab = this.tabs.get(tabId);
    if (tab) this.sendTabOverlay(tab, EVENTS.tabFocusState, focused);
  }, { unfocusDelayMs: TAB_UNFOCUS_COALESCE_MS });
  private readonly tabFocusTimers = new Set<ReturnType<typeof setTimeout>>();
  /** Floating Omnibox / Find / status overlays stacked above every tab view (zero layout shift). */
  private readonly overlays: ChromeOverlays;
  /** A foreground Browser tab opened from a link: give its page keyboard focus once it is on screen. */
  private linkTabFocus?: { tabId: number; until: number };
  /** Tab id currently being attached via `addChildView` (suppresses synthetic focus events during attach). */
  private attachingTabId?: number;
  private emitTimer?: ReturnType<typeof setTimeout>;
  private metaTimer?: ReturnType<typeof setTimeout>;
  private sessionTimer?: ReturnType<typeof setTimeout>;
  private sleepTimer?: ReturnType<typeof setInterval>;
  private disposed = false;

  private now(): number {
    return this.opts?.now ? this.opts.now() : Date.now();
  }
  /** Signed-in Slack session change detection (fingerprint only; values are never kept or logged here). */
  private readonly slackSession = new SlackSessionChangeDetector();
  private slackTimer?: ReturnType<typeof setTimeout>;
  /** Agent actions run through playwright-core over Helm's filtered CDP relay (lazy; see playwright-driver.ts). */
  private readonly driver: PlaywrightDesktopDriver;
  /** Set once playwright-core failed to load: actions use the built-in CDP runner from then on. */
  private playwrightUnavailable = false;
  private warnedPlaywrightFallback = false;
  private readonly ses: Session;
  private readonly tabPreloadPath?: string;
  /** Chrome UA for every site, Electron's own UA for Google sign-in (see `attachSignInIdentity`). */
  private readonly identity: BrowserIdentity;
  private readonly storage: BrowserStorage;
  private readonly extensions: ExtensionManager;
  private readonly tray: TrayManager;
  private readonly banners: NotificationBannerManager;
  /** Target pop-out window being brought to the front (guards against macOS activation raising main instead). */
  private pendingPopoutFocus?: { host: PopoutHost; until: number; timers: Set<ReturnType<typeof setTimeout>> };
  /** Shared Web App icon cache: OS tray icons + notification icons for every Web App (tray-enabled or not). */
  private readonly icons: AppIconCache;
  readonly bridge: PodBridge;

  /**
   * The ⌘1–9 modifier currently held in a page / overlay was used with another key (even one the page keeps, like ⌘C)
   * or a click. Sent as `chorded` on its forwarded release so ⌘C → ⌘V never reads as double-tap ⌘ in the shell.
   */
  private navModChorded = false;

  private readonly onWinBlur = () => {
    this.focus.windowBlurred();
    this.syncTabFocus();
    // ⌘Tab away eats the modifier's keyup: tell the shell ⌘ / Ctrl is no longer held (keycaps off, lock debounce starts).
    // Chorded, so ⌘Tab away and back never arms double-tap ⌘.
    this.navModChorded = false;
    if (!this.disposed && !this.win.isDestroyed()) this.win.webContents.send(EVENTS.shortcut, navModifierShortcut("keyup", true));
  };
  private readonly onWinFocus = () => {
    if (this.reassertPendingPopoutFocus()) return;
    this.focus.windowFocused();
    this.syncTabFocusAfterActivation();
  };
  /** Main window minimized / restored / hidden / shown: tab pages follow (window focus itself is handled above). */
  private readonly onWinShownChanged = () => this.syncTabFocus();
  private readonly onShellFocus = () => {
    this.focus.shellFocused();
    this.syncTabFocus();
  };
  /** Pointer input on the shell (`input-event` carries no key, so keys come from `onShellKey`). */
  private readonly onShellInput = (_event: Electron.Event, input: Electron.InputEvent) => {
    if (input.type === "mouseDown" || input.type === "pointerDown" || input.type === "touchStart" || input.type === "contextMenu") {
      this.clearPendingPopoutFocus();
    }
    this.focus.shellInput({ type: input.type });
  };
  private readonly onShellKey = (_event: Electron.Event, input: Electron.Input) => {
    if (input.type === "rawKeyDown" || input.type === "keyDown") this.clearPendingPopoutFocus();
    this.focus.shellInput({ type: input.type, key: input.key });
  };
  /** The shell reloaded (dev reload / crash recovery): drop overlays it can no longer drive. */
  private readonly onShellNavigate = () => this.overlays.hideAll();

  /**
   * The main window as a {@link WindowHost}: a live view over `win`, `visibleId`, `focus`, `overlays` and
   * `lastStageBounds`, so main-window code and pop-out code share one shape (created once, compared by identity).
   */
  private get mainHost(): WindowHost {
    if (this.mainHostRef) return this.mainHostRef;
    const self = this;
    const host: WindowHost = {
      key: "main",
      get window() { return self.win; },
      get visibleId() { return self.visibleId; },
      set visibleId(next) { self.visibleId = next; },
      get visiblePanes() { self.mainVisiblePanes ??= new Map(); return self.mainVisiblePanes; },
      set visiblePanes(next) { self.mainVisiblePanes = next; },
      get focus() { return self.focus; },
      get overlays() { return self.overlays; },
      get lastStageBounds() { return self.lastStageBounds; },
      set lastStageBounds(next) { self.lastStageBounds = next; },
      focusShellContents: () => self.focusShellContents(),
      dispose: () => {},
    };
    this.mainHostRef = host;
    return host;
  }

  /** The pop-out that owns a tab group (a Web App's tabs, or regular Browser tabs), if it is popped out. */
  private popoutForGroup(appId?: string): PopoutHost | undefined {
    return this.popouts.get(appId ? popoutKeyForApp(appId) : popoutKeyForSection("browser"));
  }

  /** The window a tab group's views live in. */
  private hostForGroup(appId?: string): WindowHost {
    return this.popoutForGroup(appId) ?? this.mainHost;
  }

  private hostForTab(tab: Tab): WindowHost {
    return this.hostForGroup(tab.info.appId);
  }

  /** The shell window an IPC came from (unknown senders: the main window). */
  private hostForSender(sender?: WebContents): WindowHost {
    if (sender) {
      for (const host of this.popouts.values()) {
        if (!host.window.isDestroyed() && host.window.webContents === sender) return host;
      }
    }
    return this.mainHost;
  }

  /** Tabs that live in a pop-out target's window (none for sections without tabs). */
  private tabsForTarget(target: PopoutTarget): Tab[] {
    if (target.kind === "app") return [...this.tabs.values()].filter((tab) => tab.info.appId === target.appId);
    if (target.section === "browser") return [...this.tabs.values()].filter((tab) => !tab.info.appId);
    return [];
  }

  /** Main window + every live pop-out shell window. */
  private shellWindows(): BrowserWindow[] {
    const windows = [this.win, ...[...this.popouts.values()].map((host) => host.window)];
    return windows.filter((win) => !win.isDestroyed());
  }

  /** Send to every shell window (state every window renders: tabs, badges, bookmarks, pop-outs…). */
  private broadcast(channel: string, payload: unknown): void {
    if (this.disposed) return;
    for (const win of this.shellWindows()) {
      try { win.webContents.send(channel, payload); } catch { /* closing */ }
    }
  }

  private clearPendingPopoutFocus(): void {
    const pending = this.pendingPopoutFocus;
    if (!pending) return;
    this.pendingPopoutFocus = undefined;
    for (const timer of pending.timers) clearTimeout(timer);
    pending.timers.clear();
  }

  /** Re-promote a pop-out window if macOS app activation raised Helm's main window instead. */
  reassertPendingPopoutFocus(): boolean {
    const pending = this.pendingPopoutFocus;
    if (!pending) return false;
    if (this.disposed || Date.now() > pending.until || pending.host.window.isDestroyed()) {
      this.clearPendingPopoutFocus();
      return false;
    }
    const win = pending.host.window;
    if (win.isMinimized()) win.restore();
    win.show();
    win.moveTop();
    win.focus();
    if (pending.host.focus.tabOwnsFocus) pending.host.focus.focusTab();
    return true;
  }

  private armPendingPopoutFocus(host: PopoutHost): void {
    this.clearPendingPopoutFocus();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const pending = { host, until: Date.now() + PENDING_POPOUT_FOCUS_MS, timers };
    this.pendingPopoutFocus = pending;
    for (const ms of PENDING_POPOUT_FOCUS_SETTLE_MS) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (this.disposed || this.pendingPopoutFocus !== pending) return;
        if (host.window.isDestroyed() || Date.now() > pending.until) {
          this.clearPendingPopoutFocus();
          return;
        }
        if (!host.window.isFocused()) this.reassertPendingPopoutFocus();
      }, ms);
      timers.add(timer);
    }
  }

  /** Bring a host's window to the front (ordering it above other Helm windows before app activation). */
  private showHostWindow(host: WindowHost): void {
    const win = host.window;
    if (this.disposed || win.isDestroyed()) return;
    this.clearPendingPopoutFocus();
    if (win.isMinimized()) win.restore();
    win.show();
    win.moveTop();
    electronApp.focus({ steal: true });
    win.focus();
    win.moveTop();
    if (isPopoutHost(host)) this.armPendingPopoutFocus(host);
  }

  /** Show a Settings page in the window that hosts Settings. */
  private openSettings(section: "settings-browser" | "settings-permissions"): void {
    if (this.disposed) return;
    const host = this.popouts.get("section:settings") ?? this.mainHost;
    if (host.window.isDestroyed()) return;
    if (!host.window.isFocused()) this.showHostWindow(host);
    host.window.webContents.send(EVENTS.browserOpenSection, { section });
    this.focusShell(host);
  }

  /** The shell window currently hosting `section` (its pop-out window if popped out, else the main window). */
  windowForSection(section: PopoutSectionId): BrowserWindow | undefined {
    const host = this.popouts.get(popoutKeyForSection(section)) ?? this.mainHost;
    return !host.window.isDestroyed() ? host.window : undefined;
  }

  /** Bring the window hosting `section` (pop-out or main) to the front and return it. */
  focusSectionWindow(section: PopoutSectionId): BrowserWindow | undefined {
    if (this.disposed) return undefined;
    const host = this.popouts.get(popoutKeyForSection(section)) ?? this.mainHost;
    if (host.window.isDestroyed()) return undefined;
    this.showHostWindow(host);
    return host.window;
  }

  /** Window hosting the given tab `WebContents` (pop-out or main), for permission sheets and OS dialogs. */
  hostWindowForWebContents(contents: WebContents): BrowserWindow | undefined {
    const tab = [...this.tabs.values()].find((item) => item.view?.webContents === contents);
    if (!tab) return undefined;
    const win = this.hostForTab(tab).window;
    return !win.isDestroyed() ? win : undefined;
  }

  /** Hand keyboard focus to a host's shell on purpose (palette / drawer / address bar / find / settings). */
  private focusShell(host: WindowHost = this.mainHost): void {
    if (this.disposed || host.window.isDestroyed()) return;
    host.focus.focusShell();
    host.focusShellContents();
  }

  /** The one place the shell webContents is focused directly (hand-offs above, owner restores from FocusController). */
  private focusShellContents(): void {
    if (!this.win.isDestroyed() && !this.win.webContents.isDestroyed()) this.win.webContents.focus();
  }

  constructor(private readonly win: BrowserWindow, private readonly opts: BrowserManagerOptions) {
    this.focus = new FocusController({
      isWindowFocused: () => !this.win.isDestroyed() && this.win.isFocused(),
      isShellFocused: () => !this.win.isDestroyed() && !this.win.webContents.isDestroyed() && this.win.webContents.isFocused(),
      visibleTab: () => {
        const tab = this.visibleId !== undefined ? this.tabs.get(this.visibleId) : undefined;
        return tab?.view && !tab.view.webContents.isDestroyed() ? tab.view.webContents : undefined;
      },
      focusShell: () => this.focusShellContents(),
      log: (message) => {
        console.info(`[helm-browser] ${message}`);
        diag.info("focus", message);
      },
    });
    this.overlays = this.createOverlays(() => this.mainHost);
    this.banners = new NotificationBannerManager(opts.appRoot);
    // Overlays load lazily on first use and destroy themselves after idling hidden (saving a permanent ~24 MB renderer).
    this.ses = session.fromPartition(BROWSER_PARTITION);
    this.tabPreloadPath = opts.tabPreloadPath && existsSync(opts.tabPreloadPath) ? opts.tabPreloadPath : undefined;
    // Remove any leftover per-app Dock shim bundles from older Helm builds.
    try { rmSync(join(electronApp.getPath("userData"), "dock-apps"), { recursive: true, force: true }); } catch { /* ignore */ }
    this.storage = new BrowserStorage(electronApp.getPath("userData"));
    this.extensions = new ExtensionManager(this.ses, this.storage, {
      openExtensionTab: (url, activate) => {
        const opened = this.openTab({ url, activate });
        const tab = this.tabs.get(opened.tab.tabId)!;
        const view = this.wakeTab(tab);
        if (activate) this.revealBrowserTab(opened.tab.tabId);
        return { webContents: view.webContents, window: this.hostForTab(tab).window };
      },
      selectTabByWebContents: (wc) => {
        const tab = [...this.tabs.values()].find((item) => item.view?.webContents === wc);
        if (!tab || tab.info.active) return;
        this.activate(tab.info.tabId);
        const host = this.hostForTab(tab);
        if (!this.disposed && !host.window.isDestroyed()) {
          if (tab.info.appId) this.emitAppRoute(tab.info.appId, tab.info.tabId);
          else host.window.webContents.send(EVENTS.browserOpenSection, { section: "browser", tabId: tab.info.tabId });
        }
      },
      closeTabByWebContents: (wc) => {
        const tab = [...this.tabs.values()].find((item) => item.view?.webContents === wc);
        if (tab) this.closeTab(tab.info.tabId);
      },
      openExtensionsSettings: () => this.openSettings("settings-browser"),
      onChanged: (extensions) => this.broadcast(EVENTS.browserExtensionsChanged, extensions),
    }, opts.appRoot);
    this.icons = new AppIconCache({
      fetchUrl: (url, signal) => this.ses.fetch(url, { signal }),
      rasterize: (dataUrl, size) => this.rasterizeIcon(dataUrl, size),
    });
    this.tray = new TrayManager({
      focusApp: (appId) => this.focusApp(appId),
      popOutApp: (appId) => { this.popOutApp(appId); },
      dockApp: (appId) => { this.dockApp(appId); },
      reloadApp: (appId) => this.reloadApp(appId),
      disableTray: (appId) => this.disableAppTray(appId),
      isPoppedOut: (appId) => this.popouts.has(popoutKeyForApp(appId)),
      ...(opts.onPointAsk && { pointAsk: opts.onPointAsk }),
    }, this.icons);
    this.identity = browserIdentity(opts.nativeUserAgent ?? this.ses.getUserAgent(), process.versions.electron);
    this.ses.setUserAgent(this.identity.chrome);
    this.driver = new PlaywrightDesktopDriver({
      relayOptions: { chromeVersion: process.versions.chrome, userAgent: this.identity.chrome },
      load: () => loadPlaywrightCore(undefined, playwrightCandidates(opts.appRoot)),
      log: (message) => console.info(`[helm-browser] ${message}`),
    });
    // Pin each top-level navigation's User-Agent to its URL's identity. Client hints (`Sec-CH-UA*`) are
    // left to Chromium so they always match the page's `navigator.userAgentData`: spoofing a
    // "Google Chrome" brand only in HTTP is a header/JS contradiction Google's sign-in rejects.
    this.ses.webRequest.onBeforeSendHeaders({ urls: ["http://*/*", "https://*/*"] }, (details, callback) => {
      const userAgent = requestUserAgent(details, this.identity);
      const headers = details.requestHeaders;
      if (userAgent) {
        for (const key of Object.keys(headers)) if (key.toLowerCase() === "user-agent") delete headers[key];
        headers["User-Agent"] = userAgent;
      }
      callback({ requestHeaders: headers });
    });
    this.wireDownloads();
    void this.extensions.initialize().finally(() => {
      if (!this.disposed) this.restoreSessionIfEnabled();
    });
    // Persistent OS + per-origin permissions (fixes Slack Huddle dialog loops & wires display-capture screen share).
    const perms = opts.permissions ?? new PermissionsManager(electronApp.getPath("userData"), () => this.win);
    perms.attachToSession(this.ses);
    this.win.on("blur", this.onWinBlur);
    this.win.on("focus", this.onWinFocus);
    for (const name of WINDOW_SHOWN_EVENTS) this.win.on(name as "show", this.onWinShownChanged);
    this.win.webContents.on("focus", this.onShellFocus);
    this.win.webContents.on("input-event", this.onShellInput);
    this.win.webContents.on("before-input-event", this.onShellKey);
    this.win.webContents.on("did-navigate", this.onShellNavigate);
    this.bridge = new PodBridge({
      version: opts.version,
      host: {
        tabs: () => this.list(),
        runAction: (request) => this.runAction(request),
        setPaused: (tabId, paused) => this.setPaused(tabId, paused),
        stopAll: () => this.stopAll(),
        openTab: (input) => this.openAgentTab(input),
        closeTab: (tabId) => this.closeAgentTab(tabId),
      },
      createSocket: (url) => new WebSocket(url) as unknown as BridgeSocket,
    });
    const sweepMs = opts.sleepSweepIntervalMs ?? DEFAULT_SLEEP_SWEEP_MS;
    if (sweepMs > 0) {
      this.sleepTimer = setInterval(() => {
        void this.sleepIdleTabsAsync().catch(() => {});
        this.wrangleIdleTabs();
      }, sweepMs);
      this.sleepTimer.unref?.();
    }
  }

  /* ------------------------------- queries -------------------------------- */

  list(): PodBrowserTab[] {
    return [...this.tabs.values()].map((tab) => ({ ...tab.info }));
  }

  /** Sync configured sidebar Web Apps from the shell for URL→App routing, status bar icons, preloading, and home revert. */
  setWebApps(apps: readonly WebApp[]): void {
    this.webApps = [...apps];
    for (const tab of this.tabs.values()) {
      if (!tab.info.appId) continue;
      const app = this.webApps.find((item) => item.id === tab.info.appId);
      if (app) tab.homeUrl = app.url;
    }
    this.tray.syncApps(this.webApps);
    // Warm notification icons for ALL Web Apps (not only tray-enabled ones) so alerts carry their icon instantly.
    for (const app of this.webApps) {
      const liveTab = [...this.tabs.values()].find((tab) => tab.info.appId === app.id && tab.info.favIconUrl);
      this.icons.prewarmApp(app, liveTab?.info.favIconUrl);
    }

    // Preload opted-in Web Apps silently in the background (staggered) so Slack / Gmail notifications & badges stay live right from launch.
    // Non-messaging apps stay unloaded until first click so startup doesn't spin up unnecessary renderer processes.
    let delay = 250;
    for (const app of this.webApps) {
      if (app.preloadOnStart !== true && !app.showInTray) continue;
      if (this.preloadedApps.has(app.id)) continue;
      this.preloadedApps.add(app.id);
      const hasTab = [...this.tabs.values()].some((tab) => tab.info.appId === app.id);
      if (hasTab) continue;
      const appId = app.id;
      const timer = setTimeout(() => {
        this.preloadTimers.delete(timer);
        if (this.disposed) return;
        const stillExists = this.webApps.some((item) => item.id === appId);
        const alreadyOpen = [...this.tabs.values()].some((tab) => tab.info.appId === appId);
        if (stillExists && !alreadyOpen) {
          try { this.openTab({ appId, activate: false }); } catch { /* ignore */ }
        }
      }, delay);
      this.preloadTimers.add(timer);
      delay += 400;
    }
  }

  /** Focus a Web App in its pop-out window, or bring Helm to the foreground and switch to it. */
  focusApp(appId: string): void {
    const popped = this.popouts.get(popoutKeyForApp(appId));
    if (popped && !popped.window.isDestroyed()) {
      // Claim before activating so the pop-out's `focus` restores into the app, not its shell.
      popped.focus.claimForTab();
      this.showHostWindow(popped);
      const tabs = this.tabsForTarget(popped.target);
      const shown = tabs.find((item) => item.info.tabId === popped.visibleId) ?? tabs.find((item) => item.info.active) ?? tabs[0];
      if (!shown) return;
      this.activate(shown.info.tabId);
      this.emitAppRoute(appId, shown.info.tabId);
      if (popped.visibleId === shown.info.tabId) popped.focus.focusTab();
      return;
    }
    // Claim before activating so the window's `focus` restores into the app, not the shell.
    this.focus.claimForTab();
    this.showHostWindow(this.mainHost);
    const existing = [...this.tabs.values()].find((tab) => tab.info.appId === appId);
    const tabId = existing ? existing.info.tabId : this.openTab({ appId, activate: true }).tab.tabId;
    this.activate(tabId);
    this.emitAppRoute(appId, tabId);
    if (this.visibleId === tabId) this.focus.focusTab();
  }

  /** Pop a Web App and all its tabs out into a standalone window (legacy `browser.popOutApp`). */
  popOutApp(appId: string): { poppedOut: string[] } {
    this.popOutTarget(popoutKeyForApp(appId));
    return { poppedOut: this.poppedOutAppIds() };
  }

  /** Dock a popped-out Web App window back into Helm's main window (legacy `browser.dockApp`). */
  dockApp(appId: string): { poppedOut: string[] } {
    this.dockTarget(popoutKeyForApp(appId));
    return { poppedOut: this.poppedOutAppIds() };
  }

  /** Live pop-out keys. */
  listPopouts(): PopoutKey[] {
    return [...this.popouts].filter(([, host]) => !host.window.isDestroyed()).map(([key]) => key);
  }

  /** Popped-out Web App ids (the legacy list). */
  poppedOutAppIds(): string[] {
    return appIdsOfKeys(this.listPopouts());
  }

  /**
   * Pop a Web App (`app:<id>`: all its tabs) or a Helm section (`section:browser`: every regular Browser tab;
   * other sections carry no tabs) out into its own shell window, keeping each page's login and scroll state.
   * Already popped out: bring that window to the front. Tabs move hidden; the pop-out's shell shows its tab
   * through `setBounds`, like the main window does.
   */
  popOutTarget(key: PopoutKey): { poppedOut: PopoutKey[] } {
    const target = parsePopoutKey(key);
    if (!target || this.disposed || this.win.isDestroyed()) return { poppedOut: this.listPopouts() };
    const existing = this.popouts.get(target.key);
    if (existing && !existing.window.isDestroyed()) {
      this.showHostWindow(existing);
      return { poppedOut: this.listPopouts() };
    }
    if (existing) this.releasePopout(existing);
    if (target.kind === "app" && this.tabsForTarget(target).length === 0) {
      try { this.openTab({ appId: target.appId, activate: false }); } catch { return { poppedOut: this.listPopouts() }; }
    }

    const host = this.createPopoutHost(target);
    this.popouts.set(target.key, host);
    const moved = this.tabsForTarget(target);
    const movedIds = new Set(moved.map((tab) => tab.info.tabId));
    const mainPanes = this.panesOf(this.mainHost);
    for (const [paneKey, entry] of mainPanes) {
      if (movedIds.has(entry.tabId)) mainPanes.delete(paneKey);
    }
    if (this.visibleId !== undefined && movedIds.has(this.visibleId)) {
      this.visibleId = [...mainPanes.values()][0]?.tabId;
      if (this.visibleId === undefined) this.focus.releaseToShell();
    }
    for (const tab of moved) this.moveTabView(tab, this.mainHost, host);
    host.overlays.raise();
    if (host.bare) this.layoutBarePopout(host, true);
    diag.info("browser", "popped out", { key: target.kind === "app" ? "app" : target.key, tabs: moved.length });
    this.emitPopoutChanged();
    if (target.kind === "app") this.tray.refreshAppMenu(target.appId);
    this.syncTabFocus();
    return { poppedOut: this.listPopouts() };
  }

  /** Close a pop-out window (its tabs move back, hidden) and show its target in the main window. */
  dockTarget(key: PopoutKey): { poppedOut: PopoutKey[] } {
    const target = parsePopoutKey(key);
    if (!target || this.disposed) return { poppedOut: this.listPopouts() };
    const host = this.popouts.get(target.key);
    const lastShown = host?.visibleId;
    if (host) {
      // `close()` runs the window's `close` cleanup; releasing here as well covers a close the platform defers.
      if (!host.window.isDestroyed()) host.window.close();
      this.releasePopout(host);
    }
    this.showHostWindow(this.mainHost);
    if (target.kind === "app") {
      const tabs = this.tabsForTarget(target);
      const tab = tabs.find((item) => item.info.tabId === lastShown) ?? tabs.find((item) => item.info.active) ?? tabs[0];
      if (tab) this.activate(tab.info.tabId);
      this.emitAppRoute(target.appId, tab?.info.tabId);
    } else if (!this.win.isDestroyed()) {
      const tabId = target.section === "browser" && lastShown !== undefined && this.tabs.has(lastShown) ? lastShown : undefined;
      this.win.webContents.send(EVENTS.browserOpenSection, { section: target.section, ...(tabId !== undefined && { tabId }) });
    }
    return { poppedOut: this.listPopouts() };
  }

  /** A pop-out shell window with its own focus controller, chrome overlays and Back / Forward inputs. */
  private createPopoutHost(target: PopoutTarget): PopoutHost {
    const title = popoutLabel(target, this.webApps);
    const size = isBrowserPopoutTarget(target) ? { width: 1200, height: 820 } : { width: 1100, height: 780 };
    const bare = !this.opts.createPopoutWindow;
    const popWin = this.opts.createPopoutWindow?.({ key: target.key, title, ...size }) ?? new BrowserWindow({
      title, ...size, minWidth: 520, minHeight: 420, backgroundColor: "#090a0d", autoHideMenuBar: true,
    });
    // Assigned below; every callback here runs after creation.
    let host!: PopoutHost;
    const label = target.kind === "app" ? "app" : target.key;
    const focus = new FocusController({
      isWindowFocused: () => !popWin.isDestroyed() && popWin.isFocused(),
      isShellFocused: () => !popWin.isDestroyed() && !popWin.webContents.isDestroyed() && popWin.webContents.isFocused(),
      visibleTab: () => {
        const tab = host.visibleId !== undefined ? this.tabs.get(host.visibleId) : undefined;
        return tab?.view && !tab.view.webContents.isDestroyed() ? tab.view.webContents : undefined;
      },
      focusShell: () => host.focusShellContents(),
      log: (message) => {
        console.info(`[helm-browser] pop-out ${label}: ${message}`);
        diag.info("focus", `pop-out: ${message}`, { popout: label });
      },
    // A bare pop-out has no UI of its own: its blank webContents must never keep focus after activation.
    }, bare ? { tabOwnsFocus: true } : {});
    const overlays = this.createOverlays(() => host);

    // The pop-out's own focus / visibility decides what its pages observe, independently of the main window.
    const syncPopTabFocus = () => this.syncTabFocus();
    const onFocus = () => {
      focus.windowFocused();
      this.syncTabFocusAfterActivation();
      // Focusing a popped-out Web App clears any fallback unread badge Helm bumped while it was unfocused.
      if (target.kind === "app" && !this.apiBadgeApps.has(target.appId)) {
        const cur = this.appBadges.get(target.appId);
        if (cur && (cur.count > 0 || cur.hasDot)) this.updateAppBadge(target.appId, { count: 0, hasDot: false });
      }
    };
    const onBlur = () => {
      focus.windowBlurred();
      syncPopTabFocus();
      this.navModChorded = false;
      if (!this.disposed && !popWin.isDestroyed()) popWin.webContents.send(EVENTS.shortcut, navModifierShortcut("keyup", true));
    };
    // Mouse thumb buttons / media keys (Windows, Linux) and three-finger swipes (macOS): the shown page's own history.
    const onAppCommand = (_event: Electron.Event, command: string) => {
      const direction = navAppCommand(command);
      if (direction && !popWin.isDestroyed()) this.handleHistoryCommand(direction, "app-command", { scope: "tab", sender: popWin.webContents });
    };
    const onSwipe = (_event: Electron.Event, swipe: string) => {
      const direction = navSwipe(swipe);
      if (direction && !popWin.isDestroyed()) this.handleHistoryCommand(direction, "swipe", { scope: "tab", sender: popWin.webContents });
    };
    const onResize = () => { if (bare) this.layoutBarePopout(host); };
    const onClose = () => this.releasePopout(host);
    const contents = popWin.webContents;
    const onShellFocus = () => {
      focus.shellFocused();
      this.syncTabFocus();
    };
    const onShellInput = (_event: Electron.Event, input: Electron.InputEvent) => focus.shellInput({ type: input.type });
    const onShellKey = (_event: Electron.Event, input: Electron.Input) => focus.shellInput({ type: input.type, key: input.key });
    const onShellNavigate = () => overlays.hideAll();

    popWin.on("focus", onFocus);
    popWin.on("blur", onBlur);
    for (const name of WINDOW_SHOWN_EVENTS) popWin.on(name as "show", syncPopTabFocus);
    popWin.on("app-command", onAppCommand);
    popWin.on("swipe", onSwipe);
    popWin.on("resize", onResize);
    popWin.on("close", onClose);
    popWin.on("closed", onClose);
    contents.on("focus", onShellFocus);
    contents.on("input-event", onShellInput);
    contents.on("before-input-event", onShellKey);
    contents.on("did-navigate", onShellNavigate);

    host = {
      key: target.key,
      target,
      bare,
      window: popWin,
      visiblePanes: new Map(),
      focus,
      overlays,
      focusShellContents: () => {
        if (!popWin.isDestroyed() && !popWin.webContents.isDestroyed()) popWin.webContents.focus();
      },
      dispose: () => {
        focus.dispose();
        overlays.dispose();
        if (popWin.isDestroyed()) return;
        popWin.removeListener("focus", onFocus);
        popWin.removeListener("blur", onBlur);
        for (const name of WINDOW_SHOWN_EVENTS) popWin.removeListener(name as "show", syncPopTabFocus);
        popWin.removeListener("app-command", onAppCommand);
        popWin.removeListener("swipe", onSwipe);
        popWin.removeListener("resize", onResize);
        if (contents.isDestroyed()) return;
        contents.removeListener("focus", onShellFocus);
        contents.removeListener("input-event", onShellInput);
        contents.removeListener("before-input-event", onShellKey);
        contents.removeListener("did-navigate", onShellNavigate);
      },
    };
    return host;
  }

  /**
   * Attach a visible tab's `WebContentsView` to `host.window.contentView` (idempotent if already attached there).
   * Only on-screen tabs are attached; hidden tabs stay detached so macOS's `AXUIElement` tree never exposes
   * background page contents (and hidden loads can never steal focus).
   */
  private attachTabView(host: WindowHost, tab: Tab): boolean {
    if (!tab.view || host.window.isDestroyed()) return false;
    if (tab.attachedWindow === host.window) return false;
    if (tab.attachedWindow && !tab.attachedWindow.isDestroyed()) {
      try { tab.attachedWindow.contentView?.removeChildView(tab.view); } catch { /* not attached */ }
    }
    this.attachingTabId = tab.info.tabId;
    try {
      host.window.contentView?.addChildView(tab.view);
    } finally {
      this.attachingTabId = undefined;
    }
    tab.attachedWindow = host.window;
    return true;
  }

  /**
   * Detach a hidden, sleeping, moved, or closed tab's `WebContentsView` from its window's `contentView`.
   * The underlying `WebContents` stays alive in the background (notifications, audio, extensions, CDP)
   * while its native view and accessibility subtree are completely absent from the window.
   */
  private detachTabView(host: WindowHost, tab: Tab): void {
    if (!tab.view) {
      tab.attachedWindow = undefined;
      return;
    }
    const attached = tab.attachedWindow;
    if (attached && attached !== host.window && !attached.isDestroyed()) {
      try { attached.contentView?.removeChildView(tab.view); } catch { /* not attached */ }
    }
    if (!host.window.isDestroyed()) {
      try { host.window.contentView?.removeChildView(tab.view); } catch { /* not attached */ }
    }
    tab.attachedWindow = undefined;
  }

  /**
   * A pop-out window is closing (closed by the user, docked, or a Web App's last tab closed): its tabs move
   * back to the main window, hidden until the main shell shows them. Idempotent.
   */
  private releasePopout(host: PopoutHost): void {
    if (this.popouts.get(host.key) !== host) return;
    if (this.pendingPopoutFocus?.host === host) this.clearPendingPopoutFocus();
    this.popouts.delete(host.key);
    const tabs = this.tabsForTarget(host.target);
    const dock = !this.disposed && !this.win.isDestroyed();
    for (const tab of tabs) {
      if (dock) this.moveTabView(tab, host, this.mainHost);
      else this.detachTabView(host, tab);
    }
    host.visibleId = undefined;
    host.visiblePanes?.clear();
    host.dispose();
    if (this.disposed) return;
    diag.info("browser", "pop-out closed", { key: host.target.kind === "app" ? "app" : host.key, tabs: tabs.length });
    this.emitPopoutChanged();
    if (host.target.kind === "app") this.tray.refreshAppMenu(host.target.appId);
    this.syncTabFocus();
  }

  /** Re-parent a tab's view into another host window (hidden & detached; that host's shell attaches & shows it). */
  private moveTabView(tab: Tab, from: WindowHost, to: WindowHost): void {
    if (!tab.view) return;
    tab.view.setVisible(false);
    this.detachTabView(from, tab);
    if (to.window.isDestroyed()) return;
    tab.view.setBounds(this.initialTabBounds(to));
    if (!tab.view.webContents.isDestroyed()) this.extensions.moveTabToWindow(tab.view.webContents, to.window);
  }

  /** A bare pop-out (no shell UI): its shown tab fills the window; every other tab stays detached. */
  private layoutBarePopout(host: PopoutHost, focusPage = false): void {
    if (this.disposed || host.window.isDestroyed()) return;
    const tabs = this.tabsForTarget(host.target);
    const tab = tabs.find((item) => item.info.tabId === host.visibleId) ?? tabs.find((item) => item.info.active) ?? tabs[0];
    const { width, height } = host.window.getContentBounds();
    if (tab && !tab.view) this.wakeTab(tab);
    let anyAttached = false;
    for (const item of tabs) {
      if (!item.view) continue;
      if (item === tab) {
        if (item.meta?.frozen) this.unfreezeTab(item);
        item.view.setBounds({ x: 0, y: 0, width: Math.max(1, width), height: Math.max(1, height) });
        if (this.attachTabView(host, item)) anyAttached = true;
        if (!item.view.getVisible()) item.view.setVisible(true);
      } else {
        if (item.view.getVisible()) item.view.setVisible(false);
        this.detachTabView(host, item);
      }
    }
    if (anyAttached) host.overlays?.raise();
    host.visibleId = tab?.info.tabId;
    const panes = this.panesOf(host);
    panes.clear();
    if (tab) {
      panes.set("main", { tabId: tab.info.tabId, rect: { x: 0, y: 0, width: Math.max(1, width), height: Math.max(1, height) } });
      tab.lastActiveAt = this.now();
    }
    if (focusPage && tab?.view && !tab.view.webContents.isDestroyed()) tab.view.webContents.focus();
  }

  private reloadApp(appId: string): void {
    const tab = [...this.tabs.values()].find((item) => item.info.appId === appId);
    if (!tab) return;
    if (!tab.view) {
      this.wakeTab(tab);
      return;
    }
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.reload();
  }

  private disableAppTray(appId: string): void {
    this.webApps = this.webApps.map((app) => (app.id === appId ? { ...app, showInTray: false } : app));
    if (!this.disposed && !this.win.isDestroyed()) {
      this.win.webContents.send(EVENTS.appTrayDisabled, appId);
    }
  }

  /** Every shell window hears every pop-out change (and the legacy Web App id list). */
  private emitPopoutChanged(): void {
    this.broadcast(EVENTS.popoutsChanged, this.listPopouts());
    this.broadcast(EVENTS.appPopoutChanged, this.poppedOutAppIds());
  }

  /**
   * Back / Forward routing between the two strictly separate histories (see `src/lib/nav-history.ts`):
   *
   * - `scope: "app"` (⌘[ / ⌘], Ctrl+[ / Ctrl+]): always the shell's app stack, even with a page focused — sent to
   *   the shell as `EVENTS.navHistory`. Never touches the page.
   * - `scope: "auto"` (⌘← / ⌘→ / Alt+← / Alt+→ from a page, BrowserBack / BrowserForward, mouse thumb buttons,
   *   `app-command`, swipe): with a Browser / Web App page on screen in the input's window (main or pop-out)
   *   only that page's Chromium history moves — a no-op when it has none left, never the app stack;
   *   with no page on screen (native views, the Browser start page) the main shell's app stack steps.
   * - A pop-out window has no app stack of its own: `app` scope there is a no-op.
   * - `tab`: the input's page (a hidden page reports `none`; it can only come from one on screen).
   * - The window is the tab's host (`tab`), else the shell that sent the input (`sender`), else the main window.
   * - The `app-command` twin of a page / shell `mouseup` is dropped (`NavCommandDeduper`), so one press moves once.
   */
  handleHistoryCommand(
    direction: NavDirection, source: NavCommandSource, opts: { scope?: NavScope; tab?: Tab; sender?: WebContents } = {},
  ): "tab" | "app" | "duplicate" | "none" {
    if (this.disposed) return "none";
    if (!this.navDedupe.accept(direction, source)) return "duplicate";
    const { tab } = opts;
    const host = tab ? this.hostForTab(tab) : this.hostForSender(opts.sender);
    // A key / click can only come from the page on screen; anything else (a tab hidden since) is not a page step.
    const page = tab ? (tab.info.tabId === host.visibleId ? tab : undefined)
      : host.visibleId !== undefined ? this.tabs.get(host.visibleId) : undefined;
    const contents = page?.view && !page.view.webContents.isDestroyed() ? page.view.webContents : undefined;
    const scope = resolveNavScope(opts.scope ?? "auto", !!contents);
    if (scope === "tab") {
      const history = contents?.navigationHistory;
      if (direction === "back" && history?.canGoBack()) history.goBack();
      else if (direction === "forward" && history?.canGoForward()) history.goForward();
      else return "none";
      return "tab";
    }
    if (host !== this.mainHost || this.win.isDestroyed()) return "none";
    this.win.webContents.send(EVENTS.navHistory, { direction });
    return "app";
  }

  /**
   * ⌘← / ⌘→ / Alt+← / Alt+→ (outside a text field) or a mouse Back / Forward button on a page, from its preload:
   * that page's own history only (no-op at its end).
   */
  handleTabNavHistory(sender: WebContents, raw: { direction?: unknown; source?: unknown }): void {
    const tab = [...this.tabs.values()].find((item) => item.view?.webContents === sender);
    const direction = raw.direction === "back" || raw.direction === "forward" ? raw.direction : undefined;
    const source = raw.source === "keyboard" || raw.source === "mouse" ? raw.source : undefined;
    if (tab && direction && source) this.handleHistoryCommand(direction, source, { scope: "auto", tab });
  }

  /** Handle `navigator.setAppBadge` / `clearAppBadge` forwarded from an embedded tab. */
  handleTabBadge(sender: WebContents, raw: { count?: unknown; hasDot?: unknown }): void {
    const tab = [...this.tabs.values()].find((item) => item.view?.webContents === sender);
    const appId = tab?.info.appId;
    if (!appId) return;
    const count = Math.max(0, Math.floor(Number(raw.count) || 0));
    const hasDot = !!raw.hasDot && count === 0;
    this.apiBadgeApps.add(appId);
    this.updateAppBadge(appId, { count, hasDot });
  }

  private updateAppBadge(appId: string, badge: WebAppBadge): void {
    const prev = this.appBadges.get(appId);
    if (prev && prev.count === badge.count && prev.hasDot === badge.hasDot) return;
    this.appBadges.set(appId, badge);
    this.tray.setBadge(appId, badge);
    this.broadcast(EVENTS.appBadgeChanged, { appId, ...badge });
  }

  private require(tabId: number): Tab {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new Error(`Tab ${tabId} is not open`);
    return tab;
  }

  /** Allow standard http(s) / about:blank URLs plus our own loaded Chrome extension pages (e.g. uBlock Dashboard). */
  private resolveNavigableUrl(rawUrl: string | undefined): string | undefined {
    if (!rawUrl) return "about:blank";
    const trimmed = rawUrl.trim();
    if (this.extensions.isLoadedExtensionUrl(trimmed)) return trimmed;
    return normalizeTabUrl(trimmed);
  }

  /* ------------------------------ lifecycle ------------------------------- */

  openTab(input: DesktopTabOpenInput & { lazy?: boolean; title?: string; favIconUrl?: string } = {}): { tab: PodBrowserTab; tabs: PodBrowserTab[] } {
    if (input.appId && !input.newTab) {
      const existing = [...this.tabs.values()].find((tab) => tab.info.appId === input.appId);
      if (existing) {
        if (input.activate !== false) this.activate(existing.info.tabId);
        return { tab: { ...existing.info }, tabs: this.list() };
      }
    }
    const app = input.appId ? this.webApps.find((item) => item.id === input.appId) : undefined;
    const rawUrl = input.url ?? app?.url;
    const url = this.resolveNavigableUrl(rawUrl);
    if (!url) throw new Error("Only http(s) URLs without credentials can be opened");
    // A popped-out Web App / Browser opens its new tabs in its own window.
    const host = this.hostForGroup(input.appId);
    const lazy = input.lazy === true && input.activate === false;
    const tabId = this.nextId++;
    const tab: Tab = {
      generation: 0,
      lastActiveAt: this.now(),
      homeUrl: input.homeUrl ?? app?.url ?? (input.appId && url !== "about:blank" ? url : undefined),
      meta: { zoomFactor: 1, audible: false, muted: false, sleeping: lazy, frozen: false },
      info: {
        tabId, url, title: input.title ?? "", ...(input.favIconUrl && { favIconUrl: input.favIconUrl }),
        pinned: !!input.pinned, active: false, loading: !lazy, canGoBack: false, canGoForward: false,
        paused: false, agentActive: false, ...(input.appId && { appId: input.appId }),
      },
    };
    this.tabs.set(tabId, tab);
    if (!lazy) {
      this.materializeTab(tab, false, host);
      if (input.activate !== false) this.activate(tabId);
    }
    this.changed();
    this.emitTabMeta();
    return { tab: { ...tab.info }, tabs: this.list() };
  }

  /** Create a detached Chromium `WebContentsView` for a new or sleeping tab and start loading its URL. */
  private materializeTab(tab: Tab, emit = true, hostOverride?: WindowHost): WebContentsView {
    if (tab.view && !tab.view.webContents.isDestroyed()) return tab.view;
    const host = hostOverride ?? this.hostForTab(tab);
    const view = new WebContentsView({
      webPreferences: {
        session: this.ses,
        ...(this.tabPreloadPath ? { preload: this.tabPreloadPath } : {}),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: true,
      },
    });
    view.setBackgroundColor("#ffffff");
    view.setVisible(false);
    // Preloaded / background tabs stay detached from `contentView` until shown; give them a desktop viewport now.
    view.setBounds(this.initialTabBounds(host));
    tab.view = view;
    tab.attachedWindow = undefined;
    tab.meta.sleeping = false;
    tab.meta.frozen = false;
    tab.lifecycleSeq = (tab.lifecycleSeq ?? 0) + 1;
    tab.info.loading = true;
    tab.lastActiveAt = this.now();
    const contents = view.webContents;
    if (tab.meta.muted) contents.setAudioMuted(true);
    if (tab.meta.zoomFactor !== 1) contents.setZoomFactor(tab.meta.zoomFactor);
    this.driver.addTab({
      tabId: tab.info.tabId,
      debugger: contents.debugger as unknown as RelayDebugger,
      url: () => (contents.isDestroyed() ? "" : contents.getURL()),
      title: () => (contents.isDestroyed() ? "" : contents.getTitle()),
    });
    if (!host.window.isDestroyed()) {
      this.extensions.addTab(contents, host.window);
    }
    this.wire(tab);
    const url = tab.info.url || "about:blank";
    void view.webContents.loadURL(url, { userAgent: userAgentForUrl(url, this.identity) }).catch(() => { /* rejects on failed or aborted loads; must not become an unhandled rejection */ });
    if (emit) {
      this.changed();
      this.emitTabMeta();
    }
    return view;
  }

  /** Ensure a sleeping / lazily-restored tab has a live `WebContentsView`. */
  private wakeTab(tab: Tab): WebContentsView {
    return this.materializeTab(tab, true);
  }

  /** Whether a tab is visible in any pane of `host` (single-pane or Split Tab). */
  private isTabVisibleInHost(host: WindowHost, tabId: number): boolean {
    if (host.visibleId === tabId) return true;
    const panes = host.visiblePanes;
    if (panes) {
      for (const pane of panes.values()) {
        if (pane.tabId === tabId) return true;
      }
    }
    return false;
  }

  /** Whether a tab is currently visible on screen in its host window (main or pop-out). */
  private isTabVisible(tab: Tab): boolean {
    const host = this.hostForTab(tab);
    return !host.window.isDestroyed() && this.isTabVisibleInHost(host, tab.info.tabId);
  }

  /** Whether a Web App's main tab is configured to stay live in the background (notifications / tray badge). */
  private isKeepAliveWebAppTab(tab: Tab): boolean {
    if (!tab.info.appId) return false;
    const app = this.webApps.find((item) => item.id === tab.info.appId);
    if (!app || (app.preloadOnStart !== true && !app.showInTray)) return false;
    // Only the app's primary (first) tab must stay awake for background notifications; extra sub-tabs can sleep.
    const first = [...this.tabs.values()].find((item) => item.info.appId === tab.info.appId);
    return first?.info.tabId === tab.info.tabId;
  }

  /** Whether a live tab is eligible for automatic Stage-1 Page Lifecycle freezing. */
  private canAutoFreezeTab(tab: Tab): boolean {
    if (!tab.view || tab.meta?.sleeping || tab.meta?.frozen) return false;
    if (this.isTabVisible(tab)) return false;
    if (tab.info.agentActive || tab.orphan) return false;
    if (tab.info.pinned || tab.meta?.audible) return false;
    if (this.extensions.isLoadedExtensionUrl(tab.info.url)) return false;
    if (this.isKeepAliveWebAppTab(tab)) return false;
    return true;
  }

  /** Whether a live tab is eligible for automatic Memory Saver sleeping. */
  private canAutoSleepTab(tab: Tab): boolean {
    if (!tab.view || tab.meta?.sleeping) return false;
    if (this.isTabVisible(tab)) return false;
    if (tab.info.agentActive || tab.orphan) return false;
    if (tab.info.pinned || tab.meta?.audible) return false;
    if (this.extensions.isLoadedExtensionUrl(tab.info.url)) return false;
    if (this.isKeepAliveWebAppTab(tab)) return false;
    return true;
  }

  /** Capture scroll positions and unsaved non-sensitive form drafts into RAM (never persisted to disk). */
  async captureTabState(tab: Tab, timeoutMs = 400, opts: { ignoreFrozenFlag?: boolean } = {}): Promise<TabStateSnapshot | undefined> {
    if (this.disposed || !tab.view || tab.meta?.sleeping || (!opts.ignoreFrozenFlag && tab.meta?.frozen)) return tab.savedState;
    const contents = tab.view.webContents;
    if (contents.isDestroyed() || typeof contents.executeJavaScript !== "function") return tab.savedState;
    const url = contents.getURL() || tab.info.url;
    const normUrl = normalizeSnapshotUrl(url);
    if (!normUrl) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const raw: unknown = await Promise.race([
        contents.executeJavaScript(buildCaptureTabStateScript(), false),
        new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), timeoutMs); }),
      ]);
      if (this.disposed || contents.isDestroyed()) return tab.savedState;
      const currentUrl = normalizeSnapshotUrl(contents.getURL() || tab.info.url);
      if (currentUrl && currentUrl !== normUrl) return undefined;
      const parsed = parseTabStateSnapshot(raw, url, this.now());
      if (parsed) tab.savedState = parsed;
      else if (tab.savedState && tab.savedState.url === normUrl) tab.savedState = undefined;
      return tab.savedState;
    } catch {
      return tab.savedState;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Restore any captured scroll & form draft state once a woken tab finishes loading the same URL. */
  private restoreSavedTabState(tab: Tab): void {
    const saved = tab.savedState;
    if (!saved || this.disposed || !tab.view) return;
    const contents = tab.view.webContents;
    if (contents.isDestroyed() || typeof contents.executeJavaScript !== "function") return;
    const currentUrl = normalizeSnapshotUrl(contents.getURL() || tab.info.url);
    if (!currentUrl || currentUrl !== saved.url) {
      if (currentUrl) tab.savedState = undefined;
      return;
    }
    tab.savedState = undefined;
    void contents.executeJavaScript(buildRestoreTabStateScript(saved), false).catch(() => {});
  }

  /**
   * Stage 1 pause: freeze a hidden background tab via Chromium Page Lifecycle (`frozen`).
   * Stops JS timers, animations, and background polling (~0% CPU) while keeping DOM/scroll/form state
   * intact for instant resume. Captures scroll/draft snapshot before freezing so Stage 2 sleep can
   * discard the renderer later without waking it.
   */
  freezeTab(tabId: number, opts: { force?: boolean } = {}): boolean {
    const tab = this.tabs.get(tabId);
    if (!tab || !tab.view || tab.meta.sleeping || tab.meta.frozen) return false;
    if (this.isTabVisible(tab) || tab.info.agentActive || tab.orphan) return false;
    if (!opts.force && !this.canAutoFreezeTab(tab)) return false;
    const contents = tab.view.webContents;
    if (contents.isDestroyed()) return false;
    const seq = (tab.lifecycleSeq ?? 0) + 1;
    tab.lifecycleSeq = seq;
    tab.meta.frozen = true;
    diag.info("browser", "tab frozen", { tabId, appId: tab.info.appId, host: hostSummary(tab.info.url) });
    this.emitTabMeta();
    void this.applyFreezeAsync(tab, seq);
    return true;
  }

  private async applyFreezeAsync(tab: Tab, seq: number): Promise<void> {
    if (this.disposed || tab.lifecycleSeq !== seq || !tab.view || !tab.meta.frozen) return;
    const contents = tab.view.webContents;
    if (contents.isDestroyed()) return;
    const normUrl = normalizeSnapshotUrl(contents.getURL() || tab.info.url);
    const hasFreshSnapshot = !!tab.savedState && tab.savedState.url === normUrl && (this.now() - tab.savedState.capturedAt) <= 5_000;
    if (!hasFreshSnapshot && normUrl && typeof contents.executeJavaScript === "function") {
      // Read state BEFORE sending CDP freeze (so JS is still live), keeping `tab.meta.frozen` true so
      // any concurrent `unfreezeTab()` still bumps `lifecycleSeq` and cancels the pending freeze.
      await this.captureTabState(tab, 400, { ignoreFrozenFlag: true });
    }
    if (this.disposed || tab.lifecycleSeq !== seq || !tab.meta.frozen || !tab.view || contents.isDestroyed()) return;
    if (this.isTabVisible(tab) || tab.info.agentActive) {
      tab.meta.frozen = false;
      this.emitTabMeta();
      return;
    }
    await applyWebLifecycleState(contents.debugger as unknown as TabLifecycleDebugger, "frozen");
  }

  /** Resume a frozen tab synchronously in state and fire CDP `active` (for UI switching). */
  unfreezeTab(tab: Tab): boolean {
    if (!tab.meta?.frozen) return false;
    tab.lifecycleSeq = (tab.lifecycleSeq ?? 0) + 1;
    tab.meta.frozen = false;
    tab.lastActiveAt = this.now();
    this.emitTabMeta();
    const contents = tab.view?.webContents;
    if (contents && !contents.isDestroyed()) {
      void applyWebLifecycleState(contents.debugger as unknown as TabLifecycleDebugger, "active");
    }
    return true;
  }

  /** Resume a frozen tab and await CDP `active` so JS execution is ready before agent automation runs. */
  private async unfreezeTabAsync(tab: Tab): Promise<void> {
    if (!tab.meta?.frozen) return;
    tab.lifecycleSeq = (tab.lifecycleSeq ?? 0) + 1;
    tab.meta.frozen = false;
    tab.lastActiveAt = this.now();
    this.emitTabMeta();
    const contents = tab.view?.webContents;
    if (contents && !contents.isDestroyed()) {
      await applyWebLifecycleState(contents.debugger as unknown as TabLifecycleDebugger, "active");
    }
  }

  /**
   * Stage 2 sleep: discard a tab's Chromium renderer and GPU surfaces while preserving its tab entry
   * (URL, title, favicon, pinned state, zoom, mute) and any in-memory scroll/form-draft snapshot.
   * Re-selecting or navigating the tab wakes it transparently.
   */
  sleepTab(tabId: number, opts: { force?: boolean } = {}): boolean {
    const tab = this.tabs.get(tabId);
    if (!tab || !tab.view) return false;
    if (this.isTabVisible(tab) || tab.info.agentActive || tab.orphan) return false;
    if (!opts.force && !this.canAutoSleepTab(tab)) return false;
    const host = this.hostForTab(tab);
    const view = tab.view;
    const contents = view.webContents;
    if (!contents.isDestroyed()) {
      const liveUrl = contents.getURL();
      if (liveUrl) tab.info.url = liveUrl;
      const liveTitle = contents.getTitle();
      if (liveTitle && liveTitle !== liveUrl) tab.info.title = liveTitle;
    }
    if (tab.savedState && tab.savedState.url !== normalizeSnapshotUrl(tab.info.url)) {
      tab.savedState = undefined;
    }
    tab.lifecycleSeq = (tab.lifecycleSeq ?? 0) + 1;
    this.detachTabView(host, tab);
    tab.view = undefined;
    this.tabFocus.forget(tabId);
    this.extensions.removeTab(contents);
    this.driver.removeTab(tabId);
    try { if (contents.debugger.isAttached()) contents.debugger.detach(); } catch { /* already gone */ }
    if (!contents.isDestroyed()) contents.close();
    tab.info.loading = false;
    tab.info.canGoBack = false;
    tab.info.canGoForward = false;
    tab.meta.sleeping = true;
    tab.meta.frozen = false;
    tab.meta.audible = false;
    diag.info("browser", "tab slept", { tabId, appId: tab.info.appId, host: hostSummary(tab.info.url) });
    this.changed();
    this.emitTabMeta();
    return true;
  }

  /** Capture live scroll/draft state (if not already frozen) and then put a tab to sleep. */
  async sleepTabAsync(tabId: number, opts: { force?: boolean } = {}): Promise<boolean> {
    const tab = this.tabs.get(tabId);
    if (!tab || !tab.view) return false;
    if (this.isTabVisible(tab) || tab.info.agentActive || tab.orphan) return false;
    if (!opts.force && !this.canAutoSleepTab(tab)) return false;
    if (!tab.meta.frozen) {
      await this.captureTabState(tab, 400);
    }
    return this.sleepTab(tabId, opts);
  }

  /**
   * Two-stage Memory Saver sweep:
   *  - Stage 2: discard background tabs idle >= `sleepAfterMinutes` (or all eligible when `forceAllEligible`).
   *  - Stage 1: freeze remaining live background tabs idle >= `freezeAfterMinutes` (when > 0).
   */
  sleepIdleTabs(opts: { forceAllEligible?: boolean } = {}): { slept: number; frozen: number } {
    if (this.disposed) return { slept: 0, frozen: 0 };
    const prefs = this.storage.getPrefs();
    if (!opts.forceAllEligible && !prefs.memorySaver) return { slept: 0, frozen: 0 };
    const sleepCutoff = this.now() - Math.max(1, prefs.sleepAfterMinutes) * 60_000;
    const freezeMinutes = prefs.freezeAfterMinutes ?? DEFAULT_BROWSER_PREFS.freezeAfterMinutes;
    const freezeCutoff = freezeMinutes > 0 ? this.now() - freezeMinutes * 60_000 : undefined;
    let slept = 0;
    let frozen = 0;
    for (const tab of [...this.tabs.values()]) {
      if (!this.canAutoSleepTab(tab)) continue;
      if (opts.forceAllEligible || tab.lastActiveAt <= sleepCutoff) {
        if (this.sleepTab(tab.info.tabId)) slept++;
      } else if (freezeCutoff !== undefined && tab.lastActiveAt <= freezeCutoff && this.canAutoFreezeTab(tab)) {
        if (this.freezeTab(tab.info.tabId)) frozen++;
      }
    }
    return { slept, frozen };
  }

  /** Async Memory Saver sweep that captures scroll/form drafts before discarding non-frozen tabs. */
  async sleepIdleTabsAsync(opts: { forceAllEligible?: boolean } = {}): Promise<{ slept: number; frozen: number }> {
    if (this.disposed) return { slept: 0, frozen: 0 };
    const prefs = this.storage.getPrefs();
    if (!opts.forceAllEligible && !prefs.memorySaver) return { slept: 0, frozen: 0 };
    const sleepCutoff = this.now() - Math.max(1, prefs.sleepAfterMinutes) * 60_000;
    const toCapture: Tab[] = [];
    for (const tab of this.tabs.values()) {
      if (!this.canAutoSleepTab(tab) || tab.meta.frozen) continue;
      if (opts.forceAllEligible || tab.lastActiveAt <= sleepCutoff) toCapture.push(tab);
    }
    if (toCapture.length > 0) {
      await Promise.all(toCapture.map((tab) => this.captureTabState(tab, 400)));
    }
    return this.sleepIdleTabs(opts);
  }

  /** Whether a regular browser tab is eligible for automatic inactivity closing (Tab Wrangler). */
  private canAutoWrangleTab(tab: Tab): boolean {
    if (tab.info.appId) return false;
    if (this.isTabVisible(tab)) return false;
    if (tab.info.pinned || tab.meta.audible) return false;
    if (tab.info.agentActive || tab.orphan) return false;
    if (this.extensions?.isLoadedExtensionUrl?.(tab.info.url)) return false;
    return true;
  }

  /**
   * Auto-tidy idle regular browser tabs (Tab Wrangler): closes the oldest unpinned, silent,
   * non-visible, non-agent tabs past `autoTidyAfterMinutes`, while preserving at least
   * `autoTidyMinTabs` open regular tabs. Closed tabs persist in the History tab corral.
   */
  wrangleIdleTabs(opts: { forceAllEligible?: boolean } = {}): { wrangled: number; tabs: PodBrowserTab[] } {
    if (this.disposed) return { wrangled: 0, tabs: this.list() };
    const prefs = this.storage.getPrefs();
    if (!opts.forceAllEligible && !prefs.autoTidyTabs) return { wrangled: 0, tabs: this.list() };
    const regularTabs = [...this.tabs.values()].filter((t) => !t.info.appId);
    const minTabs = Math.max(0, prefs.autoTidyMinTabs ?? DEFAULT_BROWSER_PREFS.autoTidyMinTabs);
    const maxToClose = regularTabs.length - minTabs;
    if (maxToClose <= 0) return { wrangled: 0, tabs: this.list() };
    const cutoff = this.now() - Math.max(1, prefs.autoTidyAfterMinutes ?? DEFAULT_BROWSER_PREFS.autoTidyAfterMinutes) * 60_000;
    const candidates = regularTabs
      .filter((tab) => this.canAutoWrangleTab(tab) && (opts.forceAllEligible || tab.lastActiveAt <= cutoff))
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt);
    let wrangled = 0;
    for (const tab of candidates) {
      if (wrangled >= maxToClose) break;
      this.closeTab(tab.info.tabId, { reason: "wrangled" });
      wrangled++;
    }
    if (wrangled > 0) diag.info("browser", "auto-tidied idle tabs", { wrangled });
    return { wrangled, tabs: this.list() };
  }

  /**
   * Bounds for a newly created (hidden) tab in `host`: its last stage rect, else its window (the main window
   * minus the sidebar; a pop-out has none), else 1280x800.
   */
  private initialTabBounds(host: WindowHost = this.mainHost): Rect {
    if (host.lastStageBounds) return { ...host.lastStageBounds };
    const win = host.window;
    let content: { width: number; height: number } | undefined;
    try { content = win.isDestroyed() ? undefined : win.getContentBounds(); } catch { content = undefined; }
    const left = host === this.mainHost ? SIDEBAR_WIDTH : 0;
    const width = (content?.width ?? 0) - left;
    const height = content?.height ?? 0;
    if (width < 640 || height < 400) return { x: left, y: 0, ...FALLBACK_TAB_BOUNDS };
    return { x: left, y: 0, width, height };
  }

  closeTab(tabId: number, opts: { reason?: "manual" | "wrangled" } = {}): { tabs: PodBrowserTab[] } {
    const tab = this.tabs.get(tabId);
    if (!tab) return { tabs: this.list() };
    if (tab.info.url && tab.info.url !== "about:blank") {
      this.closedTabs.unshift({ url: tab.info.url, title: tab.info.title, pinned: tab.info.pinned, appId: tab.info.appId });
      if (this.closedTabs.length > MAX_CLOSED_TABS) this.closedTabs.length = MAX_CLOSED_TABS;
      if (!tab.info.appId && isTrackableUrl(tab.info.url) && this.storage?.recordClosedTab) {
        const nextClosed = this.storage.recordClosedTab({
          url: tab.info.url,
          title: tab.info.title || tab.info.url,
          ...(tab.info.favIconUrl && { favIconUrl: tab.info.favIconUrl }),
          reason: opts.reason ?? "manual",
          ...(tab.info.pinned ? { pinned: true } : {}),
          closedAt: new Date(this.now()).toISOString(),
        });
        this.emitClosedTabs(nextClosed);
      }
    }
    this.tabs.delete(tabId);
    this.agentOpenedTabs.delete(tabId);
    this.tabFocus.forget(tabId);
    tab.generation++;
    tab.abortAction?.(new Error("Tab was closed"));
    const host = this.hostForTab(tab);
    // Read before the view goes away: removing the focused view leaves the window without a first responder.
    const wasVisible = this.isTabVisibleInHost(host, tabId);
    const wasActive = host.visibleId === tabId;
    const hostFocused = !this.disposed && !host.window.isDestroyed() && host.window.isFocused();
    if (tab.view) {
      const contents = tab.view.webContents;
      this.detachTabView(host, tab);
      this.extensions.removeTab(contents);
      this.driver.removeTab(tabId);
      try { if (contents.debugger.isAttached()) contents.debugger.detach(); } catch { /* already gone */ }
      if (!contents.isDestroyed()) contents.close();
    }
    const panes = this.panesOf(host);
    for (const [paneKey, entry] of panes) {
      if (entry.tabId === tabId) panes.delete(paneKey);
    }
    if (wasActive) {
      host.visibleId = [...panes.values()][0]?.tabId;
    }
    if (tab.info.active) {
      const next = tab.info.appId
        ? [...this.tabs.values()].filter((item) => item.info.appId === tab.info.appId).at(-1)
        : [...this.tabs.values()].filter((item) => !item.info.appId).at(-1);
      if (next) next.info.active = true;
    }
    const popped = isPopoutHost(host) && this.popouts.get(host.key) === host ? host : undefined;
    if (popped && !this.disposed && popped.target.kind === "app" && this.tabsForTarget(popped.target).length === 0) {
      // A popped-out Web App closes with its last tab; a popped-out Browser keeps its window (Start Page).
      if (!popped.window.isDestroyed()) popped.window.close();
      this.releasePopout(popped);
    } else if (popped?.bare && !this.disposed) {
      // No shell UI to hold focus: the next page takes it.
      this.layoutBarePopout(popped, hostFocused);
    } else if (wasVisible && hostFocused) {
      // The shell holds the keyboard until it shows the next tab, so another ⌘W works without a click.
      this.focusShell(host);
    }
    this.changed();
    this.emitTabMeta();
    return { tabs: this.list() };
  }

  updateTab(input: DesktopTabUpdateInput): { tab: PodBrowserTab; tabs: PodBrowserTab[] } {
    const tab = this.require(input.tabId);
    if (input.appId !== undefined && input.appId !== tab.info.appId) {
      const nextAppId = input.appId.trim() || undefined;
      tab.info.appId = nextAppId;
      if (nextAppId) {
        tab.info.pinned = false;
        tab.homeUrl = input.homeUrl ?? tab.info.url;
        if (tab.info.favIconUrl) this.tray.setFavicon(nextAppId, tab.info.favIconUrl);
      } else {
        delete tab.homeUrl;
      }
      this.scheduleSaveSession();
    }
    if (input.pinned !== undefined) {
      tab.info.pinned = input.pinned;
      if (input.pinned && tab.meta?.frozen) this.unfreezeTab(tab);
    }
    if (input.active) {
      this.activate(input.tabId);
      // Activating the visible Web App (incl. re-clicking it in the sidebar) hands it keyboard focus.
      const host = this.hostForTab(tab);
      if (tab.info.appId && host.visibleId === input.tabId) host.focus.focusTab();
    }
    if (input.paused !== undefined && input.paused !== tab.info.paused) {
      tab.info.paused = input.paused;
      if (input.paused) this.takeOver(tab);
      else this.bridge.restore(input.tabId);
    }
    this.changed();
    return { tab: { ...tab.info }, tabs: this.list() };
  }

  async navigateTab(input: DesktopTabNavigateInput): Promise<{ tab: PodBrowserTab }> {
    const tab = this.require(input.tabId);
    tab.lastActiveAt = this.now();
    if (!tab.view) {
      if (input.action === "stop" || input.action === "back" || input.action === "forward") {
        return { tab: { ...tab.info } };
      }
      if (input.url !== undefined) {
        const url = this.resolveNavigableUrl(input.url);
        if (!url) throw new Error("Only http(s) URLs without credentials can be opened");
        if (tab.savedState && tab.savedState.url !== normalizeSnapshotUrl(url)) tab.savedState = undefined;
        tab.info.url = url;
      } else if (input.action === "hard-reload") {
        tab.savedState = undefined;
      } else if (input.action !== "reload") {
        throw new Error("A URL or navigation action is required");
      }
      this.wakeTab(tab);
      return { tab: { ...tab.info } };
    }
    if (tab.meta?.frozen) this.unfreezeTab(tab);
    const contents = tab.view.webContents;
    const history = contents.navigationHistory;
    if (input.action === "back") { if (history.canGoBack()) history.goBack(); }
    else if (input.action === "forward") { if (history.canGoForward()) history.goForward(); }
    else if (input.action === "reload") contents.reload();
    else if (input.action === "hard-reload") { tab.savedState = undefined; contents.reloadIgnoringCache(); }
    else if (input.action === "stop") contents.stop();
    else if (input.url !== undefined) {
      const url = this.resolveNavigableUrl(input.url);
      if (!url) throw new Error("Only http(s) URLs without credentials can be opened");
      if (tab.savedState && tab.savedState.url !== normalizeSnapshotUrl(url)) tab.savedState = undefined;
      tab.info.url = url;
      void contents.loadURL(url, { userAgent: userAgentForUrl(url, this.identity) }).catch(() => { /* navigation errors surface as page state */ });
    } else {
      throw new Error("A URL or navigation action is required");
    }
    this.changed();
    return { tab: { ...tab.info } };
  }

  /* -------------- basic browser features (Find, Zoom, Audio, Tabs, Bookmarks, History, Downloads, Prefs, Extensions) -------------- */

  findInPage(input: { tabId: number; text: string; forward?: boolean; findNext?: boolean; matchCase?: boolean }): void {
    const tab = this.tabs.get(input.tabId);
    if (!tab?.view || tab.view.webContents.isDestroyed()) return;
    if (tab.meta?.frozen) this.unfreezeTab(tab);
    const text = input.text ?? "";
    if (!text) {
      tab.view.webContents.stopFindInPage("clearSelection");
      const win = this.hostForTab(tab).window;
      if (!this.disposed && !win.isDestroyed()) {
        win.webContents.send(EVENTS.browserFindResult, { tabId: input.tabId, activeMatchOrdinal: 0, matches: 0, finalUpdate: true });
      }
      return;
    }
    tab.view.webContents.findInPage(text, {
      forward: input.forward !== false,
      findNext: !!input.findNext,
      matchCase: !!input.matchCase,
    });
  }

  stopFindInPage(tabId: number): void {
    const tab = this.tabs.get(tabId);
    if (!tab?.view || tab.view.webContents.isDestroyed()) return;
    tab.view.webContents.stopFindInPage("clearSelection");
  }

  setZoom(input: { tabId: number; action: "in" | "out" | "reset" | number }): { zoomFactor: number } {
    const tab = this.require(input.tabId);
    const contents = tab.view?.webContents;
    let next = contents && !contents.isDestroyed() ? contents.getZoomFactor() : tab.meta.zoomFactor;
    if (input.action === "reset") next = 1;
    else if (input.action === "in") next = Math.min(ZOOM_MAX, Math.round((next + ZOOM_STEP) * 100) / 100);
    else if (input.action === "out") next = Math.max(ZOOM_MIN, Math.round((next - ZOOM_STEP) * 100) / 100);
    else if (typeof input.action === "number" && Number.isFinite(input.action)) next = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, input.action));
    if (contents && !contents.isDestroyed()) contents.setZoomFactor(next);
    tab.meta.zoomFactor = next;
    this.emitTabMeta();
    return { zoomFactor: next };
  }

  toggleMute(tabId: number): { muted: boolean } {
    const tab = this.require(tabId);
    const contents = tab.view?.webContents;
    const muted = contents && !contents.isDestroyed() ? !contents.isAudioMuted() : !tab.meta.muted;
    if (contents && !contents.isDestroyed()) contents.setAudioMuted(muted);
    tab.meta.muted = muted;
    this.emitTabMeta();
    return { muted };
  }

  duplicateTab(tabId: number): { tab: PodBrowserTab; tabs: PodBrowserTab[] } {
    const source = this.require(tabId);
    return this.openTab({
      url: source.info.url,
      ...(source.info.appId && { appId: source.info.appId, homeUrl: source.homeUrl, newTab: true }),
      activate: true,
    });
  }

  reopenClosedTab(): { tab?: PodBrowserTab; tabs: PodBrowserTab[] } {
    const last = this.closedTabs.shift();
    if (!last) {
      const persisted = this.storage?.listClosedTabs(undefined, 1)[0];
      if (!persisted) return { tabs: this.list() };
      const restored = this.restoreClosedTab(persisted.id);
      return { ...(restored.tab && { tab: restored.tab }), tabs: restored.tabs };
    }
    if (!last.appId && this.storage?.listClosedTabs) {
      const match = this.storage.listClosedTabs(undefined, 20).find((c) => c.url === last.url);
      if (match) this.emitClosedTabs(this.storage.removeClosedTab(match.id));
    }
    const opened = this.openTab({
      url: last.url,
      pinned: last.pinned,
      ...(last.appId && { appId: last.appId, newTab: true }),
      activate: true,
    });
    if (last.appId) this.emitAppRoute(last.appId, opened.tab.tabId, true);
    else this.revealBrowserTab(opened.tab.tabId);
    return opened;
  }

  listClosedTabs(input?: { query?: string; limit?: number }): ClosedTabEntry[] {
    return this.storage.listClosedTabs(input?.query, input?.limit);
  }

  restoreClosedTab(id: string): { tab?: PodBrowserTab; tabs: PodBrowserTab[]; closedTabs: ClosedTabEntry[] } {
    const entry = this.storage.listClosedTabs(undefined, 500).find((c) => c.id === id);
    if (!entry) return { tabs: this.list(), closedTabs: this.storage.listClosedTabs() };
    const closedTabs = this.storage.removeClosedTab(id);
    // Keep the in-memory reopen stack aligned so ⇧⌘T doesn't reopen the same URL twice.
    const memIdx = this.closedTabs.findIndex((c) => !c.appId && c.url === entry.url);
    if (memIdx >= 0) this.closedTabs.splice(memIdx, 1);
    const opened = this.openTab({
      url: entry.url,
      pinned: Boolean(entry.pinned),
      activate: true,
    });
    this.revealBrowserTab(opened.tab.tabId);
    this.emitClosedTabs(closedTabs);
    return { tab: opened.tab, tabs: opened.tabs, closedTabs };
  }

  removeClosedTab(id: string): ClosedTabEntry[] {
    const next = this.storage.removeClosedTab(id);
    this.emitClosedTabs(next);
    return next;
  }

  clearClosedTabs(): ClosedTabEntry[] {
    this.closedTabs.length = 0;
    const next = this.storage.clearClosedTabs();
    this.emitClosedTabs(next);
    return next;
  }

  closeOtherTabs(tabId: number): { tabs: PodBrowserTab[] } {
    const target = this.tabs.get(tabId);
    if (!target) return { tabs: this.list() };
    const sameGroup = [...this.tabs.values()].filter((t) => t.info.appId === target.info.appId && t.info.tabId !== tabId && !t.info.pinned);
    for (const t of sameGroup) this.closeTab(t.info.tabId);
    return { tabs: this.list() };
  }

  closeTabsToRight(tabId: number): { tabs: PodBrowserTab[] } {
    const target = this.tabs.get(tabId);
    if (!target) return { tabs: this.list() };
    const group = [...this.tabs.values()].filter((t) => t.info.appId === target.info.appId);
    const idx = group.findIndex((t) => t.info.tabId === tabId);
    if (idx < 0) return { tabs: this.list() };
    for (const t of group.slice(idx + 1)) {
      if (!t.info.pinned) this.closeTab(t.info.tabId);
    }
    return { tabs: this.list() };
  }

  printTab(tabId: number): void {
    const tab = this.tabs.get(tabId);
    if (tab?.view && !tab.view.webContents.isDestroyed()) tab.view.webContents.print();
  }

  getTabMeta(): Record<number, BrowserTabMeta> {
    const out: Record<number, BrowserTabMeta> = {};
    for (const [id, tab] of this.tabs) out[id] = { ...tab.meta };
    return out;
  }

  listBookmarks(): BrowserBookmark[] { return this.storage.listBookmarks(); }

  toggleBookmark(input: { url: string; title?: string; favIconUrl?: string }): { bookmarked: boolean; bookmarks: BrowserBookmark[] } {
    const res = this.storage.toggleBookmark(input);
    this.emitBookmarks(res.bookmarks);
    return res;
  }

  updateBookmark(input: { id: string; title?: string; url?: string }): BrowserBookmark[] {
    const next = this.storage.updateBookmark(input.id, input);
    this.emitBookmarks(next);
    return next;
  }

  removeBookmark(idOrUrl: string): BrowserBookmark[] {
    const next = this.storage.removeBookmark(idOrUrl);
    this.emitBookmarks(next);
    return next;
  }

  listHistory(input?: { query?: string; limit?: number }): BrowserHistoryEntry[] {
    return this.storage.listHistory(input?.query, input?.limit);
  }

  deleteHistory(url: string): BrowserHistoryEntry[] { return this.storage.deleteHistory(url); }
  clearHistory(): BrowserHistoryEntry[] { return this.storage.clearHistory(); }

  listDownloads(): BrowserDownloadItem[] { return this.storage.listDownloads(); }

  downloadAction(input: { id?: string; action: "pause" | "resume" | "cancel" | "open" | "reveal" | "clear" }): BrowserDownloadItem[] {
    if (input.action === "clear") {
      const next = this.storage.clearFinishedDownloads();
      this.emitDownloads(next);
      return next;
    }
    const id = input.id;
    if (!id) return this.storage.listDownloads();
    const active = this.activeDownloads.get(id);
    if (input.action === "pause" && active && !active.isPaused()) active.pause();
    else if (input.action === "resume" && active && active.canResume()) active.resume();
    else if (input.action === "cancel" && active) active.cancel();
    else {
      const record = this.storage.listDownloads().find((d) => d.id === id);
      if (record?.savePath) {
        if (input.action === "open") void shell.openPath(record.savePath);
        else if (input.action === "reveal") shell.showItemInFolder(record.savePath);
      }
    }
    return this.storage.listDownloads();
  }

  getPrefs(): BrowserPrefs { return this.storage.getPrefs(); }

  setPrefs(patch: Partial<BrowserPrefs>): BrowserPrefs {
    const next = this.storage.setPrefs(patch);
    this.broadcast(EVENTS.browserPrefsChanged, next);
    return next;
  }

  listExtensions(tabId?: number): BrowserExtensionInfo[] {
    const wcId = tabId !== undefined ? this.tabs.get(tabId)?.view?.webContents.id : undefined;
    return this.extensions.list(wcId);
  }

  /** Pick an unpacked extension folder (the dialog is parented to the asking shell window). */
  loadUnpackedExtension(sender?: WebContents): Promise<{ added?: BrowserExtensionInfo; extensions: BrowserExtensionInfo[] }> {
    return this.extensions.loadUnpacked(this.hostForSender(sender).window);
  }

  setExtensionEnabled(input: { id: string; enabled: boolean }): Promise<BrowserExtensionInfo[]> {
    return this.extensions.setEnabled(input.id, input.enabled);
  }

  removeExtension(id: string): BrowserExtensionInfo[] {
    return this.extensions.remove(id);
  }

  openExtensionPopup(input: { id: string; tabId?: number; anchorRect: Rect }, sender?: WebContents): void {
    const host = this.hostForSender(sender);
    const tab = (input.tabId !== undefined ? this.tabs.get(input.tabId) : undefined)
      ?? (host.visibleId !== undefined ? this.tabs.get(host.visibleId) : undefined)
      ?? [...this.tabs.values()].find((t) => t.info.active);
    if (!tab?.view) {
      this.extensions.openOptions(input.id);
      return;
    }
    this.extensions.openPopup(input.id, tab.view.webContents.id, input.anchorRect);
  }

  openExtensionOptions(input: { id: string; page?: string }): void {
    this.extensions.openOptions(input.id, input.page);
  }

  openExtensionMenu(input: { id: string; anchorRect: Rect }, sender?: WebContents): void {
    this.extensions.openContextMenu(input.id, this.hostForSender(sender).window, input.anchorRect);
  }

  private emitBookmarks(bookmarks: BrowserBookmark[]): void {
    this.broadcast(EVENTS.browserBookmarksChanged, bookmarks);
  }

  private emitDownloads(downloads: BrowserDownloadItem[]): void {
    this.broadcast(EVENTS.browserDownloadsChanged, downloads);
  }

  private emitClosedTabs(closedTabs: ClosedTabEntry[]): void {
    this.broadcast(EVENTS.browserClosedTabsChanged, closedTabs);
  }

  private emitTabMeta(): void {
    if (this.disposed || this.metaTimer) return;
    this.metaTimer = setTimeout(() => {
      this.metaTimer = undefined;
      this.broadcast(EVENTS.browserTabMetaChanged, this.getTabMeta());
    }, 30);
  }

  private scheduleSaveSession(): void {
    if (this.disposed || this.sessionTimer) return;
    this.sessionTimer = setTimeout(() => {
      this.sessionTimer = undefined;
      if (this.disposed) return;
      this.saveSessionNow();
    }, 500);
  }

  private saveSessionNow(): void {
    this.storage.saveSession([...this.tabs.values()]
      .filter((t) => !t.info.appId)
      .map((t) => ({
        url: t.info.url,
        ...(t.info.title && { title: t.info.title }),
        ...(t.info.favIconUrl && { favIconUrl: t.info.favIconUrl }),
        pinned: t.info.pinned,
        active: t.info.active,
      })));
  }

  private restoreSessionIfEnabled(): void {
    if (!this.storage.getPrefs().restoreSession) return;
    const saved = this.storage.readSession();
    if (saved.length === 0) return;
    // Only restore if no non-app browser tabs have been opened yet.
    if ([...this.tabs.values()].some((t) => !t.info.appId)) return;
    let activeTabId: number | undefined;
    for (const item of saved) {
      try {
        // Restore lazily (zero renderer / GPU RAM until the user opens the Browser and views the tab).
        const opened = this.openTab({
          url: item.url,
          pinned: item.pinned,
          activate: false,
          lazy: true,
          ...(item.title && { title: item.title }),
          ...(item.favIconUrl && { favIconUrl: item.favIconUrl }),
        });
        if (item.active) activeTabId = opened.tab.tabId;
      } catch { /* ignore invalid saved url */ }
    }
    // Mark the previously active tab as active without waking its renderer until shown.
    const chosenId = activeTabId ?? [...this.tabs.values()].find((t) => !t.info.appId)?.info.tabId;
    if (chosenId !== undefined) {
      for (const tab of this.tabs.values()) {
        if (!tab.info.appId) tab.info.active = tab.info.tabId === chosenId;
      }
      this.changed();
    }
  }

  private wireDownloads(): void {
    this.ses.on("will-download", (_event, item) => {
      const id = `dl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const downloadsDir = electronApp.getPath("downloads");
      const filename = item.getFilename() || "download";
      const savePath = uniqueDownloadPath(downloadsDir, filename);
      item.setSavePath(savePath);
      this.activeDownloads.set(id, item);

      const startedAt = new Date().toISOString();
      const snapshot = (state: BrowserDownloadItem["state"]): BrowserDownloadItem => ({
        id,
        filename,
        url: item.getURL(),
        savePath: item.getSavePath() || savePath,
        receivedBytes: item.getReceivedBytes(),
        totalBytes: item.getTotalBytes(),
        state,
        paused: item.isPaused(),
        startedAt,
      });

      this.emitDownloads(this.storage.upsertDownload(snapshot("progressing")));
      let lastPush = Date.now();
      item.on("updated", (_e, state) => {
        const now = Date.now();
        if (now - lastPush < 120 && state === "progressing") return;
        lastPush = now;
        this.emitDownloads(this.storage.upsertDownload(snapshot(state === "interrupted" ? "interrupted" : "progressing")));
      });
      item.once("done", (_e, state) => {
        this.activeDownloads.delete(id);
        const finalState: BrowserDownloadItem["state"] =
          state === "completed" ? "completed" : state === "cancelled" ? "cancelled" : "interrupted";
        this.emitDownloads(this.storage.upsertDownload(snapshot(finalState)));
      });
    });
  }

  /**
   * Position one visible tab pane inside the calling shell's stage, or hide that pane / window's tab views.
   * Each shell window (main or pop-out, by `sender`) only lays out the tabs it hosts.
   * Single-pane callers omit `paneId` (default `"main"`); Split Tabs pass `"left"` / `"right"` so two native
   * `WebContentsView`s remain visible side-by-side in the same host window.
   */
  setBounds(bounds: DesktopTabBounds, sender?: WebContents): void {
    const host = this.hostForSender(sender);
    const owned = (tab: Tab) => this.hostForTab(tab) === host;
    const paneId = bounds.paneId || "main";
    const target = bounds.tabId !== undefined ? this.tabs.get(bounds.tabId) : undefined;
    const show = bounds.visible && !!target && owned(target) && bounds.width > 0 && bounds.height > 0;
    const rect: Rect | undefined = show ? {
      x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.max(1, Math.round(bounds.width)), height: Math.max(1, Math.round(bounds.height)),
    } : undefined;

    const panes = this.panesOf(host);
    if (paneId === "main") {
      panes.clear();
      if (show && target && rect) panes.set("main", { tabId: target.info.tabId, rect });
    } else {
      panes.delete("main");
      if (show && target && rect) {
        for (const [k, entry] of panes) {
          if (k !== paneId && entry.tabId === target.info.tabId) panes.delete(k);
        }
        panes.set(paneId, { tabId: target.info.tabId, rect });
      } else {
        const currentPane = panes.get(paneId);
        if (currentPane && (bounds.tabId === undefined || currentPane.tabId === bounds.tabId)) {
          panes.delete(paneId);
        }
      }
    }

    // Prune any stale pane pointing at a tab no longer owned by this host.
    const visibleByTabId = new Map<number, Rect>();
    for (const [k, entry] of panes) {
      const t = this.tabs.get(entry.tabId);
      if (!t || !owned(t)) {
        panes.delete(k);
        continue;
      }
      if (!t.view) this.wakeTab(t);
      visibleByTabId.set(entry.tabId, entry.rect);
    }

    const win = host.window;
    // Snapshot focus ownership BEFORE attaching/detaching native views: Electron can transiently focus a
    // view inside `addChildView`, which must not masquerade as user intent or steal focus from the shell / active pane.
    const preFocusedTabIds = new Set<number>();
    for (const [tabId, tab] of this.tabs) {
      if (!owned(tab) || !tab.view) continue;
      if (!tab.view.webContents.isDestroyed() && tab.view.webContents.isFocused()) preFocusedTabIds.add(tabId);
    }
    const shellFocused = () => !win.isDestroyed() && !win.webContents?.isDestroyed?.() && !!win.webContents?.isFocused?.();
    const shellWasFocused = shellFocused();

    // Pass 1: attach and show every visible pane first (zero blank flash on tab switches).
    let anyAttached = false;
    for (const [tabId, paneRect] of visibleByTabId) {
      const tab = this.tabs.get(tabId);
      if (!tab?.view) continue;
      if (tab.meta?.frozen) this.unfreezeTab(tab);
      tab.view.setBounds(paneRect);
      host.lastStageBounds = paneRect;
      tab.lastActiveAt = this.now();
      if (this.attachTabView(host, tab)) anyAttached = true;
      if (!tab.view.getVisible()) tab.view.setVisible(true);
    }

    // Pass 2: hide and detach every other tab owned by this host so its AXWebArea leaves the window tree.
    let detachedFocusedTab = false;
    for (const [tabId, tab] of this.tabs) {
      if (!owned(tab) || !tab.view || visibleByTabId.has(tabId)) continue;
      const wasVisible = tab.view.getVisible();
      if (wasVisible) tab.view.setVisible(false);
      if (wasVisible || tab.attachedWindow === win) {
        if (preFocusedTabIds.has(tabId)) detachedFocusedTab = true;
        this.detachTabView(host, tab);
      }
      if (wasVisible && !tab.meta?.frozen && !tab.meta?.sleeping) {
        void this.captureTabState(tab, 400);
      }
    }

    // Newly attached tab views stack on top of contentView: keep floating chrome overlays above them.
    if (anyAttached) host.overlays?.raise();

    let next: number | undefined;
    if (visibleByTabId.size === 0) {
      next = undefined;
    } else if (show && bounds.tabId !== undefined && (
      paneId === "main"
      || bounds.active === true
      || host.visibleId === undefined
      || !visibleByTabId.has(host.visibleId)
    )) {
      next = bounds.tabId;
    } else if (host.visibleId !== undefined && visibleByTabId.has(host.visibleId)) {
      next = host.visibleId;
    } else {
      next = visibleByTabId.keys().next().value;
    }

    if (next !== host.visibleId) {
      const prev = host.visibleId !== undefined ? this.tabs.get(host.visibleId) : undefined;
      if (prev) {
        prev.lastActiveAt = this.now();
        this.sendTabOverlay(prev, EVENTS.tabTargetUrl, "");
      }
      if (!this.disposed && !win.isDestroyed()) {
        win.webContents.send(EVENTS.browserTargetUrl, { tabId: next ?? host.visibleId ?? 0, url: "" });
      }
      host.visibleId = next;
      // Hiding a focused tab (`prev`), or one `closeTab` already removed, leaves nothing focused: the shell must take
      // the keyboard explicitly, or macOS strands it on the hidden / gone WebContentsView.
      const handToShell = () => {
        if (!this.disposed && !win.isDestroyed() && win.isFocused() && (prev || !win.webContents.isFocused())) this.focusShell(host);
        else host.focus.releaseToShell();
      };
      if (next !== undefined) {
        this.activate(next);
        const shown = this.tabs.get(next);
        const linkFocus = this.linkTabFocus;
        const openedFromLink = !!linkFocus && linkFocus.tabId === next && Date.now() <= linkFocus.until;
        if (openedFromLink || (linkFocus && Date.now() > linkFocus.until)) this.linkTabFocus = undefined;
        // In split mode, only auto-claim keyboard focus for the pane explicitly marked active (or a single-pane Web App).
        const allowAutoFocus = paneId === "main" || bounds.active !== false;
        if (allowAutoFocus && (shown?.info.appId || openedFromLink)) {
          // Web Apps take keyboard focus when shown (no address bar to type into), and so does a
          // page the user just opened from a link (blank ⌘T tabs keep the address bar focused).
          host.focus.focusTab();
        } else if (allowAutoFocus && (!shown?.view || shown.view.webContents.isDestroyed() || !preFocusedTabIds.has(next))) {
          // Browser tabs keep the shell's focus (address bar on a fresh tab) until the page is clicked.
          handToShell();
        }
      } else {
        // Switching from a Web App / Browser tab to a shell view (Board, Automations, Agents, Settings…)
        // hides the focused WebContentsView; hand keyboard focus explicitly back to the shell so
        // ⌘1–9, ⌘P, C, / etc. keep working immediately without requiring a click.
        handToShell();
      }
    } else if ((anyAttached || detachedFocusedTab) && !this.disposed && !win.isDestroyed() && win.isFocused()) {
      // Mounting or unmounting an inactive split pane must not steal focus from the active pane or shell.
      const activeTab = next !== undefined ? this.tabs.get(next) : undefined;
      if (next !== undefined && preFocusedTabIds.has(next)) {
        if (!activeTab?.view || activeTab.view.webContents.isDestroyed() || !activeTab.view.webContents.isFocused()) {
          host.focus.focusTab();
        }
      } else if (shellWasFocused && !shellFocused()) {
        this.focusShell(host);
      } else if (detachedFocusedTab && !shellFocused()) {
        if (activeTab?.info.appId) host.focus.focusTab();
        else this.focusShell(host);
      }
    }
    // A tab hidden here (another app / tab / shell view on screen) must stop observing focus.
    this.syncTabFocus();
  }

  /** Hand keyboard focus to one of the calling shell's on-screen tabs. Pure focus move: no activation, routing or renderer echo. */
  focusTab(tabId: number, sender?: WebContents): void {
    if (this.disposed) return;
    const host = this.hostForSender(sender);
    if (!this.isTabVisibleInHost(host, tabId)) return;
    host.visibleId = tabId;
    host.focus.focusTab();
  }

  /** Hand keyboard focus back to the calling shell window's renderer (e.g. ⌘⌘ focusing the sidebar). */
  focusShellForSender(sender?: WebContents): void {
    if (this.disposed) return;
    this.focusShell(this.hostForSender(sender));
  }

  /**
   * Capture a freeze-frame JPEG data URL of the visible tab so a transient shell overlay (collapsed sidebar
   * hover / ⌘⌘ peek) can float above the page with a real drop shadow and zero viewport reflow.
   */
  async captureTabSnapshot(tabId: number, sender?: WebContents): Promise<string | null> {
    if (this.disposed) return null;
    const host = this.hostForSender(sender);
    const tab = this.tabs.get(tabId);
    if (!tab?.view || this.hostForTab(tab) !== host) return null;
    const wc = tab.view.webContents;
    if (wc.isDestroyed() || !tab.view.getVisible()) return null;
    try {
      const image = await Promise.race([
        wc.capturePage(),
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 400)),
      ]);
      if (!image || image.isEmpty()) return null;
      const jpeg = image.toJPEG(92);
      if (!jpeg.length) return null;
      return `data:image/jpeg;base64,${jpeg.toString("base64")}`;
    } catch {
      return null;
    }
  }

  openDevTools(tabId: number): void {
    const tab = this.require(tabId);
    this.wakeTab(tab).webContents.openDevTools({ mode: "detach" });
  }

  /* ------------------------ floating chrome overlays ----------------------- */

  /** Show / move / update / hide a floating chrome overlay for the calling shell window (Omnibox, Find, agent status). */
  setOverlay(input: DesktopOverlayInput, sender?: WebContents): void {
    const host = this.hostForSender(sender);
    if (this.disposed || host.window.isDestroyed()) return;
    try {
      host.overlays.update(input);
    } catch (error) {
      diag.error("browser", "overlay update failed", { slot: (input as { slot?: unknown }).slot, error });
      throw error;
    }
  }

  /**
   * A user action from an overlay page. Only an overlay's own webContents may report actions for
   * its slot; valid actions are relayed to the shell, which owns the state behind every overlay.
   */
  handleOverlayAction(sender: WebContents, raw: unknown): void {
    const owner = this.overlayOwner(sender);
    if (!owner || this.disposed || owner.host.window.isDestroyed()) return;
    const { host, slot } = owner;
    const action = parseOverlayAction(slot, raw);
    if (!action) return;
    host.window.webContents.send(EVENTS.browserOverlayAction, { slot, action });
    // Omnibox / status overlays never keep keyboard focus: a click there hands it back to the page.
    if (!FOCUSABLE_OVERLAY_SLOTS.has(slot) && !sender.isDestroyed() && sender.isFocused()) this.returnFocusFromOverlay(host);
  }

  /** The host window whose overlay view `sender` is, and its slot. */
  private overlayOwner(sender: WebContents): { host: WindowHost; slot: OverlaySlot } | undefined {
    const mainSlot = this.overlays.slotFor(sender);
    if (mainSlot) return { host: this.mainHost, slot: mainSlot };
    for (const host of this.popouts.values()) {
      const slot = host.overlays.slotFor(sender);
      if (slot) return { host, slot };
    }
    return undefined;
  }

  /** Native tab right-click menu in the calling shell's window: zero layout shift and drawn above every `WebContentsView`. */
  showTabContextMenu(input: { tabId: number; x?: number; y?: number }, sender?: WebContents): void {
    const tab = this.tabs.get(input.tabId);
    const host = this.hostForSender(sender);
    const win = host.window;
    if (!tab || this.disposed || win.isDestroyed()) return;
    const group = [...this.tabs.values()].filter((item) => item.info.appId === tab.info.appId);
    const at = Number.isFinite(input.x) && Number.isFinite(input.y) ? { x: Math.round(input.x!), y: Math.round(input.y!) } : {};
    if (tab.info.appId) {
      const homeUrl = tab.homeUrl;
      const copyUrl = copyableTabUrl(tab.info.url);
      const template: Electron.MenuItemConstructorOptions[] = [
        { label: "Reload", click: () => { void this.navigateTab({ tabId: input.tabId, action: "reload" }).catch(() => {}); } },
        {
          label: "Revert to Home URL",
          enabled: !!homeUrl && isAwayFromHome(tab.info.url, homeUrl),
          click: () => { if (homeUrl) void this.navigateTab({ tabId: input.tabId, url: homeUrl }).catch(() => {}); },
        },
        { label: tab.meta.muted ? "Unmute Tab" : "Mute Tab", click: () => { this.toggleMute(input.tabId); } },
        {
          label: "Put Tab to Sleep",
          enabled: !!tab.view && !this.isTabVisible(tab) && !tab.info.agentActive,
          click: () => { void this.sleepTabAsync(input.tabId, { force: true }); },
        },
        {
          label: "Copy URL",
          enabled: !!copyUrl,
          click: () => {
            if (!copyUrl) return;
            clipboard.writeText(copyUrl);
            if (!this.disposed && !win.isDestroyed()) win.webContents.send(EVENTS.browserUrlCopied, { url: copyUrl });
          },
        },
        { type: "separator" },
        { label: "Close Tab", enabled: group.length > 1, click: () => { this.closeTab(input.tabId); } },
      ];
      Menu.buildFromTemplate(template).popup({ window: win, ...at });
      return;
    }
    const index = group.indexOf(tab);
    const entries = tabContextMenuItems({
      pinned: tab.info.pinned,
      muted: tab.meta.muted,
      url: tab.info.url,
      hasOthers: group.some((item) => item !== tab && !item.info.pinned),
      hasRight: group.slice(index + 1).some((item) => !item.info.pinned),
      canReopen: this.closedTabs.length > 0,
      canSleep: !!tab.view && !this.isTabVisible(tab) && !tab.info.agentActive,
      canSplit: host === this.mainHost,
    });
    const send = (action: TabMenuAction) => {
      if (!this.disposed && !win.isDestroyed()) {
        win.webContents.send(EVENTS.browserTabContextAction, { tabId: input.tabId, action });
      }
    };
    const template: Electron.MenuItemConstructorOptions[] = entries.map((entry) => entry.type === "separator"
      ? { type: "separator" }
      : { label: entry.label, enabled: entry.enabled, click: () => send(entry.action) });
    Menu.buildFromTemplate(template).popup({ window: win, ...at });
  }

  /** Floating chrome overlays for one host window (`hostOf` is read lazily: pop-out hosts are created around them). */
  private createOverlays(hostOf: () => WindowHost): ChromeOverlays {
    const preloadPath = this.opts.overlayPreloadPath;
    const preload = preloadPath && existsSync(preloadPath) ? preloadPath : undefined;
    return new ChromeOverlays({
      stateChannel: EVENTS.overlayState,
      createView: (slot, onLoaded) => {
        const view = new WebContentsView({
          webPreferences: {
            ...(preload ? { preload } : {}),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            spellcheck: false,
            backgroundThrottling: false,
          },
        });
        view.setBackgroundColor("#00000000");
        const contents = view.webContents;
        contents.on("did-finish-load", onLoaded);
        contents.on("will-navigate", (event) => event.preventDefault());
        contents.setWindowOpenHandler(() => ({ action: "deny" }));
        contents.on("before-input-event", (event, input) => this.forwardOverlayShortcut(event, input, hostOf()));
        if (FOCUSABLE_OVERLAY_SLOTS.has(slot)) {
          contents.on("focus", () => hostOf().focus.overlayFocused(contents));
        }
        contents.on("did-fail-load", (_event, code, description) => diag.warn("browser", "overlay failed to load", { slot, code, description }));
        contents.on("render-process-gone", (_event, details) => diag.error("browser", "overlay render process gone", { slot, reason: details.reason }));
        void contents.loadURL(chromeOverlayUrl()).catch(() => { /* torn down while loading */ });
        return view as unknown as OverlayView;
      },
      attach: (view) => {
        const win = hostOf().window;
        if (!win.isDestroyed()) win.contentView.addChildView(view as unknown as WebContentsView);
      },
      detach: (view) => {
        const win = hostOf().window;
        if (!win.isDestroyed()) win.contentView.removeChildView(view as unknown as WebContentsView);
      },
      windowSize: () => {
        try {
          const win = hostOf().window;
          if (win.isDestroyed()) return undefined;
          const [width, height] = win.getContentSize();
          return width && height ? { width, height } : undefined;
        } catch { return undefined; }
      },
      onFocusRequested: (_slot, view) => hostOf().focus.overlayFocused(view.webContents),
      onFocusedHide: (_slot, view) => {
        const host = hostOf();
        host.focus.overlayClosed(view.webContents);
        this.returnFocusFromOverlay(host);
      },
      idleDestroyMs: this.opts.overlayIdleDestroyMs ?? DEFAULT_OVERLAY_IDLE_DESTROY_MS,
    });
  }

  /** Focus leaves an overlay: back to the host's on-screen page if there is one, else its shell. */
  private returnFocusFromOverlay(host: WindowHost = this.mainHost): void {
    if (this.disposed || host.window.isDestroyed()) return;
    if (host.visibleId !== undefined && this.tabs.has(host.visibleId)) host.focus.focusTab();
    else this.focusShell(host);
  }

  /**
   * Mirror a bare ⌘ / Ctrl press / release from a page or overlay: a fresh press carries `chorded` if a page key or
   * click happened since the previous release (cancelling any armed 1st tap), then starts a clean hold unless another
   * modifier (Shift/Alt/…) is already down. Its release carries `chorded` if another key or click happened during the hold.
   */
  private forwardNavModifier(
    input: Pick<Electron.Input, "type" | "isAutoRepeat" | "alt" | "shift" | "meta" | "control">,
    forwardDown: boolean,
  ): DesktopShortcut | undefined {
    if (input.type === "keyDown" && !input.isAutoRepeat) {
      const otherMod = !!(input.alt || input.shift || (process.platform === "darwin" ? input.control : input.meta));
      const chorded = !!this.navModChorded || otherMod;
      this.navModChorded = otherMod;
      return navModifierForward(input, forwardDown, chorded);
    }
    const chorded = input.type === "keyUp" && !!this.navModChorded;
    if (input.type === "keyUp") this.navModChorded = false;
    return navModifierForward(input, forwardDown, chorded);
  }

  /** Any other key press in a page / overlay (forwarded to the shell or not) breaks a bare ⌘ / Ctrl tap. */
  private noteNavModifierChord(input: Pick<Electron.Input, "type">): void {
    if (input.type === "keyDown" || input.type === "rawKeyDown") this.navModChorded = true;
  }

  /** Sync user-configured in-app navigation shortcuts so focused tabs & overlays forward them back to the main shell. */
  setCustomNavShortcuts(accelerators: readonly string[]): void {
    const isMac = process.platform === "darwin";
    this.customNavShortcuts = new Set(
      accelerators
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => normalizeShortcut(item, isMac))
        .filter(Boolean),
    );
  }

  private matchesCustomNavShortcut(input: Pick<Electron.Input, "key" | "code" | "meta" | "control" | "alt" | "shift">): boolean {
    if (!this.customNavShortcuts?.size) return false;
    const isMac = process.platform === "darwin";
    const captured = keyboardEventToAccelerator({
      key: input.key,
      ...(input.code && { code: input.code }),
      metaKey: input.meta,
      ctrlKey: input.control,
      altKey: input.alt,
      shiftKey: input.shift,
    }, isMac);
    return captured.ok && this.customNavShortcuts.has(normalizeShortcut(captured.accelerator, isMac));
  }

  private forwardCustomNavShortcut(input: Pick<Electron.Input, "key" | "code" | "meta" | "control" | "alt" | "shift">, host: WindowHost): void {
    if (this.win.isDestroyed()) return;
    if (host !== this.mainHost) this.win.focus();
    this.win.webContents.send(EVENTS.shortcut, {
      key: input.key,
      ...(input.code && { code: input.code }),
      metaKey: input.meta,
      ctrlKey: input.control,
      altKey: input.alt,
      shiftKey: input.shift,
    });
  }

  /** Helm shortcuts typed while an overlay (the Find input) has focus still reach the overlay's shell. */
  private forwardOverlayShortcut(event: Electron.Event, input: Electron.Input, host: WindowHost = this.mainHost): void {
    const win = host.window;
    if (win.isDestroyed()) return;
    if (isNavModifierInput(input)) {
      const shortcut = this.forwardNavModifier(input, true);
      if (shortcut) win.webContents.send(EVENTS.shortcut, shortcut);
      return;
    }
    this.noteNavModifierChord(input);
    if (input.type !== "keyDown") return;
    if (this.matchesCustomNavShortcut(input)) {
      event.preventDefault();
      this.forwardCustomNavShortcut(input, host);
      return;
    }
    const mod = process.platform === "darwin" ? input.meta : input.control;
    if (!mod || input.alt) return;
    if (input.key === "Escape" && !input.shift) {
      // ⌘Esc / Ctrl+Esc from the Find card: step ⌘1–9 up to the global sidebar.
      event.preventDefault();
      win.webContents.send(EVENTS.shortcut, { key: "Escape", metaKey: input.meta, ctrlKey: input.control, altKey: false, shiftKey: false });
      return;
    }
    const key = input.key.toLowerCase();
    if (!SHELL_SHORTCUT.test(input.key) && !BROWSER_SHELL_SHORTCUT.test(input.key)) return;
    // ⌘G / ⇧⌘G / ⌘F stay with the focused Find card; everything else moves to the shell.
    if (key === "g") {
      event.preventDefault();
      win.webContents.send(EVENTS.browserOverlayAction, { slot: "find" satisfies OverlaySlot, action: { type: input.shift ? "prev" : "next" } });
      return;
    }
    if (key === "f") { event.preventDefault(); return; }
    event.preventDefault();
    if (key === "p" || key === "j" || key === "l" || key === "y") this.focusShell(host);
    win.webContents.send(EVENTS.shortcut, { key: input.key, metaKey: input.meta, ctrlKey: input.control, altKey: input.alt, shiftKey: input.shift });
  }

  /** Pair the tabs with a pod's agents. Loopback pods without a token use helmd's owner token. */
  connectPodBridge(input: { origin: string; token?: string }): DesktopBridgeStatus {
    const token = input.token || (isLoopbackOrigin(input.origin) ? this.opts.loopbackToken() : undefined);
    if (!token) {
      this.bridge.disconnect();
      return { state: "idle", origin: input.origin, error: "No pairing token for this pod." };
    }
    this.bridge.connect(input.origin, token);
    return this.bridge.status;
  }

  disconnectPodBridge(): void {
    this.bridge.disconnect();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearPendingPopoutFocus();
    clearTimeout(this.emitTimer);
    clearTimeout(this.metaTimer);
    clearTimeout(this.sessionTimer);
    clearTimeout(this.slackTimer);
    if (this.sleepTimer) {
      clearInterval(this.sleepTimer);
      this.sleepTimer = undefined;
    }
    this.focus.dispose();
    this.overlays.dispose();
    this.banners.dispose();
    // Persist the current Browser tabs synchronously before tearing them down.
    this.saveSessionNow();
    this.storage.flush();
    this.extensions.dispose();
    if (!this.win.isDestroyed()) {
      this.win.removeListener("blur", this.onWinBlur);
      this.win.removeListener("focus", this.onWinFocus);
      for (const name of WINDOW_SHOWN_EVENTS) this.win.removeListener(name as "show", this.onWinShownChanged);
      if (!this.win.webContents.isDestroyed()) {
        this.win.webContents.removeListener("focus", this.onShellFocus);
        this.win.webContents.removeListener("input-event", this.onShellInput);
        this.win.webContents.removeListener("before-input-event", this.onShellKey);
        this.win.webContents.removeListener("did-navigate", this.onShellNavigate);
      }
    }
    for (const timer of this.preloadTimers) clearTimeout(timer);
    this.preloadTimers.clear();
    for (const timer of this.tabFocusTimers) clearTimeout(timer);
    this.tabFocusTimers.clear();
    this.tabFocus.dispose();
    this.tray.dispose();
    this.icons.dispose();
    const popped = [...this.popouts.values()];
    // Cleared first: the windows' `close` / `closed` cleanup is a no-op once the manager is disposed.
    this.popouts.clear();
    for (const host of popped) {
      host.dispose();
      if (host.window.isDestroyed()) continue;
      // Detach the tabs first: they close below like every other tab.
      for (const tab of this.tabsForTarget(host.target)) {
        this.detachTabView(host, tab);
      }
      try { host.window.destroy(); } catch { /* ignore */ }
    }
    this.bridge.disconnect();
    for (const tabId of [...this.tabs.keys()]) {
      try { this.closeTab(tabId); } catch { /* window already closing */ }
    }
    void this.driver.dispose().catch(() => { /* shutting down */ });
  }

  /* --------------------------- agent automation --------------------------- */

  private setPaused(tabId: number, paused: boolean): void {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.info.paused === paused) return;
    tab.info.paused = paused;
    if (paused) this.takeOver(tab);
    this.changed();
  }

  /** Human Take Over: cancel the agent's action and hand the page back with no debugger attached. */
  private takeOver(tab: Tab): void {
    tab.generation++;
    tab.abortAction?.(new TakeoverError());
    this.releaseAutomation(tab);
  }

  private stopAll(): void {
    for (const tab of this.tabs.values()) {
      tab.generation++;
      tab.abortAction?.(new TakeoverError("Emergency stop: agent actions were cancelled"));
    }
    void this.driver.detachAll().catch(() => { /* best effort */ });
    for (const tab of this.tabs.values()) this.detachDebugger(tab);
  }

  /** Withdraw a tab from Playwright / the CDP relay and detach its `webContents.debugger` (if anything left it attached). */
  private releaseAutomation(tab: Tab): void {
    try { this.driver.detachTab(tab.info.tabId); } catch { /* tab gone */ }
    this.detachDebugger(tab);
  }

  private detachDebugger(tab: Tab): void {
    const contents = tab.view?.webContents;
    if (!contents) return;
    try { if (!contents.isDestroyed() && contents.debugger.isAttached()) contents.debugger.detach(); } catch { /* already gone */ }
  }

  /**
   * After a timed-out or aborted action: stop a page load it left running (otherwise the tab stays
   * `isLoading()` with the loading bar pinned) and cut every pending CDP / Playwright call loose by
   * detaching the tab, so nothing orphaned keeps wedging it for the next action.
   */
  private recoverTab(tab: Tab, action: BrowserAction): void {
    const contents = tab.view?.webContents;
    if (contents && NAVIGATION_ACTIONS.has(action.kind)) {
      try { if (!contents.isDestroyed() && contents.isLoading()) contents.stop(); } catch { /* destroyed meanwhile */ }
    }
    this.releaseAutomation(tab);
  }

  /** `open_tab` from the pod bridge: a background tab (or a fresh Web App sub-tab) the agent may later close. */
  private openAgentTab(input: BridgeOpenTabInput): PodBrowserTab {
    if (input.appId && !this.webApps.some((app) => app.id === input.appId)) throw new Error(`Unknown Web App: ${input.appId}`);
    if (!input.appId && !input.url) throw new Error("Pass a url or an appId");
    const activate = input.activate === true;
    const existing = new Set(this.tabs.keys());
    const { tab } = this.openTab({
      ...(input.url && { url: input.url }),
      ...(input.appId && { appId: input.appId }),
      ...(input.newTab && { newTab: true }),
      activate,
    });
    if (!existing.has(tab.tabId)) this.agentOpenedTabs.add(tab.tabId);
    if (activate) {
      if (tab.appId) this.emitAppRoute(tab.appId, tab.tabId);
      else this.revealBrowserTab(tab.tabId);
    }
    return { ...this.require(tab.tabId).info };
  }

  /** `close_tab` from the pod bridge: only tabs an agent opened; never the owner's own tabs. */
  private closeAgentTab(tabId: number): void {
    if (!this.tabs.has(tabId)) throw new Error(`Tab ${tabId} is not open`);
    if (!this.agentOpenedTabs.has(tabId)) throw new Error("Only agent-opened tabs can be closed via user-chrome");
    this.closeTab(tabId);
  }

  async runAction(request: BrowserActionRequest): Promise<BrowserActionResult> {
    const started = Date.now();
    const tab = this.require(request.tabId);
    const base = { requestId: request.id };
    if (tab.info.paused) return { ...base, ok: false, error: "Human takeover is active on this tab" };
    if (tab.info.agentActive) return { ...base, ok: false, error: "Another agent action is active on this tab" };
    // One action per tab: claim the tab before anything awaits.
    tab.info.agentActive = true;
    tab.lastActiveAt = this.now();
    const wasSleeping = !tab.view;
    const view = this.wakeTab(tab);
    if (tab.meta?.frozen) await this.unfreezeTabAsync(tab);
    this.changed();
    const contents = view.webContents;
    let throttled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let aborted: Error | undefined;
    let work: Promise<Partial<BrowserActionResult>> | undefined;
    let workSettled = false;
    const abort = new Promise<never>((_, reject) => {
      tab.abortAction = (error) => { aborted ??= error; reject(error); };
      timer = setTimeout(() => {
        aborted ??= new Error("Browser action timed out");
        reject(aborted);
      }, Math.max(0, request.timeoutMs - (Date.now() - started)));
    });
    abort.catch(() => { /* raced below */ });
    try {
      // A timed-out predecessor was cut off (detached) but may still be unwinding: never overlap it.
      if (tab.orphan && !(await Promise.race([settlesWithin(tab.orphan, ORPHAN_SETTLE_MS), abort]))) {
        return { ...base, ok: false, error: "A previous agent action on this tab is still unwinding; retry shortly", durationMs: Date.now() - started };
      }
      const generation = tab.generation;
      const check = () => {
        if (!this.tabs.has(request.tabId) || contents.isDestroyed()) throw new Error("Tab was closed");
        if (tab.info.paused || tab.generation !== generation) throw new TakeoverError();
        if (aborted) throw aborted;
        if (Date.now() - started >= request.timeoutMs) throw new Error("Browser action timed out");
      };
      const cdp = guardedCdp(contents.debugger);
      const send = <T>(method: string, params?: Record<string, unknown>) => { check(); return cdp<T>(method, params); };
      const waitForLoad = async () => {
        const deadline = Math.min(started + request.timeoutMs, Date.now() + 15_000);
        await sleep(50);
        while (contents.isLoading() && Date.now() < deadline) { check(); await sleep(100); }
      };
      const isVisible = () => {
        try { return tab.view ? tab.view.getVisible() : false; } catch { return true; }
      };
      // If we just woke a sleeping tab for an agent action, wait for its page to finish loading first.
      if (wasSleeping && request.action.kind !== "navigate") await waitForLoad();
      // Hidden / background tabs are throttled (timers, rAF); keep them live while the agent drives them.
      contents.setBackgroundThrottling(false);
      throttled = true;
      const remaining = () => Math.max(1, request.timeoutMs - (Date.now() - started));
      const legacy = () => runBrowserAction({ send, check, sleep, waitForLoad, isVisible }, request.action);
      const perform = async () => {
        if (this.playwrightUnavailable) return await legacy();
        try {
          return await this.driver.runAction(request.tabId, request.action, { timeoutMs: remaining(), isVisible, check });
        } catch (error) {
          if (!(error instanceof DriverUnavailableError)) throw error;
          if (error.permanent) this.playwrightUnavailable = true;
          if (!this.warnedPlaywrightFallback) {
            this.warnedPlaywrightFallback = true;
            console.warn(`[helm-browser] playwright-core unavailable, using the built-in CDP runner: ${error.message}`);
          }
          return await legacy();
        }
      };
      work = perform();
      void work.then(() => { workSettled = true; }, () => { workSettled = true; });
      const result = await Promise.race([work, abort]);
      check();
      return { ...base, ...result, ok: true, url: contents.getURL(), title: contents.getTitle(), durationMs: Date.now() - started };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Timed out / taken over / stopped: the action's work is cut off, not left running against the tab.
      if (aborted || (NAVIGATION_ACTIONS.has(request.action.kind) && TIMEOUT_ERROR.test(message))) {
        if (this.tabs.has(request.tabId)) this.recoverTab(tab, request.action);
      }
      return {
        ...base, ok: false, error: message, durationMs: Date.now() - started,
        ...(error instanceof DialogPendingError && { dialog: error.dialog }),
      };
    } finally {
      clearTimeout(timer);
      tab.abortAction = undefined;
      if (work && !workSettled) {
        const orphan: Promise<void> = work.then(() => {}, () => {}).finally(() => { if (tab.orphan === orphan) tab.orphan = undefined; });
        tab.orphan = orphan;
      }
      if (throttled && !contents.isDestroyed()) contents.setBackgroundThrottling(true);
      tab.lastActiveAt = this.now();
      tab.info.agentActive = false;
      if (this.tabs.has(request.tabId)) this.changed();
    }
  }

  /* -------------------------------- wiring -------------------------------- */

  private activate(tabId: number): void {
    const target = this.tabs.get(tabId);
    if (!target) return;
    target.lastActiveAt = this.now();
    if (!target.view) this.wakeTab(target);
    else if (target.meta?.frozen) this.unfreezeTab(target);
    if (!target.info.active) {
      for (const tab of this.tabs.values()) {
        if (tab.info.appId === target.info.appId) tab.info.active = tab.info.tabId === tabId;
      }
      this.changed();
    }
    if (target.view && !target.view.webContents.isDestroyed()) {
      this.extensions.selectTab(target.view.webContents);
    }
  }

  private refresh(tab: Tab): void {
    const contents = tab.view?.webContents;
    if (!contents || contents.isDestroyed()) return;
    const url = contents.getURL();
    if (url) tab.info.url = url;
    tab.info.title = contents.getTitle() === url ? "" : contents.getTitle();
    tab.info.loading = contents.isLoading();
    tab.info.canGoBack = contents.navigationHistory.canGoBack();
    tab.info.canGoForward = contents.navigationHistory.canGoForward();
    this.driver.updateTab(tab.info.tabId);
    if (tab.info.appId) {
      // A bare pop-out has no shell document to title it: follow its page.
      const popped = this.popoutForGroup(tab.info.appId);
      if (popped?.bare && popped.visibleId === tab.info.tabId && !popped.window.isDestroyed() && tab.info.title) {
        popped.window.setTitle(tab.info.title);
      }
      const parsed = parseBadgeFromTitle(tab.info.title);
      if (!this.apiBadgeApps.has(tab.info.appId) || parsed.count > 0) {
        this.updateAppBadge(tab.info.appId, parsed);
      }
    }
    this.changed();
  }

  /** A Slack page loaded or navigated in-page: re-read its session shortly after (Slack writes localStorage after boot). */
  private scheduleSlackSessionCheck(url: string): void {
    if (this.disposed || !isSlackUrl(url)) return;
    clearTimeout(this.slackTimer);
    this.slackTimer = setTimeout(() => {
      void this.extractSlackSession().then((session) => {
        if (!session || this.disposed || this.win.isDestroyed() || !this.slackSession.changed(session)) return;
        diag.info("browser", "slack session detected", { workspaces: session.workspaces.length });
        this.win.webContents.send(EVENTS.slackSessionDetected, session);
      }, () => undefined);
    }, 2_000);
  }

  /**
   * The signed-in Slack web session in Helm's browser: the `d` cookie from this session's cookie jar plus the
   * `xoxc-` workspace tokens from every open Slack tab. Null when Slack isn't signed in. Never logged.
   */
  async extractSlackSession(): Promise<DesktopSlackSession | null> {
    if (this.disposed) return null;
    const cookies = await this.ses.cookies.get({ domain: "slack.com", name: "d" }).catch(() => []);
    const cookieD = cookies.map((cookie) => validSlackCookie(cookie.value)).find((value): value is string => !!value);
    if (!cookieD) return null;
    const lists = [];
    for (const tab of this.tabs.values()) {
      if (tab.meta?.frozen) continue;
      const contents = tab.view?.webContents;
      if (!contents || contents.isDestroyed() || !isSlackUrl(contents.getURL())) continue;
      try {
        const raw: unknown = await contents.executeJavaScript(SLACK_EXTRACT_SCRIPT, false);
        // The page may have navigated away while the script ran.
        if (!contents.isDestroyed() && isSlackUrl(contents.getURL())) lists.push(parseSlackPageExtract(raw));
      } catch {
        // A crashed or loading Slack tab: try the others.
      }
    }
    const workspaces = mergeSlackWorkspaces(...lists);
    return workspaces.length ? { cookieD, workspaces } : null;
  }

  /** Push lightweight overlay state (hover link preview) directly into the tab's isolated preload so overlays float above the page with zero layout shift. */
  private sendTabOverlay(tab: Tab, channel: string, payload: unknown): void {
    if (this.disposed || !tab.view || tab.view.webContents.isDestroyed()) return;
    try { tab.view.webContents.send(channel, payload); } catch { /* ignore closing webContents */ }
  }

  private wire(tab: Tab): void {
    if (!tab.view) return;
    const contents = tab.view.webContents;
    const refresh = () => this.refresh(tab);
    contents.on("focus", () => this.onTabFocus(tab));
    contents.on("blur", () => this.syncTabFocus(tab));
    // Clicks / key presses in the page prove it holds focus (covers a focus move no event reported).
    contents.on("input-event", (_event, input) => {
      tab.lastActiveAt = this.now();
      if (input.type === "mouseDown" || input.type === "rawKeyDown") this.syncTabFocus(tab);
      // ⌘-click in the page: that ⌘ hold is not a bare tap toward double-tap ⌘.
      if (input.type === "mouseDown") this.navModChorded = true;
    });
    contents.on("did-start-loading", refresh);
    contents.on("did-stop-loading", refresh);
    contents.on("dom-ready", () => {
      // The page read its starting state from `tabFocusForPage`; re-push in case an update raced the navigation.
      this.syncTabFocus(tab, true);
    });
    contents.on("did-start-navigation", (_event, _url, _isInPlace, isMainFrame) => {
      if (!isMainFrame) return;
      this.sendTabOverlay(tab, EVENTS.tabTargetUrl, "");
      this.sendToVisibleHost(tab, EVENTS.browserTargetUrl, { tabId: tab.info.tabId, url: "" });
    });
    contents.on("did-navigate", () => {
      delete tab.info.favIconUrl;
      refresh();
      if (tab.savedState && tab.savedState.url !== normalizeSnapshotUrl(tab.info.url)) {
        tab.savedState = undefined;
      }
      if (!tab.info.appId) this.storage.recordVisit({ url: tab.info.url, title: tab.info.title });
      this.scheduleSaveSession();
    });
    contents.on("did-finish-load", () => {
      this.scheduleSlackSessionCheck(contents.getURL());
      this.restoreSavedTabState(tab);
    });
    contents.on("did-navigate-in-page", () => {
      this.scheduleSlackSessionCheck(contents.getURL());
      refresh();
      if (!tab.info.appId) this.storage.recordVisit({ url: tab.info.url, title: tab.info.title, favIconUrl: tab.info.favIconUrl });
      this.scheduleSaveSession();
    });
    contents.on("page-title-updated", () => {
      refresh();
      if (!tab.info.appId) this.storage.updateVisitMeta(tab.info.url, { title: tab.info.title });
    });
    contents.on("page-favicon-updated", (_event, favicons) => {
      const icon = favicons.find((value) => /^(https?:|data:image\/)/.test(value));
      if (icon) {
        tab.info.favIconUrl = icon;
        if (tab.info.appId) {
          this.tray.setFavicon(tab.info.appId, icon);
          const app = this.webApps.find((item) => item.id === tab.info.appId);
          if (app) this.icons.prewarmApp(app, icon);
        } else {
          this.storage.updateVisitMeta(tab.info.url, { favIconUrl: icon });
        }
      } else {
        delete tab.info.favIconUrl;
      }
      this.changed();
    });
    contents.on("found-in-page", (_event, result) => {
      const win = this.hostForTab(tab).window;
      if (!this.disposed && !win.isDestroyed()) {
        win.webContents.send(EVENTS.browserFindResult, {
          tabId: tab.info.tabId,
          activeMatchOrdinal: result.activeMatchOrdinal,
          matches: result.matches,
          finalUpdate: result.finalUpdate,
        });
      }
    });
    contents.on("update-target-url", (_event, url) => {
      const nextUrl = url || "";
      this.sendTabOverlay(tab, EVENTS.tabTargetUrl, nextUrl);
      this.sendToVisibleHost(tab, EVENTS.browserTargetUrl, { tabId: tab.info.tabId, url: nextUrl });
    });
    const syncAudio = () => {
      if (contents.isDestroyed()) return;
      const audible = contents.isCurrentlyAudible();
      const muted = contents.isAudioMuted();
      if (tab.meta.audible !== audible || tab.meta.muted !== muted) {
        tab.meta.audible = audible;
        tab.meta.muted = muted;
        this.emitTabMeta();
      }
    };
    contents.on("media-started-playing", syncAudio);
    contents.on("media-paused", syncAudio);
    contents.on("audio-state-changed" as "media-paused", syncAudio);
    const interceptExternalNav = (event: Electron.Event, url: string): boolean => {
      if (/^slack:\/\//i.test(url)) {
        event.preventDefault();
        this.routeUrl(url, { sourceTab: tab, background: false, allowSameAppNewTab: false });
        return true;
      }
      if (!/^(https?:|about:blank)/i.test(url) && !this.extensions.isLoadedExtensionUrl(url)) {
        event.preventDefault();
        const ext = externalAppUrl(url);
        if (ext) {
          diag.info("browser", "external app scheme opened", { scheme: ext.scheme });
          void shell.openExternal(ext.url).catch((error) => diag.warn("browser", "external app scheme failed", { scheme: ext.scheme, error }));
        }
        return true;
      }
      return false;
    };
    contents.on("will-navigate", (event, url) => {
      if (interceptExternalNav(event, url)) return;
      // If a Web App navigates to a URL owned by a DIFFERENT Helm Web App, switch straight to that app.
      if (tab.info.appId) {
        const matched = matchWebAppForUrl(url, this.webApps);
        if (matched && matched.appId !== tab.info.appId) {
          event.preventDefault();
          this.routeUrl(url, { sourceTab: tab, background: false, allowSameAppNewTab: false });
        }
      }
    });
    contents.on("will-redirect", (event, url) => {
      interceptExternalNav(event, url);
    });
    attachSignInIdentity(contents, this.identity);
    contents.setWindowOpenHandler((details) => this.handleWindowOpen(details, tab));
    contents.on("did-create-window", (child, details) => this.wirePopup(child, details, tab));
    contents.on("before-input-event", (event, input) => this.handleInput(tab, event, input));
    contents.on("context-menu", (_event, params) => this.contextMenu(tab, params));
  }

  /** Send to the shell window showing `tab` (nothing when the tab is hidden in its window). */
  private sendToVisibleHost(tab: Tab, channel: string, payload: unknown): void {
    const host = this.hostForTab(tab);
    if (!this.disposed && !host.window.isDestroyed() && this.isTabVisibleInHost(host, tab.info.tabId)) host.window.webContents.send(channel, payload);
  }

  /* --------------------------- tab page focus state -------------------------- */

  /** Inputs for whether `tab`'s page is really focused, read from its host window (pop-out or main). */
  private tabFocusInputs(tab: Tab): TabFocusInputs {
    const host = this.hostForTab(tab);
    const win = host.window;
    const contents = tab.view?.webContents;
    if (this.disposed || win.isDestroyed() || !contents || contents.isDestroyed()) {
      return { hostFocused: false, hostShown: false, tabShown: false, tabHasFocus: false };
    }
    return {
      hostFocused: win.isFocused(),
      hostShown: win.isVisible() && !win.isMinimized(),
      tabShown: this.isTabVisibleInHost(host, tab.info.tabId) && tab.view!.getVisible(),
      tabHasFocus: contents.isFocused(),
    };
  }

  /**
   * Push each tab page's real focus state (or just `tab`'s) when it changed. Only reads window / view
   * state: keyboard focus is FocusController's job, and nothing here moves it.
   */
  private syncTabFocus(tab?: Tab, force = false): void {
    if (this.disposed) return;
    const targets = tab ? (this.tabs.get(tab.info.tabId) === tab ? [tab] : []) : [...this.tabs.values()];
    for (const item of targets) this.tabFocus.sync(item.info.tabId, this.tabFocusInputs(item), force);
  }

  /** A host window became key: sync now, then again once FocusController's restore / settle passes ran. */
  private syncTabFocusAfterActivation(tab?: Tab): void {
    this.syncTabFocus(tab);
    for (const ms of TAB_FOCUS_SETTLE_MS) {
      const timer = setTimeout(() => {
        this.tabFocusTimers.delete(timer);
        this.syncTabFocus(tab);
      }, ms);
      this.tabFocusTimers.add(timer);
    }
  }

  /**
   * Starting focus state for a tab page's bridge, asked synchronously by its preload before page
   * scripts run. A background-preloaded Web App starts unfocused. Unknown senders (not a Helm tab)
   * get `true`, which leaves the page on Chromium's native focus state.
   */
  tabFocusForPage(sender: WebContents): boolean {
    const tab = [...this.tabs.values()].find((item) => item.view?.webContents === sender);
    if (!tab) return true;
    return this.tabFocus.initial(tab.info.tabId, this.tabFocusInputs(tab));
  }

  /**
   * A tab's page gained keyboard focus, handled by the window hosting it (main or pop-out). Its on-screen
   * tab: the user (or Helm) focused it. A hidden tab: Electron focuses any attached view that loads a page —
   * a background link tab, a preloaded Web App, a re-navigated hidden tab, a tab just moved between windows —
   * so give focus straight back instead of stranding the user's keystrokes in an invisible page.
   */
  private onTabFocus(tab: Tab): void {
    if (this.disposed) return;
    // Ignore synchronous focus notifications fired by Electron while attaching a view via `addChildView`.
    if (this.attachingTabId === tab.info.tabId) return;
    const host = this.hostForTab(tab);
    if (this.isTabVisibleInHost(host, tab.info.tabId)) {
      tab.lastActiveAt = this.now();
      if (host.visibleId !== tab.info.tabId) host.visibleId = tab.info.tabId;
      if (host.window && !host.window.isDestroyed() && host.window.webContents?.send) {
        host.window.webContents.send(EVENTS.browserTabFocused, { tabId: tab.info.tabId });
      }
      this.syncTabFocus();
      host.focus.tabFocused(true);
      return;
    }
    this.syncTabFocus(tab);
    host.focus.focusStolen();
  }

  /**
   * Open an HTTP(S) or `slack://` link clicked inside Helm's own UI:
   * 1. Route into a matching Web App (via `urlPatterns`, Slack rules, or same-origin match).
   * 2. Otherwise open in Helm's built-in Browser (never the OS external browser).
   */
  openUrl(rawUrl: string, options: { background?: boolean } = {}): boolean {
    if (this.routeUrl(rawUrl, { background: options.background })) return true;
    return Boolean(this.openLinkTab(rawUrl, !!options.background));
  }

  /** Route a clicked URL or deep link into a matching Helm Web App (returns true when handled). */
  routeUrl(rawUrl: string, options: { sourceTab?: Tab; background?: boolean; allowSameAppNewTab?: boolean } = {}): boolean {
    const matched = matchWebAppForUrl(rawUrl, this.webApps);
    if (!matched) {
      const convertedSlack = convertSlackDeepLink(rawUrl);
      if (convertedSlack) {
        this.openLinkTab(convertedSlack, !!options.background);
        return true;
      }
      return false;
    }

    const targetApp = this.webApps.find((item) => item.id === matched.appId);
    const sameApp = options.sourceTab?.info.appId === matched.appId;

    if (sameApp) {
      if (options.allowSameAppNewTab) {
        const opened = this.openTab({
          appId: matched.appId,
          url: matched.url,
          homeUrl: targetApp?.url,
          newTab: true,
          activate: !options.background,
        });
        if (!options.background) this.emitAppRoute(matched.appId, opened.tab.tabId, true);
        return true;
      }
      if (options.sourceTab) {
        void this.navigateTab({ tabId: options.sourceTab.info.tabId, url: matched.url }).catch(() => {});
        return true;
      }
    }

    if (options.background) {
      this.openTab({
        appId: matched.appId,
        url: matched.url,
        homeUrl: targetApp?.url,
        newTab: true,
        activate: false,
      });
      return true;
    }

    const existingForApp = [...this.tabs.values()].filter((item) => item.info.appId === matched.appId);
    const targetTab = existingForApp.find((item) => item.info.active) ?? existingForApp[0];
    if (!targetTab) {
      const opened = this.openTab({ appId: matched.appId, url: matched.url, homeUrl: targetApp?.url, activate: true });
      this.emitAppRoute(matched.appId, opened.tab.tabId, true);
      return true;
    }

    if (targetTab.info.url !== matched.url) {
      void this.navigateTab({ tabId: targetTab.info.tabId, url: matched.url }).catch(() => {});
    }
    this.activate(targetTab.info.tabId);
    this.emitAppRoute(matched.appId, targetTab.info.tabId, true);
    return true;
  }

  /**
   * Open a regular Browser tab for a link (window.open / target=_blank / context menu / deep link).
   * A foreground tab switches Helm to the Browser on that tab and focuses the page once shown;
   * a background tab (⌘/Ctrl+click, middle-click, "Open Link in New Tab") leaves everything as is.
   */
  private openLinkTab(url: string, background: boolean): PodBrowserTab | undefined {
    let opened: { tab: PodBrowserTab };
    try { opened = this.openTab({ url, activate: !background }); } catch { return undefined; /* unsupported URL */ }
    if (!background) this.revealBrowserTab(opened.tab.tabId);
    return opened.tab;
  }

  /**
   * Switch the Browser's shell (the main window, or a popped-out Browser window) to `tabId`, bringing that
   * window to the front if it isn't already focused (e.g. a link clicked in popped-out Slack opening in the
   * docked Browser). A real page (not `about:blank`) gets keyboard focus when shown.
   */
  private revealBrowserTab(tabId: number): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    const host = this.hostForTab(tab);
    if (this.disposed || host.window.isDestroyed()) return;
    this.linkTabFocus = tab.info.url && tab.info.url !== "about:blank" ? { tabId, until: Date.now() + LINK_TAB_FOCUS_MS } : undefined;
    // Send the tab list first so the shell already knows the tab when it switches to it.
    this.broadcast(EVENTS.tabsChanged, this.list());
    if (!host.window.isFocused()) {
      if (this.linkTabFocus) host.focus.claimForTab();
      this.showHostWindow(host);
    }
    host.window.webContents.send(EVENTS.browserOpenSection, { section: "browser", tabId });
  }

  /**
   * Switch to a Web App tab in the shell hosting it (its pop-out window or the main window). When `reveal`
   * (a link / route the user started) and that window is not already focused, bring it to the front so the
   * navigation is visible immediately across windows / monitors.
   */
  private emitAppRoute(appId: string, tabId?: number, reveal = false): void {
    if (this.disposed) return;
    const host = this.hostForGroup(appId);
    if (host.window.isDestroyed()) return;
    if (reveal && !host.window.isFocused()) {
      host.focus.claimForTab();
      this.showHostWindow(host);
    }
    host.window.webContents.send(EVENTS.appRoute, { appId, ...(tabId !== undefined && { tabId }) });
  }

  /** Show a desktop notification via Electron native Notification, falling back seamlessly to Helm's floating top-right banner if macOS Notification Center rejects/drops it (e.g. unsigned builds). */
  showDesktopNotification(opts: DesktopNotificationOptions): void {
    deliverDesktopNotification(opts, {
      Notification,
      showBanner: (banner) => this.banners.show(banner),
      isDisposed: () => this.disposed,
      nativeMayBeDropped: process.platform === "darwin" && this.opts.permissions?.getOsPermissions().notifications !== "granted",
      reportResult: (ok, error) => this.opts.permissions?.reportNativeNotificationResult(ok, error),
    });
  }

  /** Rasterize SVG/WebP/GIF icons inside Helm's own (trusted) shell renderer; no extra windows are created. */
  private async rasterizeIcon(dataUrl: string, size: number): Promise<string | undefined> {
    if (this.disposed || this.win.isDestroyed()) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result: unknown = await Promise.race([
        this.win.webContents.executeJavaScript(rasterizeScript(dataUrl, size), false),
        new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), 2_500); }),
      ]);
      return typeof result === "string" ? result : undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Send a one-click test notification (used by Settings → Permissions). */
  sendTestNotification(): void {
    this.showDesktopNotification({
      title: "Helm Notifications Active",
      subtitle: "Test alert",
      body: "Alerts from Slack, Gmail, and Helm agents will appear here. Click to focus Helm.",
      onClick: () => {
        this.showHostWindow(this.mainHost);
      },
    });
  }

  /** Parse and resurface a Web Notification captured from an embedded tab (e.g. Slack). */
  handleTabNotification(sender: WebContents, raw: RawWebNotification): void {
    const tab = [...this.tabs.values()].find((item) => item.view?.webContents === sender);
    if (!tab || !raw || typeof raw.title !== "string") return;
    const app = tab.info.appId ? this.webApps.find((item) => item.id === tab.info.appId) : undefined;
    const parsed = parseWebNotification(raw, {
      tabId: tab.info.tabId,
      appId: tab.info.appId,
      appName: app?.name,
    });
    if (!this.disposed && !this.win.isDestroyed()) {
      this.win.webContents.send(EVENTS.notification, parsed);
    }
    // If a Web App doesn't report unread counts via Badging API or title, bump its tray badge on background notifications.
    if (tab.info.appId && !this.apiBadgeApps.has(tab.info.appId)) {
      const host = this.hostForTab(tab);
      const isVisible = this.isTabVisibleInHost(host, tab.info.tabId) && !host.window.isDestroyed() && host.window.isFocused();
      if (!isVisible) {
        const cur = this.appBadges.get(tab.info.appId);
        if (!cur || (cur.count === 0 && !cur.hasDot)) {
          this.updateAppBadge(tab.info.appId, { count: (cur?.count ?? 0) + 1, hasDot: false });
        }
      }
    }
    const iconPlan = planNotificationIcon({
      app,
      tabFavIconUrl: tab.info.favIconUrl,
      tabUrl: tab.info.url,
      rawIcon: raw.icon,
      pageUrl: raw.pageUrl,
    });
    // Per-app opt-out of Helm's OS sound (e.g. Slack already plays its own in-page sound → avoid a double ding).
    const silent = !!raw.silent || !!app?.silentNotifications;
    const notify = (icon?: ResolvedAppIcon) => this.showDesktopNotification({
      title: parsed.title,
      subtitle: parsed.subtitle,
      body: parsed.body,
      silent,
      ...(icon && { icon: icon.image, iconDataUrl: icon.dataUrl }),
      ...(iconPlan.emoji && { iconEmoji: iconPlan.emoji }),
      onClick: () => {
        if (this.tabs.has(tab.info.tabId)) {
          // The window hosting the tab now (it may have been popped out or docked since).
          const host = this.hostForTab(tab);
          host.focus.claimForTab();
          this.showHostWindow(host);
          this.activate(tab.info.tabId);
          if (tab.info.appId) {
            this.emitAppRoute(tab.info.appId, tab.info.tabId);
            if (!this.apiBadgeApps.has(tab.info.appId)) {
              const cur = this.appBadges.get(tab.info.appId);
              if (cur && (cur.count > 0 || cur.hasDot)) this.updateAppBadge(tab.info.appId, { count: 0, hasDot: false });
            }
          } else if (!host.window.isDestroyed()) {
            this.linkTabFocus = tab.info.url && tab.info.url !== "about:blank" ? { tabId: tab.info.tabId, until: Date.now() + LINK_TAB_FOCUS_MS } : undefined;
            this.broadcast(EVENTS.tabsChanged, this.list());
            host.window.webContents.send(EVENTS.browserOpenSection, { section: "browser", tabId: tab.info.tabId });
          }
          if (host.visibleId === tab.info.tabId) host.focus.focusTab();
          if (!sender.isDestroyed()) sender.send(EVENTS.tabNotificationClick, parsed.id);
          if (parsed.deepLink && tab.info.url !== parsed.deepLink) {
            // Give the page's own SPA onclick handler a brief beat before falling back to deep-link navigation.
            const beforeUrl = tab.info.url;
            setTimeout(() => {
              if (this.tabs.has(tab.info.tabId) && tab.info.url === beforeUrl && parsed.deepLink) {
                void this.navigateTab({ tabId: tab.info.tabId, url: parsed.deepLink }).catch(() => {});
              }
            }, 350);
          }
        } else if (parsed.deepLink && this.routeUrl(parsed.deepLink, { background: false })) {
          // `routeUrl` already focused and revealed the matching host window (pop-out or main).
        } else {
          this.showHostWindow(this.hostForGroup(tab.info.appId));
        }
      },
    });
    // Cached icons attach in 0 ms; otherwise give the fetch a tight budget so delivery is never noticeably delayed.
    const cached = this.icons.peek(iconPlan);
    if (cached || iconPlan.sources.length === 0) {
      notify(cached);
    } else {
      void this.icons.resolve(iconPlan, NOTIFICATION_ICON_BUDGET_MS).then(notify, () => notify());
    }
  }

  /**
   * A `window.open` popup (OAuth / SSO, e.g. "Continue with Google"): same session and the same
   * Google sign-in identity rules as tabs, recursively for popups it opens itself.
   */
  private wirePopup(child: BrowserWindow, details: Electron.DidCreateWindowDetails, sourceTab: Tab): void {
    const contents = child.webContents;
    attachSignInIdentity(contents, this.identity, {
      popup: { url: details.url, referrer: details.referrer, hasPostBody: !!details.postBody },
    });
    contents.setWindowOpenHandler((openDetails) => this.handleWindowOpen(openDetails, sourceTab));
    contents.on("did-create-window", (grandchild, grandDetails) => this.wirePopup(grandchild, grandDetails, sourceTab));
  }

  private handleWindowOpen(details: Electron.HandlerDetails, sourceTab?: Tab): Electron.WindowOpenHandlerResponse {
    if (/^slack:\/\//i.test(details.url)) {
      const routed = this.routeUrl(details.url, { sourceTab, background: details.disposition === "background-tab", allowSameAppNewTab: false });
      diag.info("browser", "link routed", { decision: routed ? "web-app" : "dropped", url: urlSummary(details.url), disposition: details.disposition });
      return { action: "deny" };
    }
    const kind = windowOpenKind(details);
    diag.info("browser", "window.open", { kind, disposition: details.disposition, url: urlSummary(details.url), fromApp: sourceTab?.info.appId });
    if (kind === "popup") {
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: 520, height: 720, autoHideMenuBar: true, backgroundColor: "#ffffff",
          webPreferences: { session: this.ses, contextIsolation: true, nodeIntegration: false, sandbox: true },
        },
      };
    }
    if (kind === "tab") {
      const background = details.disposition === "background-tab";
      if (!this.routeUrl(details.url, { sourceTab, background, allowSameAppNewTab: true })) {
        const opened = this.openLinkTab(details.url, background);
        diag.info("browser", "link routed", { decision: opened ? "browser-tab" : "unsupported", background, url: urlSummary(details.url) });
      } else {
        diag.info("browser", "link routed", { decision: "web-app", background, url: urlSummary(details.url) });
      }
    } else {
      const ext = externalAppUrl(details.url);
      if (ext) {
        diag.info("browser", "link routed", { decision: "external-app", scheme: ext.scheme });
        void shell.openExternal(ext.url).catch((error) => diag.warn("browser", "external app scheme failed", { scheme: ext.scheme, error }));
      }
    }
    return { action: "deny" };
  }

  /** Keys pressed in a page: Helm shortcuts go to the shell window hosting the tab (main or pop-out). */
  private handleInput(tab: Tab, event: Electron.Event, input: Electron.Input): void {
    const host = this.hostForTab(tab);
    const toShell = (shortcut: DesktopShortcut) => {
      if (!host.window.isDestroyed()) host.window.webContents.send(EVENTS.shortcut, shortcut);
    };
    // Presses only from the tab on screen in the main window (a pop-out's keys don't drive the main sidebar's
    // ⌘1–9 keycaps); releases from anywhere, since a release can only clear the held state.
    if (isNavModifierInput(input)) {
      const docked = host === this.mainHost && this.isTabVisibleInHost(host, tab.info.tabId);
      const shortcut = this.forwardNavModifier(input, docked);
      if (shortcut) toShell(shortcut);
      return;
    }
    // Mirror bare Control (macOS) / Alt (elsewhere) press & release so sidebar `⌃1–9` badges appear even with a web page focused.
    if (isSidebarModifierInput(input)) {
      const docked = host === this.mainHost && this.isTabVisibleInHost(host, tab.info.tabId);
      const mac = process.platform === "darwin";
      if (input.type === "keyUp") {
        toShell({ key: sidebarModifierKeyName(), metaKey: input.meta, ctrlKey: false, altKey: false, shiftKey: input.shift, kind: "keyup" });
      } else if (input.type === "keyDown" && !input.isAutoRepeat && docked) {
        toShell({ key: sidebarModifierKeyName(), metaKey: input.meta, ctrlKey: mac, altKey: !mac, shiftKey: input.shift, kind: "keydown" });
      }
      return;
    }
    this.noteNavModifierChord(input);
    if (input.type !== "keyDown") return;
    // ⌘Q: the quit guard's double-tap HUD, same as the Quit menu item (`quit-guard.ts`).
    if (interceptQuitShortcut(event, input, host.window, this.opts?.onQuitShortcut)) return;
    if (this.matchesCustomNavShortcut(input)) {
      event.preventDefault();
      this.forwardCustomNavShortcut(input, host);
      return;
    }
    const mod = process.platform === "darwin" ? input.meta : input.control;
    const contents = tab.view?.webContents;
    if (!contents || contents.isDestroyed()) return;
    // ⌘[ / ⌘] (Ctrl+[ / Ctrl+] elsewhere): always the app stack, even with the page focused — intercepted here, before
    // the page sees it. BrowserBack / BrowserForward: the page's own history. ⌘← / ⌘→ / Alt+← / Alt+→ are left to the
    // page: its preload takes them only outside text fields (and reports them as tab-scoped).
    const nav = navHistoryKey({ key: input.key, metaKey: input.meta, ctrlKey: input.control, altKey: input.alt, shiftKey: input.shift }, process.platform === "darwin");
    if (nav && nav.kind !== "arrow") {
      event.preventDefault();
      this.handleHistoryCommand(nav.direction, nav.kind === "media" ? "media-key" : "keyboard", { scope: navKeyScope(nav.kind), tab });
      return;
    }
    if (input.key === "F12" || (mod && input.alt && input.key.toLowerCase() === "i")) {
      event.preventDefault();
      contents.openDevTools({ mode: "detach" });
      return;
    }
    // ⇧⌘C / Ctrl+Shift+C: copy this page's URL right here. Focus stays on the page (no `focusShell()`),
    // and it works the same in a popped-out Web App window, whose keys never reach the shell.
    if (isCopyUrlShortcut({ key: input.key, metaKey: input.meta, ctrlKey: input.control, altKey: input.alt, shiftKey: input.shift }, process.platform === "darwin")) {
      event.preventDefault();
      if (!input.isAutoRepeat) this.copyTabUrl(tab);
      return;
    }
    if (input.key === "Escape" && !mod && !input.alt && !input.control && !input.shift) {
      if (contents.isLoading()) contents.stop();
      toShell({ key: "Escape", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false });
      return;
    }
    // ⌘Escape (macOS) / Ctrl+Escape (Linux, Windows): step ⌘1–9 up to the global sidebar. Plain Escape (above)
    // stays with the page. Focus stays on the page too — the next ⌘1–9 is forwarded from here anyway.
    if (mod && !input.alt && !input.shift && input.key === "Escape") {
      event.preventDefault();
      toShell({ key: "Escape", metaKey: input.meta, ctrlKey: input.control, altKey: false, shiftKey: false });
      return;
    }
    // Ctrl+Tab / Ctrl+Shift+Tab cycles recent Tabs, Chats & Places globally.
    if (input.control && !input.meta && !input.alt && input.key === "Tab") {
      event.preventDefault();
      toShell({ key: "Tab", metaKey: false, ctrlKey: true, altKey: false, shiftKey: input.shift });
      return;
    }
    // Direct sidebar row jump: ⌃1–9 on macOS, Alt+1–9 on Linux/Windows.
    const isSidebarMod = process.platform === "darwin"
      ? input.control && !input.meta && !input.alt && !input.shift
      : input.alt && !input.control && !input.meta && !input.shift;
    if (isSidebarMod && /^[1-9]$/.test(input.key)) {
      event.preventDefault();
      toShell({ key: input.key, metaKey: false, ctrlKey: input.control, altKey: input.alt, shiftKey: false });
      return;
    }
    // Step up/down through sidebar Tabs & Chats (⌥⌘↑/↓) or switch Split Tab pane focus (⌥⌘←/→).
    if (mod && input.alt && !input.shift && (
      input.key === "ArrowUp" || input.key === "ArrowDown" || input.key === "ArrowLeft" || input.key === "ArrowRight"
    )) {
      event.preventDefault();
      toShell({ key: input.key, metaKey: input.meta, ctrlKey: input.control, altKey: true, shiftKey: false });
      return;
    }
    if (mod && !input.alt && input.shift && (input.key === "[" || input.key === "]" || input.key === "{" || input.key === "}")) {
      event.preventDefault();
      toShell({ key: input.key, metaKey: input.meta, ctrlKey: input.control, altKey: false, shiftKey: true });
      return;
    }
    // Jump to next waiting item: ⇧⌘U (Ctrl+Shift+U elsewhere).
    if (mod && !input.alt && input.shift && input.key.toLowerCase() === "u") {
      event.preventDefault();
      this.focusShell(host);
      toShell({ key: input.key, metaKey: input.meta, ctrlKey: input.control, altKey: false, shiftKey: true });
      return;
    }
    // Open Split View picker beside the current page: ⇧⌘\ (Ctrl+Shift+\ elsewhere; Shift+\ produces "|").
    if (mod && !input.alt && input.shift && (input.key === "\\" || input.key === "|")) {
      event.preventDefault();
      this.focusShell(host);
      toShell({ key: "\\", metaKey: input.meta, ctrlKey: input.control, altKey: false, shiftKey: true });
      return;
    }
    if (!mod || input.alt) return;
    const key = input.key.toLowerCase();
    if (key === "r") {
      event.preventDefault();
      if (input.shift) contents.reloadIgnoringCache();
      else contents.reload();
    } else if (key === "=" || key === "+") {
      event.preventDefault();
      this.setZoom({ tabId: tab.info.tabId, action: "in" });
    } else if (key === "-") {
      event.preventDefault();
      this.setZoom({ tabId: tab.info.tabId, action: "out" });
    } else if (key === "0") {
      event.preventDefault();
      this.setZoom({ tabId: tab.info.tabId, action: "reset" });
    } else if (
      SHELL_SHORTCUT.test(input.key)
      || (key === "b" && input.shift)
      || (BROWSER_SHELL_SHORTCUT.test(input.key) && (!input.shift || key === "t" || key === "g"))
    ) {
      event.preventDefault();
      // Return focus to the shell for palette / drawer / new chat / address bar / find / bookmarks / history.
      if (key === "p" || key === "j" || key === "n" || key === "l" || key === "f" || key === "y") this.focusShell(host);
      toShell({ key: input.key, metaKey: input.meta, ctrlKey: input.control, altKey: input.alt, shiftKey: input.shift });
    }
  }

  /** Copy an on-screen tab's live URL to the OS clipboard; the shell window showing it shows the "Copied URL" toast. */
  private copyTabUrl(tab: Tab): void {
    const contents = tab.view?.webContents;
    const url = copyableTabUrl((contents && !contents.isDestroyed() && contents.getURL()) || tab.info.url);
    const host = this.hostForTab(tab);
    // A hidden tab never overwrites the clipboard (it should not hold focus anyway).
    if (!url || !this.isTabVisibleInHost(host, tab.info.tabId)) return;
    clipboard.writeText(url);
    if (!this.disposed && !host.window.isDestroyed()) host.window.webContents.send(EVENTS.browserUrlCopied, { url });
  }

  /** Open `url` in a fresh regular Browser tab and ask the main shell to pair it in Split View beside `sourceTab`. */
  openLinkInSplitTab(sourceTab: Tab, url: string): PodBrowserTab | undefined {
    if (this.disposed || this.win.isDestroyed()) return undefined;
    const opened = this.openTab({ url, activate: true }).tab;
    this.linkTabFocus = { tabId: opened.tabId, until: Date.now() + LINK_TAB_FOCUS_MS };
    this.broadcast(EVENTS.tabsChanged, this.list());
    this.win.webContents.send(EVENTS.browserOpenSplit, {
      sourceTabId: sourceTab.info.tabId,
      ...(sourceTab.info.appId ? { sourceAppId: sourceTab.info.appId } : {}),
      targetTabId: opened.tabId,
    });
    return opened;
  }

  private contextMenu(tab: Tab, params: Electron.ContextMenuParams): void {
    const contents = tab.view?.webContents;
    if (!contents || contents.isDestroyed()) return;
    const host = this.hostForTab(tab);
    const items: Electron.MenuItemConstructorOptions[] = [];
    const link = normalizeTabUrl(params.linkURL) ?? convertSlackDeepLink(params.linkURL);
    const extLink = !link ? externalAppUrl(params.linkURL) : undefined;
    if (link) {
      items.push(
        {
          label: "Open Link in New Tab",
          click: () => {
            if (!this.routeUrl(params.linkURL || link, { sourceTab: tab, background: true, allowSameAppNewTab: true })) {
              this.openLinkTab(link, true);
            }
          },
        },
        ...(host === this.mainHost ? [{
          label: "Open Link in Split Tab",
          click: () => {
            this.openLinkInSplitTab(tab, link);
          },
        }] : []),
        { label: "Open Link in External Browser", click: () => {
          diag.info("browser", "link routed", { decision: "external", url: urlSummary(link) });
          void shell.openExternal(link).catch((error) => diag.warn("browser", "external link failed", { url: urlSummary(link), error }));
        } },
        { label: "Copy Link Address", click: () => clipboard.writeText(link) },
        { type: "separator" },
      );
    } else if (extLink) {
      items.push(
        { label: "Open in Desktop App", click: () => {
          diag.info("browser", "external app scheme opened", { scheme: extLink.scheme });
          void shell.openExternal(extLink.url).catch((error) => diag.warn("browser", "external app scheme failed", { scheme: extLink.scheme, error }));
        } },
        { label: "Copy Link Address", click: () => clipboard.writeText(extLink.url) },
        { type: "separator" },
      );
    }
    if (params.mediaType === "image" && params.srcURL) {
      const imgUrl = normalizeTabUrl(params.srcURL);
      items.push(
        ...(imgUrl ? [{ label: "Open Image in New Tab", click: () => { this.openLinkTab(imgUrl, true); } }] : []),
        { label: "Save Image As…", click: () => contents.downloadURL(params.srcURL) },
        { label: "Copy Image", click: () => contents.copyImageAt(params.x, params.y) },
        ...(imgUrl ? [{ label: "Copy Image Address", click: () => clipboard.writeText(imgUrl) }] : []),
        { type: "separator" },
      );
    }
    if (params.isEditable) {
      items.push({ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" });
    } else if (params.selectionText) {
      const selected = params.selectionText.trim();
      const prefs = this.storage.getPrefs();
      const preview = selected.length > 36 ? `${selected.slice(0, 35)}…` : selected;
      items.push(
        { role: "copy" },
        {
          label: `Search ${searchEngineOf(prefs).label} for “${preview}”`,
          click: () => { this.openLinkTab(buildSearchUrl(selected, prefs), false); },
        },
      );
    }
    if (items.length && items.at(-1)?.type !== "separator") items.push({ type: "separator" });
    items.push(
      { label: "Back", enabled: contents.navigationHistory.canGoBack(), click: () => contents.navigationHistory.goBack() },
      { label: "Forward", enabled: contents.navigationHistory.canGoForward(), click: () => contents.navigationHistory.goForward() },
      contents.isLoading()
        ? { label: "Stop", click: () => contents.stop() }
        : { label: "Reload", click: () => contents.reload() },
      { label: "Print…", click: () => contents.print() },
      ...(tab.info.url && tab.info.url !== "about:blank" ? [{ label: "Copy Page URL", click: () => clipboard.writeText(tab.info.url) }] : []),
    );
    if (tab.info.appId && tab.homeUrl) {
      const homeUrl = tab.homeUrl;
      const appId = tab.info.appId;
      items.push(
        { type: "separator" },
        {
          label: "Revert to Home URL",
          enabled: isAwayFromHome(tab.info.url, homeUrl),
          click: () => { void this.navigateTab({ tabId: tab.info.tabId, url: homeUrl }).catch(() => {}); },
        },
        {
          label: "New Tab in App",
          click: () => {
            const opened = this.openTab({ appId, url: homeUrl, homeUrl, newTab: true, activate: true });
            this.emitAppRoute(appId, opened.tab.tabId, true);
          },
        },
      );
    }
    // Frameless Web Apps have no address-bar permission chip — give every http(s) page a 1-click route
    // to Settings → Permissions so a previously blocked mic/camera/screen rule is always reachable.
    if (/^https?:\/\//i.test(tab.info.url || "")) {
      items.push(
        { type: "separator" },
        {
          label: "Site Permissions…",
          click: () => this.openSettings("settings-permissions"),
        },
      );
    }
    // Include Chrome extension context menu items (e.g. uBlock Origin's "Block element…").
    // Use `new MenuItem(...)` instead of `Menu.buildFromTemplate([{ type: "separator" }]).items[0]`,
    // which Electron collapses to `[]` (lone leading/trailing separators are stripped → `append(undefined)` throws).
    const extItems = this.extensions.getContextMenuItems(contents, params).filter((item): item is MenuItem => !!item);
    const finalMenu = Menu.buildFromTemplate(items);
    if (extItems.length > 0) {
      finalMenu.append(new MenuItem({ type: "separator" }));
      for (const extItem of extItems) finalMenu.append(extItem);
    }
    finalMenu.append(new MenuItem({ type: "separator" }));
    finalMenu.append(new MenuItem({ label: "Inspect", click: () => { contents.inspectElement(params.x, params.y); } }));
    finalMenu.popup({ window: this.hostForTab(tab).window });
  }

  /** Coalesce bursts of page events into one renderer update + bridge sync. */
  private changed(): void {
    if (this.disposed || this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = undefined;
      if (this.disposed) return;
      this.broadcast(EVENTS.tabsChanged, this.list());
      this.bridge.syncTabs();
      this.scheduleSaveSession();
    }, 16);
  }

  /**
   * On-screen tab views for Point & Ask DOM hit-testing: the visible tab of the main window and of every
   * pop-out window. `viewBounds` is relative to the owning window's content area.
   */
  pointSurfaces(): Array<{
    window: BrowserWindow; contents: WebContents; viewBounds: Electron.Rectangle;
    tabId: number; appId?: string; appName?: string; title: string; url: string; poppedOut: boolean;
  }> {
    const out: ReturnType<BrowserManager["pointSurfaces"]> = [];
    const add = (window: BrowserWindow, tabId: number, poppedOut: boolean) => {
      const tab = this.tabs.get(tabId);
      if (!tab?.view || window.isDestroyed() || tab.view.webContents.isDestroyed()) return;
      if (!tab.view.getVisible()) return;
      const app = tab.info.appId ? this.webApps.find((item) => item.id === tab.info.appId) : undefined;
      out.push({
        window, contents: tab.view.webContents, viewBounds: tab.view.getBounds(), tabId, poppedOut,
        ...(tab.info.appId && { appId: tab.info.appId }), ...(app?.name && { appName: app.name }),
        title: tab.info.title, url: tab.info.url,
      });
    };
    if (this.disposed) return out;
    const seen = new Set<number>();
    const addOnce = (window: BrowserWindow, tabId: number, poppedOut: boolean) => {
      if (seen.has(tabId)) return;
      seen.add(tabId);
      add(window, tabId, poppedOut);
    };
    for (const popped of this.popouts.values()) {
      for (const pane of popped.visiblePanes?.values() ?? []) addOnce(popped.window, pane.tabId, true);
      if (popped.visibleId !== undefined) addOnce(popped.window, popped.visibleId, true);
    }
    for (const pane of this.mainVisiblePanes?.values() ?? []) addOnce(this.win, pane.tabId, false);
    if (this.visibleId !== undefined) addOnce(this.win, this.visibleId, false);
    return out;
  }

  /**
   * The visible native tab webContents of the focused Helm window (a pop-out, else the main window), for direct
   * dictation paste inside Web Apps / Browser.
   */
  visibleContents(): WebContents | undefined {
    const focused = [...this.popouts.values()].find((host) => !host.window.isDestroyed() && host.window.isFocused());
    const host = focused ?? this.mainHost;
    return host.visibleId !== undefined ? this.tabs.get(host.visibleId)?.view?.webContents : undefined;
  }

  /** Counts of live (including frozen) vs sleeping tabs for Diagnostics / Memory Saver reporting. */
  tabCounts(): { total: number; live: number; frozen: number; sleeping: number } {
    let live = 0;
    let frozen = 0;
    let sleeping = 0;
    for (const tab of this.tabs.values()) {
      if (tab.view && !tab.view.webContents.isDestroyed()) {
        live++;
        if (tab.meta?.frozen) frozen++;
      } else {
        sleeping++;
      }
    }
    return { total: this.tabs.size, live, frozen, sleeping };
  }

  /** Identify a live `WebContents` owned by BrowserManager (tab or floating overlay) for memory diagnostics. */
  describeWebContents(wc: WebContents): { kind: "tab" | "overlay"; label: string; host?: string; appId?: string; visible: boolean } | undefined {
    for (const tab of this.tabs.values()) {
      if (tab.view?.webContents !== wc) continue;
      const app = tab.info.appId ? this.webApps.find((item) => item.id === tab.info.appId) : undefined;
      const host = hostSummary(tab.info.url);
      const label = app?.name || tab.info.title || host;
      return { kind: "tab", label, host, ...(tab.info.appId && { appId: tab.info.appId }), visible: this.isTabVisible(tab) };
    }
    const overlay = this.overlayOwner(wc);
    if (overlay) {
      return { kind: "overlay", label: `Overlay (${overlay.slot})`, visible: overlay.host.overlays.isVisible(overlay.slot) };
    }
    return undefined;
  }

  /** Loaded Chrome extension runtime IDs → human-readable names (for memory diagnostics). */
  loadedExtensionsById(): Map<string, string> {
    const map = new Map<string, string>();
    for (const ext of this.extensions.list()) {
      if (ext.loaded && ext.id) map.set(ext.id, ext.name);
    }
    return map;
  }
}
