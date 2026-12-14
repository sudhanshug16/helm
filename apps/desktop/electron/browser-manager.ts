/**
 * First-class embedded Chromium for Helm Desktop: every Browser / Web App tab is
 * a native `WebContentsView` in one persistent session (`persist:helm-browser`),
 * so logins survive closing a tab and restarting the app. The same tabs are
 * handed to the connected pod's agents through {@link PodBridge}, which runs
 * agent actions with playwright-core over a filtered CDP relay (`cdp-relay.ts`),
 * falling back to the built-in runner over `webContents.debugger` (CDP 1.3).
 */
import {
  BrowserWindow, Menu, Notification, WebContentsView, app as electronApp, clipboard, session, shell,
  type DownloadItem, type Session, type WebContents,
} from "electron";
import { existsSync, rmSync } from "node:fs";
import { extname, join } from "node:path";
import type { BrowserAction, BrowserActionRequest, BrowserActionResult, PodBrowserTab, WebApp } from "@helm/protocol";
import {
  buildSearchUrl,
  searchEngineOf,
  type BrowserBookmark,
  type BrowserDownloadItem,
  type BrowserExtensionInfo,
  type BrowserHistoryEntry,
  type BrowserPrefs,
  type BrowserTabMeta,
} from "../src/lib/browser-features";
import type {
  DesktopBridgeStatus, DesktopTabBounds, DesktopTabNavigateInput, DesktopTabOpenInput, DesktopTabUpdateInput,
} from "../src/lib/desktop-bridge";
import {
  convertSlackDeepLink, isAwayFromHome, matchWebAppForUrl, parseBadgeFromTitle, parseWebNotification,
  type RawWebNotification, type WebAppBadge,
} from "../src/lib/web-app-routing";
import { planNotificationIcon } from "../src/lib/notification-icons";
import { copyableTabUrl, isCopyUrlShortcut } from "../src/lib/browser";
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
import { diag, urlSummary } from "./diagnostics";
import { FocusController } from "./focus-controller";
import { TabFocusTracker, type TabFocusInputs } from "./tab-focus-state";
import { ChromeOverlays, type OverlayView } from "./chrome-overlay";
import { chromeOverlayUrl } from "./chrome-overlay-html";
import { isSlackUrl, mergeSlackWorkspaces, parseSlackPageExtract, SLACK_EXTRACT_SCRIPT, SlackSessionChangeDetector, validSlackCookie } from "./slack-session";
import type { DesktopSlackSession } from "../src/lib/desktop-bridge";

export const BROWSER_PARTITION = "persist:helm-browser";
/** Helm shortcuts a focused page hands back to the shell: palette (⌘P), drawer (⌘J), settings (⌘,), sections (⌘1–9). */
const SHELL_SHORTCUT = /^[pj,1-9]$/i;
/** Chrome-style browser shortcuts forwarded to the shell: ⌘T/W/L/F/D/Y and Shift combos (⇧⌘T reopen, ⇧⌘B bookmarks, ⇧⌘J downloads, ⇧⌘G find prev). */
const BROWSER_SHELL_SHORTCUT = /^[twlfdgy]$/i;

/** The ⌘1–9 modifier's `Input.key`: ⌘ (`Meta`) on macOS, `Control` elsewhere. */
const navModifierKeyName = () => (process.platform === "darwin" ? "Meta" : "Control");

const isNavModifierInput = (input: Pick<Electron.Input, "key">): boolean => input.key === navModifierKeyName();

/** Shell shortcut payload for the ⌘1–9 modifier going down / up (`kind` tells the shell which key event to replay). */
function navModifierShortcut(kind: "keydown" | "keyup") {
  const mac = process.platform === "darwin";
  const down = kind === "keydown";
  return { key: navModifierKeyName(), metaKey: mac && down, ctrlKey: !mac && down, altKey: false, shiftKey: false, kind };
}

/**
 * A bare ⌘ (macOS) / Ctrl (elsewhere) press or release inside a focused page, mirrored to the shell so the sidebar
 * shows ⌘1–9 keycaps while it is held. The caller never prevents it (the page still sees it) and never moves focus.
 * Presses are sent only when `forwardDown` (non-repeat); releases always, since a release can only clear the held state.
 */
function navModifierForward(input: Pick<Electron.Input, "type" | "isAutoRepeat">, forwardDown: boolean) {
  if (input.type === "keyUp") return navModifierShortcut("keyup");
  if (input.type === "keyDown" && !input.isAutoRepeat && forwardDown) return navModifierShortcut("keydown");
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

interface ClosedTabRecord {
  url: string;
  title: string;
  pinned: boolean;
  appId?: string;
}

interface Tab {
  info: PodBrowserTab;
  view: WebContentsView;
  /** Configured home URL for Web App tabs, so Revert can return here anytime. */
  homeUrl?: string;
  /** Bumped on takeover / stop-all so an in-flight agent action aborts. */
  generation: number;
  meta: BrowserTabMeta;
  /** Cancels the agent action running on this tab right away (Take Over, Stop all, tab closed). */
  abortAction?: (error: Error) => void;
  /** Work of a timed-out / aborted action that has not settled yet; the next action waits for it. */
  orphan?: Promise<void>;
}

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
/** A tab page's "unfocused" push waits this long so Chromium's blur/refocus on reload never reaches the page. */
const TAB_UNFOCUS_COALESCE_MS = 50;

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
  private readonly popouts = new Map<string, { window: BrowserWindow; tabId: number }>();
  private readonly appBadges = new Map<string, WebAppBadge>();
  private readonly apiBadgeApps = new Set<string>();
  private readonly preloadedApps = new Set<string>();
  private readonly preloadTimers = new Set<ReturnType<typeof setTimeout>>();
  private webApps: WebApp[] = [];
  private nextId = 1;
  private visibleId?: number;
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
  private emitTimer?: ReturnType<typeof setTimeout>;
  private metaTimer?: ReturnType<typeof setTimeout>;
  private sessionTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;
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
  private readonly banners = new NotificationBannerManager();
  /** Shared Web App icon cache: OS tray icons + notification icons for every Web App (tray-enabled or not). */
  private readonly icons: AppIconCache;
  readonly bridge: PodBridge;

  private readonly onWinBlur = () => {
    this.focus.windowBlurred();
    this.syncTabFocus();
    // ⌘Tab away eats the modifier's keyup: tell the shell ⌘ / Ctrl is no longer held (keycaps off, lock debounce starts).
    if (!this.disposed && !this.win.isDestroyed()) this.win.webContents.send(EVENTS.shortcut, navModifierShortcut("keyup"));
  };
  private readonly onWinFocus = () => {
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
    this.focus.shellInput({ type: input.type });
  };
  private readonly onShellKey = (_event: Electron.Event, input: Electron.Input) => {
    this.focus.shellInput({ type: input.type, key: input.key });
  };
  /** The shell reloaded (dev reload / crash recovery): drop overlays it can no longer drive. */
  private readonly onShellNavigate = () => this.overlays.hideAll();

  /** Hand keyboard focus to the shell on purpose (palette / drawer / address bar / find / settings). */
  private focusShell(): void {
    if (this.disposed || this.win.isDestroyed()) return;
    this.focus.focusShell();
    this.focusShellContents();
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
        return tab && !tab.view.webContents.isDestroyed() ? tab.view.webContents : undefined;
      },
      focusShell: () => this.focusShellContents(),
      log: (message) => {
        console.info(`[helm-browser] ${message}`);
        diag.info("focus", message);
      },
    });
    this.overlays = this.createOverlays(opts.overlayPreloadPath);
    // Suggestions must appear while typing with no load delay: load the Omnibox overlay (detached) up front.
    // Find / status load on first use (each overlay view costs a renderer process).
    this.overlays.prewarm(["omnibox"]);
    this.ses = session.fromPartition(BROWSER_PARTITION);
    this.tabPreloadPath = opts.tabPreloadPath && existsSync(opts.tabPreloadPath) ? opts.tabPreloadPath : undefined;
    // Remove any leftover per-app Dock shim bundles from older Helm builds.
    try { rmSync(join(electronApp.getPath("userData"), "dock-apps"), { recursive: true, force: true }); } catch { /* ignore */ }
    this.storage = new BrowserStorage(electronApp.getPath("userData"));
    this.extensions = new ExtensionManager(this.ses, this.storage, {
      openExtensionTab: (url, activate) => {
        const opened = this.openTab({ url, activate });
        const tab = this.tabs.get(opened.tab.tabId)!;
        if (activate) this.revealBrowserTab(opened.tab.tabId);
        return { webContents: tab.view.webContents, window: this.win };
      },
      selectTabByWebContents: (wc) => {
        const tab = [...this.tabs.values()].find((item) => item.view.webContents === wc);
        if (!tab || tab.info.active) return;
        this.activate(tab.info.tabId);
        if (!this.disposed && !this.win.isDestroyed()) {
          if (tab.info.appId) this.emitAppRoute(tab.info.appId, tab.info.tabId);
          else this.win.webContents.send(EVENTS.browserOpenSection, { section: "browser", tabId: tab.info.tabId });
        }
      },
      closeTabByWebContents: (wc) => {
        const tab = [...this.tabs.values()].find((item) => item.view.webContents === wc);
        if (tab) this.closeTab(tab.info.tabId);
      },
      openExtensionsSettings: () => {
        if (!this.disposed && !this.win.isDestroyed()) {
          this.win.webContents.send(EVENTS.browserOpenSection, { section: "settings-browser" });
        }
      },
      onChanged: (extensions) => {
        if (!this.disposed && !this.win.isDestroyed()) {
          this.win.webContents.send(EVENTS.browserExtensionsChanged, extensions);
        }
      },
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
      isPoppedOut: (appId) => this.popouts.has(appId),
      fetchUrl: (url, signal) => this.ses.fetch(url, { signal }),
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

    // Preload configured Web Apps silently in the background (staggered) so Slack / Gmail notifications & badges stay live right from launch.
    let delay = 250;
    for (const app of this.webApps) {
      if (app.preloadOnStart === false && !app.showInTray) continue;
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
    const popped = this.popouts.get(appId);
    if (popped && !popped.window.isDestroyed()) {
      electronApp.focus({ steal: true });
      if (popped.window.isMinimized()) popped.window.restore();
      popped.window.show();
      popped.window.focus();
      const tab = this.tabs.get(popped.tabId);
      if (tab && !tab.view.webContents.isDestroyed()) tab.view.webContents.focus();
      return;
    }
    // Claim before activating so the window's `focus` restores into the app, not the shell.
    this.focus.claimForTab();
    if (!this.win.isDestroyed()) {
      electronApp.focus({ steal: true });
      if (this.win.isMinimized()) this.win.restore();
      this.win.show();
      this.win.focus();
    }
    const existing = [...this.tabs.values()].find((tab) => tab.info.appId === appId);
    const tabId = existing ? existing.info.tabId : this.openTab({ appId, activate: true }).tab.tabId;
    this.activate(tabId);
    this.emitAppRoute(appId, tabId);
    if (this.visibleId === tabId) this.focus.focusTab();
  }

  /** Move a Web App's live WebContentsView into a standalone OS window (keeping login & scroll state). */
  popOutApp(appId: string): { poppedOut: string[] } {
    const existingPop = this.popouts.get(appId);
    if (existingPop && !existingPop.window.isDestroyed()) {
      if (existingPop.window.isMinimized()) existingPop.window.restore();
      existingPop.window.show();
      existingPop.window.focus();
      return { poppedOut: [...this.popouts.keys()] };
    }

    const app = this.webApps.find((item) => item.id === appId);
    let tab = [...this.tabs.values()].find((item) => item.info.appId === appId);
    if (!tab) {
      const opened = this.openTab({ appId, activate: false });
      tab = this.tabs.get(opened.tab.tabId);
    }
    if (!tab) return { poppedOut: [...this.popouts.keys()] };

    const tabId = tab.info.tabId;
    if (this.visibleId === tabId) {
      this.visibleId = undefined;
      this.focus.releaseToShell();
    }
    try { if (!this.win.isDestroyed()) this.win.contentView.removeChildView(tab.view); } catch { /* ignore */ }

    const popWin = new BrowserWindow({
      title: app?.name || tab.info.title || "Helm Web App",
      width: 1200,
      height: 820,
      minWidth: 520,
      minHeight: 420,
      backgroundColor: "#090a0d",
      autoHideMenuBar: true,
    });
    popWin.contentView.addChildView(tab.view);
    tab.view.setVisible(true);

    const syncPopBounds = () => {
      if (popWin.isDestroyed() || !this.tabs.has(tabId)) return;
      const { width, height } = popWin.getContentBounds();
      tab!.view.setBounds({ x: 0, y: 0, width: Math.max(1, width), height: Math.max(1, height) });
    };
    syncPopBounds();
    popWin.on("resize", syncPopBounds);
    // Mouse thumb buttons / media keys (Windows, Linux) and three-finger swipes (macOS): the page's own history only.
    popWin.on("app-command", (_event, command) => {
      const direction = navAppCommand(command);
      if (direction && this.tabs.has(tabId)) this.handleHistoryCommand(direction, "app-command", { scope: "tab", tab: tab! });
    });
    popWin.on("swipe", (_event, swipe) => {
      const direction = navSwipe(swipe);
      if (direction && this.tabs.has(tabId)) this.handleHistoryCommand(direction, "swipe", { scope: "tab", tab: tab! });
    });
    // A pop-out has no UI of its own: its blank webContents must never keep focus after activation.
    const popFocus = new FocusController({
      isWindowFocused: () => !popWin.isDestroyed() && popWin.isFocused(),
      isShellFocused: () => !popWin.isDestroyed() && !popWin.webContents.isDestroyed() && popWin.webContents.isFocused(),
      visibleTab: () => (this.tabs.has(tabId) && !tab!.view.webContents.isDestroyed() ? tab!.view.webContents : undefined),
      log: (message) => {
        console.info(`[helm-browser] pop-out ${appId}: ${message}`);
        diag.info("focus", `pop-out: ${message}`, { appId });
      },
    }, { tabOwnsFocus: true });
    const onPopTabFocus = () => popFocus.tabFocused(true);
    // The pop-out's own focus / visibility decides what its page observes, independently of the main window.
    const syncPopTabFocus = () => this.syncTabFocus(tab);
    popWin.on("focus", () => {
      popFocus.windowFocused();
      this.syncTabFocusAfterActivation(tab);
    });
    popWin.on("blur", () => {
      popFocus.windowBlurred();
      syncPopTabFocus();
    });
    for (const name of WINDOW_SHOWN_EVENTS) popWin.on(name as "show", syncPopTabFocus);
    popWin.webContents.on("focus", () => popFocus.shellFocused());
    tab.view.webContents.on("focus", onPopTabFocus);
    popWin.on("closed", () => popFocus.dispose());
    popWin.on("close", () => {
      popFocus.dispose();
      if (!tab!.view.webContents.isDestroyed()) tab!.view.webContents.removeListener("focus", onPopTabFocus);
      if (!this.popouts.has(appId)) return;
      this.popouts.delete(appId);
      try { popWin.contentView.removeChildView(tab!.view); } catch { /* ignore */ }
      if (!this.disposed && !this.win.isDestroyed() && this.tabs.has(tabId)) {
        tab!.view.setVisible(false);
        this.win.contentView.addChildView(tab!.view);
        this.overlays.raise();
        // Back in the main window, hidden until the shell shows it again.
        this.syncTabFocus(tab);
      }
      this.emitPopoutChanged();
      this.tray.refreshAppMenu(appId);
    });

    this.popouts.set(appId, { window: popWin, tabId });
    this.emitPopoutChanged();
    this.tray.refreshAppMenu(appId);
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.focus();
    this.syncTabFocus(tab);
    return { poppedOut: [...this.popouts.keys()] };
  }

  /** Dock a popped-out Web App window back into Helm's main window. */
  dockApp(appId: string): { poppedOut: string[] } {
    const popped = this.popouts.get(appId);
    if (!popped) return { poppedOut: [...this.popouts.keys()] };
    const { window: popWin, tabId } = popped;
    if (!popWin.isDestroyed()) popWin.close();
    else this.popouts.delete(appId);
    if (!this.win.isDestroyed()) {
      electronApp.focus({ steal: true });
      if (this.win.isMinimized()) this.win.restore();
      this.win.show();
      this.win.focus();
    }
    if (this.tabs.has(tabId)) {
      this.activate(tabId);
      this.emitAppRoute(appId, tabId);
    }
    return { poppedOut: [...this.popouts.keys()] };
  }

  /** Live popped-out Web App windows (kept on-screen across monitor changes by the window-state tracker). */
  popoutWindows(): BrowserWindow[] {
    return [...this.popouts.values()].map((item) => item.window).filter((popWin) => !popWin.isDestroyed());
  }

  private reloadApp(appId: string): void {
    const tab = [...this.tabs.values()].find((item) => item.info.appId === appId);
    if (tab && !tab.view.webContents.isDestroyed()) tab.view.webContents.reload();
  }

  private disableAppTray(appId: string): void {
    this.webApps = this.webApps.map((app) => (app.id === appId ? { ...app, showInTray: false } : app));
    if (!this.disposed && !this.win.isDestroyed()) {
      this.win.webContents.send(EVENTS.appTrayDisabled, appId);
    }
  }

  private emitPopoutChanged(): void {
    if (!this.disposed && !this.win.isDestroyed()) {
      this.win.webContents.send(EVENTS.appPopoutChanged, [...this.popouts.keys()]);
    }
  }

  /**
   * Back / Forward routing between the two strictly separate histories (see `src/lib/nav-history.ts`):
   *
   * - `scope: "app"` (⌘[ / ⌘], Ctrl+[ / Ctrl+]): always the shell's app stack, even with a page focused — sent to
   *   the shell as `EVENTS.navHistory`. Never touches the page.
   * - `scope: "auto"` (⌘← / ⌘→ / Alt+← / Alt+→ from a page, BrowserBack / BrowserForward, mouse thumb buttons,
   *   `app-command`, swipe): with a Browser / Web App page on screen (the visible tab, or a popped-out window's
   *   page) only that page's Chromium history moves — a no-op when it has none left, never the app stack;
   *   with no page on screen (native views, the Browser start page) the shell's app stack steps.
   * - A popped-out Web App window has no app stack of its own: `app` scope there is a no-op.
   * - `tab`: the input's page (a hidden page reports `none`; it can only come from one on screen).
   * - The `app-command` twin of a page / shell `mouseup` is dropped (`NavCommandDeduper`), so one press moves once.
   */
  handleHistoryCommand(
    direction: NavDirection, source: NavCommandSource, opts: { scope?: NavScope; tab?: Tab } = {},
  ): "tab" | "app" | "duplicate" | "none" {
    if (this.disposed) return "none";
    if (!this.navDedupe.accept(direction, source)) return "duplicate";
    const { tab } = opts;
    const poppedOut = !!tab && [...this.popouts.values()].some((pop) => pop.tabId === tab.info.tabId);
    // A key / click can only come from the page on screen; anything else (a tab hidden since) is not a page step.
    const page = poppedOut ? tab : tab ? (tab.info.tabId === this.visibleId ? tab : undefined)
      : this.visibleId !== undefined ? this.tabs.get(this.visibleId) : undefined;
    const contents = page && !page.view.webContents.isDestroyed() ? page.view.webContents : undefined;
    const scope = resolveNavScope(opts.scope ?? "auto", !!contents);
    if (scope === "tab") {
      const history = contents?.navigationHistory;
      if (direction === "back" && history?.canGoBack()) history.goBack();
      else if (direction === "forward" && history?.canGoForward()) history.goForward();
      else return "none";
      return "tab";
    }
    if (poppedOut || this.win.isDestroyed()) return "none";
    this.win.webContents.send(EVENTS.navHistory, { direction });
    return "app";
  }

  /**
   * ⌘← / ⌘→ / Alt+← / Alt+→ (outside a text field) or a mouse Back / Forward button on a page, from its preload:
   * that page's own history only (no-op at its end).
   */
  handleTabNavHistory(sender: WebContents, raw: { direction?: unknown; source?: unknown }): void {
    const tab = [...this.tabs.values()].find((item) => item.view.webContents === sender);
    const direction = raw.direction === "back" || raw.direction === "forward" ? raw.direction : undefined;
    const source = raw.source === "keyboard" || raw.source === "mouse" ? raw.source : undefined;
    if (tab && direction && source) this.handleHistoryCommand(direction, source, { scope: "auto", tab });
  }

  /** Handle `navigator.setAppBadge` / `clearAppBadge` forwarded from an embedded tab. */
  handleTabBadge(sender: WebContents, raw: { count?: unknown; hasDot?: unknown }): void {
    const tab = [...this.tabs.values()].find((item) => item.view.webContents === sender);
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
    if (!this.disposed && !this.win.isDestroyed()) {
      this.win.webContents.send(EVENTS.appBadgeChanged, { appId, ...badge });
    }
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

  openTab(input: DesktopTabOpenInput = {}): { tab: PodBrowserTab; tabs: PodBrowserTab[] } {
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
    // Preloaded / background tabs never get stage bounds until shown; give them a desktop viewport now.
    view.setBounds(this.initialTabBounds());
    const tabId = this.nextId++;
    const tab: Tab = {
      view,
      generation: 0,
      homeUrl: input.homeUrl ?? app?.url ?? (input.appId && url !== "about:blank" ? url : undefined),
      meta: { zoomFactor: 1, audible: false, muted: false },
      info: {
        tabId, url, title: "", pinned: !!input.pinned, active: false, loading: true, canGoBack: false, canGoForward: false,
        paused: false, agentActive: false, ...(input.appId && { appId: input.appId }),
      },
    };
    this.tabs.set(tabId, tab);
    const contents = view.webContents;
    this.driver.addTab({
      tabId,
      debugger: contents.debugger as unknown as RelayDebugger,
      url: () => (contents.isDestroyed() ? "" : contents.getURL()),
      title: () => (contents.isDestroyed() ? "" : contents.getTitle()),
    });
    this.win.contentView.addChildView(view);
    // A new child view stacks on top: keep the floating chrome overlays above it.
    this.overlays.raise();
    this.extensions.addTab(view.webContents, this.win);
    this.wire(tab);
    if (input.activate !== false) this.activate(tabId);
    void view.webContents.loadURL(url, { userAgent: userAgentForUrl(url, this.identity) }).catch(() => { /* reported via did-fail-load / title */ });
    this.changed();
    this.emitTabMeta();
    return { tab: { ...tab.info }, tabs: this.list() };
  }

  /** Bounds for a newly created (hidden) tab: the last stage rect, else the window minus the sidebar, else 1280x800. */
  private initialTabBounds(): { x: number; y: number; width: number; height: number } {
    if (this.lastStageBounds) return { ...this.lastStageBounds };
    let content: { width: number; height: number } | undefined;
    try { content = this.win.isDestroyed() ? undefined : this.win.getContentBounds(); } catch { content = undefined; }
    const width = (content?.width ?? 0) - SIDEBAR_WIDTH;
    const height = content?.height ?? 0;
    if (width < 640 || height < 400) return { x: SIDEBAR_WIDTH, y: 0, ...FALLBACK_TAB_BOUNDS };
    return { x: SIDEBAR_WIDTH, y: 0, width, height };
  }

  closeTab(tabId: number): { tabs: PodBrowserTab[] } {
    const tab = this.tabs.get(tabId);
    if (!tab) return { tabs: this.list() };
    if (tab.info.url && tab.info.url !== "about:blank") {
      this.closedTabs.unshift({ url: tab.info.url, title: tab.info.title, pinned: tab.info.pinned, appId: tab.info.appId });
      if (this.closedTabs.length > MAX_CLOSED_TABS) this.closedTabs.length = MAX_CLOSED_TABS;
    }
    this.tabs.delete(tabId);
    this.agentOpenedTabs.delete(tabId);
    this.tabFocus.forget(tabId);
    tab.generation++;
    tab.abortAction?.(new Error("Tab was closed"));
    for (const [appId, popped] of this.popouts) {
      if (popped.tabId !== tabId) continue;
      this.popouts.delete(appId);
      try { if (!popped.window.isDestroyed()) popped.window.destroy(); } catch { /* ignore */ }
      this.emitPopoutChanged();
      this.tray.refreshAppMenu(appId);
    }
    try { if (!this.win.isDestroyed()) this.win.contentView.removeChildView(tab.view); } catch { /* ignore */ }
    const contents = tab.view.webContents;
    this.extensions.removeTab(contents);
    this.driver.removeTab(tabId);
    try { if (contents.debugger.isAttached()) contents.debugger.detach(); } catch { /* already gone */ }
    if (!contents.isDestroyed()) contents.close();
    if (this.visibleId === tabId) this.visibleId = undefined;
    if (tab.info.active) {
      const next = tab.info.appId
        ? [...this.tabs.values()].filter((item) => item.info.appId === tab.info.appId).at(-1)
        : [...this.tabs.values()].filter((item) => !item.info.appId).at(-1);
      if (next) next.info.active = true;
    }
    this.changed();
    this.emitTabMeta();
    return { tabs: this.list() };
  }

  updateTab(input: DesktopTabUpdateInput): { tab: PodBrowserTab; tabs: PodBrowserTab[] } {
    const tab = this.require(input.tabId);
    if (input.pinned !== undefined) tab.info.pinned = input.pinned;
    if (input.active) {
      this.activate(input.tabId);
      // Activating the visible Web App (incl. re-clicking it in the sidebar) hands it keyboard focus.
      if (tab.info.appId && this.visibleId === input.tabId) this.focus.focusTab();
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
    const contents = tab.view.webContents;
    const history = contents.navigationHistory;
    if (input.action === "back") { if (history.canGoBack()) history.goBack(); }
    else if (input.action === "forward") { if (history.canGoForward()) history.goForward(); }
    else if (input.action === "reload") contents.reload();
    else if (input.action === "hard-reload") contents.reloadIgnoringCache();
    else if (input.action === "stop") contents.stop();
    else if (input.url !== undefined) {
      const url = this.resolveNavigableUrl(input.url);
      if (!url) throw new Error("Only http(s) URLs without credentials can be opened");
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
    if (!tab || tab.view.webContents.isDestroyed()) return;
    const text = input.text ?? "";
    if (!text) {
      tab.view.webContents.stopFindInPage("clearSelection");
      if (!this.disposed && !this.win.isDestroyed()) {
        this.win.webContents.send(EVENTS.browserFindResult, { tabId: input.tabId, activeMatchOrdinal: 0, matches: 0, finalUpdate: true });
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
    if (!tab || tab.view.webContents.isDestroyed()) return;
    tab.view.webContents.stopFindInPage("clearSelection");
  }

  setZoom(input: { tabId: number; action: "in" | "out" | "reset" | number }): { zoomFactor: number } {
    const tab = this.require(input.tabId);
    const contents = tab.view.webContents;
    let next = contents.getZoomFactor();
    if (input.action === "reset") next = 1;
    else if (input.action === "in") next = Math.min(ZOOM_MAX, Math.round((next + ZOOM_STEP) * 100) / 100);
    else if (input.action === "out") next = Math.max(ZOOM_MIN, Math.round((next - ZOOM_STEP) * 100) / 100);
    else if (typeof input.action === "number" && Number.isFinite(input.action)) next = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, input.action));
    contents.setZoomFactor(next);
    tab.meta.zoomFactor = next;
    this.emitTabMeta();
    return { zoomFactor: next };
  }

  toggleMute(tabId: number): { muted: boolean } {
    const tab = this.require(tabId);
    const contents = tab.view.webContents;
    const muted = !contents.isAudioMuted();
    contents.setAudioMuted(muted);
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
    if (!last) return { tabs: this.list() };
    const opened = this.openTab({
      url: last.url,
      pinned: last.pinned,
      ...(last.appId && { appId: last.appId, newTab: true }),
      activate: true,
    });
    if (last.appId) this.emitAppRoute(last.appId, opened.tab.tabId);
    return opened;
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
    if (tab && !tab.view.webContents.isDestroyed()) tab.view.webContents.print();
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
    if (!this.disposed && !this.win.isDestroyed()) {
      this.win.webContents.send(EVENTS.browserPrefsChanged, next);
    }
    return next;
  }

  listExtensions(tabId?: number): BrowserExtensionInfo[] {
    const wcId = tabId !== undefined ? this.tabs.get(tabId)?.view.webContents.id : undefined;
    return this.extensions.list(wcId);
  }

  loadUnpackedExtension(): Promise<{ added?: BrowserExtensionInfo; extensions: BrowserExtensionInfo[] }> {
    return this.extensions.loadUnpacked(this.win);
  }

  setExtensionEnabled(input: { id: string; enabled: boolean }): Promise<BrowserExtensionInfo[]> {
    return this.extensions.setEnabled(input.id, input.enabled);
  }

  removeExtension(id: string): BrowserExtensionInfo[] {
    return this.extensions.remove(id);
  }

  openExtensionPopup(input: { id: string; tabId?: number; anchorRect: { x: number; y: number; width: number; height: number } }): void {
    const tab = (input.tabId !== undefined ? this.tabs.get(input.tabId) : undefined)
      ?? (this.visibleId !== undefined ? this.tabs.get(this.visibleId) : undefined)
      ?? [...this.tabs.values()].find((t) => t.info.active);
    if (!tab) {
      this.extensions.openOptions(input.id);
      return;
    }
    this.extensions.openPopup(input.id, tab.view.webContents.id, input.anchorRect);
  }

  openExtensionOptions(input: { id: string; page?: string }): void {
    this.extensions.openOptions(input.id, input.page);
  }

  openExtensionMenu(input: { id: string; anchorRect: { x: number; y: number; width: number; height: number } }): void {
    this.extensions.openContextMenu(input.id, this.win, input.anchorRect);
  }

  private emitBookmarks(bookmarks: BrowserBookmark[]): void {
    if (!this.disposed && !this.win.isDestroyed()) {
      this.win.webContents.send(EVENTS.browserBookmarksChanged, bookmarks);
    }
  }

  private emitDownloads(downloads: BrowserDownloadItem[]): void {
    if (!this.disposed && !this.win.isDestroyed()) {
      this.win.webContents.send(EVENTS.browserDownloadsChanged, downloads);
    }
  }

  private emitTabMeta(): void {
    if (this.disposed || this.metaTimer) return;
    this.metaTimer = setTimeout(() => {
      this.metaTimer = undefined;
      if (!this.disposed && !this.win.isDestroyed()) {
        this.win.webContents.send(EVENTS.browserTabMetaChanged, this.getTabMeta());
      }
    }, 30);
  }

  private scheduleSaveSession(): void {
    if (this.disposed || this.sessionTimer) return;
    this.sessionTimer = setTimeout(() => {
      this.sessionTimer = undefined;
      if (this.disposed) return;
      const browserTabs = [...this.tabs.values()]
        .filter((t) => !t.info.appId)
        .map((t) => ({ url: t.info.url, pinned: t.info.pinned, active: t.info.active }));
      this.storage.saveSession(browserTabs);
    }, 500);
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
        const opened = this.openTab({ url: item.url, pinned: item.pinned, activate: false });
        if (item.active) activeTabId = opened.tab.tabId;
      } catch { /* ignore invalid saved url */ }
    }
    if (activeTabId !== undefined) this.activate(activeTabId);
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

  /** Position the visible tab inside the renderer's stage, or hide every tab view. */
  setBounds(bounds: DesktopTabBounds): void {
    const poppedTabIds = new Set([...this.popouts.values()].map((item) => item.tabId));
    const show = bounds.visible && bounds.tabId !== undefined && !poppedTabIds.has(bounds.tabId)
      && this.tabs.has(bounds.tabId) && bounds.width > 0 && bounds.height > 0;
    for (const [tabId, tab] of this.tabs) {
      if (poppedTabIds.has(tabId)) continue;
      const visible = show && tabId === bounds.tabId;
      if (visible) {
        const rect = {
          x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.max(1, Math.round(bounds.width)), height: Math.max(1, Math.round(bounds.height)),
        };
        tab.view.setBounds(rect);
        this.lastStageBounds = rect;
      }
      if (tab.view.getVisible() !== visible) tab.view.setVisible(visible);
    }
    const next = show ? bounds.tabId : undefined;
    if (next !== this.visibleId) {
      const prev = this.visibleId !== undefined ? this.tabs.get(this.visibleId) : undefined;
      if (prev) this.sendTabOverlay(prev, EVENTS.tabTargetUrl, "");
      if (!this.disposed && !this.win.isDestroyed()) {
        this.win.webContents.send(EVENTS.browserTargetUrl, { tabId: next ?? this.visibleId ?? 0, url: "" });
      }
      this.visibleId = next;
      if (next !== undefined) {
        this.activate(next);
        const shown = this.tabs.get(next);
        const linkFocus = this.linkTabFocus;
        const openedFromLink = !!linkFocus && linkFocus.tabId === next && Date.now() <= linkFocus.until;
        if (openedFromLink || (linkFocus && Date.now() > linkFocus.until)) this.linkTabFocus = undefined;
        if (shown?.info.appId || openedFromLink) {
          // Web Apps take keyboard focus when shown (no address bar to type into), and so does a
          // page the user just opened from a link (blank ⌘T tabs keep the address bar focused).
          this.focus.focusTab();
        } else if (!shown || shown.view.webContents.isDestroyed() || !shown.view.webContents.isFocused()) {
          // Browser tabs keep the shell's focus (address bar on a fresh tab) until the page is clicked.
          // Hand focus back to the shell explicitly when we just hid another focused tab so macOS
          // doesn't strand keyboard focus on the hidden WebContentsView.
          if (prev && !this.disposed && !this.win.isDestroyed() && this.win.isFocused()) this.focusShell();
          else this.focus.releaseToShell();
        }
      } else {
        // Switching from a Web App / Browser tab to a shell view (Board, Inbox, Macros, Agents, Settings…)
        // hides the focused WebContentsView; hand keyboard focus explicitly back to the shell so
        // ⌘1–9, ⌘P, C, / etc. keep working immediately without requiring a click.
        if (prev && !this.disposed && !this.win.isDestroyed() && this.win.isFocused()) this.focusShell();
        else this.focus.releaseToShell();
      }
    }
    // A tab hidden here (another app / tab / shell view on screen) must stop observing focus.
    this.syncTabFocus();
  }

  /** Hand keyboard focus to the on-screen tab. Pure focus move: no activation, routing or renderer echo. */
  focusTab(tabId: number): void {
    if (this.disposed || tabId !== this.visibleId) return;
    this.focus.focusTab();
  }

  openDevTools(tabId: number): void {
    this.require(tabId).view.webContents.openDevTools({ mode: "detach" });
  }

  /* ------------------------ floating chrome overlays ----------------------- */

  /** Show / move / update / hide a floating chrome overlay for the shell (Omnibox, Find, agent status). */
  setOverlay(input: DesktopOverlayInput): void {
    if (this.disposed || this.win.isDestroyed()) return;
    try {
      this.overlays.update(input);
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
    const slot = this.overlays.slotFor(sender);
    if (!slot || this.disposed || this.win.isDestroyed()) return;
    const action = parseOverlayAction(slot, raw);
    if (!action) return;
    this.win.webContents.send(EVENTS.browserOverlayAction, { slot, action });
    // Omnibox / status overlays never keep keyboard focus: a click there hands it back to the page.
    if (!FOCUSABLE_OVERLAY_SLOTS.has(slot) && !sender.isDestroyed() && sender.isFocused()) this.returnFocusFromOverlay();
  }

  /** Native tab right-click menu: zero layout shift and drawn above every `WebContentsView`. */
  showTabContextMenu(input: { tabId: number; x?: number; y?: number }): void {
    const tab = this.tabs.get(input.tabId);
    if (!tab || this.disposed || this.win.isDestroyed()) return;
    const group = [...this.tabs.values()].filter((item) => item.info.appId === tab.info.appId);
    const index = group.indexOf(tab);
    const entries = tabContextMenuItems({
      pinned: tab.info.pinned,
      muted: tab.meta.muted,
      url: tab.info.url,
      hasOthers: group.some((item) => item !== tab && !item.info.pinned),
      hasRight: group.slice(index + 1).some((item) => !item.info.pinned),
      canReopen: this.closedTabs.length > 0,
    });
    const send = (action: TabMenuAction) => {
      if (!this.disposed && !this.win.isDestroyed()) {
        this.win.webContents.send(EVENTS.browserTabContextAction, { tabId: input.tabId, action });
      }
    };
    const template: Electron.MenuItemConstructorOptions[] = entries.map((entry) => entry.type === "separator"
      ? { type: "separator" }
      : { label: entry.label, enabled: entry.enabled, click: () => send(entry.action) });
    const at = Number.isFinite(input.x) && Number.isFinite(input.y) ? { x: Math.round(input.x!), y: Math.round(input.y!) } : {};
    Menu.buildFromTemplate(template).popup({ window: this.win, ...at });
  }

  private createOverlays(preloadPath?: string): ChromeOverlays {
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
        contents.on("before-input-event", (event, input) => this.forwardOverlayShortcut(event, input));
        if (FOCUSABLE_OVERLAY_SLOTS.has(slot)) {
          contents.on("focus", () => this.focus.overlayFocused(contents));
        }
        contents.on("did-fail-load", (_event, code, description) => diag.warn("browser", "overlay failed to load", { slot, code, description }));
        contents.on("render-process-gone", (_event, details) => diag.error("browser", "overlay render process gone", { slot, reason: details.reason }));
        void contents.loadURL(chromeOverlayUrl()).catch(() => { /* torn down while loading */ });
        return view as unknown as OverlayView;
      },
      attach: (view) => { if (!this.win.isDestroyed()) this.win.contentView.addChildView(view as unknown as WebContentsView); },
      detach: (view) => { if (!this.win.isDestroyed()) this.win.contentView.removeChildView(view as unknown as WebContentsView); },
      windowSize: () => {
        try {
          if (this.win.isDestroyed()) return undefined;
          const [width, height] = this.win.getContentSize();
          return width && height ? { width, height } : undefined;
        } catch { return undefined; }
      },
      onFocusRequested: (_slot, view) => this.focus.overlayFocused(view.webContents),
      onFocusedHide: (_slot, view) => {
        this.focus.overlayClosed(view.webContents);
        this.returnFocusFromOverlay();
      },
    });
  }

  /** Focus leaves an overlay: back to the on-screen page if there is one, else the shell. */
  private returnFocusFromOverlay(): void {
    if (this.disposed || this.win.isDestroyed()) return;
    if (this.visibleId !== undefined && this.tabs.has(this.visibleId)) this.focus.focusTab();
    else this.focusShell();
  }

  /** Helm shortcuts typed while an overlay (the Find input) has focus still reach the shell. */
  private forwardOverlayShortcut(event: Electron.Event, input: Electron.Input): void {
    if (isNavModifierInput(input)) {
      const shortcut = navModifierForward(input, true);
      if (shortcut) this.win.webContents.send(EVENTS.shortcut, shortcut);
      return;
    }
    if (input.type !== "keyDown") return;
    const mod = process.platform === "darwin" ? input.meta : input.control;
    if (!mod || input.alt) return;
    if (input.key === "Escape" && !input.shift) {
      // ⌘Esc / Ctrl+Esc from the Find card: step ⌘1–9 up to the global sidebar.
      event.preventDefault();
      this.win.webContents.send(EVENTS.shortcut, { key: "Escape", metaKey: input.meta, ctrlKey: input.control, altKey: false, shiftKey: false });
      return;
    }
    const key = input.key.toLowerCase();
    if (!SHELL_SHORTCUT.test(input.key) && !BROWSER_SHELL_SHORTCUT.test(input.key)) return;
    // ⌘G / ⇧⌘G / ⌘F stay with the focused Find card; everything else moves to the shell.
    if (key === "g") {
      event.preventDefault();
      this.win.webContents.send(EVENTS.browserOverlayAction, { slot: "find" satisfies OverlaySlot, action: { type: input.shift ? "prev" : "next" } });
      return;
    }
    if (key === "f") { event.preventDefault(); return; }
    event.preventDefault();
    if (key === "p" || key === "j" || key === "l" || key === "y") this.focusShell();
    this.win.webContents.send(EVENTS.shortcut, { key: input.key, metaKey: input.meta, ctrlKey: input.control, altKey: input.alt, shiftKey: input.shift });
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
    clearTimeout(this.emitTimer);
    clearTimeout(this.metaTimer);
    clearTimeout(this.sessionTimer);
    clearTimeout(this.slackTimer);
    this.focus.dispose();
    this.overlays.dispose();
    this.banners.dispose();
    // Persist the current Browser tabs synchronously before tearing them down.
    const browserTabs = [...this.tabs.values()]
      .filter((t) => !t.info.appId)
      .map((t) => ({ url: t.info.url, pinned: t.info.pinned, active: t.info.active }));
    this.storage.saveSession(browserTabs);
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
    for (const popped of this.popouts.values()) {
      try { if (!popped.window.isDestroyed()) popped.window.destroy(); } catch { /* ignore */ }
    }
    this.popouts.clear();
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
    const contents = tab.view.webContents;
    try { if (!contents.isDestroyed() && contents.debugger.isAttached()) contents.debugger.detach(); } catch { /* already gone */ }
  }

  /**
   * After a timed-out or aborted action: stop a page load it left running (otherwise the tab stays
   * `isLoading()` with the loading bar pinned) and cut every pending CDP / Playwright call loose by
   * detaching the tab, so nothing orphaned keeps wedging it for the next action.
   */
  private recoverTab(tab: Tab, action: BrowserAction): void {
    const contents = tab.view.webContents;
    if (NAVIGATION_ACTIONS.has(action.kind)) {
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
    this.changed();
    const contents = tab.view.webContents;
    const throttleToggle = typeof contents.setBackgroundThrottling === "function";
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
        try { return tab.view.getVisible(); } catch { return true; }
      };
      // Hidden / background tabs are throttled (timers, rAF); keep them live while the agent drives them.
      if (throttleToggle) { contents.setBackgroundThrottling(false); throttled = true; }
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
      if (throttled && throttleToggle && !contents.isDestroyed()) contents.setBackgroundThrottling(true);
      tab.info.agentActive = false;
      if (this.tabs.has(request.tabId)) this.changed();
    }
  }

  /* -------------------------------- wiring -------------------------------- */

  private activate(tabId: number): void {
    const target = this.tabs.get(tabId);
    if (!target) return;
    if (!target.info.active) {
      for (const tab of this.tabs.values()) tab.info.active = tab.info.tabId === tabId;
      this.changed();
    }
    if (!target.view.webContents.isDestroyed()) {
      this.extensions.selectTab(target.view.webContents);
    }
  }

  private refresh(tab: Tab): void {
    const contents = tab.view.webContents;
    if (contents.isDestroyed()) return;
    const url = contents.getURL();
    if (url) tab.info.url = url;
    tab.info.title = contents.getTitle() === url ? "" : contents.getTitle();
    tab.info.loading = contents.isLoading();
    tab.info.canGoBack = contents.navigationHistory.canGoBack();
    tab.info.canGoForward = contents.navigationHistory.canGoForward();
    this.driver.updateTab(tab.info.tabId);
    if (tab.info.appId) {
      const popped = this.popouts.get(tab.info.appId);
      if (popped && popped.tabId === tab.info.tabId && !popped.window.isDestroyed() && tab.info.title) {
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
      const contents = tab.view.webContents;
      if (contents.isDestroyed() || !isSlackUrl(contents.getURL())) continue;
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

  /** Push lightweight overlay state (hover link preview, frameless loading bar) directly into the tab's isolated preload so overlays float above the page with zero layout shift. */
  private sendTabOverlay(tab: Tab, channel: string, payload: unknown): void {
    if (this.disposed || tab.view.webContents.isDestroyed()) return;
    try { tab.view.webContents.send(channel, payload); } catch { /* ignore closing webContents */ }
  }

  private wire(tab: Tab): void {
    const contents = tab.view.webContents;
    const refresh = () => this.refresh(tab);
    const syncFramelessLoading = () => {
      if (tab.info.appId) this.sendTabOverlay(tab, EVENTS.tabLoading, !contents.isDestroyed() && contents.isLoading());
    };
    contents.on("focus", () => this.onTabFocus(tab));
    contents.on("blur", () => this.syncTabFocus(tab));
    // Clicks / key presses in the page prove it holds focus (covers a focus move no event reported).
    contents.on("input-event", (_event, input) => {
      if (input.type === "mouseDown" || input.type === "rawKeyDown") this.syncTabFocus(tab);
    });
    contents.on("did-start-loading", () => {
      refresh();
      syncFramelessLoading();
    });
    contents.on("did-stop-loading", () => {
      refresh();
      syncFramelessLoading();
    });
    contents.on("dom-ready", () => {
      syncFramelessLoading();
      // The page read its starting state from `tabFocusForPage`; re-push in case an update raced the navigation.
      this.syncTabFocus(tab, true);
    });
    contents.on("did-start-navigation", (_event, _url, _isInPlace, isMainFrame) => {
      if (!isMainFrame) return;
      this.sendTabOverlay(tab, EVENTS.tabTargetUrl, "");
      if (!this.disposed && !this.win.isDestroyed() && this.visibleId === tab.info.tabId) {
        this.win.webContents.send(EVENTS.browserTargetUrl, { tabId: tab.info.tabId, url: "" });
      }
    });
    contents.on("did-navigate", () => {
      delete tab.info.favIconUrl;
      refresh();
      if (!tab.info.appId) this.storage.recordVisit({ url: tab.info.url, title: tab.info.title });
      this.scheduleSaveSession();
    });
    contents.on("did-finish-load", () => this.scheduleSlackSessionCheck(contents.getURL()));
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
      if (!this.disposed && !this.win.isDestroyed()) {
        this.win.webContents.send(EVENTS.browserFindResult, {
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
      if (!this.disposed && !this.win.isDestroyed() && this.visibleId === tab.info.tabId) {
        this.win.webContents.send(EVENTS.browserTargetUrl, { tabId: tab.info.tabId, url: nextUrl });
      }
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
    contents.on("will-navigate", (event, url) => {
      if (/^slack:\/\//i.test(url)) {
        event.preventDefault();
        this.routeUrl(url, { sourceTab: tab, background: false, allowSameAppNewTab: false });
        return;
      }
      if (!/^(https?:|about:blank)/.test(url) && !this.extensions.isLoadedExtensionUrl(url)) {
        event.preventDefault();
        return;
      }
      // If a Web App navigates to a URL owned by a DIFFERENT Helm Web App, switch straight to that app.
      if (tab.info.appId) {
        const matched = matchWebAppForUrl(url, this.webApps);
        if (matched && matched.appId !== tab.info.appId) {
          event.preventDefault();
          this.routeUrl(url, { sourceTab: tab, background: false, allowSameAppNewTab: false });
        }
      }
    });
    attachSignInIdentity(contents, this.identity);
    contents.setWindowOpenHandler((details) => this.handleWindowOpen(details, tab));
    contents.on("did-create-window", (child, details) => this.wirePopup(child, details, tab));
    contents.on("before-input-event", (event, input) => this.handleInput(tab, event, input));
    contents.on("context-menu", (_event, params) => this.contextMenu(tab, params));
  }

  /* --------------------------- tab page focus state -------------------------- */

  /** Inputs for whether `tab`'s page is really focused, read from its host window (pop-out or main). */
  private tabFocusInputs(tab: Tab): TabFocusInputs {
    const popped = [...this.popouts.values()].find((pop) => pop.tabId === tab.info.tabId);
    const host = popped?.window ?? this.win;
    const contents = tab.view.webContents;
    if (this.disposed || host.isDestroyed() || contents.isDestroyed()) {
      return { hostFocused: false, hostShown: false, tabShown: false, tabHasFocus: false };
    }
    return {
      hostFocused: host.isFocused(),
      hostShown: host.isVisible() && !host.isMinimized(),
      tabShown: popped ? true : this.visibleId === tab.info.tabId && tab.view.getVisible(),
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
    const tab = [...this.tabs.values()].find((item) => item.view.webContents === sender);
    if (!tab) return true;
    return this.tabFocus.initial(tab.info.tabId, this.tabFocusInputs(tab));
  }

  /**
   * A tab's page gained keyboard focus. The on-screen tab: the user (or Helm) focused it. A hidden
   * tab: Electron focuses any attached view that loads a page — a background link tab, a preloaded
   * Web App, a re-navigated hidden tab — so give focus straight back instead of stranding the user's
   * keystrokes in an invisible page. Popped-out tabs live in their own window and are left alone.
   */
  private onTabFocus(tab: Tab): void {
    if (this.disposed) return;
    this.syncTabFocus(tab);
    if (this.visibleId === tab.info.tabId) {
      this.focus.tabFocused(true);
      return;
    }
    if ([...this.popouts.values()].some((pop) => pop.tabId === tab.info.tabId)) return;
    this.focus.focusStolen();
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
        if (!options.background) this.emitAppRoute(matched.appId, opened.tab.tabId);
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
      this.emitAppRoute(matched.appId, opened.tab.tabId);
      return true;
    }

    if (targetTab.info.url !== matched.url) {
      void this.navigateTab({ tabId: targetTab.info.tabId, url: matched.url }).catch(() => {});
    }
    this.activate(targetTab.info.tabId);
    this.emitAppRoute(matched.appId, targetTab.info.tabId);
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

  /** Switch the shell to the Browser section on `tabId`; a real page (not `about:blank`) gets keyboard focus when shown. */
  private revealBrowserTab(tabId: number): void {
    if (this.disposed || this.win.isDestroyed()) return;
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    this.linkTabFocus = tab.info.url && tab.info.url !== "about:blank" ? { tabId, until: Date.now() + LINK_TAB_FOCUS_MS } : undefined;
    // Send the tab list first so the shell already knows the tab when it switches to it.
    this.win.webContents.send(EVENTS.tabsChanged, this.list());
    this.win.webContents.send(EVENTS.browserOpenSection, { section: "browser", tabId });
  }

  private emitAppRoute(appId: string, tabId?: number): void {
    if (!this.disposed && !this.win.isDestroyed()) {
      this.win.webContents.send(EVENTS.appRoute, { appId, ...(tabId !== undefined && { tabId }) });
    }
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
        if (!this.win.isDestroyed()) {
          electronApp.focus({ steal: true });
          if (this.win.isMinimized()) this.win.restore();
          this.win.show();
          this.win.focus();
        }
      },
    });
  }

  /** Parse and resurface a Web Notification captured from an embedded tab (e.g. Slack). */
  handleTabNotification(sender: WebContents, raw: RawWebNotification): void {
    const tab = [...this.tabs.values()].find((item) => item.view.webContents === sender);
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
      const isVisible = this.visibleId === tab.info.tabId && !this.win.isDestroyed() && this.win.isFocused();
      const popped = this.popouts.get(tab.info.appId);
      const popFocused = !!popped && !popped.window.isDestroyed() && popped.window.isFocused();
      if (!isVisible && !popFocused) {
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
        if (!this.win.isDestroyed()) {
          electronApp.focus({ steal: true });
          if (this.win.isMinimized()) this.win.restore();
          this.win.show();
          this.win.focus();
        }
        if (this.tabs.has(tab.info.tabId)) {
          this.activate(tab.info.tabId);
          if (tab.info.appId) this.emitAppRoute(tab.info.appId, tab.info.tabId);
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
        } else if (parsed.deepLink) {
          this.routeUrl(parsed.deepLink, { background: false });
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
    } else if (/^mailto:/i.test(details.url)) {
      diag.info("browser", "link routed", { decision: "external", url: "mailto:" });
      void shell.openExternal(details.url).catch((error) => diag.warn("browser", "external link failed", { url: "mailto:", error }));
    }
    return { action: "deny" };
  }

  private handleInput(tab: Tab, event: Electron.Event, input: Electron.Input): void {
    // Presses only from the tab docked on screen (a popped-out window's keys don't drive the main sidebar);
    // releases from anywhere, since a release can only clear the held state.
    if (isNavModifierInput(input)) {
      const docked = this.visibleId === tab.info.tabId && ![...this.popouts.values()].some((pop) => pop.tabId === tab.info.tabId);
      const shortcut = navModifierForward(input, docked);
      if (shortcut) this.win.webContents.send(EVENTS.shortcut, shortcut);
      return;
    }
    if (input.type !== "keyDown") return;
    const mod = process.platform === "darwin" ? input.meta : input.control;
    const contents = tab.view.webContents;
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
      this.win.webContents.send(EVENTS.shortcut, { key: "Escape", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false });
      return;
    }
    // ⌘Escape (macOS) / Ctrl+Escape (Linux, Windows): step ⌘1–9 up to the global sidebar. Plain Escape (above)
    // stays with the page. Focus stays on the page too — the next ⌘1–9 is forwarded from here anyway.
    if (mod && !input.alt && !input.shift && input.key === "Escape") {
      event.preventDefault();
      this.win.webContents.send(EVENTS.shortcut, { key: "Escape", metaKey: input.meta, ctrlKey: input.control, altKey: false, shiftKey: false });
      return;
    }
    // Ctrl+Tab / Ctrl+Shift+Tab cycles Browser tabs on every OS (like Chrome).
    if (input.control && !input.meta && !input.alt && input.key === "Tab") {
      event.preventDefault();
      this.win.webContents.send(EVENTS.shortcut, { key: "Tab", metaKey: false, ctrlKey: true, altKey: false, shiftKey: input.shift });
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
      // Return focus to the shell for palette / drawer / address bar / find / bookmarks / history.
      if (key === "p" || key === "j" || key === "l" || key === "f" || key === "y") this.focusShell();
      this.win.webContents.send(EVENTS.shortcut, { key: input.key, metaKey: input.meta, ctrlKey: input.control, altKey: input.alt, shiftKey: input.shift });
    }
  }

  /** Copy an on-screen (or popped-out) tab's live URL to the OS clipboard; the main window shows the "Copied URL" toast. */
  private copyTabUrl(tab: Tab): void {
    const contents = tab.view.webContents;
    const url = copyableTabUrl((!contents.isDestroyed() && contents.getURL()) || tab.info.url);
    const poppedOut = [...this.popouts.values()].some((pop) => pop.tabId === tab.info.tabId);
    // A hidden tab never overwrites the clipboard (it should not hold focus anyway).
    if (!url || (!poppedOut && this.visibleId !== tab.info.tabId)) return;
    clipboard.writeText(url);
    if (!poppedOut && !this.disposed && !this.win.isDestroyed()) this.win.webContents.send(EVENTS.browserUrlCopied, { url });
  }

  private contextMenu(tab: Tab, params: Electron.ContextMenuParams): void {
    const contents = tab.view.webContents;
    const items: Electron.MenuItemConstructorOptions[] = [];
    const link = normalizeTabUrl(params.linkURL) ?? convertSlackDeepLink(params.linkURL);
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
        { label: "Open Link in External Browser", click: () => {
          diag.info("browser", "link routed", { decision: "external", url: urlSummary(link) });
          void shell.openExternal(link).catch((error) => diag.warn("browser", "external link failed", { url: urlSummary(link), error }));
        } },
        { label: "Copy Link Address", click: () => clipboard.writeText(link) },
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
            this.emitAppRoute(appId, opened.tab.tabId);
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
          click: () => {
            if (!this.disposed && !this.win.isDestroyed()) {
              this.win.webContents.send(EVENTS.browserOpenSection, { section: "settings-permissions" });
              this.focusShell();
            }
          },
        },
      );
    }
    // Include Chrome extension context menu items (e.g. uBlock Origin's "Block element…").
    const extItems = this.extensions.getContextMenuItems(contents, params);
    const finalMenu = Menu.buildFromTemplate(items);
    if (extItems.length > 0) {
      finalMenu.append(Menu.buildFromTemplate([{ type: "separator" }]).items[0]!);
      for (const extItem of extItems) finalMenu.append(extItem);
    }
    finalMenu.append(Menu.buildFromTemplate([{ type: "separator" }]).items[0]!);
    finalMenu.append(Menu.buildFromTemplate([{ label: "Inspect", click: () => { contents.inspectElement(params.x, params.y); } }]).items[0]!);
    finalMenu.popup({ window: this.win });
  }

  /** Coalesce bursts of page events into one renderer update + bridge sync. */
  private changed(): void {
    if (this.disposed || this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = undefined;
      if (this.disposed) return;
      const tabs = this.list();
      if (!this.win.isDestroyed()) this.win.webContents.send(EVENTS.tabsChanged, tabs);
      this.bridge.syncTabs();
      this.scheduleSaveSession();
    }, 16);
  }

  /**
   * On-screen tab views for Point & Ask DOM hit-testing: the main window's visible tab plus every
   * popped-out Web App window. `viewBounds` is relative to the owning window's content area.
   */
  pointSurfaces(): Array<{
    window: BrowserWindow; contents: WebContents; viewBounds: Electron.Rectangle;
    tabId: number; appId?: string; appName?: string; title: string; url: string; poppedOut: boolean;
  }> {
    const out: ReturnType<BrowserManager["pointSurfaces"]> = [];
    const add = (window: BrowserWindow, tabId: number, poppedOut: boolean) => {
      const tab = this.tabs.get(tabId);
      if (!tab || window.isDestroyed() || tab.view.webContents.isDestroyed()) return;
      if (!poppedOut && !tab.view.getVisible()) return;
      const app = tab.info.appId ? this.webApps.find((item) => item.id === tab.info.appId) : undefined;
      out.push({
        window, contents: tab.view.webContents, viewBounds: tab.view.getBounds(), tabId, poppedOut,
        ...(tab.info.appId && { appId: tab.info.appId }), ...(app?.name && { appName: app.name }),
        title: tab.info.title, url: tab.info.url,
      });
    };
    for (const popped of this.popouts.values()) add(popped.window, popped.tabId, true);
    if (this.visibleId !== undefined && !this.disposed) add(this.win, this.visibleId, false);
    return out;
  }

  /** Currently visible native tab webContents (for direct dictation paste inside Web Apps / Browser). */
  visibleContents(): WebContents | undefined {
    return this.visibleId !== undefined ? this.tabs.get(this.visibleId)?.view.webContents : undefined;
  }

  /** For tests / diagnostics. */
  get contents(): WebContents[] {
    return [...this.tabs.values()].map((tab) => tab.view.webContents);
  }
}
