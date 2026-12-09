/**
 * First-class embedded Chromium for Helm Desktop: every Browser / Web App tab is
 * a native `WebContentsView` in one persistent session (`persist:helm-browser`),
 * so logins survive closing a tab and restarting the app. The same tabs are
 * handed to the connected pod's agents through {@link PodBridge}, which runs
 * agent actions over `webContents.debugger` (CDP 1.3).
 */
import {
  BrowserWindow, Menu, Notification, WebContentsView, app as electronApp, clipboard, dialog, session, shell,
  type Session, type WebContents,
} from "electron";
import { existsSync } from "node:fs";
import type { BrowserActionRequest, BrowserActionResult, PodBrowserTab, WebApp } from "@helm/protocol";
import type {
  DesktopBridgeStatus, DesktopTabBounds, DesktopTabNavigateInput, DesktopTabOpenInput, DesktopTabUpdateInput,
} from "../src/lib/desktop-bridge";
import {
  convertSlackDeepLink, isAwayFromHome, matchWebAppForUrl, parseBadgeFromTitle, parseWebNotification,
  type RawWebNotification, type WebAppBadge,
} from "../src/lib/web-app-routing";
import {
  PodBridge, TakeoverError, guardedCdp, isLoopbackOrigin, normalizeTabUrl, runBrowserAction, scrubUserAgent, windowOpenKind,
  type BridgeSocket,
} from "./browser-core";
import { EVENTS } from "./channels";
import { DockManager, isWebAppPinnedToDock } from "./dock-manager";

export const BROWSER_PARTITION = "persist:helm-browser";
/** Helm shortcuts a focused page hands back to the shell: palette (⌘P), drawer (⌘J), settings (⌘,), sections (⌘1–9). */
const SHELL_SHORTCUT = /^[pj,1-9]$/i;
/** Chrome-style tab shortcuts (⌘T new tab, ⌘W close tab, ⌘L address bar), forwarded only without Shift. */
const TAB_SHORTCUT = /^[twl]$/i;
const ALLOWED_PERMISSIONS = new Set(["clipboard-sanitized-write", "fullscreen", "notifications", "pointerLock"]);
const PROMPT_PERMISSIONS = new Set(["media", "geolocation"]);

interface Tab {
  info: PodBrowserTab;
  view: WebContentsView;
  /** Configured home URL for Web App tabs, so Revert can return here anytime. */
  homeUrl?: string;
  /** Bumped on takeover / stop-all so an in-flight agent action aborts. */
  generation: number;
}

export interface BrowserManagerOptions {
  version: string;
  /** helmd owner token for loopback pods (read from `~/.helm/credentials.json`). */
  loopbackToken(): string | undefined;
  /** Sandboxed preload script attached to embedded tabs (notification capture + click routing). */
  tabPreloadPath?: string;
  /** App root directory (used to locate the bundled macOS `helm-dock-shim` binary). */
  appRoot?: string;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class BrowserManager {
  private readonly tabs = new Map<number, Tab>();
  private readonly popouts = new Map<string, { window: BrowserWindow; tabId: number }>();
  private readonly appBadges = new Map<string, WebAppBadge>();
  private readonly apiBadgeApps = new Set<string>();
  private readonly preloadedApps = new Set<string>();
  private readonly preloadTimers = new Set<ReturnType<typeof setTimeout>>();
  private webApps: WebApp[] = [];
  private nextId = 1;
  private visibleId?: number;
  private tabHadFocus = false;
  private lastWinTransitionAt = 0;
  private lastDockShimFocusAt = 0;
  private restoreFocusTimer?: ReturnType<typeof setTimeout>;
  private emitTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private readonly ses: Session;
  private readonly tabPreloadPath?: string;
  private readonly dock: DockManager;
  readonly bridge: PodBridge;

  private readonly onWinBlur = () => {
    this.lastWinTransitionAt = Date.now();
  };

  private readonly onWinFocus = () => {
    this.lastWinTransitionAt = Date.now();
    if (!this.tabHadFocus || this.visibleId === undefined) return;
    this.restoreVisibleTabFocus();
  };

  private readonly onShellFocus = () => {
    // Only treat shell focus as an intentional user click into Helm UI (e.g. Agent Drawer / Search)
    // when Helm was already focused — never during OS app-switch activation/blur transitions.
    if (!this.win.isDestroyed() && this.win.isFocused() && Date.now() - this.lastWinTransitionAt > 250) {
      this.tabHadFocus = false;
    }
  };

  private restoreVisibleTabFocus(): void {
    clearTimeout(this.restoreFocusTimer);
    const focusNow = () => {
      if (this.disposed || this.win.isDestroyed() || !this.win.isFocused() || !this.tabHadFocus || this.visibleId === undefined) return;
      const tab = this.tabs.get(this.visibleId);
      if (tab && !tab.view.webContents.isDestroyed()) tab.view.webContents.focus();
    };
    focusNow();
    // Re-apply after Chromium's post-activation responder pass so focus stays inside the embedded browser.
    this.restoreFocusTimer = setTimeout(focusNow, 16);
  }

  constructor(private readonly win: BrowserWindow, private readonly opts: BrowserManagerOptions) {
    this.ses = session.fromPartition(BROWSER_PARTITION);
    this.tabPreloadPath = opts.tabPreloadPath && existsSync(opts.tabPreloadPath) ? opts.tabPreloadPath : undefined;
    this.dock = new DockManager({
      focusApp: (appId) => this.focusApp(appId),
      popOutApp: (appId) => { this.popOutApp(appId); },
      dockApp: (appId) => { this.dockApp(appId); },
      reloadApp: (appId) => this.reloadApp(appId),
      disableDock: (appId) => this.disableAppDock(appId),
      isPoppedOut: (appId) => this.popouts.has(appId),
      fetchUrl: (url, signal) => this.ses.fetch(url, { signal }),
      rasterizeDataUrl: (appId, dataUrl) => this.rasterizeIconInTab(appId, dataUrl),
    }, opts.appRoot);
    this.ses.setUserAgent(scrubUserAgent(this.ses.getUserAgent()));
    // Synchronous permission checks (used by Notification.permission, navigator.permissions.query, and Service Workers).
    this.ses.setPermissionCheckHandler((_contents, permission) => ALLOWED_PERMISSIONS.has(permission));
    this.ses.setPermissionRequestHandler((contents, permission, callback, details) => {
      if (ALLOWED_PERMISSIONS.has(permission)) return callback(true);
      if (!PROMPT_PERMISSIONS.has(permission)) return callback(false);
      let host = details.requestingUrl;
      try { host = new URL(details.requestingUrl).host; } catch { /* keep raw */ }
      const owner = BrowserWindow.fromWebContents(contents) ?? this.win;
      void dialog.showMessageBox(owner, {
        type: "question", buttons: ["Allow", "Block"], defaultId: 1, cancelId: 1,
        message: `${host} wants to use your ${permission === "media" ? "camera / microphone" : "location"}.`,
      }).then(({ response }) => callback(response === 0), () => callback(false));
    });
    this.win.on("blur", this.onWinBlur);
    this.win.on("focus", this.onWinFocus);
    this.win.webContents.on("focus", this.onShellFocus);
    this.bridge = new PodBridge({
      version: opts.version,
      host: {
        tabs: () => this.list(),
        runAction: (request) => this.runAction(request),
        setPaused: (tabId, paused) => this.setPaused(tabId, paused),
        stopAll: () => this.stopAll(),
      },
      createSocket: (url) => new WebSocket(url) as unknown as BridgeSocket,
    });
  }

  /* ------------------------------- queries -------------------------------- */

  list(): PodBrowserTab[] {
    return [...this.tabs.values()].map((tab) => ({ ...tab.info }));
  }

  /** Sync configured sidebar Web Apps from the shell for URL→App routing, OS Dock/Taskbar icons, preloading, and home revert. */
  setWebApps(apps: readonly WebApp[]): void {
    this.webApps = [...apps];
    for (const tab of this.tabs.values()) {
      if (!tab.info.appId) continue;
      const app = this.webApps.find((item) => item.id === tab.info.appId);
      if (app) tab.homeUrl = app.url;
    }
    this.dock.syncApps(this.webApps);

    // Preload configured Web Apps silently in the background (staggered) so Slack / Gmail notifications & badges stay live right from launch.
    let delay = 250;
    for (const app of this.webApps) {
      if (app.preloadOnStart === false && !isWebAppPinnedToDock(app)) continue;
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
    this.lastDockShimFocusAt = Date.now();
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
    this.tabHadFocus = true;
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
    if (this.visibleId === tabId) this.restoreVisibleTabFocus();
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
    if (this.visibleId === tabId) this.visibleId = undefined;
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
    popWin.on("focus", () => {
      if (this.tabs.has(tabId) && !tab!.view.webContents.isDestroyed()) {
        tab!.view.webContents.focus();
      }
    });
    popWin.on("close", () => {
      if (!this.popouts.has(appId)) return;
      this.popouts.delete(appId);
      try { popWin.contentView.removeChildView(tab!.view); } catch { /* ignore */ }
      if (!this.disposed && !this.win.isDestroyed() && this.tabs.has(tabId)) {
        tab!.view.setVisible(false);
        this.win.contentView.addChildView(tab!.view);
      }
      this.emitPopoutChanged();
      this.dock.setPopoutWindow(appId, undefined);
    });

    this.popouts.set(appId, { window: popWin, tabId });
    this.emitPopoutChanged();
    this.dock.setPopoutWindow(appId, popWin);
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.focus();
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

  private reloadApp(appId: string): void {
    const tab = [...this.tabs.values()].find((item) => item.info.appId === appId);
    if (tab && !tab.view.webContents.isDestroyed()) tab.view.webContents.reload();
  }

  private disableAppDock(appId: string): void {
    this.webApps = this.webApps.map((app) => (app.id === appId ? { ...app, showInDock: false, showInTray: false } : app));
    if (!this.disposed && !this.win.isDestroyed()) {
      this.win.webContents.send(EVENTS.appTrayDisabled, appId);
    }
  }

  private emitPopoutChanged(): void {
    if (!this.disposed && !this.win.isDestroyed()) {
      this.win.webContents.send(EVENTS.appPopoutChanged, [...this.popouts.keys()]);
    }
  }

  /** True when the visible embedded tab belongs to a Web App that has its own OS Dock icon. */
  isViewingDockPinnedApp(): boolean {
    if (this.visibleId === undefined) return false;
    const tab = this.tabs.get(this.visibleId);
    if (!tab?.info.appId) return false;
    const app = this.webApps.find((item) => item.id === tab.info.appId);
    return !!app && isWebAppPinnedToDock(app);
  }

  /** True right after a per-app Dock shim brought Helm to the front (prevents `activate` from bouncing away). */
  wasJustFocusedByDockShim(): boolean {
    return Date.now() - this.lastDockShimFocusAt < 500;
  }

  /** Handle advertised app icon candidates (`manifest.icons`, `apple-touch-icon`, favicons) from a tab. */
  handleTabIcons(sender: WebContents, raw: { appIcons?: unknown; favicons?: unknown }): void {
    const tab = [...this.tabs.values()].find((item) => item.view.webContents === sender);
    const appId = tab?.info.appId;
    if (!appId) return;
    const toUrls = (v: unknown) => (Array.isArray(v) ? v.filter((u): u is string => typeof u === "string" && /^(https?:|data:image\/)/i.test(u)) : []);
    this.dock.setIconCandidates(appId, { appIcons: toUrls(raw.appIcons), favicons: toUrls(raw.favicons) });
  }

  /** Rasterize an SVG/ICO/WebP `data:` image into a 256x256 PNG using the tab's Chromium `<canvas>`. */
  private async rasterizeIconInTab(appId: string, dataUrl: string): Promise<string | undefined> {
    const tab = [...this.tabs.values()].find((item) => item.info.appId === appId && !item.view.webContents.isDestroyed());
    const target = tab?.view.webContents ?? (!this.win.isDestroyed() && !this.win.webContents.isDestroyed() ? this.win.webContents : undefined);
    if (!target) return undefined;
    try {
      const script = `new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
          try {
            const c = document.createElement("canvas");
            c.width = 256; c.height = 256;
            const ctx = c.getContext("2d");
            if (!ctx) return resolve(null);
            ctx.drawImage(img, 0, 0, 256, 256);
            resolve(c.toDataURL("image/png"));
          } catch { resolve(null); }
        };
        img.onerror = () => resolve(null);
        img.src = ${JSON.stringify(dataUrl)};
      })`;
      const result = await target.executeJavaScript(script, false);
      return typeof result === "string" ? result : undefined;
    } catch {
      return undefined;
    }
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
    this.dock.setBadge(appId, badge);
    if (!this.disposed && !this.win.isDestroyed()) {
      this.win.webContents.send(EVENTS.appBadgeChanged, { appId, ...badge });
    }
  }

  private require(tabId: number): Tab {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new Error(`Tab ${tabId} is not open`);
    return tab;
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
    const url = rawUrl ? normalizeTabUrl(rawUrl) : "about:blank";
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
    const tabId = this.nextId++;
    const tab: Tab = {
      view,
      generation: 0,
      homeUrl: input.homeUrl ?? app?.url ?? (input.appId && url !== "about:blank" ? url : undefined),
      info: {
        tabId, url, title: "", pinned: !!input.pinned, active: false, loading: true, canGoBack: false, canGoForward: false,
        paused: false, agentActive: false, ...(input.appId && { appId: input.appId }),
      },
    };
    this.tabs.set(tabId, tab);
    this.win.contentView.addChildView(view);
    this.wire(tab);
    if (input.activate !== false) this.activate(tabId);
    void view.webContents.loadURL(url).catch(() => { /* reported via did-fail-load / title */ });
    this.changed();
    return { tab: { ...tab.info }, tabs: this.list() };
  }

  closeTab(tabId: number): { tabs: PodBrowserTab[] } {
    const tab = this.tabs.get(tabId);
    if (!tab) return { tabs: this.list() };
    this.tabs.delete(tabId);
    tab.generation++;
    for (const [appId, popped] of this.popouts) {
      if (popped.tabId !== tabId) continue;
      this.popouts.delete(appId);
      try { if (!popped.window.isDestroyed()) popped.window.destroy(); } catch { /* ignore */ }
      this.emitPopoutChanged();
      this.dock.setPopoutWindow(appId, undefined);
    }
    try { if (!this.win.isDestroyed()) this.win.contentView.removeChildView(tab.view); } catch { /* ignore */ }
    const contents = tab.view.webContents;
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
    return { tabs: this.list() };
  }

  updateTab(input: DesktopTabUpdateInput): { tab: PodBrowserTab; tabs: PodBrowserTab[] } {
    const tab = this.require(input.tabId);
    if (input.pinned !== undefined) tab.info.pinned = input.pinned;
    if (input.active) {
      this.activate(input.tabId);
      if (tab.info.appId && this.visibleId === input.tabId && !this.win.isDestroyed() && this.win.isFocused() && !tab.view.webContents.isDestroyed()) {
        this.tabHadFocus = true;
        tab.view.webContents.focus();
      }
    }
    if (input.paused !== undefined && input.paused !== tab.info.paused) {
      tab.info.paused = input.paused;
      if (input.paused) tab.generation++;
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
    else if (input.url !== undefined) {
      const url = normalizeTabUrl(input.url);
      if (!url) throw new Error("Only http(s) URLs without credentials can be opened");
      tab.info.url = url;
      void contents.loadURL(url).catch(() => { /* navigation errors surface as page state */ });
    } else {
      throw new Error("A URL or navigation action is required");
    }
    this.changed();
    return { tab: { ...tab.info } };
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
        tab.view.setBounds({
          x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.max(1, Math.round(bounds.width)), height: Math.max(1, Math.round(bounds.height)),
        });
      }
      if (tab.view.getVisible() !== visible) tab.view.setVisible(visible);
    }
    const next = show ? bounds.tabId : undefined;
    if (next !== this.visibleId) {
      this.visibleId = next;
      if (next !== undefined) {
        this.activate(next);
        const shown = this.tabs.get(next);
        if (shown?.info.appId && !this.win.isDestroyed() && this.win.isFocused() && !shown.view.webContents.isDestroyed()) {
          this.tabHadFocus = true;
          shown.view.webContents.focus();
        }
      } else {
        this.tabHadFocus = false;
      }
    }
  }

  openDevTools(tabId: number): void {
    this.require(tabId).view.webContents.openDevTools({ mode: "detach" });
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
    clearTimeout(this.restoreFocusTimer);
    if (!this.win.isDestroyed()) {
      this.win.removeListener("blur", this.onWinBlur);
      this.win.removeListener("focus", this.onWinFocus);
      if (!this.win.webContents.isDestroyed()) {
        this.win.webContents.removeListener("focus", this.onShellFocus);
      }
    }
    for (const timer of this.preloadTimers) clearTimeout(timer);
    this.preloadTimers.clear();
    this.dock.dispose();
    for (const popped of this.popouts.values()) {
      try { if (!popped.window.isDestroyed()) popped.window.destroy(); } catch { /* ignore */ }
    }
    this.popouts.clear();
    this.bridge.disconnect();
    for (const tabId of [...this.tabs.keys()]) {
      try { this.closeTab(tabId); } catch { /* window already closing */ }
    }
  }

  /* --------------------------- agent automation --------------------------- */

  private setPaused(tabId: number, paused: boolean): void {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.info.paused === paused) return;
    tab.info.paused = paused;
    if (paused) tab.generation++;
    this.changed();
  }

  private stopAll(): void {
    for (const tab of this.tabs.values()) tab.generation++;
  }

  async runAction(request: BrowserActionRequest): Promise<BrowserActionResult> {
    const started = Date.now();
    const tab = this.require(request.tabId);
    const base = { requestId: request.id };
    if (tab.info.paused) return { ...base, ok: false, error: "Human takeover is active on this tab" };
    if (tab.info.agentActive) return { ...base, ok: false, error: "Another agent action is active on this tab" };
    const generation = tab.generation;
    const contents = tab.view.webContents;
    const check = () => {
      if (!this.tabs.has(request.tabId) || contents.isDestroyed()) throw new Error("Tab was closed");
      if (tab.info.paused || tab.generation !== generation) throw new TakeoverError();
      if (Date.now() - started >= request.timeoutMs) throw new Error("Browser action timed out");
    };
    const cdp = guardedCdp(contents.debugger);
    const send = <T>(method: string, params?: Record<string, unknown>) => { check(); return cdp<T>(method, params); };
    const waitForLoad = async () => {
      const deadline = Math.min(started + request.timeoutMs, Date.now() + 15_000);
      await sleep(50);
      while (contents.isLoading() && Date.now() < deadline) { check(); await sleep(100); }
    };
    tab.info.agentActive = true;
    this.changed();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        runBrowserAction({ send, check, sleep, waitForLoad }, request.action),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Browser action timed out")), Math.max(0, request.timeoutMs - (Date.now() - started)));
        }),
      ]);
      check();
      return { ...base, ...result, ok: true, url: contents.getURL(), title: contents.getTitle(), durationMs: Date.now() - started };
    } catch (error) {
      return { ...base, ok: false, error: error instanceof Error ? error.message : String(error), durationMs: Date.now() - started };
    } finally {
      clearTimeout(timer);
      tab.info.agentActive = false;
      if (this.tabs.has(request.tabId)) this.changed();
    }
  }

  /* -------------------------------- wiring -------------------------------- */

  private activate(tabId: number): void {
    const target = this.tabs.get(tabId);
    if (!target || target.info.active) return;
    for (const tab of this.tabs.values()) tab.info.active = tab.info.tabId === tabId;
    this.changed();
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

  private wire(tab: Tab): void {
    const contents = tab.view.webContents;
    const refresh = () => this.refresh(tab);
    contents.on("focus", () => {
      if (this.visibleId === tab.info.tabId) this.tabHadFocus = true;
    });
    contents.on("did-start-loading", refresh);
    contents.on("did-stop-loading", refresh);
    contents.on("did-navigate", () => { delete tab.info.favIconUrl; refresh(); });
    contents.on("did-navigate-in-page", refresh);
    contents.on("page-title-updated", refresh);
    contents.on("page-favicon-updated", (_event, favicons) => {
      const icon = favicons.find((value) => /^(https?:|data:image\/)/.test(value));
      if (icon) {
        tab.info.favIconUrl = icon;
        if (tab.info.appId) this.dock.setFavicon(tab.info.appId, icon);
      } else {
        delete tab.info.favIconUrl;
      }
      this.changed();
    });
    contents.on("will-navigate", (event, url) => {
      if (/^slack:\/\//i.test(url)) {
        event.preventDefault();
        this.routeUrl(url, { sourceTab: tab, background: false, allowSameAppNewTab: false });
        return;
      }
      if (!/^(https?:|about:blank)/.test(url)) {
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
    contents.setWindowOpenHandler((details) => this.handleWindowOpen(details, tab));
    contents.on("did-create-window", (child) => {
      child.webContents.setWindowOpenHandler((details) => this.handleWindowOpen(details, tab));
    });
    contents.on("before-input-event", (event, input) => this.handleInput(tab, event, input));
    contents.on("context-menu", (_event, params) => this.contextMenu(tab, params));
  }

  /** Route a clicked URL or deep link into a matching Helm Web App (returns true when handled). */
  routeUrl(rawUrl: string, options: { sourceTab?: Tab; background?: boolean; allowSameAppNewTab?: boolean } = {}): boolean {
    const matched = matchWebAppForUrl(rawUrl, this.webApps);
    if (!matched) {
      const convertedSlack = convertSlackDeepLink(rawUrl);
      if (convertedSlack) {
        try { this.openTab({ url: convertedSlack, activate: !options.background }); } catch { /* ignore */ }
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

  private emitAppRoute(appId: string, tabId?: number): void {
    if (!this.disposed && !this.win.isDestroyed()) {
      this.win.webContents.send(EVENTS.appRoute, { appId, ...(tabId !== undefined && { tabId }) });
    }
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
    if (!Notification.isSupported()) return;
    const osNotif = new Notification({
      title: parsed.title,
      ...(parsed.subtitle ? { subtitle: parsed.subtitle } : {}),
      body: parsed.body,
      silent: !!raw.silent,
    });
    osNotif.on("click", () => {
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
    });
    osNotif.show();
  }

  private handleWindowOpen(details: Electron.HandlerDetails, sourceTab?: Tab): Electron.WindowOpenHandlerResponse {
    if (/^slack:\/\//i.test(details.url)) {
      this.routeUrl(details.url, { sourceTab, background: details.disposition === "background-tab", allowSameAppNewTab: false });
      return { action: "deny" };
    }
    const kind = windowOpenKind(details);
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
        try { this.openTab({ url: details.url, activate: !background }); } catch { /* unsupported URL */ }
      }
    } else if (/^mailto:/i.test(details.url)) {
      void shell.openExternal(details.url);
    }
    return { action: "deny" };
  }

  private handleInput(tab: Tab, event: Electron.Event, input: Electron.Input): void {
    if (input.type !== "keyDown") return;
    const mod = process.platform === "darwin" ? input.meta : input.control;
    const contents = tab.view.webContents;
    if (input.key === "F12" || (mod && input.alt && input.key.toLowerCase() === "i")) {
      event.preventDefault();
      contents.openDevTools({ mode: "detach" });
      return;
    }
    if (!mod || input.alt) return;
    const key = input.key.toLowerCase();
    if (key === "r") {
      event.preventDefault();
      contents.reload();
    } else if (key === "[" && contents.navigationHistory.canGoBack()) {
      event.preventDefault();
      contents.navigationHistory.goBack();
    } else if (key === "]" && contents.navigationHistory.canGoForward()) {
      event.preventDefault();
      contents.navigationHistory.goForward();
    } else if (SHELL_SHORTCUT.test(input.key) || (TAB_SHORTCUT.test(input.key) && !input.shift)) {
      event.preventDefault();
      // Return focus to the shell so the palette / drawer / address bar receive typing.
      // preventDefault also keeps ⌘W away from any menu accelerator: the shell decides what it closes.
      this.win.webContents.focus();
      this.win.webContents.send(EVENTS.shortcut, { key: input.key, metaKey: input.meta, ctrlKey: input.control, altKey: input.alt, shiftKey: input.shift });
    }
  }

  private contextMenu(tab: Tab, params: Electron.ContextMenuParams): void {
    const contents = tab.view.webContents;
    const items: Electron.MenuItemConstructorOptions[] = [];
    const link = normalizeTabUrl(params.linkURL) ?? convertSlackDeepLink(params.linkURL);
    if (link) {
      items.push(
        {
          label: tab.info.appId ? "Open Link in New Tab" : "Open Link in New Tab",
          click: () => {
            if (!this.routeUrl(params.linkURL || link, { sourceTab: tab, background: true, allowSameAppNewTab: true })) {
              try { this.openTab({ url: link, activate: false }); } catch { /* ignore */ }
            }
          },
        },
        { label: "Open Link in Browser", click: () => void shell.openExternal(link) },
        { label: "Copy Link Address", click: () => clipboard.writeText(link) },
        { type: "separator" },
      );
    }
    if (params.isEditable) items.push({ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" });
    else if (params.selectionText) items.push({ role: "copy" });
    if (items.length && items.at(-1)?.type !== "separator") items.push({ type: "separator" });
    items.push(
      { label: "Back", enabled: contents.navigationHistory.canGoBack(), click: () => contents.navigationHistory.goBack() },
      { label: "Forward", enabled: contents.navigationHistory.canGoForward(), click: () => contents.navigationHistory.goForward() },
      { label: "Reload", click: () => contents.reload() },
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
    items.push(
      { type: "separator" },
      { label: "Inspect", click: () => { contents.inspectElement(params.x, params.y); } },
    );
    Menu.buildFromTemplate(items).popup({ window: this.win });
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
    }, 16);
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
