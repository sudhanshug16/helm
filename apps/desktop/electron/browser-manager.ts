/**
 * First-class embedded Chromium for Helm Desktop: every Browser / Web App tab is
 * a native `WebContentsView` in one persistent session (`persist:helm-browser`),
 * so logins survive closing a tab and restarting the app. The same tabs are
 * handed to the connected pod's agents through {@link PodBridge}, which runs
 * agent actions over `webContents.debugger` (CDP 1.3).
 */
import {
  BrowserWindow, Menu, WebContentsView, clipboard, dialog, session, shell,
  type Session, type WebContents,
} from "electron";
import type { BrowserActionRequest, BrowserActionResult, PodBrowserTab } from "@helm/protocol";
import type {
  DesktopBridgeStatus, DesktopTabBounds, DesktopTabNavigateInput, DesktopTabOpenInput, DesktopTabUpdateInput,
} from "../src/lib/desktop-bridge";
import {
  PodBridge, TakeoverError, guardedCdp, isLoopbackOrigin, normalizeTabUrl, runBrowserAction, scrubUserAgent, windowOpenKind,
  type BridgeSocket,
} from "./browser-core";
import { EVENTS } from "./channels";

export const BROWSER_PARTITION = "persist:helm-browser";
/** Helm shortcuts a focused page hands back to the shell: palette, drawer, settings, sections. */
const SHELL_SHORTCUT = /^[kj,1-9]$/i;
/** Chrome-style tab shortcuts (⌘T new tab, ⌘W close tab, ⌘L address bar), forwarded only without Shift. */
const TAB_SHORTCUT = /^[twl]$/i;
const ALLOWED_PERMISSIONS = new Set(["clipboard-sanitized-write", "fullscreen", "notifications", "pointerLock"]);
const PROMPT_PERMISSIONS = new Set(["media", "geolocation"]);

interface Tab {
  info: PodBrowserTab;
  view: WebContentsView;
  /** Bumped on takeover / stop-all so an in-flight agent action aborts. */
  generation: number;
}

export interface BrowserManagerOptions {
  version: string;
  /** helmd owner token for loopback pods (read from `~/.helm/credentials.json`). */
  loopbackToken(): string | undefined;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class BrowserManager {
  private readonly tabs = new Map<number, Tab>();
  private nextId = 1;
  private visibleId?: number;
  private emitTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private readonly ses: Session;
  readonly bridge: PodBridge;

  constructor(private readonly win: BrowserWindow, private readonly opts: BrowserManagerOptions) {
    this.ses = session.fromPartition(BROWSER_PARTITION);
    this.ses.setUserAgent(scrubUserAgent(this.ses.getUserAgent()));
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

  private require(tabId: number): Tab {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new Error(`Tab ${tabId} is not open`);
    return tab;
  }

  /* ------------------------------ lifecycle ------------------------------- */

  openTab(input: DesktopTabOpenInput = {}): { tab: PodBrowserTab; tabs: PodBrowserTab[] } {
    if (input.appId) {
      const existing = [...this.tabs.values()].find((tab) => tab.info.appId === input.appId);
      if (existing) {
        if (input.activate !== false) this.activate(existing.info.tabId);
        return { tab: { ...existing.info }, tabs: this.list() };
      }
    }
    const url = input.url ? normalizeTabUrl(input.url) : "about:blank";
    if (!url) throw new Error("Only http(s) URLs without credentials can be opened");
    const view = new WebContentsView({
      webPreferences: { session: this.ses, contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: true },
    });
    view.setBackgroundColor("#ffffff");
    view.setVisible(false);
    const tabId = this.nextId++;
    const tab: Tab = {
      view, generation: 0,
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
    if (!this.win.isDestroyed()) this.win.contentView.removeChildView(tab.view);
    const contents = tab.view.webContents;
    try { if (contents.debugger.isAttached()) contents.debugger.detach(); } catch { /* already gone */ }
    if (!contents.isDestroyed()) contents.close();
    if (this.visibleId === tabId) this.visibleId = undefined;
    if (tab.info.active) {
      const next = [...this.tabs.values()].filter((item) => !item.info.appId).at(-1);
      if (next) next.info.active = true;
    }
    this.changed();
    return { tabs: this.list() };
  }

  updateTab(input: DesktopTabUpdateInput): { tab: PodBrowserTab; tabs: PodBrowserTab[] } {
    const tab = this.require(input.tabId);
    if (input.pinned !== undefined) tab.info.pinned = input.pinned;
    if (input.active) this.activate(input.tabId);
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
    const show = bounds.visible && bounds.tabId !== undefined && this.tabs.has(bounds.tabId) && bounds.width > 0 && bounds.height > 0;
    for (const [tabId, tab] of this.tabs) {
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
      if (next !== undefined) this.activate(next);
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
    this.changed();
  }

  private wire(tab: Tab): void {
    const contents = tab.view.webContents;
    const refresh = () => this.refresh(tab);
    contents.on("did-start-loading", refresh);
    contents.on("did-stop-loading", refresh);
    contents.on("did-navigate", () => { delete tab.info.favIconUrl; refresh(); });
    contents.on("did-navigate-in-page", refresh);
    contents.on("page-title-updated", refresh);
    contents.on("page-favicon-updated", (_event, favicons) => {
      const icon = favicons.find((value) => /^(https?:|data:image\/)/.test(value));
      if (icon) tab.info.favIconUrl = icon;
      else delete tab.info.favIconUrl;
      this.changed();
    });
    contents.on("will-navigate", (event, url) => {
      if (!/^(https?:|about:blank)/.test(url)) event.preventDefault();
    });
    contents.setWindowOpenHandler((details) => this.handleWindowOpen(details));
    contents.on("did-create-window", (child) => {
      child.webContents.setWindowOpenHandler((details) => this.handleWindowOpen(details));
    });
    contents.on("before-input-event", (event, input) => this.handleInput(tab, event, input));
    contents.on("context-menu", (_event, params) => this.contextMenu(tab, params));
  }

  private handleWindowOpen(details: Electron.HandlerDetails): Electron.WindowOpenHandlerResponse {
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
      try { this.openTab({ url: details.url, activate: details.disposition !== "background-tab" }); } catch { /* unsupported URL */ }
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
    const link = normalizeTabUrl(params.linkURL);
    if (link) {
      items.push(
        { label: "Open Link in New Tab", click: () => { try { this.openTab({ url: link, activate: false }); } catch { /* ignore */ } } },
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

  /** For tests / diagnostics. */
  get contents(): WebContents[] {
    return [...this.tabs.values()].map((tab) => tab.view.webContents);
  }
}
